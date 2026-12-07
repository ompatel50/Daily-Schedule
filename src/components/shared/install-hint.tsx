"use client";

import * as React from "react";
import { Share, X } from "lucide-react";

import { Button } from "@/components/ui/button";

const STORAGE_KEY = "pos:install-hint-dismissed";

/** iPhone/iPad Safari, not already running from the home screen. */
export function shouldShowInstallHint(env: {
  userAgent: string;
  standalone: boolean;
  dismissed: boolean;
  maxTouchPoints: number;
}): boolean {
  if (env.standalone || env.dismissed) return false;
  const ua = env.userAgent;
  const iOS = /iPhone|iPod|iPad/.test(ua) || (/Macintosh/.test(ua) && env.maxTouchPoints > 1);
  if (!iOS) return false;
  // Only Safari can add to the home screen on older iOS; in-app browsers
  // (Instagram, Gmail…) and other engines' shells cannot follow the hint.
  const safari = /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|FBAN|FBAV|Instagram/.test(ua);
  return safari;
}

/**
 * The once-only "Share → Add to Home Screen" hint for iOS Safari, where no
 * install prompt event exists. Dismissing it (or installing) hides it for
 * good on this device.
 */
export function InstallHint() {
  const [show, setShow] = React.useState(false);

  React.useEffect(() => {
    let dismissed = false;
    try {
      dismissed = window.localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      dismissed = true; // storage blocked: never nag
    }
    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const visible = shouldShowInstallHint({
      userAgent: navigator.userAgent,
      standalone,
      dismissed,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
    });
    if (!visible) return;
    // Mark as shown immediately: "shown once" means once, even if ignored.
    try {
      window.localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      /* ignore */
    }
    const timer = window.setTimeout(() => setShow(true), 1500);
    return () => window.clearTimeout(timer);
  }, []);

  if (!show) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-3 bottom-[calc(var(--bottom-chrome)+0.75rem)] z-40 mx-auto flex max-w-md items-start gap-3 rounded-xl border bg-card p-3 text-sm shadow-lg md:hidden"
    >
      <Share className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
      <p className="min-w-0 flex-1">
        Install Personal OS: tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. It opens full-screen,
        with shortcuts for scanning food, water and your grocery list.
      </p>
      <Button
        variant="ghost"
        size="icon"
        className="touch-target -mr-1 -mt-1 h-8 w-8 shrink-0"
        aria-label="Dismiss install hint"
        onClick={() => setShow(false)}
      >
        <X />
      </Button>
    </div>
  );
}
