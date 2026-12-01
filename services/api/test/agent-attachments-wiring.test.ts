import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { LanguageModel, ModelMessage } from 'ai';
import { createStoreContainer } from '@vibe-tavern/db';
import type { Attachment, ImageDescriptionSetting } from '@vibe-tavern/domain';
import { buildAgentProviderDeps } from '../src/api/adapters/experience-copilot-provider-deps.js';
import { streamExperienceCopilot } from '../src/domain/interactive/copilot/experience-copilot-stream.js';
import { streamScriptAgentTurn } from '../src/domain/agent/script-agent/script-agent-stream.js';
import { streamSidechatTurn } from '../src/domain/sidechat/sidechat-stream.js';
import { PromptAssemblyService } from '../src/domain/prompt/prompt-assembly-service.js';
import { StaticPromptResolver } from '../src/domain/prompt/prompt-resolver.js';
import { RegexHookService } from '../src/domain/regex/regex-hook-service.js';
import * as transport from '../src/domain/providers/provider-fetch-factory.js';
import { makeStreamTextDouble } from './provider-boundary-test-builders.js';
import { guardModelDiscovery } from './model-discovery-guard.js';

guardModelDiscovery('provider.invalid');
guardModelDiscovery('target.invalid');

// The provider transport is doubled only for the NI-33 policy block below
// (the describe wire seam); restored between tests and after the file so the
// pre-existing tests keep their no-doubles transport.
let fetchSpy: ReturnType<typeof spyOn> | undefined;
function restoreTransport() {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
}
beforeEach(restoreTransport);
afterEach(restoreTransport);
afterAll(restoreTransport);

// T2: the real provider-deps builder, stores, every kind's stream entry and
// generic core. Only the model call is fake (the established streamText seam).
// Template-backed DBs per test with a unique mkdtemp data root each (TS-4),
// local fixture state; discovery guard restores fetch before/between/after
// tests; no registry resets, timers, i18n or platform/order assumptions.
const image: Attachment = { id: 'image', assetId: 'image-asset', type: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: 4 };
const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
async function fixture() {
  const dataRoot = await mkdtemp(join(tmpdir(), 'vt-agent-attachments-wiring-'));
  const stores = await createStoreContainer(':memory:', dataRoot);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const profile = await stores.providers.create({ name: 'Test', endpoint: 'https://provider.invalid/v1', providerPreset: 'openai_compat', defaultModel: 'model', visionModel: 'fallback', proxyMode: 'direct' });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: true } }]);
  const loader = mock(async () => bytes);
  const provider = buildAgentProviderDeps({ stores, attachmentAssetLoader: loader });
  let captured: ModelMessage[] = [];
  const streamText = makeStreamTextDouble((options) => {
    captured = options.messages ?? [];
    return { parts: [{ type: 'text-delta', id: 'aaw-fake', text: 'Reply' }] };
  }, 'agent-attachments-wiring streamText');
  const resolveVisionAssets = mock(async (input: typeof profile) => {
    const assets = await provider.resolveVisionAssets(input);
    // The forwarding test selects native vision alone: describing an image is
    // a separate network boundary already characterized by CA-4b0.
    return { ...assets, visionModel: null };
  });
  return { stores, profile, loader, provider, resolveVisionAssets, streamText, messages: () => captured, dataRoot };
}

describe('agent provider/vision wiring (CA-4b2)', () => {
  test('builder returns the profile cache, injected loader, fallback and default service prompt', async () => {
    const h = await fixture();
    const assets = await h.provider.resolveVisionAssets(h.profile);
    expect(assets.cachedModels).toEqual(await h.stores.providers.getCachedModels(h.profile.id));
    expect(assets.visionModel).toBe('fallback');
    expect(assets.assetLoader).toBe(h.loader);
    expect(assets.visionDescribePrompt).toBe((await Bun.file(`${import.meta.dir}/../assets/vision-describe-ai-prompt.md`).text()).replace(/\r\n?/g, '\n'));
    expect(Object.hasOwn(assets, 'voiceTranscriber')).toBe(false);
  });
  test('the moved effective-profile rule retains the overlay and exact not-found error', async () => {
    const h = await fixture();
    expect(await h.provider.getEffectiveProviderProfile(h.profile.id, 'model')).toEqual(h.profile);
    await h.stores.providers.update(h.profile.id, { bindPerModel: true });
    await h.stores.providers.upsertModelSettings(h.profile.id, 'model', { temperature: 0.25, maxTokens: 123 });
    expect(await h.provider.getEffectiveProviderProfile(h.profile.id, 'model')).toMatchObject({ id: h.profile.id, temperature: 0.25, maxTokens: 123 });
    await expect(h.provider.getEffectiveProviderProfile('missing', 'model')).rejects.toMatchObject({ message: "Provider profile 'missing' was not found." });
  });
  for (const kind of ['experience', 'script', 'sidechat'] as const) {
    test(`${kind}: real entry forwards the turn profile and an image reaches the model as pixels`, async () => {
      const h = await fixture();
      const providerDeps = { ...h.provider, resolveVisionAssets: h.resolveVisionAssets, resolveModel: () => ({}) as LanguageModel, streamText: h.streamText };
      const common = { ...providerDeps, store: h.stores.experienceCopilot, agentPlans: h.stores.agentPlans, db: h.stores.db };
      // These getScript/visual seams match the kind harnesses' draft paths.
      const thread = await h.stores.experienceCopilot.startNewSession('script');
      const request = { threadId: thread.id, providerProfileId: h.profile.id, content: 'Look', attachments: [image] };
      let stream: AsyncIterable<{ event: string; data: string }>;
      let targetThreadId = thread.id;
      if (kind === 'experience') {
        stream = streamExperienceCopilot(request, { ...common, getScript: async () => null, getBoundVisualIds: async () => [], getVisual: async () => null });
      } else if (kind === 'script') {
        stream = streamScriptAgentTurn(request, { ...common, stores: h.stores, getScript: async () => null, getContextCards: async () => ({ ownerNames: [], cards: [] }) });
      } else {
        const character = await h.stores.characters.create({ name: 'Test' });
        const chat = await h.stores.chats.createChat({ characterId: character.id, title: 'Test', promptPresetId: null });
        const sidechat = await h.stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, 'sidechat-ooc');
        targetThreadId = sidechat.id;
        const assembly = new PromptAssemblyService(h.stores, new StaticPromptResolver(h.stores, new RegexHookService(h.stores)), h.stores.content.fileStore);
        const reads = { chats: h.stores.chats, messages: h.stores.messages, assembly, experienceCopilot: h.stores.experienceCopilot };
        // No content: this also proves the CA-4b1 predicate reached sidechat.
        stream = streamSidechatTurn({ ...request, threadId: sidechat.id, content: undefined }, {
          ...common, sync: reads, attach: reads,
          context: { ...reads, characters: h.stores.characters, traces: h.stores.traces, chatSummaries: h.stores.chatSummaries, presets: h.stores.presets, agentPlans: h.stores.agentPlans, storyDecks: h.stores.storyDecks },
        });
      }
      const events = []; let receipt: string | null = null;
      for await (const event of stream) { events.push(event.event); if (event.event === 'user-message-saved') receipt = event.data; }
      expect(events).toEqual(['user-message-saved', 'text-delta', 'finish']);
      const user = (await h.stores.experienceCopilot.listMessages(targetThreadId)).find((row) => row.role === 'user')!;
      expect(receipt).toBe(JSON.stringify({ messageId: user.id }));
      expect(h.resolveVisionAssets).toHaveBeenCalledTimes(1);
      expect(h.resolveVisionAssets).toHaveBeenCalledWith(h.profile);
      const parts = h.messages().flatMap((message) => Array.isArray(message.content) ? message.content : []);
      expect(parts).toContainEqual({ type: 'image', image: bytes, mediaType: 'image/png' });
    });
  }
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

// ---------------------------------------------------------------------------
// NI-33 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 rule 9): the shared agent
// hosts route automatic describes through the SAME frozen image-description
// policy as the chat send, resolved from each call's OWN effective profile by
// the real provider-deps builder. The full production stack runs — real
// builder, generic loop, media step and vision gate — with the model call
// fake at the established streamText seam and the provider transport doubled
// at its factory seam, so every describe request is captured on the wire.
// ---------------------------------------------------------------------------

const DESCRIBE_TEXT = 'Fresh caption';
const POLICY_PRIMARY_ENDPOINT = 'https://provider.invalid/v1';
const POLICY_TARGET_ENDPOINT = 'https://target.invalid/v1';
const whenNeededOn = (targetProfileId: string): ImageDescriptionSetting => ({
  mode: 'when_needed',
  target: { providerProfileId: targetProfileId, model: 'target-model' },
});

describe('agent image-description policy (NI-33)', () => {
  test('resolveVisionAssets carries the persisted setting and the providers seam', async () => {
    const h = await fixture();
    const target = await h.stores.providers.create({ name: 'Describe target', endpoint: POLICY_TARGET_ENDPOINT, providerPreset: 'openai_compat', defaultModel: 'unused-target-model', proxyMode: 'direct' });
    await h.stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    const adopted = whenNeededOn(target.id);
    await h.stores.uiSettings.update({ imageDescriptionSetting: adopted });
    const assets = await h.provider.resolveVisionAssets(h.profile);
    expect(assets.imageDescriptionSetting).toEqual(adopted);
    expect(assets.imageDescriptionProfiles).toBe(h.stores.providers);
    // The legacy assignment still rides the assets: it stays the describe
    // target while the global setting is unset (the SQL NULL sentinel).
    expect(assets.visionModel).toBe('fallback');
  });

  async function policyFixture(kind: 'experience' | 'sidechat', options: {
    vision: boolean;
    setting?: (targetProfileId: string) => ImageDescriptionSetting;
  }) {
    const dataRoot = await mkdtemp(join(tmpdir(), 'vt-agent-policy-'));
    const stores = await createStoreContainer(':memory:', dataRoot);
    await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
    const profile = await stores.providers.create({ name: 'Policy primary', endpoint: POLICY_PRIMARY_ENDPOINT, providerPreset: 'openai_compat', defaultModel: 'model', visionModel: 'fallback', proxyMode: 'direct' });
    await stores.providers.saveCachedModels(profile.id, [{ modelSlug: 'model', modelName: 'Model', contextLength: null, capabilities: { vision: options.vision } }]);
    const target = await stores.providers.create({ name: 'Describe target', endpoint: POLICY_TARGET_ENDPOINT, providerPreset: 'openai_compat', defaultModel: 'unused-target-model', proxyMode: 'direct' });
    await stores.providers.saveCachedModels(target.id, [{ modelSlug: 'target-model', modelName: 'Target', capabilities: { vision: true } }]);
    await stores.uiSettings.update({ imageDescriptionSetting: options.setting?.(target.id) ?? null });
    const loader = mock(async () => bytes);
    // The REAL builder output — the policy must flow through production
    // wiring, so this block wraps nothing.
    const provider = buildAgentProviderDeps({ stores, attachmentAssetLoader: loader });
    let captured: ModelMessage[] = [];
    const streamText = makeStreamTextDouble((sent) => {
      captured = sent.messages ?? [];
      return { parts: [{ type: 'text-delta', id: 'aaw-policy', text: 'Reply' }] };
    }, 'agent policy streamText');
    const requests: Array<{ url: string; model: string }> = [];
    // The factory's fetches always carry `preconnect` (provider-fetch-factory.ts:280);
    // the agent trace wrapper binds it, so the double must too.
    const describeFetch = Object.assign(async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requests.push({ url: String(url), model: body.model });
      return new Response(JSON.stringify({
        id: 'response', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: DESCRIBE_TEXT }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { headers: { 'Content-Type': 'application/json' } });
    }, { preconnect: () => {} }) as typeof fetch;
    fetchSpy = spyOn(transport, 'resolveProviderFetchForProfile').mockImplementation(async () => describeFetch);
    const common = { ...provider, resolveModel: () => ({}) as LanguageModel, streamText, store: stores.experienceCopilot, agentPlans: stores.agentPlans, db: stores.db };
    const thread = await stores.experienceCopilot.startNewSession('script');
    const request = { threadId: thread.id, providerProfileId: profile.id, content: 'Look', attachments: [{ ...image, description: null }] };
    let threadId = thread.id;
    let stream: AsyncIterable<{ event: string; data: string }>;
    if (kind === 'experience') {
      stream = streamExperienceCopilot(request, { ...common, getScript: async () => null, getBoundVisualIds: async () => [], getVisual: async () => null });
    } else {
      const character = await stores.characters.create({ name: 'Test' });
      const chat = await stores.chats.createChat({ characterId: character.id, title: 'Test', promptPresetId: null });
      const sidechat = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, 'sidechat-ooc');
      threadId = sidechat.id;
      const assembly = new PromptAssemblyService(stores, new StaticPromptResolver(stores, new RegexHookService(stores)), stores.content.fileStore);
      const reads = { chats: stores.chats, messages: stores.messages, assembly, experienceCopilot: stores.experienceCopilot };
      stream = streamSidechatTurn({ ...request, threadId: sidechat.id }, {
        ...common, sync: reads, attach: reads,
        context: { ...reads, characters: stores.characters, traces: stores.traces, chatSummaries: stores.chatSummaries, presets: stores.presets, agentPlans: stores.agentPlans, storyDecks: stores.storyDecks },
      });
    }
    const events: Array<{ event: string; data: string }> = [];
    for await (const event of stream) events.push(event);
    const errorMessages = events.filter((event) => event.event === 'error').map((event) => (JSON.parse(event.data) as { message: string }).message);
    const parts = captured.flatMap((message) => Array.isArray(message.content) ? message.content : []);
    const rows = await stores.experienceCopilot.listMessages(threadId);
    const user = rows.find((row) => row.role === 'user');
    return { stores, profile, target, events, errorMessages, requests, parts, user };
  }

  for (const kind of ['experience', 'sidechat'] as const) {
    test(`${kind}: adopted when-needed target describes a non-vision primary's upload on the target's own endpoint`, async () => {
      const h = await policyFixture(kind, { vision: false, setting: whenNeededOn });
      // One saved turn, no error event: the describe is transparent to the send.
      expect(h.events.map((event) => event.event)).toEqual(['user-message-saved', 'text-delta', 'finish']);
      // Exactly one describe request, on the adopted target's own endpoint and
      // model — never the primary's legacy fallback, never a hidden extra call.
      expect(h.requests.map((request) => request.model)).toEqual(['target-model']);
      expect(h.requests[0]?.url.startsWith(POLICY_TARGET_ENDPOINT)).toBe(true);
      // The primary received the caption as text, no pixels.
      expect(JSON.stringify(h.parts)).toContain(DESCRIBE_TEXT);
      expect(h.parts).not.toContainEqual(expect.objectContaining({ type: 'image' }));
      // The saved caption landed on the current turn's user row.
      expect(await h.stores.experienceCopilot.findMessageAttachment(h.user!.id, 'image')).toEqual({ ...image, description: DESCRIBE_TEXT });
    });
  }

  test('a native primary under an adopted setting sends pixels with zero describe requests', async () => {
    const h = await policyFixture('experience', { vision: true, setting: whenNeededOn });
    expect(h.events.map((event) => event.event)).toEqual(['user-message-saved', 'text-delta', 'finish']);
    expect(h.requests).toEqual([]);
    expect(h.parts).toContainEqual({ type: 'image', image: bytes, mediaType: 'image/png' });
    expect(await h.stores.experienceCopilot.findMessageAttachment(h.user!.id, 'image')).toEqual({ ...image, description: null });
  });

  test('manual only never describes and the stream error explains the mode', async () => {
    const h = await policyFixture('experience', {
      vision: false,
      setting: (targetProfileId) => ({ mode: 'manual_only', target: { providerProfileId: targetProfileId, model: 'target-model' } }),
    });
    expect(h.requests).toEqual([]);
    expect(h.events.map((event) => event.event)).toEqual(['user-message-saved', 'error']);
    expect(h.errorMessages.join(' ')).toContain('Manual only');
  });

  test('an explicitly cleared target never reactivates the legacy fallback', async () => {
    const h = await policyFixture('experience', { vision: false, setting: () => ({ mode: 'when_needed', target: null }) });
    expect(h.requests).toEqual([]);
    expect(h.events.map((event) => event.event)).toEqual(['user-message-saved', 'error']);
    expect(h.errorMessages.join(' ')).toContain('No image-description model is available');
  });

  test('a stale adopted target fails closed with the honest error', async () => {
    const h = await policyFixture('experience', {
      vision: false,
      setting: () => ({ mode: 'when_needed', target: { providerProfileId: 'deleted-profile', model: 'target-model' } }),
    });
    expect(h.requests).toEqual([]);
    expect(h.events.map((event) => event.event)).toEqual(['user-message-saved', 'error']);
    // The stale target shares the no_target reason kind with an explicit
    // clear on the send path (the gate's honest copy); the operation's
    // legacy/adopted/cleared/stale distinction itself is pinned by
    // image-description-target.test.ts.
    expect(h.errorMessages.join(' ')).toContain('No image-description model is available');
  });
});
