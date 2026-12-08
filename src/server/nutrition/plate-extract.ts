import "server-only";

import type Anthropic from "@anthropic-ai/sdk";

import {
  emptyPlateExtraction,
  parsePlateExtraction,
  plateExtractionSchema,
  type PlateExtraction,
} from "@/lib/logic/plate";
import { runStructured } from "@/server/nutrition/claude-runner";
import {
  extractModel,
  type ExtractClient,
  type ExtractFailureReason,
  type LabelImage,
} from "@/server/nutrition/label-extract";

/**
 * Plate photo → estimated items, through the shared label-reader contract
 * (src/server/nutrition/claude-runner.ts). Only the photo(s) the user chose
 * to send leave the server: no meals, goals, user id or account data.
 *
 *   ANTHROPIC_API_KEY      required; absent → "not set up, add items by hand"
 *   NUTRITION_PLATE_MODEL  optional; defaults to NUTRITION_EXTRACT_MODEL,
 *                          then claude-opus-5-5
 */

export function plateModel(): string {
  return process.env.NUTRITION_PLATE_MODEL?.trim() || extractModel();
}

const SYSTEM_PROMPT = `You look at a photo of a meal and list the foods on it for a personal food log. The person reviews and edits every row before anything is saved, and each row is shown to them as an estimate with your confidence.

Rules:
- One item per distinct food you can actually see ("grilled chicken breast", "white rice", "steamed broccoli", "tomato sauce"). Use plain, generic names a nutrition database would know; put cooking method or visible detail in description.
- Do not list foods you cannot see. Do not split a dish into hidden ingredients you are guessing at; name the dish instead ("beef lasagna"). Mention likely hidden extras (oil, butter, dressing) in notes, not as items.
- Portion: give quantity and unit when you can estimate it from what is visible (plate size, utensils, typical piece sizes). Units: g, ml, cup, tbsp, tsp, piece, slice or serving. Also give grams when you can estimate the weight. If you cannot estimate a portion, use null — never fill in a typical value.
- confidence per item: "high" when the food and its amount are clear, "medium" when the food is clear but the amount is rough, "low" when you are unsure what the food is.
- isFood: false if the photo does not show food or drink that could be logged (then items is empty and notFoodReason says why briefly).
- notes: one short sentence about the whole estimate if something matters (a shared platter, a partly eaten plate, heavy sauce), otherwise null.`;

export type PlateOutcome =
  | {
      ok: true;
      status: "extracted" | "partial";
      extraction: PlateExtraction;
      attempts: number;
      model: string;
      note: string | null;
    }
  | { ok: false; reason: ExtractFailureReason; message: string; attempts: number; model: string };

export const PLATE_FAILURE_MESSAGES: Record<ExtractFailureReason, string> = {
  not_configured:
    "Plate photos aren't set up on this server (ANTHROPIC_API_KEY). You can still add the foods by hand.",
  rate_limited: "The photo reader is busy right now. Try again in a minute, or add the foods by hand.",
  unavailable: "The photo reader couldn't be reached. Try again, or add the foods by hand.",
  refused: "The photo reader declined this image. Try another photo of the plate, or add the foods by hand.",
};

function content(photos: LabelImage[]): Anthropic.Beta.BetaContentBlockParam[] {
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  photos.forEach((photo, index) => {
    blocks.push(
      { type: "text", text: photos.length > 1 ? `Photo ${index + 1} of the same meal:` : "The meal:" },
      { type: "image", source: { type: "base64", media_type: photo.mime, data: photo.data.toString("base64") } },
    );
  });
  blocks.push({ type: "text", text: "List the foods on this plate in the JSON format." });
  return blocks;
}

export async function extractPlate(
  photos: LabelImage[],
  options: { client?: ExtractClient; model?: string } = {},
): Promise<PlateOutcome> {
  const model = options.model ?? plateModel();
  const outcome = await runStructured<PlateExtraction>({
    model,
    system: SYSTEM_PROMPT,
    content: content(photos),
    schema: plateExtractionSchema,
    parse: parsePlateExtraction,
    client: options.client,
  });
  if (!outcome.ok) {
    return { ok: false, reason: outcome.reason, message: PLATE_FAILURE_MESSAGES[outcome.reason], attempts: outcome.attempts, model };
  }
  if (outcome.status === "partial") {
    return {
      ok: true,
      status: "partial",
      extraction: outcome.salvaged > 0 ? outcome.data : emptyPlateExtraction(),
      attempts: outcome.attempts,
      model,
      note:
        outcome.salvaged > 0
          ? "Only part of the plate could be read. Check the rows below and add anything missing."
          : "The plate couldn't be read automatically. Add the foods by hand below.",
    };
  }
  return { ok: true, status: "extracted", extraction: outcome.data, attempts: outcome.attempts, model, note: outcome.data.notes };
}
