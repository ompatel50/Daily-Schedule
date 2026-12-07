/**
 * The remaining-macros helper: what is left today against the user's own
 * targets, and which of the user's own foods and recipes fill that gap
 * without overshooting it. Pure; deterministic; no model.
 *
 * ## The fit score
 *
 * For one candidate portion with macros c, the remaining gap r and the day
 * targets T (only macros that HAVE a target take part):
 *
 *   need_m   = max(0, r_m) / T_m            how much of the day's target is still open
 *   fill     = Σ need_m · min(c_m, max(0, r_m)) / T_m
 *   over     = Σ max(0, c_m − max(0, r_m)) / T_m
 *   score    = fill − OVERSHOOT_PENALTY · over
 *
 * Weighting by `need` makes the most-open macro count most: with 60 g of
 * protein left and 5 g of fat left, a lean protein beats a handful of nuts.
 * Overshoot is measured against the day target too, so "20 kcal over" is
 * trivial and "400 kcal over" is not. A portion whose calories exceed what
 * is left by more than CALORIE_TOLERANCE is never suggested at all.
 *
 * Each candidate is offered in its usual portion — what the user actually
 * eats — and only scaled DOWN (PORTION_STEPS) when the usual portion would
 * not fit, so a too-big usual portion can still be suggested as half. It is
 * never scaled up: "two servings of oats" because the day is young is a
 * worse suggestion than "your usual oats".
 */

export const MACRO_KEYS = ["calories", "protein", "carbs", "fat"] as const;
export type MacroKey = (typeof MACRO_KEYS)[number];

export type MacroValues = Record<MacroKey, number>;
export type MacroTargets = Record<MacroKey, number | null>;

export const OVERSHOOT_PENALTY = 3;
/** Allowed calorie overshoot: 5 % of what is left, plus a 25 kcal rounding margin. */
export const CALORIE_TOLERANCE = { ratio: 0.05, absolute: 25 };
export const PORTION_STEPS = [1, 0.5, 0.25] as const;

export interface RemainingMacro {
  key: MacroKey;
  target: number | null;
  eaten: number;
  /** target − eaten; negative = over. Null when there is no target. */
  remaining: number | null;
}

export function remainingMacros(targets: MacroTargets, eaten: MacroValues): RemainingMacro[] {
  return MACRO_KEYS.map((key) => {
    const target = targets[key];
    const usable = target !== null && Number.isFinite(target) && target > 0 ? target : null;
    return {
      key,
      target: usable,
      eaten: eaten[key],
      remaining: usable === null ? null : round(usable - eaten[key], 1),
    };
  });
}

export interface FitCandidate {
  id: string;
  foodItemId: string;
  kind: "food" | "recipe";
  name: string;
  /** The usual portion this candidate is logged in. */
  quantity: number;
  unit: string;
  /** Macros of that usual portion. */
  macros: MacroValues;
}

export interface FitSuggestion {
  id: string;
  foodItemId: string;
  kind: "food" | "recipe";
  name: string;
  quantity: number;
  unit: string;
  macros: MacroValues;
  score: number;
  /** Human sentence: "Fills 32 g of your 45 g protein gap" */
  reason: string;
}

export type FitResult =
  | { status: "no_targets" }
  | { status: "met"; message: string }
  | { status: "ok"; suggestions: FitSuggestion[] };

export function scorePortion(macros: MacroValues, remaining: RemainingMacro[]): number | null {
  let fill = 0;
  let over = 0;
  for (const row of remaining) {
    if (row.target === null || row.remaining === null) continue;
    const open = Math.max(0, row.remaining);
    const value = Math.max(0, macros[row.key]);
    if (row.key === "calories") {
      const allowed = open * (1 + CALORIE_TOLERANCE.ratio) + CALORIE_TOLERANCE.absolute;
      if (value > allowed) return null;
    }
    const need = open / row.target;
    fill += need * (Math.min(value, open) / row.target);
    over += Math.max(0, value - open) / row.target;
  }
  return fill - OVERSHOOT_PENALTY * over;
}

function scale(macros: MacroValues, factor: number): MacroValues {
  return {
    calories: Math.round(macros.calories * factor),
    protein: round(macros.protein * factor, 1),
    carbs: round(macros.carbs * factor, 1),
    fat: round(macros.fat * factor, 1),
  };
}

const UNITS: Record<MacroKey, string> = { calories: " kcal", protein: " g", carbs: " g", fat: " g" };
const LABELS: Record<MacroKey, string> = { calories: "calorie", protein: "protein", carbs: "carb", fat: "fat" };

function reasonFor(macros: MacroValues, remaining: RemainingMacro[]): string {
  // Name the gap that contributes most to the fit score (need-weighted),
  // so closing a big protein gap outranks topping off a tiny fat gap.
  let best: { key: MacroKey; share: number; open: number } | null = null;
  for (const row of remaining) {
    if (row.target === null || row.remaining === null || row.remaining <= 0) continue;
    if (row.key === "calories") continue;
    const share = (row.remaining / row.target) * (Math.min(macros[row.key], row.remaining) / row.target);
    if (!best || share > best.share) best = { key: row.key, share, open: row.remaining };
  }
  if (best && best.share > 0) {
    const filled = Math.min(macros[best.key], best.open);
    return `Fills ${Math.round(filled)}${UNITS[best.key]} of your ${Math.round(best.open)}${UNITS[best.key]} ${LABELS[best.key]} gap`;
  }
  return `${macros.calories} kcal of what's left`;
}

export function rankMacroFits(
  candidates: FitCandidate[],
  remaining: RemainingMacro[],
  limit = 5,
): FitResult {
  const targeted = remaining.filter((row) => row.target !== null);
  if (targeted.length === 0) return { status: "no_targets" };

  const calories = remaining.find((row) => row.key === "calories");
  const anyOpen = targeted.some((row) => (row.remaining ?? 0) > 0);
  if (!anyOpen || (calories?.remaining !== null && calories?.remaining !== undefined && calories.remaining <= 0)) {
    return {
      status: "met",
      message:
        calories?.remaining !== null && calories?.remaining !== undefined && calories.remaining < 0
          ? `You're ${Math.round(-calories.remaining)} kcal over today's target — nothing to add.`
          : "Today's targets are met — nothing left to fill.",
    };
  }

  const suggestions: FitSuggestion[] = [];
  for (const candidate of candidates) {
    // The largest step (usual portion first) that fits and helps.
    let best: { factor: number; score: number; macros: MacroValues } | null = null;
    for (const factor of PORTION_STEPS) {
      const macros = scale(candidate.macros, factor);
      if (macros.calories <= 0 && macros.protein <= 0 && macros.carbs <= 0 && macros.fat <= 0) continue;
      const score = scorePortion(macros, remaining);
      if (score === null || score <= 0) continue;
      best = { factor, score, macros };
      break;
    }
    if (!best || best.score <= 0) continue;
    suggestions.push({
      id: candidate.id,
      foodItemId: candidate.foodItemId,
      kind: candidate.kind,
      name: candidate.name,
      quantity: round(candidate.quantity * best.factor, 2),
      unit: candidate.unit,
      macros: best.macros,
      score: round(best.score, 4),
      reason: reasonFor(best.macros, remaining),
    });
  }

  suggestions.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { status: "ok", suggestions: suggestions.slice(0, limit) };
}

function round(value: number, places: number): number {
  const factor = Math.pow(10, places);
  return Math.round(value * factor) / factor;
}
