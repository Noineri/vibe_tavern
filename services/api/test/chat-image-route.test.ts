import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { createStoreContainer } from '@vibe-tavern/db';
import { type ImageDescriptionSetting } from '@vibe-tavern/domain';
import { ChatAdapter } from '../src/api/adapters/chat-adapter.js';
import type { RuntimeApi } from '../src/api/contract/runtime-api.js';
import { createProviderProfileService } from '../src/domain/providers/provider-profile-service.js';
import { createApp } from '../src/server/app-factory.js';

// T2: real Hono, profile resolution, cache, stores and error mapping. Unused
// generation dependencies are inert; no network/globals/waits. Fresh
// template-backed DB per test over a unique mkdtemp data root (TS-5 — a
// one-argument container scanned the shared workspace data tree), no shared
// ordering or mutable fixture state.
async function setup(mode: 'rp' | 'coauthor' = 'rp') {
  const dataRoot = await mkdtemp(join(tmpdir(), 'vt-chat-image-route-'));
  const stores = await createStoreContainer(':memory:', dataRoot);
  await stores.uiSettings.ensureDefaults();
  const providers = createProviderProfileService(stores.providers, stores.proxies);
  const rp = await providers.saveProviderProfile({ name: 'RP', providerPreset: 'openai_compat', defaultModel: 'rp-model' });
  await providers.activateProviderProfile(rp.id);
  const coauthor = await providers.saveProviderProfile({ name: 'Co-Author', providerPreset: 'openai_compat', defaultModel: 'wrong-base-model' });
  await stores.coauthorSettings.upsert(coauthor.id, { modelName: 'coauthor-model', settings: {} });
  await stores.uiSettings.update({ coauthorProviderId: coauthor.id });
  const character = await stores.characters.create({ name: 'Test' });
  const chat = await stores.chats.createChat({ characterId: character.id, title: 'Test', promptPresetId: null, mode });
  const adapter = new ChatAdapter(stores, null!, null!, null!, providers, null!, async () => null);
  const app = await createApp({ runtime: { chat: adapter } as RuntimeApi });
  async function cache(profileId: string, modelSlug: string, vision: boolean) {
    await stores.providers.saveCachedModels(profileId, [{ modelSlug, modelName: modelSlug, contextLength: null, capabilities: { vision } }]);
  }
  return { stores, providers, rp, coauthor, chat, cache, dataRoot, request: (id = chat.id) => app.request(`http://localhost/api/chats/${id}/image-route`) };
}

describe('chat image route (CA-1h1)', () => {
  test('the effective cached RP model supports native vision', async () => {
    const h = await setup();
    await h.cache(h.rp.id, 'rp-model', true);
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ route: 'native' });
  });
  test('non-vision plus a configured fallback describes', async () => {
    const h = await setup();
    await h.cache(h.rp.id, 'rp-model', false);
    await h.providers.saveProviderProfile({ ...h.rp, visionModel: 'fallback' });
    expect(await (await h.request()).json()).toEqual({ route: 'describe' });
  });
  test('no native vision and no fallback returns none', async () => {
    const h = await setup();
    await h.cache(h.rp.id, 'rp-model', false);
    expect(await (await h.request()).json()).toEqual({ route: 'none' });
  });
  test('Co-Author uses its own bound profile and connection-settings model, not the RP or base model', async () => {
    const h = await setup('coauthor');
    await h.cache(h.rp.id, 'rp-model', false);
    await h.stores.providers.saveCachedModels(h.coauthor.id, [
      { modelSlug: 'wrong-base-model', modelName: 'Base', contextLength: null, capabilities: { vision: false } },
      { modelSlug: 'coauthor-model', modelName: 'Co-Author', contextLength: null, capabilities: { vision: true } },
    ]);
    expect(await (await h.request()).json()).toEqual({ route: 'native' });
  });
  test('unknown chats return the existing not-found family', async () => {
    const h = await setup();
    const response = await h.request('missing');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { kind: 'NotFound', message: "Chat 'missing' was not found." } });
  });
  test('missing Co-Author connection keeps the send error unchanged', async () => {
    const h = await setup('coauthor');
    await h.stores.uiSettings.update({ coauthorProviderId: null });
    const response = await h.request();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { kind: 'Validation', message: 'Choose a model for the Co-Author.', details: { code: 'coauthor_model_required' } } });
  });
  test('each fixture owns a unique data root, isolated from the workspace tree (TS-5)', async () => {
    const first = await setup();
    const second = await setup();
    expect(first.stores.content.fileStore.dataRoot).toBe(resolve(first.dataRoot));
    expect(second.stores.content.fileStore.dataRoot).not.toBe(first.stores.content.fileStore.dataRoot);
    const markerName = `ts5-${basename(first.dataRoot)}.txt`;
    const marker = first.stores.content.fileStore.resolvePath('personas', markerName);
    await first.stores.content.fileStore.writeText(marker, 'fixture-owned');
    expect(await first.stores.content.fileStore.readText(marker)).toBe('fixture-owned');
    const secondMarker = second.stores.content.fileStore.resolvePath('personas', markerName);
    expect(await second.stores.content.fileStore.pathExists(secondMarker)).toBe(false);
    expect(await Bun.file(join(process.cwd(), 'data', 'personas', markerName)).exists()).toBe(false);
  });

  // NI-32: the advisory preflight route is the policy-aware projection of the
  // SAME frozen operation the send resolves — native pixels, a description the
  // policy will generate, or none. The four legacy tests above pin the unset
  // setting; these pin the adopted modes against the exact target pair.
  describe('adopted image-description setting (NI-32)', () => {
    async function adopt(h: Awaited<ReturnType<typeof setup>>, setting: (targetProfileId: string) => ImageDescriptionSetting) {
      const target = await h.providers.saveProviderProfile({ name: 'Describe target', providerPreset: 'openai_compat', endpoint: 'https://target.invalid/v1', defaultModel: 'unused-target-model' });
      await h.cache(target.id, 'target-model', true);
      await h.stores.uiSettings.update({ imageDescriptionSetting: setting(target.id) });
    }

    test('when-needed routes describe for a confirmed-unsupported primary via the adopted target', async () => {
      const h = await setup();
      await h.cache(h.rp.id, 'rp-model', false);
      await adopt(h, (targetProfileId) => ({ mode: 'when_needed', target: { providerProfileId: targetProfileId, model: 'target-model' } }));
      expect(await (await h.request()).json()).toEqual({ route: 'describe' });
    });

    test('manual-only routes none even with a legacy fallback and a valid target', async () => {
      const h = await setup();
      await h.cache(h.rp.id, 'rp-model', false);
      await h.providers.saveProviderProfile({ ...h.rp, visionModel: 'fallback' });
      await adopt(h, (targetProfileId) => ({ mode: 'manual_only', target: { providerProfileId: targetProfileId, model: 'target-model' } }));
      expect(await (await h.request()).json()).toEqual({ route: 'none' });
    });

    test('an explicit clear routes none even with a legacy fallback', async () => {
      const h = await setup();
      await h.cache(h.rp.id, 'rp-model', false);
      await h.providers.saveProviderProfile({ ...h.rp, visionModel: 'fallback' });
      await adopt(h, () => ({ mode: 'when_needed', target: null }));
      expect(await (await h.request()).json()).toEqual({ route: 'none' });
    });

    test('when-needed keeps native pixels on a native primary', async () => {
      const h = await setup();
      await h.cache(h.rp.id, 'rp-model', true);
      await adopt(h, (targetProfileId) => ({ mode: 'when_needed', target: { providerProfileId: targetProfileId, model: 'target-model' } }));
      expect(await (await h.request()).json()).toEqual({ route: 'native' });
    });

    test('Co-Author routes from its own effective model under an adopted setting, not the RP fallback', async () => {
      const h = await setup('coauthor');
      await h.cache(h.rp.id, 'rp-model', false);
      await h.providers.saveProviderProfile({ ...h.rp, visionModel: 'rp-fallback' });
      await h.cache(h.coauthor.id, 'coauthor-model', false);
      await adopt(h, (targetProfileId) => ({ mode: 'when_needed', target: { providerProfileId: targetProfileId, model: 'target-model' } }));
      expect(await (await h.request()).json()).toEqual({ route: 'describe' });
    });
  });
});
