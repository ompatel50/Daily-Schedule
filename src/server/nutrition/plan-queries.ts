import "server-only";

import { getCurrentUser, prisma } from "@/lib/db";
import { dayRange, shiftDay, type DayKey } from "@/lib/date";
import { groupByAisle } from "@/lib/logic/grocery";
import { nutrientSnapshotFor } from "@/lib/logic/nutrition";
import { rowToNormalizedFood, toResultView, type FoodResultView } from "@/server/food";
import { toFoodLike } from "@/server/nutrition/food-like";

/**
 * Read models for Recipes, the meal plan and grocery lists. Every query is
 * scoped to the signed-in user, and nothing here writes.
 */

const FOOD_NUMBERS = {
  id: true,
  name: true,
  brand: true,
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
} as const;

export interface RecipeSummary {
  id: string;
  foodItemId: string;
  name: string;
  servings: number;
  cookedWeightG: number | null;
  ingredientCount: number;
  perServing: { calories: number; protein: number; carbs: number; fat: number };
  servingLabel: string | null;
  updatedAt: string;
  /** The backing food, for the Log button. */
  food: FoodResultView;
}

export async function getRecipes(): Promise<RecipeSummary[]> {
  const user = await getCurrentUser();
  const rows = await prisma.recipe.findMany({
    where: { userId: user.id },
    orderBy: { updatedAt: "desc" },
    include: { foodItem: true, _count: { select: { ingredients: true } } },
  });
  return rows.map((row) => ({
    id: row.id,
    foodItemId: row.foodItemId,
    name: row.name,
    servings: row.servings,
    cookedWeightG: row.cookedWeightG,
    ingredientCount: row._count.ingredients,
    perServing: {
      calories: row.foodItem.calories,
      protein: row.foodItem.protein,
      carbs: row.foodItem.carbs,
      fat: row.foodItem.fat,
    },
    servingLabel: row.foodItem.servingLabel,
    updatedAt: row.updatedAt.toISOString(),
    food: toResultView({ ...rowToNormalizedFood(row.foodItem), isFavorite: false, isRecent: false, origin: "local" }),
  }));
}

export interface RecipeIngredientView {
  foodItemId: string;
  name: string;
  brand: string | null;
  quantity: number;
  unit: string;
  note: string | null;
  calories: number;
  convertible: boolean;
  /** The food's numbers, for the editor's live totals and unit picker. */
  food: ReturnType<typeof toFoodLike<FoodNumbersRow>>;
}

type FoodNumbersRow = {
  id: string;
  name: string;
  brand: string | null;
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

export interface RecipeDetail {
  id: string;
  foodItemId: string;
  name: string;
  servings: number;
  cookedWeightG: number | null;
  notes: string | null;
  ingredients: RecipeIngredientView[];
}

export async function getRecipe(id: string): Promise<RecipeDetail | null> {
  const user = await getCurrentUser();
  const row = await prisma.recipe.findFirst({
    where: { id, userId: user.id },
    include: {
      ingredients: { orderBy: { sortOrder: "asc" }, include: { foodItem: { select: FOOD_NUMBERS } } },
    },
  });
  if (!row) return null;
  return {
    id: row.id,
    foodItemId: row.foodItemId,
    name: row.name,
    servings: row.servings,
    cookedWeightG: row.cookedWeightG,
    notes: row.notes,
    ingredients: row.ingredients.map((ingredient) => {
      const snapshot = nutrientSnapshotFor(toFoodLike(ingredient.foodItem), ingredient.quantity, ingredient.unit);
      return {
        foodItemId: ingredient.foodItemId,
        name: ingredient.foodItem.name,
        brand: ingredient.foodItem.brand,
        quantity: ingredient.quantity,
        unit: ingredient.unit,
        note: ingredient.note,
        calories: snapshot.macros.calories,
        convertible: snapshot.convertible,
        food: toFoodLike(ingredient.foodItem),
      };
    }),
  };
}

export interface PlannedMealView {
  id: string;
  date: string;
  mealType: string;
  foodItemId: string;
  name: string;
  isRecipe: boolean;
  quantity: number;
  unit: string;
  status: "planned" | "eaten" | "skipped";
  calories: number;
  protein: number;
  note: string | null;
}

export interface PlanWeek {
  start: DayKey;
  days: DayKey[];
  meals: PlannedMealView[];
  templates: Array<{ id: string; name: string; mealType: string; items: number }>;
  /** The user's recipes as pickable foods. */
  recipes: FoodResultView[];
}

export async function getPlanWeek(start: DayKey, length = 7): Promise<PlanWeek> {
  const user = await getCurrentUser();
  const end = shiftDay(start, length - 1);
  const [rows, templates, recipes] = await Promise.all([
    prisma.plannedMeal.findMany({
      where: { userId: user.id, date: { gte: start, lte: end } },
      orderBy: [{ date: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
      include: { foodItem: { select: { ...FOOD_NUMBERS, captureSource: true } } },
    }),
    prisma.mealTemplate.findMany({
      where: { userId: user.id },
      orderBy: [{ useCount: "desc" }, { name: "asc" }],
      take: 30,
      select: { id: true, name: true, mealType: true, _count: { select: { items: true } } },
    }),
    prisma.recipe.findMany({
      where: { userId: user.id },
      orderBy: { name: "asc" },
      take: 100,
      select: { foodItem: true },
    }),
  ]);
  return {
    start,
    days: dayRange(start, end),
    meals: rows.map((row) => {
      const snapshot = nutrientSnapshotFor(toFoodLike(row.foodItem), row.quantity, row.unit);
      return {
        id: row.id,
        date: row.date,
        mealType: row.mealType,
        foodItemId: row.foodItemId,
        name: row.foodItem.name,
        isRecipe: row.foodItem.captureSource === "recipe",
        quantity: row.quantity,
        unit: row.unit,
        status: (["planned", "eaten", "skipped"].includes(row.status) ? row.status : "planned") as PlannedMealView["status"],
        calories: snapshot.macros.calories,
        protein: snapshot.macros.protein,
        note: row.note,
      };
    }),
    templates: templates.map((template) => ({
      id: template.id,
      name: template.name,
      mealType: template.mealType,
      items: template._count.items,
    })),
    recipes: recipes.map((recipe) =>
      toResultView({ ...rowToNormalizedFood(recipe.foodItem), isFavorite: false, isRecent: false, origin: "local" }),
    ),
  };
}

export interface GroceryItemView {
  id: string;
  listId: string;
  name: string;
  quantityLabel: string;
  category: string;
  aisle: string;
  forMeals: string | null;
  checked: boolean;
  haveIt: boolean;
  manual: boolean;
  barcode: string | null;
  updatedAt: string;
}

export interface GroceryListView {
  id: string;
  name: string;
  fromDate: string;
  toDate: string;
  updatedAt: string;
  items: GroceryItemView[];
  aisles: Array<{ aisle: string; items: GroceryItemView[] }>;
  counts: { total: number; checked: number; haveIt: number };
}

export async function getGroceryLists(limit = 6): Promise<GroceryListView[]> {
  const user = await getCurrentUser();
  const lists = await prisma.groceryList.findMany({
    where: { userId: user.id },
    orderBy: [{ fromDate: "desc" }, { updatedAt: "desc" }],
    take: limit,
    include: { items: { orderBy: [{ sortOrder: "asc" }, { name: "asc" }] } },
  });
  return lists.map((list) => {
    const items: GroceryItemView[] = list.items.map((item) => ({
      id: item.id,
      listId: list.id,
      name: item.name,
      quantityLabel: item.quantityLabel,
      category: item.category,
      aisle: item.aisle,
      forMeals: item.forMeals,
      checked: item.checked,
      haveIt: item.haveIt,
      manual: item.manual,
      barcode: item.barcode,
      updatedAt: item.updatedAt.toISOString(),
    }));
    return {
      id: list.id,
      name: list.name,
      fromDate: list.fromDate,
      toDate: list.toDate,
      updatedAt: list.updatedAt.toISOString(),
      items,
      aisles: groupByAisle(items),
      counts: {
        total: items.length,
        checked: items.filter((item) => item.checked).length,
        haveIt: items.filter((item) => item.haveIt).length,
      },
    };
  });
}
