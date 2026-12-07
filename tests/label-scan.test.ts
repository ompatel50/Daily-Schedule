import { describe, expect, it } from "vitest";

import {
  checkFoodDraft,
  draftFromExtraction,
  draftFromNormalizedFood,
  emptyDraft,
  emptyExtraction,
  hasBlockingFlags,
  impliedCalories,
  labelExtractionSchema,
  micronutrientKey,
  normalizeNutrientAmount,
  parseExtraction,
  type FoodDraft,
  type LabelExtraction,
} from "@/lib/logic/label-scan";
import { fitWithin } from "@/lib/image-compress";

/**
 * Quick Add Food — the label-extraction contract and the review screen's
 * sanity checks. Pure: no model, no database. The governing rule under test
 * is "never guess, never silently fix": nulls stay null, mismatches are
 * flagged, and only lossless unit conversions are applied (and noted).
 */

/** A US-style granola-bar label, read cleanly. */
function granola(overrides: Partial<LabelExtraction> = {}): LabelExtraction {
  return {
    ...emptyExtraction(),
    readable: true,
    name: "Oats & Honey Granola Bar",
    brand: "Example Mills",
    basis: "per_serving",
    servingSize: { amount: 2, unit: "bars", text: "2 bars" },
    servingSizeMetric: { value: 42, unit: "g" },
    servingsPerContainer: 6,
    calories: { value: 190, unit: "kcal" },
    totalFat: { value: 7, unit: "g" },
    saturatedFat: { value: 1, unit: "g" },
    transFat: { value: 0, unit: "g" },
    cholesterol: { value: 0, unit: "mg" },
    sodium: { value: 160, unit: "mg" },
    totalCarbs: { value: 29, unit: "g" },
    fiber: { value: 2, unit: "g" },
    totalSugars: { value: 11, unit: "g" },
    addedSugars: { value: 11, unit: "g" },
    protein: { value: 4, unit: "g" },
    micronutrients: [
      { name: "Vitamin D", value: 0, unit: "mcg", percentDailyValue: 0 },
      { name: "Calcium", value: 10, unit: "mg", percentDailyValue: 0 },
      { name: "Iron", value: 1.1, unit: "mg", percentDailyValue: 6 },
      { name: "Potassium", value: 115, unit: "mg", percentDailyValue: 2 },
    ],
    uncertainFields: [],
    ...overrides,
  };
}

describe("parseExtraction — the zod contract on what the model returns", () => {
  it("accepts a complete, valid extraction", () => {
    const result = parseExtraction(JSON.stringify(granola()));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.calories).toEqual({ value: 190, unit: "kcal" });
  });

  it("accepts JSON wrapped in a markdown code fence", () => {
    const result = parseExtraction("```json\n" + JSON.stringify(granola()) + "\n```");
    expect(result.ok).toBe(true);
  });

  it("rejects text that isn't JSON, salvaging nothing", () => {
    const result = parseExtraction("Sure! Here are the nutrition facts: 190 calories…");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.salvaged).toBe(0);
      expect(result.partial).toEqual(emptyExtraction());
    }
  });

  it("rejects truncated JSON (a max_tokens cut-off)", () => {
    const text = JSON.stringify(granola());
    expect(parseExtraction(text.slice(0, text.length / 2)).ok).toBe(false);
  });

  it("salvages valid fields from an object with a few bad ones", () => {
    const bad = {
      ...granola(),
      sodium: { value: "160mg", unit: null }, // a string where a number belongs
      servingsPerContainer: "about 6",
    };
    const result = parseExtraction(JSON.stringify(bad));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.partial.calories).toEqual({ value: 190, unit: "kcal" });
      expect(result.partial.protein).toEqual({ value: 4, unit: "g" });
      // The bad fields fall back to unknown, never to a guess.
      expect(result.partial.sodium).toEqual({ value: null, unit: null });
      expect(result.partial.servingsPerContainer).toBeNull();
      expect(result.salvaged).toBeGreaterThan(15);
      expect(result.partial.readable).toBe(true);
    }
  });

  it("requires every field: a missing one is a schema failure, not a silent default", () => {
    const { calories: _omitted, ...rest } = granola();
    expect(labelExtractionSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects an unknown basis", () => {
    expect(labelExtractionSchema.safeParse({ ...granola(), basis: "per_cup" }).success).toBe(false);
  });
});

describe("normalizeNutrientAmount — units to g / mg / µg", () => {
  it("passes through the app's own unit unchanged", () => {
    expect(normalizeNutrientAmount("sodium", { value: 160, unit: "mg" })).toMatchObject({
      ok: true,
      value: 160,
      converted: false,
    });
  });

  it("converts mass units losslessly, and says so", () => {
    expect(normalizeNutrientAmount("sodium", { value: 0.16, unit: "g" })).toMatchObject({ ok: true, value: 160, converted: true });
    expect(normalizeNutrientAmount("protein", { value: 500, unit: "mg" })).toMatchObject({ ok: true, value: 0.5 });
    expect(normalizeNutrientAmount("calcium", { value: 0.26, unit: "g" })).toMatchObject({ ok: true, value: 260 });
  });

  it("treats mcg, µg, μg and ug as the same unit", () => {
    for (const unit of ["mcg", "µg", "μg", "ug", "Micrograms"]) {
      expect(normalizeNutrientAmount("vitaminD", { value: 2, unit })).toMatchObject({ ok: true, value: 2, converted: false });
    }
    expect(normalizeNutrientAmount("vitaminD", { value: 0.002, unit: "mg" })).toMatchObject({ ok: true, value: 2 });
  });

  it("converts vitamin D IU (1 µg = 40 IU) but refuses IU for A and E", () => {
    expect(normalizeNutrientAmount("vitaminD", { value: 400, unit: "IU" })).toMatchObject({ ok: true, value: 10 });
    expect(normalizeNutrientAmount("vitaminA", { value: 500, unit: "IU" })).toMatchObject({ ok: false, reason: "iu" });
  });

  it("never accepts a negative or an unknown unit", () => {
    expect(normalizeNutrientAmount("fat", { value: -3, unit: "g" })).toMatchObject({ ok: false, reason: "negative" });
    expect(normalizeNutrientAmount("fat", { value: 3, unit: "oz" })).toMatchObject({ ok: false, reason: "unknown_unit" });
    expect(normalizeNutrientAmount("fat", { value: null, unit: "g" })).toMatchObject({ ok: false, reason: "missing" });
  });
});

describe("draftFromExtraction — an extraction becomes the review form", () => {
  it("maps a clean US label, using the metric serving weight", () => {
    const { draft, flags } = draftFromExtraction(granola(), "0123456789012");
    expect(draft).toMatchObject({
      name: "Oats & Honey Granola Bar",
      brand: "Example Mills",
      barcode: "0123456789012",
      basis: "per_serving",
      servingSize: 42,
      servingUnit: "g",
      servingLabel: "2 bars (42 g)",
      servingsPerContainer: 6,
    });
    expect(draft.nutrients).toEqual({ calories: 190, protein: 4, carbs: 29, fat: 7, fiber: 2, sugar: 11, sodium: 160 });
    expect(draft.extras).toMatchObject({ saturatedFat: 1, transFat: 0, cholesterol: 0, addedSugar: 11, calcium: 10, iron: 1.1, potassium: 115 });
    expect(flags.filter((flag) => flag.level !== "info")).toEqual([]);
    expect(checkFoodDraft(draft)).toEqual([]);
  });

  it("keeps a value the label doesn't show as null — never zero, never guessed", () => {
    const { draft } = draftFromExtraction(granola({ fiber: { value: null, unit: null }, protein: { value: null, unit: null } }));
    expect(draft.nutrients.fiber).toBeNull();
    expect(draft.nutrients.protein).toBeNull();
    expect(draft.extras).not.toHaveProperty("fiber");
  });

  it("marks the model's doubtful fields as uncertain, on the right form field", () => {
    const { flags } = draftFromExtraction(granola({ uncertainFields: ["sodium", "servingSizeMetric", "totalSugars"] }));
    const uncertain = flags.filter((flag) => flag.level === "uncertain").map((flag) => flag.field);
    expect(uncertain).toEqual(["sodium", "servingSize", "sugar"]);
  });

  it("flags an unreadable photo as an error with the model's reason", () => {
    const { flags } = draftFromExtraction({ ...emptyExtraction(), readable: false, unreadableReason: "too blurry" });
    expect(flags[0]).toMatchObject({ field: "label", level: "error" });
    expect(flags[0].message).toContain("too blurry");
  });

  it("converts kJ-only energy to kcal and flags the conversion", () => {
    const { draft, flags } = draftFromExtraction(granola({ calories: { value: 795, unit: "kJ" } }));
    expect(draft.nutrients.calories).toBe(190);
    expect(flags.find((flag) => flag.field === "calories")?.message).toContain("kJ");
  });

  it("drops a negative reading and flags it, instead of saving it", () => {
    const { draft, flags } = draftFromExtraction(granola({ totalFat: { value: -7, unit: "g" } }));
    expect(draft.nutrients.fat).toBeNull();
    expect(flags).toContainEqual(expect.objectContaining({ field: "fat", level: "error" }));
  });

  it("reads a per-100 g European column as a per_100g food", () => {
    const { draft } = draftFromExtraction(
      granola({ basis: "per_100g", servingSizeMetric: { value: null, unit: null }, calories: { value: 452, unit: "kcal" } }),
    );
    expect(draft).toMatchObject({ basis: "per_100g", servingSize: 100, servingUnit: "g" });
  });

  it("keeps a weightless household serving loggable by servings, and says why grams are unavailable", () => {
    const { draft, flags } = draftFromExtraction(
      granola({ servingSize: { amount: 3, unit: "cookies", text: "3 cookies" }, servingSizeMetric: { value: null, unit: null } }),
    );
    expect(draft).toMatchObject({ servingSize: 1, servingUnit: "serving", servingLabel: "3 cookies" });
    expect(flags).toContainEqual(expect.objectContaining({ field: "servingSize", level: "info" }));
  });

  it("maps vitamin/mineral names, and lists the ones the app does not track", () => {
    expect(micronutrientKey("Vitamin B12")).toBe("vitaminB12");
    expect(micronutrientKey("Folate DFE")).toBe("folate");
    expect(micronutrientKey("Vit. C")).toBe("vitaminC");
    expect(micronutrientKey("Thiamin")).toBeNull();
    const { flags } = draftFromExtraction(
      granola({ micronutrients: [{ name: "Thiamin", value: 0.3, unit: "mg", percentDailyValue: 25 }] }),
    );
    expect(flags.find((flag) => flag.field === "label")?.message).toContain("Thiamin");
  });

  it("does not convert a %DV-only vitamin into an amount", () => {
    const { draft, flags } = draftFromExtraction(
      granola({ micronutrients: [{ name: "Vitamin A", value: null, unit: null, percentDailyValue: 10 }] }),
    );
    expect(draft.extras.vitaminA).toBeUndefined();
    expect(flags).toContainEqual(expect.objectContaining({ field: "vitaminA", level: "info" }));
  });
});

describe("checkFoodDraft — sanity checks shown on the review screen", () => {
  const base = (): FoodDraft => draftFromExtraction(granola()).draft;

  it("flags calories that don't match 4/4/9 macro maths — without changing them", () => {
    const draft = base();
    draft.nutrients.calories = 910; // a misread "190"
    const flags = checkFoodDraft(draft);
    expect(flags).toContainEqual(expect.objectContaining({ field: "calories", level: "warning" }));
    expect(draft.nutrients.calories).toBe(910);
    expect(hasBlockingFlags(flags)).toBe(false); // a warning informs; it doesn't block Save
  });

  it("accepts calories that match once fiber is counted at 2 kcal/g", () => {
    const draft = base();
    // 4×4 + 29×4 + 7×9 = 195; with 10 g fiber at 2 kcal: 175.
    draft.nutrients.fiber = 10;
    draft.nutrients.calories = 150;
    expect(impliedCalories(draft.nutrients)).toEqual([195, 175]);
    expect(checkFoodDraft(draft).filter((flag) => flag.field === "calories")).toEqual([]);
  });

  it("tolerates label rounding (within 15 kcal / 20%)", () => {
    const draft = base();
    draft.nutrients.calories = 200; // macros say 195
    expect(checkFoodDraft(draft)).toEqual([]);
  });

  it("flags sub-totals that exceed their totals", () => {
    const draft = base();
    draft.nutrients.sugar = 40; // > 29 g carbs
    draft.extras.saturatedFat = 9; // > 7 g fat
    draft.extras.addedSugar = 45; // > total sugars
    const fields = checkFoodDraft(draft).map((flag) => flag.field);
    expect(fields).toEqual(expect.arrayContaining(["sugar", "saturatedFat", "addedSugar"]));
  });

  it("flags macros that weigh more than the serving", () => {
    const draft = base();
    draft.servingSize = 20; // 4 + 29 + 7 = 40 g of macros in a 20 g serving
    expect(checkFoodDraft(draft)).toContainEqual(expect.objectContaining({ field: "servingSize", level: "warning" }));
  });

  it("blocks Save on missing calories, a negative, a missing name or a bad barcode", () => {
    const draft = emptyDraft("12ab");
    draft.nutrients.protein = -1;
    const flags = checkFoodDraft(draft);
    expect(hasBlockingFlags(flags)).toBe(true);
    expect(flags.filter((flag) => flag.level === "error").map((flag) => flag.field)).toEqual(
      expect.arrayContaining(["name", "calories", "protein", "barcode"]),
    );
  });

  it("flags sodium that is implausibly high (probably grams read as mg)", () => {
    const draft = base();
    draft.nutrients.sodium = 160_000;
    expect(checkFoodDraft(draft)).toContainEqual(expect.objectContaining({ field: "sodium" }));
  });
});

describe("draftFromNormalizedFood — a barcode hit becomes the same form", () => {
  it("carries the provider record over and warns when it is incomplete", () => {
    const { draft, flags } = draftFromNormalizedFood({
      provider: "off",
      externalId: "3017620422003",
      name: "Nutella",
      description: null,
      brand: "Ferrero",
      barcode: "3017620422003",
      kind: "branded",
      source: "Open Food Facts",
      basis: "per_100g",
      servingSize: 15,
      servingUnit: "g",
      servingLabel: "1 tbsp (15 g)",
      servingOptions: [],
      gramsPerMl: null,
      nutrients: { calories: 539, protein: 6.3, carbs: 57.5, fat: 30.9, fiber: 0, sugar: 56.3, sodium: 41 },
      extraNutrients: { saturatedFat: 10.6 },
      category: "other",
      isCustom: false,
      cached: false,
      isFavorite: false,
      completeness: 6 / 7,
      retrievedAt: null,
      refreshedAt: null,
    });
    expect(draft).toMatchObject({ name: "Nutella", brand: "Ferrero", basis: "per_100g", servingSize: 15, barcode: "3017620422003" });
    expect(draft.extras.saturatedFat).toBe(10.6);
    expect(flags).toContainEqual(expect.objectContaining({ field: "label", level: "warning" }));
  });
});

describe("fitWithin — client-side downscale maths", () => {
  it("scales the long edge to the cap and keeps the aspect ratio", () => {
    expect(fitWithin(4032, 3024, 1600)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3024, 4032, 1600)).toEqual({ width: 1200, height: 1600 });
  });
  it("never upscales a small image", () => {
    expect(fitWithin(800, 600, 1600)).toEqual({ width: 800, height: 600 });
  });
});
