"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser, prisma } from "@/lib/db";
import type { FoodProviderId } from "@/lib/logic/food";
import { computeRecipeNutrition, parseIngredientList, recipeFoodColumns } from "@/lib/logic/recipes";
import { trashStamp } from "@/lib/soft-delete";
import {
  fail,
  fromZod,
  ingredientFallbackSchema,
  pastedIngredientsSchema,
  recipeSchema,
  succeed,
  type ActionResult,
} from "@/lib/validation";
import { materializeFood } from "@/server/food";
import { consumeRateLimit } from "@/server/auth/rate-limit";
import { toFoodLike } from "@/server/nutrition/food-like";
import { readIngredientLines } from "@/server/nutrition/ingredient-read";
import { logRedactedError } from "@/server/safe-error";

/** Each "Ask Claude" is a paid model call: a burst limit and a daily ceiling. */
const INGREDIENT_READ_LIMITS = [
  { scope: "ingredient-read:min", limit: 6, windowMs: 60_000 },
  { scope: "ingredient-read:day", limit: 40, windowMs: 86_400_000 },
] as const;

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

/** Up to three of the user's / bundled foods for a name, the user's own first. */
async function ingredientCandidates(userId: string, name: string): Promise<PastedIngredientMatch["candidates"]> {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2);
  const term = words.join(" ");
  const candidates = term
    ? await prisma.foodItem.findMany({
        where: {
          OR: [{ userId: null }, { userId: userId }],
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
    (a, b) => Number(b.userId === userId) - Number(a.userId === userId) || a.name.length - b.name.length,
  );
  return candidates
    .slice(0, 3)
    .map(({ id, brand, userId: _owner, ...food }) => ({ id, name: food.name, brand, food: toFoodLike(food) }));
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
  for (const line of lines) out.push({ ...line, candidates: await ingredientCandidates(user.id, line.name) });
  return succeed({ lines: out });
}

/**
 * Opt-in fallback for pasted lines the local parser couldn't match: only
 * when the user taps "Ask Claude", only those lines' text is sent, and the
 * answer is a tidier name + amount that is then matched locally, exactly
 * like a parsed line. Nothing is saved; the rows still go through review.
 * A line Claude can't name comes back with no candidates, as before.
 */
export async function readIngredientsWithClaude(
  input: unknown,
): Promise<ActionResult<{ lines: PastedIngredientMatch[] }>> {
  const parsed = ingredientFallbackSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  for (const fence of INGREDIENT_READ_LIMITS) {
    if (!(await consumeRateLimit(`${fence.scope}:${user.id}`, fence.limit, fence.windowMs))) {
      return fail(fence.windowMs <= 60_000 ? "Too many requests — wait a minute" : "Today's limit is reached — pick these by hand");
    }
  }

  const { lines } = parsed.data;
  let outcome: Awaited<ReturnType<typeof readIngredientLines>>;
  try {
    outcome = await readIngredientLines(lines);
  } catch (error) {
    const reference = logRedactedError("ingredient-read", error);
    return fail(`Claude couldn't read these lines (reference ${reference}). Pick them by hand.`);
  }
  if (!outcome.ok) return fail(outcome.message);

  const byIndex = new Map(outcome.rewrites.map((rewrite) => [rewrite.index, rewrite]));
  const out: PastedIngredientMatch[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const rewrite = byIndex.get(index);
    out.push({
      raw: lines[index],
      quantity: rewrite?.quantity ?? 1,
      unit: rewrite?.unit ?? null,
      name: rewrite?.name ?? lines[index],
      status: rewrite?.unit ? "parsed" : "name_only",
      candidates: rewrite ? await ingredientCandidates(user.id, rewrite.name) : [],
    });
  }
  return succeed({ lines: out });
}
