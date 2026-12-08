import { z } from "zod/v4";

import { normalizePlateUnit } from "@/lib/logic/plate";
import type { AnyServingUnit } from "@/lib/logic/servings";

/**
 * The opt-in Claude fallback for pasted recipe lines the deterministic parser
 * could not match (src/lib/logic/recipes.ts parseIngredientList runs first,
 * always). Claude only rewrites each line into a searchable food name and an
 * amount; matching stays local, and every row still goes through the review.
 */

export const ingredientReadSchema = z.object({
  lines: z.array(
    z.object({
      /** The 0-based position of the line in the request. */
      index: z.number(),
      /** A plain, generic food name to search for, or null if the line isn't an ingredient. */
      name: z.string().nullable(),
      quantity: z.number().nullable(),
      unit: z.string().nullable(),
    }),
  ),
});
export type IngredientRead = z.infer<typeof ingredientReadSchema>;

export type IngredientReadParse =
  | { ok: true; data: IngredientRead }
  | { ok: false; partial: IngredientRead; salvaged: number };

const lineSchema = ingredientReadSchema.shape.lines.element;

export function parseIngredientRead(text: string): IngredientReadParse {
  let json: unknown;
  try {
    json = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {
    return { ok: false, partial: { lines: [] }, salvaged: 0 };
  }
  const full = ingredientReadSchema.safeParse(json);
  if (full.success) return { ok: true, data: full.data };
  const partial: IngredientRead = { lines: [] };
  const raw = json && typeof json === "object" ? (json as { lines?: unknown }).lines : null;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const line = lineSchema.safeParse(entry);
      if (line.success) partial.lines.push(line.data);
    }
  }
  return { ok: false, partial, salvaged: partial.lines.length };
}

export interface IngredientRewrite {
  index: number;
  name: string;
  quantity: number;
  unit: AnyServingUnit | null;
}

/**
 * Keep only rewrites that point at a line that was asked about and name a
 * food; an amount the model would not give stays "1, no unit" for the user.
 */
export function ingredientRewrites(read: IngredientRead, lineCount: number): IngredientRewrite[] {
  const seen = new Set<number>();
  const out: IngredientRewrite[] = [];
  for (const line of read.lines) {
    const index = Math.trunc(line.index);
    if (index < 0 || index >= lineCount || seen.has(index)) continue;
    const name = line.name?.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name) continue;
    seen.add(index);
    const quantity = line.quantity !== null && Number.isFinite(line.quantity) && line.quantity > 0 && line.quantity <= 100000
      ? line.quantity
      : 1;
    out.push({ index, name, quantity, unit: normalizePlateUnit(line.unit) });
  }
  return out.sort((a, b) => a.index - b.index);
}
