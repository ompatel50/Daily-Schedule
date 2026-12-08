import { describe, expect, it } from "vitest";

import { parseCapture } from "@/lib/logic/capture";
import { ingredientRewrites, parseIngredientRead } from "@/lib/logic/ingredient-read";
import {
  MAX_PLATE_ITEMS,
  fitAmountToFood,
  normalizePlateUnit,
  parsePlateExtraction,
  plateDrafts,
  plateEntryKey,
  type PlateExtraction,
  type PlateItem,
} from "@/lib/logic/plate";
import { MAX_SPOKEN_CLAUSES, splitSpokenCapture } from "@/lib/logic/voice-capture";

function item(overrides: Partial<PlateItem> = {}): PlateItem {
  return { name: "white rice", description: null, quantity: 1, unit: "cup", grams: 180, confidence: "medium", ...overrides };
}
function plate(items: PlateItem[], overrides: Partial<PlateExtraction> = {}): PlateExtraction {
  return { isFood: true, notFoodReason: null, items, notes: null, ...overrides };
}

describe("parsePlateExtraction", () => {
  it("accepts a valid response, fenced or not", () => {
    const json = JSON.stringify(plate([item()]));
    expect(parsePlateExtraction(json)).toEqual({ ok: true, data: plate([item()]) });
    expect(parsePlateExtraction("```json\n" + json + "\n```").ok).toBe(true);
  });

  it("reports non-JSON as nothing salvaged", () => {
    const parse = parsePlateExtraction("I see a plate of food");
    expect(parse.ok).toBe(false);
    if (!parse.ok) expect(parse.salvaged).toBe(0);
  });

  it("salvages the items that validate on their own", () => {
    const parse = parsePlateExtraction(
      JSON.stringify({ items: [item(), { name: "broccoli", confidence: "certain" }, item({ name: "chicken" })], notes: "oily" }),
    );
    expect(parse.ok).toBe(false);
    if (parse.ok) return;
    expect(parse.salvaged).toBe(2);
    expect(parse.partial.items.map((entry) => entry.name)).toEqual(["white rice", "chicken"]);
    expect(parse.partial.notes).toBe("oily");
  });
});

describe("plateDrafts", () => {
  it("keeps the model's unit when the app knows it, by alias too", () => {
    const [draft] = plateDrafts(plate([item({ quantity: 2, unit: "Tablespoons" })]));
    expect(draft).toMatchObject({ quantity: 2, unit: "tbsp", portionMissing: false, confidence: "medium" });
    expect(normalizePlateUnit("bowls")).toBeNull();
  });

  it("falls back to the gram estimate, then to one serving flagged for the user", () => {
    const [grams, none] = plateDrafts(
      plate([
        item({ quantity: 1, unit: "bowl", grams: 212.4 }),
        item({ name: "sauce", quantity: null, unit: null, grams: null, confidence: "low" }),
      ]),
    );
    expect(grams).toMatchObject({ quantity: 212, unit: "g", portionMissing: false });
    expect(none).toMatchObject({ quantity: 1, unit: "serving", portionMissing: true, confidence: "low" });
  });

  it("never trusts impossible numbers", () => {
    const [draft] = plateDrafts(plate([item({ quantity: -1, unit: "g", grams: 99_999 })]));
    expect(draft).toMatchObject({ quantity: 1, unit: "serving", grams: null, portionMissing: true });
  });

  it("gives no rows for a photo that isn't food, drops blank names and caps the count", () => {
    expect(plateDrafts(plate([item()], { isFood: false, notFoodReason: "a cat" }))).toEqual([]);
    expect(plateDrafts(plate([item({ name: "   " })]))).toEqual([]);
    const many = plateDrafts(plate(Array.from({ length: 20 }, (_, index) => item({ name: `food ${index}` }))));
    expect(many).toHaveLength(MAX_PLATE_ITEMS);
  });
});

describe("fitAmountToFood", () => {
  const perServingNoWeight = { basis: "per_serving", servingSize: 1, servingUnit: "piece" };
  const per100g = { basis: "per_100g", servingSize: 100, servingUnit: "g" };

  it("keeps the estimate's unit when the food takes it", () => {
    expect(fitAmountToFood({ quantity: 150, unit: "g", grams: 150 }, per100g)).toEqual({ quantity: 150, unit: "g" });
  });

  it("uses the gram estimate when the unit doesn't fit, then a serving", () => {
    expect(fitAmountToFood({ quantity: 1, unit: "cup", grams: 180.6 }, per100g)).toEqual({ quantity: 181, unit: "g" });
    expect(fitAmountToFood({ quantity: 1, unit: "cup", grams: 180 }, perServingNoWeight)).toEqual({
      quantity: 1,
      unit: "serving",
    });
  });

  it("builds keys logFood accepts", () => {
    const key = plateEntryKey("ckabcdefghijklmnop", 3);
    expect(key).toBe("plate:ckabcdefghijklmnop:3");
    expect(key.length).toBeGreaterThanOrEqual(8);
    expect(key.length).toBeLessThanOrEqual(80);
  });
});

describe("ingredient fallback parsing", () => {
  it("keeps only rewrites for lines that were asked about, once each", () => {
    const parse = parseIngredientRead(
      JSON.stringify({
        lines: [
          { index: 1, name: "coconut milk", quantity: 400, unit: "millilitres" },
          { index: 1, name: "duplicate", quantity: 1, unit: null },
          { index: 0, name: "  chicken   thigh ", quantity: null, unit: null },
          { index: 7, name: "out of range", quantity: 1, unit: "g" },
          { index: 2, name: null, quantity: null, unit: null },
        ],
      }),
    );
    expect(parse.ok).toBe(true);
    if (!parse.ok) return;
    expect(ingredientRewrites(parse.data, 3)).toEqual([
      { index: 0, name: "chicken thigh", quantity: 1, unit: null },
      { index: 1, name: "coconut milk", quantity: 400, unit: "ml" },
    ]);
  });

  it("salvages valid lines from a malformed answer", () => {
    const parse = parseIngredientRead(JSON.stringify({ lines: [{ index: 0, name: "rice", quantity: 1, unit: "cup" }, { index: "x" }] }));
    expect(parse.ok).toBe(false);
    if (!parse.ok) expect(parse.salvaged).toBe(1);
    expect(parseIngredientRead("nope")).toEqual({ ok: false, partial: { lines: [] }, salvaged: 0 });
  });
});

describe("splitSpokenCapture", () => {
  const intents = (text: string) =>
    splitSpokenCapture(text).map((line) => parseCapture(line, { baseDate: "2026-12-08", nowMinute: 600 }).draft.intent);

  it("splits the brief's example into a food draft and a task draft", () => {
    expect(splitSpokenCapture("two eggs and toast for breakfast, remind me to pay rent Friday")).toEqual([
      "ate 2 eggs and toast for breakfast",
      "remember to pay rent Friday",
    ]);
    expect(intents("two eggs and toast for breakfast, remind me to pay rent Friday")).toEqual(["nutrition", "task"]);
    const [food] = splitSpokenCapture("two eggs and toast for breakfast");
    const draft = parseCapture(food, { baseDate: "2026-12-08", nowMinute: 600 }).draft;
    expect(draft.intent === "nutrition" && draft.items).toEqual([
      { phrase: "eggs", quantity: 2, unit: null },
      { phrase: "toast", quantity: 1, unit: null },
    ]);
  });

  it("keeps a list together and splits only before a new capture", () => {
    expect(splitSpokenCapture("ate eggs, toast and coffee")).toEqual(["ate eggs, toast and coffee"]);
    expect(intents("spent 12.40 at chipotle. ran 3 miles 28 min and weight 180")).toEqual([
      "expense",
      "workout",
      "health",
    ]);
    expect(splitSpokenCapture("remind me to call mom and then remind me to buy milk")).toEqual([
      "remember to call mom",
      "remember to buy milk",
    ]);
  });

  it("leaves a single capture alone and never drops speech", () => {
    expect(splitSpokenCapture("Gym 6pm tomorrow")).toEqual(["Gym 6pm tomorrow"]);
    expect(splitSpokenCapture("   ")).toEqual([]);
    const long = Array.from({ length: 12 }, (_, index) => `remind me to do thing ${index}`).join(", ");
    const lines = splitSpokenCapture(long);
    expect(lines).toHaveLength(MAX_SPOKEN_CLAUSES);
    expect(lines.at(-1)).toContain("thing 11");
  });
});
