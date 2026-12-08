/**
 * Phase 4 against real PostgreSQL: plate photos (the scan is stored with its
 * record copy, matched only against the reader's own foods, and logged only
 * through the review → logFood, once), the abandoned-draft sweep, and the
 * opt-in recipe-paste fallback — all with a mocked Anthropic client, and
 * every path checked for cross-user isolation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { logPlateItems } from "@/server/actions/plate";
import { readIngredientsWithClaude } from "@/server/actions/recipes";
import { getPlatePhoto, runPlateExtraction, sweepAbandonedPlateScans } from "@/server/nutrition/plate-scans";
import { actAs, resetDatabase, twoUsers, type User } from "./helpers";

let alice: User;
let bob: User;

const DAY = "2026-09-14";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const upload = { photos: [{ data: JPEG, mime: "image/jpeg" as const }], record: null };

function client(answer: unknown) {
  const create = vi.fn().mockResolvedValue({ content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn" });
  return { client: { beta: { messages: { create } } } as never, create };
}

const PLATE = {
  isFood: true,
  notFoodReason: null,
  notes: null,
  items: [
    { name: "jasmine rice", description: null, quantity: 150, unit: "g", grams: 150, confidence: "high" },
    { name: "mystery stew", description: null, quantity: null, unit: null, grams: null, confidence: "low" },
  ],
};

async function per100g(userId: string, name: string, calories: number) {
  return prisma.foodItem.create({
    data: {
      userId,
      name,
      provider: "custom",
      isCustom: true,
      basis: "per_100g",
      servingSize: 100,
      servingUnit: "g",
      searchKey: name.toLowerCase(),
      calories,
      protein: 3,
      carbs: 28,
      fat: 0.3,
    },
  });
}

beforeEach(async () => {
  await resetDatabase();
  ({ alice, bob } = await twoUsers());
});

describe("plate photos", () => {
  it("stores the scan, matches only the reader's own foods, and logs nothing by itself", async () => {
    const rice = await per100g(alice.id, "Jasmine rice", 130);
    await per100g(bob.id, "Jasmine rice (Bob's)", 999);
    const { client: fake } = client(PLATE);

    const result = await runPlateExtraction(alice.id, upload, { client: fake });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items).toHaveLength(2);
    expect(result.items[0].candidates.map((food) => food.id)).toContain(rice.id);
    expect(result.items[0].candidates.every((food) => !food.name.includes("Bob"))).toBe(true);
    expect(result.items[1]).toMatchObject({ portionMissing: true, unit: "serving", confidence: "low" });

    const scan = await prisma.mealPhotoScan.findUniqueOrThrow({ where: { id: result.scanId } });
    expect(scan).toMatchObject({ userId: alice.id, status: "extracted", loggedAt: null, photoMime: "image/jpeg" });
    expect(await prisma.mealEntry.count()).toBe(0);

    expect(await getPlatePhoto(alice.id, result.scanId)).not.toBeNull();
    expect(await getPlatePhoto(bob.id, result.scanId)).toBeNull();
  });

  it("a photo that isn't food gives no rows and the reason", async () => {
    const { client: fake } = client({ isFood: false, notFoodReason: "That's a cat.", items: [], notes: null });
    const result = await runPlateExtraction(alice.id, upload, { client: fake });
    expect(result).toMatchObject({ ok: true, notFood: "That's a cat.", items: [] });
  });

  it("logs the reviewed rows through logFood once, however often it is sent", async () => {
    const rice = await per100g(alice.id, "Jasmine rice", 130);
    const beans = await per100g(alice.id, "Black beans", 90);
    const result = await runPlateExtraction(alice.id, upload, { client: client(PLATE).client });
    if (!result.ok) throw new Error("extraction failed");

    actAs(alice);
    const request = {
      scanId: result.scanId,
      date: DAY,
      mealType: "dinner",
      items: [
        { row: 0, foodItemId: rice.id, quantity: 150, unit: "g" },
        { row: 51, foodItemId: beans.id, quantity: 100, unit: "g" },
      ],
    };
    const first = await logPlateItems(request);
    expect(first).toMatchObject({ ok: true, data: { logged: 2, failed: [] } });
    const again = await logPlateItems(request);
    expect(again.ok).toBe(true);

    const entries = await prisma.mealEntry.findMany({ include: { meal: true }, orderBy: { sortOrder: "asc" } });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ quantity: 150, unit: "g", calories: 195, idempotencyKey: `plate:${result.scanId}:0` });
    expect(entries[0].meal).toMatchObject({ userId: alice.id, date: DAY, type: "dinner" });
    // logFood's own follow-ups ran: the food counts as recent.
    expect(await prisma.favoriteItem.count({ where: { userId: alice.id, refId: rice.id } })).toBe(1);

    const scan = await prisma.mealPhotoScan.findUniqueOrThrow({ where: { id: result.scanId } });
    expect(scan.loggedAt).not.toBeNull();
    expect(scan.itemCount).toBe(2);
    expect(scan.mealId).toBe(entries[0].mealId);
  });

  it("refuses another user's scan, another user's food and malformed rows", async () => {
    const rice = await per100g(alice.id, "Jasmine rice", 130);
    const bobsRice = await per100g(bob.id, "Bob rice", 130);
    const result = await runPlateExtraction(alice.id, upload, { client: client(PLATE).client });
    if (!result.ok) throw new Error("extraction failed");

    actAs(bob);
    const stolen = await logPlateItems({
      scanId: result.scanId,
      date: DAY,
      mealType: "lunch",
      items: [{ row: 0, foodItemId: rice.id, quantity: 1, unit: "serving" }],
    });
    expect(stolen.ok).toBe(false);

    actAs(alice);
    const foreignFood = await logPlateItems({
      scanId: result.scanId,
      date: DAY,
      mealType: "lunch",
      items: [{ row: 0, foodItemId: bobsRice.id, quantity: 100, unit: "g" }],
    });
    expect(foreignFood.ok).toBe(false);
    expect(
      (await logPlateItems({ scanId: result.scanId, date: DAY, mealType: "lunch", items: [] })).ok,
    ).toBe(false);
    expect(
      (
        await logPlateItems({
          scanId: result.scanId,
          date: DAY,
          mealType: "lunch",
          items: [
            { row: 1, foodItemId: rice.id, quantity: 1, unit: "g" },
            { row: 1, foodItemId: rice.id, quantity: 2, unit: "g" },
          ],
        })
      ).ok,
    ).toBe(false);
    expect(await prisma.mealEntry.count()).toBe(0);
  });

  it("sweeps drafts older than a day, keeping logged scans and fresh drafts", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const base = { userId: alice.id, model: "m", photo: new Uint8Array(JPEG), photoMime: "image/jpeg" };
    const stale = await prisma.mealPhotoScan.create({ data: { ...base, createdAt: old } });
    const kept = await prisma.mealPhotoScan.create({ data: { ...base, createdAt: old, loggedAt: new Date() } });
    const fresh = await prisma.mealPhotoScan.create({ data: base });
    expect(await sweepAbandonedPlateScans()).toBe(1);
    const left = (await prisma.mealPhotoScan.findMany({ select: { id: true } })).map((row) => row.id).sort();
    expect(left).toEqual([kept.id, fresh.id].sort());
    expect(left).not.toContain(stale.id);
  });
});

describe("recipe paste: the opt-in Claude fallback", () => {
  it("without ANTHROPIC_API_KEY says so, and the rate limit fences each user", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      actAs(alice);
      const result = await readIngredientsWithClaude({ lines: ["1 tin coconut milk"] });
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/ANTHROPIC_API_KEY/) });
      for (let index = 0; index < 5; index += 1) await readIngredientsWithClaude({ lines: ["x"] });
      expect(await readIngredientsWithClaude({ lines: ["x"] })).toMatchObject({ ok: false, error: expect.stringMatching(/wait a minute/) });
      // Bob's budget is his own.
      actAs(bob);
      expect(await readIngredientsWithClaude({ lines: ["x"] })).toMatchObject({ error: expect.stringMatching(/ANTHROPIC_API_KEY/) });
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("validates its input", async () => {
    actAs(alice);
    expect((await readIngredientsWithClaude({ lines: [] })).ok).toBe(false);
    expect((await readIngredientsWithClaude({ lines: Array(41).fill("x") })).ok).toBe(false);
  });
});
