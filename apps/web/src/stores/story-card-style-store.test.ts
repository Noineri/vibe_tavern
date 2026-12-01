/**
 * `story-card-style-store` (DIRECTOR_DECK_CALENDAR_PLAN DK-16) — tests default
 * `'playing'`, round-trip `localStorage` persistence for `'playing' | 'engraved'`,
 * and safe fallback when `localStorage` holds corrupt values or throws.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const {
  DEFAULT_STORY_CARD_STYLE,
  STORY_CARD_STYLES,
  STORY_CARD_STYLE_STORAGE_KEY,
  readStoryCardStyle,
  useStoryCardStyleStore,
} = await import("./story-card-style-store.js");

let originalDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  originalDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: DEFAULT_STORY_CARD_STYLE });
});

afterEach(() => {
  if (originalDescriptor) {
    Object.defineProperty(window, "localStorage", originalDescriptor);
  }
  try {
    window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  } catch {
    // Storage was intentionally stubbed to throw; restore already ran above.
  }
  useStoryCardStyleStore.setState({ style: DEFAULT_STORY_CARD_STYLE });
});

afterAll(() => {
  if (originalDescriptor) {
    Object.defineProperty(window, "localStorage", originalDescriptor);
  }
  try {
    window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  } catch {
    // Ignore cleanup errors when storage is unavailable.
  }
  useStoryCardStyleStore.setState({ style: DEFAULT_STORY_CARD_STYLE });
});

describe("story-card-style-store (DK-16)", () => {
  it("defaults to 'playing' (#2) when storage is empty", () => {
    expect(readStoryCardStyle()).toBe("playing");
    expect(useStoryCardStyleStore.getState().syncFromStorage()).toBe("playing");
    expect(useStoryCardStyleStore.getState().style).toBe(STORY_CARD_STYLES.playing);
  });

  it("persists and reloads 'engraved' (#3) and 'playing' (#2) choices in localStorage", () => {
    useStoryCardStyleStore.getState().setStyle("engraved");
    expect(window.localStorage.getItem(STORY_CARD_STYLE_STORAGE_KEY)).toBe("engraved");
    expect(useStoryCardStyleStore.getState().style).toBe("engraved");

    useStoryCardStyleStore.setState({ style: "playing" });
    expect(useStoryCardStyleStore.getState().syncFromStorage()).toBe("engraved");

    useStoryCardStyleStore.getState().setStyle("playing");
    expect(window.localStorage.getItem(STORY_CARD_STYLE_STORAGE_KEY)).toBe("playing");
    expect(useStoryCardStyleStore.getState().style).toBe("playing");
  });

  it("falls back safely to 'playing' when storage contains unknown or corrupt values", () => {
    for (const corrupt of ["", "editorial", "proto", "{not json", "03"]) {
      window.localStorage.setItem(STORY_CARD_STYLE_STORAGE_KEY, corrupt);
      expect(readStoryCardStyle()).toBe("playing");
      expect(useStoryCardStyleStore.getState().syncFromStorage()).toBe("playing");
    }
  });

  it("falls back safely without throwing when localStorage getters/setters throw", () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    expect(readStoryCardStyle()).toBe("playing");
    expect(() => useStoryCardStyleStore.getState().setStyle("engraved")).not.toThrow();
    expect(useStoryCardStyleStore.getState().style).toBe("engraved");
    expect(useStoryCardStyleStore.getState().syncFromStorage()).toBe("playing");
  });
});
