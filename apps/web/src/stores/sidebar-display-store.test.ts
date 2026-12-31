import { describe, expect, test } from "bun:test";
import { createSidebarDisplayStore, SIDEBAR_DISPLAY_STORAGE_KEY } from "./sidebar-display-store.js";
import { resolveDesktopSidebarGeometry } from "../lib/desktop-sidebar-geometry.js";

function makeStorage(initial: string | null = null) {
  let value = initial;
  let writes = 0;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => { value = next; writes += 1; },
    get value() { return value; },
    get writes() { return writes; },
  };
}

describe("sidebar display preferences", () => {
  test("defaults and invalid stored fields are safe", () => {
    const storage = makeStorage(JSON.stringify({ preferredWidth: -10, wideView: "bad", tileSize: "bad", density: "bad", previewsVisible: "yes" }));
    expect(createSidebarDisplayStore(storage).getState()).toMatchObject({ preferredWidth: null, wideView: "tiles", tileSize: "medium", density: "normal", previewsVisible: false });
    expect(createSidebarDisplayStore(makeStorage("{" )).getState().preferredWidth).toBeNull();
  });
  test("persists explicit changes and reset but not implicit geometry", () => {
    const storage = makeStorage();
    const store = createSidebarDisplayStore(storage);
    store.getState().setPreferredWidth(430);
    resolveDesktopSidebarGeometry({ shellWidth: 1000, viewportWidth: 1000, preferredLeftWidth: store.getState().preferredWidth, themeWidth: 280, preferredRightWidth: 400, rightPresent: true, manuallyCollapsed: false });
    expect(storage.writes).toBe(1);
    expect(createSidebarDisplayStore(storage).getState().preferredWidth).toBe(430);
    store.getState().resetPreferredWidth();
    expect(JSON.parse(storage.value ?? "{}").preferredWidth).toBeNull();
    expect(SIDEBAR_DISPLAY_STORAGE_KEY).toBeTruthy();
  });
  test("denied storage leaves in-memory preferences usable", () => {
    const store = createSidebarDisplayStore({ getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } });
    store.getState().setWideView("list");
    store.getState().setTileSize("large");
    store.getState().setDensity("roomy");
    store.getState().setPreviewsVisible(true);
    expect(store.getState()).toMatchObject({ wideView: "list", tileSize: "large", density: "roomy", previewsVisible: true });
  });
});
