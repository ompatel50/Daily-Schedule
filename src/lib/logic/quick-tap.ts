/**
 * Water and caffeine quick-tap: the presets, their parsing, and the day's
 * totals. Pure.
 *
 * There is no parallel water table. A tap writes one row of the existing
 * `hydration_ml` / `caffeine_mg` HealthMetric types, in the manual source
 * group (source "manual", no sourceApp), so taps add up with each other and
 * with a manual daily entry, and Apple Health imports (their own source
 * group) are never double-counted: aggregateDay takes the max across groups.
 * Each tap's fingerprint is `tap|<idempotencyKey>`, so a double tap or a
 * retried request writes the row once.
 */

export type QuickTapKind = "water" | "caffeine";

export const QUICK_TAP_METRIC: Record<QuickTapKind, "hydration_ml" | "caffeine_mg"> = {
  water: "hydration_ml",
  caffeine: "caffeine_mg",
};

export interface QuickTapPreset {
  label: string;
  /** ml for water, mg for caffeine. */
  amount: number;
}

export interface QuickTapPresets {
  water: QuickTapPreset[];
  caffeine: QuickTapPreset[];
  /** Caffeine logged at or after this local minute counts as "late". */
  lateCaffeineMinute: number;
}

/** Typical caffeine per serving (USDA / product averages); editable in the UI. */
export const DEFAULT_QUICK_TAP_PRESETS: QuickTapPresets = {
  water: [
    { label: "+250 ml", amount: 250 },
    { label: "+500 ml", amount: 500 },
  ],
  caffeine: [
    { label: "Espresso", amount: 63 },
    { label: "Coffee", amount: 95 },
    { label: "Energy drink", amount: 80 },
  ],
  lateCaffeineMinute: 14 * 60,
};

export const MAX_PRESETS_PER_KIND = 6;
export const QUICK_TAP_LIMITS: Record<QuickTapKind, { min: number; max: number }> = {
  water: { min: 1, max: 3000 },
  caffeine: { min: 1, max: 1000 },
};

export function quickTapFingerprint(idempotencyKey: string): string {
  return `tap|${idempotencyKey}`;
}

export function isQuickTapFingerprint(fingerprint: string | null | undefined): boolean {
  return typeof fingerprint === "string" && fingerprint.startsWith("tap|");
}

function cleanPresets(value: unknown, kind: QuickTapKind): QuickTapPreset[] | null {
  if (!Array.isArray(value)) return null;
  const { min, max } = QUICK_TAP_LIMITS[kind];
  const out: QuickTapPreset[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { label, amount } = item as Record<string, unknown>;
    if (typeof label !== "string" || typeof amount !== "number" || !Number.isFinite(amount)) continue;
    const trimmed = label.trim().slice(0, 24);
    if (!trimmed || amount < min || amount > max) continue;
    out.push({ label: trimmed, amount: Math.round(amount) });
    if (out.length >= MAX_PRESETS_PER_KIND) break;
  }
  return out.length > 0 ? out : null;
}

/**
 * The stored column is a JSON string written by saveQuickTapPresets. Anything
 * unreadable falls back to the defaults per kind, never throws: a corrupt
 * preference must not take the Today page down.
 */
export function parseQuickTapPresets(stored: string | null | undefined): QuickTapPresets {
  if (!stored) return DEFAULT_QUICK_TAP_PRESETS;
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return DEFAULT_QUICK_TAP_PRESETS;
  }
  if (!raw || typeof raw !== "object") return DEFAULT_QUICK_TAP_PRESETS;
  const record = raw as Record<string, unknown>;
  const late = record.lateCaffeineMinute;
  return {
    water: cleanPresets(record.water, "water") ?? DEFAULT_QUICK_TAP_PRESETS.water,
    caffeine: cleanPresets(record.caffeine, "caffeine") ?? DEFAULT_QUICK_TAP_PRESETS.caffeine,
    lateCaffeineMinute:
      typeof late === "number" && Number.isInteger(late) && late >= 0 && late < 1440
        ? late
        : DEFAULT_QUICK_TAP_PRESETS.lateCaffeineMinute,
  };
}

export interface CaffeineTap {
  amount: number;
  /** Local wall-clock minute of the tap; null when unknown. */
  minute: number | null;
}

export interface CaffeineDay {
  total: number;
  late: number;
  /** A neutral, factual note when anything was logged late; else null. */
  note: string | null;
}

export function formatMinute(minute: number): string {
  const hours = Math.floor(minute / 60);
  const mins = minute % 60;
  const suffix = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return mins === 0 ? `${hour12} ${suffix}` : `${hour12}:${String(mins).padStart(2, "0")} ${suffix}`;
}

export function summarizeCaffeine(taps: CaffeineTap[], lateCaffeineMinute: number): CaffeineDay {
  let total = 0;
  let late = 0;
  for (const tap of taps) {
    total += tap.amount;
    if (tap.minute !== null && tap.minute >= lateCaffeineMinute) late += tap.amount;
  }
  return {
    total: Math.round(total),
    late: Math.round(late),
    note:
      late > 0
        ? `${Math.round(late)} mg after ${formatMinute(lateCaffeineMinute)}. Caffeine's half-life is around 5 hours, so some of it may still be active at bedtime.`
        : null,
  };
}
