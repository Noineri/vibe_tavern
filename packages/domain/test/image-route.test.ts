import { describe, expect, test } from 'bun:test';
import {
  IMAGE_DESCRIPTION_MODE,
  IMAGE_DESCRIPTION_MODE_DEFAULT,
  IMAGE_INPUT_CAPABILITY,
  IMAGE_ROUTE,
  modelImageCapability,
  modelSeesImages,
  resolveImageRoute,
  type ImageDescriptionMode,
  type ImageDescriptionSelection,
  type ImageDescriptionSetting,
  type ImageDescriptionTarget,
} from '../src/image-route.js';

// T0: pure functions, no doubles, global state, paths, waits or DB setup.
describe('image route (CA-1h1)', () => {
  test('native vision takes precedence over a configured fallback', () => {
    for (const visionModel of [undefined, null, '', 'fallback']) expect(resolveImageRoute({ seesImages: true, visionModel })).toBe(IMAGE_ROUTE.native);
  });
  test('non-vision with a fallback describes', () => {
    expect(resolveImageRoute({ seesImages: false, visionModel: 'fallback' })).toBe(IMAGE_ROUTE.describe);
  });
  test('non-vision without a fallback cannot take images', () => {
    expect(resolveImageRoute({ seesImages: false })).toBe(IMAGE_ROUTE.none);
    expect(resolveImageRoute({ seesImages: false, visionModel: null })).toBe(IMAGE_ROUTE.none);
  });
  test('an empty-string vision model is unconfigured; whitespace retains executor truthiness', () => {
    expect(resolveImageRoute({ seesImages: false, visionModel: '' })).toBe(IMAGE_ROUTE.none);
    expect(resolveImageRoute({ seesImages: false, visionModel: ' ' })).toBe(IMAGE_ROUTE.describe);
  });
  test('only the matching model vision capability decides', () => {
    const models = [{ modelSlug: 'vision', capabilities: { vision: true } }, { modelSlug: 'text', capabilities: { vision: false } }];
    expect(modelSeesImages(models, 'vision')).toBe(true);
    expect(modelSeesImages(models, 'text')).toBe(false);
    expect(modelSeesImages(models, 'missing')).toBe(false);
  });
  test('missing cache and missing vision capability both mean false', () => {
    expect(modelSeesImages(undefined, 'model')).toBe(false);
    expect(modelSeesImages([], 'model')).toBe(false);
    expect(modelSeesImages([{ modelSlug: 'model' }], 'model')).toBe(false);
    expect(modelSeesImages([{ modelSlug: 'model', capabilities: {} }], 'model')).toBe(false);
  });
});

// T0: pure contract pins for the image-description policy (NI-21) — no
// doubles, global state, paths, waits or DB setup. The typed distinctions the
// contract demands: unknown vs confirmed-false capability; legacy unset vs
// configured record vs explicitly cleared target; one atomic selection
// record, never two independently edited pointers.
describe('image description contract (NI-21)', () => {
  test('the policy carries exactly the three owner-approved modes; Only when needed is the default', () => {
    expect(IMAGE_DESCRIPTION_MODE.whenNeeded).toBe('when_needed');
    expect(IMAGE_DESCRIPTION_MODE.always).toBe('always');
    expect(IMAGE_DESCRIPTION_MODE.manualOnly).toBe('manual_only');
    expect(Object.keys(IMAGE_DESCRIPTION_MODE).length).toBe(3);
    expect(IMAGE_DESCRIPTION_MODE_DEFAULT).toBe(IMAGE_DESCRIPTION_MODE.whenNeeded);
    const modes: ImageDescriptionMode[] = Object.values(IMAGE_DESCRIPTION_MODE);
    expect(modes).toEqual(['when_needed', 'always', 'manual_only']);
  });
  test('the primary capability is tri-state; unknown is never the confirmed unsupported', () => {
    const models = [
      { modelSlug: 'vision', capabilities: { vision: true } },
      { modelSlug: 'text', capabilities: { vision: false } },
      { modelSlug: 'no-vision-key', capabilities: {} },
      { modelSlug: 'no-capabilities' },
    ];
    expect(modelImageCapability(models, 'vision')).toBe(IMAGE_INPUT_CAPABILITY.native);
    expect(modelImageCapability(models, 'text')).toBe(IMAGE_INPUT_CAPABILITY.unsupported);
    expect(modelImageCapability(models, 'no-vision-key')).toBe(IMAGE_INPUT_CAPABILITY.unknown);
    expect(modelImageCapability(models, 'no-capabilities')).toBe(IMAGE_INPUT_CAPABILITY.unknown);
    expect(modelImageCapability(models, 'missing')).toBe(IMAGE_INPUT_CAPABILITY.unknown);
    expect(modelImageCapability(undefined, 'vision')).toBe(IMAGE_INPUT_CAPABILITY.unknown);
    expect(modelImageCapability([], 'vision')).toBe(IMAGE_INPUT_CAPABILITY.unknown);
    // The distinction the contract demands: no catalog fact is not a confirmed no.
    expect(modelImageCapability(undefined, 'vision')).not.toBe(IMAGE_INPUT_CAPABILITY.unsupported);
    // The legacy twin keeps its two-state mapping: unknown degrades to false.
    for (const slug of ['no-vision-key', 'no-capabilities', 'missing']) expect(modelSeesImages(models, slug)).toBe(false);
    expect(modelSeesImages(undefined, 'vision')).toBe(false);
  });
  test('the setting record holds legacy unset, a configured target and an explicit clear as three distinct values', () => {
    const target: ImageDescriptionTarget = { providerProfileId: 'profile-1', model: 'vision-model' };
    const legacyUnset: ImageDescriptionSetting = null;
    const configured: ImageDescriptionSetting = { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target };
    const cleared: ImageDescriptionSetting = { mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: null };
    expect(legacyUnset).toBeNull();
    expect(configured.mode).toBe(IMAGE_DESCRIPTION_MODE.whenNeeded);
    expect(configured.target).toEqual(target);
    expect(cleared.mode).toBe(IMAGE_DESCRIPTION_MODE.manualOnly);
    expect(cleared.target).toBeNull();
    // An explicit clear is a record, never the legacy unset sentinel: clearing
    // must not re-enable legacy assignments (NI-21 unit note).
    expect(cleared).not.toBeNull();
    expect(configured).not.toEqual(cleared);
    // Every mode is a legal record mode; adoption never invents a fourth state.
    for (const mode of Object.values(IMAGE_DESCRIPTION_MODE)) {
      const adopted: ImageDescriptionSelection = { mode, target: null };
      expect(adopted.mode).toBe(mode);
    }
  });
});
