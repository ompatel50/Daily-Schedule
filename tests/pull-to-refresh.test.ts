import { describe, expect, it } from "vitest";

import {
  PULL_MAX_PX,
  PULL_OPT_OUT_SELECTOR,
  PULL_TRIGGER_PX,
  isStandaloneDisplay,
  pullDistance,
  pullMayStart,
  pullTriggers,
} from "@/lib/pull-to-refresh";

describe("pull-to-refresh gesture rules", () => {
  it("follows the finger at half speed, never upward, capped", () => {
    expect(pullDistance(-40)).toBe(0);
    expect(pullDistance(0)).toBe(0);
    expect(pullDistance(60)).toBe(30);
    expect(pullDistance(10_000)).toBe(PULL_MAX_PX);
  });

  it("refreshes only past the trigger distance", () => {
    expect(pullTriggers(PULL_TRIGGER_PX - 1)).toBe(false);
    expect(pullTriggers(PULL_TRIGGER_PX)).toBe(true);
    // A deliberate pull is needed: 2× the trigger of finger travel.
    expect(pullTriggers(pullDistance(PULL_TRIGGER_PX))).toBe(false);
    expect(pullTriggers(pullDistance(PULL_TRIGGER_PX * 2))).toBe(true);
  });

  it("starts only at the top, with no sheet open, off fields and scrollers", () => {
    expect(pullMayStart({ scrollY: 0, scrollLocked: false, targetOptedOut: false })).toBe(true);
    expect(pullMayStart({ scrollY: 1, scrollLocked: false, targetOptedOut: false })).toBe(false);
    expect(pullMayStart({ scrollY: 0, scrollLocked: true, targetOptedOut: false })).toBe(false);
    expect(pullMayStart({ scrollY: 0, scrollLocked: false, targetOptedOut: true })).toBe(false);
    for (const part of ["input", "textarea", "[role=dialog]", "[data-no-pull-refresh]", ".overflow-x-auto"]) {
      expect(PULL_OPT_OUT_SELECTOR).toContain(part);
    }
  });

  it("is a home-screen-app feature: Safari tabs keep their own refresh", () => {
    const media = (matches: boolean) => () => ({ matches });
    expect(isStandaloneDisplay({ navigator: { standalone: true } })).toBe(true);
    expect(isStandaloneDisplay({ matchMedia: media(true) })).toBe(true);
    expect(isStandaloneDisplay({ matchMedia: media(false), navigator: {} })).toBe(false);
    expect(isStandaloneDisplay({})).toBe(false);
  });
});
