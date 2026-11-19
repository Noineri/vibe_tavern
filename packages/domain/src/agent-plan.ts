import { isRecord } from "./is-record.js";
import { isStoryEventTime, type StoryEventTime } from "./story-clock.js";
import { isStoryCardSuit, type StoryCardSuit } from "./story-deck.js";

/** Statuses shared by the copilot todo and persisted agent plan tasks. */
export const AGENT_PLAN_TASK_STATUS = {
  pending: "pending",
  active: "active",
  completed: "completed",
  abandoned: "abandoned",
} as const;

export type AgentPlanTaskStatus = typeof AGENT_PLAN_TASK_STATUS[keyof typeof AGENT_PLAN_TASK_STATUS];

export interface AgentPlanTask {
  id: string;
  title: string;
  body: string;
  status: AgentPlanTaskStatus;
  /** Optional story-time stamp (DK-1). Absent = undated; an invalid stamp is
   * dropped by normalizeAgentPlan while the task itself survives. */
  at?: StoryEventTime;
  /** Optional story-deck suit when this event was created by playing a card;
   * absent on regular events, invalid values drop cleanly on normalize. */
  cardSuit?: StoryCardSuit;
}

export interface AgentPlan {
  goal: string;
  constraints: string[];
  tasks: AgentPlanTask[];
}

/** Who owns a persisted agent plan. The two arms are mutually exclusive and
 * map to different tables in the store layer: script rows live in
 * `agent_plans` (script_id soft link, no FK — the snapshot convention),
 * chat-branch rows in `agent_branch_plans` (hard FK cascade — a branch is
 * runtime state whose plan must not outlive it). */
export type AgentPlanOwner =
  | { kind: "script"; scriptId: string }
  | { kind: "chatBranch"; chatId: string; branchId: string };

export const EMPTY_AGENT_PLAN: AgentPlan = {
  goal: "",
  constraints: [],
  tasks: [],
};

function isAgentPlanTaskStatus(value: unknown): value is AgentPlanTaskStatus {
  return Object.values(AGENT_PLAN_TASK_STATUS).some((status) => status === value);
}

/**
 * Normalizes an agent plan loaded from persisted JSON without imposing product
 * length limits. Invalid tasks are dropped; an ambiguous active task makes the
 * whole plan unusable rather than silently choosing one.
 */
export function normalizeAgentPlan(raw: unknown): AgentPlan | null {
  if (!isRecord(raw)) return null;

  const tasks: AgentPlanTask[] = [];
  let activeCount = 0;
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  for (const candidate of rawTasks) {
    if (!isRecord(candidate)) continue;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    if (!id || !title) continue;

    const status = isAgentPlanTaskStatus(candidate.status)
      ? candidate.status
      : AGENT_PLAN_TASK_STATUS.pending;
    if (status === AGENT_PLAN_TASK_STATUS.active) activeCount += 1;
    const task: AgentPlanTask = {
      id,
      title,
      body: typeof candidate.body === "string" ? candidate.body : "",
      status,
    };
    // DK-1: a valid story-time stamp rides along; an invalid one is dropped
    // (key stays absent) while the task itself survives.
    if (isStoryEventTime(candidate.at)) task.at = candidate.at;
    if (isStoryCardSuit(candidate.cardSuit)) task.cardSuit = candidate.cardSuit;
    tasks.push(task);
  }

  if (activeCount > 1) return null;

  return {
    goal: typeof raw.goal === "string" ? raw.goal : "",
    constraints: Array.isArray(raw.constraints)
      ? raw.constraints.filter((constraint): constraint is string => typeof constraint === "string")
      : [],
    tasks,
  };
}
