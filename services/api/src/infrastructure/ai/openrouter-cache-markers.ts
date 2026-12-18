import { createHash } from "node:crypto";
import { isRecord, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import type { OpenRouterCachePolicy } from "../../domain/providers/openrouter-cache-policy.js";

/** Apply only authorized cache markers, retaining the original messages for prefix identity and capture. */
export function applyOpenRouterCacheMarkers(request: Record<string, unknown>, policy: OpenRouterCachePolicy,
  preference: OpenRouterModelPreference["cache"] | undefined) {
  // Cache markers (owner-settled boundary 2026-12-09): the current turn's input is the last
  // user-role message; everything before it is the stable multi-turn prefix. Claude explicit
  // routes use the doc-recommended automatic mode — one top-level cache_control whose
  // breakpoint the provider advances as the conversation grows. Gemini gets a block marker on
  // the boundary message's last content block — the doc states only the LAST breakpoint is
  // effective for Gemini. Prefill (trailing assistant) and continuation (trailing user) stay
  // outside the cached prefix by construction; sliding depth injections and preset edits
  // yield ordinary cache misses (the user's own configuration). A missing preceding message
  // or an unmarkable tail fails closed — and only a TEXT tail block is markable (owner
  // 2026-12-09): the OpenRouter cache doc places cache_control on text blocks only, so a
  // media-tailed boundary ships unmarked and byte-identical with no cache binding (a
  // marker on a media part risks a silent cache miss or an upstream 4xx). The prefix
  // identity hashes CONTENT ONLY — messages up
  // to the boundary plus tools/reasoning/thinking config; cache_control markers and TTLs are
  // policy, excluded, so a TTL preference change keeps the hash stable.
  if (!preference?.enabled || policy.kind !== "explicit" || !policy.ttls.includes(preference.ttl)) return undefined;
  const messages = request.messages;
  if (!Array.isArray(messages) || JSON.stringify(request).includes('"cache_control"')) return undefined;
  let finalUser = messages.length - 1;
  while (finalUser >= 0 && (!isRecord(messages[finalUser]) || messages[finalUser].role !== "user")) finalUser--;
  const boundary = finalUser - 1;
  const last = messages[boundary];
  const marker = preference.ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  let marked: Record<string, unknown>;
  if (policy.mode === "request-level") {
    marked = { ...request, cache_control: marker };
  } else {
    if (!isRecord(last)) return undefined;
    const content = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
    if (!Array.isArray(content) || content.length === 0) return undefined;
    const tail = content[content.length - 1]!;
    if (!isRecord(tail) || tail.type !== "text") return undefined;
    const blocks = content.slice();
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: marker };
    const markedMessages = messages.slice();
    markedMessages[boundary] = { ...last, content: blocks };
    marked = { ...request, messages: markedMessages };
  }
  const identity = { messages: messages.slice(0, Math.max(0, boundary + 1)), tools: marked.tools,
    reasoning: marked.reasoning, reasoning_effort: marked.reasoning_effort, thinking: marked.thinking };
  const prefixIdentity = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return { request: marked, messages, boundary, prefixIdentity };
}
