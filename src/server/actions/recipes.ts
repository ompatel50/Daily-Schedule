"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser, prisma } from "@/lib/db";
import type { FoodProviderId } from "@/lib/logic/food";
import { computeRecipeNutrition, parseIngredientList, recipeFoodColumns } from "@/lib/logic/recipes";
import { trashStamp } from "@/lib/soft-delete";
import {
  fail,
  fromZod,
  pastedIngredientsSchema,
  recipeSchema,
  succeed,
  type ActionResult,
} from "@/lib/validation";
import { materializeFood } from "@/server/food";
import { toFoodLike } from "@/server/nutrition/food-like";

/**
 * Recipes. A recipe is saved together with its backing FoodItem — the thing
 * that is actually logged, planned and searched as a food — in one
 * transaction, so the two never disagree. Ingredient nutrition comes from
 * the ingredient foods' CURRENT values at save time; past log entries are
 * snapshots and are never rewritten by an edit.
 */

function revalidateAll() {
  revalidatePath("/", "layout");
}

export async function saveRecipe(input: unknown): Promise<ActionResult<{ id: string; foodItemId: string }>> {
  const parsed = recipeSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const { id, name, servings, cookedWeightG, notes, ingredients } = parsed.data;

  const existing = id
    ? await prisma.recipe.findFirst({ where: { id, userId: user.id }, select: { id: true, foodItemId: true } })
    : null;
  if (id && !existing) return fail("Recipe not found");

  // Resolve every ingredient to a food row this user may use (their own, the
  // bundled database, or a provider result cached now).
  const resolved: Array<{ food: NonNullable<Awaited<ReturnType<typeof materializeFood>>>; quantity: number; unit: string; note: string | null }> = [];
  for (const ingredient of ingredients) {
    const food = await materializeFood(
      (ingredient.provider ?? "local") as FoodProviderId,
      ingredient.externalId ?? null,
      ingredient.foodItemId ?? null,
      user.id,
    );
    if (!food) return fail("One of the ingredients could not be found — pick it again");
    if (existing && food.id === existing.foodItemId) return fail("A recipe cannot contain itself");
    resolved.push({ food, quantity: ingredient.quantity, unit: ingredient.unit, note: ingredient.note ?? null });
  }

  const nutrition = computeRecipeNutrition(
    resolved.map((row) => ({ food: toFoodLike(row.food), quantity: row.quantity, unit: row.unit })),
    servings,
    cookedWeightG ?? null,
  );
  if (nutrition.unconvertible.length > 0) {
    return fail(`${nutrition.unconvertible.join(", ")} cannot be measured in that unit. Try grams.`);
  }

  const searchKey = [name, ...resolved.map((row) => row.food.name)].join(" ").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 2000);
  const foodData = {
    ...recipeFoodColumns(nutrition),
    name,
    brand: null,
    description: notes ?? null,
    userId: user.id,
    isCustom: true,
    provider: "custom",
    externalId: null,
    kind: "generic",
    source: "Your recipe",
    captureSource: "recipe",
    category: "prepared",
    cached: false,
    completeness: 1,
    searchKey: name.toLowerCase().trim(),
  };

  const recipe = await prisma.$transaction(async (tx) => {
    const foodItemId = existing
      ? (await tx.foodItem.update({ where: { id: existing.foodItemId, userId: user.id }, data: foodData })).id
      : (await tx.foodItem.create({ data: foodData })).id;
    const data = { name, servings, cookedWeightG: cookedWeightG ?? null, notes: notes ?? null, searchKey };
    const saved = existing
      ? await tx.recipe.update({ where: { id: existing.id }, data })
      : await tx.recipe.create({ data: { ...data, userId: user.id, foodItemId } });
    await tx.recipeIngredient.deleteMany({ where: { recipeId: saved.id } });
    await tx.recipeIngredient.createMany({
      data: resolved.map((row, index) => ({
        recipeId: saved.id,
        foodItemId: row.food.id,
        quantity: row.quantity,
        unit: row.unit,
        note: row.note,
        sortOrder: index,
      })),
    });
    return saved;
  });

  revalidateAll();
  return succeed({ id: recipe.id, foodItemId: recipe.foodItemId });
}

/** Move a recipe — and its backing food, with the same stamp — to the Trash. */
export async function deleteRecipe(id: string): Promise<ActionResult<null>> {
  const user = await getCurrentUser();
  const recipe = await prisma.recipe.findFirst({ where: { id, userId: user.id }, select: { id: true, foodItemId: true } });
  if (!recipe) return fail("Recipe not found");
  const stamp = trashStamp();
  await prisma.$transaction([
    prisma.recipe.update({ where: { id: recipe.id }, data: { deletedAt: stamp } }),
    prisma.foodItem.update({ where: { id: recipe.foodItemId }, data: { deletedAt: stamp } }),
  ]);
  revalidateAll();
  return succeed(null);
}

type CandidateRow = {
  name: string;
  basis: string;
  servingSize: number;
  servingUnit: string;
  servingLabel: string | null;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  extraNutrients: string | null;
  servingOptions: string | null;
};

export interface PastedIngredientMatch {
  raw: string;
  quantity: number;
  unit: string | null;
  name: string;
  status: "parsed" | "name_only";
  /** Up to three of the user's / bundled foods whose name matches. */
  candidates: Array<{ id: string; name: string; brand: string | null; food: ReturnType<typeof toFoodLike<CandidateRow>> }>;
}

/**
 * Turn a pasted ingredient list into reviewable rows: the deterministic
 * parser reads amount + unit + name, then each name is matched against the
 * user's own foods and the bundled database. Nothing is saved here — the
 * editor shows every row for review, with unmatched rows left for the user
 * to pick by hand.
 */
export async function parsePastedIngredients(input: unknown): Promise<ActionResult<{ lines: PastedIngredientMatch[] }>> {
  const parsed = pastedIngredientsSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const lines = parseIngredientList(parsed.data.text);
  if (lines.length === 0) return fail("No ingredients found in that text — one per line works best");

  const out: PastedIngredientMatch[] = [];
  for (const line of lines) {
    const words = line.name
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 2);
    const term = words.join(" ");
    const candidates = term
      ? await prisma.foodItem.findMany({
          where: {
            OR: [{ userId: null }, { userId: user.id }],
            AND: [
              // NOT (captureSource = 'recipe') would also drop NULLs.
              { OR: [{ captureSource: null }, { captureSource: { not: "recipe" } }] },
              ...words.slice(0, 4).map((word) => ({ searchKey: { contains: word.replace(/s$/, "") } })),
            ],
          },
          select: {
            id: true,
            name: true,
            brand: true,
            userId: true,
            basis: true,
            servingSize: true,
            servingUnit: true,
            servingLabel: true,
            calories: true,
            protein: true,
            carbs: true,
            fat: true,
            fiber: true,
            sugar: true,
            sodium: true,
            extraNutrients: true,
            servingOptions: true,
          },
          orderBy: [{ userId: "asc" }, { name: "asc" }],
          take: 12,
        })
      : [];
    // The user's own foods first, then the shortest (most generic) names.
    candidates.sort(
      (a, b) => Number(b.userId === user.id) - Number(a.userId === user.id) || a.name.length - b.name.length,
    );
    out.push({
      ...line,
      candidates: candidates
        .slice(0, 3)
        .map(({ id, brand, userId: _owner, ...food }) => ({ id, name: food.name, brand, food: toFoodLike(food) })),
    });
  }
  return succeed({ lines: out });
}
