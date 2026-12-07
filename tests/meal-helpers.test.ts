import { describe, expect, it } from "vitest";

import {
  copyIdempotencyKey,
  pickCopySource,
  rankFoodSuggestions,
  recencyWeight,
  suggestionIdempotencyKey,
  timeOfDayWeight,
  type HistoryEntry,
} from "@/lib/logic/meal-suggestions";
import { rankMacroFits, remainingMacros, scorePortion, type FitCandidate } from "@/lib/logic/macro-fit";
import {
  DEFAULT_QUICK_TAP_PRESETS,
  formatMinute,
  isQuickTapFingerprint,
  parseQuickTapPresets,
  quickTapFingerprint,
  summarizeCaffeine,
} from "@/lib/logic/quick-tap";

const TODAY = "2026-12-07"; // a Monday

function entry(partial: Partial<HistoryEntry> & { foodItemId: string; date: string }): HistoryEntry {
  return {
    foodName: partial.foodItemId,
    mealType: "breakfast",
    minute: 8 * 60,
    quantity: 1,
    unit: "serving",
    calories: 200,
    protein: 10,
    carbs: 20,
    fat: 5,
    ...partial,
  };
}

describe("suggestion weights", () => {
  it("halves every 14 days and ignores the future", () => {
    expect(recencyWeight(0)).toBe(1);
    expect(recencyWeight(14)).toBeCloseTo(0.5);
    expect(recencyWeight(28)).toBeCloseTo(0.25);
    expect(recencyWeight(-1)).toBe(0);
  });

  it("time-of-day closeness is neutral when unknown and wraps midnight", () => {
    expect(timeOfDayWeight(null, 600)).toBe(1);
    expect(timeOfDayWeight(600, 600)).toBe(1);
    expect(timeOfDayWeight(23 * 60 + 50, 10)).toBeCloseTo(timeOfDayWeight(600, 620));
    expect(timeOfDayWeight(8 * 60, 20 * 60)).toBeCloseTo(0.5, 3);
  });
});

describe("rankFoodSuggestions", () => {
  it("ranks frequent, recent, same-meal foods first and skips one-offs", () => {
    const history = [
      entry({ foodItemId: "oats", date: "2026-12-06" }),
      entry({ foodItemId: "oats", date: "2026-12-05" }),
      entry({ foodItemId: "oats", date: "2026-12-04" }),
      entry({ foodItemId: "eggs", date: "2026-11-10" }),
      entry({ foodItemId: "eggs", date: "2026-11-09" }),
      entry({ foodItemId: "eggs", date: "2026-11-08" }),
      entry({ foodItemId: "steak", date: "2026-12-06", mealType: "dinner", minute: 19 * 60 }),
      entry({ foodItemId: "steak", date: "2026-12-05", mealType: "dinner", minute: 19 * 60 }),
      entry({ foodItemId: "once", date: "2026-12-06" }),
    ];
    const ranked = rankFoodSuggestions(history, { today: TODAY, mealType: "breakfast", nowMinute: 8 * 60 });
    expect(ranked.map((s) => s.foodItemId)).toEqual(["oats", "eggs", "steak"]);
    expect(ranked[0].reason).toContain("Usually at breakfast");
    expect(ranked[2].reason).toContain("Often logged");
  });

  it("excludes today's entries, foods already in the meal, and the window edge", () => {
    const history = [
      entry({ foodItemId: "a", date: TODAY }),
      entry({ foodItemId: "a", date: TODAY }),
      entry({ foodItemId: "b", date: "2026-12-06" }),
      entry({ foodItemId: "b", date: "2026-12-05" }),
      entry({ foodItemId: "old", date: "2026-09-01" }),
      entry({ foodItemId: "old", date: "2026-09-02" }),
    ];
    expect(
      rankFoodSuggestions(history, { today: TODAY, mealType: "breakfast", nowMinute: null }).map((s) => s.foodItemId),
    ).toEqual(["b"]);
    const ranked = rankFoodSuggestions(history, {
      today: TODAY,
      mealType: "breakfast",
      nowMinute: null,
      excludeFoodIds: ["b"],
    });
    expect(ranked).toEqual([]);
  });

  it("suggests the usual portion, not the latest one", () => {
    const history = [
      entry({ foodItemId: "rice", date: "2026-12-06", quantity: 150, unit: "g", calories: 195 }),
      entry({ foodItemId: "rice", date: "2026-12-05", quantity: 200, unit: "g", calories: 260 }),
      entry({ foodItemId: "rice", date: "2026-12-04", quantity: 200, unit: "g", calories: 260 }),
      entry({ foodItemId: "rice", date: "2026-12-03", quantity: 200, unit: "g", calories: 260 }),
    ];
    const [rice] = rankFoodSuggestions(history, { today: TODAY, mealType: "breakfast", nowMinute: null });
    expect(rice.quantity).toBe(200);
    expect(rice.calories).toBe(260);
  });

  it("is deterministic: equal scores break by name", () => {
    const history = ["zucchini", "apple"].flatMap((id) => [
      entry({ foodItemId: id, date: "2026-12-06" }),
      entry({ foodItemId: id, date: "2026-12-05" }),
    ]);
    const ranked = rankFoodSuggestions(history, { today: TODAY, mealType: "breakfast", nowMinute: null });
    expect(ranked.map((s) => s.foodItemId)).toEqual(["apple", "zucchini"]);
  });

  it("with requireMealMatch, only foods eaten at this meal qualify", () => {
    const history = [
      entry({ foodItemId: "steak", date: "2026-12-06", mealType: "dinner" }),
      entry({ foodItemId: "steak", date: "2026-12-05", mealType: "dinner" }),
      entry({ foodItemId: "apple", date: "2026-12-06", mealType: "snack" }),
      entry({ foodItemId: "apple", date: "2026-12-05", mealType: "lunch" }),
    ];
    const ranked = rankFoodSuggestions(history, { today: TODAY, mealType: "snack", nowMinute: null, requireMealMatch: true });
    expect(ranked.map((s) => s.foodItemId)).toEqual(["apple"]);
  });

  it("returns nothing for an empty history", () => {
    expect(rankFoodSuggestions([], { today: TODAY, mealType: "lunch", nowMinute: 720 })).toEqual([]);
  });
});

describe("pickCopySource", () => {
  const candidates = [
    { date: "2026-12-06", mealType: "breakfast", entryCount: 2, calories: 400 },
    { date: "2026-12-06", mealType: "lunch", entryCount: 0, calories: 0 },
    { date: "2026-11-30", mealType: "lunch", entryCount: 3, calories: 700 },
  ];

  it("prefers yesterday", () => {
    expect(pickCopySource(candidates, TODAY, "breakfast")).toMatchObject({ date: "2026-12-06", label: "yesterday" });
  });

  it("falls back to the same weekday last week when yesterday's meal was empty", () => {
    expect(pickCopySource(candidates, TODAY, "lunch")).toMatchObject({ date: "2026-11-30", label: "last Monday" });
  });

  it("returns null when neither day has that meal", () => {
    expect(pickCopySource(candidates, TODAY, "dinner")).toBeNull();
  });
});

describe("idempotency keys", () => {
  it("are stable per source and day and fit the 8..80 schema", () => {
    const key = copyIdempotencyKey("cmabc123", TODAY);
    expect(key).toBe(copyIdempotencyKey("cmabc123", TODAY));
    expect(key).not.toBe(copyIdempotencyKey("cmabc123", "2026-12-08"));
    expect(key.length).toBeGreaterThanOrEqual(8);
    expect(copyIdempotencyKey("x".repeat(200), TODAY).length).toBe(80);
    expect(suggestionIdempotencyKey("food", "lunch", TODAY)).toBe("sug:2026-12-07:lunch:food");
  });
});

// --- macro fit ---------------------------------------------------------------

const TARGETS = { calories: 2000, protein: 150, carbs: 200, fat: 70 };

function candidate(id: string, macros: FitCandidate["macros"], kind: FitCandidate["kind"] = "food"): FitCandidate {
  return { id, foodItemId: id, kind, name: id, quantity: 1, unit: "serving", macros };
}

describe("remainingMacros", () => {
  it("subtracts eaten from targets and leaves untargeted macros null", () => {
    const rows = remainingMacros(
      { calories: 2000, protein: 150, carbs: null, fat: 0 },
      { calories: 1500, protein: 160, carbs: 100, fat: 50 },
    );
    expect(rows.map((r) => r.remaining)).toEqual([500, -10, null, null]);
  });
});

describe("rankMacroFits", () => {
  it("prefers the food that fills the biggest open gap without overshoot", () => {
    const remaining = remainingMacros(TARGETS, { calories: 1500, protein: 90, carbs: 190, fat: 65 });
    const result = rankMacroFits(
      [
        candidate("chicken", { calories: 250, protein: 45, carbs: 0, fat: 5 }),
        candidate("pasta", { calories: 400, protein: 12, carbs: 80, fat: 3 }),
        candidate("nuts", { calories: 300, protein: 10, carbs: 10, fat: 26 }),
      ],
      remaining,
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.suggestions[0].id).toBe("chicken");
    expect(result.suggestions[0].reason).toBe("Fills 45 g of your 60 g protein gap");
    expect(result.suggestions.map((s) => s.id)).not.toContain("pasta");
  });

  it("scales a too-big usual portion down instead of dropping it", () => {
    const remaining = remainingMacros(TARGETS, { calories: 1750, protein: 110, carbs: 180, fat: 60 });
    const result = rankMacroFits([candidate("shake", { calories: 400, protein: 50, carbs: 20, fat: 8 })], remaining);
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.suggestions[0].quantity).toBe(0.5);
    expect(result.suggestions[0].macros.calories).toBe(200);
  });

  it("keeps the usual portion when it fits — never scales up", () => {
    const remaining = remainingMacros(TARGETS, { calories: 300, protein: 10, carbs: 40, fat: 10 });
    const result = rankMacroFits([candidate("oats", { calories: 350, protein: 14, carbs: 55, fat: 8 })], remaining);
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.suggestions[0].quantity).toBe(1);
    expect(result.suggestions[0].macros.calories).toBe(350);
  });

  it("never suggests a portion over the calorie allowance", () => {
    const remaining = remainingMacros(TARGETS, { calories: 1900, protein: 100, carbs: 150, fat: 50 });
    expect(scorePortion({ calories: 140, protein: 30, carbs: 0, fat: 0 }, remaining)).toBeNull();
    expect(scorePortion({ calories: 125, protein: 30, carbs: 0, fat: 0 }, remaining)).not.toBeNull();
  });

  it("reports met targets and missing targets instead of suggesting", () => {
    expect(rankMacroFits([], remainingMacros({ calories: null, protein: null, carbs: null, fat: null }, {
      calories: 0, protein: 0, carbs: 0, fat: 0,
    })).status).toBe("no_targets");
    const over = rankMacroFits([candidate("x", { calories: 50, protein: 5, carbs: 5, fat: 1 })],
      remainingMacros(TARGETS, { calories: 2300, protein: 100, carbs: 150, fat: 60 }));
    expect(over).toEqual({ status: "met", message: "You're 300 kcal over today's target — nothing to add." });
  });

  it("includes recipes, ranks deterministically and honours the limit", () => {
    const remaining = remainingMacros(TARGETS, { calories: 1000, protein: 50, carbs: 100, fat: 30 });
    const same = { calories: 300, protein: 30, carbs: 30, fat: 8 };
    const result = rankMacroFits(
      [candidate("b-bowl", same, "recipe"), candidate("a-bowl", same), candidate("c-bowl", same)],
      remaining,
      2,
    );
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.suggestions.map((s) => s.id)).toEqual(["a-bowl", "b-bowl"]);
    expect(result.suggestions[1].kind).toBe("recipe");
  });
});

// --- quick tap -----------------------------------------------------------------

describe("quick-tap presets", () => {
  it("defaults when missing or corrupt", () => {
    expect(parseQuickTapPresets(null)).toEqual(DEFAULT_QUICK_TAP_PRESETS);
    expect(parseQuickTapPresets("{not json")).toEqual(DEFAULT_QUICK_TAP_PRESETS);
    expect(parseQuickTapPresets("42")).toEqual(DEFAULT_QUICK_TAP_PRESETS);
  });

  it("keeps valid custom presets and drops invalid entries per kind", () => {
    const parsed = parseQuickTapPresets(
      JSON.stringify({
        water: [{ label: " Bottle ", amount: 750.4 }, { label: "", amount: 100 }, { label: "Huge", amount: 9000 }],
        caffeine: "nope",
        lateCaffeineMinute: 15 * 60,
      }),
    );
    expect(parsed.water).toEqual([{ label: "Bottle", amount: 750 }]);
    expect(parsed.caffeine).toEqual(DEFAULT_QUICK_TAP_PRESETS.caffeine);
    expect(parsed.lateCaffeineMinute).toBe(900);
  });

  it("marks tap rows by fingerprint", () => {
    expect(quickTapFingerprint("abc12345")).toBe("tap|abc12345");
    expect(isQuickTapFingerprint("tap|abc12345")).toBe(true);
    expect(isQuickTapFingerprint("manual|hydration_ml|2026-12-07")).toBe(false);
    expect(isQuickTapFingerprint(null)).toBe(false);
  });
});

describe("summarizeCaffeine", () => {
  it("totals the day and notes late caffeine factually", () => {
    const day = summarizeCaffeine(
      [
        { amount: 95, minute: 8 * 60 },
        { amount: 63, minute: 15 * 60 + 30 },
        { amount: 80, minute: null },
      ],
      14 * 60,
    );
    expect(day.total).toBe(238);
    expect(day.late).toBe(63);
    expect(day.note).toMatch(/^63 mg after 2 pm\./);
  });

  it("has no note when nothing was late", () => {
    expect(summarizeCaffeine([{ amount: 95, minute: 600 }], 840).note).toBeNull();
    expect(summarizeCaffeine([], 840)).toEqual({ total: 0, late: 0, note: null });
  });

  it("formats minutes as a 12-hour clock", () => {
    expect(formatMinute(0)).toBe("12 am");
    expect(formatMinute(14 * 60)).toBe("2 pm");
    expect(formatMinute(13 * 60 + 5)).toBe("1:05 pm");
  });
});
