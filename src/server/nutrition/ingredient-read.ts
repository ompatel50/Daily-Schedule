import "server-only";

import {
  ingredientReadSchema,
  ingredientRewrites,
  parseIngredientRead,
  type IngredientRead,
  type IngredientRewrite,
} from "@/lib/logic/ingredient-read";
import { runStructured } from "@/server/nutrition/claude-runner";
import { extractModel, type ExtractClient, type ExtractFailureReason } from "@/server/nutrition/label-extract";

/**
 * Pasted recipe lines → searchable names and amounts, ONLY when the user taps
 * "Ask Claude" for the lines the local parser couldn't match. What leaves the
 * server is those lines of text and nothing else. Same key, model variable
 * and retry contract as the photo readers.
 */

const SYSTEM_PROMPT = `You tidy recipe ingredient lines so they can be looked up in a nutrition database. For each line, return its index, a plain generic food name (e.g. "coconut milk", "chicken thigh", "basmati rice"), and the amount and unit if the line states them.

Rules:
- name: the food itself, without brand, preparation notes or packaging ("1 x 400ml tin light coconut milk" → "coconut milk", 400, "ml"). If a line is not an ingredient (a heading, an instruction), name is null.
- quantity/unit: only what the line states. Units: g, kg, oz, lb, ml, l, cup, tbsp, tsp, piece, slice or serving. Convert only spelling ("tablespoons" → "tbsp"), never amounts. If no amount is stated, both are null — do not guess a typical amount.
- Return one entry per line you were given, with the same index.`;

export const INGREDIENT_READ_MESSAGES: Record<ExtractFailureReason, string> = {
  not_configured: "Claude isn't set up on this server (ANTHROPIC_API_KEY). Pick these ingredients by hand.",
  rate_limited: "Claude is busy right now. Try again in a minute, or pick these by hand.",
  unavailable: "Claude couldn't be reached. Try again, or pick these by hand.",
  refused: "Claude declined these lines. Pick these ingredients by hand.",
};

export type IngredientReadOutcome =
  | { ok: true; rewrites: IngredientRewrite[] }
  | { ok: false; reason: ExtractFailureReason; message: string };

export async function readIngredientLines(
  lines: string[],
  options: { client?: ExtractClient; model?: string } = {},
): Promise<IngredientReadOutcome> {
  const outcome = await runStructured<IngredientRead>({
    model: options.model ?? extractModel(),
    system: SYSTEM_PROMPT,
    content: [
      {
        type: "text",
        text: `Ingredient lines:\n${lines.map((line, index) => `${index}: ${line}`).join("\n")}`,
      },
    ],
    schema: ingredientReadSchema,
    parse: parseIngredientRead,
    maxTokens: 4_000,
    client: options.client,
  });
  if (!outcome.ok) return { ok: false, reason: outcome.reason, message: INGREDIENT_READ_MESSAGES[outcome.reason] };
  return { ok: true, rewrites: ingredientRewrites(outcome.data, lines.length) };
}
