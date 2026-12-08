import { expect, test, type Page } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * Plate photo and voice capture at iPhone size, as alice. A headless browser
 * has no camera, microphone or Anthropic access, so the two edges are faked:
 * the plate route answers from `page.route` (the route and the reader are
 * pinned by tests/plate-extract.test.ts and tests/integration/plate-voice.test.ts),
 * and speech comes from a stand-in `webkitSpeechRecognition`. What only a
 * browser proves: the review sheet (estimates labelled, every row editable,
 * nothing logged before Log), the by-hand fallback, and the voice loop of one
 * sentence → several drafts, each confirmed on its own.
 */
test.use({ storageState: STORAGE.alice, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

async function minFieldSize(page: Page) {
  const sizes = await page
    .getByRole("dialog")
    .locator("input:visible:not([type=file]), textarea:visible")
    .evaluateAll((fields) => fields.map((field) => parseFloat(getComputedStyle(field).fontSize)));
  return Math.min(...sizes);
}

async function customFood(page: Page, name: string, calories: string) {
  await page.goto("/nutrition");
  await page.getByRole("button", { name: "Custom food" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Calories").fill(calories);
  await dialog.getByRole("button", { name: /Add food|Save/ }).click();
  await expect(page.getByText(`${name} added to your food list`).first()).toBeVisible();
}

function farDay(): string {
  return new Date(Date.UTC(2033, 0, 1 + Math.floor(Math.random() * 3000))).toISOString().slice(0, 10);
}

test("snap a plate: estimates are reviewed, edited and logged only on Log", async ({ page }) => {
  test.setTimeout(90_000);
  const token = Date.now().toString(36);
  const foodName = `Plate stew ${token}`;
  await customFood(page, foodName, "120");

  let calls = 0;
  await page.route("**/api/nutrition/plate", async (route) => {
    calls += 1;
    await route.fulfill({
      json: {
        ok: true,
        scanId: "",
        status: "extracted",
        note: "Sauce may hide some oil.",
        notFood: null,
        items: [
          {
            name: `plate stew ${token}`,
            description: "thick, in a bowl",
            quantity: 1,
            unit: "serving",
            grams: 300,
            confidence: "medium",
            portionMissing: false,
            candidates: [],
          },
          {
            name: "side salad",
            description: null,
            quantity: 1,
            unit: "serving",
            grams: null,
            confidence: "low",
            portionMissing: true,
            candidates: [],
          },
        ],
      },
    });
  });

  const day = farDay();
  await page.goto(`/nutrition?date=${day}`);
  await page.getByRole("button", { name: "Snap a plate" }).click();
  const sheet = page.getByRole("dialog", { name: "Snap a plate" });
  await expect(sheet.getByRole("button", { name: "Read the plate" })).toBeDisabled();
  await sheet.getByLabel("Meal photo").setInputFiles({ name: "plate.png", mimeType: "image/png", buffer: PNG });
  await sheet.getByRole("button", { name: "Read the plate" }).click();

  // Every row is labelled an estimate, with its confidence.
  await expect(sheet.getByText("Estimate · Rough estimate")).toBeVisible();
  await expect(sheet.getByText("Estimate · Unsure")).toBeVisible();
  await expect(sheet.getByText("Portion not estimated — set it")).toBeVisible();
  await expect(sheet.getByText("Sauce may hide some oil.")).toBeVisible();
  expect(calls).toBe(1);
  // Unmatched rows can't be logged until a food is picked.
  await expect(sheet.getByRole("button", { name: /^Log 0 items$/ })).toBeDisabled();
  await noOverflow(page);
  expect(await minFieldSize(page)).toBeGreaterThanOrEqual(16);

  // Remove one row, pick a food for the other, change its amount.
  await sheet.getByRole("button", { name: "Remove side salad" }).click();
  await sheet.getByLabel("Search foods").fill(foodName);
  await sheet.getByRole("button", { name: new RegExp(foodName) }).click();
  await sheet.getByLabel(`Amount of ${foodName}`).fill("2");
  await expect(sheet.getByText("About 240 kcal")).toBeVisible();
  await sheet.getByRole("button", { name: "Log 1 item" }).click();
  await expect(page.getByText(/Logged 1 item to/).first()).toBeVisible();
  await expect(sheet).toBeHidden();

  await page.reload();
  await expect(page.getByText(foodName).first()).toBeVisible();
});

test("snap a plate without a key: says so and offers adding the foods by hand", async ({ page }) => {
  await page.route("**/api/nutrition/plate", (route) =>
    route.fulfill({
      status: 503,
      json: {
        ok: false,
        reason: "not_configured",
        error: "Plate photos aren't set up on this server (ANTHROPIC_API_KEY). You can still add the foods by hand.",
      },
    }),
  );
  await page.goto(`/nutrition?date=${farDay()}&add=plate`);
  const sheet = page.getByRole("dialog", { name: "Snap a plate" });
  await expect(sheet).toBeVisible();
  // The one-shot intent is stripped so Back/reload doesn't reopen it.
  await expect(page).not.toHaveURL(/add=plate/);
  await sheet.getByLabel("Meal photo").setInputFiles({ name: "plate.png", mimeType: "image/png", buffer: PNG });
  await sheet.getByRole("button", { name: "Read the plate" }).click();
  await expect(sheet.getByRole("alert")).toContainText("ANTHROPIC_API_KEY");
  await sheet.getByRole("button", { name: "Add foods by hand" }).click();
  await expect(sheet.getByText("Added by you")).toBeVisible();
  await expect(sheet.getByLabel("Search foods")).toBeVisible();
  await noOverflow(page);
  await page.keyboard.press("Escape");
});

/** A stand-in recogniser that "hears" `transcript` once started. */
async function fakeSpeech(page: Page, transcript: string | null) {
  await page.addInitScript((heard) => {
    const scope = window as unknown as Record<string, unknown>;
    if (heard === null) {
      delete scope.webkitSpeechRecognition;
      delete scope.SpeechRecognition;
      return;
    }
    class FakeRecognition {
      lang = "en-US";
      interimResults = false;
      continuous = false;
      maxAlternatives = 1;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        setTimeout(() => {
          const result = Object.assign([{ transcript: heard }], { isFinal: true });
          this.onresult?.({ resultIndex: 0, results: [result] });
          this.onend?.();
        }, 50);
      }
      stop() {}
      abort() {}
    }
    scope.webkitSpeechRecognition = FakeRecognition;
    scope.SpeechRecognition = FakeRecognition;
  }, transcript);
}

test("voice: one sentence becomes separate drafts, each confirmed on its own", async ({ page }) => {
  const task = `pay rent ${Date.now().toString(36)}`;
  await fakeSpeech(page, `two eggs and toast for breakfast, remind me to ${task} Friday`);
  await page.goto("/?capture=1");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Capture" })).toBeVisible();

  await dialog.getByRole("button", { name: "Speak a capture" }).click();
  await expect(dialog.getByText("Item 1 of 2")).toBeVisible();
  await expect(dialog.getByLabel("Capture anything")).toHaveValue("ate 2 eggs and toast for breakfast");
  await expect(dialog.getByText("Food", { exact: true }).first()).toBeVisible();
  await expect(dialog.getByText(/No audio is sent to or kept by Personal OS/)).toHaveCount(0);
  await noOverflow(page);

  // Skip the food (nothing saved), confirm the task.
  await dialog.getByRole("button", { name: "Skip" }).click();
  await expect(dialog.getByText("Item 2 of 2")).toBeVisible();
  await expect(dialog.getByLabel("Capture anything")).toHaveValue(`remember to ${task} Friday`);
  await expect(dialog.getByText("Task", { exact: true }).first()).toBeVisible();
  await dialog.getByRole("button", { name: "Add task" }).click();
  await expect(page.getByText("Task created").first()).toBeVisible();
  await expect(dialog).toBeHidden();
});

test("voice unavailable: points to the keyboard's dictation mic; typed multi-item text can be split", async ({ page }) => {
  await fakeSpeech(page, null);
  await page.goto("/?capture=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Speak a capture" }).click();
  await expect(dialog.getByText(/microphone key on your keyboard/)).toBeVisible();
  await expect(dialog.getByText(/No audio is sent to or kept by Personal OS/)).toBeVisible();

  await dialog.getByLabel("Capture anything").fill("spent 4.50 on coffee, remind me to call the bank");
  await dialog.getByRole("button", { name: "Review separately" }).click();
  await expect(dialog.getByText("Item 1 of 2")).toBeVisible();
  await expect(dialog.getByLabel("Capture anything")).toHaveValue("spent 4.50 on coffee");
  await page.keyboard.press("Escape");
});
