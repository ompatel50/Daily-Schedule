import type { ReactNode } from "react";

import { BottomTabs } from "@/components/layout/bottom-tabs";
import { CommandPalette, QuickAddDialog } from "@/components/layout/shell-extras";
import { UrlIntents } from "@/components/layout/url-intents";
import { ViewportSync } from "@/components/layout/viewport-sync";
import { PullToRefresh } from "@/components/layout/pull-to-refresh";
import { InstallHint } from "@/components/shared/install-hint";
import { KeyboardShortcuts } from "@/components/layout/keyboard-shortcuts";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { OfflineIndicator } from "@/components/shared/offline-indicator";
import { PwaRegister } from "@/components/shared/pwa-register";
import { ReminderWatcher } from "@/components/shared/reminder-watcher";
import { UISync } from "@/components/layout/ui-sync";
import { getToday, getUser } from "@/server/queries";

/**
 * Server Component shell: the chrome renders on the server, and only the
 * interactive bits (palette, shortcuts, quick add) ship as client components.
 */
export async function AppShell({ children }: { children: ReactNode }) {
  // Deliberately NOT awaited here: the reminder feed is ~15 queries of
  // schedule resolution, and blocking every navigation on it made each page
  // pay for a feature that fires at most once a minute. The watcher fetches
  // it client-side right after mount instead.
  const [user, todayKey] = await Promise.all([getUser(), getToday()]);

  return (
    <div className="flex min-h-dvh">
      <Sidebar userName={user.name} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar todayKey={todayKey} account={{ name: user.name, email: user.email }} />
        <OfflineIndicator />
        {/* pb-bottom-chrome: room for the phone tab bar + home indicator, so the
            last card (and any sticky footer) is never underneath it. */}
        <main className="px-safe flex-1 animate-fade-in pb-[calc(1.5rem+var(--bottom-chrome))] lg:pb-8">
          <div className="px-3 pt-4 sm:px-4 sm:pt-6 lg:px-8 lg:pt-8">{children}</div>
        </main>
      </div>

      <UISync todayKey={todayKey} />
      <CommandPalette />
      <QuickAddDialog />
      <KeyboardShortcuts />
      <ReminderWatcher />
      <PwaRegister />
      <ViewportSync />
      <PullToRefresh />
      <UrlIntents />
      <InstallHint />
      <BottomTabs />
    </div>
  );
}
