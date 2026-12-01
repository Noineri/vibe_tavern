/**
 * @module providers/model-enrichment-service
 *
 * The ONE shared model-capability enrichment service —
 * MODEL_CAPABILITY_ORACLE_REPORT unit MCE-2e ("one enrichment service
 * across discovery paths").
 *
 * The incident diagnosis found the same hand-written enrichment projection
 * (vendor flags → the three Booleans) duplicated at three verified
 * discovery/save sites — `provider-orchestrator.refreshProfileModels`,
 * `provider-adapter.fetchProviderModels` and
 * `model-cache-service.resolveCachedModels` — so richer effort/provenance
 * facts were lost at every boundary. This module is the single merge those
 * projections now route through; a second hand-written derivation is a
 * defect.
 *
 * Merge order, per field (the shared `mergeModelCapabilityFacts`):
 *
 *   documented static map  >  vendor response  >  cached catalog facts  >  unknown
 *
 * - Catalog facts come ONLY from the runtime seam (model-oracle-runtime.ts)
 *   as a read-only lookup: no discovery call starts a hidden catalog fetch
 *   (owner decision: network only by explicit manual load), and static/
 *   vendor/cached-catalog facts stay useful while automation is off. Before
 *   the runtime binds the owned mirror instance, enrichment is pure
 *   static/vendor.
 * - LOCAL adapters are excluded from catalog enrichment: the public catalog
 *   describes cloud-deployed models, never a local backend's own model
 *   files (see the exclusion set below).
 * - Unqualified model ids are catalog-matched only through a VERIFIED owner
 *   prefix (the table below, from the report's catalog evidence); owners are
 *   never guessed from model names. OpenRouter-style full ids match
 *   directly; presets without a verified owner simply stay unmatched.
 *   After an exact/canonical miss, a doc-cited vendor alias (the alias
 *   table below) may re-enter the same owner-scoped lookup — the vendor's
 *   own slug always stays the wire/storage id.
 * - The merge is fill-only per field: it never overwrites a filled
 *   higher-priority field, never loses a known `false`, never resets a known
 *   context length — and a catalog refresh replaces only catalog-sourced
 *   facts, so re-enriching already cached records (after a successful
 *   catalog refresh) keeps ids/labels and vendor values intact WITHOUT a
 *   second vendor-list sweep.
 */

import type { ModelCapabilities } from "@vibe-tavern/domain";

import { mergeModelCapabilityFacts, type ModelCapabilityFacts, type ModelCatalogEntry } from "./model-catalog-parser.js";
import { findStaticModelCapabilities } from "./model-capability-static-map.js";
import { getModelOracleRuntime, type ModelOracleRuntime } from "./model-oracle-runtime.js";

// fork #1 of the local preset group in apps/web/src/provider-presets.ts
// (same nine ids — that table is the owner-facing preset registry; this
// backend view gates only catalog enrichment, it does not group UI).
// Preset ids, not provider types: vLLM/ooba/TabbyAPI/Aphrodite/LM Studio all
// ride the openai_compat type, so the type alone cannot identify them.
const LOCAL_CATALOG_EXCLUDED_PRESETS = new Set([
	"ollama",
	"llamacpp",
	"koboldcpp",
	"unsloth",
	"vllm",
	"ooba",
	"tabby",
	"aphrodite",
	"lmstudio",
]);

/**
 * Verified OpenRouter catalog owner prefixes — one row per preset whose
 * vendor-side slugs and catalog-side owner id are both verified. The
 * `zai`/`zai-coding` rows cite the vendor's own documentation (the slugs on
 * docs.z.ai/guides/overview/pricing — glm-5.3-flash, glm-5.3, glm-5.2, … —
 * and the Coding Plan endpoint docs.z.ai/devpack/quick-start, the
 * `zai-coding` preset's baseUrl) against the actual catalog rows under the
 * `z-ai` owner (keyless GET 2026-11-30: z-ai/glm-5.3-flash,
 * z-ai/glm-5.3, z-ai/glm-5.3-flashx, …); the deepseek row cites
 * api-docs.deepseek.com/quick_start/pricing against
 * `deepseek/deepseek-v4.1-flash-1017`; the remaining rows come from
 * the report's fresh catalog evidence (openai/gpt-6.2-astra-pro,
 * anthropic/claude-fable-5.2, google/gemini-4-neon). `google_interactions`
 * shares the Google preset's Gemini inventory. Presets absent here (every
 * cloud preset without BOTH sides verified — see the report's identity
 * inventory) never guess an owner: their unqualified ids stay unmatched,
 * and a miss never searches another owner. OpenRouter profiles carry full
 * owner-qualified ids, so they need no entry.
 */
const CATALOG_OWNER_BY_PRESET = new Map<string, string>([
	["openai", "openai"],
	["anthropic", "anthropic"],
	["google", "google"],
	["google_interactions", "google"],
	["deepseek", "deepseek"],
	["zai", "z-ai"],
	["zai-coding", "z-ai"],
]);

/**
 * Doc-cited vendor aliases — the vendor's own list slug mapped to the
 * unqualified catalog slug the vendor documentation says it names.
 * Consulted ONLY after the exact and canonical lookups missed, and always
 * re-entering the same owner-scoped rule; the vendor's slug stays the
 * wire/storage id. DeepSeek's pricing page states the alias target
 * explicitly ("deepseek-flash" points to the version snapshot
 * "DeepSeek-V4.1-Flash-1017", api-docs.deepseek.com/quick_start/pricing),
 * and `deepseek/deepseek-v4.1-flash-1017` is an actual catalog row.
 * `deepseek-v4-pro` needs no entry: its exact row already exists, and
 * exact identity wins first.
 */
const CATALOG_VENDOR_ALIAS_BY_PRESET = new Map<string, ReadonlyMap<string, string>>([
	["deepseek", new Map([["deepseek-flash", "deepseek-v4.1-flash-1017"]])],
]);

// ─── Public surface ───────────────────────────────────────────────────────

/** A model record at a discovery boundary: vendor response or cached row. */
export interface EnrichableModelRecord {
	/** The vendor's model id — enrichment never rewrites it. */
	id: string;
	label?: string;
	contextLength?: number;
	capabilities?: ModelCapabilities;
}

/** The enriched cached-record shape every projection saves and returns. */
export interface EnrichedModelRecord {
	id: string;
	label: string;
	contextLength?: number;
	capabilities?: ModelCapabilities;
}

/**
 * The one per-record merge: documented static map, vendor response, cached
 * catalog facts — in that order. Pure: no I/O, no fetch, no state write.
 */
export function enrichModelFacts(input: {
	providerPreset: string;
	modelId: string;
	vendor: ModelCapabilityFacts;
}, catalogReader: ModelOracleRuntime = getModelOracleRuntime()): ModelCapabilityFacts {
	const capabilities = sharedCapabilities(input.vendor.capabilities);
	const vendor: ModelCapabilityFacts = {
		...(input.vendor.contextLength !== undefined ? { contextLength: input.vendor.contextLength } : {}),
		...(capabilities ? { capabilities } : {}),
	};
	const documented = findStaticModelCapabilities(input.providerPreset, input.modelId);
	const catalog = catalogFactsFor(input.providerPreset, input.modelId, catalogReader);
	return mergeModelCapabilityFacts(vendor, documented, catalog, true);
}

/**
 * Project a full model list through the one merge: fresh vendor discovery
 * AND re-enrichment of already cached records after a successful catalog
 * refresh share this form. Never fetches (no vendor-list sweep), never
 * rewrites ids/labels, and replaces only catalog-sourced facts.
 */
export function enrichModelRecords(
	models: ReadonlyArray<EnrichableModelRecord>,
	providerPreset: string,
	catalogReader: ModelOracleRuntime = getModelOracleRuntime(),
): EnrichedModelRecord[] {
	return models.map((model) => {
		const facts = enrichModelFacts({
			providerPreset,
			modelId: model.id,
			vendor: {
				...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
				...(model.capabilities ? { capabilities: model.capabilities } : {}),
			},
		}, catalogReader);
		return {
			id: model.id,
			label: model.label ?? model.id,
			...(facts.contextLength !== undefined ? { contextLength: facts.contextLength } : {}),
			...(facts.capabilities ? { capabilities: facts.capabilities } : {}),
		};
	});
}

// ─── Internals ─────────────────────────────────────────────────────────────

/**
 * Project vendor capabilities onto the shared shape. The vendor registry's
 * `ProviderModelCapabilities` extension flags (`webSearch`, `premium`) are
 * adapter-local and must not leak into the persisted shared record — this
 * pick is the one place that boundary is drawn.
 */
function sharedCapabilities(capabilities: ModelCapabilities | undefined): ModelCapabilities | undefined {
	if (!capabilities) return undefined;
	const shared: ModelCapabilities = {
		...(capabilities.reasoning !== undefined ? { reasoning: capabilities.reasoning } : {}),
		...(capabilities.tools !== undefined ? { tools: capabilities.tools } : {}),
		...(capabilities.vision !== undefined ? { vision: capabilities.vision } : {}),
		...(capabilities.reasoningEffort !== undefined ? { reasoningEffort: capabilities.reasoningEffort } : {}),
		...(capabilities.sources !== undefined ? { sources: capabilities.sources } : {}),
	};
	return Object.keys(shared).length > 0 ? shared : undefined;
}

/** The same local/cloud boundary is used by discovery and owned cache refresh. */
export function isCatalogModelPreset(providerPreset: string): boolean {
	return !LOCAL_CATALOG_EXCLUDED_PRESETS.has(providerPreset);
}

/**
 * Read-only catalog facts through the runtime seam, or a captured owner's
 * reader. The single identity rule, in order: the exact qualified id within
 * the verified owner scope, the unambiguous canonical slug (both inside the
 * parser's lookup), then a doc-cited vendor alias re-entering that same
 * lookup — never a bare-slug guess, never another owner's rows.
 */
function catalogFactsFor(providerPreset: string, modelId: string, reader: ModelOracleRuntime): ModelCapabilityFacts | undefined {
	if (!isCatalogModelPreset(providerPreset)) return undefined;
	const owner = CATALOG_OWNER_BY_PRESET.get(providerPreset);
	const entry = reader.findCatalogEntry(modelId, owner) ?? aliasedCatalogEntry(providerPreset, modelId, owner, reader);
	if (!entry) return undefined;
	const { contextLength, capabilities } = entry;
	return {
		...(contextLength !== undefined ? { contextLength } : {}),
		...(capabilities ? { capabilities } : {}),
	};
}

/** The alias leg: only after the direct lookup missed, a mapped vendor alias
 * re-enters the same owner-scoped lookup. */
function aliasedCatalogEntry(
	providerPreset: string, modelId: string, owner: string | undefined, reader: ModelOracleRuntime,
): ModelCatalogEntry | undefined {
	const alias = CATALOG_VENDOR_ALIAS_BY_PRESET.get(providerPreset)?.get(modelId);
	return alias ? reader.findCatalogEntry(alias, owner) : undefined;
}
