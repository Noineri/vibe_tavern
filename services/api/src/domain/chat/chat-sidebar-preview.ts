import { REGEX_PLACEMENT, type RegexPreset } from "@vibe-tavern/domain";
import { filterRegexPresets } from "@vibe-tavern/prompt-pipeline";
import type { SidebarChatPreviewRequest, SidebarChatPreviewResponse } from "@vibe-tavern/api-contracts";
import type { StoreContainer } from "@vibe-tavern/db";

/** A conservative plain-text projection: markup and unresolved render context are omitted. */
function projectPlainText(candidate: string): string | null {
  if (Array.from(candidate).length > 4096) return null;
  if (/[<>\[\]{}`~\\|&\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(candidate)) return null;
  if (/(?:https?:\/\/|www\.|^\s{0,3}(?:#{1,6}\s|[-+>]\s|\d+[.)]\s))/imu.test(candidate)) return null;
  // Only simple paired emphasis is projected; all other markup stays refused.
  const plain = candidate.replace(/(\*\*|__|\*|_)([^*_\n]+)\1/gu, "$2");
  if (/[*_]/u.test(plain)) return null;
  const normalized = plain.replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  return Array.from(normalized).slice(0, 160).join("");
}

export async function getSidebarChatPreviews(
  stores: Pick<StoreContainer, "chats" | "regex">,
  request: SidebarChatPreviewRequest,
): Promise<SidebarChatPreviewResponse> {
  const candidates = await stores.chats.getSidebarPreviewCandidates(request.chatIds, request.characterId);
  const scopeRules = new Map<string, RegexPreset[]>();
  const previews: SidebarChatPreviewResponse["previews"] = [];
  for (const candidate of candidates) {
    const { characterId, promptPresetId, role } = candidate;
    const scopeKey = JSON.stringify([characterId, promptPresetId]);
    let rules = scopeRules.get(scopeKey);
    if (!rules) {
      rules = await stores.regex.resolveActiveRegexPresets({ characterId, presetId: promptPresetId });
      scopeRules.set(scopeKey, rules);
    }
    // Depth is unknown without the transcript. Keep every possible depth for this role.
    const placement = role === "user" ? REGEX_PLACEMENT.UserInput : REGEX_PLACEMENT.AiOutput;
    if (filterRegexPresets(rules, { placement }).some((rule) => rule.markdownOnly)) continue;
    const text = projectPlainText(candidate.text);
    if (!text) continue;
    previews.push({ chatId: candidate.chatId, branchId: candidate.branchId, messageId: candidate.messageId, text });
  }
  return { previews };
}
