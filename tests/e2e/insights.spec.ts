import { expect, test } from "@playwright/test";

import { STORAGE } from "./auth";

test.use({ storageState: STORAGE.you });

/**
 * The correlation insights surface. Whatever the seed data supports, the
 * card must be in exactly one honest state: real findings (with effect
 * size, sample size and window on display) or the explicit not-enough-data
 * state — never hedged almost-insights, never causal phrasing.
 */

test("the patterns card renders one honest state", async ({ page }) => {
  await page.goto("/insights");

  await expect(page.getByText("Patterns in your data")).toBeVisible();
  // The framing is correlational up front.
  await expect(page.getByText(/correlational only, never causal/)).toBeVisible();

  const evidence = page.getByText(/paired days · last \d+ days/);
  const emptyState = page.getByText(/Not enough data yet|no association is strong enough/i);

  if ((await evidence.count()) > 0) {
    // Every finding carries its evidence line: ρ (effect size), n, window.
    await expect(evidence.first()).toContainText(/ρ = [+−]\d\.\d{2}/);
    // And links into the underlying data ("Inspect: …").
    await expect(page.getByText(/^Inspect:/).first()).toBeVisible();
    // Correlational phrasing only.
    for (const headline of await page.getByText(/moved together|moved in opposite/).all()) {
      expect(await headline.textContent()).not.toMatch(
        /because|causes|leads to|should|try to|makes you/i,
      );
    }
  } else {
    await expect(emptyState.first()).toBeVisible();
  }
});

test.describe("at iPhone size", () => {
  test.use({ storageState: STORAGE.alice, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("pending pairs show their progress and reason; the rest fold away", async ({ page }) => {
    await page.goto("/insights");
    const card = page.locator("section, div").filter({ has: page.getByText("Patterns in your data", { exact: true }) }).last();
    await expect(page.getByText("Patterns in your data")).toBeVisible();

    const pending = page.locator("[data-pending]");
    // A young account always has pairs below the 30-day floor (the new
    // timing pairs read facts that only began this phase).
    await expect(pending.first()).toBeVisible();
    await expect(pending.first()).toContainText(/\d+ of 30 days/);

    const more = page.getByText(/^Show \d+ more$/);
    if ((await more.count()) > 0) {
      const hidden = await pending.evaluateAll((rows) => rows.filter((row) => !(row as HTMLElement).checkVisibility()).length);
      expect(hidden).toBeGreaterThan(0);
      await more.click();
      await expect(page.getByText("Show fewer")).toBeVisible();
      const stillHidden = await pending.evaluateAll((rows) => rows.filter((row) => !(row as HTMLElement).checkVisibility()).length);
      expect(stillHidden).toBe(0);
    }
    // Every pending row names its pair and says why it's checked.
    for (const row of await pending.all()) {
      expect((await row.locator("p").count())).toBeGreaterThanOrEqual(2);
    }
    await expect(card).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
