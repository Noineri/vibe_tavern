import { z } from "zod";
import {
  IMAGE_DESCRIPTION_MODE,
  type ImageDescriptionSelection,
  type ImageDescriptionSetting,
  type ImageDescriptionTarget,
} from "@vibe-tavern/domain";

/**
 * Wire contract for the global image-description setting (NI-21,
 * NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 2): the whole atomic value carried by
 * the ui-settings GET/PATCH and the bootstrap payload (wired in NI-23).
 *
 * The shape's single source of truth is `@vibe-tavern/domain`'s
 * `ImageDescriptionSetting` (packages/db has no api-contracts dependency, so
 * the record type lives at the domain leaf); each schema below is annotated
 * with that domain type, so a drift between the wire schema and the domain
 * record fails this package's typecheck instead of shipping a second
 * vocabulary. The mode enum derives from the same `IMAGE_DESCRIPTION_MODE`
 * constant the domain type uses — no hand-typed mode list.
 *
 * The three states the contract keeps distinct: `null` is the legacy unset
 * sentinel (SQL NULL compatibility — old settings keep their per-profile
 * legacy assignment until explicit adoption), a record with a complete
 * `target` pair is adopted, and a record with `target: null` is an explicit
 * clear that never re-enables legacy assignments. The ids are opaque store
 * keys (dangling-id policy: nullable, no FK; no invented limits), so plain
 * strings — eligibility against known provider/model data is validated by the
 * consumer (NI-23), not here.
 */

/** The exact description target — one atomic provider-profile + model pair
 *  (never two independently edited pointers). */
export const imageDescriptionTargetSchema: z.ZodType<ImageDescriptionTarget> = z
  .object({
    providerProfileId: z.string(),
    model: z.string(),
  })
  .strict();

/** One adopted selection record: the policy mode plus the exact target or an
 *  explicit clear (`target: null`). */
export const imageDescriptionSelectionSchema: z.ZodType<ImageDescriptionSelection> = z
  .object({
    mode: z.enum(Object.values(IMAGE_DESCRIPTION_MODE)),
    target: imageDescriptionTargetSchema.nullable(),
  })
  .strict();

/** The whole atomic setting value: `null` (legacy unset) or one selection
 *  record. Partial values and unknown keys are rejected, so a write can
 *  validate the entire value before persisting it. */
export const imageDescriptionSettingSchema: z.ZodType<ImageDescriptionSetting> = imageDescriptionSelectionSchema.nullable();
