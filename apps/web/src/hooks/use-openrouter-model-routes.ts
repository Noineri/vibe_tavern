import { useCallback, useEffect, useMemo, useRef } from "react";
import type {
  OpenRouterEndpointsLookup,
  OpenRouterEndpointsStatusDto,
} from "@vibe-tavern/api-contracts";
import { GENERATION_MODE, PROXY_MODE, type OpenRouterModelPreference, type ProviderProxyMode } from "@vibe-tavern/domain";

export type OpenRouterEndpoint = NonNullable<OpenRouterEndpointsStatusDto["snapshot"]>["catalog"]["endpoints"][number];
import type { ProviderProfileRecord, ProxyRecord } from "../api/types.js";
import {
  isOfficialOpenRouterApiBaseUrl,
  isOfficialOpenRouterChatRoute,
  patchOpenRouterModelPreference,
  readOpenRouterModelPreference,
  type FormState,
} from "../components/modals/provider-profile-to-form.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../openai-compatible.js";
import {
  lookupOpenRouterEndpointsAction,
  saveOpenRouterModelPreferencesAction,
} from "../stores/api-actions/provider-actions.js";
import {
  useProviderDataStore,
  type OpenRouterEndpointsEntry,
  type OpenRouterEndpointsError,
} from "../stores/provider-data-store.js";

export { isOfficialOpenRouterApiBaseUrl, isOfficialOpenRouterChatRoute };

const ROUTABLE_MODEL_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::free)?$/;
const VALID_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
const PRIORITY_TIER_ENDINGS = new Set(["priority", "fast", "turbo", "highspeed", "prime"]);
const RESERVED_DEFAULT_BLOCK_ENDINGS = new Set(["flex", ...PRIORITY_TIER_ENDINGS, "ultrafast"]);
const UNROUTABLE_OPENROUTER_MODELS = new Set([
  "openrouter/auto",
  "openrouter/free",
  "openrouter/auto:free",
  "openrouter/free:free",
]);

export function isSupportedOpenRouterRouteModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  return ROUTABLE_MODEL_PATTERN.test(trimmed) && !UNROUTABLE_OPENROUTER_MODELS.has(trimmed);
}

export function computeOpenRouterProxyRevision(input: {
  proxyMode?: ProviderProxyMode;
  proxyId?: string | null;
  defaultProxyId?: string | null;
  proxies?: readonly Pick<ProxyRecord, "id" | "url" | "username" | "hasStoredPassword" | "updatedAt">[];
}): string {
  const proxyMode = input.proxyMode ?? "inherit";
  const proxyId = input.proxyId ?? null;
  const defaultProxyId = input.defaultProxyId ?? null;
  const proxies = input.proxies ?? [];
  if (proxyMode === "direct") return "direct";
  const effectiveId = proxyMode === "proxy" ? proxyId : defaultProxyId;
  if (proxyMode === "inherit" && !effectiveId) return "inherit:direct";
  const record = effectiveId ? proxies.find((proxy) => proxy.id === effectiveId) : undefined;
  return JSON.stringify([
    proxyMode,
    effectiveId ?? null,
    record
      ? `${record.url}|${record.username ?? ""}|${record.hasStoredPassword}|${record.updatedAt}`
      : "missing",
  ]);
}

export type OpenRouterRouteIneligibleReason =
  | "no-form"
  | "unsupported-connection"
  | "no-model"
  | "unsupported-model";

export type OpenRouterRouteEligibility =
  | { eligible: true; modelId: string; context: "saved" | "draft" }
  | { eligible: false; reason: OpenRouterRouteIneligibleReason };

export type OpenRouterEndpointsFormInput = Pick<
  FormState,
  | "id"
  | "baseUrl"
  | "providerPreset"
  | "generationMode"
  | "model"
  | "proxyMode"
  | "proxyId"
  | "openRouterModelPreferences"
  | "dirtyOpenRouterModels"
> & {
  authorization?: { authKind: string } | null;
};

export type BuiltOpenRouterEndpointsRequest =
  | {
      eligible: true;
      modelId: string;
      context: "saved" | "draft";
      proxyRevision: string;
      requestKey: string;
      lookup: OpenRouterEndpointsLookup;
    }
  | {
      eligible: false;
      reason: OpenRouterRouteIneligibleReason;
      proxyRevision: string | null;
      requestKey: null;
      lookup: null;
    };

export function buildOpenRouterEndpointsRequest(input: {
  form: OpenRouterEndpointsFormInput | null;
  isDraft?: boolean;
  proxies?: readonly ProxyRecord[];
  defaultProxyId?: string | null;
  proxyRevision?: string;
}): BuiltOpenRouterEndpointsRequest {
  const { form, isDraft = false, proxies, defaultProxyId } = input;
  if (!form) {
    return { eligible: false, reason: "no-form", proxyRevision: null, requestKey: null, lookup: null };
  }
  if (!isOfficialOpenRouterChatRoute({
    endpoint: form.baseUrl,
    providerPreset: form.providerPreset,
    generationMode: form.generationMode,
    authorization: form.authorization,
  })) {
    return { eligible: false, reason: "unsupported-connection", proxyRevision: null, requestKey: null, lookup: null };
  }
  const modelId = form.model.trim();
  if (!modelId) {
    return { eligible: false, reason: "no-model", proxyRevision: null, requestKey: null, lookup: null };
  }
  if (!isSupportedOpenRouterRouteModel(modelId)) {
    return { eligible: false, reason: "unsupported-model", proxyRevision: null, requestKey: null, lookup: null };
  }
  const proxyRevision = input.proxyRevision ?? computeOpenRouterProxyRevision({
    proxyMode: form.proxyMode,
    proxyId: form.proxyId,
    defaultProxyId,
    proxies,
  });
  const normalizedEndpoint = normalizeOpenAiCompatibleBaseUrl(form.baseUrl);
  const context: "saved" | "draft" = form.id && !isDraft ? "saved" : "draft";
  if (context === "saved") {
    return {
      eligible: true,
      modelId,
      context,
      proxyRevision,
      requestKey: JSON.stringify(["saved", form.id, normalizedEndpoint, modelId, proxyRevision]),
      lookup: { context: "saved", profileId: form.id, modelId },
    };
  }
  const proxyMode = form.proxyMode ?? "inherit";
  const proxyId = proxyMode === "proxy" ? (form.proxyId ?? null) : null;
  return {
    eligible: true,
    modelId,
    context,
    proxyRevision,
    requestKey: JSON.stringify(["draft", form.id || null, normalizedEndpoint, modelId, proxyMode, proxyId, proxyRevision]),
    lookup: { context: "draft", proxyMode, proxyId, modelId },
  };
}

export type OpenRouterPinInvalidReason =
  | "missing-tag"
  | "unsupported-tier"
  | "ambiguous-selector";

export type OpenRouterEndpointMatchResult =
  | { valid: true; endpoint: OpenRouterEndpoint }
  | { valid: false; reason: OpenRouterPinInvalidReason };

function isNonDefaultSelectableTier(ending: string | undefined, serviceTier: string | null | undefined): boolean {
  return (serviceTier === "flex" && ending === "flex")
    || (serviceTier === "ultrafast" && ending === "ultrafast")
    || (serviceTier === "priority" && PRIORITY_TIER_ENDINGS.has(ending ?? ""));
}

/** Mirror server pin ambiguity/tier checks from `openrouter-routing.ts` against loaded catalogue endpoints. */
export function evaluateOpenRouterEndpointSelector(
  endpoints: readonly OpenRouterEndpoint[],
  tag: string,
): OpenRouterEndpointMatchResult {
  const exact = endpoints.filter((row) => row.tag === tag);
  if (exact.length === 0) return { valid: false, reason: "missing-tag" };
  if (exact.length !== 1) return { valid: false, reason: "ambiguous-selector" };
  const selected = exact[0];
  if (!selected || !VALID_TAG_PATTERN.test(selected.tag)) {
    return { valid: false, reason: "missing-tag" };
  }
  const tier = selected.serviceTier;
  const suffix = selected.tag.split("/").at(-1);
  if (tier !== null && tier !== "flex" && tier !== "priority" && tier !== "ultrafast") {
    return { valid: false, reason: "unsupported-tier" };
  }
  if (
    (tier !== null && !selected.tag.includes("/"))
    || (tier === "flex" && suffix !== "flex")
    || (tier === "ultrafast" && suffix !== "ultrafast")
    || (tier === "priority" && !PRIORITY_TIER_ENDINGS.has(suffix ?? ""))
    || (tier === null && selected.tag.includes("/") && RESERVED_DEFAULT_BLOCK_ENDINGS.has(suffix ?? ""))
  ) {
    return { valid: false, reason: "unsupported-tier" };
  }
  const selectors = [selected.tag];
  if (tier === "priority" && (suffix === "fast" || suffix === "priority")) {
    selectors.push(`${selected.tag.slice(0, -suffix.length)}${suffix === "fast" ? "priority" : "fast"}`);
  }
  const matches = endpoints.filter((row) =>
    selectors.some((selector) => row.tag === selector || row.tag.startsWith(`${selector}/`)),
  );
  if (matches.some((row) => {
    if (row === selected) return false;
    if (tier !== null) return true;
    const ending = row.tag.split("/").at(-1);
    return !isNonDefaultSelectableTier(ending, row.serviceTier);
  })) {
    return { valid: false, reason: "ambiguous-selector" };
  }
  return { valid: true, endpoint: selected };
}

export type OpenRouterCatalogStatus =
  | "ineligible"
  | "idle"
  | "pending"
  | "ready"
  | "empty"
  | "stale"
  | "offline";

export type OpenRouterPinState =
  | { kind: "auto" }
  | { kind: "pinned"; routeTag: string; endpoint: OpenRouterEndpoint; lastSuccessAt: string }
  | { kind: "pending"; routeTag: string; endpoint: OpenRouterEndpoint | null; isStalePreview: boolean }
  | { kind: "offline"; routeTag: string; error: OpenRouterEndpointsError; endpoint: null }
  | {
      kind: "stale";
      routeTag: string;
      error: OpenRouterEndpointsError | null;
      endpoint: OpenRouterEndpoint | null;
      lastSuccessAt: string;
      reason: "unverified-catalog" | OpenRouterPinInvalidReason;
    }
  | {
      kind: "unavailable";
      routeTag: string;
      reason: "unsupported-connection" | "unsupported-model" | OpenRouterPinInvalidReason;
      endpoint: null;
      lastSuccessAt: string | null;
    };

function isSnapshotAgeExpired(
  snapshot: NonNullable<OpenRouterEndpointsStatusDto["snapshot"]>,
  staleAfterMs: number | undefined,
  now: () => number,
): boolean {
  if (staleAfterMs === undefined) return false;
  const parsed = Date.parse(snapshot.lastSuccessAt);
  if (!Number.isFinite(parsed)) return true;
  return now() - parsed > staleAfterMs;
}

export function deriveOpenRouterCatalogStatus(input: {
  eligibility: OpenRouterRouteEligibility;
  entry: OpenRouterEndpointsEntry | undefined;
  staleAfterMs?: number;
  now?: () => number;
}): OpenRouterCatalogStatus {
  const { eligibility, entry, staleAfterMs, now = Date.now } = input;
  if (!eligibility.eligible) return "ineligible";
  if (!entry) return "idle";
  if (entry.pending) return "pending";
  if (entry.error !== null) {
    return entry.snapshot !== null ? "stale" : "offline";
  }
  if (!entry.snapshot) return "idle";
  if (isSnapshotAgeExpired(entry.snapshot, staleAfterMs, now)) return "stale";
  return entry.snapshot.catalog.endpoints.length === 0 ? "empty" : "ready";
}

export function evaluateOpenRouterPin(input: {
  routeTag: string | null | undefined;
  eligibility: OpenRouterRouteEligibility;
  catalogStatus: OpenRouterCatalogStatus;
  entry: OpenRouterEndpointsEntry | undefined;
}): OpenRouterPinState {
  const { routeTag, eligibility, catalogStatus, entry } = input;
  if (routeTag == null) return { kind: "auto" };

  if (catalogStatus === "ineligible") {
    const reason = eligibility.eligible
      ? "unsupported-connection"
      : eligibility.reason === "unsupported-connection"
        ? "unsupported-connection"
        : "unsupported-model";
    return { kind: "unavailable", routeTag, reason, endpoint: null, lastSuccessAt: null };
  }

  const snapshot = entry?.snapshot ?? null;
  const error = entry?.error ?? null;

  if (catalogStatus === "idle" || catalogStatus === "pending") {
    const preview = snapshot ? evaluateOpenRouterEndpointSelector(snapshot.catalog.endpoints, routeTag) : null;
    return {
      kind: "pending",
      routeTag,
      endpoint: preview?.valid ? preview.endpoint : null,
      isStalePreview: error !== null,
    };
  }

  if (catalogStatus === "offline") {
    return { kind: "offline", routeTag, error: error ?? "request-failed", endpoint: null };
  }

  if (catalogStatus === "stale" && snapshot) {
    const match = evaluateOpenRouterEndpointSelector(snapshot.catalog.endpoints, routeTag);
    return {
      kind: "stale",
      routeTag,
      error,
      endpoint: match.valid ? match.endpoint : null,
      lastSuccessAt: snapshot.lastSuccessAt,
      reason: match.valid ? "unverified-catalog" : match.reason,
    };
  }

  if (!snapshot || catalogStatus === "empty") {
    return {
      kind: "unavailable",
      routeTag,
      reason: "missing-tag",
      endpoint: null,
      lastSuccessAt: snapshot?.lastSuccessAt ?? null,
    };
  }

  const match = evaluateOpenRouterEndpointSelector(snapshot.catalog.endpoints, routeTag);
  if (match.valid) {
    return {
      kind: "pinned",
      routeTag,
      endpoint: match.endpoint,
      lastSuccessAt: snapshot.lastSuccessAt,
    };
  }

  return {
    kind: "unavailable",
    routeTag,
    reason: match.reason,
    endpoint: null,
    lastSuccessAt: snapshot.lastSuccessAt,
  };
}

export interface UseOpenRouterModelRoutesInput {
  form: OpenRouterEndpointsFormInput | null;
  isDraft?: boolean;
  proxies?: readonly ProxyRecord[];
  defaultProxyId?: string | null;
  proxyRevision?: string;
  enabled?: boolean;
  staleAfterMs?: number;
  now?: () => number;
}

export interface OpenRouterModelRoutesState {
  requestKey: string | null;
  proxyRevision: string | null;
  eligibility: OpenRouterRouteEligibility;
  catalogStatus: OpenRouterCatalogStatus;
  endpoints: readonly OpenRouterEndpoint[];
  lastSuccessAt: string | null;
  error: OpenRouterEndpointsError | null;
  pending: boolean;
  selectedModelId: string | null;
  preference: OpenRouterModelPreference | undefined;
  routeTag: string | null;
  isDirty: boolean;
  pinState: OpenRouterPinState;
  refresh: () => Promise<OpenRouterEndpointsEntry | null>;
  savePreference: (
    patch: Partial<OpenRouterModelPreference>,
    targetModelId?: string,
  ) => Promise<ProviderProfileRecord | null>;
}

export function useOpenRouterModelRoutes({
  form,
  isDraft = false,
  proxies,
  defaultProxyId = null,
  proxyRevision,
  enabled = true,
  staleAfterMs,
  now,
}: UseOpenRouterModelRoutesInput): OpenRouterModelRoutesState {
  const formId = form?.id ?? "";
  const baseUrl = form?.baseUrl ?? "";
  const providerPreset = form?.providerPreset ?? "";
  const generationMode = form?.generationMode ?? GENERATION_MODE.chat;
  const authKind = form?.authorization?.authKind;
  const model = form?.model ?? "";
  const proxyMode = form?.proxyMode ?? PROXY_MODE.inherit;
  const proxyId = form?.proxyId ?? null;
  const hasForm = form !== null;

  const resolvedProxyRevision = useMemo(
    () => proxyRevision ?? computeOpenRouterProxyRevision({ proxyMode, proxyId, defaultProxyId, proxies }),
    [proxyRevision, proxyMode, proxyId, defaultProxyId, proxies],
  );

  const built = useMemo<BuiltOpenRouterEndpointsRequest>(() => {
    if (!hasForm) {
      return buildOpenRouterEndpointsRequest({ form: null });
    }
    return buildOpenRouterEndpointsRequest({
      form: {
        id: formId,
        baseUrl,
        providerPreset,
        generationMode,
        authorization: authKind ? { authKind } : undefined,
        model,
        proxyMode,
        proxyId,
      },
      isDraft,
      proxyRevision: resolvedProxyRevision,
    });
  }, [hasForm, formId, baseUrl, providerPreset, generationMode, authKind, model, proxyMode, proxyId, isDraft, resolvedProxyRevision]);

  const entry = useProviderDataStore((state) => (
    built.requestKey ? state.openRouterEndpointsByKey[built.requestKey] : undefined
  ));

  const activeControllerRef = useRef<AbortController | null>(null);
  const latestBuiltRef = useRef(built);
  const latestFormRef = useRef(form);
  latestBuiltRef.current = built;
  latestFormRef.current = form;

  useEffect(() => {
    if (!enabled || !built.eligible) {
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      return;
    }
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    void lookupOpenRouterEndpointsAction({
      requestKey: built.requestKey,
      lookup: built.lookup,
      signal: controller.signal,
    });
    return () => {
      controller.abort();
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    };
  }, [enabled, built]);

  const refresh = useCallback(async (): Promise<OpenRouterEndpointsEntry | null> => {
    const current = latestBuiltRef.current;
    if (!enabled || !current.eligible) return null;
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    try {
      return await lookupOpenRouterEndpointsAction({
        requestKey: current.requestKey,
        lookup: current.lookup,
        signal: controller.signal,
      });
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    }
  }, [enabled]);

  const savePreference = useCallback(async (
    patch: Partial<OpenRouterModelPreference>,
    targetModelId?: string,
  ): Promise<ProviderProfileRecord | null> => {
    const currentForm = latestFormRef.current;
    if (!currentForm?.id || isDraft) return null;
    const target = (targetModelId ?? currentForm.model).trim();
    if (!target || !isOfficialOpenRouterChatRoute({
      endpoint: currentForm.baseUrl,
      providerPreset: currentForm.providerPreset,
      generationMode: currentForm.generationMode,
      authorization: currentForm.authorization,
    })) {
      return null;
    }
    const storeProfile = useProviderDataStore.getState().profiles.find((p) => p.id === currentForm.id);
    const isModelDirty = Boolean(currentForm.dirtyOpenRouterModels?.includes(target));
    const currentEntry = isModelDirty
      ? readOpenRouterModelPreference(currentForm, target)
      : (readOpenRouterModelPreference(storeProfile, target) ?? readOpenRouterModelPreference(currentForm, target));
    const nextForm = patchOpenRouterModelPreference(
      { openRouterModelPreferences: currentEntry ? { [target]: currentEntry } : {}, dirtyOpenRouterModels: [] },
      target,
      patch,
    );
    const nextEntry = readOpenRouterModelPreference(nextForm, target) ?? {};
    return await saveOpenRouterModelPreferencesAction(currentForm.id, { [target]: nextEntry });
  }, [isDraft]);

  const eligibility: OpenRouterRouteEligibility = built.eligible
    ? { eligible: true, modelId: built.modelId, context: built.context }
    : { eligible: false, reason: built.reason };

  const catalogStatus = deriveOpenRouterCatalogStatus({ eligibility, entry, staleAfterMs, now });
  const selectedModelId = model.trim() || null;
  const preference = readOpenRouterModelPreference(form, selectedModelId);
  const routeTag = preference?.routeTag ?? null;
  const isDirty = Boolean(selectedModelId && form?.dirtyOpenRouterModels?.includes(selectedModelId));
  const pinState = evaluateOpenRouterPin({ routeTag, eligibility, catalogStatus, entry });

  return {
    requestKey: built.requestKey,
    proxyRevision: built.proxyRevision,
    eligibility,
    catalogStatus,
    endpoints: entry?.snapshot?.catalog.endpoints ?? [],
    lastSuccessAt: entry?.snapshot?.lastSuccessAt ?? null,
    error: entry?.error ?? null,
    pending: Boolean(entry?.pending),
    selectedModelId,
    preference,
    routeTag,
    isDirty,
    pinState,
    refresh,
    savePreference,
  };
}
