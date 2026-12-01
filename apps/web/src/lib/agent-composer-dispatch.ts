/** A local, single-claim send ticket; neither a finished stream nor Promise<void>
 * proves persistence. Host callbacks own the frozen destination/batch authority. */
import { ProviderStreamError } from "../api/provider-stream-error.js";

export interface AgentComposerDispatch {
  readonly content: string;
  readonly claim: () => boolean;
  readonly submit: () => boolean;
  readonly saved: (messageId: string) => void;
  readonly refuse: () => void;
  readonly settle: (requestStarted: boolean) => void;
}

export function createAgentComposerDispatch({
  content, isCurrent, onSubmitted, onSaved, onRefused, onUnknown,
}: {
  readonly content: string;
  readonly isCurrent: () => boolean;
  readonly onSubmitted?: () => void;
  readonly onSaved: (messageId: string) => void;
  readonly onRefused: () => void;
  readonly onUnknown: () => void;
}): AgentComposerDispatch {
  let phase: "prepared" | "claimed" | "submitted" | "saved" | "refused" | "unknown" = "prepared";
  const refuse = () => {
    if (phase === "saved" || phase === "refused" || phase === "unknown") return;
    phase = "refused";
    if (isCurrent()) onRefused();
  };
  return Object.freeze({
    content,
    claim: () => {
      if (phase !== "prepared") return false;
      if (!isCurrent()) { refuse(); return false; }
      phase = "claimed";
      return true;
    },
    submit: () => {
      if (phase !== "claimed") return false;
      if (!isCurrent()) { refuse(); return false; }
      phase = "submitted";
      onSubmitted?.();
      return true;
    },
    saved: (messageId: string) => {
      if ((phase !== "submitted" && phase !== "unknown") || !messageId.trim() || !isCurrent()) return;
      phase = "saved";
      onSaved(messageId);
    },
    refuse,
    settle: (requestStarted: boolean) => {
      if (phase === "saved" || phase === "refused" || phase === "unknown") return;
      if (!requestStarted) { refuse(); return; }
      phase = "unknown";
      if (isCurrent()) onUnknown();
    },
  });
}

// Timeouts, rate-limit ambiguity and 5xx may have lost a durable acknowledgement.
const requestRefusalStatuses = new Set([400, 401, 403, 404, 409, 413, 415, 422]);
export function isAgentComposerRequestRefused(error: unknown): boolean {
  return error instanceof ProviderStreamError
    && !error.userMessageSaved && !error.partialSaved
    && requestRefusalStatuses.has(error.httpStatus ?? 0);
}
