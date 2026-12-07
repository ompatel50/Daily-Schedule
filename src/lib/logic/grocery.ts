import { isServingUnit, UNIT_META } from "@/lib/logic/servings";

/**
 * The grocery list — pure. Planned meals in a date range are expanded
 * (recipes into their ingredients, scaled by planned servings), then merged
 * per food into one line in the most sensible unit:
 *
 *   mass units (g, kg, oz, lb)          → grams, shown as g or kg
 *   anything convertible to grams       → grams (a "serving" of a food with a
 *                                         known serving weight is grams)
 *   volume units (ml, l, cup, tbsp, tsp)→ millilitres, shown as ml or l
 *   counts and portions                 → kept in their own unit
 *
 * One food in two families (200 g + 2 pieces of a food with no piece weight)
 * stays two lines: adding grams to pieces would be inventing a weight. Lines
 * are grouped into supermarket aisles from the food's category.
 */

export type QuantityFamily = "mass" | "volume" | `count:${string}`;

export interface GrocerySource {
  foodItemId: string;
  name: string;
  quantity: number;
  unit: string;
  /** Grams for this amount when the food makes that conversion honest. */
  grams: number | null;
  category: string;
  barcode: string | null;
  /** Which planned meal / recipe this came from — shown as "for: …". */
  from: string;
}

export interface GroceryLine {
  /** Stable merge key: food + family. Used to keep check marks on regenerate. */
  key: string;
  foodItemId: string;
  name: string;
  family: QuantityFamily;
  /** In grams, millilitres or the count unit. */
  amount: number;
  quantityLabel: string;
  category: string;
  aisle: string;
  barcode: string | null;
  from: string[];
}

export const AISLES = [
  "Produce",
  "Meat & fish",
  "Dairy & eggs",
  "Bakery & grains",
  "Pantry",
  "Oils & condiments",
  "Frozen & prepared",
  "Snacks",
  "Drinks",
  "Supplements",
  "Other",
] as const;
export type Aisle = (typeof AISLES)[number];

const CATEGORY_AISLE: Record<string, Aisle> = {
  vegetable: "Produce",
  fruit: "Produce",
  protein: "Meat & fish",
  dairy: "Dairy & eggs",
  grain: "Bakery & grains",
  fat: "Oils & condiments",
  prepared: "Frozen & prepared",
  snack: "Snacks",
  beverage: "Drinks",
  supplement: "Supplements",
  other: "Other",
  manual: "Other",
};

export function aisleFor(category: string | null | undefined): Aisle {
  return CATEGORY_AISLE[category ?? "other"] ?? "Other";
}

function round(value: number, places: number): number {
  const factor = Math.pow(10, places);
  return Math.round(value * factor) / factor;
}

export function familyOf(source: Pick<GrocerySource, "unit" | "grams">): { family: QuantityFamily; amount: number } | null {
  const unit = source.unit;
  if (!isServingUnit(unit)) return null;
  const meta = UNIT_META[unit];
  if (meta.dimension === "mass" && meta.grams) return { family: "mass", amount: 0 };
  if (source.grams !== null && source.grams > 0) return { family: "mass", amount: source.grams };
  if (meta.dimension === "volume" && meta.millilitres) return { family: "volume", amount: 0 };
  return { family: `count:${unit}`, amount: 0 };
}

function amountIn(source: GrocerySource, family: QuantityFamily): number {
  const unit = source.unit as keyof typeof UNIT_META;
  const meta = UNIT_META[unit];
  if (family === "mass") return meta.grams ? source.quantity * meta.grams : (source.grams ?? 0);
  if (family === "volume") return source.quantity * (meta.millilitres ?? 0);
  return source.quantity;
}

function trimNumber(value: number): string {
  if (value >= 100) return String(Math.round(value));
  if (value >= 10) return String(round(value, 1)).replace(/\.0$/, "");
  return String(round(value, 2));
}

/** "1.2 kg", "350 g", "1.5 l", "250 ml", "3 pieces", "2 servings". */
export function formatQuantity(family: QuantityFamily, amount: number): string {
  if (family === "mass") {
    // Round up to the gram a scale shows; kilos past a kilo.
    return amount >= 1000 ? `${trimNumber(amount / 1000)} kg` : `${Math.ceil(amount)} g`;
  }
  if (family === "volume") {
    return amount >= 1000 ? `${trimNumber(amount / 1000)} l` : `${Math.ceil(amount)} ml`;
  }
  const unit = family.slice("count:".length);
  const meta = isServingUnit(unit) ? UNIT_META[unit] : null;
  const label = meta ? (amount === 1 ? meta.label : meta.plural) : unit;
  return `${trimNumber(amount)} ${label}`;
}

export function aggregateGrocery(sources: GrocerySource[]): GroceryLine[] {
  const lines = new Map<string, GroceryLine>();
  for (const source of sources) {
    if (!Number.isFinite(source.quantity) || source.quantity <= 0) continue;
    const resolved = familyOf(source);
    if (!resolved) continue;
    const key = `${source.foodItemId}|${resolved.family}`;
    const amount = amountIn(source, resolved.family);
    const existing = lines.get(key);
    if (existing) {
      existing.amount += amount;
      if (!existing.from.includes(source.from)) existing.from.push(source.from);
      if (!existing.barcode && source.barcode) existing.barcode = source.barcode;
    } else {
      lines.set(key, {
        key,
        foodItemId: source.foodItemId,
        name: source.name,
        family: resolved.family,
        amount,
        quantityLabel: "",
        category: source.category,
        aisle: aisleFor(source.category),
        barcode: source.barcode,
        from: [source.from],
      });
    }
  }
  const out = [...lines.values()].map((line) => ({
    ...line,
    amount: round(line.amount, 2),
    quantityLabel: formatQuantity(line.family, line.amount),
  }));
  return out.sort(
    (a, b) => AISLES.indexOf(a.aisle as Aisle) - AISLES.indexOf(b.aisle as Aisle) || a.name.localeCompare(b.name),
  );
}

/** Scale a recipe's ingredients to the servings planned. */
export function scaleFactor(plannedServings: number, recipeServings: number): number {
  if (!Number.isFinite(plannedServings) || plannedServings <= 0) return 0;
  if (!Number.isFinite(recipeServings) || recipeServings <= 0) return plannedServings;
  return plannedServings / recipeServings;
}

export interface GroupedAisle<T> {
  aisle: string;
  items: T[];
}

export function groupByAisle<T extends { aisle?: string; category: string }>(items: T[]): GroupedAisle<T>[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const aisle = item.aisle ?? aisleFor(item.category);
    const list = groups.get(aisle) ?? [];
    list.push(item);
    groups.set(aisle, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => {
      const ia = AISLES.indexOf(a as Aisle);
      const ib = AISLES.indexOf(b as Aisle);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    })
    .map(([aisle, items]) => ({ aisle, items }));
}

// --- regenerate & offline sync -------------------------------------------------

export interface StoredItemState {
  key: string;
  checked: boolean;
  haveIt: boolean;
}

/**
 * Regenerating a list from the plan must not lose what was already ticked
 * off in the shop: carry `checked` / `haveIt` across by merge key. A line
 * whose amount grew since it was ticked is UN-ticked — the extra still has
 * to be bought.
 */
export function carryOverState<T extends { key: string; amount: number }>(
  generated: T[],
  previous: Array<StoredItemState & { amount: number | null }>,
): Array<T & { checked: boolean; haveIt: boolean }> {
  const byKey = new Map(previous.map((item) => [item.key, item]));
  return generated.map((line) => {
    const before = byKey.get(line.key);
    if (!before) return { ...line, checked: false, haveIt: false };
    const grew = before.amount !== null && line.amount > before.amount + 1e-6;
    return { ...line, checked: grew ? false : before.checked, haveIt: before.haveIt };
  });
}

/** One queued offline change, as public/offline.js and the app both write it. */
export interface GroceryOp {
  listId: string;
  itemId: string;
  field: "checked" | "haveIt";
  value: boolean;
  /**
   * When the change was made on the device: epoch ms or an ISO string
   * (public/offline.js writes ISO). Normalised by `opTime`.
   */
  at: number | string;
}

export function opTime(at: number | string): number {
  const value = typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Apply queued offline changes with last-write-wins per (item, field): a
 * change made on the phone at 18:02 while offline must not undo a change
 * made on another device at 18:05 that the server already has. Ops for
 * unknown items are dropped (the item was removed meanwhile).
 */
export function resolveOps(
  items: Array<{ id: string; listId: string; updatedAt: Date | number }>,
  ops: GroceryOp[],
): Array<{ itemId: string; field: "checked" | "haveIt"; value: boolean }> {
  const known = new Map(items.map((item) => [item.id, item]));
  const latest = new Map<string, GroceryOp>();
  for (const op of ops) {
    const item = known.get(op.itemId);
    if (!item || item.listId !== op.listId) continue;
    const updated = typeof item.updatedAt === "number" ? item.updatedAt : item.updatedAt.getTime();
    const at = opTime(op.at);
    if (at < updated) continue;
    const key = `${op.itemId}|${op.field}`;
    const current = latest.get(key);
    if (!current || at >= opTime(current.at)) latest.set(key, op);
  }
  return [...latest.values()].map((op) => ({ itemId: op.itemId, field: op.field, value: op.value }));
}

/** Normalise a scanned barcode for matching (strip spaces; UPC-A ↔ EAN-13). */
export function barcodeMatches(listBarcode: string | null, scanned: string): boolean {
  if (!listBarcode) return false;
  const clean = (code: string) => code.replace(/\D/g, "").replace(/^0+/, "");
  return clean(listBarcode) !== "" && clean(listBarcode) === clean(scanned);
}
