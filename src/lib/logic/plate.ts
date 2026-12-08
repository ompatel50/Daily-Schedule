import { z } from "zod/v4";

import { canConvert, isServingUnit, type AnyServingUnit, type ServingCapableFood } from "@/lib/logic/servings";

/**
 * "Snap a plated meal" — the pure half. Claude looks at a photo of a plate
 * and returns the items it can see with an ESTIMATED portion and a stated
 * confidence (src/server/nutrition/plate-extract.ts). Everything here turns
 * that into review rows the user edits; nothing is ever logged without the
 * review screen's explicit "Log".
 *
 * Honesty rules carried into the UI:
 *  * every row is an estimate, and says so, with the model's own confidence;
 *  * a portion the model would not commit to stays null — the row falls back
 *    to "1 serving" for the user to fix, it is never filled with a typical value;
 *  * a photo that isn't food gives no rows and the reason, not a guess.
 */

export const PLATE_CONFIDENCES = ["high", "medium", "low"] as const;
export type PlateConfidence = (typeof PLATE_CONFIDENCES)[number];

export const plateItemSchema = z.object({
  /** A plain, generic food name a nutrition database would know ("white rice"). */
  name: z.string(),
  /** What the model saw that the name drops ("fried, with skin"). */
  description: z.string().nullable(),
  /** The estimated amount in `unit`, or null when it will not estimate one. */
  quantity: z.number().nullable(),
  unit: z.string().nullable(),
  /** The estimated weight in grams, or null. */
  grams: z.number().nullable(),
  confidence: z.enum(PLATE_CONFIDENCES),
});
export type PlateItem = z.infer<typeof plateItemSchema>;

export const plateExtractionSchema = z.object({
  /** False when the photo does not show food that could be logged. */
  isFood: z.boolean(),
  notFoodReason: z.string().nullable(),
  items: z.array(plateItemSchema),
  /** Anything the user should know about the whole estimate (hidden sauces, a shared plate…). */
  notes: z.string().nullable(),
});
export type PlateExtraction = z.infer<typeof plateExtractionSchema>;

export function emptyPlateExtraction(): PlateExtraction {
  return { isFood: true, notFoodReason: null, items: [], notes: null };
}

/** A plate rarely has more; more is a sign of a confused read. */
export const MAX_PLATE_ITEMS = 12;
/** A single item estimated above this is not a portion. */
const MAX_ITEM_GRAMS = 3000;

export type PlateParse =
  | { ok: true; data: PlateExtraction }
  | { ok: false; partial: PlateExtraction; salvaged: number; error: string };

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

/**
 * Validate the model's JSON. A response that fails the schema keeps every
 * item that did validate on its own (counted in `salvaged`), so a retry can
 * pick the better of two attempts and a last failure still pre-fills rows.
 */
export function parsePlateExtraction(text: string): PlateParse {
  let json: unknown;
  try {
    json = JSON.parse(stripCodeFence(text));
  } catch {
    return { ok: false, partial: emptyPlateExtraction(), salvaged: 0, error: "The response was not JSON." };
  }
  const full = plateExtractionSchema.safeParse(json);
  if (full.success) return { ok: true, data: full.data };

  const partial = emptyPlateExtraction();
  let salvaged = 0;
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const source = json as Record<string, unknown>;
    if (Array.isArray(source.items)) {
      for (const raw of source.items) {
        const item = plateItemSchema.safeParse(raw);
        if (item.success) {
          partial.items.push(item.data);
          salvaged += 1;
        }
      }
    }
    if (typeof source.notes === "string") partial.notes = source.notes;
  }
  return { ok: false, partial, salvaged, error: "The response did not match the plate format." };
}

/** Units the model may say that the app knows by another name. */
const UNIT_ALIASES: Record<string, AnyServingUnit> = {
  gram: "g",
  grams: "g",
  ounce: "oz",
  ounces: "oz",
  cups: "cup",
  tablespoon: "tbsp",
  tablespoons: "tbsp",
  teaspoon: "tsp",
  teaspoons: "tsp",
  pieces: "piece",
  item: "piece",
  items: "piece",
  whole: "piece",
  slices: "slice",
  servings: "serving",
  portion: "serving",
  portions: "serving",
  milliliter: "ml",
  milliliters: "ml",
  millilitre: "ml",
  millilitres: "ml",
};

export function normalizePlateUnit(unit: string | null): AnyServingUnit | null {
  if (!unit) return null;
  const key = unit.trim().toLowerCase();
  if (isServingUnit(key)) return key;
  return UNIT_ALIASES[key] ?? null;
}

function positive(value: number | null, max: number): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0 || value > max) return null;
  return Math.round(value * 100) / 100;
}

/** One review row before a food is chosen for it. */
export interface PlateDraft {
  name: string;
  description: string | null;
  quantity: number;
  unit: AnyServingUnit;
  /** The model's weight estimate, kept to re-fit the amount to the chosen food. */
  grams: number | null;
  confidence: PlateConfidence;
  /** True when the model gave no usable portion and the row says "1 serving". */
  portionMissing: boolean;
}

export function plateDrafts(extraction: PlateExtraction): PlateDraft[] {
  if (!extraction.isFood) return [];
  const drafts: PlateDraft[] = [];
  for (const item of extraction.items) {
    const name = item.name.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name) continue;
    const grams = positive(item.grams, MAX_ITEM_GRAMS);
    const unit = normalizePlateUnit(item.unit);
    const quantity = positive(item.quantity, 5000);
    let amount: { quantity: number; unit: AnyServingUnit } | null = null;
    if (unit && quantity) amount = { quantity, unit };
    else if (grams) amount = { quantity: Math.round(grams), unit: "g" };
    drafts.push({
      name,
      description: item.description?.trim().slice(0, 160) || null,
      quantity: amount?.quantity ?? 1,
      unit: amount?.unit ?? "serving",
      grams,
      confidence: item.confidence,
      portionMissing: amount === null,
    });
    if (drafts.length >= MAX_PLATE_ITEMS) break;
  }
  return drafts;
}

/**
 * Fit an estimated amount to the food the user (or the matcher) picked. The
 * model's own unit wins when the food can be measured in it; otherwise its
 * gram estimate; otherwise one serving — never a cross-dimension guess.
 */
export function fitAmountToFood(
  draft: Pick<PlateDraft, "quantity" | "unit" | "grams">,
  food: ServingCapableFood,
): { quantity: number; unit: AnyServingUnit } {
  if (canConvert(draft.unit, food)) return { quantity: draft.quantity, unit: draft.unit };
  if (draft.grams && canConvert("g", food)) return { quantity: Math.round(draft.grams), unit: "g" };
  if (canConvert("serving", food)) return { quantity: 1, unit: "serving" };
  return { quantity: 100, unit: "g" };
}

export const CONFIDENCE_LABELS: Record<PlateConfidence, string> = {
  high: "Likely",
  medium: "Rough estimate",
  low: "Unsure",
};

/** A per-run idempotency key per row, inside logFood's 8–80 character bound. */
export function plateEntryKey(scanId: string, index: number): string {
  return `plate:${scanId}:${index}`.slice(0, 80);
}
