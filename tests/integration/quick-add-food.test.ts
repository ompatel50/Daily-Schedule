/**
 * Quick Add Food, the database half: the review screen's Save, the label
 * scan it links, the same-step log, soft delete through the Trash, the
 * purge guard, and cross-user isolation. The model call is mocked; nothing
 * here touches the network.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { emptyExtraction } from "@/lib/logic/label-scan";
import { prisma, prismaIncludingTrashed } from "@/lib/prisma";
import { deleteFoodItem, saveScannedFood } from "@/server/actions/nutrition";
import { lookupBarcodeAction } from "@/server/actions/food-search";
import { emptyTrash, purgeTrashItem, restoreTrashItem } from "@/server/actions/trash";
import { searchEverything } from "@/server/queries";
import { lookupFoodByBarcode } from "@/server/food";
import { getLabelPhoto, runLabelExtraction, sweepAbandonedLabelScans } from "@/server/nutrition/label-scans";
import { getTrashPage, purgeExpiredTrash } from "@/server/trash";
import { actAs, resetDatabase, twoUsers, type User } from "./helpers";

let alice: User;
let bob: User;

const CODE = "0049000028911";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

function fakeModel(payload: unknown) {
  return {
    beta: {
      messages: {
        create: async () => ({ content: [{ type: "text", text: JSON.stringify(payload) }], stop_reason: "end_turn" }),
      },
    },
  } as never;
}

const label = {
  ...emptyExtraction(),
  readable: true,
  name: "Sparkling lemon soda",
  brand: "Example Co",
  servingSize: { amount: 1, unit: "can", text: "1 can" },
  servingSizeMetric: { value: 355, unit: "mL" },
  calories: { value: 140, unit: "kcal" },
  totalFat: { value: 0, unit: "g" },
  sodium: { value: 45, unit: "mg" },
  totalCarbs: { value: 39, unit: "g" },
  totalSugars: { value: 39, unit: "g" },
  addedSugars: { value: 39, unit: "g" },
  protein: { value: 0, unit: "g" },
};

function scanned(overrides: Record<string, unknown> = {}) {
  return {
    name: "Sparkling lemon soda",
    brand: "Example Co",
    barcode: CODE,
    basis: "per_serving",
    servingSize: 355,
    servingUnit: "ml",
    servingLabel: "1 can (355 mL)",
    calories: 140,
    protein: 0,
    carbs: 39,
    fat: 0,
    fiber: null,
    sugar: 39,
    sodium: 45,
    extraNutrients: { addedSugar: 39 },
    captureSource: "label_scan",
    ...overrides,
  };
}

beforeAll(async () => {
  await resetDatabase();
});

beforeEach(async () => {
  await resetDatabase();
  ({ alice, bob } = await twoUsers());
  actAs(alice);
});

describe("label scan → review → save", () => {
  it("records the scan as a draft, and Save creates the food, links the photo and logs it", async () => {
    const extracted = await runLabelExtraction(
      alice.id,
      { panel: { data: JPEG, mime: "image/jpeg" }, front: null, record: null, barcode: CODE },
      { client: fakeModel(label) },
    );
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;
    expect(extracted.draft).toMatchObject({ name: "Sparkling lemon soda", servingSize: 355, servingUnit: "ml", barcode: CODE });

    // Nothing is a food yet — extraction never auto-saves.
    expect(await prisma.foodItem.count({ where: { userId: alice.id } })).toBe(0);
    const draftScan = await prisma.foodLabelScan.findUniqueOrThrow({ where: { id: extracted.scanId } });
    expect(draftScan).toMatchObject({ userId: alice.id, foodItemId: null, status: "extracted", barcode: CODE });

    const saved = await saveScannedFood(
      scanned({
        labelScanId: extracted.scanId,
        log: { date: "2026-12-07", mealType: "lunch", quantity: 1, unit: "serving", idempotencyKey: "quick-add-key-1" },
      }),
    );
    expect(saved).toMatchObject({ ok: true, data: { logged: true, logError: null } });
    if (!saved.ok) return;

    const food = await prisma.foodItem.findUniqueOrThrow({ where: { id: saved.data.id } });
    expect(food).toMatchObject({
      userId: alice.id,
      isCustom: true,
      provider: "custom",
      captureSource: "label_scan",
      barcode: CODE,
      calories: 140,
      fiber: 0,
      // fiber was "not on the label": 6 of 7 core values supplied.
      completeness: 0.86,
    });
    expect(JSON.parse(food.extraNutrients ?? "{}")).toEqual({ addedSugar: 39 });

    const linked = await prisma.foodLabelScan.findUniqueOrThrow({ where: { id: extracted.scanId } });
    expect(linked.foodItemId).toBe(food.id);
    expect(await getLabelPhoto(alice.id, extracted.scanId)).toMatchObject({ mime: "image/jpeg" });

    const entries = await prisma.mealEntry.findMany({ where: { foodItemId: food.id }, include: { meal: true } });
    expect(entries).toHaveLength(1);
    expect(entries[0].meal).toMatchObject({ date: "2026-12-07", type: "lunch" });
    expect(entries[0].calories).toBe(140);
  });

  it("the saved food is found by its next scan (with its photo) and by global search", async () => {
    const extracted = await runLabelExtraction(
      alice.id,
      { panel: { data: JPEG, mime: "image/jpeg" }, front: null, record: null, barcode: CODE },
      { client: fakeModel(label) },
    );
    if (!extracted.ok) throw new Error("extraction failed");
    const saved = await saveScannedFood(scanned({ labelScanId: extracted.scanId }));
    expect(saved.ok).toBe(true);

    const lookup = await lookupBarcodeAction(CODE);
    expect(lookup.food).toMatchObject({ name: "Sparkling lemon soda", isCustom: true });
    expect(lookup.labelScanId).toBe(extracted.scanId);
    expect(lookup.captureSource).toBe("label_scan");

    const results = await searchEverything("lemon soda");
    expect(results.foods.map((food) => food.name)).toContain("Sparkling lemon soda");
  });

  it("a re-scan's Save updates the user's own food instead of duplicating it", async () => {
    const first = await saveScannedFood(scanned({ captureSource: "open_food_facts" }));
    if (!first.ok) throw new Error(first.error);
    const second = await saveScannedFood(scanned({ id: first.data.id, calories: 150, captureSource: "open_food_facts" }));
    expect(second).toMatchObject({ ok: true, data: { id: first.data.id } });
    expect(await prisma.foodItem.count({ where: { userId: alice.id } })).toBe(1);
    expect((await prisma.foodItem.findUniqueOrThrow({ where: { id: first.data.id } })).calories).toBe(150);
  });

  it("refuses another user's food id and another user's scan", async () => {
    actAs(bob);
    const bobs = await saveScannedFood(scanned());
    if (!bobs.ok) throw new Error(bobs.error);
    const bobScan = await prisma.foodLabelScan.create({ data: { userId: bob.id, model: "m" } });

    actAs(alice);
    expect(await saveScannedFood(scanned({ id: bobs.data.id }))).toMatchObject({ ok: false });
    expect(await saveScannedFood(scanned({ labelScanId: bobScan.id }))).toMatchObject({ ok: false });
    expect(await getLabelPhoto(alice.id, bobScan.id)).toBeNull();
    // Bob's row is untouched.
    expect((await prisma.foodItem.findUniqueOrThrow({ where: { id: bobs.data.id } })).userId).toBe(bob.id);
  });

  it("validates server-side: no calories, a bad source, or a non-positive serving are refused", async () => {
    expect(await saveScannedFood(scanned({ calories: null }))).toMatchObject({ ok: false });
    expect(await saveScannedFood(scanned({ captureSource: "guess" }))).toMatchObject({ ok: false });
    expect(await saveScannedFood(scanned({ servingSize: 0 }))).toMatchObject({ ok: false });
    expect(await saveScannedFood(scanned({ protein: -2 }))).toMatchObject({ ok: false });
  });

  it("sweeps scans that never became a food after 24 h, and keeps saved ones", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const abandoned = await prisma.foodLabelScan.create({ data: { userId: alice.id, model: "m", createdAt: old } });
    const saved = await saveScannedFood(scanned());
    if (!saved.ok) throw new Error(saved.error);
    const kept = await prisma.foodLabelScan.create({
      data: { userId: alice.id, model: "m", createdAt: old, foodItemId: saved.data.id },
    });
    expect(await sweepAbandonedLabelScans()).toBe(1);
    expect(await prisma.foodLabelScan.findUnique({ where: { id: abandoned.id } })).toBeNull();
    expect(await prisma.foodLabelScan.findUnique({ where: { id: kept.id } })).not.toBeNull();
  });
});

describe("foods are soft-deletable like everything else", () => {
  it("delete → hidden everywhere → listed in the Trash → restore brings it back", async () => {
    const saved = await saveScannedFood(scanned());
    if (!saved.ok) throw new Error(saved.error);
    const id = saved.data.id;

    expect(await deleteFoodItem(id)).toMatchObject({ ok: true });
    // The row still exists (soft) but every guarded read misses it.
    expect(await prismaIncludingTrashed.foodItem.findUnique({ where: { id } })).not.toBeNull();
    expect(await prisma.foodItem.findFirst({ where: { id } })).toBeNull();
    expect((await lookupFoodByBarcode(alice.id, CODE)).food?.id).not.toBe(id);
    expect((await searchEverything("lemon soda")).foods).toHaveLength(0);

    const trash = await getTrashPage();
    expect(trash.items).toContainEqual(expect.objectContaining({ model: "FoodItem", id, module: "Foods", title: "Sparkling lemon soda" }));

    expect(await restoreTrashItem("FoodItem", id)).toMatchObject({ ok: true });
    expect(await prisma.foodItem.findFirst({ where: { id } })).not.toBeNull();
  });

  it("purge removes the food and its label scans for good", async () => {
    const scan = await prisma.foodLabelScan.create({ data: { userId: alice.id, model: "m" } });
    const saved = await saveScannedFood(scanned({ labelScanId: scan.id }));
    if (!saved.ok) throw new Error(saved.error);
    await deleteFoodItem(saved.data.id);
    expect(await purgeTrashItem("FoodItem", saved.data.id)).toMatchObject({ ok: true });
    expect(await prismaIncludingTrashed.foodItem.findUnique({ where: { id: saved.data.id } })).toBeNull();
    expect(await prisma.foodLabelScan.findUnique({ where: { id: scan.id } })).toBeNull();
  });

  it("an in-use food can't be trashed; a trashed food that gained a reference is never purged into an FK error", async () => {
    const saved = await saveScannedFood(
      scanned({ log: { date: "2026-12-07", mealType: "snack", quantity: 1, unit: "serving", idempotencyKey: "quick-add-key-2" } }),
    );
    if (!saved.ok) throw new Error(saved.error);
    expect(await deleteFoodItem(saved.data.id)).toMatchObject({ ok: false });

    // Force the edge case (e.g. a template applied after trashing): trashed AND referenced.
    const longAgo = new Date(Date.now() - 60 * 86_400_000);
    await prismaIncludingTrashed.foodItem.update({ where: { id: saved.data.id }, data: { deletedAt: longAgo } });

    await expect(purgeExpiredTrash()).resolves.toBeGreaterThanOrEqual(0);
    expect(await purgeTrashItem("FoodItem", saved.data.id)).toMatchObject({ ok: false });
    await expect(emptyTrash()).resolves.toMatchObject({ ok: true });
    // Still there: the logged entry keeps its food.
    expect(await prismaIncludingTrashed.foodItem.findUnique({ where: { id: saved.data.id } })).not.toBeNull();
  });

  it("another user's food can't be deleted (a scoped no-op, as before)", async () => {
    actAs(bob);
    const bobs = await saveScannedFood(scanned());
    if (!bobs.ok) throw new Error(bobs.error);
    actAs(alice);
    await deleteFoodItem(bobs.data.id);
    expect((await prismaIncludingTrashed.foodItem.findUniqueOrThrow({ where: { id: bobs.data.id } })).deletedAt).toBeNull();
  });
});
