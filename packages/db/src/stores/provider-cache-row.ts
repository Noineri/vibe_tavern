import type { ModelCapabilities } from '@vibe-tavern/domain';
import type { cachedModels } from '../db-schema.js';

export interface CachedModel {
  id: string;
  providerProfileId: string;
  modelSlug: string;
  modelName: string;
  contextLength: number | null;
  capabilities: ModelCapabilities;
  fetchedAt: string;
}

export function mapCachedModelRow(row: typeof cachedModels.$inferSelect): CachedModel {
  const parsed = JSON.parse(row.capabilitiesJson) as ModelCapabilities & { thinking?: boolean };
  const reasoning = parsed.reasoning ?? parsed.thinking;
  return {
    id: row.id,
    providerProfileId: row.providerProfileId,
    modelSlug: row.modelSlug,
    modelName: row.modelName,
    contextLength: row.contextLength,
    capabilities: {
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
      ...(parsed.vision !== undefined ? { vision: parsed.vision } : {}),
      ...(parsed.reasoningEffort !== undefined ? { reasoningEffort: parsed.reasoningEffort } : {}),
      ...(parsed.sources !== undefined ? { sources: parsed.sources } : {}),
    },
    fetchedAt: row.fetchedAt,
  };
}
