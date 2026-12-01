import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn, test } from 'bun:test';
import type { LanguageModel, ModelMessage } from 'ai';
import { createStoreContainer, deleteCopilotTurn } from '@vibe-tavern/db';
import type { Attachment, ImageDescriptionSetting } from '@vibe-tavern/domain';
import { isAgentContentTurn, storeMessagesToHistory, streamAgentTurn, type AgentStreamDeps, type AgentStreamSeams, type AgentStreamStore, type AgentTurnRequest } from '../src/domain/agent/agent-stream.js';
import * as vision from '../src/infrastructure/ai/vision-gate.js';
import { makeStreamTextDouble, type FakeStreamTextTurn, type StreamTextCall, type StreamTextPart } from './provider-boundary-test-builders.js';
import { strictTestDouble } from './strict-test-double.js';
import { guardModelDiscovery } from './model-discovery-guard.js';

guardModelDiscovery('saved-user.invalid');

// T2: real generic loop, store, patch writer, media step and gate. Only the
// external model and vision-description calls are fake; DBs use the template.
// Each fixture owns a unique mkdtemp data root (TS-4). Restore spies between
// tests and after the file; no fixed paths, global state, sleeps, i18n
// initialization or platform/order assumptions.
const spies: Array<{ mockRestore(): void }> = [];
function restore() { for (const spy of spies.splice(0)) spy.mockRestore(); }
beforeEach(restore);
afterEach(restore);
afterAll(restore);

const image: Attachment = { id: 'image', assetId: 'image-asset', type: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: 4 };
const file: Attachment = { id: 'file', assetId: 'file-asset', type: 'file', name: 'notes.md', mimeType: 'text/markdown', sizeBytes: 12, tokenCount: 1200 };
const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
async function fixture(hasVision = false, visionModel: string | null = null, policy?: (targetProfileId: string) => ImageDescriptionSetting) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'vt-agent-attachments-stream-'));
  const stores = await createStoreContainer(':memory:', dataRoot);
  const profile = await stores.providers.create({ name: 'Test', providerPreset: 'openai_compat', endpoint: 'https://provider.invalid/v1', defaultModel: 'model', proxyMode: 'direct' });
  let targetId: string | null = null;
  let setting: ImageDescriptionSetting | null = null;
  if (policy) {
    const target = await stores.providers.create({ name: 'Describe target', providerPreset: 'openai_compat', endpoint: 'https://target.invalid/v1', defaultModel: 'unused-target-model', proxyMode: 'direct' });
    await stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    targetId = target.id;
    setting = policy(target.id);
  }
  const thread = await stores.experienceCopilot.startNewSession('script');
  const store = stores.experienceCopilot;
  let captured: ModelMessage[] = [];
  const stream = mock((_options: StreamTextCall) => {
    captured = _options.messages ?? [];
    return { parts: [{ type: 'text-delta', id: 'aas-fake', text: 'Reply' } satisfies StreamTextPart] };
  });
  const loader = mock(async (id: string): Promise<Buffer | null> => id === 'file-asset' ? Buffer.from('Whole file\nLast line\n') : bytes);
  const resolveVisionAssets = mock(async () => ({
    cachedModels: [{ modelSlug: 'model', capabilities: { vision: hasVision } }],
    visionModel, assetLoader: loader,
    imageDescriptionProfiles: stores.providers,
    ...(setting !== null ? { imageDescriptionSetting: setting } : {}),
  }));
  const deps: AgentStreamDeps = {
    store: {
      getById: (id) => store.getById(id), listMessages: (id) => store.listMessages(id),
      appendMessage: (id, input) => store.appendMessage(id, input),
      setToolResultOutput: (...args) => store.setToolResultOutput(...args),
      updateContextMetrics: (...args) => store.updateContextMetrics(...args),
      updateMessageAttachment: (...args) => store.updateMessageAttachment(...args),
    },
    getProviderProfile: async () => profile, getEffectiveProviderProfile: async () => profile,
    resolveModel: () => ({}) as LanguageModel,
    streamText: makeStreamTextDouble((options) => stream(options), 'agent-attachments-stream streamText'), resolveVisionAssets,
    deleteTurn: (id, messageId, includeUser) => deleteCopilotTurn({ db: stores.db }, id, messageId, includeUser),
  };
  const seams: AgentStreamSeams = {
    logChannelPrefix: 'test-agent', threadLabel: 'Thread',
    limits: { contextBudgetTokens: 10000, responseReserveTokens: 1000, toolLoopCeiling: 10 },
    loadContext: async () => null, resolveProfile: async () => null, buildTools: () => ({}),
    assemble: async ({ history }) => ({
      systemMessage: 'System', messages: [{ role: 'system', content: 'System' }, ...history.filter((message) => message.role !== 'digest')],
      tokenAccounting: { system: 1, digest: 0, attached: 0, history: 1, total: 2 },
    }),
  };
  async function run(request: Partial<AgentTurnRequest> = {}, overrides: Partial<AgentStreamDeps> = {}) {
    const events = [];
    for await (const event of streamAgentTurn({ threadId: thread.id, providerProfileId: profile.id, content: 'Look', ...request }, { ...deps, ...overrides }, seams)) events.push(event);
    return events;
  }
  return { stores, store, thread, deps, seams, run, stream, loader, resolveVisionAssets, messages: () => captured, dataRoot, targetId };
}

describe('generic agent attachments (CA-4b1)', () => {
  test('the shared content-mode predicate includes attachment-only turns and treats empty arrays as absent', () => {
    expect(isAgentContentTurn({})).toBe(false);
    expect(isAgentContentTurn({ attachments: [] })).toBe(false);
    expect(isAgentContentTurn({ attachments: [image] })).toBe(true);
    expect(isAgentContentTurn({ content: 'Text' })).toBe(true);
    expect(isAgentContentTurn({ content: '' })).toBe(true);
  });
  test('native vision gets the actual image bytes', async () => {
    const h = await fixture(true);
    const events = await h.run({ attachments: [image] });
    expect(events.map((event) => event.event)).toEqual(['user-message-saved', 'text-delta', 'finish']);
    expect(h.messages()[1]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', image: bytes, mediaType: 'image/png' }] });
  });
  test('fallback describes and persists on the owning prior and newly appended rows', async () => {
    const describe = spyOn(vision, 'describeAttachments').mockResolvedValue(new Map([['old-image', 'Old tower'], ['image', 'New tower']]));
    spies.push(describe);
    const h = await fixture(false, 'fallback');
    const prior = await h.store.appendMessage(h.thread.id, { role: 'user', content: 'Earlier', attachments: [{ ...image, id: 'old-image' }, file] });
    expect((await h.run({ attachments: [image] })).at(-1)?.event).toBe('finish');
    expect(describe).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.messages())).toContain('Old tower');
    expect(JSON.stringify(h.messages())).toContain('New tower');
    const rows = await h.store.listMessages(h.thread.id);
    expect(await h.store.findMessageAttachment(prior.id, 'old-image')).toEqual({ ...image, id: 'old-image', description: 'Old tower' });
    expect(rows.find((row) => row.role === 'user' && row.id !== prior.id)?.attachments).toEqual([{ ...image, description: 'New tower' }]);
    expect(await h.store.findMessageAttachment(prior.id, file.id)).toEqual(file);
  });
  test('a current unseen image produces only the setup error event, never calls the model, and keeps the user row', async () => {
    const h = await fixture();
    const events = await h.run({ attachments: [image] }, { resolveVisionAssets: undefined });
    expect(events.map((event) => event.event)).toEqual(['user-message-saved', 'error']);
    expect(JSON.parse(events[0]!.data)).toEqual({ messageId: (await h.store.listMessages(h.thread.id))[0]!.id });
    expect(JSON.parse(events[1]!.data)).toMatchObject({ message: expect.stringContaining('Cannot process images:'), category: expect.any(String) });
    expect(h.stream).not.toHaveBeenCalled();
    expect((await h.store.listMessages(h.thread.id))[0]?.attachments).toEqual([image]);
  });
  test('an unseen image in an earlier turn becomes the CA-1g note and generation proceeds', async () => {
    const h = await fixture();
    await h.store.appendMessage(h.thread.id, { role: 'user', content: 'Earlier', attachments: [image] });
    expect((await h.run()).at(-1)?.event).toBe('finish');
    expect(h.messages()[1]).toEqual({ role: 'user', content: [
      { type: 'text', text: 'Earlier' },
      { type: 'text', text: '[Image attachment: a.png]\nThe current model cannot see this attachment and no description is available.' },
    ] });
  });
  test('a text file sends its whole text', async () => {
    const h = await fixture();
    await h.run({ attachments: [file] });
    expect(h.messages()[1]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'text', text: '[Attached file: notes.md]\nWhole file\nLast line\n' }] });
  });
  test('a summarized prior file sends its summary without loading the full asset', async () => {
    const h = await fixture();
    await h.store.appendMessage(h.thread.id, { role: 'user', attachments: [{ ...file, description: 'Summary', summaryTokenCount: 20 }] });
    await h.run();
    expect(JSON.stringify(h.messages())).toContain('[Attached file: notes.md]\\nSummary');
    expect(h.loader).not.toHaveBeenCalled();
  });
  test('excluded files and generated-image slots stay out; no visible attachments means no vision dependency', async () => {
    const h = await fixture();
    await h.run({ attachments: [{ ...file, includeInPrompt: false }, { ...image, imageGen: { mode: 'portrait', profileId: 'p', params: {} } }] });
    expect(h.messages()).toEqual([{ role: 'system', content: 'System' }, { role: 'user', content: 'Look' }]);
    expect(h.resolveVisionAssets).not.toHaveBeenCalled();
    expect(h.loader).not.toHaveBeenCalled();
  });
  test('regenerate keeps the surviving user attachment and does not push another user row', async () => {
    const h = await fixture(true);
    const user = await h.store.appendMessage(h.thread.id, { role: 'user', content: 'Original', attachments: [image] });
    await h.store.appendMessage(h.thread.id, { role: 'assistant', content: 'Replaced' });
    await h.run({ content: undefined, regenerate: true });
    expect(JSON.stringify(h.messages())).toContain('Original');
    expect(h.messages()[1]?.content).toEqual([{ type: 'text', text: 'Original' }, { type: 'image', image: bytes, mediaType: 'image/png' }]);
    const users = (await h.store.listMessages(h.thread.id)).filter((row) => row.role === 'user');
    expect(users.map((row) => row.id)).toEqual([user.id]);
  });
  test('an attachment-only turn persists empty content plus attachments and streams', async () => {
    const h = await fixture();
    expect((await h.run({ content: undefined, attachments: [file] })).at(-1)?.event).toBe('finish');
    expect((await h.store.listMessages(h.thread.id))[0]).toMatchObject({ role: 'user', content: '', attachments: [file] });
  });
  test('zero-attachment history and tool messages use the exact converter without media calls', async () => {
    const h = await fixture();
    await h.store.appendMessage(h.thread.id, { role: 'assistant', content: '', toolCallsJson: JSON.stringify([{ toolCallId: 'call', toolName: 'tool', input: {} }]) });
    await h.store.appendMessage(h.thread.id, { role: 'tool', content: JSON.stringify({ toolName: 'tool', output: 'Result' }), toolCallId: 'call' });
    await h.run();
    expect(h.messages()).toEqual([
      { role: 'system', content: 'System' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call', toolName: 'tool', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call', toolName: 'tool', output: { type: 'text', value: '{"result":"Result"}' } }] },
      { role: 'user', content: 'Look' },
    ]);
    expect(h.resolveVisionAssets).not.toHaveBeenCalled();
    expect(h.loader).not.toHaveBeenCalled();
  });
  test('description writes are optional when the port or appended row id is absent', async () => {
    spies.push(spyOn(vision, 'describeAttachments').mockResolvedValue(new Map([[image.id, 'Tower']])));
    for (const missing of ['port', 'id']) {
      const h = await fixture(false, 'fallback');
      if (missing === 'port') delete h.deps.store.updateMessageAttachment;
      else h.deps.store.appendMessage = async (id, input) => { await h.store.appendMessage(id, input); };
      expect((await h.run({ attachments: [image] })).at(-1)?.event).toBe('finish');
      expect((await h.store.listMessages(h.thread.id))[0]?.attachments).toEqual([image]);
    }
  });
  test('voice errors, missing assets and describe errors produce the same setup error event', async () => {
    for (const mode of ['voice', 'asset', 'describe']) {
      const h = await fixture(mode === 'asset', mode === 'describe' ? 'fallback' : null);
      if (mode === 'asset') h.loader.mockResolvedValue(null);
      if (mode === 'describe') spies.push(spyOn(vision, 'describeAttachments').mockRejectedValue(new Error('Describe provider failed')));
      const attachment: Attachment = mode === 'voice' ? { ...file, type: 'audio', mimeType: 'audio/webm' } : image;
      expect((await h.run({ attachments: [attachment] })).map((event) => event.event)).toEqual(['user-message-saved', 'error']);
      expect(h.stream).not.toHaveBeenCalled();
    }
  });
  test('the stored history projection omits empty lists and never adds attachments to tool/assistant rows', () => {
    const base = { id: 'm', content: 'Text', toolCallId: null, toolCallsJson: null };
    expect(storeMessagesToHistory([{ ...base, role: 'user', attachments: [{ ...file, includeInPrompt: false }] }])).toEqual([{ role: 'user', content: 'Text' }]);
    expect(storeMessagesToHistory([{ ...base, role: 'assistant', attachments: [image] }])).toEqual([{ role: 'assistant', content: 'Text' }]);
  });
  test('each fixture owns a unique data root, isolated from the workspace tree (TS-4)', async () => {
    const first = await fixture();
    const second = await fixture();
    expect(first.stores.content.fileStore.dataRoot).toBe(resolve(first.dataRoot));
    expect(second.stores.content.fileStore.dataRoot).not.toBe(first.stores.content.fileStore.dataRoot);
    const markerName = `ts4-${basename(first.dataRoot)}.txt`;
    const marker = first.stores.content.fileStore.resolvePath('personas', markerName);
    await first.stores.content.fileStore.writeText(marker, 'fixture-owned');
    expect(await first.stores.content.fileStore.readText(marker)).toBe('fixture-owned');
    const secondMarker = second.stores.content.fileStore.resolvePath('personas', markerName);
    expect(await second.stores.content.fileStore.pathExists(secondMarker)).toBe(false);
    expect(await Bun.file(join(process.cwd(), 'data', 'personas', markerName)).exists()).toBe(false);
  });
});

// Receipt L1: runtime-derived paths; discovery guard restores fetch in all
// hooks; parked I/O/no sleeps; no OS/order assumptions; the same real loop
// and SQLite boundary (provider DI plus explicit store-port faults); saved
// state asserted at the yield boundary; template roots/cache, no discovery.

async function turnFixture() {
  const base = await fixture(), store: AgentStreamStore = base.store;
  const h = { ...base, store };
  const profile = await h.stores.providers.create({ name: "Saved user fixture", providerPreset: "openai_compat", endpoint: "https://saved-user.invalid/v1", defaultModel: "model", proxyMode: "direct" });
  await h.stores.providers.saveCachedModels(profile.id, [{ modelSlug: "model", modelName: "Fixture", contextLength: null, capabilities: { vision: false } }]);
  const generate = mock((): FakeStreamTextTurn => ({ parts: [{ type: "text-delta", id: "reply", text: "Reply" }] }));
  const assemble = mock(async () => ({ systemMessage: "System", messages: [{ role: "system" as const, content: "System" }], tokenAccounting: { system: 1, digest: 0, history: 0, attached: 0, total: 1 } }));
  const deps = {
    store: h.store, getProviderProfile: async () => profile, getEffectiveProviderProfile: async () => profile,
    resolveModel: () => strictTestDouble<Exclude<LanguageModel, string>>({ specificationVersion: "v3", provider: "fixture", modelId: "model" }, "saved user model"),
    streamText: makeStreamTextDouble(generate, "saved user provider"),
    deleteTurn: (id, messageId, includeUser) => deleteCopilotTurn({ db: h.stores.db }, id, messageId, includeUser),
  } satisfies AgentStreamDeps;
  const seams = {
    logChannelPrefix: "test.saved-user", threadLabel: "Thread",
    limits: { contextBudgetTokens: 10000, responseReserveTokens: 1000, toolLoopCeiling: 10 },
    loadContext: async () => null, resolveProfile: async () => null, buildTools: () => ({}), assemble: async () => assemble(),
  } satisfies AgentStreamSeams;
  const request: AgentTurnRequest = { threadId: h.thread.id, providerProfileId: profile.id, content: "Quoted question" };
  function turn(patch: Partial<AgentTurnRequest> = {}, signal?: AbortSignal) { return streamAgentTurn({ ...request, ...patch }, deps, seams, signal); }
  return { ...h, deps, seams, request, turn, generate, assemble, rows: () => h.stores.experienceCopilot.listMessages(h.thread.id) };
}
async function drain(turn: ReturnType<typeof streamAgentTurn>) {
  const events = []; for await (const event of turn) events.push(event); return events;
}

it("emits exactly the durable user ID before assembly/provider execution and never acknowledges an assistant row", async () => {
  const h = await turnFixture(), turn = h.turn();
  try {
    const first = await turn.next(), rows = await h.rows();
    expect(first).toEqual({ done: false, value: { event: "user-message-saved", data: JSON.stringify({ messageId: rows[0]!.id }) } });
    expect(rows).toHaveLength(1); expect(rows[0]!.role).toBe("user");
    expect(h.assemble).not.toHaveBeenCalled(); expect(h.generate).not.toHaveBeenCalled();
    expect((await drain(turn)).map((event) => event.event)).toEqual(["text-delta", "finish"]);
    expect((await h.rows()).map((row) => row.role)).toEqual(["user", "assistant"]);
  } finally { await turn.return(undefined); }
});

it("does not acknowledge an unresolved append; actual persistence alone releases the receipt", async () => {
  const h = await turnFixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const append = h.store.appendMessage.bind(h.store);
  h.store.appendMessage = async (id, input) => { entered.resolve(); await release.promise; return append(id, input); };
  const turn = h.turn(); let settled = false;
  const pulling = turn.next().then((result) => { settled = true; return result; });
  try {
    await entered.promise;
    expect(settled).toBe(false); expect(await h.rows()).toEqual([]);
    expect(h.assemble).not.toHaveBeenCalled(); expect(h.generate).not.toHaveBeenCalled();
    release.resolve();
    const first = await pulling, rows = await h.rows();
    expect(first).toMatchObject({ done: false, value: { event: "user-message-saved", data: JSON.stringify({ messageId: rows[0]!.id }) } });
  } finally { release.resolve(); await pulling; await turn.return(undefined); }
});

it("refuses before persistence when Stop wins during preparation, without a receipt or provider call", async () => {
  const h = await turnFixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), stop = new AbortController();
  h.seams.loadContext = async () => { entered.resolve(); await release.promise; return null; };
  const turn = h.turn({}, stop.signal), pulling = turn.next();
  try {
    await entered.promise; stop.abort(new Error("Stopped before save")); release.resolve();
    await expect(pulling).rejects.toThrow("Stopped before save");
    expect(await h.rows()).toEqual([]); expect(h.generate).not.toHaveBeenCalled();
  } finally { release.resolve(); await turn.return(undefined); }
});

it("a refused append cannot issue a receipt or start generation", async () => {
  const h = await turnFixture();
  h.store.appendMessage = async () => { throw new Error("Write refused"); };
  await expect(h.turn().next()).rejects.toThrow("Write refused");
  expect(await h.rows()).toEqual([]); expect(h.assemble).not.toHaveBeenCalled(); expect(h.generate).not.toHaveBeenCalled();
});

it("an append rejection after a durable write still cannot invent a successful receipt", async () => {
  const h = await turnFixture(), append = h.store.appendMessage.bind(h.store);
  h.store.appendMessage = async (id, input) => { await append(id, input); throw new Error("Write acknowledgement lost"); };
  await expect(h.turn().next()).rejects.toThrow("Write acknowledgement lost");
  expect((await h.rows()).map((row) => row.role)).toEqual(["user"]); expect(h.generate).not.toHaveBeenCalled();
});

it("a later assembly failure cannot revoke the accepted row's earlier receipt", async () => {
  const h = await turnFixture(); h.seams.assemble = async () => { throw new Error("Assembly failed after save"); };
  const turn = h.turn(), first = await turn.next();
  expect(first.value).toEqual({ event: "user-message-saved", data: JSON.stringify({ messageId: (await h.rows())[0]!.id }) });
  await expect(turn.next()).rejects.toThrow("Assembly failed after save");
  expect((await h.rows()).map((row) => row.role)).toEqual(["user"]); expect(h.generate).not.toHaveBeenCalled();
});

it("a later provider setup failure follows the same real saved-row receipt", async () => {
  const h = await turnFixture(); h.deps.streamText = makeStreamTextDouble(() => { throw new Error("Provider setup refused"); }, "saved user setup refusal");
  const events = await drain(h.turn());
  expect(events.map((event) => event.event)).toEqual(["user-message-saved", "error"]);
  expect(JSON.parse(events[0]!.data)).toEqual({ messageId: (await h.rows())[0]!.id });
  expect(JSON.parse(events[1]!.data).message).toContain("Provider setup refused");
  expect((await h.rows()).map((row) => row.role)).toEqual(["user"]);
});

it("provider failure preserves the receipt and separately persists the partial assistant body", async () => {
  const h = await turnFixture();
  h.deps.streamText = makeStreamTextDouble(() => ({ parts: (async function* () { yield { type: "text-delta" as const, id: "partial", text: "Partial" }; throw new Error("Upstream lost"); })() }), "saved user partial provider");
  const events = await drain(h.turn()), rows = await h.rows();
  expect(events.map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "error"]);
  expect(JSON.parse(events[0]!.data)).toEqual({ messageId: rows[0]!.id });
  expect(rows.map(({ role, content }) => ({ role, content }))).toEqual([{ role: "user", content: "Quoted question" }, { role: "assistant", content: "Partial" }]);
});

it("Stop after save keeps the receipt and durable user body without requiring assistant completion", async () => {
  const h = await turnFixture(), stop = new AbortController(), turn = h.turn({}, stop.signal);
  const first = await turn.next(); stop.abort(); await turn.return(undefined);
  const rows = await h.rows();
  expect(first.value).toEqual({ event: "user-message-saved", data: JSON.stringify({ messageId: rows[0]!.id }) });
  expect(rows.map(({ role, content }) => ({ role, content }))).toEqual([{ role: "user", content: "Quoted question" }]);
  expect(h.generate).not.toHaveBeenCalled();
});

it("answer mode resumes the actual awaiting marker without acknowledging an old or new user row", async () => {
  const h = await turnFixture();
  const user = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: "user", content: "Original question" });
  await h.store.appendMessage(h.thread.id, { role: "assistant", content: "", toolCallsJson: JSON.stringify([{ toolCallId: "ask", toolName: "ask_user", input: { question: "Continue?" } }]) });
  await h.store.appendMessage(h.thread.id, { role: "tool", toolCallId: "ask", content: JSON.stringify({ toolName: "ask_user", output: { status: "awaiting_answer", question: "Continue?" } }) });
  const events = await drain(h.turn({ content: undefined, answer: { toolCallId: "ask", text: "Yes" } })), rows = await h.rows();
  expect(events.map((event) => event.event)).toEqual(["text-delta", "finish"]);
  expect(rows.filter((row) => row.role === "user").map((row) => row.id)).toEqual([user.id]);
  expect(JSON.parse(rows.find((row) => row.role === "tool")!.content).output).toEqual({ status: "answered", answer: "Yes" });
});

it("regenerate retains the real user row and replaces only its answer, without a saved-user receipt", async () => {
  const h = await turnFixture();
  const user = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: "user", content: "Original question" });
  const replaced = await h.stores.experienceCopilot.appendMessage(h.thread.id, { role: "assistant", content: "Replaced answer" });
  const events = await drain(h.turn({ content: undefined, regenerate: true })), rows = await h.rows();
  expect(events.map((event) => event.event)).toEqual(["text-delta", "finish"]);
  expect(rows.filter((row) => row.role === "user").map((row) => row.id)).toEqual([user.id]);
  expect(rows.some((row) => row.id === replaced.id)).toBe(false); expect(rows.at(-1)!.content).toBe("Reply");
});

it("an attachment-only input acknowledges its real empty-content user row", async () => {
  const h = await turnFixture();
  const attachment = { id: "file", assetId: "unused", type: "file" as const, name: "context.md", mimeType: "text/markdown", sizeBytes: 1, includeInPrompt: false };
  const events = await drain(h.turn({ content: undefined, attachments: [attachment] })), rows = await h.rows();
  expect(events.map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "finish"]);
  expect(JSON.parse(events[0]!.data)).toEqual({ messageId: rows[0]!.id });
  expect(rows[0]).toMatchObject({ role: "user", content: "", attachments: [attachment] });
});

it("legacy no-ID and blank-ID append results never fabricate an acknowledgement from history", async () => {
  for (const id of [undefined, "", " "]) {
    const h = await turnFixture(), append = h.store.appendMessage.bind(h.store);
    h.store.appendMessage = async (threadId, input) => { await append(threadId, input); return id === undefined ? undefined : { id }; };
    expect((await drain(h.turn())).map((event) => event.event)).toEqual(["text-delta", "finish"]);
    expect((await h.rows()).map((row) => row.role)).toEqual(["user", "assistant"]);
  }
});

// ---------------------------------------------------------------------------
// NI-33 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 rule 9): the generic agent
// loop's media step honors the shared image-description policy carried by its
// resolveVisionAssets seam — the same frozen operation the chat send and the
// real provider-deps wiring use. The vision-description call stays this file's
// established seam (spied, never fetched); persistence and the one-saved-turn
// receipt boundaries are asserted at their settled states.
// ---------------------------------------------------------------------------

describe("image-description policy through the generic loop (NI-33)", () => {
  const DESCRIBE_TEXT = "Fresh caption";
  const whenNeededOn = (targetProfileId: string): ImageDescriptionSetting => ({
    mode: "when_needed", target: { providerProfileId: targetProfileId, model: "target-model" },
  });

  test("an adopted when-needed target describes through the target pair and persists once per row", async () => {
    const describe = spyOn(vision, "describeAttachments").mockResolvedValue(new Map([["old-image", DESCRIBE_TEXT], ["image", DESCRIBE_TEXT]]));
    spies.push(describe);
    const h = await fixture(false, null, whenNeededOn);
    const prior = await h.store.appendMessage(h.thread.id, { role: "user", content: "Earlier", attachments: [{ ...image, id: "old-image" }] });
    expect((await h.run({ attachments: [image] })).map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "finish"]);
    expect(describe).toHaveBeenCalledTimes(1);
    expect(describe.mock.calls[0]![1]).toBe("target-model");
    expect(describe.mock.calls[0]![2]).toMatchObject({ id: h.targetId });
    expect(JSON.stringify(h.messages())).toContain(DESCRIBE_TEXT);
    expect(await h.store.findMessageAttachment(prior.id, "old-image")).toEqual({ ...image, id: "old-image", description: DESCRIBE_TEXT });
    const rows = await h.store.listMessages(h.thread.id);
    expect(rows.find((row) => row.role === "user" && row.id !== prior.id)?.attachments).toEqual([{ ...image, description: DESCRIBE_TEXT }]);
  });

  test("a native primary under an adopted setting sends pixels with zero describe calls", async () => {
    const describe = spyOn(vision, "describeAttachments").mockResolvedValue(new Map());
    spies.push(describe);
    const h = await fixture(true, null, whenNeededOn);
    expect((await h.run({ attachments: [image] })).map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "finish"]);
    expect(describe).not.toHaveBeenCalled();
    expect(h.messages()[1]).toEqual({ role: "user", content: [{ type: "text", text: "Look" }, { type: "image", image: bytes, mediaType: "image/png" }] });
  });

  test("manual only never describes and the loop error explains the mode", async () => {
    const describe = spyOn(vision, "describeAttachments").mockResolvedValue(new Map());
    spies.push(describe);
    const h = await fixture(false, "fallback", (targetProfileId) => ({ mode: "manual_only", target: { providerProfileId: targetProfileId, model: "target-model" } }));
    const events = await h.run({ attachments: [image] });
    expect(describe).not.toHaveBeenCalled();
    expect(events.map((event) => event.event)).toEqual(["user-message-saved", "error"]);
    expect(JSON.parse(events[1]!.data).message).toContain("Manual only");
  });

  test("an explicitly cleared target never reactivates the legacy vision model", async () => {
    const describe = spyOn(vision, "describeAttachments").mockResolvedValue(new Map());
    spies.push(describe);
    const h = await fixture(false, "fallback", () => ({ mode: "when_needed", target: null }));
    const events = await h.run({ attachments: [image] });
    expect(describe).not.toHaveBeenCalled();
    expect(events.map((event) => event.event)).toEqual(["user-message-saved", "error"]);
    expect(JSON.parse(events[1]!.data).message).toContain("No image-description model is available");
  });

  test("a stale adopted target fails closed instead of describing or redirecting", async () => {
    const describe = spyOn(vision, "describeAttachments").mockResolvedValue(new Map());
    spies.push(describe);
    const h = await fixture(false, "fallback", () => ({ mode: "when_needed", target: { providerProfileId: "deleted-profile", model: "target-model" } }));
    const events = await h.run({ attachments: [image] });
    expect(describe).not.toHaveBeenCalled();
    expect(events.map((event) => event.event)).toEqual(["user-message-saved", "error"]);
    // The stale target shares the no_target reason kind with an explicit
    // clear on the send path (the gate's honest copy); the operation's
    // legacy/adopted/cleared/stale distinction itself is pinned by
    // image-description-target.test.ts.
    expect(JSON.parse(events[1]!.data).message).toContain("No image-description model is available");
  });
});
