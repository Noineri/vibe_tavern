import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useT } from "../../i18n/context.js";
import { getChatModePackage, hasBuildSurface } from "../../lib/chat-mode-registry.js";
import { resolveDesktopSidebarGeometry, SIDEBAR_MIN_WIDTH, MAIN_COLUMN_MIN_WIDTH, SIDECHAT_MIN_WIDTH } from "../../lib/desktop-sidebar-geometry.js";
import { useNavigationStore } from "../../stores/index.js";
import { useSidebarDisplayStore } from "../../stores/sidebar-display-store.js";
import { useSidechatOpen } from "../../stores/sidechat-open-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useSidechatEligibility } from "../chat/sidechat/use-sidechat-eligibility.js";

/** Storage key for the one global width preference (all chats share it). */
export const SIDECHAT_WIDTH_KEY = "vt.sidechat.width";
/** Default panel width (px) — plan-settled, not an agent-chosen number. */
export const SIDECHAT_DEFAULT_WIDTH = 400;

function readSidechatWidth(): number {
  try {
    const stored = localStorage.getItem(SIDECHAT_WIDTH_KEY);
    const width = stored === null ? SIDECHAT_DEFAULT_WIDTH : Number(stored);
    return Number.isFinite(width) ? Math.max(SIDECHAT_MIN_WIDTH, width) : SIDECHAT_DEFAULT_WIDTH;
  } catch {
    return SIDECHAT_DEFAULT_WIDTH;
  }
}

interface ManagedWidth {
  width: number;
  maxWidth: number;
  label: string;
  onWidthChange: (width: number) => void;
  onReset: () => void;
  alwaysPresent?: boolean;
  disabled?: boolean;
  onPresenceChange?: (present: boolean) => void;
}

interface DesktopSidebarLayout {
  left: ManagedWidth;
  right: ManagedWidth;
  forcedStrip: boolean;
  collapsed: boolean;
}

const LayoutContext = createContext<DesktopSidebarLayout | null>(null);
export function useDesktopSidebarLayout(): DesktopSidebarLayout | null {
  return useContext(LayoutContext);
}

export function DesktopSidebarLayoutProvider({ children, shellWidth, viewportWidth, themeWidth, rightOpen, enabled = true, rightEnabled = true }: {
  children: ReactNode;
  shellWidth: number;
  viewportWidth: number;
  themeWidth: number;
  rightOpen: boolean;
  enabled?: boolean;
  rightEnabled?: boolean;
}): ReactElement {
  const { t } = useT();
  const collapsed = useNavigationStore((state) => state.sidebarCollapsed);
  const preferredWidth = useSidebarDisplayStore((state) => state.preferredWidth);
  const setPreferredWidth = useSidebarDisplayStore((state) => state.setPreferredWidth);
  const resetPreferredWidth = useSidebarDisplayStore((state) => state.resetPreferredWidth);
  const [rightWidth, setRightWidthState] = useState(readSidechatWidth);
  const setRightWidth = useCallback((width: number): void => {
    if (!Number.isFinite(width)) return;
    const nextWidth = Math.max(SIDECHAT_MIN_WIDTH, width);
    setRightWidthState(nextWidth);
    try {
      localStorage.setItem(SIDECHAT_WIDTH_KEY, String(nextWidth));
    } catch {
      // The in-memory preference still works when storage is unavailable.
    }
  }, []);
  const [rightPresent, setRightPresent] = useState(rightOpen);
  useEffect(() => { if (!rightEnabled) setRightPresent(false); }, [rightEnabled]);
  const reserveRight = rightEnabled && (rightOpen || rightPresent);
  const geometry = resolveDesktopSidebarGeometry({ shellWidth, viewportWidth, themeWidth, preferredLeftWidth: preferredWidth,
    preferredRightWidth: rightWidth, rightPresent: reserveRight, manuallyCollapsed: collapsed });
  const leftMax = Math.max(SIDEBAR_MIN_WIDTH, Math.min(geometry.leftMaxWidth, shellWidth - MAIN_COLUMN_MIN_WIDTH - (reserveRight ? SIDECHAT_MIN_WIDTH : 0)));
  const rightMax = Math.max(SIDECHAT_MIN_WIDTH, Math.min(Math.floor(viewportWidth / 2), shellWidth - geometry.leftWidth - MAIN_COLUMN_MIN_WIDTH));
  const value = useMemo<DesktopSidebarLayout>(() => ({
    collapsed: collapsed || geometry.forcedStrip,
    forcedStrip: geometry.forcedStrip,
    left: { width: geometry.leftWidth, maxWidth: leftMax, label: t("sidebar_resize_label"), onWidthChange: setPreferredWidth,
      onReset: resetPreferredWidth, alwaysPresent: true, disabled: collapsed || geometry.forcedStrip },
    right: { width: geometry.rightWidth, maxWidth: rightMax, label: t("resize_pane_label"), onWidthChange: setRightWidth,
      onReset: () => setRightWidth(SIDECHAT_DEFAULT_WIDTH), onPresenceChange: setRightPresent },
  }), [collapsed, geometry.forcedStrip, geometry.leftWidth, geometry.rightWidth, leftMax, rightMax, resetPreferredWidth, setPreferredWidth, setRightWidth, t]);
  return <LayoutContext.Provider value={enabled ? value : null}>{children}</LayoutContext.Provider>;
}

export function RpSidebarLayout({ children, theme }: { children: ReactNode; theme: string }): ReactElement {
  const rootRef = useRef<HTMLDivElement>(null);
  const [measurement, setMeasurement] = useState({ width: window.innerWidth, viewportWidth: window.innerWidth, themeWidth: SIDEBAR_MIN_WIDTH });
  const mobile = useIsMobile();
  const mode = useNavigationStore((state) => state.mode);
  const chatMode = useSnapshotStore((state) => state.activeChat?.mode ?? "rp");
  const { chatId, eligible } = useSidechatEligibility();
  const [open] = useSidechatOpen(chatId);
  const pkg = getChatModePackage(chatMode);
  const slot = mode === "build" && hasBuildSurface(chatMode) && pkg.build ? pkg.build : pkg.play;
  const enabled = !mobile && slot.leftChrome === "default";
  const rightEnabled = enabled && slot.rightPanel === "Sidechat" && eligible;
  const rightOpen = rightEnabled && open;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const width = root.getBoundingClientRect().width || window.innerWidth;
      const themeWidth = Number.parseFloat(getComputedStyle(root).getPropertyValue("--sw")) || SIDEBAR_MIN_WIDTH;
      const viewportWidth = window.innerWidth;
      setMeasurement((previous) => previous.width === width && previous.viewportWidth === viewportWidth && previous.themeWidth === themeWidth
        ? previous : { width, viewportWidth, themeWidth });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(root);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [theme]);
  return <div ref={rootRef} className="chat-shell flex text-t1 font-ui" style={{ height: "100dvh", paddingBottom: "env(safe-area-inset-bottom, 0px)", overflow: "hidden" }}>
    <DesktopSidebarLayoutProvider shellWidth={measurement.width} viewportWidth={measurement.viewportWidth} themeWidth={measurement.themeWidth} rightOpen={rightOpen} enabled={enabled} rightEnabled={rightEnabled}>{children}</DesktopSidebarLayoutProvider>
  </div>;
}
