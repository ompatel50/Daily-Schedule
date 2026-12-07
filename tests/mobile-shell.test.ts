import { describe, expect, it } from "vitest";

import { inputDefaults } from "@/components/ui/input";
import { shouldShowInstallHint } from "@/components/shared/install-hint";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

describe("inputDefaults — phone keyboard per input type", () => {
  it("numbers get the decimal keypad and a done key", () => {
    expect(inputDefaults({ type: "number" })).toMatchObject({ inputMode: "decimal", enterKeyHint: "done" });
  });

  it("emails, urls and passwords are never auto-capitalised or corrected", () => {
    for (const type of ["email", "url", "password"]) {
      expect(inputDefaults({ type })).toMatchObject({ autoCapitalize: "none", autoCorrect: "off", spellCheck: false });
    }
    expect(inputDefaults({ type: "email" }).inputMode).toBe("email");
  });

  it("search fields get the Search key; plain text is left alone", () => {
    expect(inputDefaults({ type: "search" }).enterKeyHint).toBe("search");
    expect(inputDefaults({ type: "text" })).toEqual({});
    expect(inputDefaults({})).toEqual({});
  });
});

describe("shouldShowInstallHint — iOS Safari only, once", () => {
  const base = { userAgent: IPHONE_SAFARI, standalone: false, dismissed: false, maxTouchPoints: 5 };

  it("shows in iPhone Safari", () => {
    expect(shouldShowInstallHint(base)).toBe(true);
  });

  it("never shows once installed or dismissed", () => {
    expect(shouldShowInstallHint({ ...base, standalone: true })).toBe(false);
    expect(shouldShowInstallHint({ ...base, dismissed: true })).toBe(false);
  });

  it("recognises iPadOS presenting as a Mac", () => {
    const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
    expect(shouldShowInstallHint({ ...base, userAgent: ipad, maxTouchPoints: 5 })).toBe(true);
    expect(shouldShowInstallHint({ ...base, userAgent: ipad, maxTouchPoints: 0 })).toBe(false);
  });

  it("stays quiet in other iOS browsers, in-app browsers and on Android", () => {
    expect(shouldShowInstallHint({ ...base, userAgent: IPHONE_SAFARI.replace("Version/18.1", "CriOS/131.0") })).toBe(false);
    expect(shouldShowInstallHint({ ...base, userAgent: `${IPHONE_SAFARI} Instagram 300.0` })).toBe(false);
    const android = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
    expect(shouldShowInstallHint({ ...base, userAgent: android })).toBe(false);
  });
});
