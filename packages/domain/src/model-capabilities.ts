/** The order is the user-facing scale, not a list of provider wire values. */
export const REASONING_EFFORT = {
  auto: "auto",
  off: "off",
  lowest: "lowest",
  low: "low",
  medium: "medium",
  high: "high",
  max: "max",
} as const;

export type ReasoningEffort = typeof REASONING_EFFORT[keyof typeof REASONING_EFFORT];

/** Only recognized, enabled levels are ordered. Neither `none` nor `off` is a rung. */
export const NATIVE_REASONING_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type KnownNativeReasoningEffort = typeof NATIVE_REASONING_EFFORT_ORDER[number];

export const REASONING_EFFORT_FALLBACK_DIRECTION = { lower: "lower", higher: "higher" } as const;
export type ReasoningEffortFallbackDirection = typeof REASONING_EFFORT_FALLBACK_DIRECTION[keyof typeof REASONING_EFFORT_FALLBACK_DIRECTION];

export const MODEL_ORACLE_DEFAULTS = {
  modelCatalogAutoRefresh: false,
  modelCatalogUseProxy: false,
  reasoningEffortFallbackDirection: REASONING_EFFORT_FALLBACK_DIRECTION.higher,
} as const;

export const MODEL_CAPABILITY_SOURCE = { static: "static", vendor: "vendor", catalog: "catalog" } as const;
export type ModelCapabilitySource = typeof MODEL_CAPABILITY_SOURCE[keyof typeof MODEL_CAPABILITY_SOURCE];

interface ReasoningEffortFacts {
  /** Absent means unknown; [] means no named efforts reported. Preserve native disable tokens and opaque future names. */
  supportedEfforts?: readonly string[];
  defaultEffort?: string;
  defaultEnabled?: boolean;
  mandatory?: boolean;
}

export interface ModelReasoningEffortDetails extends ReasoningEffortFacts {
  sources?: Partial<Record<keyof ReasoningEffortFacts, ModelCapabilitySource>>;
}

interface ModelCapabilityFlags {
  reasoning?: boolean;
  tools?: boolean;
  vision?: boolean;
}

/** Omission is unknown; false is a known negative. Sources are optional for legacy records. */
export interface ModelCapabilities extends ModelCapabilityFlags {
  reasoningEffort?: ModelReasoningEffortDetails;
  /** Context length stays on the enclosing model record; its source travels with these facts. */
  sources?: Partial<Record<keyof ModelCapabilityFlags | "contextLength", ModelCapabilitySource>>;
}
