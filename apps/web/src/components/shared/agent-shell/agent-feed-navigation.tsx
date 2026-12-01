/** SQC-5c: search intents meet the CURRENT covered feed and keyed render units.
 * No fetching, DOM row lookup, scroll geometry, body cache or second reconciler:
 * the existing scroller core owns seeking, actual mount/settlement and alignment.
 * The approved mockup contributes only its brief, soft, stripe-free highlight. */
import { useLayoutEffect, useMemo, useRef } from "react";
import { matchesSidechatSearchQuery } from "@vibe-tavern/domain";
import type { MessageScrollerCoreApi } from "../../chat/message-scroller-core.js";
import { compareAgentFeedOrderPositions, type AgentFeedReconcileState } from "./agent-feed-reconcile.js";
import { agentFeedMessageUnitId, type AgentFeedRenderUnit } from "./agent-feed-window.js";
import type { SidechatSearchRevealIntent, useSidechatSearch } from "./use-sidechat-search.js";

export interface AgentFeedSearchNavigation {
  /** Actual owner/session identity, using agentFeedSessionKey, not a saved hint. */
  sessionKey: string;
  search: Pick<ReturnType<typeof useSidechatSearch>,
    "isOpen" | "query" | "composing" | "validation" | "results" | "reveal" | "reportReveal" | "cancelReveal">;
}
interface NavigationProps {
  navigation: AgentFeedSearchNavigation | undefined;
  threadId: string;
  feed: AgentFeedReconcileState | null;
  units: readonly AgentFeedRenderUnit[];
  displayIds: readonly string[];
  api: MessageScrollerCoreApi | null;
}
type Inspection = { status: "wait" | "cancel" | "changed" | "missing" } | { status: "ready"; index: number };

function inspect(props: NavigationProps, intent: SidechatSearchRevealIntent): Inspection {
  const { navigation, threadId, feed, units, displayIds } = props;
  const search = navigation?.search;
  const reveal = search?.reveal;
  if (!navigation || !search?.isOpen || search.composing || !search.validation.ok
    || search.validation.query.key !== intent.query.key || !reveal
    || (reveal.status !== "ready" && reveal.status !== "revealed") || reveal.intent !== intent
    || navigation.sessionKey !== intent.sessionKey || threadId !== intent.threadId) return { status: "cancel" };
  const hit = search.results.find((row) => row.messageId === intent.messageId);
  if (!hit) return { status: "cancel" };
  if (!feed || feed.threadId !== threadId || feed.historyEpoch === null || feed.historyEpoch < intent.historyEpoch) return { status: "wait" };
  if (feed.historyEpoch !== intent.historyEpoch) return { status: "changed" };
  const window = feed.windows.find((candidate) => compareAgentFeedOrderPositions(candidate.oldest, hit.position) <= 0
    && compareAgentFeedOrderPositions(hit.position, candidate.newest) <= 0);
  if (!window) return { status: "wait" }; // A disjoint/unfetched range proves no deletion.
  if (window.stale) return { status: "changed" };
  const message = window.messages.find((row) => row.id === intent.messageId && row.threadId === threadId);
  if (!message) return { status: "missing" };
  if ((message.role !== "user" && message.role !== "assistant") || !matchesSidechatSearchQuery(message.content, intent.query)) return { status: "changed" };
  const unitId = agentFeedMessageUnitId(message.id);
  const unit = units.find((row) => row.kind === "message" && row.unitId === unitId
    && row.message.threadId === threadId && row.message.content === message.content);
  const index = displayIds.indexOf(unitId);
  return unit && index >= 0 ? { status: "ready", index } : { status: "wait" };
}
interface NavigationLifetime {
  intent: SidechatSearchRevealIntent;
  rawQuery: string;
  active: boolean;
  landed: boolean;
  failed: boolean;
  attempt: AbortController | null;
  animation: Animation | null;
}
function stop(lifetime: NavigationLifetime): void {
  lifetime.attempt?.abort(); lifetime.attempt = null;
  lifetime.animation?.cancel(); lifetime.animation = null;
}

/** Mounted in the existing core's overlay; adds no visual container or scroller. */
export function AgentFeedNavigation(props: NavigationProps) {
  const { navigation, threadId, feed, units, displayIds, api } = props;
  const reveal = navigation?.search.reveal;
  const candidate = reveal?.status === "ready" || reveal?.status === "revealed" ? reveal.intent : null;
  // Recheck source bodies/query/window authority in THIS render; async work
  // retains only this small verdict, never a previous feed/body snapshot.
  const inspection: Inspection = candidate ? inspect(props, candidate) : { status: "cancel" };
  const intent = candidate && inspection.status !== "cancel" ? candidate : null;
  // Referential scope prevents A -> B -> A from reviving a parked completion.
  const scope = useMemo(() => ({}), [navigation?.sessionKey, threadId]);
  const lifetime = useMemo<NavigationLifetime | null>(() => intent
    ? { intent, rawQuery: navigation!.search.query, active: true, landed: false, failed: false, attempt: null, animation: null }
    : null, [scope, intent]);
  const view = { lifetime, inspection, api, rawQuery: navigation?.search.query, reportReveal: navigation?.search.reportReveal };
  const current = useRef<typeof view | null>(null);
  current.current = view;

  useLayoutEffect(() => {
    // Development effect replay restores metadata, not the first feed's bodies.
    current.current ??= view;
    if (lifetime) lifetime.active = true;
    return () => {
      if (lifetime) { lifetime.active = false; stop(lifetime); }
      if (current.current?.lifetime === lifetime) current.current = null;
    };
  }, [lifetime]);

  useLayoutEffect(() => {
    if (!lifetime || lifetime.failed) return;
    if (view.rawQuery !== lifetime.rawQuery) { lifetime.failed = true; stop(lifetime); return; }
    const report = (status: "missing" | "changed") => {
      if (!lifetime.active || current.current?.lifetime !== lifetime || lifetime.failed) return;
      lifetime.failed = true; stop(lifetime);
      current.current.reportReveal?.(lifetime.intent.id, { status });
    };
    const state = inspection;
    if (state.status === "missing" || state.status === "changed") { report(state.status); return; }
    if (state.status !== "ready" || lifetime.landed || !api?.scrollerElement) return;
    const controller = new AbortController();
    lifetime.attempt?.abort(); lifetime.attempt = controller;
    const isCurrent = () => {
      const view = current.current;
      if (!view || view.lifetime !== lifetime || !lifetime.active || lifetime.failed || controller.signal.aborted
        || view.rawQuery !== lifetime.rawQuery) return false;
      const next = view.inspection;
      if (next.status === "missing" || next.status === "changed") { report(next.status); return false; }
      return next.status === "ready" && next.index === state.index;
    };
    const unitId = agentFeedMessageUnitId(lifetime.intent.messageId);
    api.scrollToItem(state.index, (target) => {
      if (!isCurrent() || lifetime.landed) return;
      lifetime.landed = true;
      lifetime.animation?.cancel();
      const animation = target.animate([{ backgroundColor: "var(--accent-dim)" }, { backgroundColor: "transparent" }], { duration: 800, easing: "ease-out" });
      lifetime.animation = animation;
      animation.addEventListener("finish", () => { if (lifetime.animation === animation) lifetime.animation = null; }, { once: true });
      current.current?.reportReveal?.(lifetime.intent.id, { status: "revealed" });
    }, {
      signal: controller.signal, keepDetached: true, waitForMount: true, isCurrent,
      acceptTarget: (target) => isCurrent() && target.dataset.scrollerMessageId === unitId
        && current.current?.api?.scrollerElement?.contains(target) === true,
      onUnavailable: () => {
        if (!isCurrent()) return;
        lifetime.failed = true; stop(lifetime);
        current.current?.reportReveal?.(lifetime.intent.id, {
          status: "failure", error: "The search target did not mount in the current feed layout.",
        });
      },
    });
    return () => controller.abort();
  }, [lifetime, api?.scrollToItem, api?.scrollerElement, feed, units, displayIds, navigation?.search.query]);
  return null;
}
