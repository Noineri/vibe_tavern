import type { VirtuosoHandle } from "react-virtuoso";
import type { ExplicitNavigationOptions, StickToBottom } from "./use-stick-to-bottom.js";

export interface MessageJumpNavigation extends ExplicitNavigationOptions {
  /** Recheck application authority before a delayed seek or keyed landing. */
  isCurrent?: () => boolean;
  acceptTarget?: (target: HTMLElement) => boolean;
  /** A settled seek is not proof of deletion when its row never mounted. */
  onUnavailable?: () => void;
  /** With an owned signal, wait for the keyed React mount after seek settles. */
  waitForMount?: boolean;
}

export interface MessageJumpOptions {
  index: number;
  displayIds: readonly string[];
  stableTailStartIndex: number;
  scroller: HTMLElement | null;
  virtualizer: Pick<VirtuosoHandle, "scrollIntoView"> | null;
  beginExplicitNavigation: StickToBottom["beginExplicitNavigation"];
  onLand?: (target: HTMLElement) => void;
  navigation?: MessageJumpNavigation;
}

/** DOM lookup stays list-scoped; scroll writes and pin ownership stay in the controller. */
export function jumpToMessage({ index, displayIds, stableTailStartIndex, scroller, virtualizer, beginExplicitNavigation, onLand, navigation }: MessageJumpOptions): void {
  if (navigation?.signal?.aborted || navigation?.isCurrent?.() === false) return;
  if (!scroller || !Number.isInteger(index) || index < 0 || index >= displayIds.length) return;
  if (index < stableTailStartIndex && !virtualizer) return;
  const id = displayIds[index];
  const finish = beginExplicitNavigation(navigation);
  const isCurrent = () => !navigation?.signal?.aborted && finish.isCurrent?.() !== false && navigation?.isCurrent?.() !== false;
  // Virtuoso 4.x imperative seeks use ARRAY coordinates even when renderItem
  // indexes are shifted by firstItemIndex (verified against 4.18.23 source).
  let mountObserver: MutationObserver | null = null;
  const stopWaiting = () => {
    mountObserver?.disconnect(); mountObserver = null;
    navigation?.signal?.removeEventListener("abort", stopWaiting);
  };
  const done = () => {
    if (!isCurrent()) { stopWaiting(); return; }
    const target = Array.from(scroller.querySelectorAll<HTMLElement>("[data-scroller-message-id]"))
      .find((node) => node.dataset.scrollerMessageId === id);
    if (!target && navigation?.waitForMount && navigation.signal) {
      if (!mountObserver) {
        mountObserver = new MutationObserver(done);
        mountObserver.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-scroller-message-id"] });
        navigation.signal.addEventListener("abort", stopWaiting, { once: true });
      }
      return;
    }
    stopWaiting();
    if (target && navigation?.acceptTarget?.(target) === false) { finish(); return; }
    if (!finish(target)) return;
    if (target) onLand?.(target);
    else navigation?.onUnavailable?.();
  };
  if (index >= stableTailStartIndex) done();
  else virtualizer?.scrollIntoView({
    index, align: "start", behavior: "auto",
    calculateViewLocation: ({ itemTop, viewportTop }) => {
      if (!isCurrent()) return null;
      if (navigation?.signal && finish.seekBy) {
        // scrollToIndex's internal measurement retries bypass this callback
        // and cannot be aborted. Use only Virtuoso's estimate; the SAME core
        // owns one seek and the later keyed-mount alignment, with no retry job.
        finish.seekBy(itemTop - viewportTop);
        return null;
      }
      return { index, align: "start", behavior: "auto" };
    },
    done,
  });
}
