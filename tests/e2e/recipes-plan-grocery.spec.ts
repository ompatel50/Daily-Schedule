import { expect, test, type Page } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * Recipe → plan → grocery list → shop (online, offline, by barcode), at
 * iPhone size, as alice. Everything it makes carries a per-run token and the
 * plan lives in a far-future week, so reruns and other specs never see it;
 * the recipe and list go to the Trash at the end.
 */
test.use({ storageState: STORAGE.alice, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

async function fieldSizes(page: Page) {
  return page.locator("main input:visible, main textarea:visible").evaluateAll((fields) =>
    fields.map((field) => parseFloat(getComputedStyle(field).fontSize)),
  );
}

async function customFood(page: Page, name: string, calories: string, barcode?: string) {
  await page.goto("/nutrition");
  await page.getByRole("button", { name: "Custom food" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Calories").fill(calories);
  if (barcode) await dialog.getByLabel("Barcode (optional)").fill(barcode);
  await dialog.getByRole("button", { name: /Add food|Save/ }).click();
  await expect(page.getByText(`${name} added to your food list`).first()).toBeVisible();
}

test("build a recipe from a pasted list, plan it, shop for it offline and by barcode", async ({ page, context }) => {
  test.setTimeout(120_000);
  const token = Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  const code = `98${String(Date.now() % 1_000_000_000_000).padStart(12, "0")}`;
  const riceName = `Grain ${token}`;
  const oilName = `Drizzle ${token}`;
  const recipeName = `Bowl ${token}`;
  await customFood(page, riceName, "200");
  await customFood(page, oilName, "100", code);

  // --- recipe: paste → review → save ---------------------------------------
  await page.goto("/nutrition/recipes/new");
  await expect(page.getByRole("heading", { name: "New recipe" })).toBeVisible();
  await page.getByLabel("Name").fill(recipeName);
  await page.getByLabel("Servings").fill("2");
  await page.getByRole("button", { name: "Paste a list" }).click();
  const paste = page.getByRole("dialog", { name: "Paste ingredients" });
  await paste.getByLabel("Ingredient list").fill(`2 grain ${token}\n1 drizzle ${token}\nsomething unknown`);
  await paste.getByRole("button", { name: "Read list" }).click();
  await expect(paste.getByText("No match — skipped.")).toBeVisible();
  await paste.getByRole("button", { name: "Add 2 ingredients" }).click();
  await expect(page.getByText(riceName).first()).toBeVisible();
  // (2 × 200 + 100) / 2 servings.
  await expect(page.getByLabel("Nutrition per serving")).toContainText("250 kcal / serving");
  expect(Math.min(...(await fieldSizes(page)))).toBeGreaterThanOrEqual(16);
  await noOverflow(page);
  await page.getByRole("button", { name: "Save recipe" }).click();
  await expect(page).toHaveURL(/\/nutrition\/recipes$/);
  await expect(page.getByText(recipeName, { exact: true })).toBeVisible();

  // --- plan: far-future week, so nothing lands on a real day ----------------
  // A week of its own, years out: a failed earlier run's plan can't share it.
  const week = new Date(Date.UTC(2031, 0, 6 + 7 * Math.floor(Math.random() * 1500))).toISOString().slice(0, 10);
  await page.goto(`/nutrition/plan?start=${week}`);
  await expect(page.getByRole("heading", { name: "Meal plan" })).toBeVisible();
  await page.getByRole("button", { name: /^Add to / }).first().click();
  const add = page.getByRole("dialog");
  await add.getByRole("button", { name: recipeName }).click();
  await add.getByRole("button", { name: "Add to plan" }).click();
  await expect(page.getByText(`Planned ${recipeName}`)).toBeVisible();
  await add.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: `Mark ${recipeName} eaten` })).toBeVisible();
  await noOverflow(page);

  // --- grocery list from the week --------------------------------------------
  await page.getByRole("button", { name: "Grocery list for this week" }).click();
  await expect(page).toHaveURL(/\/nutrition\/grocery\?list=/);
  const riceBox = page.getByRole("checkbox", { name: `Got ${riceName}` });
  const oilBox = page.getByRole("checkbox", { name: `Got ${oilName}` });
  await expect(riceBox).toBeVisible();
  await expect(page.getByText(/0 of 2 in the basket/)).toBeVisible();
  await noOverflow(page);

  // Tick one off online.
  await riceBox.check();
  await expect(page.getByText(/1 of 2 in the basket/)).toBeVisible();

  // Offline in the shop: the tick is kept on the phone and queued…
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.getByText(/You're offline/)).toBeVisible();
  await riceBox.uncheck();
  await expect(page.getByText(/1 waiting to sync/)).toBeVisible();
  // …and sent when the connection comes back.
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText(/waiting to sync/)).toHaveCount(0, { timeout: 15_000 });
  await page.reload();
  await expect(riceBox).not.toBeChecked();
  await expect(page.getByText(/0 of 2 in the basket/)).toBeVisible();

  // Scanning the product ticks its line off.
  await page.getByRole("button", { name: "Scan" }).click();
  const scan = page.getByRole("dialog", { name: "Scan to tick off" });
  await scan.getByLabel("Barcode digits").fill(code);
  await scan.getByRole("button", { name: "Tick" }).click();
  await expect(scan.getByText(`Ticked off ${oilName}`)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(oilBox).toBeChecked();

  // --- tidy up: list and recipe to the Trash, plan emptied -------------------
  await page.getByRole("button", { name: "Delete this list" }).click();
  await expect(page.getByText("List moved to Trash")).toBeVisible();
  await page.goto(`/nutrition/plan?start=${week}`);
  await page.getByRole("button", { name: `Remove ${recipeName} from the plan` }).click();
  await expect(page.getByText("Nothing planned this week")).toBeVisible();
  await page.goto("/nutrition/recipes");
  await page.getByRole("link", { name: new RegExp(recipeName) }).click();
  await page.getByRole("button", { name: "Delete recipe" }).click();
  await expect(page.getByText("Recipe moved to Trash")).toBeVisible();
});

test("empty states explain what to do next", async ({ page }) => {
  await page.goto("/nutrition/plan?start=2032-06-07");
  await expect(page.getByText("Nothing planned this week")).toBeVisible();
  await expect(page.getByRole("button", { name: "Grocery list for this week" })).toBeDisabled();
  await page.goto("/nutrition/recipes/new");
  await expect(page.getByText("Search, scan a barcode, or paste an ingredient list.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save recipe" })).toBeDisabled();
});
