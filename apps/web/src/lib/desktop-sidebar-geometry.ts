export const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_DEFAULT_WIDTH = 300;
export const SIDEBAR_WIDE_THRESHOLD = 380;
export const SIDEBAR_MAX_WIDTH = 600;
export const SIDEBAR_STRIP_WIDTH = 54;
export const MAIN_COLUMN_MIN_WIDTH = 320;
export const SIDECHAT_MIN_WIDTH = 320;

export interface DesktopSidebarGeometryInput {
  shellWidth: number;
  viewportWidth: number;
  preferredLeftWidth: number | null;
  themeWidth: number;
  preferredRightWidth: number;
  rightPresent: boolean;
  manuallyCollapsed: boolean;
}

export interface DesktopSidebarGeometry {
  leftWidth: number;
  rightWidth: number;
  leftMaxWidth: number;
  forcedStrip: boolean;
  wide: boolean;
}

export function resolveDesktopSidebarGeometry(input: DesktopSidebarGeometryInput): DesktopSidebarGeometry {
  const leftMaxWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(input.shellWidth / 2)));
  const requestedLeft = Math.min(leftMaxWidth, Math.max(SIDEBAR_MIN_WIDTH, input.preferredLeftWidth ?? Math.max(SIDEBAR_DEFAULT_WIDTH, input.themeWidth)));
  const rightMaxWidth = Math.max(SIDECHAT_MIN_WIDTH, Math.floor(input.viewportWidth / 2));
  const requestedRight = Math.min(rightMaxWidth, Math.max(SIDECHAT_MIN_WIDTH, input.preferredRightWidth));
  const rightFloor = input.rightPresent ? SIDECHAT_MIN_WIDTH : 0;
  const forcedStrip = !input.manuallyCollapsed
    && input.shellWidth < SIDEBAR_MIN_WIDTH + MAIN_COLUMN_MIN_WIDTH + rightFloor;
  const collapsed = input.manuallyCollapsed || forcedStrip;
  const leftTarget = collapsed ? SIDEBAR_STRIP_WIDTH : requestedLeft;
  const rightWidth = input.rightPresent
    ? Math.max(SIDECHAT_MIN_WIDTH, Math.min(requestedRight, input.shellWidth - leftTarget - MAIN_COLUMN_MIN_WIDTH))
    : 0;
  const leftWidth = collapsed
    ? SIDEBAR_STRIP_WIDTH
    : Math.max(SIDEBAR_MIN_WIDTH, Math.min(requestedLeft, input.shellWidth - rightWidth - MAIN_COLUMN_MIN_WIDTH));

  return { leftWidth, rightWidth, leftMaxWidth, forcedStrip, wide: !collapsed && leftWidth >= SIDEBAR_WIDE_THRESHOLD };
}
