/**
 * Regenerates the PWA image assets from source vectors — run after changing
 * the app icon (src/app/icon.svg) or a shortcut glyph:
 *
 *   node scripts/generate-pwa-assets.mjs
 *
 * Writes (all committed):
 *   public/favicon.ico                    16/32/48 px, PNG-in-ICO
 *   public/icons/shortcut-*.png           96 px home-screen shortcut icons
 *   public/splash/apple-splash-*.png      iOS launch images, light + dark,
 *                                         one per current iPhone screen size
 *
 * Rasterises with the Playwright Chromium already used by the e2e suite
 * (PLAYWRIGHT_CHROMIUM_EXECUTABLE overrides the browser binary, as there).
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const appIcon = readFileSync(path.join(root, "src/app/icon.svg"), "utf8");

/** Lucide glyph paths (stroke icons, 24-unit grid), copied from lucide-react. */
const GLYPHS = {
  scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 7v10"/><path d="M12 7v10"/><path d="M17 7v10"/>',
  capture: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  water: '<path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z"/>',
  grocery: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
};
const SHORTCUT_COLORS = { scan: "#f97316", capture: "#0f172a", water: "#0ea5e9", grocery: "#10b981" };

/** Portrait CSS size + pixel ratio of each current iPhone screen. */
const IPHONES = [
  [375, 667, 2], // SE 2/3, 8
  [414, 896, 2], // 11, XR
  [375, 812, 3], // X, XS, 11 Pro, 12/13 mini
  [414, 896, 3], // XS Max, 11 Pro Max
  [390, 844, 3], // 12, 13, 14
  [428, 926, 3], // 12/13 Pro Max, 14 Plus
  [393, 852, 3], // 14 Pro, 15, 15 Pro, 16
  [430, 932, 3], // 14/15 Pro Max, 15 Plus, 16 Plus
  [402, 874, 3], // 16 Pro
  [440, 956, 3], // 16 Pro Max
];

function icoFromPngs(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + pngs.length * 16;
  for (const { size, data } of pngs) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...pngs.map((png) => png.data)]);
}

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {},
);

async function render(html, width, height, { transparent = false, scale = 1 } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  await page.setContent(`<!doctype html><html><body style="margin:0">${html}</body></html>`);
  const data = await page.screenshot({ omitBackground: transparent, type: "png" });
  await page.close();
  return data;
}

// favicon.ico
const favicons = [];
for (const size of [16, 32, 48]) {
  const svg = appIcon.replace("<svg ", `<svg width="${size}" height="${size}" `);
  favicons.push({ size, data: await render(svg, size, size, { transparent: true }) });
}
writeFileSync(path.join(root, "public/favicon.ico"), icoFromPngs(favicons));

// Shortcut icons
for (const [name, glyph] of Object.entries(GLYPHS)) {
  const html = `<div style="width:96px;height:96px;border-radius:22px;background:${SHORTCUT_COLORS[name]};display:flex;align-items:center;justify-content:center">
    <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${glyph}</svg></div>`;
  writeFileSync(path.join(root, `public/icons/shortcut-${name}.png`), await render(html, 96, 96, { transparent: true }));
}

// iOS launch images
mkdirSync(path.join(root, "public/splash"), { recursive: true });
for (const [width, height, ratio] of IPHONES) {
  for (const theme of ["light", "dark"]) {
    const bg = theme === "light" ? "#fafbfc" : "#0b1220";
    const fg = theme === "light" ? "#0f172a" : "#f1f5f9";
    const icon = appIcon.replace("<svg ", '<svg width="96" height="96" ');
    const html = `<div style="width:${width}px;height:${height}px;background:${bg};display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;font-family:system-ui,sans-serif">
      ${icon}<div style="color:${fg};font-size:20px;font-weight:600;letter-spacing:-0.01em">Personal OS</div></div>`;
    const file = `apple-splash-${width * ratio}x${height * ratio}-${theme}.png`;
    writeFileSync(path.join(root, "public/splash", file), await render(html, width, height, { scale: ratio }));
  }
}

await browser.close();
console.log("PWA assets written.");
