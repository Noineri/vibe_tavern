import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { useT } from "../../i18n/context.js";
import { useCharacterStore, type ConfirmDialogTone } from "../../stores/character-store.js";
import { Modal } from "./Modal.js";
import { ScrollArea } from "./scroll-area.js";

/** Shared core of the neutral-outline button chrome (the calm secondary) —
 *  ONLY the utilities every arm composes verbatim. Per-arm specifics (size,
 *  padding, text size/color, hover) stay in each arm: `cn` is join-only (no
 *  tailwind-merge), so a conflicting utility in the core would coexist with
 *  the arm's own and resolve by stylesheet order (CF13). Arms: `CANCEL_BTN_CLS`
 *  below and AP-18's `STARTER_BTN_CLS` (`agent-shell/AgentEmptyState.tsx`). */
export const SECONDARY_OUTLINE_CORE =
  "cursor-pointer rounded-md border border-border bg-transparent font-ui transition-colors";
/** Cancel / neutral-outline button chrome (also the calm secondary). */
const CANCEL_BTN_CLS = cn(SECONDARY_OUTLINE_CORE, "h-8 px-3.5 text-[calc(var(--ui-fs)-1px)] text-t3 duration-150 hover:text-t1");
/** Danger primary (the destructive default). */
const PRIMARY_DESTRUCTIVE_CLS =
  "h-8 cursor-pointer rounded-md border-0 bg-danger px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-danger transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40";
/** Accent primary (the calm tone) — the app's primary-button canon. */
const PRIMARY_CALM_CLS =
  "h-8 cursor-pointer rounded-md border-0 bg-accent px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40";
// OF-8: both primaries carry the disabled dimming (`confirmDisabled`, OF-5 —
// the trace cleanup's delete waits for its preview) so a disabled confirm
// LOOKS disabled instead of staying ready-to-press. The two utilities are
// PromptModal's footer primary verbatim — the mirrored sibling (same chrome,
// `disabled` while its input is empty); AvatarCropModal's 37px confirm dims
// the same way (`disabled:opacity-50`). Inert on the shell renderer, whose
// primary is never disabled.
/** Danger-outline secondary (the destructive default). */
const SECONDARY_DESTRUCTIVE_CLS =
  "h-8 cursor-pointer rounded-md border border-danger bg-transparent px-3.5 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-danger transition-colors duration-150 hover:bg-danger/10";
/** Calm secondary: neutral, Cancel's outline style verbatim. */
const SECONDARY_CALM_CLS = CANCEL_BTN_CLS;

// SU-11/P item 1 (owner's answer of 2026-12-07): the panel fits a phone. The
// fixed width carries the repository's viewport clamp (a 16px margin on each
// side — `w-[min(380px,calc(100vw-32px))]`, the RecoveryRestoreDialog /
// provider-helper-setup idiom) and the height is bounded the same way; the
// panel is a flex column whose title+body scroll on the shared thin
// ScrollArea lane (the attachment-text-viewer shape: the ScrollArea root
// shrinks inside the panel column) while the button row stays fixed below
// the region — the last button is reachable on a 360x640 phone at a 22px UI
// font. When everything fits (the normal case) the window looks exactly as
// before: same width, same paddings, same spacing, no scrollbar.
const PANEL_SINGLE_CLS = "w-[min(380px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] flex flex-col rounded-lg border border-border bg-surface p-7 text-center shadow-xl";
const PANEL_MULTI_CLS = "w-[min(440px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] flex flex-col rounded-lg border border-border bg-surface p-7 text-center shadow-xl";
const ROW_EXPLICIT_CLS = "flex flex-wrap justify-center gap-2.5";
const ROW_SHELL_SINGLE_CLS = "flex justify-center gap-2.5";

/** The scrolling body both renderers share: the title stays WITH the body
 *  (a confirmation is read from its title) inside the region, the button row
 *  is rendered by the caller after it, outside. The region carries no extra
 *  classes — its root already shrinks in the panel column (`min-h-0 flex
 *  flex-col overflow-hidden` baked), so the panel's max-h cap bounds it and
 *  a tall body scrolls instead of pushing the buttons off the screen.
 *  SU-12/B item 5: both texts carry `break-words` — the region clips X, so
 *  an unbreakable run (a long path in a server's message) used to be cut
 *  off sideways; now it wraps anywhere it must and stays readable. */
function ConfirmBody({ title, body }: { readonly title: ReactNode; readonly body: ReactNode }) {
  return (
    <ScrollArea scrollbarSize="thin">
      <div className="mb-2 break-words text-[calc(var(--ui-fs)+2px)] leading-6 font-medium text-t1">
        {title}
      </div>
      <div className="mb-6 break-words text-[calc(var(--ui-fs)-1px)] leading-[1.55] text-t3">
        {body}
      </div>
    </ScrollArea>
  );
}

interface DestructiveConfirmModalProps {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** Optional secondary destructive action (lesser scope than the primary).
   * Rendered as an outline-danger button between Cancel and the primary confirm.
   * Both fields must be provided together; omit both for a single-action confirm. */
  secondaryLabel?: string;
  onSecondary?: () => void;
  /** Visual tone (SC-21): `destructive` (default) renders danger throughout;
   * `calm` renders the accent primary + neutral secondary for non-dangerous
   * three-button confirms. Every existing caller omits it. */
  tone?: ConfirmDialogTone;
  /** OF-5: the confirm waits — the primary button is disabled until the state
   * the user is about to confirm has arrived (the trace cleanup's delete
   * waits for its preview's numbers; without them a confirm did nothing
   * silently). Omitted stays enabled: every existing caller keeps the old
   * behavior. */
  confirmDisabled?: boolean;
}

/** Generic destructive confirm — accepts explicit props for local use.
 *  Single-action by default; pass secondaryLabel + onSecondary for a dual-action
 *  variant (e.g. "delete this variant" vs "delete the whole message"). */
export function DestructiveConfirmModal(input: DestructiveConfirmModalProps) {
  const { t } = useT();
  const hasSecondary = Boolean(input.secondaryLabel) && Boolean(input.onSecondary);
  const tone = input.tone ?? "destructive";
  const primaryCls = tone === "calm" ? PRIMARY_CALM_CLS : PRIMARY_DESTRUCTIVE_CLS;
  const secondaryCls = tone === "calm" ? SECONDARY_CALM_CLS : SECONDARY_DESTRUCTIVE_CLS;
  return (
    <Modal open={true} onClose={input.onCancel} overlayClassName="z-[700]" hideOverlay>
      <div
        className={hasSecondary ? PANEL_MULTI_CLS : PANEL_SINGLE_CLS}
      >
        <ConfirmBody title={input.title} body={input.body} />
        <div className={ROW_EXPLICIT_CLS}>
          <button type="button"
            className={CANCEL_BTN_CLS}
            onClick={input.onCancel}
          >
            {t("cancel")}
          </button>
          {hasSecondary && (
            <button type="button"
              className={secondaryCls}
              onClick={input.onSecondary}
            >
              {input.secondaryLabel}
            </button>
          )}
          <button type="button"
            className={primaryCls}
            disabled={input.confirmDisabled ?? false}
            onClick={input.onConfirm}
          >
            {input.confirmLabel || t("confirm")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Self-contained version that reads confirmDestroy from character store. */
export function ShellDestructiveConfirmModal() {
  const { t } = useT();
  const confirmDestroy = useCharacterStore((s) => s.confirmDestroy);
  const setConfirmDestroy = useCharacterStore((s) => s.setConfirmDestroy);

  if (!confirmDestroy) return null;

  const tone = confirmDestroy.tone ?? "destructive";
  const hasSecondary = Boolean(confirmDestroy.secondaryLabel) && Boolean(confirmDestroy.onSecondary);
  const primaryCls = tone === "calm" ? PRIMARY_CALM_CLS : PRIMARY_DESTRUCTIVE_CLS;
  const secondaryCls = tone === "calm" ? SECONDARY_CALM_CLS : SECONDARY_DESTRUCTIVE_CLS;

  return (
    <Modal open={true} onClose={() => setConfirmDestroy(null)} overlayClassName="z-[700]" hideOverlay>
      <div
        className={hasSecondary ? PANEL_MULTI_CLS : PANEL_SINGLE_CLS}
      >
        <ConfirmBody title={confirmDestroy.title} body={confirmDestroy.body} />
        <div className={hasSecondary ? ROW_EXPLICIT_CLS : ROW_SHELL_SINGLE_CLS}>
          <button type="button"
            className={CANCEL_BTN_CLS}
            onClick={() => setConfirmDestroy(null)}
          >
            {t("cancel")}
          </button>
          {hasSecondary && (
            <button type="button"
              className={secondaryCls}
              onClick={() => {
                confirmDestroy!.onSecondary!();
                setConfirmDestroy(null);
              }}
            >
              {confirmDestroy.secondaryLabel}
            </button>
          )}
          <button type="button"
            className={primaryCls}
            onClick={() => {
              confirmDestroy!.onConfirm();
              setConfirmDestroy(null);
            }}
          >
            {confirmDestroy.confirmLabel || t("confirm")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
