/**
 * The awaited one-time data migrations and seeds of a start — SP-7
 * (preset-stored service-prompt overrides into standalone profiles), IF-1a
 * (global image-prompt variants into the "Imported" profile), IF-7b (stock
 * image-gen sampler sets) and BE-4 (built-in experiences) — moved VERBATIM
 * from server-runtime.ts (SU-12/A1: the store's truthful open/ready/restore
 * reporting pushed that file over its 800-line arch-gate cap; the awaited
 * one-time passes are one cohesive concern). Unlike the fire-and-forget boot
 * passes (startup-maintenance.ts), createRuntimeApp AWAITS these: a failure
 * here fails the start. Each pass is marker-guarded or idempotent, so a
 * retry start re-runs them safely.
 */

import type { StoreContainer } from "@vibe-tavern/db";
import { migratePresetServicePrompts } from "../domain/service-prompts/preset-to-profile-migration.js";
import { migrateGlobalImagePromptVariants } from "../domain/imagegen/global-variant-to-profile-migration.js";
import { ensureStockImageGenSamplerSets } from "../domain/imagegen/stock-sampler-set-seed.js";
import { seedBuiltinExperiences } from "../domain/interactive/builtin-experiences/seed-service.js";

/**
 * Run every one-time data migration and seed against the live stores. `tag`
 * is the boot's log prefix (`[prod]`, `[dev]`, `[standalone]`).
 */
export async function runOneTimeDataMigrations(stores: StoreContainer, tag: string): Promise<void> {
	// SP-7: one-time snapshot of preset-stored service-prompt overrides into
	// standalone profiles (non-destructive; preset rows untouched). Marker-guarded,
	// so on every later startup this is a single settings read.
	const spMigration = await migratePresetServicePrompts(stores);
	if (spMigration.ran) {
		console.log(`${tag} Service-prompt migration: ${spMigration.created.length} profile(s) created from presets.`);
		if (spMigration.skippedInvalidJson.length > 0) {
			console.warn(`${tag} Service-prompt migration: skipped invalid aiAssistantPrompts JSON in: [${spMigration.skippedInvalidJson.join(", ")}].`);
		}
	}

	// IF-1a: one-time snapshot of the global image-prompt variant rows into an
	// "Imported" image prompt profile, made active (non-destructive; the old
	// table is untouched). Marker-guarded — a single settings read afterwards.
	const igMigration = await migrateGlobalImagePromptVariants(stores);
	if (igMigration.ran && igMigration.createdProfileId) {
		console.log(`${tag} Image-prompt migration: ${igMigration.cellCount} cell(s) carried into profile "Imported" (now active).`);
	}

	// IF-7b: one-time stock sampler-set seed — four built-in preset rows as
	// ordinary editable rows. Marker-guarded; deletes after the seed stick.
	const stockSets = await ensureStockImageGenSamplerSets(stores);
	if (stockSets.created) {
		console.log(`${tag} Stock sampler sets: ${stockSets.present} built-in preset row(s) seeded.`);
	}

	// Built-in experiences (BE-4): ensure app-owned interactive experiences
	// (Conversation messenger first) exist exactly once. Idempotent — a single
	// entry failing is collected into `skipped` and logged, never crashing init.
	const builtinSeed = await seedBuiltinExperiences(stores);
	if (builtinSeed.skipped.length > 0) {
		console.warn(
			`${tag} Built-in experiences: ${builtinSeed.skipped.length} skipped —`,
			builtinSeed.skipped,
		);
	}
	if (builtinSeed.dismissed.length > 0) {
		console.log(
			`${tag} Built-in experiences dismissed by user (seed skipped): [${builtinSeed.dismissed.join(", ")}].`,
		);
	}
	if (builtinSeed.updated.length > 0) {
		console.log(
			`${tag} Built-in experience sources re-synced to catalog: [${builtinSeed.updated.join(", ")}].`,
		);
	}
	console.log(`${tag} Built-in experiences ensured: [${builtinSeed.seeded.join(", ")}].`);
}

/**
 * The store seed (the default persona, preset set and UI settings) — moved
 * VERBATIM from server-runtime.ts (DS-12's composition wiring pushed that
 * file against its 800-line cap; the seed is the seeding concern's own
 * tail, beside the one-time passes above). A failure here fails the start,
 * exactly as it did at its old place.
 */
export async function ensureStartupSeedData(stores: StoreContainer, tag: string): Promise<void> {
	// Seed
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	console.log(`${tag} Seed data ensured.`);
}
