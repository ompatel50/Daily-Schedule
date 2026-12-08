import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

import {
  FALLBACK_CAPABLE,
  extractConfigured,
  type ExtractClient,
  type ExtractFailureReason,
} from "@/server/nutrition/label-extract";

/**
 * The one structured-output call shape shared by the newer photo features
 * (plate photos) and the opt-in recipe-paste fallback. It is the label
 * reader's contract (src/server/nutrition/label-extract.ts), unchanged:
 *
 *  * key server-side only, `ANTHROPIC_API_KEY`; absent → not_configured;
 *  * structured output validated by zod (`parse`), never trusted raw;
 *  * invalid JSON or a schema miss → ONE retry; still invalid → "partial"
 *    with whatever validated, so the review screen opens pre-filled;
 *  * rate-limited / refused / down → ok: false; the caller writes the message;
 *  * the SDK's own retries are off — this module's retry is the only one.
 */

const ATTEMPT_TIMEOUT_MS = 25_000;
const MAX_ATTEMPTS = 2;

export type StructuredParse<T> = { ok: true; data: T } | { ok: false; partial: T; salvaged: number };

export interface StructuredSpec<T> {
  model: string;
  system: string;
  content: Anthropic.Beta.BetaContentBlockParam[];
  /** A `zod/v4` schema for the API's output format. */
  schema: Parameters<typeof betaZodOutputFormat>[0];
  parse: (text: string) => StructuredParse<T>;
  maxTokens?: number;
  client?: ExtractClient;
}

export type StructuredOutcome<T> =
  | { ok: true; status: "extracted" | "partial"; data: T; salvaged: number; attempts: number; model: string }
  | { ok: false; reason: ExtractFailureReason; attempts: number; model: string };

function defaultClient(): ExtractClient {
  return new Anthropic({ timeout: ATTEMPT_TIMEOUT_MS, maxRetries: 0 });
}

type Attempt<T> =
  | { kind: "parsed"; parse: StructuredParse<T> }
  | { kind: "refused" }
  | { kind: "error"; reason: ExtractFailureReason; retryable: boolean };

async function attempt<T>(client: ExtractClient, spec: StructuredSpec<T>): Promise<Attempt<T>> {
  try {
    const response = await client.beta.messages.create({
      model: spec.model,
      max_tokens: spec.maxTokens ?? 8_000,
      system: spec.system,
      messages: [{ role: "user", content: spec.content }],
      output_config: { effort: "low", format: betaZodOutputFormat(spec.schema) },
      ...(FALLBACK_CAPABLE.has(spec.model)
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
    });
    if (response.stop_reason === "refusal") return { kind: "refused" };
    const text = response.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
    return { kind: "parsed", parse: spec.parse(text) };
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return { kind: "error", reason: "rate_limited", retryable: false };
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      return { kind: "error", reason: "not_configured", retryable: false };
    }
    if (error instanceof Anthropic.BadRequestError) return { kind: "error", reason: "unavailable", retryable: false };
    return { kind: "error", reason: "unavailable", retryable: true };
  }
}

export async function runStructured<T>(spec: StructuredSpec<T>): Promise<StructuredOutcome<T>> {
  const { model } = spec;
  if (!spec.client && !extractConfigured()) return { ok: false, reason: "not_configured", attempts: 0, model };
  const client = spec.client ?? defaultClient();

  let attempts = 0;
  let best: { partial: T; salvaged: number } | null = null;
  let lastError: ExtractFailureReason | null = null;

  while (attempts < MAX_ATTEMPTS) {
    attempts += 1;
    const result = await attempt(client, spec);
    if (result.kind === "refused") return { ok: false, reason: "refused", attempts, model };
    if (result.kind === "error") {
      lastError = result.reason;
      if (result.retryable && attempts < MAX_ATTEMPTS) continue;
      break;
    }
    if (result.parse.ok) {
      return { ok: true, status: "extracted", data: result.parse.data, salvaged: 0, attempts, model };
    }
    lastError = null;
    if (!best || result.parse.salvaged > best.salvaged) {
      best = { partial: result.parse.partial, salvaged: result.parse.salvaged };
    }
  }

  if (best) return { ok: true, status: "partial", data: best.partial, salvaged: best.salvaged, attempts, model };
  return { ok: false, reason: lastError ?? "unavailable", attempts, model };
}
