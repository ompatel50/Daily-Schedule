"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronRight, Plus } from "lucide-react";

import { LogFoodDialog } from "@/components/nutrition/food-search";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/utils";
import type { FoodResultView } from "@/server/actions/food-search";
import type { RecipeSummary } from "@/server/nutrition/plan-queries";

export function RecipeList({ recipes, today }: { recipes: RecipeSummary[]; today: string }) {
  const [logging, setLogging] = React.useState<FoodResultView | null>(null);
  return (
    <>
      <ul className="space-y-2">
        {recipes.map((recipe) => (
          <li key={recipe.id} className="flex items-center gap-2 rounded-xl border bg-card pr-2">
            <Link href={`/nutrition/recipes/${recipe.id}`} className="flex min-h-14 min-w-0 flex-1 items-center gap-2 px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{recipe.name}</span>
                <span className="tabular block truncate text-xs text-muted-foreground">
                  {formatNumber(recipe.perServing.calories)} kcal · P {formatNumber(recipe.perServing.protein, 1)} per serving ·{" "}
                  {formatNumber(recipe.servings, 2)} servings · {recipe.ingredientCount} ingredients
                  {recipe.cookedWeightG ? " · by weight" : ""}
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
            </Link>
            <Button size="sm" variant="secondary" onClick={() => setLogging(recipe.food)} aria-label={`Log ${recipe.name}`}>
              <Plus /> Log
            </Button>
          </li>
        ))}
      </ul>
      <LogFoodDialog food={logging} date={today} defaultMealType="dinner" onClose={() => setLogging(null)} />
    </>
  );
}
