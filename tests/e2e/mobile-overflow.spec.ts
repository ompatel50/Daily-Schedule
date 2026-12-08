import { expect, test, type Page } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * No page scrolls sideways on an iPhone. Every route, at the three current
 * iPhone widths in portrait and the smallest and largest in landscape, with
 * touch emulation (so `pointer: coarse` rules apply exactly as on a phone).
 *
 * The assertion is the one a user feels: `scrollWidth <= clientWidth` on the
 * scrolling element. When it fails, the message names the widest offending
 * elements so the fix is the element, not a page-wide overflow clip.
 */

export const ALL_ROUTES = [
  "/",
  "/today",
  "/planner",
  "/planner?view=week",
  "/planner?view=month",
  "/tasks",
  "/inbox",
  "/finance",
  "/nutrition",
  "/nutrition/recipes",
  "/nutrition/plan",
  "/nutrition/grocery",
  "/water",
  "/workouts",
  "/habits",
  "/health",
  "/health/activity",
  "/health/body",
  "/health/heart",
  "/health/sleep",
  "/health/vitals",
  "/health/nutrition",
  "/health/workouts",
  "/health/trends",
  "/health/import",
  "/health/imports",
  "/calendar",
  "/insights",
  "/review",
  "/assistant",
  "/settings",
  "/settings/data",
  "/settings/rules",
  "/settings/trash",
  "/offline.html",
];

const VIEWPORTS = [
  { name: "iPhone SE 375×667", width: 375, height: 667 },
  { name: "iPhone 14 390×844", width: 390, height: 844 },
  { name: "iPhone Pro Max 430×932", width: 430, height: 932 },
  { name: "iPhone SE landscape 667×375", width: 667, height: 375 },
  { name: "iPhone Pro Max landscape 932×430", width: 932, height: 430 },
];

async function overflowReport(page: Page): Promise<{ overflow: number; offenders: string[] }> {
  return page.evaluate(async () => {
    const root = document.scrollingElement!;
    const measure = () => root.scrollWidth - root.clientWidth;
    // Charts animate to their measured width on mount; a real overflow never
    // resolves, a mount animation does.
    let overflow = measure();
    for (let attempt = 0; attempt < 8 && overflow > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      overflow = measure();
    }
    const offenders: string[] = [];
    if (overflow > 0) {
      const limit = root.clientWidth;
      for (const element of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
        const rect = element.getBoundingClientRect();
        if (rect.right <= limit + 1 || rect.width === 0) continue;
        // Inside a horizontal scroller is fine — that is the fix for a wide table.
        let scroller: HTMLElement | null = element.parentElement;
        let contained = false;
        while (scroller && scroller !== document.body) {
          const style = getComputedStyle(scroller);
          if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
            contained = true;
            break;
          }
          scroller = scroller.parentElement;
        }
        if (contained) continue;
        const id = element.id ? `#${element.id}` : "";
        const cls = typeof element.className === "string" ? `.${element.className.trim().split(/\s+/).slice(0, 4).join(".")}` : "";
        offenders.push(`${element.tagName.toLowerCase()}${id}${cls} right=${Math.round(rect.right)} "${(element.textContent ?? "").trim().slice(0, 40)}"`);
        if (offenders.length >= 6) break;
      }
    }
    return { overflow, offenders };
  });
}

test.use({ storageState: STORAGE.you, isMobile: true, hasTouch: true });

for (const viewport of VIEWPORTS) {
  test.describe(viewport.name, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test("no route scrolls sideways", async ({ page }) => {
      test.setTimeout(240_000);
      const failures: string[] = [];
      for (const route of ALL_ROUTES) {
        await page.goto(route);
        await page.waitForLoadState("networkidle").catch(() => {});
        await expect(page.locator("h1").first()).toBeVisible();
        const { overflow, offenders } = await overflowReport(page);
        if (overflow > 0) failures.push(`${route}: +${overflow}px\n    ${offenders.join("\n    ")}`);
      }
      expect(failures, failures.join("\n")).toEqual([]);
    });
  });
}

// A long, unbroken title in a dashboard list once widened its grid column
// (a track without minmax(0, …) grows to its content's min-content width),
// so the whole page scrolled sideways. Seeded data never has one; make one.
test.describe("long titles", () => {
  test.use({ storageState: STORAGE.alice, viewport: { width: 375, height: 667 } });

  test("a long unbroken planner title never widens the dashboard, Today or the planner", async ({ page }) => {
    const title = `Overflowcheck${"x".repeat(60)}${Date.now()}`;
    await page.goto("/?capture=1");
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Capture anything").fill(`${title} 11:58pm`);
    await dialog.getByRole("button", { name: "Add item" }).click();
    await expect(page.getByText("Added to your planner").first()).toBeVisible();
    // The dashboard truncates it; Today and the planner wrap it.
    for (const path of ["/", "/today", "/planner"]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle").catch(() => {});
      const { overflow, offenders } = await overflowReport(page);
      expect(overflow, `${path}\n${offenders.join("\n")}`).toBeLessThanOrEqual(0);
    }
  });
});
