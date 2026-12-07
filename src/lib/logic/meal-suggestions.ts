import { daysBetween, shiftDay, weekdayOf, type DayKey } from "@/lib/date";
import type { MealType } from "@/lib/enums";

/**
 * "Same as yesterday" and smart suggestions — plain statistics over the
 * user's OWN logging history. No model, no shared data, nothing inferred
 * beyond counting what was eaten, when, and how recently.
 *
 * Pure: history rows in, ranked suggestions out. The server reads a bounded
 * window of the user's entries (src/server/nutrition/helpers.ts).
 */

/** How far back the history window reaches. */
export const SUGGESTION_WINDOW_DAYS = 60;
/** Recency half-life: an entry from two weeks ago counts half as much as today's. */
export const RECENCY_HALF_LIFE_DAYS = 14;
/** A food logged for a different meal type still counts, a quarter as much. */
export const OTHER_MEAL_TYPE_WEIGHT = 0.25;
/** Time-of-day kernel width (minutes): ±90 min counts ~37 %, ±3 h ~2 %. */
export const TIME_KERNEL_MINUTES = 90;
/** "Frequent" means at least this many logs in the window. */
export const MIN_SUGGESTION_OCCURRENCES = 2;

export interface HistoryEntry {
  foodItemId: string;
  foodName: string;
  date: DayKey;
  mealType: string;
  /** Wall-clock minute the food was eaten (meal time), when known. */
  minute: number | null;
  quantity: number;
  unit: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface FoodSuggestion {
  foodItemId: string;
  name: string;
  /** The usual portion: the most-weighted (quantity, unit) pair. */
  quantity: number;
  unit: string;
  /** Macros of the usual portion, as last logged in that portion. */
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  score: number;
  occurrences: number;
  /** "Usually at breakfast · 6× in the last 60 days" */
  reason: string;
}

export function recencyWeight(daysAgo: number): number {
  if (daysAgo < 0) return 0;
  return Math.pow(0.5, daysAgo / RECENCY_HALF_LIFE_DAYS);
}

export function timeOfDayWeight(entryMinute: number | null, nowMinute: number | null): number {
  // Unknown on either side: neutral, never a penalty for missing data.
  if (entryMinute === null || nowMinute === null) return 1;
  let delta = Math.abs(entryMinute - nowMinute);
  delta = Math.min(delta, 1440 - delta);
  const kernel = Math.exp(-Math.pow(delta / TIME_KERNEL_MINUTES, 2));
  // Half the weight is time-independent, so a food eaten at many times of
  // day is not erased by a single time mismatch.
  return 0.5 + 0.5 * kernel;
}

const MEAL_LABELS: Record<string, string> = {
  breakfast: "breakfast",
  lunch: "lunch",
  dinner: "dinner",
  snack: "snacks",
  custom: "meals",
};

/**
 * Rank the user's foods for one meal slot. Each past entry contributes
 * recency × meal-type match × time-of-day closeness; a food's score is the
 * sum. Foods already in today's meal are excluded — the suggestion is for
 * what is NOT logged yet. Deterministic: ties break by name.
 */
export function rankFoodSuggestions(
  history: HistoryEntry[],
  options: {
    today: DayKey;
    mealType: MealType | string;
    nowMinute: number | null;
    excludeFoodIds?: Iterable<string>;
    limit?: number;
    /**
     * Only suggest foods eaten at THIS meal at least once in the window: a
     * lunch regular is not a snack suggestion just because it is frequent.
     * Other-meal logs still add (a quarter) weight to a food that qualifies.
     */
    requireMealMatch?: boolean;
  },
): FoodSuggestion[] {
  const exclude = new Set(options.excludeFoodIds ?? []);
  const limit = options.limit ?? 6;

  interface Acc {
    foodItemId: string;
    name: string;
    score: number;
    occurrences: number;
    sameType: number;
    portions: Map<string, { weight: number; entry: HistoryEntry }>;
    latest: HistoryEntry;
  }
  const byFood = new Map<string, Acc>();

  for (const entry of history) {
    if (exclude.has(entry.foodItemId)) continue;
    const daysAgo = daysBetween(entry.date, options.today);
    // Today's own entries are "already logged", the future is not history.
    if (daysAgo <= 0 || daysAgo > SUGGESTION_WINDOW_DAYS) continue;
    const typeWeight = entry.mealType === options.mealType ? 1 : OTHER_MEAL_TYPE_WEIGHT;
    const weight = recencyWeight(daysAgo) * typeWeight * timeOfDayWeight(entry.minute, options.nowMinute);

    let acc = byFood.get(entry.foodItemId);
    if (!acc) {
      acc = {
        foodItemId: entry.foodItemId,
        name: entry.foodName,
        score: 0,
        occurrences: 0,
        sameType: 0,
        portions: new Map(),
        latest: entry,
      };
      byFood.set(entry.foodItemId, acc);
    }
    acc.score += weight;
    acc.occurrences += 1;
    if (entry.mealType === options.mealType) acc.sameType += 1;
    if (entry.date > acc.latest.date) acc.latest = entry;

    const portionKey = `${round(entry.quantity, 3)}|${entry.unit}`;
    const portion = acc.portions.get(portionKey);
    if (portion) {
      portion.weight += weight;
      if (entry.date > portion.entry.date) portion.entry = entry;
    } else {
      acc.portions.set(portionKey, { weight, entry });
    }
  }

  const ranked: FoodSuggestion[] = [];
  for (const acc of byFood.values()) {
    if (acc.occurrences < MIN_SUGGESTION_OCCURRENCES) continue;
    if (options.requireMealMatch && acc.sameType === 0) continue;
    const usual = [...acc.portions.values()].sort(
      (a, b) => b.weight - a.weight || (a.entry.date < b.entry.date ? 1 : -1),
    )[0].entry;
    const where =
      acc.sameType * 2 >= acc.occurrences
        ? `Usually at ${MEAL_LABELS[String(options.mealType)] ?? "this meal"}`
        : "Often logged";
    ranked.push({
      foodItemId: acc.foodItemId,
      name: acc.latest.foodName || acc.name,
      quantity: usual.quantity,
      unit: usual.unit,
      calories: usual.calories,
      protein: usual.protein,
      carbs: usual.carbs,
      fat: usual.fat,
      score: round(acc.score, 4),
      occurrences: acc.occurrences,
      reason: `${where} · ${acc.occurrences}× in the last ${SUGGESTION_WINDOW_DAYS} days`,
    });
  }

  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit);
}

// --- "Same as yesterday" ------------------------------------------------------

export interface CopyCandidate {
  date: DayKey;
  mealType: string;
  entryCount: number;
  calories: number;
}

export interface CopySource {
  date: DayKey;
  mealType: string;
  entryCount: number;
  calories: number;
  /** "yesterday" or "last Tuesday" */
  label: string;
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Where "same as before" copies from for one meal slot: yesterday's meal of
 * that type if there was one, otherwise the same weekday last week (the
 * routine people actually repeat: Monday's lunch looks like last Monday's).
 */
export function pickCopySource(
  candidates: CopyCandidate[],
  today: DayKey,
  mealType: string,
): CopySource | null {
  const withFood = candidates.filter((candidate) => candidate.mealType === mealType && candidate.entryCount > 0);
  const yesterday = shiftDay(today, -1);
  const fromYesterday = withFood.find((candidate) => candidate.date === yesterday);
  if (fromYesterday) return { ...fromYesterday, label: "yesterday" };
  const lastWeek = shiftDay(today, -7);
  const fromLastWeek = withFood.find((candidate) => candidate.date === lastWeek);
  if (fromLastWeek) return { ...fromLastWeek, label: `last ${WEEKDAY_NAMES[weekdayOf(lastWeek)]}` };
  return null;
}

/**
 * The idempotency key for copying one source entry into one day. A double
 * tap, a retried request or tapping "same as yesterday" twice all produce
 * the same key per (source entry, target day), and the unique index on
 * `(mealId, idempotencyKey)` turns the repeat into a no-op.
 */
export function copyIdempotencyKey(sourceEntryId: string, targetDate: DayKey): string {
  return `copy:${targetDate}:${sourceEntryId}`.slice(0, 80);
}

/**
 * One suggestion logged once per (food, meal, day) from a single tap; the
 * explicit "add again" path uses a fresh key instead.
 */
export function suggestionIdempotencyKey(foodItemId: string, mealType: string, date: DayKey): string {
  return `sug:${date}:${mealType}:${foodItemId}`.slice(0, 80);
}

function round(value: number, places: number): number {
  const factor = Math.pow(10, places);
  return Math.round(value * factor) / factor;
}
