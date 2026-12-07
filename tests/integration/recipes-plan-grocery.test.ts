/**
 * Phase 3 against real PostgreSQL: recipes (a recipe IS a food, editing never
 * rewrites history, Trash restore/purge take the backing food along), the
 * meal plan (planned never counts; marking eaten logs once through logFood)
 * and grocery lists (recipes expanded, units merged, ticks kept on
 * regenerate, offline ops last-write-wins, barcode check-off). Every path is
 * checked for cross-user isolation, and all of it survives a backup.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/prisma";
import { exportBackup, importBackup } from "@/server/actions/backup";
import {
  addManualGroceryItem,
  applyGroceryOps,
  checkOffByBarcode,
  deleteGroceryList,
  generateGroceryList,
  regenerateGroceryList,
} from "@/server/actions/grocery";
import {
  addPlannedMeal,
  deletePlannedMeal,
  markPlannedMealEaten,
  planFromTemplate,
  restorePlannedMeal,
  setPlannedMealSkipped,
} from "@/server/actions/meal-plan";
import { deleteFoodItem, logFood, saveFoodItem, saveMealAsTemplate } from "@/server/actions/nutrition";
import { deleteRecipe, parsePastedIngredients, saveRecipe } from "@/server/actions/recipes";
import { purgeTrashItem, restoreTrashItem } from "@/server/actions/trash";
import { getGroceryLists, getPlanWeek, getRecipes } from "@/server/nutrition/plan-queries";
import { searchEverything } from "@/server/queries";
import { actAs, resetDatabase, twoUsers, type User } from "./helpers";

import type { FoodItem } from "@prisma/client";

let alice: User;
let bob: User;
let rice: FoodItem;
let chicken: FoodItem;
let oil: FoodItem;

const DAY = "2026-08-03";

async function per100g(
  userId: string,
  name: string,
  macros: { calories: number; protein: number; carbs: number; fat: number },
  extra: Partial<{ category: string; barcode: string }> = {},
) {
  return prisma.foodItem.create({
    data: {
      userId,
      name,
      provider: "custom",
      isCustom: true,
      basis: "per_100g",
      servingSize: 100,
      servingUnit: "g",
      searchKey: name.toLowerCase(),
      ...macros,
      ...extra,
    },
  });
}

async function makeCurry(servings = 4, cookedWeightG: number | null = 1000) {
  const result = await saveRecipe({
    name: "Chicken rice",
    servings,
    cookedWeightG,
    ingredients: [
      { foodItemId: rice.id, quantity: 400, unit: "g" },
      { foodItemId: chicken.id, quantity: 500, unit: "g" },
    ],
  });
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

beforeEach(async () => {
  await resetDatabase();
  ({ alice, bob } = await twoUsers());
  actAs(alice);
  rice = await per100g(alice.id, "Basmati rice", { calories: 350, protein: 8, carbs: 78, fat: 1 }, { category: "grain" });
  chicken = await per100g(alice.id, "Chicken breast", { calories: 120, protein: 23, carbs: 0, fat: 2 }, {
    category: "protein",
    barcode: "0012345678905",
  });
  oil = await per100g(alice.id, "Olive oil", { calories: 884, protein: 0, carbs: 0, fat: 100 }, { category: "fat" });
});

describe("recipes", () => {
  it("saves a recipe as a food, per serving, loggable by serving or by gram", async () => {
    const { foodItemId } = await makeCurry();
    const food = await prisma.foodItem.findUniqueOrThrow({ where: { id: foodItemId } });
    // 400 g rice (1400 kcal) + 500 g chicken (600 kcal) = 2000 kcal / 4 servings.
    expect(food).toMatchObject({ captureSource: "recipe", basis: "per_serving", calories: 500, servingSize: 250, servingUnit: "g" });
    expect(food.userId).toBe(alice.id);

    expect((await logFood({ date: DAY, mealType: "dinner", foodItemId, quantity: 1, unit: "serving", idempotencyKey: "rcp-serving-1" })).ok).toBe(true);
    // 100 g of a 250 g serving = 200 kcal.
    expect((await logFood({ date: DAY, mealType: "dinner", foodItemId, quantity: 100, unit: "g", idempotencyKey: "rcp-grams-01" })).ok).toBe(true);
    const entries = await prisma.mealEntry.findMany({ where: { foodItemId }, orderBy: { calories: "desc" } });
    expect(entries.map((entry) => entry.calories)).toEqual([500, 200]);
  });

  it("without a cooked weight it is loggable by serving only", async () => {
    const { foodItemId } = await makeCurry(4, null);
    const food = await prisma.foodItem.findUniqueOrThrow({ where: { id: foodItemId } });
    expect(food.servingUnit).toBe("serving");
    const byGram = await logFood({ date: DAY, mealType: "dinner", foodItemId, quantity: 100, unit: "g", idempotencyKey: "rcp-grams-02" });
    expect(byGram.ok).toBe(false);
  });

  it("editing a recipe never rewrites what was already logged", async () => {
    const { id, foodItemId } = await makeCurry();
    await logFood({ date: DAY, mealType: "dinner", foodItemId, quantity: 1, unit: "serving", idempotencyKey: "rcp-before-1" });
    const edited = await saveRecipe({
      id,
      name: "Chicken rice (oily)",
      servings: 4,
      cookedWeightG: 1050,
      ingredients: [
        { foodItemId: rice.id, quantity: 400, unit: "g" },
        { foodItemId: chicken.id, quantity: 500, unit: "g" },
        { foodItemId: oil.id, quantity: 50, unit: "g" },
      ],
    });
    expect(edited).toMatchObject({ ok: true, data: { foodItemId } });
    const [entry] = await prisma.mealEntry.findMany({ where: { foodItemId } });
    expect(entry.calories).toBe(500);
    expect(entry.foodNameAtLog).toBe("Chicken rice");
    const food = await prisma.foodItem.findUniqueOrThrow({ where: { id: foodItemId } });
    expect(food.calories).toBe(Math.round((2000 + 442) / 4));
    expect(await prisma.recipeIngredient.count({ where: { recipeId: id } })).toBe(3);
  });

  it("refuses a recipe that contains itself, and edits through the food editor", async () => {
    const { id, foodItemId } = await makeCurry();
    const loop = await saveRecipe({ id, name: "Loop", servings: 1, ingredients: [{ foodItemId, quantity: 1, unit: "serving" }] });
    expect(loop.ok).toBe(false);
    expect((await deleteFoodItem(foodItemId)).ok).toBe(false);
    const viaFoodEditor = await saveFoodItem({
      id: foodItemId,
      name: "Hijack",
      basis: "per_serving",
      servingSize: 1,
      servingUnit: "serving",
      calories: 1,
      protein: 0,
      carbs: 0,
      fat: 0,
    });
    expect(viaFoodEditor.ok).toBe(false);
    expect((await prisma.foodItem.findUniqueOrThrow({ where: { id: foodItemId } })).name).toBe("Chicken rice");
  });

  it("is private: another user can neither use the ingredients nor see or edit the recipe", async () => {
    const { id } = await makeCurry();
    actAs(bob);
    expect((await saveRecipe({ name: "Stolen", servings: 1, ingredients: [{ foodItemId: rice.id, quantity: 100, unit: "g" }] })).ok).toBe(false);
    expect((await saveRecipe({ id, name: "Renamed", servings: 1, ingredients: [{ foodItemId: rice.id, quantity: 1, unit: "g" }] })).ok).toBe(false);
    expect((await deleteRecipe(id)).ok).toBe(false);
    expect(await getRecipes()).toEqual([]);
    const search = await searchEverything("chicken rice");
    expect(search.recipes).toEqual([]);
    actAs(alice);
    expect((await prisma.recipe.findUniqueOrThrow({ where: { id } })).name).toBe("Chicken rice");
  });

  it("is found by search under Recipes, not duplicated under Foods", async () => {
    const { id, foodItemId } = await makeCurry();
    const rows = await searchEverything("chicken rice");
    expect(rows.recipes.map((row) => row.id)).toEqual([id]);
    expect(rows.foods.map((row) => row.id)).not.toContain(foodItemId);
    // Ingredient names are searchable too.
    expect((await searchEverything("basmati")).recipes.map((row) => row.id)).toEqual([id]);
  });

  it("goes to the Trash with its food, restores together, and purges together", async () => {
    const { id, foodItemId } = await makeCurry();
    expect((await deleteRecipe(id)).ok).toBe(true);
    expect(await getRecipes()).toEqual([]);
    expect(await prisma.foodItem.findFirst({ where: { id: foodItemId } })).toBeNull();

    expect((await restoreTrashItem("Recipe", id)).ok).toBe(true);
    expect((await getRecipes()).map((recipe) => recipe.id)).toEqual([id]);
    expect(await prisma.foodItem.findFirst({ where: { id: foodItemId } })).not.toBeNull();

    await deleteRecipe(id);
    expect((await purgeTrashItem("Recipe", id)).ok).toBe(true);
    expect(await prisma.recipeIngredient.count()).toBe(0);
    const { prismaIncludingTrashed } = await import("@/lib/prisma");
    expect(await prismaIncludingTrashed.foodItem.findFirst({ where: { id: foodItemId } })).toBeNull();
  });

  it("keeps a logged recipe in the Trash rather than purging history", async () => {
    const { id, foodItemId } = await makeCurry();
    await logFood({ date: DAY, mealType: "dinner", foodItemId, quantity: 1, unit: "serving", idempotencyKey: "rcp-keep-001" });
    await deleteRecipe(id);
    expect((await purgeTrashItem("Recipe", id)).ok).toBe(false);
    expect(await prisma.mealEntry.count({ where: { foodItemId } })).toBe(1);
  });

  it("reads a pasted list and matches only this user's and bundled foods", async () => {
    actAs(bob);
    await per100g(bob.id, "Bob basmati rice", { calories: 1, protein: 0, carbs: 0, fat: 0 });
    actAs(alice);
    const result = await parsePastedIngredients({ text: "Ingredients:\n200 g basmati rice\n1 tbsp olive oil\n- salt" });
    if (!result.ok) throw new Error(result.error);
    const [riceLine, oilLine, salt] = result.data.lines;
    expect(riceLine).toMatchObject({ quantity: 200, unit: "g", status: "parsed" });
    expect(riceLine.candidates.map((candidate) => candidate.id)).toEqual([rice.id]);
    expect(oilLine).toMatchObject({ quantity: 1, unit: "tbsp" });
    expect(oilLine.candidates[0]?.id).toBe(oil.id);
    expect(salt).toMatchObject({ status: "name_only", candidates: [] });
    // Nothing was saved.
    expect(await prisma.recipe.count()).toBe(0);
  });
});

describe("meal plan", () => {
  it("does not count until marked eaten, and marking eaten logs exactly once", async () => {
    const planned = await addPlannedMeal({ date: DAY, mealType: "lunch", foodItemId: chicken.id, quantity: 200, unit: "g" });
    if (!planned.ok) throw new Error(planned.error);
    expect(await prisma.mealEntry.count()).toBe(0);

    const first = await markPlannedMealEaten(planned.data.id);
    const second = await markPlannedMealEaten(planned.data.id);
    expect(first).toMatchObject({ ok: true, data: { duplicate: false } });
    expect(second).toMatchObject({ ok: true, data: { duplicate: true } });
    const entries = await prisma.mealEntry.findMany({ where: { meal: { userId: alice.id, date: DAY } } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ calories: 240, idempotencyKey: `plan:${planned.data.id}` });
    const row = await prisma.plannedMeal.findUniqueOrThrow({ where: { id: planned.data.id } });
    expect(row).toMatchObject({ status: "eaten", mealEntryId: entries[0].id });
    const summary = await prisma.calendarDaySummary.findFirst({ where: { userId: alice.id, date: DAY } });
    expect(summary?.calories).toBe(240);
  });

  it("skips, unskips, deletes and restores; eaten stays eaten", async () => {
    const planned = await addPlannedMeal({ date: DAY, mealType: "dinner", foodItemId: rice.id, quantity: 100, unit: "g" });
    if (!planned.ok) throw new Error(planned.error);
    expect((await setPlannedMealSkipped(planned.data.id, true)).ok).toBe(true);
    expect((await getPlanWeek(DAY)).meals[0].status).toBe("skipped");
    await setPlannedMealSkipped(planned.data.id, false);

    const removed = await deletePlannedMeal(planned.data.id);
    if (!removed.ok) throw new Error(removed.error);
    expect(await prisma.plannedMeal.count()).toBe(0);
    expect((await restorePlannedMeal(removed.data)).ok).toBe(true);
    expect((await getPlanWeek(DAY)).meals).toHaveLength(1);

    const [row] = await prisma.plannedMeal.findMany();
    await markPlannedMealEaten(row.id);
    expect((await setPlannedMealSkipped(row.id, true)).ok).toBe(false);
  });

  it("plans a whole saved meal at once", async () => {
    await logFood({ date: "2026-08-01", mealType: "breakfast", foodItemId: rice.id, quantity: 80, unit: "g", idempotencyKey: "tmpl-seed-01" });
    await logFood({ date: "2026-08-01", mealType: "breakfast", foodItemId: oil.id, quantity: 5, unit: "g", idempotencyKey: "tmpl-seed-02" });
    const meal = await prisma.meal.findFirstOrThrow({ where: { userId: alice.id, date: "2026-08-01" } });
    const template = await saveMealAsTemplate(meal.id, "Rice bowl");
    if (!template.ok) throw new Error(template.error);
    const result = await planFromTemplate({ templateId: template.data.id, date: DAY });
    expect(result).toMatchObject({ ok: true, data: { added: 2 } });
    expect((await getPlanWeek(DAY)).meals.map((plannedMeal) => plannedMeal.name).sort()).toEqual(["Basmati rice", "Olive oil"]);
  });

  it("is private to each user", async () => {
    const planned = await addPlannedMeal({ date: DAY, mealType: "lunch", foodItemId: chicken.id, quantity: 1, unit: "g" });
    if (!planned.ok) throw new Error(planned.error);
    actAs(bob);
    expect((await addPlannedMeal({ date: DAY, mealType: "lunch", foodItemId: chicken.id, quantity: 1, unit: "g" })).ok).toBe(false);
    expect((await markPlannedMealEaten(planned.data.id)).ok).toBe(false);
    expect((await deletePlannedMeal(planned.data.id)).ok).toBe(false);
    expect((await setPlannedMealSkipped(planned.data.id, true)).ok).toBe(false);
    expect((await getPlanWeek(DAY)).meals).toEqual([]);
    expect(await prisma.mealEntry.count()).toBe(0);
  });
});

describe("grocery list", () => {
  async function planWeek() {
    const { foodItemId } = await makeCurry(4, 1000);
    // Two servings of a four-serving recipe = half of every ingredient.
    await addPlannedMeal({ date: DAY, mealType: "dinner", foodItemId, quantity: 2, unit: "serving" });
    // 250 g of the cooked dish = one serving = a quarter of every ingredient.
    await addPlannedMeal({ date: "2026-08-04", mealType: "lunch", foodItemId, quantity: 250, unit: "g" });
    await addPlannedMeal({ date: "2026-08-05", mealType: "dinner", foodItemId: chicken.id, quantity: 0.3, unit: "kg" });
    const skipped = await addPlannedMeal({ date: "2026-08-05", mealType: "lunch", foodItemId: oil.id, quantity: 20, unit: "g" });
    if (skipped.ok) await setPlannedMealSkipped(skipped.data.id, true);
  }

  it("expands recipes, scales them, merges units and groups by aisle", async () => {
    await planWeek();
    const made = await generateGroceryList({ fromDate: DAY, toDate: "2026-08-09" });
    if (!made.ok) throw new Error(made.error);
    const [list] = await getGroceryLists();
    const byName = new Map(list.items.map((item) => [item.name, item]));
    expect(list.items).toHaveLength(2); // the skipped oil is not on it
    expect(byName.get("Basmati rice")).toMatchObject({ quantityLabel: "300 g", aisle: "Bakery & grains" });
    // 250 + 125 + 300 g chicken.
    expect(byName.get("Chicken breast")).toMatchObject({ quantityLabel: "675 g", aisle: "Meat & fish" });
    expect(byName.get("Chicken breast")?.forMeals).toContain("dinner");
    expect(list.aisles.map((group) => group.aisle)).toEqual(["Meat & fish", "Bakery & grains"]);
  });

  it("regenerating keeps ticks and manual items, and un-ticks a line that grew", async () => {
    await planWeek();
    const made = await generateGroceryList({ fromDate: DAY, toDate: "2026-08-09" });
    if (!made.ok) throw new Error(made.error);
    const items = await prisma.groceryItem.findMany({ where: { listId: made.data.id } });
    const riceItem = items.find((item) => item.name === "Basmati rice")!;
    const chickenItem = items.find((item) => item.name === "Chicken breast")!;
    const now = Date.now() + 1000;
    await applyGroceryOps([
      { listId: made.data.id, itemId: riceItem.id, field: "checked", value: true, at: now },
      { listId: made.data.id, itemId: chickenItem.id, field: "checked", value: true, at: now },
    ]);
    await addManualGroceryItem({ listId: made.data.id, name: "Paper towels" });

    // More chicken planned: that line must be bought again.
    await addPlannedMeal({ date: "2026-08-06", mealType: "dinner", foodItemId: chicken.id, quantity: 200, unit: "g" });
    const again = await regenerateGroceryList(made.data.id);
    expect(again).toMatchObject({ ok: true, data: { id: made.data.id } });
    const after = await prisma.groceryItem.findMany({ where: { listId: made.data.id } });
    expect(after.find((item) => item.name === "Basmati rice")).toMatchObject({ checked: true, id: riceItem.id });
    expect(after.find((item) => item.name === "Chicken breast")).toMatchObject({ checked: false, quantityLabel: "875 g" });
    expect(after.find((item) => item.name === "Paper towels")).toMatchObject({ manual: true });
    // Same range again reuses the list.
    expect((await getGroceryLists())).toHaveLength(1);
  });

  it("applies offline ops last-write-wins and drops stale or foreign ones", async () => {
    await planWeek();
    const made = await generateGroceryList({ fromDate: DAY, toDate: DAY });
    if (!made.ok) throw new Error(made.error);
    const [item] = await prisma.groceryItem.findMany({ where: { listId: made.data.id } });
    const base = item.updatedAt.getTime();
    const result = await applyGroceryOps([
      { listId: made.data.id, itemId: item.id, field: "checked", value: true, at: new Date(base + 5000).toISOString() },
      { listId: made.data.id, itemId: item.id, field: "checked", value: false, at: new Date(base + 2000).toISOString() },
      { listId: made.data.id, itemId: item.id, field: "haveIt", value: true, at: base - 60_000 },
    ]);
    expect(result).toMatchObject({ ok: true, data: { applied: 1, dropped: 2 } });
    expect(await prisma.groceryItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ checked: true, haveIt: false });

    actAs(bob);
    const foreign = await applyGroceryOps([
      { listId: made.data.id, itemId: item.id, field: "checked", value: false, at: Date.now() + 60_000 },
    ]);
    expect(foreign).toMatchObject({ ok: true, data: { applied: 0, dropped: 1 } });
    expect((await addManualGroceryItem({ listId: made.data.id, name: "Bob's item" })).ok).toBe(false);
    expect((await checkOffByBarcode(made.data.id, "12345678905")).ok).toBe(false);
    expect((await regenerateGroceryList(made.data.id)).ok).toBe(false);
    expect((await deleteGroceryList(made.data.id)).ok).toBe(false);
    expect(await getGroceryLists()).toEqual([]);
    expect((await searchEverything("chicken")).groceryLists).toEqual([]);
  });

  it("ticks a line off by scanning its barcode (UPC-A matches EAN-13)", async () => {
    await planWeek();
    const made = await generateGroceryList({ fromDate: DAY, toDate: "2026-08-09" });
    if (!made.ok) throw new Error(made.error);
    const hit = await checkOffByBarcode(made.data.id, "012345678905");
    expect(hit).toMatchObject({ ok: true, data: { name: "Chicken breast", alreadyChecked: false } });
    expect((await checkOffByBarcode(made.data.id, "012345678905")).ok && true).toBe(true);
    expect((await checkOffByBarcode(made.data.id, "99999999")).ok).toBe(false);
  });

  it("is searchable, goes to the Trash and comes back", async () => {
    await planWeek();
    const made = await generateGroceryList({ fromDate: DAY, toDate: "2026-08-09", name: "Big shop" });
    if (!made.ok) throw new Error(made.error);
    expect((await searchEverything("basmati")).groceryLists.map((list) => list.id)).toEqual([made.data.id]);
    expect((await deleteGroceryList(made.data.id)).ok).toBe(true);
    expect(await getGroceryLists()).toEqual([]);
    expect((await restoreTrashItem("GroceryList", made.data.id)).ok).toBe(true);
    expect((await getGroceryLists())[0]).toMatchObject({ name: "Big shop", counts: { total: 2 } });
  });

  it("rejects a range over 31 days or backwards", async () => {
    expect((await generateGroceryList({ fromDate: "2026-08-10", toDate: "2026-08-01" })).ok).toBe(false);
    expect((await generateGroceryList({ fromDate: "2026-08-01", toDate: "2026-09-15" })).ok).toBe(false);
  });
});

describe("backup", () => {
  it("round-trips recipes, the plan and grocery lists into another account", async () => {
    const { foodItemId } = await makeCurry();
    await addPlannedMeal({ date: DAY, mealType: "dinner", foodItemId, quantity: 1, unit: "serving" });
    const made = await generateGroceryList({ fromDate: DAY, toDate: DAY });
    if (!made.ok) throw new Error(made.error);
    const exported = await exportBackup();
    if (!exported.ok) throw new Error(exported.error);
    expect(exported.data.data.recipes).toHaveLength(1);
    expect(exported.data.data.recipeIngredients).toHaveLength(2);

    actAs(bob);
    const imported = await importBackup(exported.data, "merge");
    expect(imported.ok).toBe(true);
    const [recipe] = await getRecipes();
    expect(recipe).toMatchObject({ name: "Chicken rice", ingredientCount: 2, perServing: { calories: 500 } });
    const restoredFood = await prisma.foodItem.findUniqueOrThrow({ where: { id: recipe.foodItemId } });
    expect(restoredFood.userId).toBe(bob.id);
    expect(restoredFood.id).not.toBe(foodItemId);
    const ingredients = await prisma.recipeIngredient.findMany({ where: { recipeId: recipe.id }, include: { foodItem: true } });
    expect(ingredients.every((ingredient) => ingredient.foodItem.userId === bob.id)).toBe(true);
    expect((await getPlanWeek(DAY)).meals).toHaveLength(1);
    expect((await getGroceryLists())[0].items).toHaveLength(2);

    // Alice's own data is untouched.
    actAs(alice);
    expect((await getRecipes())[0].foodItemId).toBe(foodItemId);
  });
});
