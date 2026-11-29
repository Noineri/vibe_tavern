import { REASONING_EFFORT } from "@vibe-tavern/domain";
import { z } from "zod";
import { canonicalUtcInstantSchema } from "./provider-quota-schema.js";

const modelCatalogSnapshotSchema = z.strictObject({
  lastSuccessAt: canonicalUtcInstantSchema,
  modelCount: z.int().nonnegative(),
});

// Only known, displayable reasons cross this boundary, never a raw exception.
export const modelCatalogErrorSchema = z.enum([
  "missing-default-proxy",
  "fetch-failed",
  "invalid-catalog",
  "cache-write-failed",
]);

export const modelCatalogStatusSchema = z.strictObject({
  loading: z.boolean(),
  snapshot: modelCatalogSnapshotSchema.nullable(),
  error: modelCatalogErrorSchema.nullable(),
});

/** The manual action uses saved settings; it cannot carry routing overrides. */
export const modelCatalogRefreshRequestSchema = z.strictObject({});
export const modelCatalogRefreshResponseSchema = modelCatalogStatusSchema;

const idSchema = z.string().min(1);
const fallbackRequestEffortSchema = z.enum(REASONING_EFFORT).exclude([
  REASONING_EFFORT.auto,
  REASONING_EFFORT.off,
]);

export const modelOracleNoticeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("status"),
    status: modelCatalogStatusSchema,
  }),
  z.strictObject({
    kind: z.literal("cache-changed"),
    providerProfileIds: z.array(idSchema).min(1),
  }),
  z.strictObject({
    kind: z.literal("effort-fallback"),
    eventId: idSchema,
    providerProfileId: idSchema,
    modelId: idSchema,
    requested: fallbackRequestEffortSchema,
    accepted: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  }),
]);

export type ModelCatalogError = z.infer<typeof modelCatalogErrorSchema>;
export type ModelCatalogStatus = z.infer<typeof modelCatalogStatusSchema>;
export type ModelOracleNotice = z.infer<typeof modelOracleNoticeSchema>;
