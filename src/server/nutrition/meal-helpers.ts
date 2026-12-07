import "server-only";

import { getCurrentUser, prisma } from "@/lib/db";
import { shiftDay, type DayKey } from "@/lib/date";
import { MEAL_TYPE_META, MEAL_TYPES, type MealType } from "@/lib/enums";
import { inferMealType } from "@/lib/logic/capture";
import { aggregateDay, type HealthRowLike } from "@/lib/logic/health";
import {
  rankMacroFits,
  remainingMacros,
  type FitCandidate,
  type FitResult,
  type RemainingMacro,
} from "@/lib/logic/macro-fit";
import {
  pickCopySource,
  rankFoodSuggestions,
  SUGGESTION_WINDOW_DAYS,
  type CopySource,
  type FoodSuggestion,
  type HistoryEntry,
} from "@/lib/logic/meal-suggestions";
import { totalMacros } from "@/lib/logic/nutrition";
import {
  parseQuickTapPresets,
  summarizeCaffeine,
  isQuickTapFingerprint,
  type QuickTapKind,
  type QuickTapPresets,
} from "@/lib/logic/quick-tap";
import { nowMinuteIn } from "@/lib/logic/schedule";
import { getGoalMap } from "@/server/queries";
import { scheduleSettingsFor } from "@/server/schedule";

/**
 * Read models for the meal helpers (same-as-yesterday, suggestions, the
 * remaining-macros helper) and the water / caffeine quick-tap card. Every
 * query is scoped to the signed-in user; nothing reads another account's
 * history, and nothing here writes.
 */

function minuteOf(time: string | null | undefined): number | null {
  if (!time) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** The user's own logged entries in the suggestion window, oldest data excluded. */
async function loadHistory(userId: string, date: DayKey): Promise<HistoryEntry[]> {
  const entries = await prisma.mealEntry.findMany({
    where: {
      meal: { userId, date: { gte: shiftDay(date, -SUGGESTION_WINDOW_DAYS), lte: date } },
      foodItem: { deletedAt: null },
    },
    select: {
      foodItemId: true,
      quantity: true,
      unit: true,
      calories: true,
      protein: true,
      carbs: true,
      fat: true,
      foodNameAtLog: true,
      foodItem: { select: { name: true } },
      meal: { select: { date: true, type: true, time: true } },
    },
    take: 5000,
    orderBy: { createdAt: "desc" },
  });
  return entries.map((entry) => ({
    foodItemId: entry.foodItemId,
    // The CURRENT name for a suggestion (it logs the current food), falling
    // back to the snapshot only when the food row has none.
    foodName: entry.foodItem.name || entry.foodNameAtLog || "Food",
    date: entry.meal.date,
    mealType: entry.meal.type,
    minute: minuteOf(entry.meal.time),
    quantity: entry.quantity,
    unit: entry.unit,
    calories: entry.calories,
    protein: entry.protein,
    carbs: entry.carbs,
    fat: entry.fat,
  }));
}

export interface MealSlotHelpers {
  mealType: MealType;
  label: string;
  copySource: CopySource | null;
  suggestions: FoodSuggestion[];
  loggedCount: number;
}

export interface MealHelpersView {
  date: DayKey;
  isToday: boolean;
  /** The meal slot that fits the time of day (today) — shown first. */
  currentMealType: MealType;
  slots: MealSlotHelpers[];
  remaining: RemainingMacro[];
  fits: FitResult;
  hasHistory: boolean;
}

const SLOT_TYPES: MealType[] = MEAL_TYPES.filter((type) => type !== "custom") as MealType[];

export async function getMealHelpers(date: DayKey): Promise<MealHelpersView> {
  const user = await getCurrentUser();
  const settings = scheduleSettingsFor(user);
  const isToday = date === settings.today;
  const nowMinute = isToday ? nowMinuteIn(user.timezone) : null;

  const [history, todayMeals, copyMeals, goals] = await Promise.all([
    loadHistory(user.id, date),
    prisma.meal.findMany({
      where: { userId: user.id, date },
      select: { type: true, entries: { select: { foodItemId: true, calories: true, protein: true, carbs: true, fat: true } } },
    }),
    prisma.meal.findMany({
      where: { userId: user.id, date: { in: [shiftDay(date, -1), shiftDay(date, -7)] } },
      select: { date: true, type: true, entries: { select: { calories: true } } },
    }),
    getGoalMap(date),
  ]);

  const copyCandidates = copyMeals.map((meal) => ({
    date: meal.date,
    mealType: meal.type,
    entryCount: meal.entries.length,
    calories: Math.round(meal.entries.reduce((total, entry) => total + entry.calories, 0)),
  }));

  const loggedByType = new Map<string, string[]>();
  for (const meal of todayMeals) {
    const ids = loggedByType.get(meal.type) ?? [];
    ids.push(...meal.entries.map((entry) => entry.foodItemId));
    loggedByType.set(meal.type, ids);
  }

  const slots = SLOT_TYPES.map((mealType) => {
    const logged = loggedByType.get(mealType) ?? [];
    return {
      mealType,
      label: MEAL_TYPE_META[mealType].label,
      copySource: pickCopySource(copyCandidates, date, mealType),
      // For a slot, the slot's usual time stands in for "now" on other days.
      suggestions: rankFoodSuggestions(history, {
        today: date,
        mealType,
        nowMinute: nowMinute ?? minuteOf(MEAL_TYPE_META[mealType].defaultTime),
        excludeFoodIds: logged,
        limit: 4,
        requireMealMatch: true,
      }),
      loggedCount: logged.length,
    };
  });

  const eaten = totalMacros(todayMeals.flatMap((meal) => meal.entries));
  const target = (metric: string) => goals.get(metric)?.target ?? null;
  const remaining = remainingMacros(
    { calories: target("calories"), protein: target("protein"), carbs: target("carbs"), fat: target("fat") },
    { calories: eaten.calories, protein: eaten.protein, carbs: eaten.carbs, fat: eaten.fat },
  );

  // Candidates are the user's OWN foods and recipes in their usual portions —
  // everything eaten at least twice in the window, whatever the meal.
  const ownFoods = rankFoodSuggestions(history, { today: shiftDay(date, 1), mealType: "any", nowMinute: null, limit: 60 });
  const recipeIds = await recipeFoodIds(user.id, ownFoods.map((food) => food.foodItemId));
  const candidates: FitCandidate[] = ownFoods.map((food) => ({
    id: food.foodItemId,
    foodItemId: food.foodItemId,
    kind: recipeIds.has(food.foodItemId) ? "recipe" : "food",
    name: food.name,
    quantity: food.quantity,
    unit: food.unit,
    macros: { calories: food.calories, protein: food.protein, carbs: food.carbs, fat: food.fat },
  }));

  return {
    date,
    isToday,
    currentMealType: isToday ? inferMealType(nowMinute) : "breakfast",
    slots,
    remaining,
    fits: rankMacroFits(candidates, remaining, 5),
    hasHistory: history.length > 0,
  };
}

/**
 * Which of these foods are recipes. Recipes arrive in Phase 3 as a FoodItem
 * with a `recipe` capture source; until then this returns an empty set.
 */
async function recipeFoodIds(userId: string, foodIds: string[]): Promise<Set<string>> {
  if (foodIds.length === 0) return new Set();
  const rows = await prisma.foodItem.findMany({
    where: { id: { in: foodIds }, userId, captureSource: "recipe" },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

// --- quick tap ----------------------------------------------------------------

export interface QuickTapEntry {
  id: string;
  kind: QuickTapKind;
  amount: number;
  recordedAt: string | null;
}

export interface QuickTapView {
  date: DayKey;
  presets: QuickTapPresets;
  water: { total: number; goal: number | null };
  caffeine: { total: number; late: number; note: string | null };
  /** This day's taps, newest first — the first one is what Undo removes. */
  taps: QuickTapEntry[];
}

export async function getQuickTapDay(date: DayKey): Promise<QuickTapView> {
  const user = await getCurrentUser();
  const [rows, hydrationGoal] = await Promise.all([
    prisma.healthMetric.findMany({
      where: { userId: user.id, date, type: { in: ["hydration_ml", "caffeine_mg"] } },
      orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    }),
    prisma.goal.findFirst({
      where: { userId: user.id, active: true, archivedAt: null, source: "hydration" },
      select: { target: true },
    }),
  ]);

  const presets = parseQuickTapPresets(user.quickTapPresets);
  const healthRows = rows as unknown as HealthRowLike[];
  const water = aggregateDay("hydration_ml", healthRows)?.value ?? 0;
  const caffeineTotal = aggregateDay("caffeine_mg", healthRows)?.value ?? 0;
  const caffeineRows = rows.filter((row) => row.type === "caffeine_mg" && row.source === "manual");
  const summary = summarizeCaffeine(
    caffeineRows.map((row) => ({
      amount: row.value,
      minute: row.recordedAt ? nowMinuteIn(user.timezone, row.recordedAt) : null,
    })),
    presets.lateCaffeineMinute,
  );

  return {
    date,
    presets,
    water: { total: Math.round(water), goal: hydrationGoal?.target ?? null },
    // The day's total follows aggregateDay (so an Apple Health import is not
    // double-counted); "late" can only be judged on rows with a known time.
    caffeine: { total: Math.round(caffeineTotal), late: summary.late, note: summary.note },
    taps: rows
      .filter((row) => isQuickTapFingerprint(row.fingerprint))
      .map((row) => ({
        id: row.id,
        kind: row.type === "hydration_ml" ? ("water" as const) : ("caffeine" as const),
        amount: Math.round(row.value),
        recordedAt: row.recordedAt?.toISOString() ?? null,
      })),
  };
}
