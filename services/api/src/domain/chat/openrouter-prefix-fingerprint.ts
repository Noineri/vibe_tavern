import { createHmac } from "node:crypto";

// The keyed prefix fingerprint of an OpenRouter request — the implicit-cache report's step-1
// design (the agent's reading, named so the owner can overrule it): an HMAC per message over the
// first OPENROUTER_FINGERPRINT_HEAD_MESSAGES messages and one HMAC over the prefix-shaping
// settings. The key is a per-install secret the observation learner owns, so a fingerprint is
// comparable only within one key — never across installs; across restarts through the persisted
// key (report step 3). The function keeps NO request text: a format version, truncated hashes,
// counts and byte lengths only, so a retained or persisted observation never carries prompt
// content.

/** How many leading messages the head hashes — 1024, the acceptance round's figure
 * (IMPLICIT_CACHE_HIT_WINDOW_REPORT.md): the head must cover real chats. The owner sends prompts
 * of tens of thousands of tokens — several hundred messages — and under the original 64-message
 * bound rule 6 of decideOpenRouterPair refused every pair of a 66-or-more-message chat, so the
 * learned cache window could never appear in a real conversation. A request longer than the head
 * still refuses every pair, through the same rule 6 reason (see it there); the head is a
 * fingerprint-size bound, not an eligibility claim. */
export const OPENROUTER_FINGERPRINT_HEAD_MESSAGES = 1024;

/** The fingerprint format version riding every fingerprint — part of the shape the observation
 * learner persists. The persisted lineage starts at 2: version 1 was this module's pre-versioning
 * shape (full-width 32-byte hashes over a 64-message head), committed within the batch but never
 * persisted on any install, so no conversion runs — a persisted observation of another version is
 * simply ignored on restore (the learner's restore path), never compared. Bump on any change to
 * the hash form, the hash width or the head bound's comparability meaning. */
export const OPENROUTER_FINGERPRINT_FORMAT_VERSION = 2;

/** How many bytes each head hash keeps of its 32-byte HMAC-SHA256 digest — 16, enough for
 * equality under a local key (the acceptance round's figure): 128 bits make a false equality
 * across a fingerprint's at most OPENROUTER_FINGERPRINT_HEAD_MESSAGES positional comparisons
 * unreachable by accident, and the truncation is what keeps a persisted latest-observation row
 * kilobytes at the 1024-message head. */
export const OPENROUTER_FINGERPRINT_HASH_BYTES = 16;

/** The prefix-shaping settings the settings hash covers — the same four keys the explicit routes'
 * prefix identity covers (applyOpenRouterCacheMarkers), so both derivations read one definition
 * of "settings that shape the cached prefix". JSON.stringify drops undefined keys, so an absent
 * setting and a settings object without the key hash alike. */
const PREFIX_SETTINGS_KEYS = ["tools", "reasoning", "reasoning_effort", "thinking"] as const;

export interface OpenRouterPrefixFingerprint {
  /** The format version (OPENROUTER_FINGERPRINT_FORMAT_VERSION) — what makes a persisted
   * fingerprint comparable: a stored observation of another version is ignored on restore
   * rather than compared, because hash width and head bound are part of the format. */
  version: number;
  /** HMAC-SHA256 of each of the first messages' canonical JSON, in order, truncated to
   * OPENROUTER_FINGERPRINT_HASH_BYTES; bounded to OPENROUTER_FINGERPRINT_HEAD_MESSAGES entries. */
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
    head.push(hmac(key, serialized).slice(0, OPENROUTER_FINGERPRINT_HASH_BYTES * 2));
    const bytes = Buffer.byteLength(serialized, "utf8");
    headMessageBytes.push(bytes);
    headBytes += bytes;
  }
  const settingsSource: Record<string, unknown> = {};
  for (const settingsKey of PREFIX_SETTINGS_KEYS) settingsSource[settingsKey] = request[settingsKey];
  return {
    version: OPENROUTER_FINGERPRINT_FORMAT_VERSION,
    head,
    messages: messages.length,
    headBytes,
    headMessageBytes,
    settings: hmac(key, JSON.stringify(settingsSource)),
  };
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

// Hot-path cost, measured (the agent's bench, 2026-12-20): this per-message createHmac form
// hashes a 1024-message head in ~1 ms. Bun's Hmac carries no copy(), and the exact two-hash
// createHash copy form measured ~0.7 ms — a saving that does not matter on a request measured
// in seconds, so the plain stdlib form stays.
function hmac(key: string, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}
