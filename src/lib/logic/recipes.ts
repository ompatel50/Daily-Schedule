import type { ExtraNutrients } from "@/lib/logic/food";
import { nutrientSnapshotFor, type FoodLike, type Macros } from "@/lib/logic/nutrition";
import { isServingUnit, type AnyServingUnit } from "@/lib/logic/servings";

/**
 * Recipes — pure. A recipe is a list of the user's foods in amounts, a number
 * of servings and (optionally) the cooked weight. Its nutrition is the sum of
 * each ingredient's nutrition through the SAME `nutrientSnapshotFor` a logged
 * entry uses, divided by the servings.
 *
 * A recipe is logged as a food: the server keeps one backing FoodItem per
 * recipe (captureSource "recipe") whose values are the per-serving numbers
 * computed here. With a cooked weight the serving is stated in grams
 * (`per_serving`, servingSize = cooked weight / servings, unit "g"), so the
 * existing serving maths can log a recipe by weight; without one it is
 * loggable by serving only. Editing a recipe rewrites that FoodItem, never a
 * past MealEntry — entries carry their own snapshot.
 */

export interface RecipeIngredientInput {
  food: FoodLike & { name: string };
  quantity: number;
  unit: string;
}

export interface RecipeNutrition {
  total: Macros;
  perServing: Macros;
  totalExtras: ExtraNutrients;
  perServingExtras: ExtraNutrients;
  /** Sum of raw ingredient weights when every one is convertible; else null. */
  rawGrams: number | null;
  /** Grams in one serving: cooked weight / servings when known. */
  servingGrams: number | null;
  /** Ingredients that cannot be measured in their unit (left out of totals). */
  unconvertible: string[];
}

const ZERO: Macros = { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sugar: 0, sodium: 0 };

function round(value: number, places: number): number {
  const factor = Math.pow(10, places);
  return Math.round(value * factor) / factor;
}

function roundMacros(macros: Macros): Macros {
  return {
    calories: round(macros.calories, 0),
    protein: round(macros.protein, 1),
    carbs: round(macros.carbs, 1),
    fat: round(macros.fat, 1),
    fiber: round(macros.fiber, 1),
    sugar: round(macros.sugar, 1),
    sodium: round(macros.sodium, 0),
  };
}

function divideMacros(macros: Macros, by: number): Macros {
  return {
    calories: macros.calories / by,
    protein: macros.protein / by,
    carbs: macros.carbs / by,
    fat: macros.fat / by,
    fiber: macros.fiber / by,
    sugar: macros.sugar / by,
    sodium: macros.sodium / by,
  };
}

export function computeRecipeNutrition(
  ingredients: RecipeIngredientInput[],
  servings: number,
  cookedWeightG: number | null,
): RecipeNutrition {
  const safeServings = Number.isFinite(servings) && servings > 0 ? servings : 1;
  const total: Macros = { ...ZERO };
  const extras: Record<string, number> = {};
  let rawGrams: number | null = 0;
  const unconvertible: string[] = [];

  for (const ingredient of ingredients) {
    const snapshot = nutrientSnapshotFor(ingredient.food, ingredient.quantity, ingredient.unit);
    if (!snapshot.convertible) {
      unconvertible.push(ingredient.food.name);
      rawGrams = null;
      continue;
    }
    // Sum unrounded per-ingredient values would be better, but the snapshot
    // is already what a logged entry of this ingredient would record; summing
    // those keeps "recipe total" equal to "log each ingredient" exactly.
    for (const key of Object.keys(total) as Array<keyof Macros>) total[key] += snapshot.macros[key];
    for (const [key, value] of Object.entries(snapshot.extraNutrients)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      extras[key] = (extras[key] ?? 0) + value;
    }
    if (rawGrams !== null) rawGrams = snapshot.grams === null ? null : rawGrams + snapshot.grams;
  }

  const totalExtras: Record<string, number> = {};
  const perServingExtras: Record<string, number> = {};
  for (const [key, amount] of Object.entries(extras)) {
    totalExtras[key] = round(amount, 2);
    perServingExtras[key] = round(amount / safeServings, 2);
  }

  const cooked = cookedWeightG !== null && Number.isFinite(cookedWeightG) && cookedWeightG > 0 ? cookedWeightG : null;
  return {
    total: roundMacros(total),
    perServing: roundMacros(divideMacros(total, safeServings)),
    totalExtras: totalExtras as ExtraNutrients,
    perServingExtras: perServingExtras as ExtraNutrients,
    rawGrams: rawGrams === null || ingredients.length === 0 ? null : round(rawGrams, 0),
    servingGrams: cooked === null ? null : round(cooked / safeServings, 1),
    unconvertible,
  };
}

/** The backing FoodItem's nutrition columns for a recipe. */
export function recipeFoodColumns(nutrition: RecipeNutrition) {
  const grams = nutrition.servingGrams;
  return {
    basis: "per_serving",
    servingSize: grams ?? 1,
    servingUnit: grams ? "g" : "serving",
    servingLabel: grams ? `1 serving (${Math.round(grams)} g)` : "1 serving",
    calories: nutrition.perServing.calories,
    protein: nutrition.perServing.protein,
    carbs: nutrition.perServing.carbs,
    fat: nutrition.perServing.fat,
    fiber: nutrition.perServing.fiber,
    sugar: nutrition.perServing.sugar,
    sodium: nutrition.perServing.sodium,
    extraNutrients: JSON.stringify(nutrition.perServingExtras),
  };
}

// --- pasted ingredient lists ---------------------------------------------------

export interface ParsedIngredientLine {
  raw: string;
  quantity: number;
  unit: AnyServingUnit | null;
  /** What to search the food database for. */
  name: string;
  /** "parsed" when a quantity was read; "name_only" when only a name was. */
  status: "parsed" | "name_only";
}

const UNIT_ALIASES: Array<[RegExp, AnyServingUnit]> = [
  [/^(g|gr|grs|gram|grams|gramme|grammes)$/, "g"],
  [/^(kg|kgs|kilo|kilos|kilogram|kilograms)$/, "kg"],
  [/^(oz|ounce|ounces)$/, "oz"],
  [/^(lb|lbs|pound|pounds)$/, "lb"],
  [/^(ml|mls|millilitre|millilitres|milliliter|milliliters)$/, "ml"],
  [/^(l|litre|litres|liter|liters)$/, "l"],
  [/^(cup|cups|c)$/, "cup"],
  [/^(tbsp|tbsps|tbs|tablespoon|tablespoons|T)$/, "tbsp"],
  [/^(tsp|tsps|teaspoon|teaspoons|t)$/, "tsp"],
  [/^(slice|slices)$/, "slice"],
  [/^(piece|pieces|pc|pcs|clove|cloves|each|whole|large|medium|small)$/, "piece"],
  [/^(serving|servings|portion|portions)$/, "serving"],
  [/^(package|packages|pack|packs|can|cans|tin|tins|jar|jars)$/, "package"],
];

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  half: 0.5,
  quarter: 0.25,
  dozen: 12,
};

const UNICODE_FRACTIONS: Record<string, number> = { "½": 0.5, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 0.25, "¾": 0.75, "⅛": 0.125 };

function unitFor(token: string): AnyServingUnit | null {
  const bare = token.replace(/\.$/, "");
  for (const [pattern, unit] of UNIT_ALIASES) {
    // "T" (tablespoon) and "t" (teaspoon) are case-sensitive cookbook shorthand.
    if (pattern.test(bare === "T" || bare === "t" ? bare : bare.toLowerCase())) return unit;
  }
  return null;
}

/**
 * Read a leading amount: "2", "1.5", "1,5", "1/2", "1 1/2", "½", "1½",
 * "two", "a", "half a". Returns the number and how many characters it used.
 */
function readAmount(text: string): { value: number; length: number } | null {
  const unicode = /^(\d+)?\s*([½⅓⅔¼¾⅛])/.exec(text);
  if (unicode) {
    return { value: (unicode[1] ? Number(unicode[1]) : 0) + UNICODE_FRACTIONS[unicode[2]], length: unicode[0].length };
  }
  const mixed = /^(\d+)\s+(\d+)\/(\d+)/.exec(text);
  if (mixed && Number(mixed[3]) > 0) {
    return { value: Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]), length: mixed[0].length };
  }
  const fraction = /^(\d+)\/(\d+)/.exec(text);
  if (fraction && Number(fraction[2]) > 0) {
    return { value: Number(fraction[1]) / Number(fraction[2]), length: fraction[0].length };
  }
  const range = /^(\d+(?:[.,]\d+)?)\s*(?:-|–|to)\s*(\d+(?:[.,]\d+)?)/.exec(text);
  if (range) {
    // "2-3 cloves": the midpoint, which the review screen shows for editing.
    const low = Number(range[1].replace(",", "."));
    const high = Number(range[2].replace(",", "."));
    return { value: (low + high) / 2, length: range[0].length };
  }
  const decimal = /^(\d+(?:[.,]\d+)?)/.exec(text);
  if (decimal) return { value: Number(decimal[1].replace(",", ".")), length: decimal[0].length };
  const word = /^(half an?|half|quarter|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen)\b/i.exec(text);
  if (word) {
    const key = word[1].toLowerCase();
    return { value: key.startsWith("half") ? 0.5 : NUMBER_WORDS[key], length: word[0].length };
  }
  return null;
}

function cleanName(name: string): string {
  return name
    .replace(/\([^)]*\)/g, " ")
    .replace(/^\s*(of|x)\s+/i, "")
    .replace(/,.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Deterministic parse of one ingredient line. Handles "200 g chicken breast",
 * "2 cups cooked rice", "1 1/2 tbsp olive oil", "½ cup milk", "3 eggs",
 * "two cloves garlic", "200g oats", "chicken breast 200 g" and
 * "Salt, to taste". Never guesses a unit it did not read: "3 eggs" is three
 * pieces, "rice" alone is one serving to be reviewed.
 */
export function parseIngredientLine(line: string): ParsedIngredientLine | null {
  const raw = line.trim();
  // Bullets, numbering and checkbox marks from notes apps.
  let text = raw.replace(/^(?:[-*•·▪◦]|\d+[.)]|\[[ xX]?\])\s+/, "").trim();
  if (!text || /^(ingredients?|method|instructions?|directions?|for the .*):?$/i.test(text)) return null;

  let amount = readAmount(text);
  let unit: AnyServingUnit | null = null;
  let name: string;

  if (amount) {
    text = text.slice(amount.length).trim();
    // "200g" — unit glued to the number.
    const glued = /^([a-zA-Z]+\.?)(?=\s|$)/.exec(text);
    if (glued && unitFor(glued[1])) {
      unit = unitFor(glued[1]);
      text = text.slice(glued[0].length).trim();
    }
    name = cleanName(text);
    // "half a cup" → the "a" after "half" is part of the amount phrase.
    name = name.replace(/^an?\s+/i, "");
    if (!unit) {
      const next = /^([a-zA-Z]+\.?)\s+/.exec(name);
      if (next && unitFor(next[1])) {
        unit = unitFor(next[1]);
        name = cleanName(name.slice(next[0].length));
      }
    }
  } else {
    // Trailing amount: "chicken breast 200 g", "Oats - 80g".
    const trailing = /^(.*?)[\s,:-]+(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)?\.?$/.exec(text);
    if (trailing && trailing[1].trim()) {
      const trailingUnit = trailing[3] ? unitFor(trailing[3]) : null;
      if (!trailing[3] || trailingUnit) {
        amount = { value: Number(trailing[2].replace(",", ".")), length: 0 };
        unit = trailingUnit;
        name = cleanName(trailing[1]);
      } else {
        name = cleanName(text);
      }
    } else {
      name = cleanName(text);
    }
  }

  if (!name) return null;
  if (!amount || !Number.isFinite(amount.value) || amount.value <= 0) {
    return { raw, quantity: 1, unit: null, name, status: "name_only" };
  }
  // A bare count ("3 eggs") is pieces.
  return { raw, quantity: round(amount.value, 3), unit: unit ?? "piece", name, status: "parsed" };
}

export function parseIngredientList(text: string, maxLines = 60): ParsedIngredientLine[] {
  return text
    .split(/\r?\n|;/)
    .slice(0, maxLines * 2)
    .map(parseIngredientLine)
    .filter((line): line is ParsedIngredientLine => line !== null)
    .slice(0, maxLines);
}

export function isRecipeUnit(unit: string): unit is AnyServingUnit {
  return isServingUnit(unit);
}
