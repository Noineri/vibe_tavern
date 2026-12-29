import { describe, expect, test } from "bun:test";
import { resolveDesktopSidebarGeometry } from "./desktop-sidebar-geometry.js";

const base = { shellWidth: 1080, viewportWidth: 1080, preferredLeftWidth: 430, themeWidth: 280, preferredRightWidth: 400, rightPresent: true, manuallyCollapsed: false };

describe("desktop sidebar geometry", () => {
  test("reserves no right width when absent and restores the preferred left", () => {
    expect(resolveDesktopSidebarGeometry({ ...base, rightPresent: false })).toMatchObject({ leftWidth: 430, rightWidth: 0, forcedStrip: false, wide: true });
  });
  test("shrinks the right first, then the left, and restores both", () => {
    expect(resolveDesktopSidebarGeometry(base)).toMatchObject({ leftWidth: 430, rightWidth: 330 });
    expect(resolveDesktopSidebarGeometry({ ...base, shellWidth: 1000 })).toMatchObject({ leftWidth: 360, rightWidth: 320, wide: false });
    expect(resolveDesktopSidebarGeometry({ ...base, shellWidth: 1300, viewportWidth: 1300 })).toMatchObject({ leftWidth: 430, rightWidth: 400 });
  });
  test("uses the strip when expanded floor cannot fit or manually collapsed", () => {
    expect(resolveDesktopSidebarGeometry({ ...base, shellWidth: 850 })).toMatchObject({ leftWidth: 54, rightWidth: 400, forcedStrip: true });
    expect(resolveDesktopSidebarGeometry({ ...base, manuallyCollapsed: true })).toMatchObject({ leftWidth: 54, rightWidth: 400, forcedStrip: false });
  });
  test("uses the current theme on reset and respects width caps", () => {
    expect(resolveDesktopSidebarGeometry({ ...base, preferredLeftWidth: null, rightPresent: false, themeWidth: 300 })).toMatchObject({ leftWidth: 300 });
    expect(resolveDesktopSidebarGeometry({ ...base, preferredLeftWidth: null, rightPresent: false, themeWidth: 340 })).toMatchObject({ leftWidth: 340 });
    expect(resolveDesktopSidebarGeometry({ ...base, shellWidth: 2000, viewportWidth: 800, preferredLeftWidth: 900, preferredRightWidth: 900 })).toMatchObject({ leftWidth: 600, rightWidth: 400 });
  });
});
