import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { createStoreContainer } from '@vibe-tavern/db';
import type { Attachment } from '@vibe-tavern/domain';
import { toMessageWire } from '../src/api/adapters/experience-copilot-wire-mappers.js';

// Real store -> wire seam, template-backed DB; no globals, doubles or waits.
// Each test builds its own container over a unique mkdtemp data root (TS-6 —
// one-argument containers scanned the shared workspace data tree).
async function makeStores() {
  const dataRoot = await mkdtemp(join(tmpdir(), 'vt-copilot-wire-attachments-'));
  return { stores: await createStoreContainer(':memory:', dataRoot), dataRoot };
}

describe('agent attachment wire projection (CA-4a2)', () => {
  test('legacy messages keep the exact wire shape; empty sets do not add a key', async () => {
    const { stores } = await makeStores();
    const thread = await stores.experienceCopilot.startNewSession('script');
    for (const attachments of [undefined, []]) {
      const row = await stores.experienceCopilot.appendMessage(thread.id, { role: 'user', content: 'Hello', attachments });
      expect(JSON.stringify(toMessageWire(row))).toBe(JSON.stringify({
        id: row.id, threadId: row.threadId, role: 'user', content: 'Hello',
        toolCallsJson: null, toolCallId: null, reasoning: null, reasoningDurationMs: null, createdAt: row.createdAt,
      }));
    }
  });

  test('prompt snapshots survive the real store and wire mapper', async () => {
    const { stores } = await makeStores();
    const thread = await stores.experienceCopilot.startNewSession('script');
    const promptAttachments = [{ presetId: 'p', displayName: 'Preset', promptText: 'Resolved prompt' }];
    await stores.experienceCopilot.appendMessage(thread.id, { role: 'user', content: 'Hello', promptAttachments });
    expect(toMessageWire((await stores.experienceCopilot.listMessages(thread.id))[0]!).promptAttachments).toEqual(promptAttachments);
  });

  test('the full stored attachment shape survives the real store and wire mapper', async () => {
    const { stores } = await makeStores();
    const thread = await stores.experienceCopilot.startNewSession('script');
    const attachment: Attachment = { id: 'file', assetId: 'asset', type: 'file', name: 'a.md', mimeType: 'text/markdown', sizeBytes: 12, tokenCount: 1200, description: 'Summary', summaryTokenCount: 20, includeInPrompt: false };
    await stores.experienceCopilot.appendMessage(thread.id, { role: 'user', attachments: [attachment] });
    expect(toMessageWire((await stores.experienceCopilot.listMessages(thread.id))[0]!).attachments).toEqual([attachment]);
  });

  test('each independently constructed store owns a unique data root, isolated from the workspace tree (TS-6)', async () => {
    const first = await makeStores();
    const second = await makeStores();
    expect(first.stores.content.fileStore.dataRoot).toBe(resolve(first.dataRoot));
    expect(second.stores.content.fileStore.dataRoot).not.toBe(first.stores.content.fileStore.dataRoot);
    const markerName = `ts6-${basename(first.dataRoot)}.txt`;
    const marker = first.stores.content.fileStore.resolvePath('personas', markerName);
    await first.stores.content.fileStore.writeText(marker, 'fixture-owned');
    expect(await first.stores.content.fileStore.readText(marker)).toBe('fixture-owned');
    const secondMarker = second.stores.content.fileStore.resolvePath('personas', markerName);
    expect(await second.stores.content.fileStore.pathExists(secondMarker)).toBe(false);
    expect(await Bun.file(join(process.cwd(), 'data', 'personas', markerName)).exists()).toBe(false);
  });
});
