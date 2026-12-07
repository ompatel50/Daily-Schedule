"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser, prisma } from "@/lib/db";
import {
  fail,
  fromZod,
  planTemplateSchema,
  plannedMealSchema,
  succeed,
  type ActionResult,
} from "@/lib/validation";
import type { FoodProviderId } from "@/lib/logic/food";
import { logFood } from "@/server/actions/nutrition";
import { materializeFood } from "@/server/food";

/**
 * The meal plan. A planned meal is an intention, not a log: it never counts
 * toward the day's totals. Marking it eaten logs it through `logFood` with
 * the idempotency key `plan:<id>` — the one path that writes entries, fires
 * `meal.created` and recomputes the day — so a double tap or a retry after a
 * dropped connection logs it once.
 */

function revalidatePlan() {
  revalidatePath("/nutrition/plan");
  revalidatePath("/nutrition/grocery");
}

async function ownFood(userId: string, foodItemId: string) {
  return prisma.foodItem.findFirst({
    where: { id: foodItemId, OR: [{ userId: null }, { userId }] },
    select: { id: true },
  });
}

export async function addPlannedMeal(input: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = plannedMealSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const { date, mealType, quantity, unit, note } = parsed.data;
  if (!parsed.data.foodItemId && !parsed.data.externalId) return fail("Pick a food first");
  const food = await materializeFood(
    (parsed.data.provider ?? "local") as FoodProviderId,
    parsed.data.externalId ?? null,
    parsed.data.foodItemId ?? null,
    user.id,
  );
  if (!food) return fail("Food not found");
  const foodItemId = food.id;
  const count = await prisma.plannedMeal.count({ where: { userId: user.id, date } });
  if (count >= 60) return fail("That day already has 60 planned items");
  const row = await prisma.plannedMeal.create({
    data: { userId: user.id, date, mealType, foodItemId, quantity, unit, note: note ?? null, sortOrder: count },
  });
  revalidatePlan();
  return succeed({ id: row.id });
}

/** Put every item of a saved meal template on a day. */
export async function planFromTemplate(input: unknown): Promise<ActionResult<{ added: number }>> {
  const parsed = planTemplateSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const template = await prisma.mealTemplate.findFirst({
    where: { id: parsed.data.templateId, userId: user.id },
    include: { items: true },
  });
  if (!template) return fail("Saved meal not found");
  if (template.items.length === 0) return fail("That saved meal is empty");
  const mealType = parsed.data.mealType ?? template.mealType;
  const count = await prisma.plannedMeal.count({ where: { userId: user.id, date: parsed.data.date } });
  await prisma.plannedMeal.createMany({
    data: template.items.map((item, index) => ({
      userId: user.id,
      date: parsed.data.date,
      mealType,
      foodItemId: item.foodItemId,
      quantity: item.quantity,
      unit: item.unit,
      templateId: template.id,
      sortOrder: count + index,
    })),
  });
  revalidatePlan();
  return succeed({ added: template.items.length });
}

export async function updatePlannedMeal(
  id: string,
  input: { quantity?: number; unit?: string; date?: string; mealType?: string },
): Promise<ActionResult<null>> {
  const user = await getCurrentUser();
  const row = await prisma.plannedMeal.findFirst({ where: { id, userId: user.id } });
  if (!row) return fail("Planned meal not found");
  if (row.status === "eaten") return fail("Already eaten — edit the logged entry instead");
  const parsed = plannedMealSchema.safeParse({
    date: input.date ?? row.date,
    mealType: input.mealType ?? row.mealType,
    foodItemId: row.foodItemId,
    quantity: input.quantity ?? row.quantity,
    unit: input.unit ?? row.unit,
    note: row.note,
  });
  if (!parsed.success) return fromZod(parsed.error);
  await prisma.plannedMeal.update({
    where: { id },
    data: {
      date: parsed.data.date,
      mealType: parsed.data.mealType,
      quantity: parsed.data.quantity,
      unit: parsed.data.unit,
    },
  });
  revalidatePlan();
  return succeed(null);
}

/**
 * Mark a planned meal eaten: logs it via logFood (idempotent on `plan:<id>`)
 * and links the entry. Calling it twice logs once.
 */
export async function markPlannedMealEaten(id: string): Promise<ActionResult<{ mealId: string; duplicate: boolean }>> {
  const user = await getCurrentUser();
  const row = await prisma.plannedMeal.findFirst({ where: { id, userId: user.id } });
  if (!row) return fail("Planned meal not found");

  const idempotencyKey = `plan:${row.id}`;
  const result = await logFood({
    date: row.date,
    mealType: row.mealType,
    foodItemId: row.foodItemId,
    quantity: row.quantity,
    unit: row.unit,
    idempotencyKey,
  });
  if (!result.ok) return result;

  const entry = await prisma.mealEntry.findFirst({
    where: { mealId: result.data.mealId, idempotencyKey },
    select: { id: true },
  });
  await prisma.plannedMeal.update({
    where: { id: row.id },
    data: { status: "eaten", eatenAt: row.eatenAt ?? new Date(), mealEntryId: entry?.id ?? row.mealEntryId },
  });
  revalidatePlan();
  return result;
}

/** Skip, or put a skipped meal back to planned. Eaten meals stay eaten. */
export async function setPlannedMealSkipped(id: string, skipped: boolean): Promise<ActionResult<null>> {
  const user = await getCurrentUser();
  const result = await prisma.plannedMeal.updateMany({
    where: { id, userId: user.id, status: { not: "eaten" } },
    data: { status: skipped ? "skipped" : "planned" },
  });
  if (result.count === 0) return fail("Planned meal not found");
  revalidatePlan();
  return succeed(null);
}

/**
 * Remove a planned meal. Plans are cheap to recreate, so this is a hard
 * delete with an Undo toast (`restorePlannedMeal`) rather than the Trash.
 * An eaten meal's logged entry is not touched.
 */
export async function deletePlannedMeal(id: string): Promise<ActionResult<PlannedMealSnapshot>> {
  const user = await getCurrentUser();
  const row = await prisma.plannedMeal.findFirst({ where: { id, userId: user.id } });
  if (!row) return fail("Planned meal not found");
  await prisma.plannedMeal.delete({ where: { id: row.id } });
  revalidatePlan();
  return succeed({
    date: row.date,
    mealType: row.mealType,
    foodItemId: row.foodItemId,
    quantity: row.quantity,
    unit: row.unit,
    status: row.status,
    mealEntryId: row.mealEntryId,
    note: row.note,
    sortOrder: row.sortOrder,
  });
}

export interface PlannedMealSnapshot {
  date: string;
  mealType: string;
  foodItemId: string;
  quantity: number;
  unit: string;
  status: string;
  mealEntryId: string | null;
  note: string | null;
  sortOrder: number;
}

/** Undo for `deletePlannedMeal`. */
export async function restorePlannedMeal(snapshot: PlannedMealSnapshot): Promise<ActionResult<{ id: string }>> {
  const parsed = plannedMealSchema.safeParse(snapshot);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const foodItemId = parsed.data.foodItemId;
  if (!foodItemId || !(await ownFood(user.id, foodItemId))) return fail("Food not found");
  const status = ["planned", "eaten", "skipped"].includes(snapshot.status) ? snapshot.status : "planned";
  const row = await prisma.plannedMeal.create({
    data: {
      userId: user.id,
      date: parsed.data.date,
      mealType: parsed.data.mealType,
      foodItemId,
      quantity: parsed.data.quantity,
      unit: parsed.data.unit,
      note: parsed.data.note ?? null,
      status,
      mealEntryId: typeof snapshot.mealEntryId === "string" ? snapshot.mealEntryId : null,
      sortOrder: Number.isFinite(snapshot.sortOrder) ? snapshot.sortOrder : 0,
    },
  });
  revalidatePlan();
  return succeed({ id: row.id });
}
