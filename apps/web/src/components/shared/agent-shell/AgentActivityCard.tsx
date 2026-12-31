import { cn } from "../../../lib/cn.js";
import type { AgentToolActivity } from "../../../stores/agent-turn-store.js";
import { getAgentHost, type AgentKind } from "../../../lib/agent-host-registry.js";
import { Icons } from "../icons.js";
import { useT } from "../../../i18n/context.js";
import { resolveAgentProfileToolLabel } from "./agent-tool-labels.js";

/** Filter JSON payloads, truncated envelopes, and JSON primitives out of card titles. */
function isSerializedToolResult(trimmed: string): boolean {
  if (trimmed.startsWith("{")) return true;
  if (/^\[\s*(?:\{|\[|"|-?\d|true|false|null|\])/.test(trimmed)) return true;
  if (trimmed === "null" || trimmed === "undefined" || trimmed === "true" || trimmed === "false") return true;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return true;
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    try {
      return typeof JSON.parse(trimmed) === "string";
    } catch {
      return false;
    }
  }
  return false;
}

/** Filter raw machine identifiers and `${toolName}:` model-relay prefixes out of card titles. */
function isRawToolIdentifier(trimmed: string, activity: AgentToolActivity): boolean {
  if (trimmed === activity.toolName) return true;
  if (activity.toolCallId !== "" && trimmed === activity.toolCallId) return true;
  if (activity.toolName !== "" && trimmed.startsWith(`${activity.toolName}:`)) return true;
  if (/\s/.test(trimmed)) return false;
  if (/^[a-z0-9]+_[a-z0-9_]+$/i.test(trimmed)) return true;
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(trimmed)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true;
  if (/^(?=.*\d)[a-z0-9-]+$/i.test(trimmed)) return true;
  if (trimmed.includes("::")) return true;
  return false;
}

/**
 * CopilotActivityCard (TF-5): one tool-activity card row — the ex-TurnShell
 * `LiveActivityRow`, extracted so a single activity can render anywhere the
 * feed (TF-4) or the persisted history (inline tool rows, TF-5) needs it.
 *
 * Chrome = status icon (read → FileText, error → Close, streaming → Wrench,
 * done → Check) + title (host caption / readPath / plan label / human summary
 * / mapped target label / localized tool label) + mapped target chip for
 * proposals + streaming ellipsis + an error sub-row. Machine identifiers stay
 * in `data-tool` / `data-target` for selectors and diagnostics, never in the
 * visible title. No reviewing affordances — the diff review lives in
 * `AgentBufferReviewEditor` (CD-5/CD-6).
 */
export function AgentActivityCard({
  activity,
  kind,
}: {
  activity: AgentToolActivity;
  /** The host kind driving the shell — the target chip names this host's buffer. */
  kind: AgentKind;
}) {
  const { t } = useT();
  const isRead = typeof activity.readPath === "string" && activity.readPath.trim() !== "";
  // PM-6: plan-tool cards are labelled by i18n, not by their payloads — the
  // `plan` result envelope ({ok, activeTitle, remaining}) and the `read_plan`
  // result (the whole plan JSON) are machine shapes that must never render as
  // a raw JSON title. "Plan updated" marks a rewrite; a read is just "Plan".
  const isPlanUpdate = activity.toolName === "plan" && activity.status !== "error";
  const isPlanRead = activity.toolName === "read_plan";
  const isProposal = activity.target !== undefined && activity.proposed !== undefined;
  // AS-8e5: the host caption wins over the summary — unknown hosts (e.g. a
  // test rendering without registered hosts) degrade to undefined for both
  // caption and buffer-target label lookup.
  const host = (() => {
    try {
      return getAgentHost(kind);
    } catch {
      return undefined;
    }
  })();
  const toolCaption = host?.toolCaption?.(activity);
  const streaming = activity.status === "streaming";
  const errored = activity.status === "error";
  // AS-8e4: the target chip names the HOST's buffer (script `code` → the
  // script host's label, experience rules/visual → theirs) — the shared
  // shell hardcodes no buffer names. An unlisted target never leaks its raw
  // id into the visible chip or title (it remains on `data-target`).
  const targetLabelKey =
    activity.target !== undefined
      ? host?.bufferSpecs.find((b) => b.id === activity.target)?.labelKey
      : undefined;
  const targetText = targetLabelKey !== undefined ? t(targetLabelKey) : undefined;
  const toolLabel = resolveAgentProfileToolLabel(t, kind, activity.toolName);
  const rawSummary = activity.summary?.trim() ?? "";
  const readableSummary =
    rawSummary !== "" && !isSerializedToolResult(rawSummary) && !isRawToolIdentifier(rawSummary, activity)
      ? rawSummary
      : undefined;

  const statusIcon = isRead ? (
    <Icons.FileText />
  ) : errored ? (
    <Icons.Close />
  ) : streaming ? (
    <Icons.Wrench />
  ) : (
    <Icons.Check />
  );
  const statusClass = errored ? "text-danger-text" : streaming ? "text-t3" : "text-success-text";

  // A host caption or read path leads; plan cards take their i18n label
  // (see isPlanUpdate/isPlanRead above); proposals/informational cards use
  // a filtered human summary, falling back to a mapped target label or the
  // localized tool label (never raw JSON, raw identifiers, or raw tool keys).
  const title = toolCaption !== undefined
    ? t(toolCaption.titleKey, toolCaption.titleParams)
    : isRead
      ? activity.readPath!
      : isPlanUpdate
        ? t("agent_plan_updated")
        : isPlanRead
          ? t("agent_plan_title")
          : readableSummary ?? (isProposal ? targetText : undefined) ?? toolLabel;

  // The label is NEVER visually truncated: the model's summaries are the
  // user's window into what the copilot is doing, and an ellipsis hides
  // exactly that. A file PATH stays single-line (`truncate`) — paths are
  // machine strings — but every other label wraps onto as many lines as it
  // needs (`whitespace-normal break-words`; copy still carries the full text
  // either way — the old `truncate` hid it visually only).
  const titleCls = isRead ? "min-w-0 truncate" : "min-w-0 whitespace-normal break-words";

  // Page translation (owner follow-up 2026-10-24): this slot primarily
  // carries MODEL text (summaries, read paths) — `translate="yes"` like the
  // RP bodies. The two plan-label branches are our chrome, but they share
  // this element; re-translating an already-localized label is harmless.
  // The target chip (a buffer label) and the error/detail rows below are
  // pure chrome and stay out.
  return (
    <div className="overflow-hidden rounded-md">
      <div
        data-testid="copilot-activity-card"
        data-tool={activity.toolName}
        {...(activity.target ? { "data-target": activity.target } : {})}
        className={cn(
          "flex min-w-0 items-start gap-1.5 px-2 py-1.5 font-ui text-[calc(var(--ui-fs)-3px)] font-medium tracking-[0.03em]",
          errored ? "text-danger-text" : "text-t2",
        )}
      >
        <span className={cn(statusClass, "shrink-0 leading-[1.45]")}>{statusIcon}</span>
        <span translate="yes" data-testid="copilot-activity-title" className={cn(titleCls, "leading-[1.45]")}>{title}</span>
        {isProposal && targetText !== undefined && (
          <span
            data-testid="copilot-activity-target"
            className="ml-1 shrink-0 rounded-full bg-accent/15 px-1.5 py-px font-ui text-[calc(var(--ui-fs)-4px)] text-accent"
          >
            {targetText}
          </span>
        )}
        {streaming && <span className="italic text-t3">…</span>}
      </div>
      {toolCaption?.detail !== undefined ? (
        <div className="px-3 py-1.5 font-ui text-[calc(var(--ui-fs)-3px)] text-danger-text">
          {toolCaption.detail}
        </div>
      ) : errored ? (
        <div className="px-3 py-1.5 font-ui text-[calc(var(--ui-fs)-3px)] text-danger-text">
          {t("agent_tool_failed")}
        </div>
      ) : null}
    </div>
  );
}
