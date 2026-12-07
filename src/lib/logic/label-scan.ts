import { z } from "zod/v4";

import {
  CORE_NUTRIENTS,
  EXTRA_NUTRIENTS,
  NUTRIENT_LABELS,
  NUTRIENT_UNITS,
  type CoreNutrient,
  type ExtraNutrient,
  type NormalizedFood,
} from "@/lib/logic/food";
import { isServingUnit, type NutrientBasis } from "@/lib/logic/servings";

/**
 * Quick Add Food — the pure half: what a nutrition-label extraction looks
 * like, how it is validated, how its units are normalised, how it (or a
 * barcode hit) becomes an editable draft, and the sanity checks the review
 * screen shows.
 *
 * Nothing here talks to a model, a provider or the database, so the whole
 * "did we read this label correctly" story is unit-testable, and the review
 * form can re-run `checkFoodDraft` on every keystroke in the browser.
 *
 * The governing rule, from the spec: **never guess, never silently fix.**
 * A value the photo does not show stays null. A value that fails a check is
 * kept and FLAGGED for the user; the only automatic changes are lossless
 * unit conversions (0.16 g sodium → 160 mg), and even those are noted.
 *
 * zod/v4 (shipped inside the project's zod 3.25) is used here because the
 * Anthropic SDK's `zodOutputFormat` helper takes v4 schemas — one schema is
 * both the structured-output contract sent to the model and the validator
 * applied to what comes back.
 */

// ---------------------------------------------------------------------------
// The extraction contract
// ---------------------------------------------------------------------------

/** An amount exactly as printed: the number and the unit next to it. */
const printedAmount = z.object({
  value: z.number().nullable(),
  unit: z.string().nullable(),
});
export type PrintedAmount = z.infer<typeof printedAmount>;

export const LABEL_NUTRIENT_FIELDS = [
  "totalFat",
  "saturatedFat",
  "transFat",
  "cholesterol",
  "sodium",
  "totalCarbs",
  "fiber",
  "totalSugars",
  "addedSugars",
  "protein",
] as const;
export type LabelNutrientField = (typeof LABEL_NUTRIENT_FIELDS)[number];

export const labelExtractionSchema = z.object({
  /** False when the image is not a legible nutrition panel at all. */
  readable: z.boolean(),
  /** Why not, in a few words ("blurry", "glare over the numbers", "not a label"). */
  unreadableReason: z.string().nullable(),
  name: z.string().nullable(),
  brand: z.string().nullable(),
  /** Which column was read: US labels are per serving; EU ones often per 100 g/ml. */
  basis: z.enum(["per_serving", "per_100g", "per_100ml"]),
  /** The household serving as printed: "2/3 cup", "1 bar", "3 pieces". */
  servingSize: z.object({
    amount: z.number().nullable(),
    unit: z.string().nullable(),
    text: z.string().nullable(),
  }),
  /** The metric weight/volume printed with it: the "(55g)" in "2/3 cup (55g)". */
  servingSizeMetric: printedAmount,
  servingsPerContainer: z.number().nullable(),
  /** Energy as printed: kcal on US labels, possibly kJ (with or without kcal) elsewhere. */
  calories: printedAmount,
  totalFat: printedAmount,
  saturatedFat: printedAmount,
  transFat: printedAmount,
  cholesterol: printedAmount,
  sodium: printedAmount,
  totalCarbs: printedAmount,
  fiber: printedAmount,
  totalSugars: printedAmount,
  addedSugars: printedAmount,
  protein: printedAmount,
  /** Vitamins and minerals, as listed below the macros. */
  micronutrients: z.array(
    z.object({
      name: z.string(),
      value: z.number().nullable(),
      unit: z.string().nullable(),
      percentDailyValue: z.number().nullable(),
    }),
  ),
  /** Field names (from this schema) the model could not read with confidence. */
  uncertainFields: z.array(z.string()),
});
export type LabelExtraction = z.infer<typeof labelExtractionSchema>;

/** The all-unknown extraction: what a total failure salvages to. */
export function emptyExtraction(): LabelExtraction {
  const blank = { value: null, unit: null };
  return {
    readable: false,
    unreadableReason: null,
    name: null,
    brand: null,
    basis: "per_serving",
    servingSize: { amount: null, unit: null, text: null },
    servingSizeMetric: { ...blank },
    servingsPerContainer: null,
    calories: { ...blank },
    totalFat: { ...blank },
    saturatedFat: { ...blank },
    transFat: { ...blank },
    cholesterol: { ...blank },
    sodium: { ...blank },
    totalCarbs: { ...blank },
    fiber: { ...blank },
    totalSugars: { ...blank },
    addedSugars: { ...blank },
    protein: { ...blank },
    micronutrients: [],
    uncertainFields: [],
  };
}

export type ExtractionParse =
  | { ok: true; data: LabelExtraction }
  | {
      ok: false;
      /** Field-by-field salvage: every field that DID validate, the rest null. */
      partial: LabelExtraction;
      /** How many top-level fields were salvaged — 0 means nothing usable. */
      salvaged: number;
      error: string;
    };

/**
 * Parse model output text into a validated extraction.
 *
 * Structured outputs make a malformed response rare, not impossible (a
 * `max_tokens` cut-off, a refusal, a proxy that strips the format). Anything
 * that is not a fully valid object is salvaged field by field — each
 * top-level key is validated on its own — so a single bad field never throws
 * away the eleven good ones the user would otherwise retype.
 */
export function parseExtraction(text: string): ExtractionParse {
  let json: unknown;
  try {
    json = JSON.parse(stripCodeFence(text));
  } catch {
    return { ok: false, partial: emptyExtraction(), salvaged: 0, error: "The response was not JSON." };
  }

  const full = labelExtractionSchema.safeParse(json);
  if (full.success) return { ok: true, data: full.data };

  const partial = emptyExtraction();
  let salvaged = 0;
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const source = json as Record<string, unknown>;
    const shape = labelExtractionSchema.shape;
    for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
      if (!(key in source)) continue;
      const field = shape[key].safeParse(source[key]);
      if (field.success) {
        (partial as Record<string, unknown>)[key] = field.data;
        salvaged += 1;
      }
    }
    // A salvaged partial is shown for manual completion, so it must never
    // claim the label was unreadable merely because `readable` was the bad key.
    if (!("readable" in source) || typeof source.readable !== "boolean") partial.readable = salvaged > 0;
  }
  return {
    ok: false,
    partial,
    salvaged,
    error: `The response did not match the label format (${full.error.issues.length} problem${
      full.error.issues.length === 1 ? "" : "s"
    }).`,
  };
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

type MassUnit = "g" | "mg" | "µg";

/** Grams per unit, for the mass units a label prints. */
const MASS_FACTORS: Record<MassUnit, number> = { g: 1, mg: 0.001, "µg": 0.000_001 };

/** "mcg", "μg" (Greek mu), "ug", "micrograms" → "µg"; "Grams" → "g"; unknown → null. */
export function canonicalMassUnit(unit: string | null | undefined): MassUnit | null {
  if (!unit) return null;
  const u = unit.trim().toLowerCase().replace(/\.$/, "");
  if (["g", "gr", "gram", "grams"].includes(u)) return "g";
  if (["mg", "milligram", "milligrams"].includes(u)) return "mg";
  if (["mcg", "µg", "μg", "ug", "microgram", "micrograms"].includes(u)) return "µg";
  return null;
}

export type Conversion =
  | { ok: true; value: number; converted: boolean; from: string }
  | { ok: false; reason: "missing" | "unknown_unit" | "negative" | "iu"; raw: PrintedAmount };

/**
 * Normalise a printed amount into the app's stored unit for `nutrient`
 * (g for macros, mg for sodium/cholesterol/minerals, µg for vitamins A/D/K/
 * B12/folate — see NUTRIENT_UNITS). Mass-to-mass is arithmetic and always
 * applied. A missing unit is assumed to be the label's standard unit for that
 * row (US panels omit nothing, so this only covers OCR dropping it) — and the
 * caller flags it. IU is converted only for vitamin D, where 1 µg = 40 IU by
 * definition; A and E depend on the source form, so they are refused.
 */
export function normalizeNutrientAmount(
  nutrient: CoreNutrient | ExtraNutrient,
  amount: PrintedAmount,
): Conversion {
  if (amount.value === null || !Number.isFinite(amount.value)) {
    return { ok: false, reason: "missing", raw: amount };
  }
  if (amount.value < 0) return { ok: false, reason: "negative", raw: amount };

  const target = NUTRIENT_UNITS[nutrient] as MassUnit;
  const rawUnit = amount.unit?.trim() ?? "";

  if (/^i\.?u\.?$/i.test(rawUnit)) {
    if (nutrient === "vitaminD") {
      return { ok: true, value: round(amount.value / 40, 3), converted: true, from: `${amount.value} IU` };
    }
    return { ok: false, reason: "iu", raw: amount };
  }

  const source = rawUnit === "" ? target : canonicalMassUnit(rawUnit);
  if (!source) return { ok: false, reason: "unknown_unit", raw: amount };

  const value = (amount.value * MASS_FACTORS[source]) / MASS_FACTORS[target];
  return {
    ok: true,
    value: round(value, target === "g" ? 2 : 3),
    converted: source !== target || rawUnit === "",
    from: `${amount.value}${rawUnit ? ` ${rawUnit}` : ""}`,
  };
}

const KJ_PER_KCAL = 4.184;

function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// The editable draft
// ---------------------------------------------------------------------------

/** How a food was captured — `FoodItem.captureSource`. */
export const CAPTURE_SOURCES = ["open_food_facts", "usda", "label_scan", "manual"] as const;
export type CaptureSource = (typeof CAPTURE_SOURCES)[number];

export const CAPTURE_SOURCE_LABELS: Record<CaptureSource, string> = {
  open_food_facts: "Open Food Facts",
  usda: "USDA FoodData Central",
  label_scan: "Label photo",
  manual: "Entered by hand",
};

/** Core nutrient values may be null: "not on the label" is not zero. */
export type DraftNutrients = Record<CoreNutrient, number | null>;

/**
 * The review form's state. Everything the user can edit before Save, and
 * nothing the server will not re-validate.
 */
export interface FoodDraft {
  name: string;
  brand: string;
  barcode: string;
  basis: NutrientBasis;
  servingSize: number | null;
  servingUnit: string;
  servingLabel: string;
  servingsPerContainer: number | null;
  nutrients: DraftNutrients;
  extras: Partial<Record<ExtraNutrient, number>>;
}

export type DraftField =
  | "name"
  | "brand"
  | "barcode"
  | "servingSize"
  | "servingUnit"
  | "servingsPerContainer"
  | CoreNutrient
  | ExtraNutrient;

export type FlagLevel = "error" | "warning" | "uncertain" | "info";

export interface DraftFlag {
  field: DraftField | "label";
  level: FlagLevel;
  message: string;
}

export function emptyDraft(barcode = ""): FoodDraft {
  return {
    name: "",
    brand: "",
    barcode,
    basis: "per_serving",
    servingSize: 1,
    servingUnit: "serving",
    servingLabel: "",
    servingsPerContainer: null,
    nutrients: { calories: null, protein: null, carbs: null, fat: null, fiber: null, sugar: null, sodium: null },
    extras: {},
  };
}

/** Which draft nutrient each label row lands in. */
const LABEL_ROW_TARGET: Record<LabelNutrientField, CoreNutrient | ExtraNutrient> = {
  totalFat: "fat",
  saturatedFat: "saturatedFat",
  transFat: "transFat",
  cholesterol: "cholesterol",
  sodium: "sodium",
  totalCarbs: "carbs",
  fiber: "fiber",
  totalSugars: "sugar",
  addedSugars: "addedSugar",
  protein: "protein",
};

/** Label names for vitamins/minerals → the app's nutrient keys. */
const MICRO_ALIASES: Array<[RegExp, ExtraNutrient]> = [
  [/^vit(amin)?\.?\s*a\b/i, "vitaminA"],
  [/^vit(amin)?\.?\s*c\b|ascorbic/i, "vitaminC"],
  [/^vit(amin)?\.?\s*d\d?\b/i, "vitaminD"],
  [/^vit(amin)?\.?\s*e\b/i, "vitaminE"],
  [/^vit(amin)?\.?\s*k\d?\b/i, "vitaminK"],
  [/^vit(amin)?\.?\s*b-?6\b|pyridoxine/i, "vitaminB6"],
  [/^vit(amin)?\.?\s*b-?12\b|cobalamin/i, "vitaminB12"],
  [/folate|folic acid|^vit(amin)?\.?\s*b-?9\b/i, "folate"],
  [/^calcium/i, "calcium"],
  [/^iron/i, "iron"],
  [/^potassium/i, "potassium"],
  [/^magnesium/i, "magnesium"],
  [/^zinc/i, "zinc"],
  [/^caffeine/i, "caffeine"],
  [/mono-?unsaturated/i, "monounsaturatedFat"],
  [/poly-?unsaturated/i, "polyunsaturatedFat"],
];

export function micronutrientKey(name: string): ExtraNutrient | null {
  const trimmed = name.trim();
  for (const [pattern, key] of MICRO_ALIASES) if (pattern.test(trimmed)) return key;
  return null;
}

/** Map the model's own field names onto the draft's, for highlighting. */
const UNCERTAIN_FIELD_TARGET: Record<string, DraftField> = {
  name: "name",
  brand: "brand",
  servingSize: "servingSize",
  servingSizeMetric: "servingSize",
  servingsPerContainer: "servingsPerContainer",
  calories: "calories",
  ...Object.fromEntries(LABEL_NUTRIENT_FIELDS.map((field) => [field, LABEL_ROW_TARGET[field]])),
};

function nutrientLabel(key: CoreNutrient | ExtraNutrient): string {
  return NUTRIENT_LABELS[key] ?? key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * An extraction → a draft plus the flags that came from READING it (unit
 * conversions, unreadable rows, low-confidence fields). The sanity checks on
 * the numbers themselves are `checkFoodDraft`, run separately so the form can
 * re-run them as the user edits.
 */
export function draftFromExtraction(
  extraction: LabelExtraction,
  barcode = "",
): { draft: FoodDraft; flags: DraftFlag[] } {
  const draft = emptyDraft(barcode);
  const flags: DraftFlag[] = [];

  if (!extraction.readable) {
    flags.push({
      field: "label",
      level: "error",
      message: extraction.unreadableReason
        ? `The label could not be read (${extraction.unreadableReason}). Retake the photo, or fill the form in by hand.`
        : "The label could not be read. Retake the photo, or fill the form in by hand.",
    });
  }

  draft.name = extraction.name?.trim() ?? "";
  draft.brand = extraction.brand?.trim() ?? "";

  // --- serving ---------------------------------------------------------------
  const household = extraction.servingSize;
  const metric = extraction.servingSizeMetric;
  const householdText =
    household.text?.trim() ||
    [household.amount, household.unit].filter((part) => part !== null && part !== "").join(" ");
  const metricUnit = metric.unit ? metricServingUnit(metric.unit) : null;

  if (extraction.basis === "per_100g" || extraction.basis === "per_100ml") {
    const unit = extraction.basis === "per_100g" ? "g" : "ml";
    if (unit === "g") {
      draft.basis = "per_100g";
      // Project convention: a per_100g food stores its default serving in grams.
      draft.servingSize = metric.value !== null && metricUnit === "g" && metric.value > 0 ? metric.value : 100;
      draft.servingUnit = "g";
    } else {
      // Per 100 ml has no weight without a density, so it is stored as a
      // 100 ml portion — honest, and still loggable in portions.
      draft.basis = "per_serving";
      draft.servingSize = 100;
      draft.servingUnit = "ml";
    }
    draft.servingLabel = `${unit === "g" ? "100 g" : "100 ml"} (label column)`;
  } else if (metric.value !== null && metric.value > 0 && metricUnit) {
    draft.servingSize = round(metricUnit === "mg" ? metric.value / 1000 : metric.value, 2);
    draft.servingUnit = metricUnit === "mg" ? "g" : metricUnit;
    draft.servingLabel = householdText
      ? `${householdText} (${metric.value} ${metric.unit})`
      : `${metric.value} ${metric.unit}`;
  } else if (household.amount !== null && household.amount > 0 && household.unit && isServingUnit(household.unit.toLowerCase())) {
    draft.servingSize = household.amount;
    draft.servingUnit = household.unit.toLowerCase();
    draft.servingLabel = householdText;
  } else {
    draft.servingSize = 1;
    draft.servingUnit = "serving";
    draft.servingLabel = householdText;
    if (extraction.readable) {
      flags.push({
        field: "servingSize",
        level: "info",
        message: "No weight is printed for the serving, so it can be logged by servings but not by grams.",
      });
    }
  }
  draft.servingsPerContainer =
    extraction.servingsPerContainer !== null && extraction.servingsPerContainer > 0
      ? extraction.servingsPerContainer
      : null;

  // --- energy ------------------------------------------------------------------
  const energy = extraction.calories;
  if (energy.value !== null) {
    const unit = energy.unit?.trim().toLowerCase() ?? "";
    if (energy.value < 0) {
      flags.push({ field: "calories", level: "error", message: `Calories read as ${energy.value}; a negative is a misread. Enter it from the label.` });
    } else if (unit === "kj") {
      draft.nutrients.calories = round(energy.value / KJ_PER_KCAL, 0);
      flags.push({
        field: "calories",
        level: "info",
        message: `Converted from ${energy.value} kJ (÷ 4.184). Check the label for a kcal figure.`,
      });
    } else if (unit === "" || unit === "kcal" || unit === "cal" || unit === "calories") {
      draft.nutrients.calories = energy.value;
    } else {
      flags.push({
        field: "calories",
        level: "warning",
        message: `Energy read as "${energy.value} ${energy.unit}", a unit the app does not know. Enter kcal by hand.`,
      });
    }
  }

  // --- macro rows ---------------------------------------------------------------
  for (const field of LABEL_NUTRIENT_FIELDS) {
    const target = LABEL_ROW_TARGET[field];
    applyAmount(draft, flags, target, extraction[field]);
  }

  // --- vitamins & minerals ------------------------------------------------------
  const untracked: string[] = [];
  for (const micro of extraction.micronutrients) {
    const key = micronutrientKey(micro.name);
    if (!key) {
      if (micro.value !== null) untracked.push(`${micro.name} ${micro.value}${micro.unit ? ` ${micro.unit}` : ""}`);
      continue;
    }
    if (micro.value === null) {
      if (micro.percentDailyValue !== null) {
        flags.push({
          field: key,
          level: "info",
          message: `${nutrientLabel(key)}: only ${micro.percentDailyValue}% DV is printed, no amount — not converted.`,
        });
      }
      continue;
    }
    applyAmount(draft, flags, key, { value: micro.value, unit: micro.unit });
  }
  if (untracked.length > 0) {
    flags.push({
      field: "label",
      level: "info",
      message: `Also on the label but not tracked by the app: ${untracked.join(", ")}.`,
    });
  }

  // --- the model's own doubts -----------------------------------------------------
  const doubted = new Set<DraftField>();
  for (const name of extraction.uncertainFields) {
    const target = UNCERTAIN_FIELD_TARGET[name] ?? (micronutrientKey(name) as DraftField | null);
    if (target && !doubted.has(target)) {
      doubted.add(target);
      flags.push({ field: target, level: "uncertain", message: "Hard to read on the photo — check it against the label." });
    }
  }

  return { draft, flags };
}

function metricServingUnit(unit: string): "g" | "ml" | "mg" | null {
  const u = unit.trim().toLowerCase();
  if (canonicalMassUnit(u) === "g") return "g";
  if (canonicalMassUnit(u) === "mg") return "mg";
  if (["ml", "milliliter", "milliliters", "millilitre", "millilitres"].includes(u)) return "ml";
  return null;
}

function applyAmount(
  draft: FoodDraft,
  flags: DraftFlag[],
  key: CoreNutrient | ExtraNutrient,
  amount: PrintedAmount,
): void {
  const result = normalizeNutrientAmount(key, amount);
  const label = nutrientLabel(key);
  if (result.ok) {
    setDraftNutrient(draft, key, result.value);
    if (result.converted && amount.unit) {
      flags.push({
        field: key,
        level: "info",
        message: `${label}: converted from ${result.from} to ${result.value} ${NUTRIENT_UNITS[key]}.`,
      });
    } else if (result.converted) {
      flags.push({
        field: key,
        level: "uncertain",
        message: `${label}: no unit was read; assumed ${NUTRIENT_UNITS[key]}.`,
      });
    }
    return;
  }
  switch (result.reason) {
    case "missing":
      return;
    case "negative":
      flags.push({
        field: key,
        level: "error",
        message: `${label} read as ${amount.value}; a negative is a misread, so it was left blank. Enter it from the label.`,
      });
      return;
    case "iu":
      flags.push({
        field: key,
        level: "info",
        message: `${label}: ${amount.value} IU can't be converted to ${NUTRIENT_UNITS[key]} without knowing its form — left blank.`,
      });
      return;
    case "unknown_unit":
      flags.push({
        field: key,
        level: "warning",
        message: `${label} read as "${amount.value} ${amount.unit}", a unit the app does not know — left blank.`,
      });
  }
}

function setDraftNutrient(draft: FoodDraft, key: CoreNutrient | ExtraNutrient, value: number): void {
  if ((CORE_NUTRIENTS as readonly string[]).includes(key)) {
    draft.nutrients[key as CoreNutrient] = value;
  } else {
    draft.extras[key as ExtraNutrient] = value;
  }
}

/**
 * A barcode hit (Open Food Facts, USDA, or a row already in the database) →
 * the same draft the label path produces, so one review screen serves both.
 * A core value the provider did not supply is null, not the zero the
 * normalised record stores — `completeness` is what says which is which.
 */
export function draftFromNormalizedFood(food: NormalizedFood): { draft: FoodDraft; flags: DraftFlag[] } {
  const flags: DraftFlag[] = [];
  const nutrients = { ...food.nutrients } as DraftNutrients;
  if (food.completeness < 1) {
    flags.push({
      field: "label",
      level: "warning",
      message: "This record is incomplete — values the source did not provide show as 0. Check them against the package.",
    });
  }
  const extras: FoodDraft["extras"] = {};
  for (const key of EXTRA_NUTRIENTS) {
    const value = food.extraNutrients[key];
    if (typeof value === "number" && Number.isFinite(value)) extras[key] = value;
  }
  return {
    draft: {
      name: food.name,
      brand: food.brand ?? "",
      barcode: food.barcode ?? "",
      basis: food.basis,
      servingSize: food.servingSize,
      servingUnit: food.servingUnit,
      servingLabel: food.servingLabel ?? "",
      servingsPerContainer: null,
      nutrients,
      extras,
    },
    flags,
  };
}

// ---------------------------------------------------------------------------
// Sanity checks — run on the draft, so they track the user's edits
// ---------------------------------------------------------------------------

/** kcal per gram — the Atwater factors a label's calories are derived from. */
const KCAL_PER_G = { protein: 4, carbs: 4, fat: 9, fiber: 2 } as const;

/** How far apart label calories and macro maths may be before it is flagged. */
export const ENERGY_TOLERANCE = { absoluteKcal: 15, relative: 0.2 } as const;

/**
 * The calories the macros imply, two ways: plain 4/4/9, and with fiber at
 * 2 kcal/g (how many labels compute it). A label matching EITHER is fine.
 */
export function impliedCalories(n: Pick<DraftNutrients, "protein" | "carbs" | "fat" | "fiber">): number[] | null {
  if (n.protein === null || n.carbs === null || n.fat === null) return null;
  const plain = n.protein * KCAL_PER_G.protein + n.carbs * KCAL_PER_G.carbs + n.fat * KCAL_PER_G.fat;
  const estimates = [plain];
  if (n.fiber !== null && n.fiber > 0 && n.fiber <= n.carbs) {
    estimates.push(plain - n.fiber * (KCAL_PER_G.carbs - KCAL_PER_G.fiber));
  }
  return estimates;
}

/**
 * Everything worth a second look before Save. Errors block Save (the server
 * would refuse them anyway); warnings are shown and left to the user —
 * mismatches are flagged, never "corrected".
 */
export function checkFoodDraft(draft: FoodDraft): DraftFlag[] {
  const flags: DraftFlag[] = [];
  const n = draft.nutrients;

  if (!draft.name.trim()) flags.push({ field: "name", level: "error", message: "A name is required." });

  if (draft.servingSize === null || !(draft.servingSize > 0)) {
    flags.push({ field: "servingSize", level: "error", message: "Serving size must be greater than 0." });
  } else if (draft.servingUnit === "g" && draft.servingSize > 2000) {
    flags.push({ field: "servingSize", level: "warning", message: `${draft.servingSize} g is a very large serving — check for a misread digit.` });
  }

  if (draft.barcode && !/^\d{8,14}$/.test(draft.barcode)) {
    flags.push({ field: "barcode", level: "error", message: "A barcode is 8–14 digits." });
  }

  if (n.calories === null) {
    flags.push({ field: "calories", level: "error", message: "Calories are required." });
  }

  for (const key of CORE_NUTRIENTS) {
    const value = n[key];
    if (value !== null && value < 0) flags.push({ field: key, level: "error", message: `${nutrientLabel(key)} cannot be negative.` });
  }
  for (const [key, value] of Object.entries(draft.extras) as Array<[ExtraNutrient, number]>) {
    if (value < 0) flags.push({ field: key, level: "error", message: `${nutrientLabel(key)} cannot be negative.` });
  }

  // Energy vs the 4/4/9 maths.
  const implied = impliedCalories(n);
  if (implied && n.calories !== null && n.calories >= 0) {
    const calories = n.calories;
    const close = implied.some((estimate) => {
      const allowed = Math.max(ENERGY_TOLERANCE.absoluteKcal, ENERGY_TOLERANCE.relative * Math.max(calories, estimate));
      return Math.abs(calories - estimate) <= allowed;
    });
    const hasAlcohol = (draft.extras.alcohol ?? 0) > 0;
    if (!close && !hasAlcohol) {
      flags.push({
        field: "calories",
        level: "warning",
        message: `${calories} kcal doesn't match the macros: ${n.protein} g protein × 4 + ${n.carbs} g carbs × 4 + ${n.fat} g fat × 9 ≈ ${Math.round(implied[0])} kcal. Check for a misread digit.`,
      });
    }
  }

  // Sub-totals can't exceed their totals (0.5 g of rounding slack).
  const slack = 0.5;
  const sat = draft.extras.saturatedFat ?? 0;
  const trans = draft.extras.transFat ?? 0;
  if (n.fat !== null && sat + trans > n.fat + slack) {
    flags.push({
      field: sat >= trans ? "saturatedFat" : "transFat",
      level: "warning",
      message: `Saturated + trans fat (${round(sat + trans, 2)} g) is more than total fat (${n.fat} g).`,
    });
  }
  if (n.carbs !== null && n.sugar !== null && n.sugar > n.carbs + slack) {
    flags.push({ field: "sugar", level: "warning", message: `Sugars (${n.sugar} g) are more than total carbs (${n.carbs} g).` });
  }
  if (n.carbs !== null && n.fiber !== null && n.fiber > n.carbs + slack) {
    flags.push({ field: "fiber", level: "warning", message: `Fiber (${n.fiber} g) is more than total carbs (${n.carbs} g).` });
  }
  const added = draft.extras.addedSugar;
  if (added !== undefined && n.sugar !== null && added > n.sugar + slack) {
    flags.push({ field: "addedSugar", level: "warning", message: `Added sugars (${added} g) are more than total sugars (${n.sugar} g).` });
  }

  // Macros can't weigh more than the serving.
  if (draft.servingUnit === "g" && draft.servingSize && draft.basis === "per_serving") {
    const mass = (n.protein ?? 0) + (n.carbs ?? 0) + (n.fat ?? 0);
    if (mass > draft.servingSize + 1) {
      flags.push({
        field: "servingSize",
        level: "warning",
        message: `Protein + carbs + fat (${round(mass, 1)} g) weigh more than the ${draft.servingSize} g serving.`,
      });
    }
  }
  if (draft.basis === "per_100g") {
    const mass = (n.protein ?? 0) + (n.carbs ?? 0) + (n.fat ?? 0);
    if (mass > 101) {
      flags.push({ field: "carbs", level: "warning", message: `Protein + carbs + fat (${round(mass, 1)} g) exceed 100 g per 100 g.` });
    }
  }

  if (n.sodium !== null && n.sodium > 10_000) {
    flags.push({ field: "sodium", level: "warning", message: `${n.sodium} mg of sodium is implausibly high — is it in grams?` });
  }

  return flags;
}

export function hasBlockingFlags(flags: DraftFlag[]): boolean {
  return flags.some((flag) => flag.level === "error");
}

/** Strongest level first — what a field is highlighted with when it carries several. */
const LEVEL_RANK: Record<FlagLevel, number> = { error: 0, warning: 1, uncertain: 2, info: 3 };

export function flagsByField(flags: DraftFlag[]): Map<DraftFlag["field"], DraftFlag[]> {
  const map = new Map<DraftFlag["field"], DraftFlag[]>();
  for (const flag of [...flags].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level])) {
    const list = map.get(flag.field);
    if (list) list.push(flag);
    else map.set(flag.field, [flag]);
  }
  return map;
}
