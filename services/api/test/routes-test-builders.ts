/**
 * Typed builders for the route-level suites that stub the whole `RuntimeApi`
 * (Wave B step 6e — TYPE_SAFETY_CAST_DEBT_REPORT).
 *
 * `createApiRouter` decomposes EVERY runtime slice at construction (each
 * route factory stores its slice), so a suite that exercises one route used to
 * satisfy `createApp({ runtime })` with a partial literal erased through
 * `as unknown as RuntimeApi` — the cast hid both which slice was real and the
 * ~36 slices the router construction reads as `undefined`. This builder is the
 * ONE derivation: the suite provides the slice(s) under test (each member
 * checked against the real slice type), and every other slice becomes an inert
 * strict double that throws a labeled miss if a route on these paths ever
 * reaches it.
 *
 * forks: 0 — both pre-6e local lists (dice/experience send-http-error)
 * adopted in step-6 batch 6f; this builder is the only remaining derivation.
 */
import type { RuntimeApi } from "../src/api/contract/runtime-api.js";
import type { DomainErrorPayload } from "../src/shared/errors.js";
import { strictTestDouble, type PartialMembers } from "./strict-test-double.js";

export function makeRuntimeApi(
	provided: PartialMembers<RuntimeApi>,
	label = "RuntimeApi (routes)",
): RuntimeApi {
	const uncalled = <K extends keyof RuntimeApi>(k: K) =>
		strictTestDouble<RuntimeApi[K]>({}, `${label}: ${String(k)} (uncalled seam)`);
	// New runtime slices must fail at compile time, not during unrelated route tests.
	return strictTestDouble<RuntimeApi>(
		{
			userThemes: uncalled("userThemes"),
			chat: uncalled("chat"),
			system: uncalled("system"),
			diagnostics: uncalled("diagnostics"),
			backup: uncalled("backup"),
			storage: uncalled("storage"),
			bootstrap: uncalled("bootstrap"),
			servicePrompts: uncalled("servicePrompts"),
			imagePromptProfiles: uncalled("imagePromptProfiles"),
			character: uncalled("character"),
			persona: uncalled("persona"),
			lorebook: uncalled("lorebook"),
			script: uncalled("script"),
			regex: uncalled("regex"),
			tts: uncalled("tts"),
			stt: uncalled("stt"),
			imageGen: uncalled("imageGen"),
			provider: uncalled("provider"),
			providerOAuth: uncalled("providerOAuth"),
			proxy: uncalled("proxy"),
			preset: uncalled("preset"),
			importExport: uncalled("importExport"),
			asset: uncalled("asset"),
			coauthorSkills: uncalled("coauthorSkills"),
			copilotSkills: uncalled("copilotSkills"),
			aiAssistant: uncalled("aiAssistant"),
			settings: uncalled("settings"),
			mobileAccess: uncalled("mobileAccess"),
			insights: uncalled("insights"),
			dice: uncalled("dice"),
			experience: uncalled("experience"),
			experienceCopilot: uncalled("experienceCopilot"),
			agentThreadProposals: uncalled("agentThreadProposals"),
			agentFeed: uncalled("agentFeed"),
			sidechatSearch: uncalled("sidechatSearch"),
			copilotProfiles: uncalled("copilotProfiles"),
			agentPlan: uncalled("agentPlan"),
			storyDeck: uncalled("storyDeck"),
			samplerSets: uncalled("samplerSets"),
				formatTemplates: uncalled("formatTemplates"),
				aiInstructionTemplates: uncalled("aiInstructionTemplates"),
				dataDirectory: uncalled("dataDirectory"),
				...provided,
		} satisfies Record<keyof RuntimeApi, unknown>,
		label,
	);
}

/** The DomainError → JSON envelope the shared onError mapping emits
 *  (domainErrorToJson): the wire error body route suites assert on. The
 *  details payload is required here because every structured error these
 *  suites pin carries one (the asserts read it); `kind`/`message` mirror
 *  {@link DomainErrorPayload} at its wire fidelity.
 *  fork note: replaces the per-file HttpErrorBody locals (3 sites, 2026-11-11). */
export type HttpErrorBody = { error: DomainErrorPayload & { details: Record<string, unknown> } };
