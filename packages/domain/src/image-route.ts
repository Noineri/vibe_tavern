/** The shared routing decision for image input (CA-1h1). */
export const IMAGE_ROUTE = { native: 'native', describe: 'describe', none: 'none' } as const;
export type ImageRoute = (typeof IMAGE_ROUTE)[keyof typeof IMAGE_ROUTE];

/** Structural cache view: domain never imports executor or store types. */
export function modelSeesImages(
  cachedModels: readonly { modelSlug: string; capabilities?: { vision?: boolean } }[] | undefined,
  modelSlug: string,
): boolean {
  const activeModel = cachedModels?.find((model) => model.modelSlug === modelSlug);
  return activeModel?.capabilities?.vision ?? false;
}

/** Mirror executor truthiness: an empty vision model is not configured. */
export function resolveImageRoute(input: { seesImages: boolean; visionModel?: string | null }): ImageRoute {
  if (input.seesImages) return IMAGE_ROUTE.native;
  return input.visionModel ? IMAGE_ROUTE.describe : IMAGE_ROUTE.none;
}

// ---------------------------------------------------------------------------
// Image-description policy contract (NI-21, NETWORK_AND_IMAGE_SETTINGS_PLAN
// Wave 2): the typed vocabulary the setting, the wire schema and the Wave 3
// runtime consumers all share. Declaration only — no send behavior changes
// until the runtime consumers are wired (NI-31+).
//
// Frame-bundle note: this module is reached only through the domain barrel
// that experience-frame-runtime.entry.ts imports, so everything here must
// stay tree-shakable out of that bundle — the artifact's bytes are a
// committed platform contract that must not churn for a contract-only unit.
// A top-level const whose initializer reads ANOTHER exported const is
// retained by the bundler together with its dependency (measured: +92 bytes
// for exactly that pair); a literal initializer drops. IMAGE_DESCRIPTION_MODE
// itself measures byte-neutral (unused exports shake out); the equality of
// the literal default below with IMAGE_DESCRIPTION_MODE.whenNeeded is pinned
// at runtime by packages/domain/test/image-route.test.ts.
// ---------------------------------------------------------------------------

/**
 * The description policy's three modes (owner-approved): Only when needed
 * describes only for a primary that cannot take images natively, Always
 * generates every missing description, Manual only never describes
 * automatically.
 */
export const IMAGE_DESCRIPTION_MODE = {
  whenNeeded: 'when_needed',
  always: 'always',
  manualOnly: 'manual_only',
} as const;
export type ImageDescriptionMode = (typeof IMAGE_DESCRIPTION_MODE)[keyof typeof IMAGE_DESCRIPTION_MODE];

/**
 * The owner-approved global default: a first complete save starts here.
 * Literal initializer (see the frame-bundle note above); the annotation
 * keeps it a valid mode and the domain test pins it to
 * `IMAGE_DESCRIPTION_MODE.whenNeeded`.
 */
export const IMAGE_DESCRIPTION_MODE_DEFAULT: ImageDescriptionMode = 'when_needed';

/**
 * Tri-state image capability of a model (NI-21): `native` (catalog fact
 * `vision: true`), `unsupported` (catalog fact `vision: false`), `unknown`
 * (no catalog fact: the model is not in the cache, or its capabilities carry
 * no boolean vision entry). `unknown` is deliberately NOT `unsupported` — a
 * consumer must never treat missing metadata as a confirmed no (Wave 3 rule:
 * unknown is not confirmed unsupported).
 */
export const IMAGE_INPUT_CAPABILITY = {
  unknown: 'unknown',
  unsupported: 'unsupported',
  native: 'native',
} as const;
export type ImageInputCapability = (typeof IMAGE_INPUT_CAPABILITY)[keyof typeof IMAGE_INPUT_CAPABILITY];

/**
 * Tri-state twin of `modelSeesImages` over the same one cache derivation:
 * a boolean catalog fact decides, everything else is `unknown` (never the
 * confirmed `unsupported`). The legacy two-state function stays the route
 * adapter's rule (CA-1h1) and keeps degrading `unknown` to `false`.
 */
export function modelImageCapability(
  cachedModels: readonly { modelSlug: string; capabilities?: { vision?: boolean } }[] | undefined,
  modelSlug: string,
): ImageInputCapability {
  const activeModel = cachedModels?.find((model) => model.modelSlug === modelSlug);
  const vision = activeModel?.capabilities?.vision;
  if (typeof vision !== 'boolean') return IMAGE_INPUT_CAPABILITY.unknown;
  return vision ? IMAGE_INPUT_CAPABILITY.native : IMAGE_INPUT_CAPABILITY.unsupported;
}

/**
 * The exact description target: one atomic provider-profile + model pair.
 * The ids are opaque store keys (ui_settings dangling-id policy: nullable,
 * no FK — a dangling id resolves with a fallback at the consumer, never a
 * blocked delete), so plain strings, not branded IDs.
 */
export interface ImageDescriptionTarget {
  providerProfileId: string;
  model: string;
}

/**
 * One adopted selection record (NI-21): the policy mode plus the exact
 * target — `target: null` is an explicitly cleared target, never a
 * half-edited pair. One atomic record, never two independently edited
 * provider/model pointers.
 */
export interface ImageDescriptionSelection {
  mode: ImageDescriptionMode;
  target: ImageDescriptionTarget | null;
}

/**
 * The persisted global image-description setting. The three states the
 * contract keeps distinct:
 *  - `null` — legacy unset, the SQL NULL compatibility sentinel: old
 *    settings; the current profile's own legacy `visionModel` assignment
 *    stays in force until explicit adoption (Wave 2 rule 3; a new install
 *    invents no model).
 *  - a record with `target: { providerProfileId, model }` — adopted with an
 *    exact target.
 *  - a record with `target: null` — adopted with an explicitly cleared
 *    target; clearing never re-enables legacy assignments and never selects
 *    another profile (Wave 2 rule 4).
 */
export type ImageDescriptionSetting = ImageDescriptionSelection | null;
