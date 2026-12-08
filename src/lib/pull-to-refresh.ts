/**
 * Pull-to-refresh for the home-screen app. iOS gives a standalone web app no
 * browser chrome and no native pull-to-refresh (Safari tabs have one), so a
 * page's data could only be refreshed by force-quitting. Pure parts here so
 * the gesture rules are unit-tested; the listener lives in
 * src/components/layout/pull-to-refresh.tsx.
 */

/** Finger travel (px) the indicator follows at half speed, with resistance. */
export const PULL_RESISTANCE = 0.5;
/** Indicator travel at which releasing refreshes. */
export const PULL_TRIGGER_PX = 64;
/** Indicator travel never exceeds this. */
export const PULL_MAX_PX = 96;

/** How far the indicator sits for a raw finger travel `dy` (down = positive). */
export function pullDistance(dy: number): number {
  if (dy <= 0) return 0;
  return Math.min(PULL_MAX_PX, dy * PULL_RESISTANCE);
}

/** Whether a release at this indicator distance refreshes. */
export function pullTriggers(distance: number): boolean {
  return distance >= PULL_TRIGGER_PX;
}

/**
 * Whether a touch may start a pull: the page is scrolled to the very top, no
 * sheet or dialog holds the screen, and the finger isn't on something that
 * scrolls or drags on its own (fields, sheets, swipe rows, charts, maps).
 */
export function pullMayStart(context: {
  scrollY: number;
  scrollLocked: boolean;
  targetOptedOut: boolean;
}): boolean {
  return context.scrollY <= 0 && !context.scrollLocked && !context.targetOptedOut;
}

/** Elements a pull never starts from. */
export const PULL_OPT_OUT_SELECTOR =
  "input, textarea, select, [contenteditable], [role=dialog], [data-no-pull-refresh], .overflow-x-auto, .recharts-wrapper";

/** Standalone (home-screen) display: where the browser offers no refresh. */
export function isStandaloneDisplay(win: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: boolean };
}): boolean {
  if (win.navigator?.standalone === true) return true;
  return Boolean(win.matchMedia?.("(display-mode: standalone)").matches);
}
