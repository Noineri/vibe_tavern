import { describe, expect, mock, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStoreContainer } from '@vibe-tavern/db';
import type { Attachment, ImageDescriptionSetting } from '@vibe-tavern/domain';
import { ExperienceCopilotAdapter } from '../src/api/adapters/experience-copilot-adapter.js';
import type { RuntimeApi } from '../src/api/contract/runtime-api.js';
import { AssetService } from '../src/domain/asset/asset-service.js';
import { createProviderProfileService } from '../src/domain/providers/provider-profile-service.js';
import type { ProviderExecutionInput } from '../src/infrastructure/ai/provider-execution-types.js';
import { countTokensDefault } from '../src/infrastructure/ai/tokenizer-service.js';
import { createApp } from '../src/server/app-factory.js';
import { guardModelDiscovery } from './model-discovery-guard.js';

// TS-7: every fixture seeds capability-bearing cached models for the probed
// effective model, so no route can fall back to a discovery request; the
// guards pin that at zero attempts (hostile to <host>/models paths only).
guardModelDiscovery('provider.invalid');
guardModelDiscovery('target.invalid');

// T2: real Hono/adapter/store/asset files/profile ladder/shared actions service;
// only the external model executor is injected. Paths derive from tmpdir/join,
// workspace preload sweeps DB roots; no globals, timers or order assumptions.
// Stable completed responses only; every fresh DB rides the template.
async function setup(cleanupEnabled = true) {
  const root = await mkdtemp(join(tmpdir(), 'vt-agent-attachment-actions-'));
  const stores = await createStoreContainer(join(root, 'test.db'), root);
  await stores.uiSettings.ensureDefaults();
  const providers = createProviderProfileService(stores.providers, stores.proxies);
  const profile = await providers.saveProviderProfile({ name: 'Test', providerPreset: 'openai_compat', defaultModel: 'model', temperature: 0.4 });
  const thread = await stores.experienceCopilot.startNewSession('script');
  const other = await stores.experienceCopilot.startNewSession('other-script');
  const assets = new AssetService(join(root, 'assets'), stores.content);
  const cleanup = mock(async (id: string) => assets.cleanup(id));
  const execute = mock(async (_input: ProviderExecutionInput) => ({ text: '  Short summary.\n' }));
  const describe = mock(async (attachments: Attachment[], _visionModel?: string, _profile?: { providerPreset: string; endpoint: string; apiKey: string | null }): Promise<Map<string, string>> => new Map(attachments.map((att) => [att.id, '  Fresh description.  '])));
  const adapter = new ExperienceCopilotAdapter(stores, providers, undefined, undefined, undefined,
    (id) => assets.loadBuffer(id), cleanupEnabled ? cleanup : undefined, execute, describe);
  const app = await createApp({ runtime: { experienceCopilot: adapter } as RuntimeApi });
  async function file(text = 'Full original notes.'): Promise<Attachment> {
    const result = await assets.upload(new File([text], 'notes.md', { type: 'text/markdown' }));
    return { id: crypto.randomUUID(), assetId: result.assetId, name: 'notes.md', type: 'file', mimeType: 'text/markdown', sizeBytes: Buffer.byteLength(text), tokenCount: result.tokenCount };
  }
  const seed = (attachments: Attachment[], threadId = thread.id) => stores.experienceCopilot.appendMessage(threadId, { role: 'user', content: 'Read this', attachments });
  function request(messageId: string, attachmentId: string, action: string, init: RequestInit = {}, threadId = thread.id) {
    return app.request(`http://localhost/api/experience-copilot/${threadId}/messages/${messageId}/attachments/${attachmentId}${action ? `/${action}` : ''}`, { method: 'POST', ...init });
  }
  const json = (body: unknown, method = 'POST'): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function forkWithAttachment(attachment: Attachment) {
    const character = await stores.characters.create({ name: 'Test' });
    const chat = await stores.chats.createChat({ characterId: character.id, title: 'Test', promptPresetId: null });
    const rpMessage = await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: 'user', authorType: 'user', content: 'Fork point' });
    const branch = await stores.chats.forkBranch(chat.id, rpMessage.id, 'Fork');
    const source = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, 'sidechat-ooc');
    const message = await seed([attachment], source.id);
    const copy = await stores.experienceCopilot.forkChatThreadToBranch(source.id, branch.id, {
      eventPayload: (_kind, payloadJson) => ({ payloadJson }), frontierJson: (value) => value,
      trailingEvent: { kind: 'branch_forked', payload: { at: 0 } },
    });
    return { source, message, copy: copy! };
  }
  return { stores, profile, providers, thread, other, assets, cleanup, execute, describe, file, seed, request, json, forkWithAttachment, app };
}

describe('agent attachment routes (CA-4d1)', () => {
  test('summarize persists summary/count, full-file prompt, effective profile and abort signal', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    await h.stores.experienceCopilot.updateContextMetrics(h.thread.id, { systemTokens: 0, digestTokens: 0, historyTokens: 0, totalTokens: 0, budgetTokens: 1000, reserveTokens: 100, source: 'estimate', measuredAt: '2026-10-24' }, h.profile.id, 'last-model');
    const response = await h.request(message.id, file.id, 'summarize');
    expect(response.status).toBe(200);
    const updated = { ...file, description: 'Short summary.', summaryTokenCount: countTokensDefault('Short summary.') };
    expect(await response.json()).toEqual(updated);
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toEqual(updated);
    const input = h.execute.mock.calls[0]![0];
    expect(input.model).toBe('last-model');
    expect(input.profile.id).toBe(h.profile.id);
    const system = (await Bun.file(join(import.meta.dir, '../assets/attachment-summarize.md')).text()).replace(/\r\n?/g, '\n');
    expect(input.prompt.finalPayload).toEqual({ messages: [{ role: 'system', content: system }, { role: 'user', content: 'Full original notes.' }] });
    expect(input.signal).toBeInstanceOf(AbortSignal);
  });
  test('body profile/model override last-used and apply that model overlay', async () => {
    const h = await setup();
    const selected = await h.providers.saveProviderProfile({ name: 'Selected', providerPreset: 'openai_compat', defaultModel: 'wrong-default', bindPerModel: true });
    await h.stores.providers.update(selected.id, { bindPerModel: true });
    await h.stores.providers.upsertModelSettings(selected.id, 'selected-model', { temperature: 0.25 });
    await h.stores.experienceCopilot.updateContextMetrics(h.thread.id, { systemTokens: 0, digestTokens: 0, historyTokens: 0, totalTokens: 0, budgetTokens: 1000, reserveTokens: 100, source: 'estimate', measuredAt: '2026-10-24' }, h.profile.id, 'last-model');
    const file = await h.file();
    const message = await h.seed([file]);
    expect((await h.request(message.id, file.id, 'summarize', h.json({ providerProfileId: selected.id, model: 'selected-model' }))).status).toBe(200);
    expect(h.execute.mock.calls[0]![0]).toMatchObject({ model: 'selected-model', profile: { id: selected.id, temperature: 0.25 } });
  });
  test('an explicit profile without any last model uses its default', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    expect((await h.request(message.id, file.id, 'summarize', h.json({ providerProfileId: h.profile.id }))).status).toBe(200);
    expect(h.execute.mock.calls[0]![0].model).toBe('model');
  });
  test('without a resolvable profile the summarize validation error names summarizing', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    const response = await h.request(message.id, file.id, 'summarize');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { kind: 'Validation', message: 'Provider profile is required to summarize the attachment (no prior turn to inherit).' } });
    expect(h.execute).not.toHaveBeenCalled();
  });
  test('clear-summary removes both values and include false/true persists independently', async () => {
    const h = await setup();
    const file = { ...await h.file(), description: 'Summary', summaryTokenCount: 4, includeInPrompt: false };
    const message = await h.seed([file]);
    const response = await h.request(message.id, file.id, 'clear-summary');
    expect(response.status).toBe(200);
    const { summaryTokenCount: _removed, ...rest } = file;
    expect(await response.json()).toEqual({ ...rest, description: null });
    for (const includeInPrompt of [true, false]) {
      const response = await h.request(message.id, file.id, 'include-in-prompt', h.json({ includeInPrompt }, 'PATCH'));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      const stored = await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id);
      expect(stored).toEqual({ ...rest, description: null, includeInPrompt });
      expect(Object.hasOwn(stored!, 'summaryTokenCount')).toBe(false);
    }
  });
  test('encoded attachment IDs update the selected file without touching its neighbor', async () => {
    const harness = await setup();
    const selected = { ...await harness.file(), id: 'folder/file' };
    const neighbor = { ...await harness.file(), id: 'file' };
    const message = await harness.seed([selected, neighbor]);
    const response = await harness.request(message.id, encodeURIComponent(selected.id), 'include-in-prompt', harness.json({ includeInPrompt: false }, 'PATCH'));
    expect(response.status).toBe(200);
    expect(await harness.stores.experienceCopilot.findMessageAttachment(message.id, selected.id)).toEqual({ ...selected, includeInPrompt: false });
    expect(await harness.stores.experienceCopilot.findMessageAttachment(message.id, neighbor.id)).toEqual(neighbor);
  });
  test('include validates a boolean rather than silently changing state', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    expect((await h.request(message.id, file.id, 'include-in-prompt', h.json({ includeInPrompt: 'false' }, 'PATCH'))).status).toBe(400);
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toEqual(file);
  });
  test('delete removes the asset after the row edit and is idempotent', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await h.request(message.id, file.id, '', { method: 'DELETE' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toBeNull();
    expect(await h.assets.loadBuffer(file.assetId)).toBeNull();
    expect(h.cleanup).toHaveBeenCalledTimes(1);
  });
  test('a fork copy retains the shared file until its last reference is removed', async () => {
    const h = await setup();
    const file = await h.file();
    const { source, message, copy } = await h.forkWithAttachment(file);
    expect((await h.request(message.id, file.id, '', { method: 'DELETE' }, source.id)).status).toBe(200);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
    const copied = (await h.stores.experienceCopilot.listMessages(copy.id))[0]!;
    expect(copied.attachments).toEqual([file]);
    expect((await h.request(copied.id, file.id, '', { method: 'DELETE' }, copy.id)).status).toBe(200);
    expect(h.cleanup).toHaveBeenCalledWith(file.assetId);
    expect(await h.assets.loadBuffer(file.assetId)).toBeNull();
  });
  test('every route refuses foreign-thread and missing messages without side effects', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    const actions = [['summarize', h.json({ providerProfileId: h.profile.id })], ['clear-summary', {}], ['include-in-prompt', h.json({ includeInPrompt: false }, 'PATCH')], ['', { method: 'DELETE' }]] as const;
    for (const [action, init] of actions) {
      expect((await h.request(message.id, file.id, action, init, h.other.id)).status).toBe(404);
      expect((await h.request('missing', file.id, action, init)).status).toBe(404);
    }
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toEqual(file);
  });
  test('image summarize returns the shared refusal code', async () => {
    const h = await setup();
    const image: Attachment = { ...await h.file(), type: 'image', mimeType: 'image/png' };
    const message = await h.seed([image]);
    const response = await h.request(message.id, image.id, 'summarize', h.json({ providerProfileId: h.profile.id }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { details: { code: 'attachment_not_text' } } });
    expect(h.execute).not.toHaveBeenCalled();
  });
  test('request abort reaches generation and a late result cannot overwrite attachments', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    const controller = new AbortController();
    h.execute.mockImplementation(async ({ signal }) => {
      expect(signal?.aborted).toBe(false);
      controller.abort();
      expect(signal?.aborted).toBe(true);
      return { text: 'Too late' };
    });
    await h.request(message.id, file.id, 'summarize', { ...h.json({ providerProfileId: h.profile.id }), signal: controller.signal });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toEqual(file);
  });
  test('without optional cleanup row deletion leaves the physical asset alone', async () => {
    const h = await setup(false);
    const file = await h.file();
    const message = await h.seed([file]);
    expect((await h.request(message.id, file.id, '', { method: 'DELETE' })).status).toBe(200);
    expect(await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id)).toBeNull();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
    expect(h.cleanup).not.toHaveBeenCalled();
  });
});

describe('agent turn attachment cleanup (CA-4d2)', () => {
  async function deleteTurn(h: Awaited<ReturnType<typeof setup>>, messageId: string, includeUserMessage: boolean, threadId = h.thread.id) {
    return h.app.request(`http://localhost/api/experience-copilot/${threadId}/turns/delete`, h.json({ messageId, includeUserMessage }));
  }
  test('deleting the exchange deletes all user files after removing the rows, with unchanged wire shape', async () => {
    const h = await setup();
    const first = await h.file('First file');
    const second = await h.file('Second file');
    const user = await h.seed([first, second]);
    const assistant = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'assistant', content: 'Answer' });
    h.cleanup.mockImplementation(async (assetId) => {
      expect(await h.stores.experienceCopilot.listMessages(h.thread.id)).toEqual([]);
      h.assets.cleanup(assetId);
    });
    const response = await deleteTurn(h, assistant.id, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deletedMessageIds: [user.id, assistant.id], deletedUserMessageId: user.id });
    expect(h.cleanup).toHaveBeenCalledTimes(2);
    expect(await h.assets.loadBuffer(first.assetId)).toBeNull();
    expect(await h.assets.loadBuffer(second.assetId)).toBeNull();
  });
  test('a forked thread keeps the shared asset until its own turn is deleted', async () => {
    const h = await setup();
    const file = await h.file();
    const { source, message, copy } = await h.forkWithAttachment(file);
    expect((await deleteTurn(h, message.id, true, source.id)).status).toBe(200);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
    const copied = (await h.stores.experienceCopilot.listMessages(copy.id))[0]!;
    expect(copied.attachments).toEqual([file]);
    expect((await deleteTurn(h, copied.id, true, copy.id)).status).toBe(200);
    expect(h.cleanup).toHaveBeenCalledWith(file.assetId);
    expect(await h.assets.loadBuffer(file.assetId)).toBeNull();
  });
  test('a digest-floor refusal deletes neither rows nor files', async () => {
    const h = await setup();
    const file = await h.file();
    const user = await h.seed([file]);
    await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'assistant', content: 'Answer' });
    const anchor = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'user', content: 'Kept turn' });
    await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'digest', content: 'Digest', toolCallId: anchor.id });
    const before = await h.stores.experienceCopilot.listMessages(h.thread.id);
    expect((await deleteTurn(h, user.id, true)).status).toBe(409);
    expect(await h.stores.experienceCopilot.listMessages(h.thread.id)).toEqual(before);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
  });
  test('deleting only the assistant turn preserves the user attachment and its file', async () => {
    const h = await setup();
    const file = await h.file();
    const user = await h.seed([file]);
    const assistant = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'assistant', content: 'Answer' });
    const response = await deleteTurn(h, assistant.id, false);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deletedMessageIds: [assistant.id], deletedUserMessageId: null });
    expect(await h.stores.experienceCopilot.findMessageAttachment(user.id, file.id)).toEqual(file);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
  });
  test('user-row refusal and missing message/thread delete no assets', async () => {
    const h = await setup();
    const file = await h.file();
    const user = await h.seed([file]);
    expect((await deleteTurn(h, user.id, false)).status).toBe(400);
    expect((await deleteTurn(h, 'missing', true)).status).toBe(404);
    expect((await deleteTurn(h, user.id, true, 'missing-thread')).status).toBe(404);
    expect(await h.stores.experienceCopilot.findMessageAttachment(user.id, file.id)).toEqual(file);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
  });
  test('absent cleanup deletes the rows without deleting files', async () => {
    const h = await setup(false);
    const file = await h.file();
    const user = await h.seed([file]);
    expect((await deleteTurn(h, user.id, true)).status).toBe(200);
    expect(await h.stores.experienceCopilot.listMessages(h.thread.id)).toEqual([]);
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
    expect(h.cleanup).not.toHaveBeenCalled();
  });
  test('keepAttachmentFiles (CA-4e1) deletes the rows and keeps the files', async () => {
    const h = await setup();
    const file = await h.file();
    const user = await h.seed([file]);
    const assistant = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: 'assistant', content: 'Answer' });
    const response = await h.app.request(`http://localhost/api/experience-copilot/${h.thread.id}/turns/delete`,
      h.json({ messageId: assistant.id, includeUserMessage: true, keepAttachmentFiles: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deletedMessageIds: [user.id, assistant.id], deletedUserMessageId: user.id });
    expect(await h.stores.experienceCopilot.listMessages(h.thread.id)).toEqual([]);
    expect(h.cleanup).not.toHaveBeenCalled();
    expect(await h.assets.loadBuffer(file.assetId)).not.toBeNull();
  });
});

describe('agent attachment description routes (CA-4g1)', () => {
  async function image(h: Awaited<ReturnType<typeof setup>>): Promise<Attachment> {
    return { ...await h.file(), type: 'image' as const, mimeType: 'image/png', name: 'capture.png' };
  }
  test('the description PATCH persists as given', async () => {
    const h = await setup();
    const file = await h.file();
    const message = await h.seed([file]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${file.id}/description`,
      h.json({ description: 'Hand-written.' }, 'PATCH'),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect((await h.stores.experienceCopilot.findMessageAttachment(message.id, file.id))?.description).toBe('Hand-written.');
  });
  test('regenerate describes through the vision model, persists trimmed, and returns the text', async () => {
    const h = await setup();
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ description: 'Fresh description.' });
    expect(h.describe).toHaveBeenCalledTimes(1);
    expect(h.describe.mock.calls[0]![1]).toBe('vision-model');
    expect((await h.stores.experienceCopilot.findMessageAttachment(message.id, shot.id))?.description).toBe('Fresh description.');
  });
  test('regenerate on a text file is the chat twin validation refusal', async () => {
    const h = await setup();
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    const file = await h.file();
    const message = await h.seed([file]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${file.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: 'Only image or video attachments can be described.' } });
    expect(h.describe).not.toHaveBeenCalled();
  });
  test('a profile without a vision model is the chat twin validation refusal', async () => {
    const h = await setup();
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: 'No vision model configured in the active provider profile. Set one in Provider settings.' } });
    expect(h.describe).not.toHaveBeenCalled();
  });
  test("another thread's message is 404 for both routes", async () => {
    const h = await setup();
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const base = `http://localhost/api/experience-copilot/${h.other.id}/messages/${message.id}/attachments/${shot.id}`;
    expect((await h.app.request(`${base}/description`, h.json({ description: 'x' }, 'PATCH'))).status).toBe(404);
    expect((await h.app.request(`${base}/regenerate-description`, h.json({ providerProfileId: h.profile.id }))).status).toBe(404);
    expect(h.describe).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // NI-33 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 rule 9): the explicit agent
  // describe resolves the SAME frozen operation as the agent send — the
  // adopted exact pair once the global setting is set, Manual only still
  // served (rule 5), a missing target the state's honest validation error and
  // never a redirect. The describe seam is this file's established mock; its
  // captured (model, profile) args are the address proof.
  // ---------------------------------------------------------------------------
  test('an adopted setting routes the explicit describe through the adopted target pair, not the legacy vision model', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'when_needed', target: { providerProfileId: target.id, model: 'target-model' } } satisfies ImageDescriptionSetting });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ description: 'Fresh description.' });
    expect(h.describe).toHaveBeenCalledTimes(1);
    expect(h.describe.mock.calls[0]![1]).toBe('target-model');
    expect(h.describe.mock.calls[0]![2]).toMatchObject({ id: target.id });
    expect((await h.stores.experienceCopilot.findMessageAttachment(message.id, shot.id))?.description).toBe('Fresh description.');
  });

  test('manual only still serves the explicit describe through the adopted target', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'manual_only', target: { providerProfileId: target.id, model: 'target-model' } } satisfies ImageDescriptionSetting });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(200);
    expect(h.describe.mock.calls[0]![1]).toBe('target-model');
    expect(h.describe.mock.calls[0]![2]).toMatchObject({ id: target.id });
  });

  test('an explicitly cleared target refuses the describe with the honest error instead of the legacy fallback', async () => {
    const h = await setup();
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'when_needed', target: null } satisfies ImageDescriptionSetting });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: 'No image-description model is available. Set one in Settings → Images.' } });
    expect(h.describe).not.toHaveBeenCalled();
  });

  test('a stale adopted target refuses the describe instead of redirecting to the legacy fallback', async () => {
    const h = await setup();
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'vision-model' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'when_needed', target: { providerProfileId: 'deleted-profile', model: 'target-model' } } satisfies ImageDescriptionSetting });
    const shot = await image(h);
    const message = await h.seed([shot]);
    const response = await h.app.request(
      `http://localhost/api/experience-copilot/${h.thread.id}/messages/${message.id}/attachments/${shot.id}/regenerate-description`,
      h.json({ providerProfileId: h.profile.id }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: 'The saved image-description model is no longer available. Set a new one in Settings → Images.' } });
    expect(h.describe).not.toHaveBeenCalled();
  });
});

describe('shell profile image route (CA-4e1)', () => {
  function imageRoute(h: Awaited<ReturnType<typeof setup>>, query: string) {
    return h.app.request(`http://localhost/api/experience-copilot/image-route${query}`);
  }
  test('a vision model answers native', async () => {
    const h = await setup();
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: true } }]);
    const response = await imageRoute(h, `?providerProfileId=${h.profile.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ route: 'native' });
  });
  test('a non-vision model with a fallback answers describe, without one none', async () => {
    const h = await setup();
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: false } }]);
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'none' });
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'fallback' });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}&model=model`)).json()).toEqual({ route: 'describe' });
  });
  test('an unknown profile is the shared not-found family', async () => {
    const h = await setup();
    const response = await imageRoute(h, '?providerProfileId=missing');
    expect(response.status).toBe(404);
  });
  test('no model in the query and none in the profile is a validation error', async () => {
    const h = await setup();
    const bare = await h.providers.saveProviderProfile({ name: 'Bare', providerPreset: 'openai_compat', defaultModel: null });
    const response = await imageRoute(h, `?providerProfileId=${bare.id}`);
    expect(response.status).toBe(400);
  });

  // ---------------------------------------------------------------------------
  // NI-33: the shell's profile-level advisory route is the SAME policy
  // projection as the chat route and the agent send (acceptance: RP,
  // Co-Author and the shared agents agree on native, describe or unavailable).
  // With the global setting unset the two legacy tests above stay the
  // byte-identical compatibility pin; adopted settings follow the mode x
  // capability matrix instead of the legacy fallback derivation.
  // ---------------------------------------------------------------------------
  const whenNeededOn = (targetProfileId: string): ImageDescriptionSetting => ({
    mode: 'when_needed', target: { providerProfileId: targetProfileId, model: 'target-model' },
  });
  test('manual only answers none even with a legacy fallback; the explicit action still serves it', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: false } }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'fallback' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'manual_only', target: { providerProfileId: target.id, model: 'target-model' } } satisfies ImageDescriptionSetting });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'none' });
  });
  test('when-needed on an unknown-capability primary answers none without promising a describe', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'fallback' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.stores.uiSettings.update({ imageDescriptionSetting: whenNeededOn(target.id) });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'none' });
  });
  test('when-needed on a confirmed non-vision primary still answers describe through the adopted target', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: false } }]);
    await h.stores.uiSettings.update({ imageDescriptionSetting: whenNeededOn(target.id) });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'describe' });
  });
  test('an explicitly cleared target answers none even with a legacy fallback assigned', async () => {
    const h = await setup();
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: false } }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'fallback' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'when_needed', target: null } satisfies ImageDescriptionSetting });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'none' });
  });
  test('a stale adopted target answers none instead of promising the legacy fallback', async () => {
    const h = await setup();
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: false } }]);
    await h.providers.saveProviderProfile({ ...h.profile, visionModel: 'fallback' });
    await h.stores.uiSettings.update({ imageDescriptionSetting: { mode: 'when_needed', target: { providerProfileId: 'deleted-profile', model: 'target-model' } } satisfies ImageDescriptionSetting });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'none' });
  });
  test('an adopted setting keeps a native primary native', async () => {
    const h = await setup();
    const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', defaultModel: 'target-default' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await h.stores.providers.saveCachedModels(h.profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: true } }]);
    await h.stores.uiSettings.update({ imageDescriptionSetting: whenNeededOn(target.id) });
    expect(await (await imageRoute(h, `?providerProfileId=${h.profile.id}`)).json()).toEqual({ route: 'native' });
  });
});
