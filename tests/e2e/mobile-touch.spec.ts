import { expect, test, type Page } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * Phase 6 touch behaviour at iPhone size with real touch input (CDP touch
 * events, so the browser derives pointer events exactly as on a phone):
 *
 *  * task rows swipe right to complete and left to delete, each with Undo;
 *  * back to a list keeps its scroll position (Inbox used to jump to the top);
 *  * pull-to-refresh in the home-screen app reloads server data;
 *  * interactive elements on the main screens meet the 44px tap target.
 *
 * Uses alice (the mutating-flows account) with run-unique titles, cleaned up.
 */

test.use({ storageState: STORAGE.alice, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const RUN = Date.now().toString(36);

/** A one-finger drag from (x0, y0) to (x1, y1) in a few moves. */
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, steps = 8) {
  const cdp = await page.context().newCDPSession(page);
  const point = (x: number, y: number) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from.x, from.y) });
  for (let step = 1; step <= steps; step += 1) {
    const x = from.x + ((to.x - from.x) * step) / steps;
    const y = from.y + ((to.y - from.y) * step) / steps;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(x, y) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

async function swipeRow(page: Page, title: string, direction: "right" | "left") {
  const row = page.locator("li, div").filter({ has: page.getByText(title, { exact: true }) }).last();
  await row.scrollIntoViewIfNeeded();
  const box = (await page.getByText(title, { exact: true }).boundingBox())!;
  const y = box.y + box.height / 2;
  if (direction === "right") await drag(page, { x: 60, y }, { x: 260, y });
  else await drag(page, { x: 330, y }, { x: 130, y });
}

async function createTask(page: Page, title: string) {
  await page.goto("/tasks?new=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill(title);
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
}

test("task rows swipe to complete and to delete, each with Undo", async ({ page }) => {
  const title = `Swipe me ${RUN}`;
  await createTask(page, title);
  const complete = page.getByRole("button", { name: `Complete ${title}` });

  // Swipe right: completed, and Undo puts it back.
  await swipeRow(page, title, "right");
  const done = page.locator("[data-sonner-toast]").filter({ hasText: "Task completed" });
  await expect(done).toBeVisible();
  await done.getByRole("button", { name: "Undo" }).click();
  await expect(complete).toBeVisible();

  // Swipe left: moved to Trash, and Undo restores it.
  await swipeRow(page, title, "left");
  const trashed = page.locator("[data-sonner-toast]").filter({ hasText: /Trash/ });
  await expect(trashed).toBeVisible();
  await expect(page.getByText(title, { exact: true })).toBeHidden();
  await trashed.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  // A short horizontal nudge does nothing.
  const box = (await page.getByText(title, { exact: true }).boundingBox())!;
  await drag(page, { x: 60, y: box.y + box.height / 2 }, { x: 100, y: box.y + box.height / 2 }, 3);
  await expect(complete).toBeVisible();

  // Clean up: one more swipe left, kept this time.
  await swipeRow(page, title, "left");
  await expect(page.getByText(title, { exact: true })).toBeHidden();
});

test("going back to the Inbox keeps its scroll position", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  await page.goto("/inbox");
  const field = page.getByPlaceholder("What's on your mind?");
  const added: string[] = [];
  // Make the list long enough to scroll, whatever the account already holds.
  while ((await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)) < 400 && added.length < 15) {
    const note = `Scroll note ${RUN} ${added.length}`;
    await field.fill(note);
    await field.press("Enter");
    await expect(page.getByText(note, { exact: true })).toBeVisible();
    added.push(note);
  }
  // Nothing focused on arrival on a phone: no keyboard aimed at an untapped field.
  await page.reload();
  await expect(field).not.toBeFocused();

  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
  await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/\/tasks/);
  await page.goBack();
  await expect(page).toHaveURL(/\/inbox/);
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(300);

  // Tidy up: archive what this run added.
  for (const note of added) {
    await page.getByRole("button", { name: `Archive ${note}` }).click();
    await expect(page.getByRole("button", { name: `Archive ${note}` })).toBeHidden();
  }
});

test("pull to refresh reloads server data in the home-screen app only", async ({ page }) => {
  await page.goto("/tasks");
  const indicator = page.locator("[data-pull-refresh]");
  await expect(indicator).toHaveAttribute("data-pull-refresh", "idle");

  // A Safari tab has its own pull-to-refresh: ours stays out of the way.
  await drag(page, { x: 200, y: 200 }, { x: 200, y: 500 });
  await expect(indicator).toHaveAttribute("data-pull-refresh", "idle");

  // As a home-screen app: pulling past the threshold fetches fresh data.
  await page.addInitScript(() => Object.defineProperty(window.navigator, "standalone", { value: true }));
  await page.reload();
  const refetch = page.waitForRequest((request) => request.headers()["rsc"] === "1" && request.url().includes("/tasks"));
  await drag(page, { x: 200, y: 200 }, { x: 200, y: 500 });
  await refetch;
  await expect(indicator).toHaveAttribute("data-pull-refresh", "idle");

  // A short pull doesn't.
  let fetched = false;
  page.on("request", (request) => {
    if (request.headers()["rsc"] === "1") fetched = true;
  });
  await drag(page, { x: 200, y: 200 }, { x: 200, y: 260 });
  await page.waitForTimeout(500);
  expect(fetched).toBe(false);
});

/**
 * Every visible control on the main screens offers at least a 44×44 hit area
 * on a touch screen, counting the invisible `.touch-target` extension.
 * Exempt by design: calendar heat-map cells (a 7-column month grid; each day
 * is also reachable from the day list) and absolutely positioned planner
 * blocks (their height is their duration); inline links inside running text.
 */
for (const route of ["/", "/today", "/tasks", "/inbox", "/nutrition", "/health", "/finance", "/settings"]) {
  test(`tap targets on ${route} are at least 44px`, async ({ page }) => {
    await page.goto(route);
    await page.waitForLoadState("networkidle");
    const small = await page.evaluate(() => {
      const found: string[] = [];
      const selector = "a[href], button, [role=button], [role=tab], [role=checkbox], [role=switch], input:not([type=hidden]), select, summary";
      for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = getComputedStyle(element);
        if (style.visibility === "hidden" || style.position === "absolute" && element.closest("[data-planner-grid]")) continue;
        // Inside a <nav> hidden on phones, or the desktop sidebar.
        if (element.closest("[aria-hidden=true]")) continue;
        // A link inside running text is sized by its sentence.
        if (element.tagName === "A" && element.parentElement && /^(P|SPAN|LI)$/.test(element.parentElement.tagName) && (element.parentElement.textContent ?? "").length > (element.textContent ?? "").length + 12) continue;
        // Native checkboxes inside a label row: the row is the target.
        const label = element.closest("label");
        const area = label && label.getBoundingClientRect().height >= 44 ? label.getBoundingClientRect() : rect;
        const after = getComputedStyle(element, "::after");
        const extended = after.content !== "none" && after.position === "absolute" ? Math.min(parseFloat(after.width) || 0, parseFloat(after.height) || 0) : 0;
        const size = Math.max(Math.min(area.width, area.height), extended);
        if (size < 43.5) found.push(`${Math.round(rect.width)}×${Math.round(rect.height)} ${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)}"`);
      }
      return found;
    });
    expect(small).toEqual([]);
  });
}
