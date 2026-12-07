import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emptyExtraction, type LabelExtraction } from "@/lib/logic/label-scan";

/**
 * The label extractor against a mocked Anthropic client. Nothing here calls
 * the real API. What is pinned: the request shape (images only, the
 * structured-output format, refusal fallbacks only where the model supports
 * them), the retry-once policy, the fall-back-to-manual salvage, and that
 * every failure becomes a calm, app-written message.
 */

const { extractLabel, DEFAULT_EXTRACT_MODEL } = await import("@/server/nutrition/label-extract");
const { readLabelUpload, sniffImageMime, MAX_IMAGE_BYTES } = await import("@/server/nutrition/label-scans");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const panel = { data: JPEG, mime: "image/jpeg" as const };

function extraction(overrides: Partial<LabelExtraction> = {}): LabelExtraction {
  return {
    ...emptyExtraction(),
    readable: true,
    name: "Test bar",
    calories: { value: 190, unit: "kcal" },
    protein: { value: 4, unit: "g" },
    ...overrides,
  };
}

function message(text: string, stop_reason: string = "end_turn") {
  return { content: [{ type: "text", text }], stop_reason };
}

function fakeClient(...responses: Array<unknown | Error>) {
  const create = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) create.mockRejectedValueOnce(response);
    else create.mockResolvedValueOnce(response);
  }
  return { client: { beta: { messages: { create } } } as never, create };
}

function apiError(Kind: unknown, status: number): Error {
  return new (Kind as new (...args: unknown[]) => Error)(status, { type: "error" }, "x", new Headers());
}

const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;
const ORIGINAL_MODEL = process.env.NUTRITION_EXTRACT_MODEL;
beforeEach(() => {
  delete process.env.NUTRITION_EXTRACT_MODEL;
});
afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY;
  if (ORIGINAL_MODEL === undefined) delete process.env.NUTRITION_EXTRACT_MODEL;
  else process.env.NUTRITION_EXTRACT_MODEL = ORIGINAL_MODEL;
});

describe("extractLabel", () => {
  it("returns a validated extraction on the first valid answer", async () => {
    const { client, create } = fakeClient(message(JSON.stringify(extraction())));
    const outcome = await extractLabel({ panel }, { client });
    expect(outcome).toMatchObject({ ok: true, status: "extracted", attempts: 1, model: DEFAULT_EXTRACT_MODEL });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("sends only the photos, a structured-output format and refusal fallbacks", async () => {
    const { client, create } = fakeClient(message(JSON.stringify(extraction())));
    await extractLabel({ panel, front: { data: PNG, mime: "image/png" } }, { client });
    const request = create.mock.calls[0][0];
    expect(request.model).toBe("claude-opus-5-5");
    expect(request.output_config.format.type).toBe("json_schema");
    expect(request.fallbacks).toBe("default");
    expect(request.betas).toContain("server-side-fallback-2026-07-01");
    const images = request.messages[0].content.filter((block: { type: string }) => block.type === "image");
    expect(images).toHaveLength(2);
    expect(images[0].source).toMatchObject({ type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") });
    expect(images[1].source.media_type).toBe("image/png");
  });

  it("reads the model from NUTRITION_EXTRACT_MODEL, and omits fallbacks for a model without them", async () => {
    process.env.NUTRITION_EXTRACT_MODEL = "claude-haiku-5-5";
    const { client, create } = fakeClient(message(JSON.stringify(extraction())));
    const outcome = await extractLabel({ panel }, { client });
    expect(outcome.model).toBe("claude-haiku-5-5");
    expect(create.mock.calls[0][0].model).toBe("claude-haiku-5-5");
    expect(create.mock.calls[0][0]).not.toHaveProperty("fallbacks");
  });

  it("retries ONCE on invalid JSON and succeeds", async () => {
    const { client, create } = fakeClient(message("not json at all"), message(JSON.stringify(extraction())));
    const outcome = await extractLabel({ panel }, { client });
    expect(outcome).toMatchObject({ ok: true, status: "extracted", attempts: 2 });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("retries on a max_tokens cut-off (truncated JSON)", async () => {
    const full = JSON.stringify(extraction());
    const { client } = fakeClient(message(full.slice(0, 40), "max_tokens"), message(full));
    expect(await extractLabel({ panel }, { client })).toMatchObject({ ok: true, attempts: 2 });
  });

  it("after a second invalid answer, falls back to manual entry with whatever was read", async () => {
    const partial = { ...extraction(), sodium: { value: "lots", unit: null } };
    const { client, create } = fakeClient(message("garbage"), message(JSON.stringify(partial)));
    const outcome = await extractLabel({ panel }, { client });
    expect(create).toHaveBeenCalledTimes(2); // never a third attempt
    expect(outcome).toMatchObject({ ok: true, status: "partial", attempts: 2 });
    if (outcome.ok) {
      expect(outcome.extraction.name).toBe("Test bar");
      expect(outcome.extraction.calories.value).toBe(190);
      expect(outcome.extraction.sodium.value).toBeNull();
      expect(outcome.note).toMatch(/partly read/);
    }
  });

  it("falls back to an empty manual form when nothing at all could be read", async () => {
    const { client } = fakeClient(message("nope"), message("still nope"));
    const outcome = await extractLabel({ panel }, { client });
    expect(outcome).toMatchObject({ ok: true, status: "partial" });
    if (outcome.ok) {
      expect(outcome.extraction.calories.value).toBeNull();
      // Must open the review form, not bounce back as "unreadable".
      expect(outcome.extraction.readable).toBe(true);
    }
  });

  it("retries a transient outage once", async () => {
    const { client, create } = fakeClient(
      apiError(Anthropic.InternalServerError, 529),
      message(JSON.stringify(extraction())),
    );
    expect(await extractLabel({ panel }, { client })).toMatchObject({ ok: true, attempts: 2 });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("reports a lasting outage as unavailable after two attempts", async () => {
    const { client, create } = fakeClient(
      new Anthropic.APIConnectionTimeoutError(),
      new Anthropic.APIConnectionError({ message: "down" }),
    );
    const outcome = await extractLabel({ panel }, { client });
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable", attempts: 2 });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("does not retry a rate limit or a bad key, and never echoes provider text", async () => {
    const limited = fakeClient(apiError(Anthropic.RateLimitError, 429));
    const outcome = await extractLabel({ panel }, { client: limited.client });
    expect(outcome).toMatchObject({ ok: false, reason: "rate_limited", attempts: 1 });
    expect(limited.create).toHaveBeenCalledTimes(1);

    const badKey = fakeClient(apiError(Anthropic.AuthenticationError, 401));
    const denied = await extractLabel({ panel }, { client: badKey.client });
    expect(denied).toMatchObject({ ok: false, reason: "not_configured" });
    if (!denied.ok) expect(denied.message).not.toContain("x");
  });

  it("treats a refusal as final", async () => {
    const { client, create } = fakeClient(message("", "refusal"));
    expect(await extractLabel({ panel }, { client })).toMatchObject({ ok: false, reason: "refused" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("without ANTHROPIC_API_KEY, says so and makes no call", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await extractLabel({ panel });
    expect(outcome).toMatchObject({ ok: false, reason: "not_configured", attempts: 0 });
    if (!outcome.ok) expect(outcome.message).toContain("by hand");
  });
});

describe("label upload bounds", () => {
  function form(entries: Array<[string, Blob | string]>): FormData {
    const data = new FormData();
    for (const [key, value] of entries) data.append(key, value);
    return data;
  }

  it("sniffs the real image type from magic bytes, not the claimed type", () => {
    expect(sniffImageMime(JPEG)).toBe("image/jpeg");
    expect(sniffImageMime(PNG)).toBe("image/png");
    expect(sniffImageMime(Buffer.from("RIFF0000WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
  });

  it("accepts a panel (+ optional front) and a valid barcode", async () => {
    const result = await readLabelUpload(
      form([
        ["panel", new Blob([JPEG], { type: "image/jpeg" })],
        ["front", new Blob([PNG], { type: "image/png" })],
        ["barcode", "0123456789012"],
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.upload.panel.mime).toBe("image/jpeg");
      expect(result.upload.front?.mime).toBe("image/png");
      expect(result.upload.barcode).toBe("0123456789012");
    }
  });

  it("requires the nutrition panel", async () => {
    const result = await readLabelUpload(form([["front", new Blob([JPEG])]]));
    expect(result).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a disguised non-image", async () => {
    const result = await readLabelUpload(form([["panel", new Blob(["hello"], { type: "image/jpeg" })]]));
    expect(result).toMatchObject({ ok: false, status: 400 });
  });

  it("caps each image's size", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(JPEG);
    const result = await readLabelUpload(form([["panel", new Blob([big])]]));
    expect(result).toMatchObject({ ok: false, status: 400 });
  });

  it("caps the number of files", async () => {
    const result = await readLabelUpload(
      form([
        ["panel", new Blob([JPEG])],
        ["front", new Blob([JPEG])],
        ["record", new Blob([JPEG])],
        ["extra", new Blob([JPEG])],
      ]),
    );
    expect(result).toMatchObject({ ok: false, status: 400 });
    const doubled = await readLabelUpload(form([["panel", new Blob([JPEG])], ["panel", new Blob([JPEG])]]));
    expect(doubled).toMatchObject({ ok: false, status: 400 });
  });

  it("drops a malformed barcode rather than trusting it", async () => {
    const result = await readLabelUpload(form([["panel", new Blob([JPEG])], ["barcode", "12; DROP"]]));
    expect(result.ok && result.upload.barcode).toBeNull();
  });
});
