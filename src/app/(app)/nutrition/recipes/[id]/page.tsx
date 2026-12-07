import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft } from "lucide-react";

import { RecipeEditor } from "@/components/nutrition/recipe-editor";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { getRecipe } from "@/server/nutrition/plan-queries";
import { getToday } from "@/server/queries";

export const metadata: Metadata = { title: "Recipe" };
export const dynamic = "force-dynamic";

export default async function RecipePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [recipe, today] = await Promise.all([id === "new" ? Promise.resolve(null) : getRecipe(id), getToday()]);
  if (id !== "new" && !recipe) notFound();
  return (
    <div className="mx-auto max-w-2xl">
      <Button asChild variant="ghost" size="sm" className="-ml-2 mb-2">
        <Link href="/nutrition/recipes">
          <ChevronLeft /> Recipes
        </Link>
      </Button>
      <PageHeader
        title={recipe ? recipe.name : "New recipe"}
        description={recipe ? "Changes apply from now on — days already logged keep what they said." : undefined}
      />
      <RecipeEditor recipe={recipe} today={today} />
    </div>
  );
}
