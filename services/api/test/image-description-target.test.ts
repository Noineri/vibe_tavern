import { describe, expect, test } from 'bun:test';
import {
  IMAGE_DESCRIPTION_MODE,
  IMAGE_INPUT_CAPABILITY,
  PROVIDER_PROFILE_GENERATION_DEFAULTS,
  type ImageDescriptionMode,
  type ImageDescriptionSetting,
  type StoredProviderProfileRecord,
} from '@vibe-tavern/domain';
import {
  IMAGE_DESCRIPTION_TARGET_STATE,
  imageUnavailableReason,
  primaryTakesNativeImages,
  resolveImageDescriptionOperation,
  shouldAutoDescribe,
} from '../src/domain/providers/image-description-target.js';

// T0 pure resolution matrix for the shared image-description target (NI-31,
// NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3). No doubles, no globals, no waits:
// the only async is the profile lookup, which the tests provide as plain
// functions and count. The matrix pins exact binding (adopted pair), the
// legacy-unset compatibility (the profile's own visionModel stays in force),
// the explicit clear, and the fail-closed stale target — never a redirect.

const primary: StoredProviderProfileRecord = {
  ...PROVIDER_PROFILE_GENERATION_DEFAULTS,
  id: 'primary', name: 'Primary', providerPreset: 'openai_compat', endpoint: 'https://primary.invalid/v1',
  apiKey: null, defaultModel: 'model', coauthorTransport: 'chat_completions', generationMode: 'chat',
  bindPerModel: false, modelFreeOnly: false, modelGroupByOwner: false, tokenPadding: 0,
  proxyMode: 'direct', proxyId: null, isActive: true, visionModel: 'legacy-fallback', generationFormat: null,
  createdAt: '2026-11-30', updatedAt: '2026-11-30',
};

const target: StoredProviderProfileRecord = {
  ...primary,
  id: 'target', name: 'Describe target', endpoint: 'https://target.invalid/v1',
  proxyMode: 'proxy', proxyId: 'proxy-target', isActive: false, visionModel: null,
};

function adopted(mode: ImageDescriptionMode, clear = false): ImageDescriptionSetting {
  return { mode, target: clear ? null : { providerProfileId: 'target', model: 'target-model' } };
}

const MODES = [IMAGE_DESCRIPTION_MODE.whenNeeded, IMAGE_DESCRIPTION_MODE.always, IMAGE_DESCRIPTION_MODE.manualOnly] as const;
const targetCache = async () => [{ modelSlug: 'target-model', capabilities: { vision: true } }];
const targetProfiles = { getById: async () => target, getCachedModels: targetCache };
const missingProfiles = { getById: async () => null, getCachedModels: async () => [] };

describe('resolveImageDescriptionOperation: setting states (NI-31)', () => {
  test('legacy unset keeps the effective legacy assignment and never consults the lookup', async () => {
    let lookups = 0;
    const operation = await resolveImageDescriptionOperation({
      setting: null,
      primaryProfile: primary,
      primaryModel: 'model',
      legacyVisionModel: 'legacy-fallback',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
      profiles: { ...targetProfiles, getById: async () => { lookups += 1; return target; } },
    });
    expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.legacy);
    expect(operation.mode).toBeNull();
    expect(operation.describeTarget).toEqual({ profile: primary, model: 'legacy-fallback' });
    expect(operation.primaryCapability).toBe(IMAGE_INPUT_CAPABILITY.unsupported);
    expect(lookups).toBe(0);
    expect(Object.isFrozen(operation)).toBe(true);
    expect(Object.isFrozen(operation.describeTarget)).toBe(true);
  });

  test('legacy without a legacy assignment resolves no target', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: null,
      primaryProfile: primary,
      primaryModel: 'model',
      legacyVisionModel: null,
    });
    expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.legacy);
    expect(operation.describeTarget).toBeNull();
    expect(shouldAutoDescribe(operation)).toBe(false);
  });

  test('adopted external target freezes the exact looked-up pair', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: true } }],
      profiles: { ...targetProfiles, getById: async (id) => (id === 'target' ? target : null) },
    });
    expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.adopted);
    expect(operation.mode).toBe(IMAGE_DESCRIPTION_MODE.whenNeeded);
    expect(operation.describeTarget).toEqual({ profile: target, model: 'target-model' });
    expect(operation.primaryCapability).toBe(IMAGE_INPUT_CAPABILITY.native);
    expect(Object.isFrozen(operation)).toBe(true);
    expect(Object.isFrozen(operation.describeTarget)).toBe(true);
  });

  test('adopted target pointing at the primary profile resolves through the same lookup', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: { mode: IMAGE_DESCRIPTION_MODE.always, target: { providerProfileId: 'primary', model: 'model' } },
      primaryProfile: primary,
      primaryModel: 'model',
      profiles: {
        getById: async (id) => (id === 'primary' ? primary : null),
        getCachedModels: async () => [{ modelSlug: 'model', capabilities: { vision: true } }],
      },
    });
    expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.adopted);
    expect(operation.describeTarget).toEqual({ profile: primary, model: 'model' });
  });

  test('explicit clear keeps no target, ignores the legacy assignment and carries the mode', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.always, true),
      primaryProfile: primary,
      primaryModel: 'model',
      legacyVisionModel: 'legacy-fallback',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
    });
    expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.cleared);
    expect(operation.mode).toBe(IMAGE_DESCRIPTION_MODE.always);
    expect(operation.describeTarget).toBeNull();
    expect(shouldAutoDescribe(operation)).toBe(false);
  });

  test('stale target fails closed: a deleted profile resolves no target, absent lookup too', async () => {
    const deleted = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      profiles: missingProfiles,
    });
    expect(deleted.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.stale);
    expect(deleted.describeTarget).toBeNull();
    expect(shouldAutoDescribe(deleted)).toBe(false);

    const unresolved = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.always),
      primaryProfile: primary,
      primaryModel: 'model',
    });
    expect(unresolved.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.stale);
    expect(unresolved.describeTarget).toBeNull();
    expect(shouldAutoDescribe(unresolved)).toBe(false);
  });

  test('the tri-state capability comes from the primary model facts, unknown stays unknown', async () => {
    for (const [cachedModels, expected] of [
      [[{ modelSlug: 'model', capabilities: { vision: true } }], IMAGE_INPUT_CAPABILITY.native],
      [[{ modelSlug: 'model', capabilities: { vision: false } }], IMAGE_INPUT_CAPABILITY.unsupported],
      [[{ modelSlug: 'model', capabilities: {} }], IMAGE_INPUT_CAPABILITY.unknown],
      [[{ modelSlug: 'other', capabilities: { vision: true } }], IMAGE_INPUT_CAPABILITY.unknown],
      [undefined, IMAGE_INPUT_CAPABILITY.unknown],
    ] as const) {
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels,
      });
      expect(operation.primaryCapability).toBe(expected);
    }
  });

  test('an existing target profile is inert if its exact model disappeared or lost vision', async () => {
    for (const cached of [[], [{ modelSlug: 'target-model', capabilities: { vision: false } }]]) {
      const profiles = { getById: async () => target, getCachedModels: async () => cached };
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.always), primaryProfile: primary,
        primaryModel: 'model', legacyVisionModel: 'legacy-fallback', profiles,
      });
      expect(operation.targetState).toBe(IMAGE_DESCRIPTION_TARGET_STATE.stale);
      expect(operation.describeTarget).toBeNull();
      expect(shouldAutoDescribe(operation)).toBe(false);
    }
  });
});

describe('shouldAutoDescribe: mode x capability matrix (NI-31)', () => {
  test('legacy describes whenever the profile has a visionModel, regardless of capability', async () => {
    for (const vision of [true, false]) {
      const operation = await resolveLegacy(vision);
      expect(shouldAutoDescribe(operation)).toBe(true);
    }
    expect(shouldAutoDescribe(await resolveLegacy(null))).toBe(false);
  });

  function resolveLegacy(vision: boolean | null) {
    const cachedModels = vision === null ? undefined : [{ modelSlug: 'model', capabilities: { vision } }];
    return resolveImageDescriptionOperation({
      setting: null,
      primaryProfile: primary,
      primaryModel: 'model',
      legacyVisionModel: vision === null ? null : 'legacy-fallback',
      cachedModels,
    });
  }

  test('when_needed describes only a confirmed unsupported primary — never native, never unknown', async () => {
    for (const [vision, expected] of [
      [true, false],
      [false, true],
      [undefined, false],
    ] as const) {
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels: [{ modelSlug: 'model', ...(vision === undefined ? { capabilities: {} } : { capabilities: { vision } }) }],
        profiles: targetProfiles,
      });
      expect(shouldAutoDescribe(operation)).toBe(expected);
    }
  });

  test('always describes a missing description for every capability whenever a target resolves', async () => {
    for (const vision of [true, false, undefined]) {
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.always),
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels: [{ modelSlug: 'model', ...(vision === undefined ? { capabilities: {} } : { capabilities: { vision } }) }],
        profiles: targetProfiles,
      });
      expect(shouldAutoDescribe(operation)).toBe(true);
    }
  });

  test('manual_only never describes automatically for any capability', async () => {
    for (const vision of [true, false, undefined]) {
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.manualOnly),
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels: [{ modelSlug: 'model', ...(vision === undefined ? { capabilities: {} } : { capabilities: { vision } }) }],
        profiles: targetProfiles,
      });
      expect(shouldAutoDescribe(operation)).toBe(false);
    }
  });

  test('every mode stays inert without a resolved target (clear, stale, absent legacy)', async () => {
    for (const mode of MODES) {
      const cleared = await resolveImageDescriptionOperation({
        setting: { mode, target: null },
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
      });
      expect(shouldAutoDescribe(cleared)).toBe(false);
      const stale = await resolveImageDescriptionOperation({
        setting: { mode, target: { providerProfileId: 'target', model: 'target-model' } },
        primaryProfile: primary,
        primaryModel: 'model',
        profiles: missingProfiles,
      });
      expect(shouldAutoDescribe(stale)).toBe(false);
    }
  });
});

describe('primaryTakesNativeImages (NI-31)', () => {
  test('only the confirmed native capability sends pixels; unknown never does', async () => {
    for (const [vision, expected] of [
      [true, true],
      [false, false],
      [undefined, false],
    ] as const) {
      const operation = await resolveImageDescriptionOperation({
        setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels: [{ modelSlug: 'model', ...(vision === undefined ? { capabilities: {} } : { capabilities: { vision } }) }],
      });
      expect(primaryTakesNativeImages(operation)).toBe(expected);
    }
  });

  test('legacy equivalence: the boolean catalog fact decides exactly as modelSeesImages', async () => {
    const { modelSeesImages } = await import('@vibe-tavern/domain');
    for (const vision of [true, false, undefined]) {
      const cachedModels = [{ modelSlug: 'model', ...(vision === undefined ? { capabilities: {} } : { capabilities: { vision } }) }];
      const operation = await resolveImageDescriptionOperation({
        setting: null,
        primaryProfile: primary,
        primaryModel: 'model',
        cachedModels,
      });
      expect(primaryTakesNativeImages(operation)).toBe(modelSeesImages(cachedModels, 'model'));
    }
  });
});

describe('imageUnavailableReason (NI-31)', () => {
  test('manual only explains the mode before any other reason', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.manualOnly),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: {} }],
      profiles: targetProfiles,
    });
    expect(imageUnavailableReason(operation)).toEqual({ kind: 'manual_only' });
  });

  test('cleared and stale explain the missing target', async () => {
    const cleared = await resolveImageDescriptionOperation({
      setting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null },
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
    });
    expect(imageUnavailableReason(cleared)).toEqual({ kind: 'no_target' });

    const stale = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
      profiles: missingProfiles,
    });
    expect(imageUnavailableReason(stale)).toEqual({ kind: 'no_target' });
  });

  test('when_needed on unknown metadata explains the unverified capability', async () => {
    const operation = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: {} }],
      profiles: targetProfiles,
    });
    expect(imageUnavailableReason(operation)).toEqual({ kind: 'unknown_capability' });
  });

  test('routes that deliver or describe carry no reason', async () => {
    const legacy = await resolveImageDescriptionOperation({
      setting: null,
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
    });
    expect(imageUnavailableReason(legacy)).toBeUndefined();

    const describing = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: false } }],
      profiles: targetProfiles,
    });
    expect(imageUnavailableReason(describing)).toBeUndefined();

    const native = await resolveImageDescriptionOperation({
      setting: adopted(IMAGE_DESCRIPTION_MODE.whenNeeded),
      primaryProfile: primary,
      primaryModel: 'model',
      cachedModels: [{ modelSlug: 'model', capabilities: { vision: true } }],
      profiles: targetProfiles,
    });
    expect(imageUnavailableReason(native)).toBeUndefined();
  });
});
