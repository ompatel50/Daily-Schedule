import type { GroceryOp } from "@/lib/logic/grocery";

/**
 * The grocery list's offline copy. The app writes a snapshot of the lists to
 * localStorage every time the grocery page renders online; the service
 * worker's offline page (public/offline.js) renders that snapshot and queues
 * check-offs in the outbox; the app flushes the outbox through
 * `applyGroceryOps` once it is back online. public/offline.js reads and
 * writes exactly this format — change the two together.
 */

export const GROCERY_CACHE_KEY = "pos:grocery-cache:v1";
export const GROCERY_OUTBOX_KEY = "pos:grocery-outbox:v1";
const MAX_OUTBOX = 500;

export interface CachedGroceryItem {
  id: string;
  name: string;
  quantityLabel: string;
  /** The aisle, shown as the group heading offline. */
  categoryLabel: string;
  checked: boolean;
  haveIt: boolean;
  updatedAt: string;
}

export interface CachedGroceryList {
  id: string;
  name: string;
  items: CachedGroceryItem[];
}

export interface GroceryCache {
  lists: CachedGroceryList[];
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked (private mode): the list still works online.
  }
}

export function readGroceryCache(): GroceryCache {
  const cache = read<GroceryCache>(GROCERY_CACHE_KEY, { lists: [] });
  return Array.isArray(cache?.lists) ? cache : { lists: [] };
}

export function writeGroceryCache(cache: GroceryCache) {
  write(GROCERY_CACHE_KEY, cache);
}

export function readOutbox(): GroceryOp[] {
  const outbox = read<unknown>(GROCERY_OUTBOX_KEY, []);
  if (!Array.isArray(outbox)) return [];
  return outbox.filter(
    (op): op is GroceryOp =>
      typeof op === "object" &&
      op !== null &&
      typeof (op as GroceryOp).listId === "string" &&
      typeof (op as GroceryOp).itemId === "string" &&
      ((op as GroceryOp).field === "checked" || (op as GroceryOp).field === "haveIt") &&
      typeof (op as GroceryOp).value === "boolean",
  );
}

export function queueOp(op: GroceryOp) {
  const outbox = [...readOutbox(), op].slice(-MAX_OUTBOX);
  write(GROCERY_OUTBOX_KEY, outbox);
}

/** Drop the ops that were sent; keep any queued meanwhile. */
export function clearSentOps(sent: GroceryOp[]) {
  const sentKeys = new Set(sent.map(opKey));
  write(
    GROCERY_OUTBOX_KEY,
    readOutbox().filter((op) => !sentKeys.has(opKey(op))),
  );
}

function opKey(op: GroceryOp): string {
  return `${op.itemId}|${op.field}|${op.value}|${String(op.at)}`;
}

/**
 * Overlay queued ops on server items, so a change made offline still shows
 * while it waits to sync (and after a reload before it has).
 */
export function overlayOutbox<T extends { id: string; checked: boolean; haveIt: boolean }>(
  items: T[],
  outbox: GroceryOp[],
): T[] {
  if (outbox.length === 0) return items;
  const latest = new Map<string, GroceryOp>();
  for (const op of outbox) latest.set(`${op.itemId}|${op.field}`, op);
  return items.map((item) => {
    const checked = latest.get(`${item.id}|checked`);
    const haveIt = latest.get(`${item.id}|haveIt`);
    if (!checked && !haveIt) return item;
    return { ...item, checked: checked ? checked.value : item.checked, haveIt: haveIt ? haveIt.value : item.haveIt };
  });
}
