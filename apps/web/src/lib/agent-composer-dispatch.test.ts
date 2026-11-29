/** L1: (1) relative imports only; (2) no globals/registry mutations to restore;
 * (3) synchronous resolved transitions, no waits; (4) no OS/path-order assumptions;
 * (5) case-local closures, no worker ordering or doubles; (6) actual transition
 * invariants, never a later assistant outcome; (7) no DB, filesystem, discovery,
 * generation or expensive setup. */
import { expect, test } from "bun:test";
import { ProviderStreamError } from "../api/provider-stream-error.js";
import { createAgentComposerDispatch, isAgentComposerRequestRefused } from "./agent-composer-dispatch.js";

function fixture(content = "  frozen\ncontent  ") {
  const events: string[] = [];
  let generation = 0;
  const captured = generation;
  const packet = createAgentComposerDispatch({
    content,
    isCurrent: () => generation === captured,
    onSubmitted: () => events.push("submitted"),
    onSaved: (id) => events.push(`saved:${id}`),
    onRefused: () => events.push("refused"),
    onUnknown: () => events.push("unknown"),
  });
  return { packet, events, invalidate: () => { generation++; } };
}

test("the packet freezes content and callback values before any await", () => {
  const saved: string[] = [];
  const args = {
    content: "  exact\nquestion  ", isCurrent: () => true,
    onSaved: (id: string) => { saved.push(id); }, onRefused: () => {}, onUnknown: () => {},
  };
  const packet = createAgentComposerDispatch(args);
  args.content = "replacement";
  args.onSaved = () => { throw new Error("Mutated callback"); };
  expect(Object.isFrozen(packet)).toBe(true);
  expect(packet.content).toBe("  exact\nquestion  ");
  expect(packet.claim()).toBe(true);
  expect(packet.submit()).toBe(true);
  packet.saved("actual-row");
  expect(saved).toEqual(["actual-row"]);
});

test("only one invocation claims a ticket; duplicates cannot release the active batch", () => {
  const { packet, events } = fixture();
  expect(packet.submit()).toBe(false);
  expect(packet.claim()).toBe(true);
  expect(packet.claim()).toBe(false);
  expect(packet.submit()).toBe(true);
  expect(packet.submit()).toBe(false);
  expect(packet.claim()).toBe(false);
  expect(events).toEqual(["submitted"]);
  packet.saved("accepted-row");
  expect(events).toEqual(["submitted", "saved:accepted-row"]);
});

test("receipts before submission and blank identities never acknowledge content", () => {
  const { packet, events } = fixture();
  packet.saved("unclaimed-row");
  packet.claim();
  packet.saved("unsubmitted-row");
  packet.submit();
  for (const id of ["", " ", "\n\t"]) packet.saved(id);
  expect(events).toEqual(["submitted"]);
  packet.settle(true);
  expect(events).toEqual(["submitted", "unknown"]);
});

test("a saved identity is lossless, idempotent and independent of later failure or Stop", () => {
  const { packet, events } = fixture();
  packet.claim(); packet.submit();
  packet.saved(" actual-row ");
  packet.saved("another-row"); packet.refuse(); packet.settle(true); packet.settle(false);
  expect(events).toEqual(["submitted", "saved: actual-row "]);
});

test("a proven refusal retains the batch and cannot later borrow a winner's receipt", () => {
  const { packet, events } = fixture();
  packet.claim(); packet.submit(); packet.refuse();
  packet.saved("winner-row"); packet.settle(true); packet.refuse();
  expect(events).toEqual(["submitted", "refused"]);
});

test("settling before a request is attempted is a refusal, not uncertainty", () => {
  const { packet, events } = fixture();
  packet.claim(); packet.settle(false);
  expect(packet.submit()).toBe(false);
  expect(events).toEqual(["refused"]);
});

test("a finished request with no receipt is unknown, never inferred unsaved", () => {
  const { packet, events } = fixture();
  packet.claim(); packet.submit(); packet.settle(true);
  packet.refuse(); packet.settle(false); packet.settle(true);
  expect(events).toEqual(["submitted", "unknown"]);
  expect(packet.claim()).toBe(false);
});

test("a late actual receipt can confirm its own unknown ticket exactly once", () => {
  const { packet, events } = fixture();
  packet.claim(); packet.submit(); packet.settle(true);
  packet.saved("late-row"); packet.saved("late-row"); packet.settle(true);
  expect(events).toEqual(["submitted", "unknown", "saved:late-row"]);
});

test("an obsolete generation cannot run saved/refusal/uncertainty callbacks after A-B-A", () => {
  const old = fixture();
  old.packet.claim(); old.packet.submit(); old.invalidate(); old.invalidate();
  old.packet.saved("old-row"); old.packet.settle(true); old.packet.saved("old-row");
  expect(old.events).toEqual(["submitted"]);
  const beforeSubmit = fixture();
  beforeSubmit.packet.claim(); beforeSubmit.invalidate();
  expect(beforeSubmit.packet.submit()).toBe(false);
  beforeSubmit.packet.settle(false);
  expect(beforeSubmit.events).toEqual([]);
});

test("independent tickets never acknowledge or downgrade each other", () => {
  const first = fixture("one"), second = fixture("two");
  first.packet.claim(); first.packet.submit(); second.packet.claim(); second.packet.submit();
  first.packet.saved("one-row"); second.packet.settle(true);
  expect(first.events).toEqual(["submitted", "saved:one-row"]);
  expect(second.events).toEqual(["submitted", "unknown"]);
});

test("only explicit HTTP admission refusals prove that a request was rejected", () => {
  for (const httpStatus of [400, 401, 403, 404, 409, 413, 415, 422]) {
    expect(isAgentComposerRequestRefused(new ProviderStreamError("Rejected", "unknown", undefined, { httpStatus }))).toBe(true);
  }
  for (const httpStatus of [200, 408, 425, 429, 499, 500, 502, 503, 504]) {
    expect(isAgentComposerRequestRefused(new ProviderStreamError("Ambiguous", "unknown", undefined, { httpStatus }))).toBe(false);
  }
  expect(isAgentComposerRequestRefused(new TypeError("Connection lost"))).toBe(false);
  expect(isAgentComposerRequestRefused(new ProviderStreamError("SSE failure", "network"))).toBe(false);
  expect(isAgentComposerRequestRefused(new ProviderStreamError("Untyped conflict", "unknown", "AGENT_RUN_ACTIVE"))).toBe(false);
});

test("retained-persistence markers cannot be mistaken for a pre-save HTTP refusal", () => {
  for (const kept of [{ userMessageSaved: true }, { partialSaved: true }]) {
    expect(isAgentComposerRequestRefused(new ProviderStreamError("Already saved", "unknown", undefined, { httpStatus: 400, ...kept }))).toBe(false);
  }
});
