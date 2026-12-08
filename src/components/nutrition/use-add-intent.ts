"use client";

import * as React from "react";

/**
 * A one-shot `?add=<value>` on the current URL (the home-screen shortcuts in
 * public/manifest.webmanifest): runs `onIntent` once on arrival, then strips
 * the parameter so a reload or Back does not reopen the dialog.
 */
export function useAddIntent(value: string, onIntent: () => void) {
  const callback = React.useRef(onIntent);
  React.useEffect(() => {
    callback.current = onIntent;
  }, [onIntent]);
  React.useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("add") !== value) return;
    url.searchParams.delete("add");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    callback.current();
  }, [value]);
}
