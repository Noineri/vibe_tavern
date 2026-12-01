/** Review references address saved rows, never the first provider-local ID.
 * Extracted from the proposal resolver to keep its registry below the file cap.
 * Native tool-call IDs remain a unique-only compatibility alias. */
import { isRecordProposal } from "@vibe-tavern/api-contracts";
import type { ExperienceCopilotMessage } from "@vibe-tavern/db";
import { conflict } from "../../shared/errors.js";

type ToolResultRow = ExperienceCopilotMessage & { toolCallId: string };

function reviewId(row: ToolResultRow): string | null {
  try {
    const parsed: unknown = JSON.parse(row.content);
    if (typeof parsed !== "object" || parsed === null || !("output" in parsed)) return null;
    return isRecordProposal(parsed.output) ? parsed.output.id : null;
  } catch {
    return null;
  }
}

export function selectSidechatProposalRow(
  messages: readonly ExperienceCopilotMessage[],
  threadId: string,
  reference: string,
): ToolResultRow | null {
  const tools = messages.filter((row): row is ToolResultRow =>
    row.threadId === threadId && row.role === "tool" && row.toolCallId !== null);
  const exact = tools.find((row) => row.id === reference);
  if (exact) return exact;
  // Legacy producers copied the native ID into output.id. It is not an
  // independent review ID and must not hide collisions with ordinary reads.
  const reviews = tools.filter((row) => row.toolCallId !== reference && reviewId(row) === reference);
  const matches = reviews.length > 0 ? reviews : tools.filter((row) => row.toolCallId === reference);
  if (matches.length > 1) {
    throw conflict("This proposal reference is ambiguous; reload its saved card.", {
      code: "ambiguous_proposal_reference",
    });
  }
  return matches[0] ?? null;
}
