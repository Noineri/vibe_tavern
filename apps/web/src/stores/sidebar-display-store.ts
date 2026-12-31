import { create, type StoreApi, type UseBoundStore } from "zustand";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "../lib/desktop-sidebar-geometry.js";

export const SIDEBAR_DISPLAY_STORAGE_KEY = "vt.sidebar.display";

export interface SidebarDisplayPreferences {
  preferredWidth: number | null;
  wideView: "list" | "tiles";
  tileSize: "small" | "medium" | "large";
  density: "normal" | "roomy";
  previewsVisible: boolean;
}

export interface SidebarDisplayStore extends SidebarDisplayPreferences {
  setPreferredWidth: (width: number) => void;
  resetPreferredWidth: () => void;
  setWideView: (view: SidebarDisplayPreferences["wideView"]) => void;
  setTileSize: (size: SidebarDisplayPreferences["tileSize"]) => void;
  setDensity: (density: SidebarDisplayPreferences["density"]) => void;
  setPreviewsVisible: (visible: boolean) => void;
}

interface SidebarStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

const DEFAULT_PREFERENCES: SidebarDisplayPreferences = {
  preferredWidth: null,
  wideView: "tiles",
  tileSize: "medium",
  density: "normal",
  previewsVisible: false,
};

function readPreferences(storage: SidebarStorage): SidebarDisplayPreferences {
  try {
    const raw: unknown = JSON.parse(storage.getItem(SIDEBAR_DISPLAY_STORAGE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...DEFAULT_PREFERENCES };
    const value = raw as Record<string, unknown>;
    return {
      preferredWidth: typeof value.preferredWidth === "number" && Number.isFinite(value.preferredWidth)
        && value.preferredWidth >= SIDEBAR_MIN_WIDTH && value.preferredWidth <= SIDEBAR_MAX_WIDTH
        ? value.preferredWidth : null,
      wideView: value.wideView === "list" ? "list" : "tiles",
      tileSize: value.tileSize === "small" || value.tileSize === "large" ? value.tileSize : "medium",
      density: value.density === "roomy" ? "roomy" : "normal",
      previewsVisible: value.previewsVisible === true,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

const browserStorage: SidebarStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
};

export function createSidebarDisplayStore(storage: SidebarStorage = browserStorage): UseBoundStore<StoreApi<SidebarDisplayStore>> {
  return create<SidebarDisplayStore>((set, get) => {
    function updatePreferences(update: Partial<SidebarDisplayPreferences>): void {
      const current = get();
      const preferences: SidebarDisplayPreferences = {
        preferredWidth: current.preferredWidth,
        wideView: current.wideView,
        tileSize: current.tileSize,
        density: current.density,
        previewsVisible: current.previewsVisible,
        ...update,
      };
      try {
        storage.setItem(SIDEBAR_DISPLAY_STORAGE_KEY, JSON.stringify(preferences));
      } catch {
        // The in-memory choice still works if browser storage is unavailable.
      }
      set(preferences);
    }
    return {
      ...readPreferences(storage),
      setPreferredWidth: (width) => {
        if (!Number.isFinite(width)) return;
        updatePreferences({ preferredWidth: Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)) });
      },
      resetPreferredWidth: () => updatePreferences({ preferredWidth: null }),
      setWideView: (wideView) => updatePreferences({ wideView }),
      setTileSize: (tileSize) => updatePreferences({ tileSize }),
      setDensity: (density) => updatePreferences({ density }),
      setPreviewsVisible: (previewsVisible) => updatePreferences({ previewsVisible }),
    };
  });
}

export const useSidebarDisplayStore = createSidebarDisplayStore();
