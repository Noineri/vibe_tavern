import { describe, expect, it } from "bun:test";
import {
  SIWC_HELPER_PROTOCOL_VERSION as v, SIWC_HELPER_MAX_FRAME_BYTES,
  decodeSiwcHelperFrame, siwcHelperCommandSchema, siwcHelperEventSchema, type SiwcHelperCommand,
} from "@vibe-tavern/api-contracts";
import { createSiwcHelperLinks } from "../src/domain/providers/siwc/helper-link.js";

const source = { sourceId: "workstation_account_1", displayLabel: "Workstation" };

function pair(links: ReturnType<typeof createSiwcHelperLinks>) {
  const issued = links.issue();
  if (!issued) throw new Error("Expected a pairing code");
  const offer = links.claim(issued.code, source);
  if (!offer) throw new Error("Expected an offer");
  return { issued, offer };
}

const generation = {
  v, kind: "generate", linkId: "link_1", epoch: "socket_1", requestId: "turn_1",
  body: { model: "gpt-5.2", store: false, stream: true, input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }] },
} satisfies SiwcHelperCommand;

describe("the private SIWC helper protocol", () => {
  it("admits versioned commands in just their own direction and accepts only text frames", () => {
    const encode = JSON.stringify(generation);
    expect(decodeSiwcHelperFrame(siwcHelperCommandSchema, encode)).toEqual(generation);
    expect(decodeSiwcHelperFrame(siwcHelperEventSchema, encode)).toBeNull();
    expect(decodeSiwcHelperFrame(siwcHelperCommandSchema, new TextEncoder().encode(encode))).toBeNull();
    expect(decodeSiwcHelperFrame(siwcHelperCommandSchema, JSON.stringify({ ...generation, v: 99 }))).toBeNull();
    expect(decodeSiwcHelperFrame(siwcHelperCommandSchema, JSON.stringify({ ...generation, kind: "raw_http" }))).toBeNull();
  });

  it("refuses bytes beyond the frame budget before decoding, including multibyte text", () => {
    const oversized = JSON.stringify({ ...generation, body: { ...generation.body, instructions: "é".repeat(SIWC_HELPER_MAX_FRAME_BYTES / 2) } });
    expect(oversized.length).toBeLessThan(SIWC_HELPER_MAX_FRAME_BYTES);
    expect(decodeSiwcHelperFrame(siwcHelperCommandSchema, oversized)).toBeNull();
  });

  it("refuses prompts in enrollment, credential fields, and unresolved remote media", () => {
    const claim = { v, kind: "pair", code: crypto.randomUUID(), ...source };
    expect(siwcHelperEventSchema.safeParse(claim).success).toBe(true);
    expect(siwcHelperEventSchema.safeParse({ ...claim, body: generation.body }).success).toBe(false);
    expect(siwcHelperEventSchema.safeParse({ ...claim, accessToken: "fake" }).success).toBe(false);
    expect(siwcHelperCommandSchema.safeParse({ ...generation, headers: { Authorization: "Bearer fake" } }).success).toBe(false);
    expect(siwcHelperCommandSchema.safeParse({ ...generation, body: { ...generation.body, api_key: "fake" } }).success).toBe(false);
    const body = { ...generation.body, input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.invalid/photo.png" }] }] };
    expect(siwcHelperCommandSchema.safeParse({ ...generation, body }).success).toBe(false);
    expect(siwcHelperCommandSchema.safeParse({ ...generation, body: { ...generation.body, tools: [{ type: "web_search" }] } }).success).toBe(false);
  });
});

describe("the private SIWC link leases", () => {
  it("consumes one code but admits no operations before the exact offer is approved", () => {
    const links = createSiwcHelperLinks();
    const { issued, offer } = pair(links);
    expect(links.claim(issued.code, source)).toBeNull();
    expect(links.getLease(offer.linkId)).toBeNull();
    expect(links.approve(offer, { linkId: "other", epoch: offer.epoch })).toBeNull();
    expect(links.approve({ ...offer }, offer)).toBeNull();
    const lease = links.approve(offer, offer);
    expect(lease?.sourceId).toBe(source.sourceId);
    expect(links.getLease(offer.linkId)).toBe(lease);
    expect(links.approve(offer, offer)).toBeNull();
  });

  it("cannot claim an expired code or approve an expired offer", () => {
    let now = 0;
    const links = createSiwcHelperLinks({ now: () => now });
    const { offer } = pair(links);
    const other = links.issue();
    if (!other) throw new Error("Expected a pairing code");
    now = Math.max(offer.expiresAt, other.expiresAt);
    expect(links.approve(offer, offer)).toBeNull();
    expect(links.claim(other.code, source)).toBeNull();
    expect(links.issue()).not.toBeNull();
  });

  it("rejects duplicates, limits concurrent requests, and never revives a finished ID", () => {
    const links = createSiwcHelperLinks();
    const { offer } = pair(links);
    const lease = links.approve(offer, offer);
    if (!lease) throw new Error("Expected an admitted lease");
    const slots = Array.from({ length: links.maxConcurrentRequests }, (_, i) => `turn_${i}`);
    for (const id of slots) expect(links.begin(lease, id)).toBe(true);
    expect(links.begin(lease, "extra")).toBe(false);
    expect(links.finish(lease, "turn_0")).toBe(true);
    expect(links.owns(lease, "turn_0")).toBe(false);
    expect(links.begin(lease, "turn_0")).toBe(false);
    expect(links.begin(lease, "extra")).toBe(true);
  });

  it("pins the same source on reconnection and aborts the old lease without replay", () => {
    const links = createSiwcHelperLinks();
    const { offer } = pair(links);
    const old = links.approve(offer, offer);
    if (!old) throw new Error("Expected an admitted lease");
    const reconnect = { linkId: old.linkId, sourceId: old.sourceId };
    expect(links.begin(old, "old_run")).toBe(true);
    expect(links.issue(reconnect)).toBeNull();
    links.disconnect(old);
    expect(old.signal.aborted).toBe(true);
    expect(links.owns(old, "old_run")).toBe(false);
    const wrong = links.issue(reconnect);
    if (!wrong) throw new Error("Expected a fresh code");
    expect(links.claim(wrong.code, { ...source, sourceId: "other_account" })).toBeNull();
    expect(links.claim(wrong.code, source)).toBeNull();
    const fresh = links.issue(reconnect);
    if (!fresh) throw new Error("Expected a fresh code");
    const next = links.claim(fresh.code, source);
    if (!next) throw new Error("Expected a reconnect offer");
    expect(next.epoch).not.toBe(old.epoch);
    expect(links.approve(next, old)).toBeNull();
    const live = links.approve(next, next);
    links.disconnect(old);
    expect(links.getLease(old.linkId)).toBe(live);
    expect(links.begin(old, "late_run")).toBe(false);
    links.revoke(old.linkId);
    expect(live?.signal.aborted).toBe(true);
    expect(links.getLease(old.linkId)).toBeNull();
    links.close();
    expect(links.issue()).toBeNull();
  });
});
