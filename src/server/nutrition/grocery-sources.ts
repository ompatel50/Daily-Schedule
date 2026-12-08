import "server-only";

import { formatDay } from "@/lib/date";
import { scaleFactor, type GrocerySource } from "@/lib/logic/grocery";
import { toGrams } from "@/lib/logic/servings";
import { prisma } from "@/lib/db";
import { toFoodLike } from "@/server/nutrition/food-like";

/**
 * Not a server action: takes a userId, so it must only be called with the
 * signed-in user's id from server code (src/server/actions/grocery.ts).
 */

const MAX_RECIPE_DEPTH = 3;

const FOOD_SELECT = {
  id: true,
  name: true,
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
  category: true,
  barcode: true,
} as const;

type FoodRow = {
  id: string;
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
  category: string;
  barcode: string | null;
};

type RecipeRow = {
  servings: number;
  cookedWeightG: number | null;
  ingredients: Array<{ quantity: number; unit: string; foodItemId: string }>;
};

/** Every grocery source for the user's plan in [from, to]. */
export async function grocerySourcesFor(userId: string, fromDate: string, toDate: string): Promise<GrocerySource[]> {
  const planned = await prisma.plannedMeal.findMany({
    where: { userId, date: { gte: fromDate, lte: toDate }, status: { not: "skipped" } },
    orderBy: [{ date: "asc" }, { sortOrder: "asc" }],
  });
  if (planned.length === 0) return [];

  // Load foods and recipes breadth-first so nested recipes cost one query per level.
  const foods = new Map<string, FoodRow>();
  const recipes = new Map<string, RecipeRow>();
  let pending = [...new Set(planned.map((row) => row.foodItemId))];
  for (let depth = 0; depth <= MAX_RECIPE_DEPTH && pending.length > 0; depth++) {
    const rows = await prisma.foodItem.findMany({
      where: { id: { in: pending }, OR: [{ userId: null }, { userId }] },
      select: {
        ...FOOD_SELECT,
        recipe: { select: { servings: true, cookedWeightG: true, userId: true, deletedAt: true, ingredients: { select: { quantity: true, unit: true, foodItemId: true } } } },
      },
    });
    const next = new Set<string>();
    for (const { recipe, ...food } of rows) {
      foods.set(food.id, food);
      if (recipe && recipe.userId === userId && !recipe.deletedAt) {
        recipes.set(food.id, recipe);
        for (const ingredient of recipe.ingredients) if (!foods.has(ingredient.foodItemId)) next.add(ingredient.foodItemId);
      }
    }
    pending = [...next];
  }

  const sources: GrocerySource[] = [];
  const push = (foodItemId: string, quantity: number, unit: string, from: string, depth: number) => {
    const food = foods.get(foodItemId);
    if (!food) return;
    const recipe = recipes.get(foodItemId);
    if (recipe && depth < MAX_RECIPE_DEPTH) {
      // How many of the recipe's servings this amount is.
      let servings: number | null = unit === "serving" ? quantity : null;
      if (servings === null) {
        const grams = toGrams(quantity, unit, toFoodLike(food));
        if (grams !== null && recipe.cookedWeightG && recipe.cookedWeightG > 0) {
          servings = (grams / recipe.cookedWeightG) * recipe.servings;
        }
      }
      if (servings !== null) {
        const factor = scaleFactor(servings, recipe.servings);
        for (const ingredient of recipe.ingredients) {
          push(ingredient.foodItemId, ingredient.quantity * factor, ingredient.unit, from, depth + 1);
        }
        return;
      }
      // An amount we cannot turn into servings: buy the dish itself.
    }
    sources.push({
      foodItemId: food.id,
      name: food.name,
      quantity,
      unit,
      grams: toGrams(quantity, unit, toFoodLike(food)),
      category: food.category,
      barcode: food.barcode,
      from,
    });
  };
  for (const row of planned) {
    push(row.foodItemId, row.quantity, row.unit, `${formatDay(row.date, "EEE")} ${row.mealType}`, 0);
  }
  return sources;
}

