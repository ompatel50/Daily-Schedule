"use client";

import * as React from "react";

/**
 * Keeps two things true on phones that CSS alone cannot:
 *
 * 1. `--keyboard-inset` on <html> is the height the on-screen keyboard
 *    covers. `100dvh` follows the collapsing browser bars, not the iOS
 *    keyboard, so bottom sheets and sticky Save bars read this variable to
 *    sit above the keyboard instead of under it.
 * 2. A focused field inside a dialog or sheet is scrolled into the visible
 *    part of the screen once the keyboard has finished animating in.
 *
 * Mounted once in the app shell. Does nothing where visualViewport is absent.
 */
export function ViewportSync() {
  React.useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;

    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
        // Under ~80px is browser chrome settling, not a keyboard.
        root.style.setProperty("--keyboard-inset", `${covered > 80 ? Math.round(covered) : 0}px`);
      });
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.matches("input, textarea, select, [contenteditable='true']")) return;
      // After the keyboard animation (~250ms on iOS), bring the field into view.
      window.setTimeout(() => {
        if (document.activeElement !== target) return;
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      }, 320);
    };

    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    document.addEventListener("focusin", onFocusIn);
    update();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      document.removeEventListener("focusin", onFocusIn);
      root.style.removeProperty("--keyboard-inset");
    };
  }, []);
  return null;
}
