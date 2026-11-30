import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderModelOption, ProviderProfileRecord } from "../api/types.js";

export type ToolSupport = "supported" | "unknown" | "unsupported";

export interface ProviderModel extends ProviderModelOption {
  toolSupport: ToolSupport;
}

/**
 * Derive the owner/vendor of a model for "Group by owner" (SillyTavern parity).
 *
 * VT cannot key this on the provider type — every aggregator (OpenRouter,
 * Chutes, NanoGPT, ElectronHub) reports `providerType: "openai_compat"`
 * (`packages/domain/src/provider-support.ts`). So this mirrors ST's
 * `groupModelsByVendor` rules in priority order against the id/label instead:
 *   1. `/`-prefix in the id  — OpenRouter / Chutes / NanoGPT ("anthropic/claude" → "anthropic")
 *   2. `:`-prefix in the label — ElectronHub ("OpenAI:gpt-4o" → "OpenAI")
 *   3. `-`-prefix in the id   — NanoGPT dashed ids without a slash ("deepseek-2" → "deepseek")
 *   4. fallback              — "Other"
 */
export function deriveOwner(model: Pick<ProviderModelOption, "id" | "label">): string {
  const slashIdx = model.id.indexOf("/");
  if (slashIdx > 0) return model.id.slice(0, slashIdx);
  if (model.label) {
    const colonIdx = model.label.indexOf(":");
    if (colonIdx > 0) return model.label.slice(0, colonIdx);
  }
  const dashIdx = model.id.indexOf("-");
  if (dashIdx > 0) return model.id.slice(0, dashIdx);
  return "Other";
}

/**
 * "Free only" predicate — computed LIVE against fetched/cached pricing each
 * render, never persisted as a tag (OpenRouter rotates temporarily-free models,
 * so a stored tag would go stale). A model is free when both input and output
 * pricing are exactly 0; missing pricing is treated as NOT free (unknown cost).
 *
 * Coerces with Number() because aggregators (OpenRouter, Chutes) stringify
 * pricing in their JSON ("0" for free models), and the openai-compat adapter
 * historically stored those raw strings despite ProviderModelPricing being
 * typed `number`. A strict `=== 0` would miss a string "0" and cut every free
 * OpenRouter model. The `!= null` guard also avoids Number(null)===0.
 */
export function isFreeModel(model: { pricing?: { input?: number | string | null; output?: number | string | null } }): boolean {
  const { pricing } = model;
  if (!pricing || pricing.input == null || pricing.output == null) return false;
  return Number(pricing.input) === 0 && Number(pricing.output) === 0;
}

/** The wire capability shape plus the legacy `thinking` alias old caches carry. */
type CachedCapabilityShape = ProviderModelOption["capabilities"] & { thinking?: boolean };

type ModelLike = Omit<ProviderModelOption, "capabilities"> & {
  capabilities?: CachedCapabilityShape;
};

export function getToolSupport(tools: boolean | undefined): ToolSupport {
  if (tools === true) return "supported";
  if (tools === false) return "unsupported";
  return "unknown";
}

/**
 * Normalizes live and legacy cached records without dropping model metadata.
 * LOSSLESS for the shared capability shape (MCE-6e): per-field provenance
 * (`sources`) and effort details (`reasoningEffort`) survive a round-trip —
 * only the legacy `thinking` alias folds into `reasoning` (an explicit
 * `reasoning` wins), and an all-unknown shape stays absent.
 */
export function normalizeProviderModel(model: ModelLike): ProviderModel {
  const raw = model.capabilities;
  const capabilities = raw && (() => {
    const { thinking, ...carried } = raw;
    const normalized = {
      ...carried,
      ...(carried.reasoning === undefined && thinking !== undefined ? { reasoning: thinking } : {}),
    };
    return Object.values(normalized).some((value) => value !== undefined) ? normalized : undefined;
  })();

  return {
    ...model,
    ...(capabilities !== undefined ? { capabilities } : {}),
    toolSupport: getToolSupport(capabilities?.tools),
  };
}

/** The canonical fields a fresh cache row supplies (CachedProviderModelsRecord),
 *  plus the legacy `thinking` alias pre-oracle cache rows can still carry. */
type FreshFactsRow = Omit<NonNullable<ProviderProfileRecord["cachedModels"]>["models"][number], "capabilities"> & {
  capabilities?: (NonNullable<ProviderProfileRecord["cachedModels"]>["models"][number]["capabilities"]) & { thinking?: boolean };
};

/**
 * Merge one canonical cache projection — a manual refresh's saved facts or a
 * cache-changed notice's — into the picker's current list (MCE-6e). The fresh
 * rows are the server's per-field merge, so they win on every canonical field
 * they carry (label/context/capabilities incl. provenance and effort
 * details); a fact the fresh row omits keeps the last known value (saved
 * facts stay usable); a known negative (`vision: false`) travels as false and
 * is never fabricated into a positive; and the cache's membership wins — rows
 * it no longer lists leave the list. The TRANSIENT vendor display fields
 * (pricing, description, webSearch/premium extension flags) never enter a
 * cache row, so they ride through from the current list.
 */
export function mergeFreshModelFacts(current: readonly ProviderModel[], fresh: readonly FreshFactsRow[]): ProviderModel[] {
  const currentById = new Map(current.map((model) => [model.id, model]));
  return fresh.map((row) => {
    const existing = currentById.get(row.id);
    const capabilities = existing?.capabilities || row.capabilities
      ? { ...existing?.capabilities, ...row.capabilities }
      : undefined;
    return normalizeProviderModel({
      id: row.id,
      label: row.label,
      ...(row.contextLength !== undefined ? { contextLength: row.contextLength } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(existing?.pricing !== undefined ? { pricing: existing.pricing } : {}),
      ...(existing?.description !== undefined ? { description: existing.description } : {}),
    });
  });
}

// ─── MCE-6e: fresh-facts controller for the RP provider modal ─────────────

export interface ProviderModelFactsController {
  /** The model options the picker and capability panel render. */
  models: ProviderModel[];
  /** Replace the visible list outright (draft endpoint fetch on a new profile). */
  setModels: (models: readonly ProviderModelOption[]) => void;
  /** Clear the list and stop any in-flight result from painting (created/duplicated profile). */
  resetFor: (profileId: string | null) => void;
  /**
   * Show the profile's canonical cached facts (instant, no network), falling
   * back to ONE live fetch when the cache is empty. Clears the stale list
   * first, so a fresh open never starts from a frozen copy. Resolves with the
   * list actually applied — [] when the profile switched away mid-flight or
   * the fetch failed (nothing may auto-write from it).
   */
  loadCached: (profileId: string) => Promise<ProviderModel[]>;
  /**
   * Apply a manual refresh result for `profileId`. Returns null — applying
   * nothing — when that profile is no longer the one being edited, so a late
   * result can never repaint another profile or auto-write its settings.
   */
  applyFetched: (profileId: string, fetched: readonly ProviderModelOption[]) => ProviderModel[] | null;
}

/**
 * The RP picker/capability panel's model facts (MCE-6e): consume the refresh
 * result and the canonical cache notices instead of freezing a stale
 * model-list copy. The canonical cache (`profile.cachedModels`, patched by
 * `refreshProviderModelCachesAction` when an oracle cache-changed notice
 * lands) is the facts source: while the views are mounted, a cache change
 * merges fresh facts into the visible list via `mergeFreshModelFacts` — no
 * form remount, no selection change, no save, no vision write. Every async
 * application is authority-checked against the currently edited profile.
 */
export function useProviderModelFacts(input: {
  /** The profile whose facts the modal is showing — the authority anchor. */
  editedProfileId: string | null;
  /** Canonical profiles (notice-updated) to consume cache changes from. */
  profiles: ReadonlyArray<ProviderProfileRecord>;
  /** The live per-profile model fetch seam (the real browser fetch flow). */
  fetchForProfile: (profileId: string) => Promise<ProviderModelOption[]>;
}): ProviderModelFactsController {
  const [models, setModelState] = useState<ProviderModel[]>([]);
  // The profile id whose async results may still paint; every application
  // compares against it before touching state or settings.
  const authorityRef = useRef<string | null>(null);
  // The last canonical cache stamp applied locally — the notice-consumption
  // cursor that keeps a mounted merge from replaying the same cache.
  const appliedCacheRef = useRef<{ id: string | null; cachedAt: string | null }>({ id: null, cachedAt: null });
  const latest = useRef(input);
  useEffect(() => { latest.current = input; });

  const resetFor = useCallback((profileId: string | null) => {
    authorityRef.current = profileId;
    appliedCacheRef.current = { id: profileId, cachedAt: null };
    setModelState([]);
  }, []);

  const loadCached = useCallback(async (profileId: string): Promise<ProviderModel[]> => {
    authorityRef.current = profileId;
    setModelState([]);
    const cache = latest.current.profiles.find((profile) => profile.id === profileId)?.cachedModels;
    appliedCacheRef.current = { id: profileId, cachedAt: cache && cache.models.length > 0 ? cache.cachedAt : null };
    if (cache && cache.models.length > 0) {
      const cached = cache.models.map((row) => normalizeProviderModel(row));
      setModelState(cached);
      return cached;
    }
    try {
      const fetched = await latest.current.fetchForProfile(profileId);
      if (authorityRef.current !== profileId) return [];
      const applied = fetched.map((row) => normalizeProviderModel(row));
      setModelState(applied);
      return applied;
    } catch {
      return [];
    }
  }, []);

  const applyFetched = useCallback((profileId: string, fetched: readonly ProviderModelOption[]) => {
    if (authorityRef.current !== profileId) return null;
    const applied = fetched.map((row) => normalizeProviderModel(row));
    setModelState(applied);
    return applied;
  }, []);

  const setModels = useCallback((options: readonly ProviderModelOption[]) => {
    setModelState(options.map((row) => normalizeProviderModel(row)));
  }, []);

  // Consume canonical cache changes while mounted: when the edited profile's
  // cachedModels change (a cache-changed notice patched the canonical store),
  // merge the fresh facts into the visible list. The form and its autosaves
  // are untouched — no remount, no selection change, no save.
  const { editedProfileId, profiles } = input;
  useEffect(() => {
    const cache = profiles.find((profile) => profile.id === editedProfileId)?.cachedModels;
    const stamp = cache && cache.models.length > 0 ? cache.cachedAt : null;
    const applied = appliedCacheRef.current;
    if (applied.id === editedProfileId && applied.cachedAt === stamp) return;
    appliedCacheRef.current = { id: editedProfileId, cachedAt: stamp };
    if (!editedProfileId || !cache || cache.models.length === 0) return;
    setModelState((current) => mergeFreshModelFacts(current, cache.models));
  }, [editedProfileId, profiles]);

  return { models, setModels, resetFor, loadCached, applyFetched };
}
