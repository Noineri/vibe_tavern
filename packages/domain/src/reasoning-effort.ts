import {
  MODEL_ORACLE_DEFAULTS,
  NATIVE_REASONING_EFFORT_ORDER,
  REASONING_EFFORT,
  REASONING_EFFORT_FALLBACK_DIRECTION,
  type KnownNativeReasoningEffort,
  type ModelCapabilities,
  type ModelCapabilitySource,
  type ReasoningEffort,
  type ReasoningEffortFallbackDirection,
} from "./model-capabilities.js";

/** Enabled VT scale choices in ascending intensity order (excludes `auto` and `off`). */
export const ENABLED_REASONING_EFFORTS = [
  REASONING_EFFORT.lowest,
  REASONING_EFFORT.low,
  REASONING_EFFORT.medium,
  REASONING_EFFORT.high,
  REASONING_EFFORT.max,
] as const;

export type EnabledReasoningEffort = typeof ENABLED_REASONING_EFFORTS[number];

/** Native wire tokens recognized as explicit reasoning disable controls, never enabled rungs. */
export const NATIVE_REASONING_DISABLE_TOKENS = ["none", "off"] as const;
export type KnownNativeDisableToken = typeof NATIVE_REASONING_DISABLE_TOKENS[number];

export const REASONING_EFFORT_RESOLUTION_KIND = {
  auto: "auto",
  resolved: "resolved",
  unknown: "unknown",
  incompatible: "incompatible",
} as const;
export type ReasoningEffortResolutionKind =
  typeof REASONING_EFFORT_RESOLUTION_KIND[keyof typeof REASONING_EFFORT_RESOLUTION_KIND];

export const REASONING_EFFORT_MATCH = {
  exact: "exact",
  directedFallback: "directed-fallback",
  extremum: "extremum",
  disableToken: "disable-token",
  reasoningUnsupported: "reasoning-unsupported",
} as const;
export type ReasoningEffortMatch =
  typeof REASONING_EFFORT_MATCH[keyof typeof REASONING_EFFORT_MATCH];

export const REASONING_EFFORT_UNKNOWN_REASON = {
  absentLadder: "absent-ladder",
  emptyLadder: "empty-ladder",
  opaqueLadder: "opaque-ladder",
  noDisableToken: "no-disable-token",
} as const;
export type ReasoningEffortUnknownReason =
  typeof REASONING_EFFORT_UNKNOWN_REASON[keyof typeof REASONING_EFFORT_UNKNOWN_REASON];

export const REASONING_EFFORT_INCOMPATIBLE_REASON = {
  unrecognizedEffort: "unrecognized-effort",
  reasoningUnsupported: "reasoning-unsupported",
  reasoningMandatory: "reasoning-mandatory",
  noEnabledEfforts: "no-enabled-efforts",
  noCandidateInDirection: "no-candidate-in-direction",
} as const;
export type ReasoningEffortIncompatibleReason =
  typeof REASONING_EFFORT_INCOMPATIBLE_REASON[keyof typeof REASONING_EFFORT_INCOMPATIBLE_REASON];

/** Capability and provenance summary passed alongside every resolution outcome. */
export interface ReasoningEffortCapabilityProvenance {
  readonly reasoning?: boolean;
  readonly reasoningSource?: ModelCapabilitySource;
  readonly supportedEffortsReported: boolean;
  readonly supportedEffortsSource?: ModelCapabilitySource;
  readonly orderedLadder: readonly KnownNativeReasoningEffort[];
  readonly opaqueEfforts: readonly string[];
  readonly disableTokens: readonly KnownNativeDisableToken[];
  readonly defaultEffort?: string;
  readonly defaultEffortSource?: ModelCapabilitySource;
  readonly defaultEnabled?: boolean;
  readonly defaultEnabledSource?: ModelCapabilitySource;
  readonly mandatory?: boolean;
  readonly mandatorySource?: ModelCapabilitySource;
}

export interface ResolveReasoningEffortInput {
  readonly requested: string | null | undefined;
  readonly capabilities?: ModelCapabilities;
  readonly direction?: ReasoningEffortFallbackDirection;
}

export type ReasoningEffortResolution =
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.auto;
      readonly requested: typeof REASONING_EFFORT.auto;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    }
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.resolved;
      readonly requested: EnabledReasoningEffort;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly match: "exact" | "directed-fallback" | "extremum";
      readonly nativeEffort: KnownNativeReasoningEffort;
      readonly source?: ModelCapabilitySource;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    }
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.resolved;
      readonly requested: typeof REASONING_EFFORT.off;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly match: "disable-token";
      readonly nativeEffort: KnownNativeDisableToken;
      readonly source?: ModelCapabilitySource;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    }
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.resolved;
      readonly requested: typeof REASONING_EFFORT.off;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly match: "reasoning-unsupported";
      readonly nativeEffort: undefined;
      readonly source?: ModelCapabilitySource;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    }
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.unknown;
      readonly requested: Exclude<ReasoningEffort, "auto">;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly reason: ReasoningEffortUnknownReason;
      readonly source?: ModelCapabilitySource;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    }
  | {
      readonly kind: typeof REASONING_EFFORT_RESOLUTION_KIND.incompatible;
      readonly requested: string;
      readonly direction: ReasoningEffortFallbackDirection;
      readonly reason: ReasoningEffortIncompatibleReason;
      readonly source?: ModelCapabilitySource;
      readonly provenance: ReasoningEffortCapabilityProvenance;
    };

const REASONING_EFFORT_VALUES: readonly string[] = [
  REASONING_EFFORT.auto,
  REASONING_EFFORT.off,
  REASONING_EFFORT.lowest,
  REASONING_EFFORT.low,
  REASONING_EFFORT.medium,
  REASONING_EFFORT.high,
  REASONING_EFFORT.max,
];
const ENABLED_EFFORT_VALUES: readonly string[] = ENABLED_REASONING_EFFORTS;
const KNOWN_NATIVE_EFFORT_VALUES: readonly string[] = NATIVE_REASONING_EFFORT_ORDER;
const DISABLE_TOKEN_VALUES: readonly string[] = NATIVE_REASONING_DISABLE_TOKENS;

/** Check whether a raw stored string matches one of the seven VT scale identifiers. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && REASONING_EFFORT_VALUES.includes(value);
}

/** Check whether a raw stored string selects one of the five enabled effort levels. */
export function isEnabledReasoningEffort(value: unknown): value is EnabledReasoningEffort {
  return typeof value === "string" && ENABLED_EFFORT_VALUES.includes(value);
}

/**
 * Resolve a profile's requested reasoning effort against known model capability
 * facts and the configured fallback direction, without inventing ranks or
 * token budgets for unknown or opaque ladders.
 */
export function resolveReasoningEffort(input: ResolveReasoningEffortInput): ReasoningEffortResolution {
  const direction = input.direction ?? MODEL_ORACLE_DEFAULTS.reasoningEffortFallbackDirection;
  const provenance = inspectCapabilities(input.capabilities);
  const requested = input.requested;

  if (requested === undefined || requested === null || requested === REASONING_EFFORT.auto) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.auto,
      requested: REASONING_EFFORT.auto,
      direction,
      provenance,
    };
  }

  if (requested === REASONING_EFFORT.off) {
    return resolveOffEffort(direction, provenance);
  }

  if (isEnabledReasoningEffort(requested)) {
    return resolveEnabledEffort(requested, direction, provenance);
  }

  return {
    kind: REASONING_EFFORT_RESOLUTION_KIND.incompatible,
    requested,
    direction,
    reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort,
    provenance,
  };
}

function inspectCapabilities(capabilities?: ModelCapabilities): ReasoningEffortCapabilityProvenance {
  const details = capabilities?.reasoningEffort;
  const rawSupported = details?.supportedEfforts;
  const supportedEffortsReported = rawSupported !== undefined;
  const rawSet = new Set<string>();
  const opaqueEfforts: string[] = [];
  const opaqueSeen = new Set<string>();

  if (rawSupported) {
    for (const entry of rawSupported) {
      if (typeof entry !== "string" || entry.trim() === "") continue;
      rawSet.add(entry);
      if (!KNOWN_NATIVE_EFFORT_VALUES.includes(entry) && !DISABLE_TOKEN_VALUES.includes(entry) && !opaqueSeen.has(entry)) {
        opaqueSeen.add(entry);
        opaqueEfforts.push(entry);
      }
    }
  }

  const orderedLadder = NATIVE_REASONING_EFFORT_ORDER.filter((rung) => rawSet.has(rung));
  const disableTokens = NATIVE_REASONING_DISABLE_TOKENS.filter((token) => rawSet.has(token));

  return {
    ...(capabilities?.reasoning !== undefined ? { reasoning: capabilities.reasoning } : {}),
    ...(capabilities?.sources?.reasoning !== undefined ? { reasoningSource: capabilities.sources.reasoning } : {}),
    supportedEffortsReported,
    ...(details?.sources?.supportedEfforts !== undefined
      ? { supportedEffortsSource: details.sources.supportedEfforts }
      : {}),
    orderedLadder,
    opaqueEfforts,
    disableTokens,
    ...(details?.defaultEffort !== undefined ? { defaultEffort: details.defaultEffort } : {}),
    ...(details?.sources?.defaultEffort !== undefined
      ? { defaultEffortSource: details.sources.defaultEffort }
      : {}),
    ...(details?.defaultEnabled !== undefined ? { defaultEnabled: details.defaultEnabled } : {}),
    ...(details?.sources?.defaultEnabled !== undefined
      ? { defaultEnabledSource: details.sources.defaultEnabled }
      : {}),
    ...(details?.mandatory !== undefined ? { mandatory: details.mandatory } : {}),
    ...(details?.sources?.mandatory !== undefined ? { mandatorySource: details.sources.mandatory } : {}),
  };
}

function resolveOffEffort(
  direction: ReasoningEffortFallbackDirection,
  provenance: ReasoningEffortCapabilityProvenance,
): ReasoningEffortResolution {
  if (provenance.reasoning === false) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
      requested: REASONING_EFFORT.off,
      direction,
      match: REASONING_EFFORT_MATCH.reasoningUnsupported,
      nativeEffort: undefined,
      source: provenance.reasoningSource,
      provenance,
    };
  }

  if (provenance.mandatory === true) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.incompatible,
      requested: REASONING_EFFORT.off,
      direction,
      reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningMandatory,
      source: provenance.mandatorySource,
      provenance,
    };
  }

  const disableToken = provenance.disableTokens[0];
  if (disableToken !== undefined) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
      requested: REASONING_EFFORT.off,
      direction,
      match: REASONING_EFFORT_MATCH.disableToken,
      nativeEffort: disableToken,
      source: provenance.supportedEffortsSource,
      provenance,
    };
  }

  const reason = !provenance.supportedEffortsReported
    ? REASONING_EFFORT_UNKNOWN_REASON.absentLadder
    : provenance.orderedLadder.length === 0 && provenance.opaqueEfforts.length === 0
      ? REASONING_EFFORT_UNKNOWN_REASON.emptyLadder
      : REASONING_EFFORT_UNKNOWN_REASON.noDisableToken;

  return {
    kind: REASONING_EFFORT_RESOLUTION_KIND.unknown,
    requested: REASONING_EFFORT.off,
    direction,
    reason,
    source: provenance.supportedEffortsSource,
    provenance,
  };
}

function resolveEnabledEffort(
  requested: EnabledReasoningEffort,
  direction: ReasoningEffortFallbackDirection,
  provenance: ReasoningEffortCapabilityProvenance,
): ReasoningEffortResolution {
  if (provenance.reasoning === false) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.incompatible,
      requested,
      direction,
      reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported,
      source: provenance.reasoningSource,
      provenance,
    };
  }

  if (!provenance.supportedEffortsReported) {
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.unknown,
      requested,
      direction,
      reason: REASONING_EFFORT_UNKNOWN_REASON.absentLadder,
      source: provenance.supportedEffortsSource,
      provenance,
    };
  }

  const { orderedLadder } = provenance;
  if (orderedLadder.length === 0) {
    if (provenance.opaqueEfforts.length > 0) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.unknown,
        requested,
        direction,
        reason: REASONING_EFFORT_UNKNOWN_REASON.opaqueLadder,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }
    if (provenance.disableTokens.length > 0) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.incompatible,
        requested,
        direction,
        reason: REASONING_EFFORT_INCOMPATIBLE_REASON.noEnabledEfforts,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }
    return {
      kind: REASONING_EFFORT_RESOLUTION_KIND.unknown,
      requested,
      direction,
      reason: REASONING_EFFORT_UNKNOWN_REASON.emptyLadder,
      source: provenance.supportedEffortsSource,
      provenance,
    };
  }

  if (requested === REASONING_EFFORT.lowest) {
    const lowest = orderedLadder[0];
    if (lowest !== undefined) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
        requested,
        direction,
        match: REASONING_EFFORT_MATCH.extremum,
        nativeEffort: lowest,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }
  }

  if (requested === REASONING_EFFORT.max) {
    const highest = orderedLadder[orderedLadder.length - 1];
    if (highest !== undefined) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
        requested,
        direction,
        match: REASONING_EFFORT_MATCH.extremum,
        nativeEffort: highest,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }
  }

  if (requested === REASONING_EFFORT.low || requested === REASONING_EFFORT.medium || requested === REASONING_EFFORT.high) {
    if (orderedLadder.includes(requested)) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
        requested,
        direction,
        match: REASONING_EFFORT_MATCH.exact,
        nativeEffort: requested,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }

    const fallback = pickDirectedFallback(requested, direction, orderedLadder);
    if (fallback !== undefined) {
      return {
        kind: REASONING_EFFORT_RESOLUTION_KIND.resolved,
        requested,
        direction,
        match: REASONING_EFFORT_MATCH.directedFallback,
        nativeEffort: fallback,
        source: provenance.supportedEffortsSource,
        provenance,
      };
    }
  }

  return {
    kind: REASONING_EFFORT_RESOLUTION_KIND.incompatible,
    requested,
    direction,
    reason: REASONING_EFFORT_INCOMPATIBLE_REASON.noCandidateInDirection,
    source: provenance.supportedEffortsSource,
    provenance,
  };
}

function pickDirectedFallback(
  requested: Extract<EnabledReasoningEffort, "low" | "medium" | "high">,
  direction: ReasoningEffortFallbackDirection,
  orderedLadder: readonly KnownNativeReasoningEffort[],
): KnownNativeReasoningEffort | undefined {
  const targetRank = NATIVE_REASONING_EFFORT_ORDER.indexOf(requested);
  if (direction === REASONING_EFFORT_FALLBACK_DIRECTION.higher) {
    return orderedLadder.find((rung) => NATIVE_REASONING_EFFORT_ORDER.indexOf(rung) > targetRank);
  }
  for (let i = orderedLadder.length - 1; i >= 0; i -= 1) {
    const candidate = orderedLadder[i];
    if (candidate !== undefined && NATIVE_REASONING_EFFORT_ORDER.indexOf(candidate) < targetRank) {
      return candidate;
    }
  }
  return undefined;
}
