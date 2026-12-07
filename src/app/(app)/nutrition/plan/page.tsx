import type { Metadata } from "next";

import { MealPlanView } from "@/components/nutrition/meal-plan-view";
import { NutritionSubnav } from "@/components/nutrition/nutrition-subnav";
import { PageHeader } from "@/components/shared/page-header";
import { isDayKey, weekRange } from "@/lib/date";
import { getPlanWeek } from "@/server/nutrition/plan-queries";
import { getToday, getUser } from "@/server/queries";

export const metadata: Metadata = { title: "Meal plan" };
export const dynamic = "force-dynamic";

export default async function MealPlanPage({ searchParams }: { searchParams: Promise<{ start?: string }> }) {
  const params = await searchParams;
  const [today, user] = await Promise.all([getToday(), getUser()]);
  const weekStartsOn = user.weekStartsOn === 0 ? 0 : 1;
  // Any day in the wanted week; the week starts on the user's chosen day.
  const anchor = params.start && isDayKey(params.start) ? params.start : today;
  const { start } = weekRange(anchor, weekStartsOn);
  const week = await getPlanWeek(start);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Meal plan" description="Plan the week. Mark a meal eaten and it's logged — not before." />
      <NutritionSubnav active="plan" />
      <MealPlanView week={week} today={today} />
    </div>
  );
}
