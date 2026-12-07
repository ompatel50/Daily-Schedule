"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, Loader2, Plus, Sparkles, Target } from "lucide-react";
import { toast } from "sonner";

import { SectionCard } from "@/components/shared/section-card";
import { Button } from "@/components/ui/button";
import type { MealType } from "@/lib/enums";
import { suggestionIdempotencyKey } from "@/lib/logic/meal-suggestions";
import { cn, formatNumber } from "@/lib/utils";
import { copyMealFrom, logFood } from "@/server/actions/nutrition";
import type { MealHelpersView } from "@/server/nutrition/meal-helpers";

function useOneTap() {
  const router = useRouter();
  const [pending, setPending] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<Set<string>>(new Set());
  const [, startTransition] = React.useTransition();

  function run(id: string, action: () => Promise<{ ok: true; message: string } | { ok: false; error: string }>) {
    if (pending) return;
    setPending(id);
    startTransition(async () => {
      const result = await action().catch(() => ({ ok: false as const, error: "Couldn't save that — check your connection." }));
      setPending(null);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setDone((current) => new Set(current).add(id));
      toast.success(result.message);
      router.refresh();
    });
  }
  return { pending, done, run };
}

function logSuggestion(
  date: string,
  mealType: MealType,
  food: { foodItemId: string; name: string; quantity: number; unit: string },
  key: string,
) {
  return async () => {
    const result = await logFood({
      date,
      mealType,
      foodItemId: food.foodItemId,
      quantity: food.quantity,
      unit: food.unit,
      idempotencyKey: key,
    });
    if (!result.ok) return { ok: false as const, error: result.error };
    return {
      ok: true as const,
      message: result.data.duplicate ? `${food.name} is already logged` : `Logged ${food.name}`,
    };
  };
}

function portion(quantity: number, unit: string): string {
  const amount = formatNumber(quantity, quantity % 1 === 0 ? 0 : 2);
  if (unit === "serving") return quantity === 1 ? "1 serving" : `${amount} servings`;
  return `${amount} ${unit}`;
}

/**
 * Same as yesterday + "you usually have…" for each meal slot. Plain counts
 * from the user's own history; every button is idempotent per (food or source
 * entry, meal, day), so a double tap never double-logs.
 */
export function MealHelpersCard({ view }: { view: MealHelpersView }) {
  const { pending, done, run } = useOneTap();
  const useful = view.slots.filter((slot) => slot.copySource || slot.suggestions.length > 0);
  const [chosen, setChosen] = React.useState<MealType>(view.currentMealType);
  // One meal at a time keeps the card short on a phone; the current meal
  // (by time of day) is open first, the others are one tap away.
  const slot = useful.find((candidate) => candidate.mealType === chosen) ?? useful[0];

  return (
    <SectionCard
      title="Quick log"
      icon={Sparkles}
      accent="text-domain-nutrition"
      description="From your own history — what you usually have, and yesterday's meals"
    >
      {!slot ? (
        <p className="text-sm text-muted-foreground">
          {view.hasHistory
            ? "Nothing to repeat yet — foods you log twice or more show up here."
            : "Log a few meals and your regulars will show up here for one-tap logging."}
        </p>
      ) : (
        <div className="space-y-3" data-meal-slot={slot.mealType}>
          {useful.length > 1 && (
            <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1" role="group" aria-label="Meal">
              {useful.map((candidate) => (
                <Button
                  key={candidate.mealType}
                  size="sm"
                  variant={candidate.mealType === slot.mealType ? "default" : "ghost"}
                  className="h-11 shrink-0 rounded-full px-4 md:h-8"
                  aria-pressed={candidate.mealType === slot.mealType}
                  onClick={() => setChosen(candidate.mealType)}
                >
                  {candidate.label}
                </Button>
              ))}
            </div>
          )}

          {slot.copySource && (() => {
            const copyId = `copy-${slot.mealType}`;
            const source = slot.copySource;
            return (
              <Button
                variant="outline"
                className="h-auto min-h-11 w-full justify-between gap-2 whitespace-normal py-2 text-left md:min-h-9"
                disabled={pending !== null || done.has(copyId)}
                onClick={() =>
                  run(copyId, async () => {
                    const result = await copyMealFrom({ fromDate: source.date, toDate: view.date, mealType: slot.mealType });
                    if (!result.ok) return { ok: false, error: result.error };
                    return {
                      ok: true,
                      message:
                        result.data.added === 0
                          ? "Already copied"
                          : `Copied ${result.data.added} ${result.data.added === 1 ? "item" : "items"} from ${source.label}`,
                    };
                  })
                }
                aria-label={`Copy ${slot.label.toLowerCase()} from ${source.label} (${source.entryCount} items, ${source.calories} kcal)`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {pending === copyId ? <Loader2 className="animate-spin" /> : done.has(copyId) ? <Check /> : <Copy />}
                  <span className="min-w-0">Same {slot.label.toLowerCase()} as {source.label}</span>
                </span>
                <span className="tabular shrink-0 text-xs text-muted-foreground">
                  {source.entryCount} {source.entryCount === 1 ? "item" : "items"} · {formatNumber(source.calories)} kcal
                </span>
              </Button>
            );
          })()}

          {slot.suggestions.length > 0 && (
            <ul className="grid gap-2 sm:grid-cols-2">
              {slot.suggestions.map((food) => {
                const id = `${slot.mealType}-${food.foodItemId}`;
                const key = suggestionIdempotencyKey(food.foodItemId, slot.mealType, view.date);
                return (
                  <li key={id} className="min-w-0">
                    <Button
                      variant="secondary"
                      className={cn("h-auto min-h-11 w-full justify-start gap-2 whitespace-normal py-1.5 text-left md:min-h-9")}
                      disabled={pending !== null || done.has(id)}
                      onClick={() => run(id, logSuggestion(view.date, slot.mealType, food, key))}
                      title={food.reason}
                      aria-label={`Log ${food.name}, ${portion(food.quantity, food.unit)}, ${formatNumber(food.calories)} kcal, to ${slot.label}. ${food.reason}`}
                    >
                      {pending === id ? <Loader2 className="animate-spin" /> : done.has(id) ? <Check /> : <Plus />}
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{food.name}</span>
                        <span className="block text-xs text-muted-foreground">
                          {portion(food.quantity, food.unit)} · {formatNumber(food.calories)} kcal
                        </span>
                      </span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </SectionCard>
  );
}

const MACRO_LABELS = { calories: "Calories", protein: "Protein", carbs: "Carbs", fat: "Fat" } as const;
const MACRO_UNITS = { calories: "kcal", protein: "g", carbs: "g", fat: "g" } as const;

/**
 * What is left today against the user's targets, and which of their own
 * foods and recipes fill the gap without overshooting it (src/lib/logic/
 * macro-fit.ts). One tap logs the suggested portion to the current meal.
 */
export function RemainingMacrosCard({ view }: { view: MealHelpersView }) {
  const { pending, done, run } = useOneTap();
  const targeted = view.remaining.filter((row) => row.target !== null);

  return (
    <SectionCard
      title="What's left today"
      icon={Target}
      accent="text-domain-nutrition"
      description={targeted.length > 0 ? "Against your nutrition targets" : undefined}
    >
      {targeted.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Set calorie or macro targets in Goals to see what&apos;s left and what fits.
        </p>
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {targeted.map((row) => {
              const over = (row.remaining ?? 0) < 0;
              return (
                <div key={row.key} className="rounded-lg bg-muted/50 px-3 py-2">
                  <dt className="text-xs text-muted-foreground">{MACRO_LABELS[row.key]}</dt>
                  <dd className={cn("tabular text-sm font-semibold", over && "text-amber-600 dark:text-amber-400")}>
                    {over ? "+" : ""}
                    {formatNumber(Math.abs(row.remaining ?? 0))} {MACRO_UNITS[row.key]}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">{over ? "over" : "left"}</span>
                  </dd>
                </div>
              );
            })}
          </dl>

          {view.fits.status === "met" && <p className="text-sm text-muted-foreground">{view.fits.message}</p>}
          {view.fits.status === "ok" &&
            (view.fits.suggestions.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {view.hasHistory
                  ? "None of your usual foods fit what's left without going over."
                  : "Log some meals first — suggestions come from foods you've eaten before."}
              </p>
            ) : (
              <ul className="space-y-2">
                {view.fits.suggestions.map((fit) => {
                  const id = `fit-${fit.foodItemId}`;
                  const key = `fit:${view.date}:${view.currentMealType}:${fit.foodItemId}`.slice(0, 80);
                  return (
                    <li key={fit.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">
                          {fit.name}
                          {fit.kind === "recipe" && <span className="ml-1.5 text-xs font-normal text-muted-foreground">recipe</span>}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {portion(fit.quantity, fit.unit)} · {formatNumber(fit.macros.calories)} kcal · P {formatNumber(fit.macros.protein)} · C{" "}
                          {formatNumber(fit.macros.carbs)} · F {formatNumber(fit.macros.fat)}
                        </p>
                        <p className="text-xs text-domain-nutrition">{fit.reason}</p>
                      </div>
                      <Button
                        size="icon"
                        variant="outline"
                        className="shrink-0"
                        disabled={pending !== null || done.has(id)}
                        onClick={() =>
                          run(
                            id,
                            logSuggestion(
                              view.date,
                              view.currentMealType,
                              { foodItemId: fit.foodItemId, name: fit.name, quantity: fit.quantity, unit: fit.unit },
                              key,
                            ),
                          )
                        }
                        aria-label={`Log ${fit.name}, ${portion(fit.quantity, fit.unit)}`}
                      >
                        {pending === id ? <Loader2 className="animate-spin" /> : done.has(id) ? <Check /> : <Plus />}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            ))}
        </div>
      )}
    </SectionCard>
  );
}
