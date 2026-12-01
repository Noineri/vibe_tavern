import { create } from "zustand";

/**
 * Per-device card appearance preference (`#2` playing card default vs `#3`
 * dark engraved cardstock) persisted directly in `localStorage` without
 * inflating chat snapshots or calling the backend (DIRECTOR_DECK_CALENDAR_PLAN
 * DK-16).
 */
export const STORY_CARD_STYLES = {
  playing: "playing",
  engraved: "engraved",
} as const;

export type StoryCardStyle = (typeof STORY_CARD_STYLES)[keyof typeof STORY_CARD_STYLES];

export const DEFAULT_STORY_CARD_STYLE: StoryCardStyle = STORY_CARD_STYLES.playing;

export const STORY_CARD_STYLE_STORAGE_KEY = "vibe-tavern.story-card-style";

export const STORY_CARD_STYLE_ORDER: readonly StoryCardStyle[] = [
  STORY_CARD_STYLES.playing,
  STORY_CARD_STYLES.engraved,
];

export function isStoryCardStyle(value: unknown): value is StoryCardStyle {
  return value === STORY_CARD_STYLES.playing || value === STORY_CARD_STYLES.engraved;
}

export function normalizeStoryCardStyle(value: unknown): StoryCardStyle {
  return isStoryCardStyle(value) ? value : DEFAULT_STORY_CARD_STYLE;
}

export function readStoryCardStyle(): StoryCardStyle {
  try {
    if (typeof window === "undefined") return DEFAULT_STORY_CARD_STYLE;
    return normalizeStoryCardStyle(window.localStorage.getItem(STORY_CARD_STYLE_STORAGE_KEY));
  } catch {
    return DEFAULT_STORY_CARD_STYLE;
  }
}

export function persistStoryCardStyle(style: StoryCardStyle): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(STORY_CARD_STYLE_STORAGE_KEY, style);
  } catch {
    // Ignore storage quota or blocked-storage errors; device preference stays in memory.
  }
}

interface StoryCardStyleState {
  style: StoryCardStyle;
  setStyle: (style: StoryCardStyle) => void;
  syncFromStorage: () => StoryCardStyle;
}

export const useStoryCardStyleStore = create<StoryCardStyleState>((set) => ({
  style: readStoryCardStyle(),
  setStyle: (next) => {
    const valid = normalizeStoryCardStyle(next);
    persistStoryCardStyle(valid);
    set({ style: valid });
  },
  syncFromStorage: () => {
    const valid = readStoryCardStyle();
    set({ style: valid });
    return valid;
  },
}));
