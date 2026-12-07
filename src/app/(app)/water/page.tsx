import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { QuickTapCard } from "@/components/nutrition/quick-tap-card";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { getToday } from "@/server/queries";
import { getQuickTapDay } from "@/server/nutrition/meal-helpers";

export const metadata: Metadata = { title: "Water & caffeine" };
export const dynamic = "force-dynamic";

/**
 * The home-screen "Log water" shortcut lands here: the quick-tap card alone,
 * for today, with nothing else to load or scroll past.
 */
export default async function WaterPage() {
  const date = await getToday();
  const view = await getQuickTapDay(date);
  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title="Water & caffeine" description="One tap per glass or cup. Undo takes back the last one." />
      <QuickTapCard view={view} compact />
      <div className="mt-4 flex justify-end">
        <Button asChild variant="ghost" size="sm">
          <Link href="/nutrition">
            Nutrition <ArrowRight />
          </Link>
        </Button>
      </div>
    </div>
  );
}
