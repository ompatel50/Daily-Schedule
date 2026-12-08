import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

import {
  emptyExtraction,
  labelExtractionSchema,
  parseExtraction,
  type LabelExtraction,
} from "@/lib/logic/label-scan";

/**
 * Nutrition-label extraction with Claude vision — the ONE place in the app
 * that talks to the Anthropic API.
 *
 * Scope, deliberately narrow: the assistant (src/server/ai) stays Ollama-only
 * and never touches this. What leaves the server is the label photo(s) the
 * user chose to send for this one extraction — no meals, goals, user id or
 * account data. The key is read here, in a `server-only` module, and never
 * reaches the browser bundle.
 *
 * Configuration (all server-side env):
 *   ANTHROPIC_API_KEY        required for this feature; absent → the label
 *                            path says so and the user can enter by hand
 *   NUTRITION_EXTRACT_MODEL  optional, default `claude-opus-5-5`
 *
 * Failure contract — this never throws:
 *   * valid JSON on attempt 1                      → status "extracted"
 *   * invalid JSON / truncated → ONE retry; valid  → status "extracted", attempts 2
 *   * still invalid after the retry                → status "partial": whatever
 *     fields did validate, so the review form opens pre-filled as far as the
 *     photo got us and the user finishes by hand
 *   * not configured / rate-limited / down / refusal → ok: false with a
 *     message written here (never the provider's text, never the key)
 */

export const DEFAULT_EXTRACT_MODEL = "claude-opus-5-5";

/** Models that accept server-side refusal fallbacks (`fallbacks: "default"`). */
export const FALLBACK_CAPABLE = new Set([
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

/** Per-attempt ceiling. Two attempts must fit the route's 60 s maxDuration. */
const ATTEMPT_TIMEOUT_MS = 25_000;
const MAX_ATTEMPTS = 2;
/** Generous for a small JSON object: adaptive thinking counts against it too. */
const MAX_TOKENS = 8_000;

export function extractModel(): string {
  return process.env.NUTRITION_EXTRACT_MODEL?.trim() || DEFAULT_EXTRACT_MODEL;
}

export function extractConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

export type LabelImageMime = "image/jpeg" | "image/png" | "image/webp";

export interface LabelImage {
  data: Buffer;
  mime: LabelImageMime;
}

export type ExtractFailureReason = "not_configured" | "rate_limited" | "unavailable" | "refused";

export type ExtractOutcome =
  | {
      ok: true;
      status: "extracted" | "partial";
      extraction: LabelExtraction;
      attempts: number;
      model: string;
      /** For "partial": what went wrong, phrased for a person. */
      note: string | null;
    }
  | { ok: false; reason: ExtractFailureReason; message: string; attempts: number; model: string };

/** The slice of the SDK client this module uses — injectable for tests. */
export interface ExtractClient {
  beta: { messages: { create: Anthropic["beta"]["messages"]["create"] } };
}

const SYSTEM_PROMPT = `You transcribe food nutrition labels into JSON for a personal food log. The user will review every value before saving, so accuracy matters more than completeness.

Rules:
- Transcribe only what is printed and legible. If a value is not visible, cut off, or unreadable, use null. Never estimate, infer, compute, or fill in typical values — a null is always better than a guess.
- Copy numbers exactly as printed, with the unit printed next to them ("g", "mg", "mcg", "kcal", "kJ", "IU"). Do not convert units. "<1g" or "less than 1g" → value 0.5 with unit "g"; "0g" → 0.
- basis: "per_serving" when you read a per-serving column (US-style labels); "per_100g" or "per_100ml" when the only column, or the column you read, is per 100 g / 100 ml. If both are printed, read the per-serving column.
- servingSize is the household measure as printed ("2/3 cup" → amount 0.67, unit "cup", text "2/3 cup"; "1 bar" → amount 1, unit "bar"). servingSizeMetric is the weight or volume printed with it ("(55g)" → 55, "g"). Leave either null if not printed.
- For a dual-column label (e.g. "per serving" and "per container"), use the per-serving column.
- calories: the energy row. If only kJ is printed, give that with unit "kJ"; if both kJ and kcal are printed, give the kcal value.
- micronutrients: every vitamin and mineral listed below the macros, with its amount and unit if printed, and its %DV if printed. If only %DV is printed, value and unit are null.
- name and brand: from the front-of-package photo when provided, otherwise from the panel if printed there; otherwise null.
- uncertainFields: the names of fields (as used in this schema, e.g. "sodium", "servingSizeMetric", "calories") whose printed value you could read only partly or with doubt — glare, blur, a fold, a smudged digit.
- readable: false only if the nutrition panel cannot be read at all (too blurry, not a nutrition label, mostly cut off); then explain briefly in unreadableReason.`;

function userContent(panel: LabelImage, front: LabelImage | null): Anthropic.Beta.BetaContentBlockParam[] {
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: "text", text: "Image 1 — the nutrition facts panel:" },
    { type: "image", source: { type: "base64", media_type: panel.mime, data: panel.data.toString("base64") } },
  ];
  if (front) {
    blocks.push(
      { type: "text", text: "Image 2 — the front of the package (for the product name and brand only):" },
      { type: "image", source: { type: "base64", media_type: front.mime, data: front.data.toString("base64") } },
    );
  }
  blocks.push({ type: "text", text: "Transcribe this label into the JSON format." });
  return blocks;
}

function defaultClient(): ExtractClient {
  // maxRetries 0: the retry policy is this module's (one retry, inside the
  // route's time budget), not the SDK's default of two more attempts each.
  return new Anthropic({ timeout: ATTEMPT_TIMEOUT_MS, maxRetries: 0 });
}

type AttemptResult =
  | { kind: "parsed"; parse: ReturnType<typeof parseExtraction> }
  | { kind: "refused" }
  | { kind: "error"; reason: ExtractFailureReason; retryable: boolean };

async function attempt(
  client: ExtractClient,
  model: string,
  panel: LabelImage,
  front: LabelImage | null,
): Promise<AttemptResult> {
  try {
    const response = await client.beta.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userContent(panel, front) }],
      // Transcription, not reasoning: low effort keeps two attempts inside
      // the function's time limit. Thinking stays on (adaptive) by default.
      output_config: { effort: "low", format: betaZodOutputFormat(labelExtractionSchema) },
      ...(FALLBACK_CAPABLE.has(model)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
    });

    if (response.stop_reason === "refusal") return { kind: "refused" };

    const text = response.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
    // A max_tokens cut-off leaves truncated JSON — parseExtraction reports it
    // as invalid, which is exactly the "retry once" case.
    return { kind: "parsed", parse: parseExtraction(text) };
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return { kind: "error", reason: "rate_limited", retryable: false };
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      return { kind: "error", reason: "not_configured", retryable: false };
    }
    if (error instanceof Anthropic.BadRequestError) return { kind: "error", reason: "unavailable", retryable: false };
    // Timeouts, connection failures, 5xx and overloaded — worth one more try.
    return { kind: "error", reason: "unavailable", retryable: true };
  }
}

const FAILURE_MESSAGES: Record<ExtractFailureReason, string> = {
  not_configured:
    "Label reading isn't set up on this server (ANTHROPIC_API_KEY). You can still enter the label by hand.",
  rate_limited: "The label reader is busy right now. Try again in a minute, or enter the label by hand.",
  unavailable: "The label reader couldn't be reached. Try again, or enter the label by hand.",
  refused: "The label reader declined this image. Try a clearer photo of the nutrition panel, or enter it by hand.",
};

export async function extractLabel(
  images: { panel: LabelImage; front?: LabelImage | null },
  options: { client?: ExtractClient; model?: string } = {},
): Promise<ExtractOutcome> {
  const model = options.model ?? extractModel();
  if (!options.client && !extractConfigured()) {
    return { ok: false, reason: "not_configured", message: FAILURE_MESSAGES.not_configured, attempts: 0, model };
  }
  const client = options.client ?? defaultClient();
  const front = images.front ?? null;

  let attempts = 0;
  let lastPartial: { partial: LabelExtraction; salvaged: number } | null = null;
  let lastError: ExtractFailureReason | null = null;

  while (attempts < MAX_ATTEMPTS) {
    attempts += 1;
    const result = await attempt(client, model, images.panel, front);

    if (result.kind === "refused") {
      return { ok: false, reason: "refused", message: FAILURE_MESSAGES.refused, attempts, model };
    }
    if (result.kind === "error") {
      lastError = result.reason;
      if (result.retryable && attempts < MAX_ATTEMPTS) continue;
      break;
    }
    if (result.parse.ok) {
      return { ok: true, status: "extracted", extraction: result.parse.data, attempts, model, note: null };
    }
    // Invalid JSON or schema mismatch: keep the best salvage and retry once.
    lastError = null;
    if (!lastPartial || result.parse.salvaged > lastPartial.salvaged) {
      lastPartial = { partial: result.parse.partial, salvaged: result.parse.salvaged };
    }
  }

  if (lastPartial) {
    return {
      ok: true,
      status: "partial",
      extraction: lastPartial.salvaged > 0 ? lastPartial.partial : { ...emptyExtraction(), readable: true },
      attempts,
      model,
      note:
        lastPartial.salvaged > 0
          ? "The label was only partly read. What could be read is filled in below — complete the rest from the label."
          : "The label couldn't be read automatically. Enter the values from the label below.",
    };
  }

  const reason = lastError ?? "unavailable";
  return { ok: false, reason, message: FAILURE_MESSAGES[reason], attempts, model };
}
