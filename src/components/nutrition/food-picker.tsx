"use client";

import * as React from "react";
import { AlertTriangle, Loader2, RefreshCw, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BarcodeScannerButton } from "@/components/nutrition/barcode-scanner";
import { formatNumber } from "@/lib/utils";
import { searchFoodsAction, type FoodResultView } from "@/server/actions/food-search";

const MIN_QUERY = 2;
const DEBOUNCE_MS = 220;

/**
 * Pick a food — search or scan — without logging it. The recipe editor and
 * the meal plan use this; the Nutrition page's own search logs directly.
 * Same search action and same scanner as logging, so the same foods appear.
 */
export function FoodPicker({
  onPick,
  date,
  placeholder = "Search foods or scan a barcode…",
  autoFocus,
  excludeFoodId,
}: {
  onPick: (food: FoodResultView) => void;
  date: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Hide this food (a recipe's own food, when editing it). */
  excludeFoodId?: string | null;
}) {
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<FoodResultView[]>([]);
  const [searching, setSearching] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const term = query.trim();
  const active = term.length >= MIN_QUERY;

  React.useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const handle = setTimeout(async () => {
      setSearching(true);
      setFailed(false);
      try {
        const response = await searchFoodsAction(term, { localOnly: !navigator.onLine });
        if (!cancelled) setResults(response.results);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [term, active, attempt]);

  const shown = active ? results.filter((food) => !excludeFoodId || food.id !== excludeFoodId) : [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-0 flex-1 basis-48">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder}
            className="pl-9"
            aria-label="Search foods"
            autoFocus={autoFocus}
          />
          {searching && (
            <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
          )}
        </div>
        <BarcodeScannerButton onFound={onPick} date={date} defaultMealType="dinner" />
      </div>

      {active && failed && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" aria-hidden />
          <span className="min-w-0 flex-1">That search could not be completed.</span>
          <Button size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
            <RefreshCw /> Retry
          </Button>
        </div>
      )}

      {active && !failed && shown.length === 0 && !searching && (
        <p className="rounded-lg border border-dashed px-4 py-4 text-center text-sm text-muted-foreground">
          No matches for “{term}”. Add it as a custom food on the Nutrition page first.
        </p>
      )}

      {shown.length > 0 && (
        <ul className="max-h-72 space-y-1 overflow-y-auto overscroll-contain" aria-label="Search results">
          {shown.map((food) => (
            <li key={food.id ?? `${food.provider}:${food.externalId}`}>
              <button
                type="button"
                onClick={() => {
                  onPick(food);
                  setQuery("");
                  setResults([]);
                }}
                className="flex min-h-11 w-full flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors hover:bg-accent/40"
              >
                <span className="w-full truncate text-sm font-medium">{food.name}</span>
                <span className="tabular w-full truncate text-xs text-muted-foreground">
                  {formatNumber(food.calories)} kcal · P {formatNumber(food.protein, 1)} · {food.basisLabel}
                  {food.brand ? ` · ${food.brand}` : ""} · {food.sourceLabel}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
