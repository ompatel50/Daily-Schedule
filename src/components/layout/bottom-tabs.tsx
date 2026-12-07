"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Apple, CalendarDays, CheckSquare, Menu, Plus, Sun } from "lucide-react";

import { isNavItemActive } from "@/lib/navigation";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/store/ui-store";

/**
 * The phone tab bar: Today, Nutrition, capture, Planner, Tasks, More.
 *
 * Shown below `md` only — tablets keep the topbar drawer trigger, desktops the
 * sidebar. Capture sits in the middle, where a thumb rests, as the one
 * raised control. "More" opens the same drawer every other destination lives
 * in, so nothing is lost by the bar holding only four routes.
 *
 * The bar pads itself out by the home-indicator inset, and the app shell
 * reserves `--tabbar-height` + that inset at the bottom of every page so no
 * content (or sticky footer) ever sits underneath it.
 */
const TABS = [
  { href: "/today", label: "Today", icon: Sun },
  { href: "/nutrition", label: "Nutrition", icon: Apple },
  { href: "/planner", label: "Planner", icon: CalendarDays },
  { href: "/tasks", label: "Tasks", icon: CheckSquare },
] as const;

export function BottomTabs() {
  const pathname = usePathname();
  const openQuickAdd = useUIStore((state) => state.openQuickAdd);
  const navOpen = useUIStore((state) => state.navOpen);
  const setNavOpen = useUIStore((state) => state.setNavOpen);

  const tab = (item: (typeof TABS)[number]) => {
    const active = isNavItemActive(item.href, pathname);
    return (
      <li key={item.href} className="flex">
        <Link
          href={item.href}
          aria-current={active ? "page" : undefined}
          className={cn(
            "flex min-h-[var(--tabbar-height)] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[0.6875rem] font-medium leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            active ? "text-foreground" : "text-muted-foreground",
          )}
        >
          <item.icon className={cn("h-[1.375rem] w-[1.375rem]", active && "text-primary")} aria-hidden strokeWidth={active ? 2.4 : 2} />
          <span className="max-w-full truncate">{item.label}</span>
        </Link>
      </li>
    );
  };

  return (
    <nav
      aria-label="Tabs"
      data-bottom-tabs
      className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/90 pb-safe backdrop-blur supports-[backdrop-filter]:bg-background/75 md:hidden print:hidden"
    >
      <ul className="mx-auto grid max-w-lg grid-cols-6 gap-0.5 px-1 px-safe">
        {tab(TABS[0])}
        {tab(TABS[1])}
        <li className="flex items-center justify-center">
          <button
            type="button"
            onClick={() => openQuickAdd()}
            aria-label="Capture"
            className="flex h-12 w-12 -translate-y-1 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg ring-4 ring-background transition-transform focus-visible:outline-none focus-visible:ring-ring active:scale-95"
          >
            <Plus className="h-6 w-6" aria-hidden />
          </button>
        </li>
        {tab(TABS[2])}
        {tab(TABS[3])}
        <li className="flex">
          <button
            type="button"
            onClick={() => setNavOpen(true)}
            aria-label="More: open navigation"
            aria-haspopup="dialog"
            aria-expanded={navOpen}
            className="flex min-h-[var(--tabbar-height)] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[0.6875rem] font-medium leading-none text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Menu className="h-[1.375rem] w-[1.375rem]" aria-hidden />
            <span>More</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
