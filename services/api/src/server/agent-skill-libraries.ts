/**
 * Every agent kind's skill library, constructed in ONE place. Extracted from
 * server-runtime.ts when the CF-2 leftover-sweep wiring pushed the composition
 * over its 800-line ratchet — the same extraction precedent the boot passes
 * (startup-maintenance.ts) and the one-time data migrations
 * (startup-data-migrations.ts) set; the quartet is one cohesive concern: each
 * agent kind serves and reads its OWN library over its own roots (CTX-S4,
 * CP-5, AS-8d1, SIDECHAT_PLAN SC-5). The construction-order contract travels
 * with this module: the libraries are built BEFORE SessionRuntime so the
 * Co-Author catalog can be injected (CTX-S4), and every built-in root
 * resolves from the asset roots, never the data dir.
 */

import { SkillLibraryService } from "../domain/coauthor/skills/skill-library.js";
import { createCopilotSkillService } from "../domain/interactive/copilot/copilot-skill-service.js";
import { resolveCopilotUserSkillsRoot, resolveExperienceCopilotSkillsRoot } from "../domain/interactive/copilot/experience-copilot-module.js";
import {
	resolveScriptAgentSkillsRoot,
	resolveScriptAgentUserSkillsRoot,
} from "../domain/agent/script-agent/script-agent-module.js";
import {
	resolveSidechatSkillsRoot,
	resolveSidechatUserSkillsRoot,
} from "../domain/agent/kinds/sidechat-ooc-kind.js";
import { resolveBuiltinSkillsRoot, resolveUserSkillsRoot } from "../domain/coauthor/skills/skill-scanner.js";

/** The four libraries the composition wires: the Co-Author library whose
 *  catalog the session runtime injects, plus the copilot, script-agent and
 *  sidechat kinds' own generic services. */
export interface AgentSkillLibraries {
	readonly skillLibraryService: SkillLibraryService;
	readonly copilotSkillService: ReturnType<typeof createCopilotSkillService>;
	readonly scriptSkillService: SkillLibraryService;
	readonly sidechatSkillService: SkillLibraryService;
}

/**
 * Construct the four agent kinds' skill libraries over their own roots.
 * Awaits only the built-in root resolutions (asset reads, never catalog
 * HTTP) — the composition's await pattern is unchanged.
 */
export async function createAgentSkillLibraries(dataDir: string): Promise<AgentSkillLibraries> {
	// Skill library is constructed before SessionRuntime so the catalog can be
	// injected (CTX-S4): the co-author prompt shows a metadata-only catalog
	// and the model reads skill files on demand via read_skill_file.
	const skillLibraryService = new SkillLibraryService(
		resolveUserSkillsRoot(dataDir),
		await resolveBuiltinSkillsRoot(),
	);
	// Copilot skill library (CP-5) — the SAME generic service over the copilot
	// built-in + user roots (isolated from Co-Author character skills).
	const copilotSkillService = createCopilotSkillService(
		resolveCopilotUserSkillsRoot(dataDir),
		await resolveExperienceCopilotSkillsRoot(),
	);
	// Script-agent skill library (AS-8d1) — the SAME generic service over the
	// script-agent roots (<dataDir>/agent-script/skills + the built-in asset
	// root), so each agent kind serves and reads its OWN skill library.
	const scriptSkillService = new SkillLibraryService(
		resolveScriptAgentUserSkillsRoot(dataDir),
		await resolveScriptAgentSkillsRoot(),
	);
	// Sidechat skill library (SIDECHAT_PLAN SC-5) — the same generic service
	// over the sidechat roots (<dataDir>/agent-sidechat/skills + the built-in
	// asset root): the sidechat kind serves its own library, and
	// a skill pinned in a sidechat thread resolves from it, never another
	// kind's roots.
	const sidechatSkillService = new SkillLibraryService(
		resolveSidechatUserSkillsRoot(dataDir),
		await resolveSidechatSkillsRoot(),
	);
	return { skillLibraryService, copilotSkillService, scriptSkillService, sidechatSkillService };
}
