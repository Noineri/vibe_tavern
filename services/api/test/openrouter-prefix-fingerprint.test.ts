import { describe, expect, test } from "bun:test";
import { fingerprintOpenRouterRequest, OPENROUTER_FINGERPRINT_FORMAT_VERSION, OPENROUTER_FINGERPRINT_HASH_BYTES, OPENROUTER_FINGERPRINT_HEAD_MESSAGES, sharedOpenRouterPrefix } from "../src/domain/chat/openrouter-prefix-fingerprint.js";

// The keyed prefix fingerprint (implicit-cache report step 1): equal requests fingerprint equal;
// the head moves when a covered message moves; a tail change past the head moves only `messages`
// or nothing; the prefix-shaping settings hash moves on tools or a reasoning field; different
// keys hash differently; the head is bounded; every fingerprint rides the format version and
// carries hashes truncated to 16 bytes.

const KEY = "fingerprint-test-key";

function body(messages: unknown[], extra: Record<string, unknown> = {}) {
  return { model: "vendor/model", messages, ...extra };
}

const shortMessages = [
  { role: "system", content: "Stable system" },
  { role: "user", content: "Earlier turn" },
  { role: "assistant", content: "Earlier reply" },
  { role: "user", content: "The new turn" },
];

/** A body longer than the head bound, so its tail sits past the hashed head. */
function longMessages(turns: number) {
  return Array.from({ length: turns }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: `turn ${index}` }));
}

test("equal requests give equal fingerprints", () => {
  const request = body(shortMessages, { reasoning_effort: "low" });
  expect(fingerprintOpenRouterRequest(KEY, request)).toEqual(fingerprintOpenRouterRequest(KEY, structuredClone(request)));
});

test("a change in the first message moves the head", () => {
  const base = fingerprintOpenRouterRequest(KEY, body(shortMessages));
  const changed = fingerprintOpenRouterRequest(KEY, body([{ role: "system", content: "Rewritten system" }, ...shortMessages.slice(1)]));
  expect(changed.head[0]).not.toBe(base.head[0]);
  expect(changed.head.slice(1)).toEqual(base.head.slice(1));
  expect(changed.messages).toBe(base.messages);
});

test("a change in the last message of a short body moves its own head slot", () => {
  const base = fingerprintOpenRouterRequest(KEY, body(shortMessages));
  const changed = fingerprintOpenRouterRequest(KEY, body([...shortMessages.slice(0, 3), { role: "user", content: "The swiped turn" }]));
  // Every message is covered, so only the tail slot moves and the shared prefix is the rest.
  expect(changed.head.slice(0, 3)).toEqual(base.head.slice(0, 3));
  expect(changed.head[3]).not.toBe(base.head[3]);
  expect(sharedOpenRouterPrefix(base, changed)).toEqual({ messages: 3, bytes: base.headBytes - base.headMessageBytes[3], sameSettings: true });
});

test("a change in the last message of a head-covered body leaves the head equal and moves only `messages` or nothing", () => {
  const base = fingerprintOpenRouterRequest(KEY, body(longMessages(OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 6)));
  // A rewritten tail message past the head moves nothing at all.
  const rewritten = fingerprintOpenRouterRequest(KEY, body([...longMessages(OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 5), { role: "assistant", content: "swiped tail" }]));
  expect(rewritten.head).toEqual(base.head);
  expect(rewritten.messages).toBe(base.messages);
  expect(rewritten.headBytes).toBe(base.headBytes);
  expect(sharedOpenRouterPrefix(base, rewritten)).toEqual({ messages: OPENROUTER_FINGERPRINT_HEAD_MESSAGES, bytes: base.headBytes, sameSettings: true });
  // A growing history appends one message: the head stays equal, `messages` moves.
  const grown = fingerprintOpenRouterRequest(KEY, body([...longMessages(OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 6), { role: "user", content: "the next turn" }]));
  expect(grown.head).toEqual(base.head);
  expect(grown.messages).toBe(base.messages + 1);
  expect(grown.headBytes).toBe(base.headBytes);
  expect(sharedOpenRouterPrefix(base, grown)).toEqual({ messages: OPENROUTER_FINGERPRINT_HEAD_MESSAGES, bytes: base.headBytes, sameSettings: true });
});

test("a change in tools or in a reasoning field moves the settings hash", () => {
  const base = fingerprintOpenRouterRequest(KEY, body(shortMessages));
  const settingsOf = (extra: Record<string, unknown>) => fingerprintOpenRouterRequest(KEY, body(shortMessages, extra)).settings;
  expect(settingsOf({ tools: [{ type: "function" }] })).not.toBe(base.settings);
  expect(settingsOf({ reasoning: { effort: "low" } })).not.toBe(base.settings);
  expect(settingsOf({ reasoning_effort: "high" })).not.toBe(base.settings);
  expect(settingsOf({ thinking: { type: "enabled" } })).not.toBe(base.settings);
  // Non-shaping fields never move the settings hash.
  expect(settingsOf({ max_tokens: 400, stream: true })).toBe(base.settings);
});

test("two requests fingerprinted under different keys give different hashes", () => {
  const request = body(shortMessages, { tools: [{ type: "function" }] });
  const a = fingerprintOpenRouterRequest("key-one", request);
  const b = fingerprintOpenRouterRequest("key-two", request);
  expect(a.head).not.toEqual(b.head);
  expect(a.settings).not.toBe(b.settings);
  // Counts and bytes are not keyed and stay comparable as numbers.
  expect(a.messages).toBe(b.messages);
  expect(a.headBytes).toBe(b.headBytes);
});

test("the head is bounded to the module constant", () => {
  const fingerprint = fingerprintOpenRouterRequest(KEY, body(longMessages(OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 30)));
  expect(fingerprint.head).toHaveLength(OPENROUTER_FINGERPRINT_HEAD_MESSAGES);
  expect(fingerprint.headMessageBytes).toHaveLength(OPENROUTER_FINGERPRINT_HEAD_MESSAGES);
  expect(fingerprint.messages).toBe(OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 30);
  // headBytes is the sum over the covered messages' own serializations — the measure
  // sharedOpenRouterPrefix splits per message.
  const headSerializationBytes = longMessages(OPENROUTER_FINGERPRINT_HEAD_MESSAGES)
    .reduce((sum, message) => sum + Buffer.byteLength(JSON.stringify(message), "utf8"), 0);
  expect(fingerprint.headBytes).toBe(headSerializationBytes);
  expect(fingerprint.headBytes).toBe(fingerprint.headMessageBytes.reduce((sum, bytes) => sum + bytes, 0));
});

test("sharedOpenRouterPrefix reports the exact shared prefix and settings equality", () => {
  const request = body(shortMessages, { reasoning_effort: "low" });
  const a = fingerprintOpenRouterRequest(KEY, request);
  expect(sharedOpenRouterPrefix(a, a)).toEqual({ messages: shortMessages.length, bytes: a.headBytes, sameSettings: true });
  const changedSettings = fingerprintOpenRouterRequest(KEY, body(shortMessages, { reasoning_effort: "high" }));
  expect(sharedOpenRouterPrefix(a, changedSettings).sameSettings).toBe(false);
  const changedFirst = fingerprintOpenRouterRequest(KEY, body([{ role: "system", content: "Other system" }, ...shortMessages.slice(1)]));
  // No shared leading message; the settings differ too (`a`'s request carries reasoning_effort).
  expect(sharedOpenRouterPrefix(a, changedFirst)).toEqual({ messages: 0, bytes: 0, sameSettings: false });
  // A request with no messages shares nothing and never throws.
  const empty = fingerprintOpenRouterRequest(KEY, { model: "vendor/model" });
  expect(empty.messages).toBe(0);
  expect(empty.head).toEqual([]);
  expect(sharedOpenRouterPrefix(a, empty)).toEqual({ messages: 0, bytes: 0, sameSettings: false });
});

describe("fingerprint hygiene", () => {
  test("the fingerprint of a request carries no message text — only hashes, counts and byte lengths", () => {
    const secret = "PROMPT-TEXT-THAT-MUST-NOT-BE-RETAINED";
    const fingerprint = fingerprintOpenRouterRequest(KEY, body([{ role: "user", content: secret }]));
    expect(JSON.stringify(fingerprint)).not.toContain(secret);
    expect(Object.keys(fingerprint).sort()).toEqual(["head", "headBytes", "headMessageBytes", "messages", "settings", "version"]);
    for (const hash of fingerprint.head) expect(hash).toMatch(/^[0-9a-f]{32}$/);
  });

  test("every fingerprint rides the current format version and truncates each head hash to 16 bytes", () => {
    const fingerprint = fingerprintOpenRouterRequest(KEY, body(shortMessages));
    expect(fingerprint.version).toBe(OPENROUTER_FINGERPRINT_FORMAT_VERSION);
    const hexChars = OPENROUTER_FINGERPRINT_HASH_BYTES * 2;
    for (const hash of fingerprint.head) expect(hash).toHaveLength(hexChars);
    // The settings hash keeps its full width — only the per-message head hashes truncate.
    expect(fingerprint.settings).toMatch(/^[0-9a-f]{64}$/);
  });
});
