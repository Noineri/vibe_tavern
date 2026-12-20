import { createHmac } from "node:crypto";

// The keyed prefix fingerprint of an OpenRouter request — the implicit-cache report's step-1
// design (the agent's reading, named so the owner can overrule it): an HMAC per message over the
// first OPENROUTER_FINGERPRINT_HEAD_MESSAGES messages and one HMAC over the prefix-shaping
// settings. The key is a per-process secret the observation collector owns, so a fingerprint is
// comparable only within one key — never across processes until the key is persisted (report
// step 3). The function keeps NO request text: hashes, counts and byte lengths only, so a
// retained observation never carries prompt content.

/** How many leading messages the head hashes — the report's step-1 figure (the agent's choice of
 * a sensible bound: the system message and the earliest turns are what a prompt cache holds). */
export const OPENROUTER_FINGERPRINT_HEAD_MESSAGES = 64;

/** The prefix-shaping settings the settings hash covers — the same four keys the explicit routes'
 * prefix identity covers (applyOpenRouterCacheMarkers), so both derivations read one definition
 * of "settings that shape the cached prefix". JSON.stringify drops undefined keys, so an absent
 * setting and a settings object without the key hash alike. */
const PREFIX_SETTINGS_KEYS = ["tools", "reasoning", "reasoning_effort", "thinking"] as const;

export interface OpenRouterPrefixFingerprint {
  /** HMAC-SHA256 of each of the first messages' canonical JSON, in order; bounded to
   * OPENROUTER_FINGERPRINT_HEAD_MESSAGES entries. */
  head: string[];
  /** The request's total number of messages. */
  messages: number;
  /** UTF-8 bytes the serialized messages that `head` covers take, summed over the head. */
  headBytes: number;
  /** UTF-8 byte length of each covered message's own serialization, in head order — the additive
   * part of the report's shape (the agent's addition, named so the supervisor can drop it):
   * sharedOpenRouterPrefix needs the per-message split to report the exact byte length of the
   * shared prefix, which report step 2's ~4,000-byte shared-prefix gate reads. */
  headMessageBytes: number[];
  /** HMAC-SHA256 of the prefix-shaping settings — tools, reasoning, reasoning_effort, thinking. */
  settings: string;
}

/** Hash one dispatched request's prefix-shaping inputs from the parsed request body — the same
 * object the boundary (`prepareOpenRouterRpFetch`) and the warm flight (the parsed serialized
 * warm body) already hold. Equal requests give equal fingerprints under one key; the head moves
 * when any covered message moves; a change past the head moves only `messages` (or nothing). */
export function fingerprintOpenRouterRequest(key: string, request: Record<string, unknown>): OpenRouterPrefixFingerprint {
  const messages: unknown[] = Array.isArray(request.messages) ? request.messages : [];
  const headCount = Math.min(OPENROUTER_FINGERPRINT_HEAD_MESSAGES, messages.length);
  const head: string[] = [];
  const headMessageBytes: number[] = [];
  let headBytes = 0;
  for (let index = 0; index < headCount; index++) {
    // JSON round-trip stability: the body was parsed from the serialized request, and
    // JSON.stringify of a parsed value reproduces the exact serialization bytes the provider
    // received (the wire rewrite at the boundary already relies on this).
    const serialized = JSON.stringify(messages[index]);
    head.push(hmac(key, serialized));
    const bytes = Buffer.byteLength(serialized, "utf8");
    headMessageBytes.push(bytes);
    headBytes += bytes;
  }
  const settingsSource: Record<string, unknown> = {};
  for (const settingsKey of PREFIX_SETTINGS_KEYS) settingsSource[settingsKey] = request[settingsKey];
  return { head, messages: messages.length, headBytes, headMessageBytes, settings: hmac(key, JSON.stringify(settingsSource)) };
}

/** What two fingerprints share: the number of leading messages whose hashes are equal, the exact
 * UTF-8 bytes those shared messages' serializations cover, and whether the settings hashes are
 * equal. Report step 2 reads this to decide whether a pair is an exact replay or a growing
 * history with a sufficiently long unchanged prefix. */
export interface OpenRouterSharedPrefix {
  messages: number;
  bytes: number;
  sameSettings: boolean;
}

export function sharedOpenRouterPrefix(a: OpenRouterPrefixFingerprint, b: OpenRouterPrefixFingerprint): OpenRouterSharedPrefix {
  const bound = Math.min(a.head.length, b.head.length);
  let shared = 0;
  while (shared < bound && a.head[shared] === b.head[shared]) shared++;
  let bytes = 0;
  for (let index = 0; index < shared; index++) bytes += a.headMessageBytes[index] ?? 0;
  return { messages: shared, bytes, sameSettings: a.settings === b.settings };
}

function hmac(key: string, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}
