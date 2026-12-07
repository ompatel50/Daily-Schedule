import { expect, test } from "@playwright/test";

import { STORAGE } from "./auth";

test.use({ storageState: STORAGE.alice });

/**
 * Quick Add Food in a real browser, on the paths a headless run can prove
 * without a camera or the Anthropic API: manual entry → review → Save & log,
 * the live sanity check on the review screen, and a re-scan of the saved
 * barcode reopening the SAME food for editing (no duplicate). Extraction
 * itself is pinned by tests/label-extract.test.ts with a mocked client.
 */
test("enter by hand → review flags a calorie mismatch → Save & log → re-scan edits it", async ({ page }) => {
  const code = `98${String(Date.now() % 1_000_000_000_000).padStart(12, "0")}`;
  const name = `E2E label bar ${Date.now().toString(36)}`;

  await page.goto("/nutrition");
  await page.getByRole("button", { name: "Add by scan" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Enter by hand/ }).click();
  await expect(dialog.getByText("Review before saving")).toBeVisible();

  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Barcode (optional)").fill(code);
  await dialog.getByLabel("Serving size").fill("40");
  await dialog.getByLabel("Calories (kcal)").fill("500");
  await dialog.getByLabel("Total fat (g)").fill("7");
  await dialog.getByLabel("Total carbs (g)").fill("25");
  await dialog.getByLabel("Protein (g)").fill("10");

  // 4·25 + 4·10 + 9·7 = 203 kcal, not 500: flagged, but not blocking.
  await expect(dialog.getByText(/doesn't match the macros/).first()).toBeVisible();
  await dialog.getByLabel("Calories (kcal)").fill("200");
  await expect(dialog.getByText(/doesn't match the macros/)).toHaveCount(0);

  // "Also log it now" starts checked: Save logs it to the day being viewed.
  await expect(dialog.getByRole("checkbox", { name: "Also log it now" })).toBeChecked();
  await dialog.getByRole("button", { name: "Save & log" }).click();
  await expect(page.getByText(`${name} saved and logged`).first()).toBeVisible();

  // Re-scan the barcode: it resolves to the user's own food, opened for editing.
  await page.getByRole("button", { name: "Add by scan" }).click();
  const again = page.getByRole("dialog");
  await again.getByRole("button", { name: /Scan barcode/ }).click();
  await again.getByLabel("Barcode", { exact: true }).fill(code);
  await again.getByRole("button", { name: "Look up" }).click();
  await expect(again.getByText("Editing your saved food")).toBeVisible();
  await expect(again.getByLabel("Name")).toHaveValue(name);
  await expect(again.getByRole("button", { name: "Move to Trash" })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("the review screen never saves without a name and calories", async ({ page }) => {
  await page.goto("/nutrition");
  await page.getByRole("button", { name: "Add by scan" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Enter by hand/ }).click();
  await expect(dialog.getByRole("button", { name: "Save & log" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Also log it now" }).click();
  await expect(dialog.getByRole("button", { name: "Save food" })).toBeDisabled();
  await expect(dialog.getByText("Fix the fields marked in red to save.")).toBeVisible();
  await page.keyboard.press("Escape");
});
