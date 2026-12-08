"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

import {
  PULL_MAX_PX,
  PULL_OPT_OUT_SELECTOR,
  isStandaloneDisplay,
  pullDistance,
  pullMayStart,
  pullTriggers,
} from "@/lib/pull-to-refresh";
import { cn } from "@/lib/utils";

/**
 * Pull down at the top of any page to reload its data (router.refresh —
 * server data only; nothing typed is lost). Mounted once in the shell, active
 * only in the home-screen app on a touch screen: Safari tabs have their own
 * pull-to-refresh and must not get two. Never starts inside a sheet, a field
 * or anything that scrolls or drags by itself.
 */
export function PullToRefresh() {
  const router = useRouter();
  const [distance, setDistance] = React.useState(0);
  const [refreshing, startRefresh] = React.useTransition();
  const origin = React.useRef<{ y: number; x: number; locked: "y" | "x" | null } | null>(null);
  const current = React.useRef(0);

  React.useEffect(() => {
    if (!isStandaloneDisplay(window as never)) return;
    if (!window.matchMedia("(pointer: coarse)").matches) return;

    const onStart = (event: TouchEvent) => {
      const target = event.target as Element | null;
      const allowed = pullMayStart({
        scrollY: window.scrollY,
        // Radix's scroll lock marks <body> while a sheet or menu is open.
        scrollLocked: document.body.hasAttribute("data-scroll-locked"),
        targetOptedOut: Boolean(target?.closest?.(PULL_OPT_OUT_SELECTOR)),
      });
      const touch = event.touches[0];
      origin.current = allowed && event.touches.length === 1 ? { y: touch.clientY, x: touch.clientX, locked: null } : null;
    };
    const onMove = (event: TouchEvent) => {
      const start = origin.current;
      if (!start) return;
      const touch = event.touches[0];
      const dy = touch.clientY - start.y;
      const dx = touch.clientX - start.x;
      if (!start.locked) {
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
        start.locked = dy > 0 && Math.abs(dy) > Math.abs(dx) ? "y" : "x";
      }
      if (start.locked !== "y" || window.scrollY > 0) {
        origin.current = null;
        current.current = 0;
        setDistance(0);
        return;
      }
      current.current = pullDistance(dy);
      setDistance(current.current);
    };
    const onEnd = () => {
      if (!origin.current) return;
      origin.current = null;
      const release = current.current;
      current.current = 0;
      setDistance(0);
      if (pullTriggers(release)) {
        if ("vibrate" in navigator) navigator.vibrate?.(8);
        startRefresh(() => router.refresh());
      }
    };

    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd, { passive: true });
    window.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
    };
  }, [router]);

  const visible = distance > 0 || refreshing;
  const offset = refreshing ? 56 : distance;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top)] z-40 flex justify-center"
      style={{ transform: `translateY(${offset - 40}px)`, opacity: visible ? Math.min(1, offset / 48) : 0 }}
      data-pull-refresh={refreshing ? "refreshing" : distance > 0 ? "pulling" : "idle"}
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-full border bg-background shadow-md">
        <RefreshCw
          className={cn("h-4 w-4 text-muted-foreground", refreshing && "animate-spin")}
          style={refreshing ? undefined : { transform: `rotate(${(distance / PULL_MAX_PX) * 270}deg)` }}
          aria-hidden
        />
        <span className="sr-only">{refreshing ? "Refreshing" : ""}</span>
      </span>
    </div>
  );
}
