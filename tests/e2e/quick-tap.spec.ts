import { expect, test, type Locator } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * Water / caffeine quick taps and the meal helpers at iPhone size. Runs as
 * alice and asserts on deltas, undoing every tap it makes, so re-runs and
 * other specs never see its rows.
 */
test.use({ storageState: STORAGE.alice, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function total(section: Locator): Promise<number> {
  const text = (await section.locator("[aria-live=polite] span").first().textContent()) ?? "0";
  return Number(text.replace(/[^\d]/g, "") || 0);
}

test("the Log water shortcut page taps, totals and undoes", async ({ page }) => {
  await page.goto("/water");
  await expect(page.getByRole("heading", { name: "Water & caffeine" }).first()).toBeVisible();
  const water = page.locator("[data-quick-tap=water]");
  const before = await total(water);

  const button = water.getByRole("button", { name: "Log 250 ml of water" });
  const box = (await button.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);

  await button.click();
  await expect(page.getByText("250 ml water")).toBeVisible();
  await expect.poll(() => total(water)).toBe(before + 250);

  // Undo from the card takes the tap back.
  await page.getByRole("button", { name: "Undo last tap" }).click();
  await expect(page.getByText("Undone")).toBeVisible();
  await expect.poll(() => total(water)).toBe(before);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("caffeine presets log with a total, and the toast's Undo removes it", async ({ page }) => {
  await page.goto("/today");
  const caffeine = page.locator("[data-quick-tap=caffeine]").first();
  await expect(caffeine).toBeVisible();
  const before = await total(caffeine);

  await caffeine.getByRole("button", { name: /Log Espresso, 63 mg caffeine/ }).click();
  await expect.poll(() => total(caffeine)).toBe(before + 63);
  // The toast slides in; let it settle before pressing its action.
  const undo = page.locator("[data-sonner-toast]").filter({ hasText: "63 mg caffeine" }).getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();
  await undo.click({ timeout: 10_000 });
  await expect.poll(() => total(caffeine)).toBe(before);
});

test("the quick-tap button editor opens as a sheet with 16px fields", async ({ page }) => {
  await page.goto("/water");
  await page.getByRole("button", { name: "Edit quick-tap buttons" }).click();
  const sheet = page.getByRole("dialog", { name: "Quick-tap buttons" });
  await expect(sheet).toBeVisible();
  const sizes = await sheet.locator("input").evaluateAll((fields) => fields.map((f) => parseFloat(getComputedStyle(f).fontSize)));
  for (const size of sizes) expect(size).toBeGreaterThanOrEqual(16);
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeHidden();
});

test("Nutrition shows the quick-log and what's-left helpers", async ({ page }) => {
  await page.goto("/nutrition");
  await expect(page.getByText("Quick log", { exact: true })).toBeVisible();
  await expect(page.getByText("What's left today", { exact: true })).toBeVisible();
  await expect(page.locator("[data-quick-tap=water]")).toBeVisible();
});
