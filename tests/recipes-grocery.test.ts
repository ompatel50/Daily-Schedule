import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  aggregateGrocery,
  aisleFor,
  barcodeMatches,
  carryOverState,
  formatQuantity,
  groupByAisle,
  resolveOps,
  scaleFactor,
  type GrocerySource,
} from "@/lib/logic/grocery";
import { nutrientSnapshotFor } from "@/lib/logic/nutrition";
import {
  computeRecipeNutrition,
  parseIngredientLine,
  parseIngredientList,
  recipeFoodColumns,
} from "@/lib/logic/recipes";

function food(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    basis: "per_100g",
    servingSize: 100,
    servingUnit: "g",
    calories: 100,
    protein: 10,
    carbs: 10,
    fat: 2,
    fiber: 1,
    sugar: 1,
    sodium: 50,
    ...overrides,
  };
}

describe("computeRecipeNutrition", () => {
  const chicken = food("Chicken", { calories: 165, protein: 31, carbs: 0, fat: 3.6, extraNutrients: { potassium: 256 } });
  const rice = food("Rice", { calories: 130, protein: 2.7, carbs: 28, fat: 0.3, extraNutrients: { potassium: 35 } });

  it("sums ingredients through the logging maths and divides by servings", () => {
    const result = computeRecipeNutrition(
      [
        { food: chicken, quantity: 400, unit: "g" },
        { food: rice, quantity: 300, unit: "g" },
      ],
      4,
      null,
    );
    expect(result.total.calories).toBe(660 + 390);
    expect(result.perServing.calories).toBe(263); // 1050 / 4 = 262.5
    expect(result.perServing.protein).toBe(33.0); // (124 + 8.1) / 4
    expect(result.rawGrams).toBe(700);
    expect(result.servingGrams).toBeNull();
    expect(result.perServingExtras).toEqual({ potassium: (1024 + 105) / 4 });
  });

  it("equals logging each ingredient separately", () => {
    const parts = [
      { food: chicken, quantity: 250, unit: "g" },
      { food: rice, quantity: 1, unit: "serving" },
    ];
    const total = parts.reduce((sum, part) => sum + nutrientSnapshotFor(part.food, part.quantity, part.unit).macros.calories, 0);
    expect(computeRecipeNutrition(parts, 1, null).total.calories).toBe(total);
  });

  it("states the serving in grams when the cooked weight is known", () => {
    const result = computeRecipeNutrition([{ food: chicken, quantity: 400, unit: "g" }], 4, 1000);
    expect(result.servingGrams).toBe(250);
    const columns = recipeFoodColumns(result);
    expect(columns).toMatchObject({ basis: "per_serving", servingSize: 250, servingUnit: "g", servingLabel: "1 serving (250 g)" });
    // The backing food is loggable by grams through the normal serving maths:
    // 125 g of a 250 g serving is half a serving.
    const backing = { ...columns, name: "Recipe", extraNutrients: {} };
    expect(nutrientSnapshotFor(backing, 125, "g").macros.calories).toBe(Math.round(columns.calories / 2));
  });

  it("without a cooked weight, the recipe is loggable by serving only", () => {
    const columns = recipeFoodColumns(computeRecipeNutrition([{ food: chicken, quantity: 400, unit: "g" }], 2, null));
    expect(columns).toMatchObject({ servingSize: 1, servingUnit: "serving" });
    const backing = { ...columns, name: "Recipe", extraNutrients: {} };
    expect(nutrientSnapshotFor(backing, 1, "serving").convertible).toBe(true);
    expect(nutrientSnapshotFor(backing, 100, "g").convertible).toBe(false);
  });

  it("reports ingredients that cannot be measured instead of counting them as zero silently", () => {
    const portionFood = food("Soup", { basis: "per_serving", servingSize: 1, servingUnit: "serving" });
    const result = computeRecipeNutrition([{ food: portionFood, quantity: 100, unit: "g" }], 1, null);
    expect(result.unconvertible).toEqual(["Soup"]);
    expect(result.rawGrams).toBeNull();
  });

  it("guards against zero servings", () => {
    expect(computeRecipeNutrition([{ food: chicken, quantity: 100, unit: "g" }], 0, null).perServing.calories).toBe(165);
  });
});

describe("parseIngredientLine", () => {
  const cases: Array<[string, { quantity: number; unit: string | null; name: string; status?: string }]> = [
    ["200 g chicken breast", { quantity: 200, unit: "g", name: "chicken breast" }],
    ["200g oats", { quantity: 200, unit: "g", name: "oats" }],
    ["2 cups cooked rice", { quantity: 2, unit: "cup", name: "cooked rice" }],
    ["1 1/2 tbsp olive oil", { quantity: 1.5, unit: "tbsp", name: "olive oil" }],
    ["½ cup milk", { quantity: 0.5, unit: "cup", name: "milk" }],
    ["1½ cups flour", { quantity: 1.5, unit: "cup", name: "flour" }],
    ["3 eggs", { quantity: 3, unit: "piece", name: "eggs" }],
    ["two cloves garlic", { quantity: 2, unit: "piece", name: "garlic" }],
    ["half a cup of yogurt", { quantity: 0.5, unit: "cup", name: "yogurt" }],
    ["- 1 tsp salt", { quantity: 1, unit: "tsp", name: "salt" }],
    ["2. 400 ml coconut milk (1 can)", { quantity: 400, unit: "ml", name: "coconut milk" }],
    ["chicken breast 200 g", { quantity: 200, unit: "g", name: "chicken breast" }],
    ["Oats - 80g", { quantity: 80, unit: "g", name: "Oats" }],
    ["1 can chickpeas, drained", { quantity: 1, unit: "package", name: "chickpeas" }],
    ["2-3 carrots", { quantity: 2.5, unit: "piece", name: "carrots" }],
    ["1,5 kg potatoes", { quantity: 1.5, unit: "kg", name: "potatoes" }],
    ["Salt, to taste", { quantity: 1, unit: null, name: "Salt", status: "name_only" }],
  ];
  for (const [line, expected] of cases) {
    it(`reads "${line}"`, () => {
      expect(parseIngredientLine(line)).toMatchObject({ status: "parsed", ...expected });
    });
  }

  it("keeps T (tablespoon) and t (teaspoon) apart", () => {
    expect(parseIngredientLine("1 T butter")?.unit).toBe("tbsp");
    expect(parseIngredientLine("1 t vanilla")?.unit).toBe("tsp");
  });

  it("skips headings and blank lines", () => {
    expect(parseIngredientLine("Ingredients:")).toBeNull();
    expect(parseIngredientLine("   ")).toBeNull();
    const parsed = parseIngredientList("Ingredients\n200 g pasta\n\n1 onion; 2 tbsp oil");
    expect(parsed.map((line) => line.name)).toEqual(["pasta", "onion", "oil"]);
  });

  it("caps the number of lines", () => {
    expect(parseIngredientList(Array.from({ length: 100 }, (_, i) => `${i + 1} g salt`).join("\n"), 10)).toHaveLength(10);
  });
});

// --- grocery -------------------------------------------------------------------

function source(partial: Partial<GrocerySource> & { foodItemId: string; quantity: number; unit: string }): GrocerySource {
  return { name: partial.foodItemId, grams: null, category: "other", barcode: null, from: "Mon dinner", ...partial };
}

describe("aggregateGrocery", () => {
  it("merges mass units into grams and shows kilos past a kilo", () => {
    const lines = aggregateGrocery([
      source({ foodItemId: "rice", quantity: 300, unit: "g", category: "grain" }),
      source({ foodItemId: "rice", quantity: 0.8, unit: "kg", category: "grain", from: "Tue lunch" }),
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ amount: 1100, quantityLabel: "1.1 kg", aisle: "Bakery & grains", from: ["Mon dinner", "Tue lunch"] });
  });

  it("converts servings with a known weight to grams, and merges volumes in ml", () => {
    const lines = aggregateGrocery([
      source({ foodItemId: "oats", quantity: 2, unit: "serving", grams: 80 }),
      source({ foodItemId: "oats", quantity: 100, unit: "g" }),
      source({ foodItemId: "milk", quantity: 1, unit: "cup", category: "dairy" }),
      source({ foodItemId: "milk", quantity: 2, unit: "tbsp", category: "dairy" }),
    ]);
    const oats = lines.find((line) => line.foodItemId === "oats")!;
    const milk = lines.find((line) => line.foodItemId === "milk")!;
    expect(oats.quantityLabel).toBe("180 g");
    expect(milk.quantityLabel).toBe("270 ml");
  });

  it("never adds pieces to grams without a piece weight", () => {
    const lines = aggregateGrocery([
      source({ foodItemId: "eggs", quantity: 3, unit: "piece", category: "dairy" }),
      source({ foodItemId: "eggs", quantity: 2, unit: "piece", category: "dairy" }),
      source({ foodItemId: "eggs", quantity: 100, unit: "g", category: "dairy" }),
    ]);
    expect(lines.map((line) => line.quantityLabel).sort()).toEqual(["100 g", "5 pieces"]);
  });

  it("orders by aisle then name and drops empty amounts", () => {
    const lines = aggregateGrocery([
      source({ foodItemId: "zz", name: "Zucchini", quantity: 1, unit: "piece", category: "vegetable" }),
      source({ foodItemId: "ap", name: "Apple", quantity: 2, unit: "piece", category: "fruit" }),
      source({ foodItemId: "cola", name: "Cola", quantity: 1, unit: "l", category: "beverage" }),
      source({ foodItemId: "none", quantity: 0, unit: "g" }),
    ]);
    expect(lines.map((line) => line.name)).toEqual(["Apple", "Zucchini", "Cola"]);
    expect(groupByAisle(lines).map((group) => group.aisle)).toEqual(["Produce", "Drinks"]);
  });

  it("formats amounts readably", () => {
    expect(formatQuantity("mass", 349.2)).toBe("350 g");
    expect(formatQuantity("volume", 1500)).toBe("1.5 l");
    expect(formatQuantity("count:serving", 1)).toBe("1 serving");
    expect(formatQuantity("count:slice", 4)).toBe("4 slices");
    expect(aisleFor(undefined)).toBe("Other");
  });

  it("scales recipe ingredients by planned servings", () => {
    expect(scaleFactor(2, 4)).toBe(0.5);
    expect(scaleFactor(3, 0)).toBe(3);
    expect(scaleFactor(0, 4)).toBe(0);
  });
});

describe("carryOverState", () => {
  it("keeps ticks across a regenerate, but un-ticks a line whose amount grew", () => {
    const next = carryOverState(
      [
        { key: "a|mass", amount: 200 },
        { key: "b|mass", amount: 500 },
        { key: "c|mass", amount: 100 },
      ],
      [
        { key: "a|mass", amount: 200, checked: true, haveIt: false },
        { key: "b|mass", amount: 300, checked: true, haveIt: true },
      ],
    );
    expect(next.map((line) => [line.key, line.checked, line.haveIt])).toEqual([
      ["a|mass", true, false],
      ["b|mass", false, true],
      ["c|mass", false, false],
    ]);
  });
});

describe("resolveOps (offline sync)", () => {
  const items = [
    { id: "i1", listId: "L", updatedAt: new Date("2026-12-07T18:05:00Z") },
    { id: "i2", listId: "L", updatedAt: new Date("2026-12-07T17:00:00Z") },
  ];

  it("last write wins per item and field; stale and foreign ops are dropped", () => {
    const applied = resolveOps(items, [
      { listId: "L", itemId: "i1", field: "checked", value: true, at: "2026-12-07T18:02:00Z" }, // older than server
      { listId: "L", itemId: "i2", field: "checked", value: true, at: "2026-12-07T18:00:00Z" },
      { listId: "L", itemId: "i2", field: "checked", value: false, at: Date.parse("2026-12-07T18:01:00Z") },
      { listId: "L", itemId: "i2", field: "haveIt", value: true, at: "2026-12-07T18:00:30Z" },
      { listId: "OTHER", itemId: "i2", field: "checked", value: true, at: "2026-12-07T19:00:00Z" },
      { listId: "L", itemId: "gone", field: "checked", value: true, at: "2026-12-07T19:00:00Z" },
    ]);
    expect(applied).toEqual([
      { itemId: "i2", field: "checked", value: false },
      { itemId: "i2", field: "haveIt", value: true },
    ]);
  });
});

describe("barcodeMatches", () => {
  it("matches UPC-A against its EAN-13 form and ignores formatting", () => {
    expect(barcodeMatches("012345678905", "0012345678905")).toBe(true);
    expect(barcodeMatches("5 012345 678900", "5012345678900")).toBe(true);
    expect(barcodeMatches("5012345678900", "5012345678901")).toBe(false);
    expect(barcodeMatches(null, "123")).toBe(false);
  });
});

describe("grocery offline store (src/lib/grocery-offline.ts)", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("queues ops in the exact format public/offline.js writes, and clears only what was sent", async () => {
    const offline = await import("@/lib/grocery-offline");
    // As public/offline.js writes it.
    store.set(offline.GROCERY_OUTBOX_KEY, JSON.stringify([{ listId: "l", itemId: "a", field: "checked", value: true, at: "2026-08-01T10:00:00.000Z" }]));
    offline.queueOp({ listId: "l", itemId: "b", field: "haveIt", value: true, at: 1 });
    const sent = offline.readOutbox();
    expect(sent).toHaveLength(2);
    offline.queueOp({ listId: "l", itemId: "c", field: "checked", value: false, at: 2 });
    offline.clearSentOps(sent);
    expect(offline.readOutbox().map((op) => op.itemId)).toEqual(["c"]);
  });

  it("ignores a corrupt outbox rather than crashing the page", async () => {
    const offline = await import("@/lib/grocery-offline");
    store.set(offline.GROCERY_OUTBOX_KEY, "{not json");
    expect(offline.readOutbox()).toEqual([]);
    store.set(offline.GROCERY_OUTBOX_KEY, JSON.stringify([{ itemId: 5 }, null, { listId: "l", itemId: "a", field: "nope", value: true }]));
    expect(offline.readOutbox()).toEqual([]);
  });

  it("overlays queued ticks on the server's items, latest op per field", async () => {
    const { overlayOutbox } = await import("@/lib/grocery-offline");
    const items = [
      { id: "a", checked: false, haveIt: false },
      { id: "b", checked: true, haveIt: false },
    ];
    const shown = overlayOutbox(items, [
      { listId: "l", itemId: "a", field: "checked", value: true, at: 1 },
      { listId: "l", itemId: "a", field: "checked", value: false, at: 2 },
      { listId: "l", itemId: "a", field: "checked", value: true, at: 3 },
      { listId: "l", itemId: "b", field: "haveIt", value: true, at: 1 },
    ]);
    expect(shown).toEqual([
      { id: "a", checked: true, haveIt: false },
      { id: "b", checked: true, haveIt: true },
    ]);
  });
});
