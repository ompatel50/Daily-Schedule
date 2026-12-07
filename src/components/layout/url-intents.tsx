"use client";

import * as React from "react";

import { useUIStore } from "@/store/ui-store";

/**
 * One-shot intents carried in the URL by the home-screen shortcuts
 * (public/manifest.webmanifest): `?capture=1` opens quick capture on arrival.
 * The parameter is stripped afterwards so a reload or Back does not reopen it.
 * Feature-specific intents (`?add=scan` on Nutrition) are handled by the
 * component that owns the dialog.
 */
export function UrlIntents() {
  const openQuickAdd = useUIStore((state) => state.openQuickAdd);
  React.useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("capture") !== "1") return;
    openQuickAdd();
    url.searchParams.delete("capture");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [openQuickAdd]);
  return null;
}
