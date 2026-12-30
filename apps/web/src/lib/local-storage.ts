import { DEFAULT_LOCALE } from "../i18n/registry.js";

const THEME_STORAGE_KEY = "vibe-tavern.theme";
const TWEAKS_STORAGE_KEY = "vibe-tavern.tweaks";

export { THEME_STORAGE_KEY, TWEAKS_STORAGE_KEY };

export interface TweaksSettings {
  fontSize: number;
  uiFontSize: number;
  messageWidth: "narrow" | "medium" | "wide";
  lang: string;
  showRail: boolean;
  lavaBlobs: boolean;
}

export const MESSAGE_WIDTH_MAP: Record<string, string> = { narrow: "680px", medium: "820px", wide: "960px" };
export const DEFAULT_TWEAKS: TweaksSettings = { fontSize: 17, uiFontSize: 17, messageWidth: "medium", lang: DEFAULT_LOCALE, showRail: false, lavaBlobs: true };

// ─── TTS narration text mode (D26, global UI pref) ─────────────────────────

import { isNarrationTextMode, type NarrationTextMode } from "./tts/narration-text.js";

const TTS_NARRATION_MODE_KEY = "vibe-tavern.tts-narration-mode";

export { TTS_NARRATION_MODE_KEY };

/** D26 default: "full" — asterisk spans are mechanically indistinguishable
 *  between stage directions and emphasis, so the safe default speaks every
 *  word (markers stripped). Unknown/corrupt stored values also heal to "full". */
export function readTtsNarrationMode(): NarrationTextMode {
  try {
    const raw = window.localStorage.getItem(TTS_NARRATION_MODE_KEY);
    return isNarrationTextMode(raw) ? raw : "full";
  } catch {
    return "full";
  }
}

export function persistTtsNarrationMode(mode: NarrationTextMode): void {
  try {
    window.localStorage.setItem(TTS_NARRATION_MODE_KEY, mode);
  } catch {
    // Ignore narration-mode persistence failures.
  }
}

// ─── The read-only program folder's start notice (DS-14.3) ──────────────────

const READONLY_NOTICE_DISMISSED_KEY = "vibe-tavern.readonly-notice-dismissed";

export { READONLY_NOTICE_DISMISSED_KEY };

/**
 * DS-14.3's "shown once" memory (`notice_program_readonly_*`): the stored
 * value IS the dismissed (programDir, dataDir) pair as its JSON — the notice
 * shows again exactly when either path changed, never on a same-pair boot.
 * A missing or unparseable value reads as never dismissed (the notice
 * shows); both accessors are guarded like the ones above.
 */
export function readReadonlyNoticeDismissedPair(): string | null {
  try {
    const raw = window.localStorage.getItem(READONLY_NOTICE_DISMISSED_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2 || parsed.some((entry) => typeof entry !== "string")) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function persistReadonlyNoticeDismissedPair(programDir: string, dataDir: string): void {
  try {
    window.localStorage.setItem(READONLY_NOTICE_DISMISSED_KEY, JSON.stringify([programDir, dataDir]));
  } catch {
    // Ignore persistence failures (private mode / quota) — the notice only
    // shows again, it never blocks the app.
  }
}
