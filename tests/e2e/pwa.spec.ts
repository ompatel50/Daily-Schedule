import { expect, test } from "@playwright/test";

import { STORAGE } from "./auth";

/**
 * Installability surface: manifest, icons, meta and the service worker's
 * privacy posture. These fetch public files, so no storage state is needed —
 * except the meta checks, which read an authenticated page.
 */
test.describe("PWA files", () => {
  test("the manifest is valid and standalone", async ({ request }) => {
    const response = await request.get("/manifest.webmanifest");
    expect(response.status()).toBe(200);
    const manifest = await response.json();

    expect(manifest.name).toBe("Personal OS");
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.id).toBe("/");
    expect(manifest.theme_color).toMatch(/^#/);
    expect(manifest.background_color).toMatch(/^#/);

    const sizes = (manifest.icons as Array<{ sizes: string; purpose?: string }>).map(
      (icon) => icon.sizes,
    );
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(
      (manifest.icons as Array<{ purpose?: string }>).some((icon) => icon.purpose === "maskable"),
    ).toBe(true);
  });

  test("home-screen shortcuts: scan food, capture, water, grocery list", async ({ request }) => {
    const manifest = await (await request.get("/manifest.webmanifest")).json();
    const shortcuts = manifest.shortcuts as Array<{ name: string; url: string; icons: Array<{ src: string }> }>;
    expect(shortcuts.map((shortcut) => shortcut.name)).toEqual([
      "Scan food",
      "Quick capture",
      "Log water",
      "Grocery list",
    ]);
    for (const shortcut of shortcuts) {
      expect(shortcut.url.startsWith("/"), shortcut.name).toBe(true);
      const icon = await request.get(shortcut.icons[0].src);
      expect(icon.status(), shortcut.icons[0].src).toBe(200);
      expect(icon.headers()["content-type"]).toContain("image/png");
    }
  });

  test("the favicon, launch images and offline fallback are public", async ({ request }) => {
    for (const path of [
      "/favicon.ico",
      "/splash/apple-splash-1170x2532-light.png",
      "/splash/apple-splash-1290x2796-dark.png",
      "/offline.html",
      "/offline.js",
    ]) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(200);
    }
    // The worker precaches the fallback and serves it only when a page
    // navigation fails — never cached HTML of an authenticated page.
    const worker = await (await request.get("/sw.js")).text();
    expect(worker).toContain('const OFFLINE_URL = "/offline.html"');
    expect(worker).toContain('request.mode === "navigate"');
  });

  test("icons and the apple touch icon are served", async ({ request }) => {
    for (const path of [
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/apple-touch-icon.png",
    ]) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(200);
      expect(response.headers()["content-type"], path).toContain("image/png");
    }
  });

  test("the service worker is served and never caches private routes", async ({ request }) => {
    const response = await request.get("/sw.js");
    expect(response.status()).toBe(200);
    const body = await response.text();

    // The cacheable set is the static allowlist and nothing else.
    expect(body).toContain("/_next/static/");
    expect(body).not.toMatch(/caches?\.[a-z]+\([^)]*\/api\//i);
    // The fetch handler must bail on non-GET and non-allowlisted URLs.
    expect(body).toContain('request.method !== "GET"');
    expect(body).toContain("isCacheableStatic");
  });
});

test.describe("PWA meta", () => {
  test.use({ storageState: STORAGE.you, viewport: { width: 390, height: 844 } });

  test("viewport covers the safe areas and apple meta is present", async ({ page }) => {
    await page.goto("/");
    const viewport = await page
      .locator('meta[name="viewport"]')
      .first()
      .getAttribute("content");
    expect(viewport).toContain("viewport-fit=cover");
    expect(viewport).toContain("width=device-width");

    // Next emits the modern name for appleWebApp.capable.
    await expect(page.locator('meta[name="mobile-web-app-capable"]').first()).toHaveAttribute(
      "content",
      "yes",
    );
    await expect(
      page.locator('meta[name="apple-mobile-web-app-title"]').first(),
    ).toHaveAttribute("content", "Personal OS");
    await expect(page.locator('link[rel="apple-touch-icon"]').first()).toHaveAttribute(
      "href",
      /apple-touch-icon/,
    );
    await expect(page.locator('link[rel="manifest"]').first()).toHaveAttribute(
      "href",
      "/manifest.webmanifest",
    );
    // Pinch-zoom is never disabled: zoom-on-focus is fixed at its cause.
    expect(viewport).not.toMatch(/maximum-scale|user-scalable=no/);
    // A launch image per iPhone screen, in both colour schemes.
    const splash = page.locator('link[rel="apple-touch-startup-image"]');
    expect(await splash.count()).toBe(20);
    await expect(splash.first()).toHaveAttribute("media", /device-width: 375px.*prefers-color-scheme: light/);
  });
});
