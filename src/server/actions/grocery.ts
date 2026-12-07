"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { getCurrentUser, prisma } from "@/lib/db";
import { formatDay } from "@/lib/date";
import {
  aggregateGrocery,
  aisleFor,
  barcodeMatches,
  carryOverState,
  resolveOps,
  type GroceryOp,
} from "@/lib/logic/grocery";
import { trashStamp } from "@/lib/soft-delete";
import {
  fail,
  fromZod,
  groceryGenerateSchema,
  groceryOpsSchema,
  manualGroceryItemSchema,
  succeed,
  type ActionResult,
} from "@/lib/validation";
import { consumeRateLimit } from "@/server/auth/rate-limit";
import { grocerySourcesFor } from "@/server/nutrition/grocery-sources";

/**
 * Grocery lists. Generated from the plan for a date range: every planned
 * (or already eaten) meal that is not skipped, recipes expanded into their
 * ingredients scaled to the servings planned, merged per food and unit
 * family (src/lib/logic/grocery.ts). Regenerating keeps what was ticked off
 * and every manual item. Check-offs from the phone — online or replayed from
 * the offline outbox — all go through `applyGroceryOps`, last write wins.
 */

const MAX_ITEMS_PER_LIST = 400;

function revalidateGrocery() {
  revalidatePath("/nutrition/grocery");
}

async function writeGeneratedItems(listId: string, userId: string, fromDate: string, toDate: string) {
  const lines = aggregateGrocery(await grocerySourcesFor(userId, fromDate, toDate)).slice(0, MAX_ITEMS_PER_LIST);
  const previous = await prisma.groceryItem.findMany({
    where: { listId, manual: false },
    select: { id: true, key: true, checked: true, haveIt: true, amount: true },
  });
  const merged = carryOverState(lines, previous);
  const keep = new Set(merged.map((line) => line.key));
  await prisma.$transaction([
    prisma.groceryItem.deleteMany({ where: { listId, manual: false, key: { notIn: [...keep] } } }),
    ...merged.map((line, index) =>
      prisma.groceryItem.upsert({
        where: { listId_key: { listId, key: line.key } },
        create: {
          listId,
          key: line.key,
          name: line.name,
          amount: line.amount,
          family: line.family,
          quantityLabel: line.quantityLabel,
          category: line.category,
          aisle: line.aisle,
          forMeals: line.from.join(", ").slice(0, 300),
          foodItemId: line.foodItemId,
          barcode: line.barcode,
          checked: line.checked,
          haveIt: line.haveIt,
          sortOrder: index,
        },
        update: {
          name: line.name,
          amount: line.amount,
          family: line.family,
          quantityLabel: line.quantityLabel,
          category: line.category,
          aisle: line.aisle,
          forMeals: line.from.join(", ").slice(0, 300),
          barcode: line.barcode,
          checked: line.checked,
          haveIt: line.haveIt,
          sortOrder: index,
        },
      }),
    ),
  ]);
  return merged.length;
}

/**
 * Make (or refresh) the grocery list for a date range. A live list for the
 * same range is regenerated in place, keeping ticks and manual items.
 */
export async function generateGroceryList(input: unknown): Promise<ActionResult<{ id: string; items: number }>> {
  const parsed = groceryGenerateSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const { fromDate, toDate } = parsed.data;
  if (!(await consumeRateLimit(`grocery-gen:${user.id}`, 30, 60_000))) {
    return fail("Too many refreshes — wait a minute");
  }

  const name =
    parsed.data.name ||
    (fromDate === toDate ? formatDay(fromDate, "EEE d MMM") : `${formatDay(fromDate, "d MMM")} – ${formatDay(toDate, "d MMM")}`);
  const existing = await prisma.groceryList.findFirst({ where: { userId: user.id, fromDate, toDate } });
  const list =
    existing ??
    (await prisma.groceryList.create({ data: { userId: user.id, name, fromDate, toDate } }));
  const items = await writeGeneratedItems(list.id, user.id, fromDate, toDate);
  await prisma.groceryList.update({ where: { id: list.id }, data: { updatedAt: new Date() } });
  revalidateGrocery();
  return succeed({ id: list.id, items });
}

export async function regenerateGroceryList(listId: string): Promise<ActionResult<{ id: string; items: number }>> {
  const user = await getCurrentUser();
  const list = await prisma.groceryList.findFirst({ where: { id: listId, userId: user.id } });
  if (!list) return fail("List not found");
  return generateGroceryList({ fromDate: list.fromDate, toDate: list.toDate, name: list.name });
}

export async function addManualGroceryItem(input: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = manualGroceryItemSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const list = await prisma.groceryList.findFirst({ where: { id: parsed.data.listId, userId: user.id }, select: { id: true } });
  if (!list) return fail("List not found");
  if ((await prisma.groceryItem.count({ where: { listId: list.id } })) >= MAX_ITEMS_PER_LIST) {
    return fail("This list is full");
  }
  const category = parsed.data.category ?? "other";
  const item = await prisma.groceryItem.create({
    data: {
      listId: list.id,
      key: `manual|${randomUUID()}`,
      name: parsed.data.name,
      quantityLabel: parsed.data.quantityLabel ?? "",
      category,
      aisle: aisleFor(category),
      manual: true,
      sortOrder: 10_000,
    },
  });
  revalidateGrocery();
  return succeed({ id: item.id });
}

export async function deleteManualGroceryItem(itemId: string): Promise<ActionResult<null>> {
  const user = await getCurrentUser();
  const result = await prisma.groceryItem.deleteMany({ where: { id: itemId, manual: true, list: { userId: user.id, deletedAt: null } } });
  if (result.count === 0) return fail("Item not found");
  revalidateGrocery();
  return succeed(null);
}

/**
 * Apply check-offs — a single tap online, or a whole outbox replayed after
 * reconnecting. Ops for items the user does not own, or that have been
 * removed, are dropped; an op older than the item's last change loses.
 */
export async function applyGroceryOps(input: unknown): Promise<ActionResult<{ applied: number; dropped: number }>> {
  const parsed = groceryOpsSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const ops = parsed.data as GroceryOp[];
  if (ops.length === 0) return succeed({ applied: 0, dropped: 0 });
  if (!(await consumeRateLimit(`grocery-ops:${user.id}`, 120, 60_000))) {
    return fail("Too many changes at once — try again in a minute");
  }

  const items = await prisma.groceryItem.findMany({
    where: { id: { in: [...new Set(ops.map((op) => op.itemId))] }, list: { userId: user.id, deletedAt: null } },
    select: { id: true, listId: true, updatedAt: true },
  });
  const changes = resolveOps(items, ops);
  await prisma.$transaction(
    changes.map((change) =>
      prisma.groceryItem.update({ where: { id: change.itemId }, data: { [change.field]: change.value } }),
    ),
  );
  if (changes.length > 0) revalidateGrocery();
  return succeed({ applied: changes.length, dropped: ops.length - changes.length });
}

/** Scan a product in the shop: tick off the matching line. */
export async function checkOffByBarcode(
  listId: string,
  code: string,
): Promise<ActionResult<{ itemId: string; name: string; alreadyChecked: boolean }>> {
  const user = await getCurrentUser();
  if (!/^\d{6,14}$/.test(code.replace(/\s/g, ""))) return fail("That doesn't look like a barcode");
  const list = await prisma.groceryList.findFirst({ where: { id: listId, userId: user.id }, select: { id: true } });
  if (!list) return fail("List not found");
  const items = await prisma.groceryItem.findMany({
    where: { listId: list.id, barcode: { not: null } },
    select: { id: true, name: true, barcode: true, checked: true },
  });
  const match = items.find((item) => barcodeMatches(item.barcode, code));
  if (!match) return fail("That product isn't on this list");
  if (!match.checked) await prisma.groceryItem.update({ where: { id: match.id }, data: { checked: true } });
  revalidateGrocery();
  return succeed({ itemId: match.id, name: match.name, alreadyChecked: match.checked });
}

/** Move a list to the Trash (restorable from Settings → Trash). */
export async function deleteGroceryList(listId: string): Promise<ActionResult<null>> {
  const user = await getCurrentUser();
  const result = await prisma.groceryList.updateMany({
    where: { id: listId, userId: user.id },
    data: { deletedAt: trashStamp() },
  });
  if (result.count === 0) return fail("List not found");
  revalidateGrocery();
  return succeed(null);
}
