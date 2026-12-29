/**
 * Copilot profile and per-kind tool-set schemas extracted verbatim from
 * `experience-copilot-schema.ts` to keep that module under the arch-gate line
 * cap. Re-exported from `experience-copilot-schema.ts` so every existing
 * importer path remains unchanged.
 */

import { z } from "zod";

// ─── Copilot profiles (EXPERIENCE_COPILOT_PROFILES_PLAN, CP-1) ────────────────
// A configurable, reusable copilot "personality" (system prompt + skills + tool
// toggles + turn budget), mirroring Co-Author's module system. Unlike a
// co-author module, a copilot profile has NO `description` and NO
// `openingMessage` — the copilot is not a chat-mode and does not greet.

/**
 * Which tools a profile may toggle. A PARTIAL record over exactly the 9
 * toggleable copilot tools (write_buffer, edit_buffer, run_test, run_simulate,
 * suggest_visual_binding, plan, read_plan, todo, ask_user). `todo` was
 * restored as a real key in PM-7 (owner ruling 2026-10-11): it is the
 * session-scoped quick checklist living beside the script-owned plan, and a
 * stored `todo: true` projects to `todo: true` and nothing else (no alias).
 * `read_skill_file` is intentionally ABSENT — it is
 * the always-on, read-only skill-access channel and is never gated by a
 * toolSet (mirroring Co-Author's `coauthorToolSetSchema`, which excludes
 * `read_skill_file` for the same reason). `.strict()` rejects any unknown key
 * — including `read_skill_file` — rather than silently stripping it, so a
 * client typo cannot silently disable/enable the wrong surface.
 */
export const copilotToolSetSchema = z
  .object({
    write_buffer: z.boolean().optional(),
    edit_buffer: z.boolean().optional(),
    run_test: z.boolean().optional(),
    run_simulate: z.boolean().optional(),
    suggest_visual_binding: z.boolean().optional(),
    plan: z.boolean().optional(),
    read_plan: z.boolean().optional(),
    todo: z.boolean().optional(),
    ask_user: z.boolean().optional(),
  })
  .strict();

export type CopilotToolSet = z.infer<typeof copilotToolSetSchema>;

/**
 * Which tools a SCRIPT-kind agent profile may toggle (AGENT_SHELL_PLAN AS-7).
 * A PARTIAL record over exactly the 6 toggleable script-agent tools
 * (write_buffer, edit_buffer, run_script_test, plan, read_plan, ask_user) —
 * the same convention as {@link copilotToolSetSchema}: `read_skill_file` is
 * intentionally absent (always-on, read-only skill channel, never gated), and
 * there is no `todo` (the script kind wires no thread-session checklist).
 * `.strict()` rejects any unknown key — including experience-only keys like
 * `run_test` — so a profile cannot silently carry another kind's tools on the
 * wire; the adapter additionally re-validates against the kind's REGISTERED
 * schema (`copilot_profile_invalid_tool_set`), which stays the enforcement
 * seam for cross-kind sets that pass this union.
 */
export const scriptAgentToolSetSchema = z
  .object({
    write_buffer: z.boolean().optional(),
    edit_buffer: z.boolean().optional(),
    run_script_test: z.boolean().optional(),
    plan: z.boolean().optional(),
    read_plan: z.boolean().optional(),
    ask_user: z.boolean().optional(),
  })
  .strict();

export type ScriptAgentToolSet = z.infer<typeof scriptAgentToolSetSchema>;

/**
 * Every tool a script-agent profile may toggle, in stable definition order.
 * Derived from {@link scriptAgentToolSetSchema} exactly the way
 * {@link COPILOT_TOOL_KEYS} derives from `copilotToolSetSchema` (the wire
 * contract is the single source of truth for toggleable-tool names).
 * `read_skill_file` is intentionally absent (always-on).
 */
export const SCRIPT_AGENT_TOOL_KEYS = Object.keys(
  scriptAgentToolSetSchema.shape,
) as (keyof ScriptAgentToolSet)[];

/**
 * Which tools a `sidechat-ooc` agent profile may toggle (SIDECHAT_PLAN,
 * Wave 1 / SC-5; widened by DIRECTOR_MODE_PLAN DR-4a + DR-4b's owner
 * ruling B, by DIRECTOR_MESSAGE_TOOLS_PLAN DMT-34, and by
 * DIRECTOR_DECK_CALENDAR_PLAN DK-5a). A PARTIAL record
 * over exactly the 13 toggleable sidechat tools (search_context,
 * read_context_item, propose_objective, todo, read_plan,
 * read_message_prompt, propose_plan, propose_tracker_template, ask_user,
 * propose_message_edit, propose_message_variant, request_message_swipe,
 * propose_deck — the three message tools ARE the DIRECTOR_MESSAGE_TOOLS
 * wire names
 * (director-message-tools-schema.ts; raw literals here, the file's
 * convention for every tool-set key))
 * — the same convention as {@link copilotToolSetSchema} and
 * {@link scriptAgentToolSetSchema}: tool sets store only ENABLED keys, so a
 * tool that is not served is simply absent from every set. The keys
 * exist on the wire BEFORE their tools (the TAG-1 pattern: the schema
 * declares the toggleable-tool space, `todo`/`ask_user` landed the same way
 * ahead of their implementations) because the tools arrive in later waves
 * and flip on one by one — until then a stored `true` is inert (the stream
 * serves no tools, `buildTools` returns the empty set). DR-4a added the two
 * DIRECTOR toggles this way; DR-4b turns them on in the `builtin-director`
 * seed and spreads the builder into the stream. `ask_user` (owner ruling
 * 2026-10-27, DIRECTOR_MODE_PLAN DR-4b): the shared factory
 * (`domain/agent/agent-ask-user-tool.ts`) serves it, the director seed
 * enables it, the OOC seed keeps it off. DMT-34's three Director message
 * tools are the TAG-1 exception that proves the pattern: their keys land
 * TOGETHER with their finished implementations (the DMT-21 builder was
 * complete and dormant first; DMT-34 enables the keys and turns the
 * `builtin-director` seed's toggles on in the same unit) — the OOC seed and
 * the kind default keep all three off. DK-5a's `propose_deck` (the
 * story-deck proposal) follows that DMT-34 land-together pattern: the key
 * and its finished implementation land in the same unit, on for the
 * director seed, off for the OOC seed and the kind default. `.strict()`
 * rejects
 * any unknown key — including the other kinds' keys — so a profile cannot
 * silently carry another kind's tools on the wire; the adapter additionally
 * re-validates against the kind's REGISTERED schema
 * (`copilot_profile_invalid_tool_set`).
 */
export const sidechatOocToolSetSchema = z
  .object({
    search_context: z.boolean().optional(),
    read_context_item: z.boolean().optional(),
    propose_objective: z.boolean().optional(),
    todo: z.boolean().optional(),
    read_plan: z.boolean().optional(),
    read_message_prompt: z.boolean().optional(),
    propose_plan: z.boolean().optional(),
    propose_tracker_template: z.boolean().optional(),
    ask_user: z.boolean().optional(),
    propose_message_edit: z.boolean().optional(),
    propose_message_variant: z.boolean().optional(),
    request_message_swipe: z.boolean().optional(),
    propose_deck: z.boolean().optional(),
  })
  .strict();

export type SidechatOocToolSet = z.infer<typeof sidechatOocToolSetSchema>;

/**
 * Every tool a sidechat-ooc profile may toggle, in stable definition order.
 * Derived from {@link sidechatOocToolSetSchema} exactly the way
 * {@link SCRIPT_AGENT_TOOL_KEYS} derives from `scriptAgentToolSetSchema`
 * (the wire contract is the single source of truth for toggleable-tool
 * names — the kind's default set and builtin seed project through this, and
 * Wave 3 flipped each key on by enabling it in the kind's declarative set;
 * DR-4a's two director keys are declared known-but-OFF there until DR-4b's
 * director seed turns them on).
 */
export const SIDECHAT_OOC_TOOL_KEYS = Object.keys(
  sidechatOocToolSetSchema.shape,
) as (keyof SidechatOocToolSet)[];

/**
 * The tool set a copilot/agent profile may carry ACROSS kinds: the experience
 * record, the script record, or the sidechat record (a union — a set valid
 * for any kind passes; a set mixing keys from several kinds, or carrying an
 * unknown key, fails EVERY member and is rejected). Per-kind enforcement (a
 * sidechat profile may not carry experience keys and vice versa) lives with
 * the kind's REGISTERED schema in the profile adapter, which knows the
 * profile's `agentKind`.
 */
export const agentToolSetSchema = z.union([
  copilotToolSetSchema,
  scriptAgentToolSetSchema,
  sidechatOocToolSetSchema,
]);
export type AgentToolSet = CopilotToolSet | ScriptAgentToolSet | SidechatOocToolSet;

/**
 * Every tool a profile may toggle, in stable definition order. Derived from
 * `copilotToolSetSchema` so the wire contract is the single source of truth
 * (the profile editor's toggle list reads this — no parallel hardcoded array
 * to drift out of sync). `read_skill_file` is intentionally absent (always-on).
 */
export const COPILOT_TOOL_KEYS = Object.keys(copilotToolSetSchema.shape) as (keyof CopilotToolSet)[];

/**
 * A resolved copilot profile as served to the client / consumed by the prompt
 * assembler. `basePrompt` is INLINE prompt text (not a file reference): the
 * built-in seed loads its `.md` at resolve time, user profiles store text
 * directly in the DB. `isBuiltIn` marks the read-only "Experience Authoring"
 * seed (users only edit their own copies). Leaner than `CoauthorModule` — no
 * `description`, no `openingMessage`. No `maxSteps`: the tool-loop bound was
 * removed by user decision (TAG-4 → TAG-10) — the loop runs unbounded to
 * `COPILOT_TOOL_LOOP_CEILING`, and the DB `copilot_profiles.max_steps` column
 * was dropped in TAG-4b. No `skillIds` either (PM-8, owner ruling
 * 2026-10-12): the skill catalog is UNGATED like Co-Author's — the catalog
 * carries only id + one-line description (progressive disclosure), so listing
 * every scanned skill is free; profiles are `basePrompt` + `toolSet` only.
 * `.strict()` rejects unknown keys — including a retired `skillIds` — so a
 * stale client cannot smuggle the retired field back in.
 */
export const copilotProfileSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    isBuiltIn: z.boolean(),
    basePrompt: z.string().min(1),
    // AS-7: the union of per-kind tool-set records — which keys a profile may
    // toggle depends on its `agentKind` (experience, script, or sidechat-ooc).
    toolSet: agentToolSetSchema,
    // AS-3: owning agent kind ('experience' for every pre-AS-3 profile).
    // Required on the wire profile — the server always emits it (seed and
    // rows alike) so a list consumer can tell kinds apart.
    agentKind: z.string().min(1),
    // DR-7b: provenance — the built-in seed id this USER profile was
    // duplicated from (null/absent = no source; built-in seeds never carry
    // one). Starters-only inheritance (owner split ruling 2026-10-27): a
    // duplicate resolves its SOURCE's starter prompts and nothing else —
    // name/prompt/toolSet are its own snapshots.
    sourceBuiltinId: z.string().min(1).nullable().optional(),
  })
  .strict();

export type CopilotProfile = z.infer<typeof copilotProfileSchema>;

export const copilotProfileListSchema = z.array(copilotProfileSchema);

/**
 * Input for creating a user profile. `id` is assigned by the store; `isBuiltIn`
 * is always `false` for user-created profiles (enforced server-side, never
 * accepted from the client). Leaner than `CoauthorModuleCreate` — no
 * `description`, no `openingMessage`, and no `skillIds` (PM-8: skills are
 * ungated, so there is nothing to pick). `.strict()` rejects unknown keys.
 */
export const copilotProfileCreateSchema = z
  .object({
    name: z.string().min(1),
    basePrompt: z.string().min(1),
    // AS-7: per-kind tool-set records (union) — the adapter validates the set
    // against the OWNING kind's registered schema (sidechat keys: SC-5).
    toolSet: agentToolSetSchema,
    // AS-3: optional with an 'experience' default so the current web client
    // (which sends no kind) keeps creating experience profiles untouched.
    agentKind: z.string().min(1).optional().default("experience"),
    // DR-7b: provenance — the built-in seed id this profile is duplicated
    // from. No default: absent = created from scratch (no source). The
    // server validates it names a built-in seed of the SAME kind (422
    // `copilot_profile_invalid_source_builtin`) — never a foreign kind's
    // built-in, never a user id, never a silent strip.
    sourceBuiltinId: z.string().min(1).optional(),
  })
  .strict();

export type CopilotProfileCreate = z.input<typeof copilotProfileCreateSchema>;

/**
 * Partial update for a user profile. Every field is optional. `agentKind`
 * and `sourceBuiltinId` are OMITTED (not merely optional) — both are
 * immutable after create (`agentKind`: the kind is fixed at create, and a
 * wrong-kind profile is recreated under the right kind, never converted;
 * `sourceBuiltinId`: provenance is recorded once at duplication and can
 * never be re-pointed or cleared) — and the object stays `.strict()`, so a
 * PATCH smuggling either key is rejected with a 400 instead of being
 * silently stripped.
 */
export const copilotProfileUpdateSchema = copilotProfileCreateSchema
  .omit({ agentKind: true, sourceBuiltinId: true })
  .partial();

export type CopilotProfileUpdate = z.infer<typeof copilotProfileUpdateSchema>;

/** Manual list order rewrite (ML-6): one update per user-profile row, applied
 *  in a single transaction. The kind rides the route's `?kind=` param (like
 *  the GET — the order lives within one kind's list). Same shape as
 *  `reorderCoauthorModulesSchema`. */
export const reorderCopilotProfilesSchema = z.object({
  updates: z.array(z.object({
    id: z.string(),
    sortOrder: z.number(),
  })),
});
