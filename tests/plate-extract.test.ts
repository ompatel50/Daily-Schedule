import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlateExtraction } from "@/lib/logic/plate";

/**
 * The plate reader and the recipe-paste fallback against a mocked Anthropic
 * client — nothing here calls the real API. Pinned: the request carries only
 * the photo (or only the asked-about lines), the structured-output format and
 * refusal fallbacks; one retry; partial salvage; calm app-written failures;
 * and the upload fences.
 */

const { extractPlate, plateModel } = await import("@/server/nutrition/plate-extract");
const { readIngredientLines } = await import("@/server/nutrition/ingredient-read");
const { readPlateUpload } = await import("@/server/nutrition/plate-scans");
const { MAX_IMAGE_BYTES } = await import("@/server/nutrition/label-scans");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const photo = { data: JPEG, mime: "image/jpeg" as const };

function plate(overrides: Partial<PlateExtraction> = {}): PlateExtraction {
  return {
    isFood: true,
    notFoodReason: null,
    items: [
      { name: "white rice", description: "steamed", quantity: 1, unit: "cup", grams: 180, confidence: "high" },
      { name: "chicken curry", description: null, quantity: null, unit: null, grams: 250, confidence: "medium" },
    ],
    notes: "Sauce looks oily.",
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
  return new (Kind as new (...args: unknown[]) => Error)(status, { type: "error" }, "provider says x", new Headers());
}

const SAVED = {
  key: process.env.ANTHROPIC_API_KEY,
  extract: process.env.NUTRITION_EXTRACT_MODEL,
  plate: process.env.NUTRITION_PLATE_MODEL,
};
function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
beforeEach(() => {
  delete process.env.NUTRITION_EXTRACT_MODEL;
  delete process.env.NUTRITION_PLATE_MODEL;
});
afterEach(() => {
  restore("ANTHROPIC_API_KEY", SAVED.key);
  restore("NUTRITION_EXTRACT_MODEL", SAVED.extract);
  restore("NUTRITION_PLATE_MODEL", SAVED.plate);
});

describe("extractPlate", () => {
  it("returns the validated items and the model's note on the first valid answer", async () => {
    const { client, create } = fakeClient(message(JSON.stringify(plate())));
    const outcome = await extractPlate([photo], { client });
    expect(outcome).toMatchObject({ ok: true, status: "extracted", attempts: 1, note: "Sauce looks oily." });
    if (outcome.ok) expect(outcome.extraction.items).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("sends only the photos, a structured-output format and refusal fallbacks", async () => {
    const { client, create } = fakeClient(message(JSON.stringify(plate())));
    await extractPlate([photo, { data: JPEG, mime: "image/jpeg" }], { client });
    const request = create.mock.calls[0][0];
    expect(request.model).toBe("claude-opus-5-5");
    expect(request.output_config).toMatchObject({ effort: "low" });
    expect(request.output_config.format.type).toBe("json_schema");
    expect(request.fallbacks).toBe("default");
    expect(request.betas).toContain("server-side-fallback-2026-07-01");
    const blocks = request.messages[0].content as Array<{ type: string; text?: string }>;
    expect(blocks.filter((block) => block.type === "image")).toHaveLength(2);
    // Text blocks are fixed instructions only — no user data rides along.
    for (const block of blocks.filter((entry) => entry.type === "text")) {
      expect(block.text).toMatch(/^(Photo \d of the same meal:|The meal:|List the foods on this plate in the JSON format\.)$/);
    }
    expect(request.system).toMatch(/never fill in a typical value/);
  });

  it("reads NUTRITION_PLATE_MODEL, else NUTRITION_EXTRACT_MODEL", async () => {
    process.env.NUTRITION_EXTRACT_MODEL = "claude-sonnet-5-5";
    expect(plateModel()).toBe("claude-sonnet-5-5");
    process.env.NUTRITION_PLATE_MODEL = "claude-haiku-5-5";
    const { client, create } = fakeClient(message(JSON.stringify(plate())));
    expect((await extractPlate([photo], { client })).model).toBe("claude-haiku-5-5");
    expect(create.mock.calls[0][0]).not.toHaveProperty("fallbacks");
  });

  it("retries ONCE on invalid JSON, then succeeds", async () => {
    const { client, create } = fakeClient(message("a plate of rice"), message(JSON.stringify(plate())));
    expect(await extractPlate([photo], { client })).toMatchObject({ ok: true, status: "extracted", attempts: 2 });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("after a second invalid answer, opens the review with what validated", async () => {
    const broken = { ...plate(), items: [plate().items[0], { name: "x", confidence: "sure" }] };
    const { client, create } = fakeClient(message("nope"), message(JSON.stringify(broken)));
    const outcome = await extractPlate([photo], { client });
    expect(create).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({ ok: true, status: "partial", attempts: 2 });
    if (outcome.ok) {
      expect(outcome.extraction.items.map((entry) => entry.name)).toEqual(["white rice"]);
      expect(outcome.note).toMatch(/part of the plate/);
    }
  });

  it("falls back to an empty by-hand review when nothing could be read", async () => {
    const { client } = fakeClient(message("nope"), message("still nope"));
    const outcome = await extractPlate([photo], { client });
    expect(outcome).toMatchObject({ ok: true, status: "partial" });
    if (outcome.ok) {
      expect(outcome.extraction.items).toEqual([]);
      expect(outcome.note).toMatch(/by hand/);
    }
  });

  it("does not retry a rate limit or refusal; retries an outage once; never echoes provider text", async () => {
    const limited = fakeClient(apiError(Anthropic.RateLimitError, 429));
    const outcome = await extractPlate([photo], { client: limited.client });
    expect(outcome).toMatchObject({ ok: false, reason: "rate_limited", attempts: 1 });
    if (!outcome.ok) expect(outcome.message).not.toContain("provider says");

    const refused = fakeClient(message("", "refusal"));
    expect(await extractPlate([photo], { client: refused.client })).toMatchObject({ ok: false, reason: "refused" });
    expect(refused.create).toHaveBeenCalledTimes(1);

    const down = fakeClient(new Anthropic.APIConnectionError({ message: "down" }), new Anthropic.APIConnectionTimeoutError());
    expect(await extractPlate([photo], { client: down.client })).toMatchObject({ ok: false, reason: "unavailable", attempts: 2 });
  });

  it("without ANTHROPIC_API_KEY, says so, offers manual entry and makes no call", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await extractPlate([photo]);
    expect(outcome).toMatchObject({ ok: false, reason: "not_configured", attempts: 0 });
    if (!outcome.ok) expect(outcome.message).toMatch(/ANTHROPIC_API_KEY.*by hand/);
  });
});

describe("readIngredientLines (opt-in recipe fallback)", () => {
  it("sends only the numbered lines and returns local-searchable rewrites", async () => {
    const answer = { lines: [{ index: 0, name: "coconut milk", quantity: 400, unit: "ml" }, { index: 1, name: null, quantity: null, unit: null }] };
    const { client, create } = fakeClient(message(JSON.stringify(answer)));
    const outcome = await readIngredientLines(["1 x 400ml tin light coconut milk", "Method:"], { client });
    expect(outcome).toEqual({ ok: true, rewrites: [{ index: 0, name: "coconut milk", quantity: 400, unit: "ml" }] });
    const request = create.mock.calls[0][0];
    expect(request.messages[0].content).toEqual([
      { type: "text", text: "Ingredient lines:\n0: 1 x 400ml tin light coconut milk\n1: Method:" },
    ]);
    expect(request.system).toMatch(/do not guess a typical amount/);
  });

  it("fails calmly, pointing to picking by hand", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const outcome = await readIngredientLines(["something"]);
    expect(outcome).toMatchObject({ ok: false, reason: "not_configured" });
    if (!outcome.ok) expect(outcome.message).toMatch(/by hand/);
  });
});

describe("plate upload bounds", () => {
  function form(entries: Array<[string, Blob | string]>): FormData {
    const data = new FormData();
    for (const [key, value] of entries) data.append(key, value);
    return data;
  }
  const jpeg = () => new Blob([JPEG], { type: "image/jpeg" });

  it("accepts one or two photos and a record copy", async () => {
    const result = await readPlateUpload(form([["photo", jpeg()], ["photo2", jpeg()], ["record", jpeg()]]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.upload.photos).toHaveLength(2);
      expect(result.upload.record?.mime).toBe("image/jpeg");
    }
  });

  it("refuses a missing photo, extra files, a fake image and an oversized one", async () => {
    expect(await readPlateUpload(form([]))).toMatchObject({ ok: false, status: 400 });
    expect(
      await readPlateUpload(form([["photo", jpeg()], ["photo2", jpeg()], ["record", jpeg()], ["extra", jpeg()]])),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/at most two/) });
    expect(await readPlateUpload(form([["photo", jpeg()], ["photo", jpeg()]]))).toMatchObject({ ok: false });
    expect(await readPlateUpload(form([["photo", new Blob(["<svg/>"], { type: "image/jpeg" })]]))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/isn't a JPEG/),
    });
    const huge = new Blob([JPEG, new Uint8Array(MAX_IMAGE_BYTES)], { type: "image/jpeg" });
    expect(await readPlateUpload(form([["photo", huge]]))).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
    expect(await readPlateUpload(form([["photo", "not a file"]]))).toMatchObject({ ok: false });
  });
});
