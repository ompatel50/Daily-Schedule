import Link from "next/link";
import { BookOpen, CalendarDays, ShoppingCart, Utensils } from "lucide-react";

import { cn } from "@/lib/utils";

const ITEMS = [
  { key: "log", href: "/nutrition", label: "Log", icon: Utensils },
  { key: "recipes", href: "/nutrition/recipes", label: "Recipes", icon: BookOpen },
  { key: "plan", href: "/nutrition/plan", label: "Plan", icon: CalendarDays },
  { key: "grocery", href: "/nutrition/grocery", label: "Grocery", icon: ShoppingCart },
] as const;

/** Segmented links between the four nutrition views. */
export function NutritionSubnav({ active }: { active: (typeof ITEMS)[number]["key"] }) {
  return (
    <nav aria-label="Nutrition sections" className="mb-5">
      <ul className="grid grid-cols-4 gap-1 rounded-xl bg-muted p-1">
        {ITEMS.map((item) => {
          const Icon = item.icon;
          const current = item.key === active;
          return (
            <li key={item.key} className="min-w-0">
              <Link
                href={item.href}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "flex min-h-11 items-center justify-center gap-1.5 rounded-lg px-1 text-sm font-medium transition-colors",
                  current ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {/* On the narrowest phones the labels need the room. */}
                <Icon className="hidden h-4 w-4 shrink-0 min-[400px]:block" aria-hidden />
                <span className="truncate">{item.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
