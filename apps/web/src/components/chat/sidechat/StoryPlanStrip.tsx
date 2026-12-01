/**
 * StoryPlanStrip (DIRECTOR_MODE_PLAN DR-11) — the chat column's story-plan
 * row: the active branch's story plan as a compact, CONSTANT-height strip
 * pinned above the message list, shared by the desktop surface and the
 * mobile Chat pane (mount: the first child of `PlayModeChatPane`).
 *
 * The enabled story-plan add-on mounts even before a plan exists.
 *
 * Composition, not a fork: the strip is a thin mount of the shared
 * `AgentPlanSection` — the SAME `useAgentPlan` owner cache, editor modal,
 * and R4 revert write the mobile sidechat pane uses — extended with the
 * strip's curtain extras: no editor button in the collapsed row (§1),
 * check-now label (`story_plan_check_now`) before the editor button in the curtain header (§5's
 * interleaved order, the panel's `headerActionsBefore` slot), and
 * call-the-director label (`story_plan_call_director`) through the `actions` slot (the row's text-button
 * chrome, `agentPlanTextButtonCls`).
 *
 * Seams — each ONE path, never a second:
 * - plan: `useAgentPlan` (chatBranch owner = chat + active branch) — the
 *   section's own subscription; the strip only REFRESHES that entry
 *   (`refreshAgentPlan`) whenever the chat's objective state changes in the
 *   snapshot (the same seam the objective zone reads). The tracker executes
 *   the current event and the server's follow-back writes completed
 *   statuses into the plan row — the re-GET is how the row learns the next
 *   event; there is no second fetch path and no second objective
 *   derivation.
 * - passed-check flash (R4): the projection copies plan event ids into
 *   goal ids 1:1 (`projectStoryPlanGoals`), so a goal-status transition of
 *   the plan's CURRENT event IS "the check passed this event" — the strip
 *   shows the passed-check flash (`agent_plan_story_flash_done`) on the success tint for ~6 s, then the
 *   refreshed plan's next event. No toast (§4).
 * - promotion flash (DK-9, mockup §6): the SAME mechanism's second tone —
 *   when the server's clock advance (advanceByClock via the scene-record
 *   observer) promoted a due dated event to the current one, the refreshed
 *   plan's new current (dated + due, no live success flash) flashes
 *   `story_cal_flash_promoted` ("It is time: <event>") on the ACCENT tint
 *   for ~6 s (the parked-timer pattern; instant under reduced motion — the
 *   tone swap is a plain class change). The two tones are mutually
 *   exclusive per change: the success tone is decided first (the objective
 *   revision precedes the refresh GET that delivers a promotion) and the
 *   promotion listener skips while any flash is live.
 * - streaming: the sidechat turn's `isSending` is controller-local state;
 *   the shell's controller mirrors it (keyed by owner) into
 *   `useAgentStreamingStore` — a one-way derived view; the strip subscribes
 *   for the sidechat of the same chat+branch and disables the call-director
 *   action while it streams (§4).
 * - check-now (`story_plan_check_now`, P3): the goal tracker's EXISTING manual check —
 *   `checkObjectiveCompletionAction`, the same api-action the objective
 *   zone's check button runs, moved here from the message headers (§8).
 *
 * DR-12: the strip owns the call itself — it already reads the active
 * chat/branch from the snapshot, so `onCallDirector` stays an override
 * (tests / future callers) and the default handler runs the
 * `callDirector` store action (open + switch + one queued message). The
 * button is ENABLED while a handler exists (always, since DR-12) and
 * disabled only while a sidechat turn streams (§4).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { brandId, isStoryEventDue, pickCurrentPlanTask, type ChatId } from "@vibe-tavern/domain";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useAgentStreamingStore } from "../../../stores/agent-streaming-store.js";
import { checkObjectiveCompletionAction } from "../../../stores/api-actions/chat-actions.js";
import { readAgentPlan, refreshAgentPlan, subscribeAgentPlan, useAgentPlan } from "../../../hooks/use-agent-plan.js";
import { useStoryCurtainResize, STORY_CURTAIN_DEFAULT_HEIGHT } from "../../../hooks/use-story-curtain-resize.js";
import { useStorySceneClock } from "../../../hooks/use-story-scene-clock.js";
import { AgentPlanSection } from "../../shared/agent-shell/AgentPlanSection.js";
import { storyEventIconButtonCls } from "../../shared/agent-plan/AgentPlanPanel.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { Ic } from "../../shared/icons.js";
import { selectSidechatOwner } from "./sidechat-host.js";
import { agentOwnerKey } from "../../../lib/agent-host-registry.js";
import { callDirector } from "../../../stores/sidechat-call-director-store.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";

/** §4: the flash lingers ~6 s before the row moves to the next event.
 *  Exported for the strip's tests (the parked-timer pin). */
export const STORY_PLAN_FLASH_MS = 6000;

export function StoryPlanStrip({ onCallDirector }: { onCallDirector?: () => void } = {}) {
  const { t } = useT();
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [availableHeight, setAvailableHeight] = useState(STORY_CURTAIN_DEFAULT_HEIGHT);
  useEffect(() => {
    if (!anchor) return;
    // PlayMode places the anchor inside its overlay slot, itself inside the
    // message pane carrying --story-curtain-available-height. Observe that
    // pane so changes to chat/composer bounds re-read its computed CSS value.
    const bounds = anchor.parentElement?.parentElement;
    if (!bounds) return;
    const update = () => {
      const value = parseFloat(getComputedStyle(bounds).getPropertyValue("--story-curtain-available-height"));
      if (Number.isFinite(value)) setAvailableHeight(Math.max(0, value));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bounds);
    return () => observer.disconnect();
  }, [anchor]);
  const curtainResize = useStoryCurtainResize(availableHeight);
  const chatId = useSnapshotStore((s) => s.activeChat?.id ?? null);
  const branchId = useSnapshotStore((s) => s.activeChat?.activeBranchId ?? null);
  const enabled = useSnapshotStore((s) => s.activeChat?.insightsConfig.storyPlanEnabled ?? false);
  // The branch plan's owner — the SAME cache entry the section subscribes to
  // (a second subscription to one cache is the shell's own pattern).
  const planOwner = enabled && chatId !== null && branchId !== null && branchId !== ""
    ? { kind: "chatBranch" as const, chatId, branchId }
    : undefined;
  const { plan } = useAgentPlan(planOwner);
  // Keep the flash detection reading the plan the CURRENT render sees.
  const planRef = useRef(plan);
  planRef.current = plan;

  // ── Streaming mirror (the sidechat of THIS chat+branch) ──────────────────
  const sidechatOwner = selectSidechatOwner(
    chatId !== null ? { id: chatId } : null,
    branchId !== null ? { id: branchId } : null,
  );
  const streamingKey = sidechatOwner !== null ? agentOwnerKey(sidechatOwner) : null;
  const streaming = useAgentStreamingStore((s) => streamingKey !== null && Boolean(s.streaming[streamingKey]));

  // ── The passed-check flash + the plan refresh (R4) ───────────────────────
  // The chat's objective state — the SAME store seam the objective zone
  // reads. The strip subscribes to the state object (one mounted instance,
  // not a per-message zone — the wholesale activeChat replace re-renders it,
  // a cheap single-node cost) and derives a PRIMITIVE revision for the
  // effect's dep, so the flash/refresh logic runs once per real goal-status
  // change. The ref carries the value into the effect (the render this
  // effect follows IS the moment the revision changed — no getState needed).
  const objectiveState = useSnapshotStore((s) => s.activeChat?.insightsObjectiveState);
  const objectiveRef = useRef(objectiveState);
  objectiveRef.current = objectiveState;
  const goalRevision = useMemo(
    () => (objectiveState?.shortTermGoals ?? []).map((goal) => `${goal.id}:${goal.status}`).join(","),
    [objectiveState],
  );
  const [flashTitle, setFlashTitle] = useState<string | null>(null);
  // DK-9 (§6): the flash's tone — the R4 mechanism's second tone. One tone
  // live per change: the success flash (the completed event) and the accent
  // promotion flash (the clock promoted a new current event) are mutually
  // exclusive — the wiring below: the success tone is decided FIRST (the
  // objective revision precedes the refresh GET that delivers a promotion),
  // and the promotion listener skips while a flash of either tone is live.
  const [flashTone, setFlashTone] = useState<"success" | "accent">("success");
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const goalStatusesRef = useRef<ReadonlyMap<string, string>>(new Map());
  const flashToneRef = useRef<"success" | "accent">("success");

  const stopFlash = useCallback(() => {
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    setFlashTitle((current) => (current === null ? current : null));
  }, []);

  useEffect(() => {
    const state = objectiveRef.current;
    const next = new Map((state?.shortTermGoals ?? []).map((goal) => [goal.id, goal.status] as const));
    const previous = goalStatusesRef.current;
    goalStatusesRef.current = next;
    // First sight of this chat's goals (mount, or a tracker that just got
    // its goals): nothing passed yet — the hook's own mount GET covers it.
    if (previous.size === 0) return;
    if (planOwner === undefined) return;
    // The objective state moved — the server's follow-back has (or is about
    // to have) written the new statuses into the plan row: re-run the plan's
    // one GET so the row learns the next current event.
    refreshAgentPlan(planOwner);
    // The flash: the plan's CURRENT event (the cached plan, pre-refresh)
    // just turned completed in the tracker — goal ids ARE event ids.
    // DK-10: the ONE pick rule (the domain's) over the strip's threaded
    // clock mirror — the clockless case returns exactly the old local
    // pickCurrent result.
    const current = pickCurrentPlanTask(planRef.current.tasks, clockRef.current);
    if (
      current !== null &&
      next.get(current.id) === "completed" &&
      previous.get(current.id) !== "completed"
    ) {
      stopFlash();
      setFlashTone("success");
      flashToneRef.current = "success";
      setFlashTitle(current.title);
      flashTimerRef.current = setTimeout(() => {
        flashTimerRef.current = null;
        setFlashTitle(null);
      }, STORY_PLAN_FLASH_MS);
    }
    // The effect intentionally runs on the objective REVISION only — the
    // refs (plan, owner literal) always carry the current render's values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalRevision]);

  // ── The promotion flash (DK-9, mockup §6) ────────────────────────────────
  // The server's clock advance (advanceByClock via the scene-record
  // observer) promotes a due dated pending event to the current one; the
  // projection's goal write reaches this strip as an objective revision, and
  // the refresh GET delivers the promoted plan. This listener — the SAME
  // subscription the hook consumers use — compares the current event across
  // a plan replace: when the current event CHANGED to a DUE DATED event
  // without a live flash, the clock moved and promoted it → the row shows
  // "It is time: <event>" (`story_cal_flash_promoted`) on the accent tint
  // for ~6 s (the parked-timer
  // pattern; instant under reduced motion — the tone swap is a plain class
  // change, no transition to disable).
  // Completion changes keep the SUCCESS tone: the objective effect above
  // decides it first, and while ANY flash is live the listener skips — the
  // two tones never stack.
  const clockState = useStorySceneClock();
  const clockRef = useRef(clockState.clock);
  clockRef.current = clockState.clock;
  const lastCurrentIdRef = useRef<string | null>(null);
  // The listener is registered once per chat/branch — it reads the flash's
  // liveness through this render-scope mirror (the planRef idiom).
  const flashTitleRef = useRef<string | null>(null);
  flashTitleRef.current = flashTitle;

  useEffect(() => {
    if (planOwner === undefined) return;
    // A chat/branch switch drops the old conversation's promotion context —
    // the first replace of the new owner only records its current event.
    lastCurrentIdRef.current = null;
    const onPlanReplaced = () => {
      const nextPlan = readAgentPlan(planOwner);
      // DK-10: the ONE pick rule (the domain's) over the same clock mirror.
      const nextCurrent = pickCurrentPlanTask(nextPlan.tasks, clockRef.current);
      const nextId = nextCurrent?.id ?? null;
      const previousId = lastCurrentIdRef.current;
      lastCurrentIdRef.current = nextId;
      if (previousId === null || nextId === null || nextId === previousId) return;
      if (flashTitleRef.current !== null) return;
      if (nextCurrent === null || nextCurrent.at === undefined) return;
      if (!isStoryEventDue(nextCurrent, clockRef.current)) return;
      stopFlash();
      setFlashTone("accent");
      flashToneRef.current = "accent";
      setFlashTitle(nextCurrent.title);
      flashTimerRef.current = setTimeout(() => {
        flashTimerRef.current = null;
        setFlashTitle(null);
      }, STORY_PLAN_FLASH_MS);
    };
    return subscribeAgentPlan(planOwner, onPlanReplaced);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, branchId, enabled]);

  // A chat/branch switch (or unmount) drops any live flash — it belongs to
  // the switched-away conversation's event.
  useEffect(() => stopFlash, [stopFlash, chatId, branchId]);

  // ── Check-now — the tracker's existing manual check (P3) ────────
  const [checkBusy, setCheckBusy] = useState(false);
  const checkAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    // Chat switch / unmount aborts an in-flight manual check (the objective
    // zone's cleanup pattern — a late settle must not reset another chat's
    // busy flag).
    return () => {
      const current = checkAbortRef.current;
      if (current === null) return;
      checkAbortRef.current = null;
      current.abort();
      setCheckBusy(false);
    };
  }, [chatId]);

  async function runCheck(): Promise<void> {
    if (checkBusy || chatId === null) return;
    const controller = new AbortController();
    checkAbortRef.current = controller;
    setCheckBusy(true);
    try {
      await checkObjectiveCompletionAction(brandId<ChatId>(chatId), controller.signal);
    } catch (err) {
      if (controller.signal.aborted) return;
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    } finally {
      if (checkAbortRef.current === controller) {
        checkAbortRef.current = null;
        setCheckBusy(false);
      }
    }
  }

  // ── Call the director (DR-12) ───────────────────────────────────────
  // The default handler runs the store action; the catch reuses the
  // assignment-failure copy — the switch is the same (chat, kind) write the
  // profile surfaces make, and the action still opens + queues on failure
  // (its own ordering contract, see the store's module doc).
  const callDirectorDefault = useCallback(() => {
    if (chatId === null || branchId === null) return;
    void callDirector(chatId, branchId).catch(() => {
      toast.error(t("copilot_profile_assign_failed"));
    });
  }, [chatId, branchId, t]);
  const callDirectorHandler = onCallDirector ?? callDirectorDefault;

  if (planOwner === undefined) return null;

  const empty = plan.tasks.length === 0 && plan.goal === "" && plan.constraints.length === 0;
  const checkNowButton = (
    <CustomTooltip content={t("story_plan_check_tooltip")}>
      <button
        type="button"
        data-testid="story-plan-check-now"
        data-busy={checkBusy ? "true" : "false"}
        aria-label={t("story_plan_check_tooltip")}
        aria-busy={checkBusy}
        disabled={checkBusy}
        onClick={() => void runCheck()}
        className={cn(storyEventIconButtonCls, checkBusy && "animate-pulse opacity-60")}
      >
        <Ic.regen />
      </button>
    </CustomTooltip>
  );
  // DK-15: film icon ALWAYS calls `callDirector`, disabled only while a
  // sidechat turn streams. Empty state renders a labeled secondary button
  // beside manual creation; non-empty renders the compact icon action inside
  // the current event's heading row.
  const callDirectorButton = empty ? (
    <button
      type="button"
      data-testid="story-plan-call-director"
      aria-label={t("story_plan_director_tooltip")}
      disabled={streaming}
      onClick={callDirectorHandler}
      className="flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s2 px-3.5 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t2 transition-colors hover:border-border2 hover:bg-s3 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <Ic.film />
      <span>{t("story_plan_call_director")}</span>
    </button>
  ) : (
    <CustomTooltip content={t("story_plan_director_tooltip")}>
      <button
        type="button"
        data-testid="story-plan-call-director"
        aria-label={t("story_plan_director_tooltip")}
        disabled={streaming}
        onClick={callDirectorHandler}
        className={storyEventIconButtonCls}
      >
        <Ic.film />
      </button>
    </CustomTooltip>
  );

  return (
    <div ref={setAnchor}>
    <AgentPlanSection
      curtainResize={curtainResize}
      owner={planOwner}
      locked={streaming}
      showEditorInCollapsedRow={false}
      headerActionsBefore={checkNowButton}
      actions={callDirectorButton}
      flashTitle={flashTitle}
      flashTone={flashTone}
    />
    </div>
  );
}
