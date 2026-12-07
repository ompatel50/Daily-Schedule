/**
 * Phase 2 helpers against real PostgreSQL: "same as yesterday" (idempotent,
 * snapshot-preserving), history-based suggestions and the remaining-macros
 * helper, and water / caffeine quick taps writing the existing HealthMetric
 * types. Every read and write is checked for cross-user isolation.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/prisma";
import { exportBackup, importBackup } from "@/server/actions/backup";
import { copyMealFrom, logFood } from "@/server/actions/nutrition";
import { logQuickTap, saveQuickTapPresets, undoQuickTap } from "@/server/actions/quick-tap";
import { getMealHelpers, getQuickTapDay } from "@/server/nutrition/meal-helpers";
import { actAs, resetDatabase, twoUsers, type User } from "./helpers";

import type { FoodItem } from "@prisma/client";

let alice: User;
let bob: User;
let oats: FoodItem;
let chicken: FoodItem;

const DAY = "2026-07-30";
const YESTERDAY = "2026-07-29";

async function food(userId: string, name: string, macros: { calories: number; protein: number; carbs: number; fat: number }) {
  return prisma.foodItem.create({
    data: { userId, name, provider: "custom", isCustom: true, basis: "per_serving", servingSize: 1, servingUnit: "serving", ...macros },
  });
}

async function log(foodItem: FoodItem, date: string, mealType: "breakfast" | "lunch" | "dinner", key: string) {
  const result = await logFood({ date, mealType, foodItemId: foodItem.id, quantity: 1, unit: "serving", idempotencyKey: key });
  expect(result.ok).toBe(true);
}

beforeEach(async () => {
  await resetDatabase();
  ({ alice, bob } = await twoUsers());
  actAs(alice);
  oats = await food(alice.id, "Alice oats", { calories: 300, protein: 10, carbs: 54, fat: 6 });
  chicken = await food(alice.id, "Alice chicken", { calories: 250, protein: 45, carbs: 0, fat: 5 });
});

describe("copyMealFrom", () => {
  it("copies yesterday's meal once, however many times it is tapped", async () => {
    await log(oats, YESTERDAY, "breakfast", "seed-oats-0001");
    await log(chicken, YESTERDAY, "breakfast", "seed-chkn-0001");

    const first = await copyMealFrom({ fromDate: YESTERDAY, toDate: DAY, mealType: "breakfast" });
    expect(first).toMatchObject({ ok: true, data: { added: 2, skipped: 0 } });
    const second = await copyMealFrom({ fromDate: YESTERDAY, toDate: DAY, mealType: "breakfast" });
    expect(second).toMatchObject({ ok: true, data: { added: 0, skipped: 2 } });

    const copied = await prisma.mealEntry.findMany({ where: { meal: { userId: alice.id, date: DAY } } });
    expect(copied).toHaveLength(2);
    // The day summary was recomputed once the batch landed.
    const summary = await prisma.calendarDaySummary.findFirst({ where: { userId: alice.id, date: DAY } });
    expect(summary?.calories).toBe(550);
  });

  it("carries the snapshot forward: editing the food later changes nothing copied", async () => {
    await log(oats, YESTERDAY, "breakfast", "seed-oats-0002");
    await prisma.foodItem.update({ where: { id: oats.id }, data: { calories: 999, name: "Renamed" } });
    await copyMealFrom({ fromDate: YESTERDAY, toDate: DAY, mealType: "breakfast" });
    const [entry] = await prisma.mealEntry.findMany({ where: { meal: { userId: alice.id, date: DAY } } });
    expect(entry.calories).toBe(300);
    expect(entry.foodNameAtLog).toBe("Alice oats");
  });

  it("never copies another user's meal", async () => {
    actAs(bob);
    const bobFood = await food(bob.id, "Bob toast", { calories: 200, protein: 6, carbs: 30, fat: 4 });
    await log(bobFood, YESTERDAY, "breakfast", "bob-toast-0001");
    actAs(alice);
    const result = await copyMealFrom({ fromDate: YESTERDAY, toDate: DAY, mealType: "breakfast" });
    expect(result.ok).toBe(false);
    expect(await prisma.mealEntry.count({ where: { meal: { userId: alice.id } } })).toBe(0);
  });

  it("rejects invalid input", async () => {
    expect((await copyMealFrom({ fromDate: DAY, toDate: DAY, mealType: "breakfast" })).ok).toBe(false);
    expect((await copyMealFrom({ fromDate: "yesterday", toDate: DAY, mealType: "breakfast" })).ok).toBe(false);
  });
});

describe("getMealHelpers", () => {
  it("offers yesterday's meal and the user's own regulars, never another user's", async () => {
    await log(oats, "2026-07-27", "breakfast", "hist-oats-0001");
    await log(oats, "2026-07-28", "breakfast", "hist-oats-0002");
    await log(oats, YESTERDAY, "breakfast", "hist-oats-0003");

    actAs(bob);
    const bobFood = await food(bob.id, "Bob pancakes", { calories: 500, protein: 10, carbs: 80, fat: 15 });
    for (const [i, date] of ["2026-07-27", "2026-07-28", YESTERDAY].entries()) {
      await log(bobFood, date, "breakfast", `bob-pancake-${i}000`);
    }
    actAs(alice);

    const view = await getMealHelpers(DAY);
    const breakfast = view.slots.find((slot) => slot.mealType === "breakfast")!;
    expect(breakfast.copySource).toMatchObject({ date: YESTERDAY, label: "yesterday", entryCount: 1 });
    expect(breakfast.suggestions.map((s) => s.name)).toEqual(["Alice oats"]);
    expect(JSON.stringify(view)).not.toContain("Bob pancakes");
  });

  it("drops a suggestion once it is logged today, and a suggestion tap is idempotent", async () => {
    await log(oats, "2026-07-28", "breakfast", "hist-oats-0004");
    await log(oats, YESTERDAY, "breakfast", "hist-oats-0005");
    const key = `sug:${DAY}:breakfast:${oats.id}`;
    await log(oats, DAY, "breakfast", key);
    const replay = await logFood({ date: DAY, mealType: "breakfast", foodItemId: oats.id, quantity: 1, unit: "serving", idempotencyKey: key });
    expect(replay).toMatchObject({ ok: true, data: { duplicate: true } });

    const view = await getMealHelpers(DAY);
    expect(view.slots.find((slot) => slot.mealType === "breakfast")!.suggestions).toEqual([]);
  });

  it("ranks the user's own foods against what's left of the targets", async () => {
    for (const metric of ["calories", "protein"] as const) {
      await prisma.goal.create({
        data: {
          userId: alice.id,
          domain: "nutrition",
          metric,
          label: metric,
          target: metric === "calories" ? 2000 : 150,
          source: metric,
          direction: metric === "calories" ? "lte" : "gte",
        },
      });
    }
    for (const date of ["2026-07-27", "2026-07-28"]) {
      await log(oats, date, "breakfast", `fit-oats-${date}`);
      await log(chicken, date, "dinner", `fit-chkn-${date}`);
    }
    // Today: 1700 kcal and 60 g protein eaten → 300 kcal / 90 g left.
    const big = await food(alice.id, "Big lunch", { calories: 1700, protein: 60, carbs: 200, fat: 60 });
    await log(big, DAY, "lunch", "today-big-0001");

    const view = await getMealHelpers(DAY);
    expect(view.remaining.find((row) => row.key === "protein")?.remaining).toBe(90);
    expect(view.fits.status).toBe("ok");
    if (view.fits.status === "ok") {
      expect(view.fits.suggestions[0].name).toBe("Alice chicken");
      expect(view.fits.suggestions.every((s) => s.macros.calories <= 300 * 1.05 + 25)).toBe(true);
    }
  });

  it("has helpful empty states with no history and no targets", async () => {
    const view = await getMealHelpers(DAY);
    expect(view.hasHistory).toBe(false);
    expect(view.slots.every((slot) => slot.copySource === null && slot.suggestions.length === 0)).toBe(true);
    expect(view.fits.status).toBe("no_targets");
  });
});

describe("quick taps", () => {
  it("writes hydration_ml rows, is idempotent per key, and sums with a manual entry", async () => {
    const tap = { date: DAY, kind: "water", amount: 250, idempotencyKey: "tap-key-00000001" };
    const first = await logQuickTap(tap);
    const replay = await logQuickTap(tap);
    expect(first).toMatchObject({ ok: true, data: { duplicate: false } });
    expect(replay).toMatchObject({ ok: true, data: { duplicate: true } });
    await logQuickTap({ ...tap, amount: 500, idempotencyKey: "tap-key-00000002" });

    const rows = await prisma.healthMetric.findMany({ where: { userId: alice.id, type: "hydration_ml" } });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.source === "manual" && row.unit === "ml")).toBe(true);

    const view = await getQuickTapDay(DAY);
    expect(view.water.total).toBe(750);
    expect(view.taps).toHaveLength(2);

    // The day's facts see it through the same aggregation as everything else.
    const summary = await prisma.calendarDaySummary.findFirst({ where: { userId: alice.id, date: DAY } });
    expect(summary?.hydrationMl).toBe(750);
  });

  it("does not double count an Apple Health import of the same water", async () => {
    await logQuickTap({ date: DAY, kind: "water", amount: 500, idempotencyKey: "tap-key-00000003" });
    await prisma.healthMetric.create({
      data: { userId: alice.id, date: DAY, type: "hydration_ml", value: 600, unit: "ml", source: "apple_health", sourceApp: "Health", fingerprint: "apple|water|1" },
    });
    expect((await getQuickTapDay(DAY)).water.total).toBe(600);
  });

  it("totals caffeine and notes late caffeine in the user's timezone", async () => {
    await prisma.user.update({ where: { id: alice.id }, data: { timezone: "UTC" } });
    await prisma.healthMetric.createMany({
      data: [
        { userId: alice.id, date: DAY, type: "caffeine_mg", value: 95, unit: "mg", source: "manual", fingerprint: "tap|caf-morning", recordedAt: new Date(`${DAY}T08:00:00Z`) },
        { userId: alice.id, date: DAY, type: "caffeine_mg", value: 63, unit: "mg", source: "manual", fingerprint: "tap|caf-late-01", recordedAt: new Date(`${DAY}T16:30:00Z`) },
      ],
    });
    const view = await getQuickTapDay(DAY);
    expect(view.caffeine).toMatchObject({ total: 158, late: 63 });
    expect(view.caffeine.note).toMatch(/^63 mg after 2 pm/);
  });

  it("undo removes only the user's own tap rows, never an import", async () => {
    const tap = await logQuickTap({ date: DAY, kind: "caffeine", amount: 95, idempotencyKey: "tap-key-00000004" });
    if (!tap.ok) throw new Error(tap.error);
    const imported = await prisma.healthMetric.create({
      data: { userId: alice.id, date: DAY, type: "caffeine_mg", value: 80, unit: "mg", source: "apple_health", fingerprint: "apple|caf|1" },
    });

    expect((await undoQuickTap(imported.id)).ok).toBe(false);

    actAs(bob);
    expect((await undoQuickTap(tap.data.id)).ok).toBe(false);
    expect((await getQuickTapDay(DAY)).taps).toEqual([]);

    actAs(alice);
    expect((await undoQuickTap(tap.data.id)).ok).toBe(true);
    expect(await prisma.healthMetric.count({ where: { userId: alice.id } })).toBe(1);
  });

  it("validates taps and saves presets per user", async () => {
    expect((await logQuickTap({ date: DAY, kind: "water", amount: 99999, idempotencyKey: "tap-key-00000005" })).ok).toBe(false);
    expect((await logQuickTap({ date: DAY, kind: "beer", amount: 1, idempotencyKey: "tap-key-00000006" })).ok).toBe(false);
    expect((await saveQuickTapPresets({ water: [], caffeine: [{ label: "x", amount: 1 }], lateCaffeineMinute: 600 })).ok).toBe(false);

    const saved = await saveQuickTapPresets({
      water: [{ label: "Bottle", amount: 750 }],
      caffeine: [{ label: "Tea", amount: 47 }],
      lateCaffeineMinute: 15 * 60,
    });
    expect(saved.ok).toBe(true);
    expect((await getQuickTapDay(DAY)).presets.water).toEqual([{ label: "Bottle", amount: 750 }]);

    actAs(bob);
    expect((await getQuickTapDay(DAY)).presets.water[0].amount).toBe(250);
  });

  it("presets and taps travel in a backup into another account", async () => {
    await saveQuickTapPresets({ water: [{ label: "Flask", amount: 600 }], caffeine: [{ label: "Tea", amount: 47 }], lateCaffeineMinute: 900 });
    await logQuickTap({ date: DAY, kind: "water", amount: 600, idempotencyKey: "tap-key-00000007" });
    const exported = await exportBackup();
    if (!exported.ok) throw new Error(exported.error);

    actAs(bob);
    expect((await importBackup(exported.data, "merge")).ok).toBe(true);
    const view = await getQuickTapDay(DAY);
    expect(view.presets.water).toEqual([{ label: "Flask", amount: 600 }]);
    expect(view.water.total).toBe(600);
  });
});
