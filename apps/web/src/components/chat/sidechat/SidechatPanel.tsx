/**
 * The desktop sidechat panel (SIDECHAT_PLAN, Wave 4 / SC-14) — the FIRST unit
 * where the sidechat becomes VISIBLE to the user.
 *
 * Registered as the `rightPanel` slot of the rp play package (`rightPanel:
 * "Sidechat"` in chat-mode-registry); `useShellSurface` renders it DESKTOP-ONLY
 * as a sibling column to `<main>` in AppShell (same slot contract as the
 * co-author editor). The named import below executes `sidechat-host.tsx` as a
 * side effect — module-load registration of the `sidechat-ooc` host fires, so
 * the `AgentShell` mounted here resolves its descriptor.
 *
 * - Rendered ONLY where the served-modes selector allows (a co-author chat has
 *   no sidechat — nothing hard-codes the chat mode) and never on mobile (SC-15
 *   owns the mobile tabs) or while no chat+branch is active.
 * - Open state is per chat (`vt.sidechat.open.<chatId>`, default closed) and
 *   lives in the shared `sidechat-open-store.ts` (SC-18a) — the hook below
 *   re-reads on chat switch and never writes the previous chat's value
 *   under the new chat's key.
 * - Width is one global numeric preference (`vt.sidechat.width`, default 400,
 *   min 320, max 50% of the viewport) shared by all chats — owned by the
 *   RP shell's shared layout (live-max clamp without touching stored intent).
 *   Outside that shell the shared pane retains its persisted-width fallback.
 * - The closed tab is an overlay straddling nothing: it sits fully inside the
 *   chat column's right edge (the AppShell root clips anything past the edge),
 *   24 px wide and 44 px tall at vertical center — message text (centered,
 *   max-width) and the input (bottom, centered) stay clear; only a 44 px
 *   stretch of the scrollbar track is overlaid, the track stays usable above
 *   and below. Reserving layout space instead would shift the chat on every
 *   toggle.
 * - Sizing, drag and open/close motion live in the shared `ResizableSidePane`
 *   primitive (SC-16b): the left-edge drag line (the GalleryViewer
 *   viewport-pan pattern), the width glide on the rail flyouts' curve, the
 *   double-click reset — no copy of that code remains here.
 * - Panel content is the `AgentShell` chat-only form EXACTLY (the host has no
 *   editor pane, so the shell renders the mini-app assistant's chat pane with
 *   no restyle): session switcher, meter, profile gear, model picker,
 *   checklist, plan block, feed, input.
 * - LAG-1: the panel is a `memo` boundary (the MessageBlock pattern — no
 *   props, so any parent re-render stops here) and its snapshot selectors are
 *   the primitives it reads (chat id/mode, branch id), not the whole
 *   activeChat/activeBranch objects. Pinned by app-shell-render-isolation.test.tsx.
 */
import { memo } from "react";
import { AgentShell } from "../../shared/agent-shell/AgentShell.js";
import { ResizableSidePane } from "../../shared/resizable-side-pane.js";
import { useT } from "../../../i18n/context.js";
import { useSidechatOpen } from "../../../stores/sidechat-open-store.js";
import { SIDECHAT_AGENT_KIND } from "../../../api/agent-kind-served-modes.js";
// Module-load registration of the `sidechat-ooc` host (SC-13b) — the shell
// below resolves its descriptor by kind at render time.
import { SIDECHAT_OPEN_KEY_PREFIX } from "./sidechat-host.js";
import { EDGE_PANE_GROUP, SidechatHandle } from "./SidechatHandle.js";
import { useSidechatEligibility } from "./use-sidechat-eligibility.js";
import { SIDECHAT_DEFAULT_WIDTH, SIDECHAT_WIDTH_KEY, useDesktopSidebarLayout } from "../../layout/rp-sidebar-layout.js";
import { SIDECHAT_MIN_WIDTH } from "../../../lib/desktop-sidebar-geometry.js";
export { SIDECHAT_DEFAULT_WIDTH, SIDECHAT_WIDTH_KEY } from "../../layout/rp-sidebar-layout.js";
export { SIDECHAT_MIN_WIDTH } from "../../../lib/desktop-sidebar-geometry.js";

// Re-exported for any importer that reached the key through the panel — the
// single spelling lives in `sidechat-host.ts` (shared with the mobile tabs).
export { SIDECHAT_OPEN_KEY_PREFIX };

export const SidechatPanel = memo(function SidechatPanel() {
  const { t } = useT();
  const layout = useDesktopSidebarLayout();
  // LAG-1: primitive selectors — the whole activeChat/activeBranch objects
  // swapped on every snapshot ingest, re-rendering the full shell for nothing
  // (the panel reads only the chat id/mode and the branch id below).
  const { chatId, owner, eligible } = useSidechatEligibility();
  const [open, setOpen] = useSidechatOpen(chatId);

  if (!eligible || owner === null) return null;

  const label = t("sidechat_toggle_label");

  return (
    <ResizableSidePane
      open={open}
      {...(layout ? { managedWidth: layout.right } : { storageKey: SIDECHAT_WIDTH_KEY })}
      defaultWidth={SIDECHAT_DEFAULT_WIDTH}
      minWidth={SIDECHAT_MIN_WIDTH}
      resizeEdge="left"
      className={`${EDGE_PANE_GROUP} border-l border-border/50 bg-surface`}
      panelTestId="sidechat-panel"
      resizeHandleTestId="sidechat-resize"
      slideTestId="sidechat-slide"
      // The closed affordance lives in `SidechatHandle` (shared with SC-15's
      // mobile tabs) — same markup, same key, no fork; the pane renders it
      // once the close glide ends.
      closedView={<SidechatHandle variant="desktop" label={label} onOpen={() => setOpen(true)} />}
    >
      {/* Close handle on the panel's left edge (vertically centered); it sits
          above the drag line, so a press on the handle toggles instead. */}
      <SidechatHandle variant="panel-close" label={label} onToggle={() => setOpen(false)} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <AgentShell kind={SIDECHAT_AGENT_KIND} owner={owner} isMobile={false} visible={open} />
      </div>
    </ResizableSidePane>
  );
});
