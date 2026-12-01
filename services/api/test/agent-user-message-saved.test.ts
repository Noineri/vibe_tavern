/**
 * L1: (1) runtime-derived private tmpdir roots, no path literals;
 * (2) no env/registry/fetch/i18n patches; API preload closes/sweeps owned vt-
 * roots; (3) await actual append/list states, no sleeps; (4) derived paths,
 * no OS/order assumptions; (5) real generic store contract + real SQLite,
 * no mid-pipeline doubles; (6) compare returned identity with durable owned
 * rows; (7) template-backed isolated DB/root, no generation or discovery.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { createStoreContainer } from "@vibe-tavern/db";
import type { AgentStreamStore } from "../src/domain/agent/agent-stream.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vt-agent-user-save-"));
  const stores = await createStoreContainer(":memory:", root);
  const thread = await stores.experienceCopilot.startNewSession("script");
  const store: AgentStreamStore = stores.experienceCopilot;
  return { stores, thread, store };
}

it("the generic append seam returns the exact durable user-row identity, not a fabricated receipt ID", async () => {
  const { stores, thread, store } = await fixture();
  const saved = await store.appendMessage(thread.id, { role: "user", content: "Frozen selected text and question" });
  const rows = await stores.experienceCopilot.listMessages(thread.id);
  expect(rows).toHaveLength(1);
  expect(saved).toMatchObject({ id: rows[0]!.id });
  expect(rows[0]).toMatchObject({ threadId: thread.id, role: "user", content: "Frozen selected text and question" });
});

it("each actual append has its own persisted identity and never borrows another thread's user row", async () => {
  const { stores, thread, store } = await fixture();
  const other = await stores.experienceCopilot.startNewSession("other-script");
  const first = await store.appendMessage(thread.id, { role: "user", content: "Same content" });
  const second = await store.appendMessage(thread.id, { role: "user", content: "Same content" });
  const foreign = await store.appendMessage(other.id, { role: "user", content: "Same content" });
  const rows = await stores.experienceCopilot.listMessages(thread.id), otherRows = await stores.experienceCopilot.listMessages(other.id);
  expect(rows).toHaveLength(2); expect(otherRows).toHaveLength(1);
  expect(first).toMatchObject({ id: rows[0]!.id }); expect(second).toMatchObject({ id: rows[1]!.id });
  expect(foreign).toMatchObject({ id: otherRows[0]!.id });
  expect(new Set([...rows, ...otherRows].map((row) => row.id)).size).toBe(3);
});
