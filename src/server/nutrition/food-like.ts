import "server-only";

import { parseExtraNutrients } from "@/lib/logic/food";
import { parseServingSpec } from "@/lib/logic/servings";

/**
 * A Prisma food row in the shape the nutrition maths expects — the one
 * conversion every server path that turns a FoodItem into numbers goes
 * through (logging, recipes, the meal plan, the grocery list).
 */
export function toFoodLike<
  T extends {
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
  },
>(food: T) {
  const spec = parseServingSpec(food.servingOptions);
  return {
    ...food,
    gramsPerMl: spec.gramsPerMl,
    servingOptions: spec.options,
    extraNutrients: parseExtraNutrients(food.extraNutrients),
  };
}
