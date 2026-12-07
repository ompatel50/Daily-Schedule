import type { Metadata } from "next";
import Link from "next/link";
import { BookOpen, Plus } from "lucide-react";

import { NutritionSubnav } from "@/components/nutrition/nutrition-subnav";
import { RecipeList } from "@/components/nutrition/recipe-list";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { getRecipes } from "@/server/nutrition/plan-queries";
import { getToday } from "@/server/queries";

export const metadata: Metadata = { title: "Recipes" };
export const dynamic = "force-dynamic";

export default async function RecipesPage() {
  const [recipes, today] = await Promise.all([getRecipes(), getToday()]);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader
        title="Recipes"
        description="Your own dishes, worked out per serving. Log them like any food."
        actions={
          <Button asChild>
            <Link href="/nutrition/recipes/new">
              <Plus /> New recipe
            </Link>
          </Button>
        }
      />
      <NutritionSubnav active="recipes" />
      {recipes.length === 0 ? (
        <EmptyState
          icon={BookOpen}
          title="No recipes yet"
          description="Add the ingredients once — by search, barcode or pasting a list — and log a serving (or a weighed portion) any time after."
          action={
            <Button asChild variant="outline">
              <Link href="/nutrition/recipes/new">Build your first recipe</Link>
            </Button>
          }
        />
      ) : (
        <RecipeList recipes={recipes} today={today} />
      )}
    </div>
  );
}
