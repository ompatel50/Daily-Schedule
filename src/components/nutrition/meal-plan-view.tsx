"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  BookOpen,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Plus,
  ShoppingCart,
  SkipForward,
  Trash2,
  Undo2,
} from "lucide-react";
import { toast } from "sonner";

import { FoodPicker } from "@/components/nutrition/food-picker";
import { EmptyState } from "@/components/shared/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SwipeRow } from "@/components/ui/swipe-row";
import { formatDay, shiftDay } from "@/lib/date";
import { MEAL_TYPE_META, MEAL_TYPES, type MealType } from "@/lib/enums";
import { availableUnits, UNIT_META } from "@/lib/logic/servings";
import { cn, formatNumber } from "@/lib/utils";
import { generateGroceryList } from "@/server/actions/grocery";
import {
  addPlannedMeal,
  deletePlannedMeal,
  markPlannedMealEaten,
  planFromTemplate,
  restorePlannedMeal,
  setPlannedMealSkipped,
} from "@/server/actions/meal-plan";
import type { FoodResultView } from "@/server/actions/food-search";
import type { PlanWeek, PlannedMealView } from "@/server/nutrition/plan-queries";

/**
 * The week's plan. Nothing here counts toward a day's totals until it is
 * marked eaten — that logs it, once, through the normal food log.
 */
export function MealPlanView({ week, today }: { week: PlanWeek; today: string }) {
  const router = useRouter();
  const [addFor, setAddFor] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();
  const end = week.days[week.days.length - 1];
  const plannedCount = week.meals.filter((meal) => meal.status !== "skipped").length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Button asChild variant="outline" size="icon-sm" aria-label="Previous week">
            <Link href={`/nutrition/plan?start=${shiftDay(week.start, -7)}`}>
              <ChevronLeft />
            </Link>
          </Button>
          <p className="tabular min-w-0 px-2 text-sm font-medium">
            {formatDay(week.start, "d MMM")} – {formatDay(end, "d MMM")}
          </p>
          <Button asChild variant="outline" size="icon-sm" aria-label="Next week">
            <Link href={`/nutrition/plan?start=${shiftDay(week.start, 7)}`}>
              <ChevronRight />
            </Link>
          </Button>
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={pending || plannedCount === 0}
          onClick={() =>
            startTransition(async () => {
              const result = await generateGroceryList({ fromDate: week.start, toDate: end });
              if (!result.ok) return void toast.error(result.error);
              router.push(`/nutrition/grocery?list=${result.data.id}`);
            })
          }
        >
          {pending ? <Loader2 className="animate-spin" /> : <ShoppingCart />} Grocery list for this week
        </Button>
      </div>

      {plannedCount === 0 && (
        <EmptyState
          icon={CalendarDays}
          title="Nothing planned this week"
          description="Add meals to any day — foods, your recipes or a saved meal. Planned meals don't count until you mark them eaten."
        />
      )}

      <ol className="space-y-3">
        {week.days.map((day) => {
          const meals = week.meals.filter((meal) => meal.date === day);
          const kcal = meals.filter((meal) => meal.status !== "skipped").reduce((sum, meal) => sum + meal.calories, 0);
          return (
            <li key={day} className={cn("rounded-xl border bg-card p-3", day === today && "border-primary/50")}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">
                  {formatDay(day, "EEEE d MMM")}
                  {day === today && <Badge variant="outline" className="ml-2 text-[10px]">Today</Badge>}
                </h3>
                <div className="flex items-center gap-2">
                  {kcal > 0 && <span className="tabular text-xs text-muted-foreground">{formatNumber(kcal)} kcal</span>}
                  <Button size="sm" variant="ghost" onClick={() => setAddFor(day)} aria-label={`Add to ${formatDay(day, "EEEE")}`}>
                    <Plus /> Add
                  </Button>
                </div>
              </div>
              {meals.length === 0 ? (
                <p className="text-xs text-muted-foreground">Nothing planned.</p>
              ) : (
                <div className="space-y-2">
                  {MEAL_TYPES.filter((type) => meals.some((meal) => meal.mealType === type)).map((type) => (
                    <div key={type}>
                      <p className="section-title mb-1">{MEAL_TYPE_META[type].label}</p>
                      <ul className="space-y-1.5">
                        {meals
                          .filter((meal) => meal.mealType === type)
                          .map((meal) => (
                            <li key={meal.id}>
                              <PlannedRow meal={meal} onChanged={() => router.refresh()} />
                            </li>
                          ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>

      {addFor && (
        <AddPlannedDialog
          date={addFor}
          week={week}
          onClose={() => setAddFor(null)}
          onAdded={() => router.refresh()}
        />
      )}
    </div>
  );
}

function quantityLabel(quantity: number, unit: string): string {
  const meta = unit in UNIT_META ? UNIT_META[unit as keyof typeof UNIT_META] : null;
  const label = meta ? (quantity === 1 ? meta.label : meta.plural) : unit;
  return `${formatNumber(quantity, 2)} ${label}`;
}

function PlannedRow({ meal, onChanged }: { meal: PlannedMealView; onChanged: () => void }) {
  const [pending, startTransition] = React.useTransition();
  const eaten = meal.status === "eaten";
  const skipped = meal.status === "skipped";

  const markEaten = () =>
    startTransition(async () => {
      const result = await markPlannedMealEaten(meal.id);
      if (!result.ok) return void toast.error(result.error);
      toast.success(result.data.duplicate ? "Already logged" : `Logged ${meal.name}`);
      onChanged();
    });

  const remove = () =>
    startTransition(async () => {
      const result = await deletePlannedMeal(meal.id);
      if (!result.ok) return void toast.error(result.error);
      const snapshot = result.data;
      onChanged();
      toast.success("Removed from the plan", {
        action: {
          label: "Undo",
          onClick: () => {
            void restorePlannedMeal(snapshot).then((restored) => {
              if (restored.ok) onChanged();
              else toast.error(restored.error);
            });
          },
        },
      });
    });

  const skip = (value: boolean) =>
    startTransition(async () => {
      const result = await setPlannedMealSkipped(meal.id, value);
      if (!result.ok) return void toast.error(result.error);
      onChanged();
    });

  return (
    <SwipeRow
      className="border"
      disabled={pending}
      leading={eaten ? undefined : { label: "Eaten", icon: Check, className: "bg-emerald-600", onTrigger: markEaten }}
      trailing={{ label: "Remove", icon: Trash2, className: "bg-destructive", onTrigger: remove }}
    >
      <div className="flex items-center gap-1 py-1 pl-3 pr-1">
        <div className="min-w-0 flex-1 py-1">
          <p className={cn("flex items-center gap-1.5 truncate text-sm", skipped && "text-muted-foreground line-through")}>
            {meal.isRecipe && <BookOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="Recipe" />}
            <span className="truncate">{meal.name}</span>
          </p>
          <p className="tabular truncate text-xs text-muted-foreground">
            {quantityLabel(meal.quantity, meal.unit)} · {formatNumber(meal.calories)} kcal · P {formatNumber(meal.protein, 1)}
            {eaten ? " · eaten" : skipped ? " · skipped" : ""}
          </p>
        </div>
        {eaten ? (
          <Badge variant="muted" className="shrink-0">
            <Check className="mr-1 h-3 w-3" /> Logged
          </Badge>
        ) : skipped ? (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => skip(false)}>
            <Undo2 /> Unskip
          </Button>
        ) : (
          <>
            <Button size="sm" variant="secondary" disabled={pending} onClick={markEaten} aria-label={`Mark ${meal.name} eaten`}>
              {pending ? <Loader2 className="animate-spin" /> : <Check />} Eaten
            </Button>
            <Button size="icon-sm" variant="ghost" className="touch-target" disabled={pending} onClick={() => skip(true)} aria-label={`Skip ${meal.name}`}>
              <SkipForward />
            </Button>
          </>
        )}
        <Button size="icon-sm" variant="ghost" className="touch-target" disabled={pending} onClick={remove} aria-label={`Remove ${meal.name} from the plan`}>
          <Trash2 />
        </Button>
      </div>
    </SwipeRow>
  );
}

function AddPlannedDialog({
  date,
  week,
  onClose,
  onAdded,
}: {
  date: string;
  week: PlanWeek;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [mealType, setMealType] = React.useState<MealType>("dinner");
  const [food, setFood] = React.useState<FoodResultView | null>(null);
  const [quantity, setQuantity] = React.useState("1");
  const [unit, setUnit] = React.useState("serving");
  const [pending, startTransition] = React.useTransition();

  const units = food ? availableUnits(food) : [];
  const pick = (next: FoodResultView) => {
    setFood(next);
    const units = availableUnits(next);
    setUnit(units.includes("serving") ? "serving" : (units[0] ?? "g"));
    setQuantity(units.includes("serving") ? "1" : "100");
  };

  const save = () =>
    startTransition(async () => {
      if (!food) return;
      const result = await addPlannedMeal({
        date,
        mealType,
        foodItemId: food.id ?? undefined,
        provider: food.id ? undefined : food.provider,
        externalId: food.id ? undefined : (food.externalId ?? undefined),
        quantity: Number(quantity),
        unit,
      });
      if (!result.ok) return void toast.error(result.error);
      toast.success(`Planned ${food.name}`);
      setFood(null);
      onAdded();
    });

  const applyTemplate = (templateId: string) =>
    startTransition(async () => {
      const result = await planFromTemplate({ templateId, date, mealType });
      if (!result.ok) return void toast.error(result.error);
      toast.success(`Planned ${result.data.added} items`);
      onAdded();
      onClose();
    });

  const quantityValid = Number(quantity) > 0;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Plan for {formatDay(date, "EEEE d MMM")}</DialogTitle>
          <DialogDescription>Planned meals don&apos;t count until you mark them eaten.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="plan-meal">Meal</Label>
            <Select value={mealType} onValueChange={(value) => setMealType(value as MealType)}>
              <SelectTrigger id="plan-meal">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MEAL_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {MEAL_TYPE_META[type].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {food ? (
            <div className="space-y-3 rounded-lg border p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{food.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {formatNumber(food.calories)} kcal · {food.basisLabel}
                  </p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setFood(null)}>
                  Change
                </Button>
              </div>
              <div className="flex gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor="plan-qty">Amount</Label>
                  <Input
                    id="plan-qty"
                    type="number"
                    min="0"
                    step="any"
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor="plan-unit">Unit</Label>
                  <Select value={unit} onValueChange={setUnit}>
                    <SelectTrigger id="plan-unit">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {units.map((option) => (
                        <SelectItem key={option} value={option}>
                          {UNIT_META[option].plural}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>
          ) : (
            <>
              {week.recipes.length > 0 && (
                <div>
                  <p className="section-title mb-1.5">Your recipes</p>
                  <div className="flex flex-wrap gap-1.5">
                    {week.recipes.slice(0, 12).map((recipe) => (
                      <button
                        key={recipe.id ?? recipe.name}
                        type="button"
                        className="min-h-11 max-w-full truncate rounded-full border px-3 text-sm hover:bg-accent/40"
                        onClick={() => pick(recipe)}
                      >
                        {recipe.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {week.templates.length > 0 && (
                <div>
                  <p className="section-title mb-1.5">Saved meals</p>
                  <div className="flex flex-wrap gap-1.5">
                    {week.templates.slice(0, 10).map((template) => (
                      <button
                        key={template.id}
                        type="button"
                        disabled={pending}
                        className="min-h-11 max-w-full truncate rounded-full border px-3 text-sm hover:bg-accent/40"
                        onClick={() => applyTemplate(template.id)}
                      >
                        {template.name} <span className="text-muted-foreground">· {template.items}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <FoodPicker date={date} onPick={pick} />
            </>
          )}
        </div>

        <DialogFooter>
          <Button onClick={save} disabled={!food || !quantityValid || pending}>
            {pending ? <Loader2 className="animate-spin" /> : <Plus />} Add to plan
          </Button>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
