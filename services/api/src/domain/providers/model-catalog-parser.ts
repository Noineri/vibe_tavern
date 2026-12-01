import { isRecord, MODEL_CAPABILITY_SOURCE as SOURCE } from "@vibe-tavern/domain";
import type { ModelCapabilities, ModelCapabilitySource, ModelReasoningEffortDetails } from "@vibe-tavern/domain";

export interface ModelCapabilityFacts {
  contextLength?: number;
  capabilities?: ModelCapabilities;
}

export interface ModelCatalogEntry extends ModelCapabilityFacts {
  id: string;
  canonicalSlug?: string;
}

type Flags = Pick<ModelCapabilities, "vision" | "tools" | "reasoning"> & Pick<ModelCapabilityFacts, "contextLength">;
type Effort = Omit<ModelReasoningEffortDetails, "sources">;
const FLAG_KEYS = ["vision", "tools", "reasoning", "contextLength"] as const;
const EFFORT_KEYS = ["supportedEfforts", "defaultEffort", "defaultEnabled", "mandatory"] as const;

const MODEL_ID = /^[^/:\s]+\/[^/:\s]+(?::[^/:\s]+)*$/;
const ROUTING_SUFFIXES = new Set(["nitro", "floor", "exacto", "online"]);

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((element: unknown) => typeof element === "string" && element.trim() !== "");
}

function readEffort(value: unknown): Effort | undefined {
  if (!isRecord(value)) return undefined;
  return {
    ...(stringArray(value.supported_efforts) ? { supportedEfforts: value.supported_efforts } : {}),
    ...(typeof value.default_effort === "string" && value.default_effort.trim() ? { defaultEffort: value.default_effort } : {}),
    ...(typeof value.default_enabled === "boolean" ? { defaultEnabled: value.default_enabled } : {}),
    ...(typeof value.mandatory === "boolean" ? { mandatory: value.mandatory } : {}),
  };
}

function parseEntry(raw: unknown): ModelCatalogEntry | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || !MODEL_ID.test(raw.id)) return undefined;
  const contextLength = raw.context_length;
  const modalities = isRecord(raw.architecture) ? raw.architecture.input_modalities : undefined;
  const supported = raw.supported_parameters;
  const validSupported = stringArray(supported);
  const reasoningEffort = readEffort(raw.reasoning);
  const facts: ModelCapabilityFacts = {
    ...(typeof contextLength === "number" && Number.isSafeInteger(contextLength) && contextLength > 0 ? { contextLength } : {}),
    capabilities: {
      ...(stringArray(modalities) ? { vision: modalities.includes("image") } : {}),
      ...(validSupported ? { tools: supported.includes("tools") } : {}),
      ...(validSupported && (supported.includes("reasoning") || supported.includes("reasoning_effort")) ? { reasoning: true } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
  return {
    id: raw.id,
    ...(typeof raw.canonical_slug === "string" && MODEL_ID.test(raw.canonical_slug) ? { canonicalSlug: raw.canonical_slug } : {}),
    ...mergeModelCapabilityFacts({}, undefined, facts, true),
  };
}

export function parseModelCatalog(input: unknown): ModelCatalogEntry[] {
  if (!isRecord(input) || !Array.isArray(input.data)) throw new Error("Invalid OpenRouter model catalog envelope");
  const rows = input.data.flatMap((raw: unknown) => {
    const row = parseEntry(raw);
    return row ? [row] : [];
  });
  if (!rows.length) throw new Error("OpenRouter model catalog contains no valid models");
  return rows;
}

function dropRoutingSuffixes(id: string): string {
  const [base, ...suffixes] = id.split(":");
  return [base, ...suffixes.filter((suffix) => !ROUTING_SUFFIXES.has(suffix))].join(":");
}

/** Unqualified slugs are scoped by the caller's verified owner, not guessed from the model name. */
export function findModelCatalogEntry(rows: readonly ModelCatalogEntry[], modelId: string, owner?: string): ModelCatalogEntry | undefined {
  const fullId = modelId.includes("/") ? modelId : owner ? `${owner}/${modelId}` : undefined;
  if (!fullId || !MODEL_ID.test(fullId) || (owner && !fullId.startsWith(`${owner}/`))) return undefined;
  const exact = rows.filter((row) => row.id === fullId);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;

  // https://openrouter.ai/docs/guides/routing/model-variants/overview — :free et al. are distinct entries.
  const normalized = dropRoutingSuffixes(fullId);
  const candidates = rows.filter((row) => dropRoutingSuffixes(row.id) === normalized || row.canonicalSlug === normalized);
  return candidates.length === 1 ? candidates[0] : undefined;
}

function mergeFields<T extends object>(
  keys: readonly (keyof T)[], documented: T, previous: T, catalog: T,
  previousSources: Partial<Record<keyof T, ModelCapabilitySource>> | undefined,
  allowCatalog = true,
) {
  const facts: Partial<T> = {};
  const sources: Partial<Record<keyof T, ModelCapabilitySource>> = {};
  for (const key of keys) {
    const previousSource = previousSources?.[key] ?? SOURCE.vendor;
    if (documented[key] !== undefined) {
      facts[key] = documented[key];
      sources[key] = SOURCE.static;
    } else if (previous[key] !== undefined && previousSource !== SOURCE.catalog) {
      facts[key] = previous[key];
      sources[key] = previousSource;
    } else if (allowCatalog && catalog[key] !== undefined) {
      facts[key] = catalog[key];
      sources[key] = SOURCE.catalog;
    } else if (allowCatalog && previous[key] !== undefined) {
      facts[key] = previous[key];
      sources[key] = SOURCE.catalog;
    }
  }
  return { facts, sources };
}

export function mergeModelCapabilityFacts(
  vendor: ModelCapabilityFacts, documented?: ModelCapabilityFacts, catalog?: ModelCapabilityFacts, useCatalogEffort = false,
): ModelCapabilityFacts {
  const { reasoningEffort, sources, ...vendorFlags } = vendor.capabilities ?? {};
  const flags = mergeFields<Flags>(FLAG_KEYS,
    { ...documented?.capabilities, contextLength: documented?.contextLength },
    { ...vendorFlags, contextLength: vendor.contextLength },
    { ...catalog?.capabilities, contextLength: catalog?.contextLength }, sources,
  );
  const effort = mergeFields<Effort>(EFFORT_KEYS, documented?.capabilities?.reasoningEffort ?? {},
    reasoningEffort ?? {}, catalog?.capabilities?.reasoningEffort ?? {}, reasoningEffort?.sources, useCatalogEffort,
  );
  const { contextLength, ...flagFacts } = flags.facts;
  const capabilities: ModelCapabilities = { ...vendorFlags, ...flagFacts };
  if (Object.keys(flags.sources).length) capabilities.sources = flags.sources;
  if (Object.keys(effort.sources).length) capabilities.reasoningEffort = { ...effort.facts, sources: effort.sources };
  return {
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(Object.keys(capabilities).length ? { capabilities } : {}),
  };
}
