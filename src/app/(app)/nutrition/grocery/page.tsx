import type { Metadata } from "next";

import { GroceryView } from "@/components/nutrition/grocery-view";
import { NutritionSubnav } from "@/components/nutrition/nutrition-subnav";
import { PageHeader } from "@/components/shared/page-header";
import { shiftDay } from "@/lib/date";
import { getGroceryLists } from "@/server/nutrition/plan-queries";
import { getToday } from "@/server/queries";

export const metadata: Metadata = { title: "Grocery list" };
export const dynamic = "force-dynamic";

/**
 * The "Grocery list" home-screen shortcut lands here. Built from the meal
 * plan; usable offline once opened (src/lib/grocery-offline.ts).
 */
export default async function GroceryPage({ searchParams }: { searchParams: Promise<{ list?: string }> }) {
  const params = await searchParams;
  const [today, lists] = await Promise.all([getToday(), getGroceryLists()]);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Grocery list" description="Everything the plan needs, added up and sorted by aisle." />
      <NutritionSubnav active="grocery" />
      <GroceryView
        lists={lists}
        defaultFrom={today}
        defaultTo={shiftDay(today, 6)}
        initialListId={typeof params.list === "string" ? params.list : null}
      />
    </div>
  );
}
