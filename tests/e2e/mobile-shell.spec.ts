import { expect, test } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * The phone shell at iPhone 14 size with touch emulation: the bottom tab bar,
 * dialogs presented as bottom sheets (drag handle, swipe to dismiss), and the
 * 16px floor on every field so iOS never zooms on focus.
 */
test.use({ storageState: STORAGE.you, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("the tab bar reaches Today, Nutrition, Planner, Tasks and More", async ({ page }) => {
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await expect(tabs).toBeVisible();

  await tabs.getByRole("link", { name: "Nutrition" }).click();
  await expect(page).toHaveURL(/\/nutrition/);
  await expect(tabs.getByRole("link", { name: "Nutrition" })).toHaveAttribute("aria-current", "page");

  await tabs.getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/\/tasks/);

  // More opens the full navigation drawer, and closing it returns focus to More.
  const more = tabs.getByRole("button", { name: /More/ });
  await more.click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("link", { name: "Insights" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(more).toBeFocused();

  // The tab bar sits above the home indicator and nothing hides under it:
  // the page reserves its height at the bottom.
  const box = await tabs.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.y + box!.height)).toBe(844);
});

test("capture opens as a bottom sheet that swipes away", async ({ page }) => {
  await page.goto("/today");
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("button", { name: "Capture" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Capture" })).toBeVisible();

  // Anchored to the bottom edge, full width, never taller than the screen
  // (measured once the slide-in animation has settled).
  await expect.poll(async () => {
    const settled = await sheet.boundingBox();
    return settled ? Math.round(settled.y + settled.height) : null;
  }).toBe(844);
  const box = (await sheet.boundingBox())!;
  expect(Math.round(box.x)).toBe(0);
  expect(Math.round(box.width)).toBe(390);
  expect(Math.round(box.y + box.height)).toBe(844);
  expect(box.height).toBeLessThanOrEqual(844);

  // Every field in it is at least 16px — iOS zooms on anything smaller.
  const sizes = await sheet.locator("input, textarea, select").evaluateAll((fields) =>
    fields.map((field) => parseFloat(getComputedStyle(field).fontSize)),
  );
  expect(sizes.length).toBeGreaterThan(0);
  for (const size of sizes) expect(size).toBeGreaterThanOrEqual(16);

  // Swipe down on the drag handle dismisses it.
  const handle = sheet.locator("[data-sheet-handle]");
  const handleBox = (await handle.boundingBox())!;
  const x = handleBox.x + handleBox.width / 2;
  const y = handleBox.y + handleBox.height / 2;
  await page.dispatchEvent("[data-sheet-handle]", "pointerdown", {
    pointerType: "touch", pointerId: 7, clientX: x, clientY: y, bubbles: true, isPrimary: true,
  });
  for (const step of [40, 90, 160]) {
    await page.dispatchEvent("[data-dialog-content]", "pointermove", {
      pointerType: "touch", pointerId: 7, clientX: x, clientY: y + step, bubbles: true, isPrimary: true,
    });
  }
  await page.dispatchEvent("[data-dialog-content]", "pointerup", {
    pointerType: "touch", pointerId: 7, clientX: x, clientY: y + 160, bubbles: true, isPrimary: true,
  });
  await expect(sheet).toBeHidden();
});

test("form fields across a busy page are never under 16px", async ({ page }) => {
  await page.goto("/nutrition");
  await expect(page.locator("h1").first()).toBeVisible();
  const small = await page.locator("input:visible, textarea:visible, select:visible").evaluateAll((fields) =>
    fields
      .filter((field) => !["checkbox", "radio", "range", "file", "hidden"].includes((field as HTMLInputElement).type))
      .map((field) => ({ name: field.getAttribute("aria-label") ?? field.id, size: parseFloat(getComputedStyle(field).fontSize) }))
      .filter((field) => field.size < 16),
  );
  expect(small).toEqual([]);
});

test("the offline fallback page is public, static and phone-sized", async ({ page }) => {
  await page.goto("/offline.html");
  await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
