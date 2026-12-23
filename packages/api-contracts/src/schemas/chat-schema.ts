import { brandId, type MessageVariantId } from "@vibe-tavern/domain";
import { z } from "zod";
import { agentReviewSnapshotSchema } from "./agent-review-snapshot.js";
import { updateLoreEntrySchema, updateLorebookMetaSchema } from "./lorebook-schema.js";
import { storyCardCommitSchema } from "./story-deck-schema.js";
import { trackerTemplateSchema } from "./tracker-template-schema.js";

/** The settings the lore review renders for a lorebook. */
export const LOREBOOK_REVIEW_SETTING_FIELDS = [
  "enabled", "scanDepth", "tokenBudget", "tokenBudgetPercent", "tokenBudgetCap",
  "recursiveScanning", "useGroupScoring", "caseSensitive", "matchWholeWords",
  "maxRecursionSteps", "includeNames", "minActivations", "minActivationsDepthMax",
  "overflowAlert", "characterStrategy",
] as const;
export type LorebookReviewSettingField = (typeof LOREBOOK_REVIEW_SETTING_FIELDS)[number];

/** The settings the lore review renders for a lore entry. */
export const LORE_ENTRY_REVIEW_SETTING_FIELDS = [
  "constant", "position", "depth", "logic", "enabled", "priority", "probability",
  "ignoreBudget", "role", "groupName", "groupWeight", "prioritizeInclusion",
  "useGroupScoring", "excludeRecursion", "preventRecursion", "delayUntilRecursion",
  "recursionLevel", "scanDepthOverride", "caseSensitive", "matchWholeWords",
  "caseFormsKeys", "characterFilter", "characterFilterExclude", "matchSources",
  "stickyWindow", "cooldownWindow", "minChatMessages",
] as const;
export type LoreEntryReviewSettingField = (typeof LORE_ENTRY_REVIEW_SETTING_FIELDS)[number];

export const loreReviewSettingChangeSchema = z.object({
  oldValue: z.unknown(),
  newValue: z.unknown(),
});
export type LoreReviewSettingChange = z.infer<typeof loreReviewSettingChangeSchema>;

export const createChatSchema = z.object({
  characterId: z.string(),
  /** Chat mode. Omit for the default 'rp'. Allowed values mirror CHAT_MODE. */
  mode: z.enum(["rp", "coauthor", "novel", "group"]).optional(),
});

export const cloneChatSchema = z.object({});

export const attachmentSchema = z.object({
  /** Stable attachment id — correlates vision descriptions back to specific attachments. */
  id: z.string().min(1),
  assetId: z.string().min(1),
  type: z.enum(["image", "file", "video", "audio"]),
  name: z.string().max(255),
  mimeType: z.string().max(100),
  sizeBytes: z.number().int().positive().max(50_000_000),
  /** Audio-only (STT_PLAN ST-6): intent discriminator. Absent = "voice"
  *  (the domain contract — only `voice` notes are transcribed and
  *  prompt-visible; music/ambient are playback-only). */
  purpose: z.enum(["voice", "music", "ambient"]).optional(),
  /** Audio-only (STT_PLAN ST-6): clip length in ms for the bubble UI. */
  durationMs: z.number().int().nonnegative().optional(),
  /** Text files only: server-computed token count from the upload response,
   *  echoed back on send. `summaryTokenCount` / `includeInPrompt` are written
   *  by the server and are deliberately not accepted here. */
  tokenCount: z.number().int().nonnegative().optional(),
});

export const sendMessageSchema = z.object({
  content: z.string(),
  attachments: z.array(attachmentSchema).max(5).optional(),
  /**
   * DICE-B10: optional Dice commit intent. Omitted ⇒ no-Dice send behavior
   * (byte-for-byte current path). When present, `diceMode` selects the active
   * lane and `pendingRevision` is the client's last-seen active-lane revision;
   * a stale value fails the whole user-turn commit before the message row
   * persists. Both fields are required together (a half-spec is rejected) and
   * never carry raw rolls or client-selected keys.
   */
  diceMode: z.enum(["normal", "immersive"]).optional(),
  pendingRevision: z.number().int().nonnegative().optional(),
  /**
   * IR-51: optional experience (interactive-runtime) attachment commit intent.
   * Omitted ⇒ no-experience send behavior. When present, the three fields are
   * ALL required together and carry ONLY identifiers the server already stored —
   * the attachment id, the queue revision, and the session revision the client
   * last saw on that queued row. They NEVER carry raw transcript/events/state:
   * the frozen report/transcript + hidden checkpoint already live server-side
   * (queued by the experience service); the send merely binds that pre-existing
   * row to the new user message atomically. A stale queue/session revision
   * (someone queued a newer report, or the row was replaced) fails the whole
   * user-turn commit before the message row persists, exactly like a stale
   * Dice revision. See sendMessageSchema refine below.
   */
  experienceAttachmentId: z.string().min(1).optional(),
  experienceQueueRevision: z.number().int().nonnegative().optional(),
  experienceSessionRevision: z.number().int().nonnegative().optional(),
  /**
   * Wave 5 (DK-20a): optional Story Deck staged-cards commit intent. Omitted
   * leaves send behavior byte-for-byte unchanged. When present, `stagedRevision`
   * binds the branch's server-stored staged cards atomically to the new user
   * message (consuming staged event cards from the branch event deck while
   * retaining Tarot cards); a stale revision fails before the message persists.
   */
  storyCardCommit: storyCardCommitSchema.optional(),
  /**
   * LS-4b (per-send prefill strip): a ONE-SHOT prefill override for THIS send.
   * When present it replaces the preset's `prefill` for this turn only — the
   * orchestrator threads it to the executor in place of the assembled prompt's
   * prefill, and the preset value stays untouched. Absent ⇒ the preset
   * prefill cascade behaves byte-for-byte as before. The backend still honors
   * the protocol's `capabilities.prefill` gate (no push on non-capable
   * providers), so this field is inert where prefill is unsupported.
   */
  prefill: z.string().min(1).optional(),
  coauthorEditorState: z.object({
    card: z.object({
      name: z.string(),
      body: z.string(),
      greetings: z.array(z.string()),
      cardClean: z.boolean(),
    }),
    review: agentReviewSnapshotSchema,
  }).optional(),
}).refine(
  (data) => (data.diceMode === undefined) === (data.pendingRevision === undefined),
  { message: "diceMode and pendingRevision must both be present or both absent" },
).refine(
  // IR-51: the three experience fields are all-or-none. A half-spec is rejected
  // so a client can never accidentally bind a partial/ambiguous attachment.
  (data) => {
    const present = [
      data.experienceAttachmentId,
      data.experienceQueueRevision,
      data.experienceSessionRevision,
    ].map((v) => v !== undefined);
    return present.every((v) => v === present[0]);
  },
  { message: "experienceAttachmentId, experienceQueueRevision, and experienceSessionRevision must all be present or all absent" },
);
export type CoauthorEditorState = NonNullable<z.infer<typeof sendMessageSchema>["coauthorEditorState"]>;

const messageVariantIdSchema = z.string().min(1).transform((value) => brandId<MessageVariantId>(value));

export const editMessageSchema = z.object({
  content: z.string().optional().default(""),
  expectedVariantId: messageVariantIdSchema.optional(),
});

/** TPE-1 (AN-1): set (or clear) the per-variant TTS narration annotation.
 *  `text` null / empty / whitespace → annotation cleared. Cap mirrors a
 *  generous message length so an annotated copy always fits. */
export const setVariantTtsAnnotationSchema = z.object({
  text: z.string().max(100_000).nullable(),
});

export const createMessageVariantSchema = z.object({
  content: z.string().min(1),
  sourceVariantIds: z.array(messageVariantIdSchema).min(2),
  modelId: z.string().optional(),
  promptPresetId: z.string().optional(),
  finishReason: z.string().optional(),
});

export const renameChatSchema = z.object({
  title: z.string(),
});

export const setGreetingIndexSchema = z.object({
  greetingIndex: z.number().int().min(0),
});

export const updateDynamicPromptSchema = z.object({
  content: z.string(),
});

/** CE-C1: replace the co-author chat's pinned Level-1 context entities
 *  (right-panel picker). Wholesale replace — empty array clears the context.
 *  Each link is a typed target (character/persona/lorebook/script). Generalizes
 *  the CA-13 lorebook-id-only list; the DB column retains its legacy
 *  `coauthor_lorebook_ids_json` SQL name with the new typed payload. */
export const coauthorContextLinkSchema = z.object({
  targetType: z.enum(["character", "persona", "lorebook", "script"]),
  targetId: z.string(),
});
export type CoauthorContextLinkInput = z.infer<typeof coauthorContextLinkSchema>;

export const setCoauthorContextLinksSchema = z.object({
  links: z.array(coauthorContextLinkSchema),
});

export const renameBranchSchema = z.object({
  label: z.string().min(1),
});

// ─── Wave 4: proposal-only lore authoring (CTX-L1) ───────────────────────────
// Lore tools are PROPOSAL-ONLY: tool execution allocates stable draft IDs and
// mutates ONLY a request-local LoreDraftState (no LorebookStore, no SQLite).
// Apply is the sole persistence boundary; Cancel leaves the DB unchanged. The
// contract below is the cumulative bundle that every successful lore mutation
// returns in full, so last-proposal aggregation can never discard earlier
// entries or fields. Since COAUTHOR_LORE_FULL_SETTINGS (steps 2–3) the draft
// shapes carry EVERY settings field the lorebook API contracts define
// (optional — absent = not set by the co-author; Apply fills the store's
// create defaults), and `lore-entity-lookup` fills them all for imported
// (edit) nodes so the Co-Author edits from the full current state.

/**
 * A draft lorebook proposed by a lore tool. Stable `id` is allocated in the
 * request-local closure and becomes the DB primary key at Apply (CTX-L2
 * upsert-with-id). `scopeType` mirrors {@link LoreScopeType}; default
 * "character" (the co-author edits a character card's lore).
 */
export const coauthorDraftLorebookSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  scopeType: z.enum(["global", "entity", "chat"]),
  enabled: z.boolean(),
  /** Activation: how many recent messages to scan for key matches (CE-A1). Optional — the draft engine fills `LOREBOOK_DEFAULTS`; Apply honors the co-author's choice. */
  scanDepth: z.number().int().optional(),
  /** Activation: max tokens the lorebook may inject per turn (CE-A1). */
  tokenBudget: z.number().int().optional(),
  /** Activation: whether a key match can recurse into matched entries' keys (CE-A1). */
  recursiveScanning: z.boolean().optional(),
  // COAUTHOR_LORE_FULL_SETTINGS steps 2–3: the remaining book-level settings
  // are the lorebook API's own contract fields (updateLorebookMetaSchema),
  // spread — not re-declared — so a contract field added later flows through
  // automatically (the omit lists only the base fields declared above). All
  // optional: absent = the co-author did not set it; Apply fills the store's
  // create defaults, and an imported (edit) node carries the full current
  // state via lore-entity-lookup.
  ...updateLorebookMetaSchema.omit({
    name: true,
    description: true,
    scopeType: true,
    enabled: true,
    scanDepth: true,
    tokenBudget: true,
    recursiveScanning: true,
  }).shape,
  /**
   * CE-B1: whether this node is a NEW creation (INSERT) or an EDIT of an
   * existing persisted entity (UPDATE via Apply's upsert). Omitted / "create"
   * = a new lorebook proposed this turn; "edit" = a co-author-created
   * lorebook being modified (the `id` is its real DB primary key). Apply
   * upserts either way (it does not branch on mode); the marker is consumed
   * by the review UI to badge new-vs-edit. Set by the draft engine.
   */
  mode: z.enum(["create", "edit"]).optional(),
  /**
   * Review-only metadata derived by LoreDraftState from the imported persisted
   * state and subsequent patches. Apply ignores it; the UI renders this
   * authoritative change set rather than attempting a second derivation.
   */
  settingChanges: z.record(z.string(), loreReviewSettingChangeSchema).optional(),
  /**
   * Field-baseline Apply (owner decision 2026-12-23): for an imported (edit)
   * node — the fields the co-author changed after the node was imported, each
   * carrying the value it had at import. Derived by LoreDraftState.snapshot()
   * (an untouched import carries `{}`). Apply writes ONLY these fields — a
   * merge's or an editor's changes to the other fields survive — and refuses
   * (HTTP 422, `lore_draft_conflict`) when one and the same field changed on
   * both sides. Absent = a node the co-author created: Apply writes every
   * defined field, exactly as before this decision.
   */
  fieldBaselines: z.record(z.string(), z.unknown()).optional(),
});
export type CoauthorDraftLorebook = z.infer<typeof coauthorDraftLorebookSchema>;

/**
 * A draft lore entry proposed by a lore tool. `lorebookId` is the parent
 * reference — it MUST resolve to a lorebook id present in the same bundle
 * (validated before the snapshot advances; a missing parent is rejected and
 * leaves all prior draft state intact). `keys` are activation triggers;
 * `constant`/`position`/`depth` are the activation fields a co-author sets.
 */
export const coauthorDraftLoreEntrySchema = z.object({
  id: z.string(),
  lorebookId: z.string(),
  title: z.string(),
  content: z.string(),
  keys: z.array(z.string()),
  secondaryKeys: z.array(z.string()),
  /** Constant entries activate every turn regardless of key match. */
  constant: z.boolean(),
  /** Where the entry injects (mirrors LoreEntryPosition, string form). */
  position: z.string(),
  depth: z.number().int(),
  /** CE-A2: activation logic / match mode (ST selective_logic via domain LORE_LOGIC; default "and_any"). Optional — the draft engine fills the default; Apply honors the co-author's choice. */
  logic: z.string().optional(),
  enabled: z.boolean(),
  /**
   * CE-B2: parent-reference provenance. Omitted = the parent lorebook MUST be
   * present in this proposal bundle (normal create flow). "persisted" = the
   * parent was verified via LoreEntityLookup and intentionally lives only in
   * the DB (edit_lore_entry / add_lore_entry across turns). Apply + review may
   * therefore accept/render the entry without a parent node in the bundle.
   */
  parentMode: z.literal("persisted").optional(),
  // COAUTHOR_LORE_FULL_SETTINGS steps 2–3: every entry-level setting the
  // lorebook API's own contract defines (updateLoreEntrySchema), spread — not
  // re-declared — so a contract field added later flows through automatically
  // (the omit lists only the base fields declared below plus the excluded
  // content-path trio and `order`, an ST wire alias of `priority` the store
  // has no column for and the API PATCH path silently drops). All optional:
  // absent = not set by the co-author (Apply fills store defaults); an
  // imported (edit) node carries the full current state via
  // lore-entity-lookup.
  ...updateLoreEntrySchema.omit({
    content: true,
    keys: true,
    secondaryKeys: true,
    order: true,
    title: true,
    logic: true,
    position: true,
    depth: true,
    constant: true,
    enabled: true,
  }).shape,
  /**
   * CE-B1: whether this node is a NEW creation (INSERT) or an EDIT of an
   * existing persisted entry (UPDATE via Apply's upsert). Omitted / "create"
   * = a new entry proposed this turn; "edit" = a co-author-created entry
   * being modified (the `id` is its real DB primary key). Apply upserts
   * either way; the marker badges the review UI's new-vs-edit distinction.
   */
  mode: z.enum(["create", "edit"]).optional(),
  /** See CoauthorDraftLorebook.settingChanges. */
  settingChanges: z.record(z.string(), loreReviewSettingChangeSchema).optional(),
  /** See CoauthorDraftLorebook.fieldBaselines — the same field-baseline Apply contract on an entry node. */
  fieldBaselines: z.record(z.string(), z.unknown()).optional(),
});
export type CoauthorDraftLoreEntry = z.infer<typeof coauthorDraftLoreEntrySchema>;

/**
 * The complete cumulative lore draft — every lorebook and entry proposed in
 * the turn so far. Returned IN FULL by every successful lore mutation so the
 * frontend always aggregates the latest complete graph (never a delta that
 * could drop earlier entries). This is the `bundle` payload of
 * {@link coauthorLoreBundleOutputSchema} and of the loreBundle Apply field.
 */
export const coauthorLoreBundleSchema = z.object({
  /**
   * Monotonic request-local draft revision. Every new lore-tool snapshot carries
   * it so consumers can select the newest cumulative graph even when parallel
   * delegate calls complete out of tool-call order. Optional for historical
   * persisted tool-result rows that predate this field.
   */
  revision: z.number().int().min(0).optional(),
  lorebooks: z.array(coauthorDraftLorebookSchema),
  entries: z.array(coauthorDraftLoreEntrySchema),
});
export type CoauthorLoreBundle = z.infer<typeof coauthorLoreBundleSchema>;

/**
 * The `output` payload of a `lore_bundle` `tool-result` SSE event (CTX-L1).
 * A PROPOSAL (unlike `coauthorSkillReadOutputSchema` which is a non-proposal
 * read): the frontend aggregates the latest bundle per turn and renders it as
 * a structured review surface (CTX-L3). `target` is the literal
 * `"lore_bundle"` so aggregation can route it distinctly from profile/greeting
 * proposals. The backend canonical definition lives in `lore-draft-state.ts` /
 * `coauthor-tools.ts`; this schema is the single source of truth for the wire
 * shape.
 */
export const coauthorLoreBundleOutputSchema = z.object({
  target: z.literal("lore_bundle"),
  bundle: coauthorLoreBundleSchema,
  summary: z.string(),
});
export type CoauthorLoreBundleOutput = z.infer<typeof coauthorLoreBundleOutputSchema>;

/**
 * The card's fields as the co-author's tools saw them at the START of the turn
 * (field-baseline Apply, owner decision 2026-12-23 — the same rule the lore
 * draft's `fieldBaselines` follows): the card the proposal was written against
 * — the working document when the editor's buffer is clean or absent, the
 * saved card while the buffer is dirty (unsaved edits are part of what Apply
 * writes, never a change behind its back) — each worded field as a digest of
 * its canonical value, computed server-side once per turn and attached to
 * every proposal-carrying tool result. The client keeps the digests with the
 * proposal and sends them back on Apply. Apply writes ONLY the fields the
 * proposal changed (a merge's or another editor's changes to the other fields
 * survive by themselves) and refuses the whole Apply with 422
 * `card_draft_conflict` when ONE AND THE SAME field changed on both sides.
 * Absent = the request is written exactly as before this decision (a proposal
 * from a build that predates it).
 */
export const coauthorCardBaselineSchema = z.object({
  /** Card field → the digest of its value, keyed by the projection's own field names. */
  profile: z.record(z.string(), z.string()),
  /** One digest per greeting slot, in order: slot 0 is the first message, 1+ the alternate greetings. */
  greetings: z.array(z.string()),
  /** The digest of the card's normalized tracker template at the start of the turn; null = the card had none. */
  trackerTemplate: z.string().nullable(),
});
export type CoauthorCardBaseline = z.infer<typeof coauthorCardBaselineSchema>;

/**
 * One card field changed on BOTH sides — a row of the 422
 * `card_draft_conflict` refusal's `conflicts`. `field` is the card field's
 * name as the projection words it (`description` is the PERSONALITY section,
 * `mesExample` the EXAMPLES section; the profile-authored extension keys carry
 * their extension names, `creator` / `character_version`); a greeting conflict
 * names `firstMessage`, or `alternateGreetings` with the tools' own 1-based
 * index of the alternate greeting.
 */
export interface CoauthorCardDraftConflict {
  field: string;
  index?: number;
}

/**
 * Co-Author Apply request (CA-7). The frontend aggregates `CoauthorToolOutput[]`
 * from a co-author turn into this canonical proposed state; the backend never
 * sees AI SDK tool shapes, only the canonical character fields it knows how to
 * persist. All fields optional — partial applies are valid (e.g. greetings-only
 * when the model only touched greetings, no `profileMd`).
 */
export const coauthorApplySchema = z.object({
  /** Full canonical `profile.md` document (frontmatter + H1 sections). */
  profileMd: z.string().optional(),
  /** Replacement for `firstMessage` (greeting index 0). */
  firstMessage: z.string().optional(),
  /** Full replacement array for `alternateGreetings` (indices 1..N). */
  alternateGreetings: z.array(z.string()).optional(),
  /**
   * CTX-L2 (Wave 4): the accepted cumulative lore draft (lorebooks + entries
   * with preallocated stable ids). Apply is the sole persistence boundary for
   * lore proposals — tool execution only mutates a request-local draft; this
   * field carries the user-accepted graph to be written idempotently.
   */
  loreBundle: coauthorLoreBundleSchema.optional(),
  /**
   * CT-7a: the accepted tracker-template proposal (the tool-normalized echo
   * of a `set_tracker_template` call). Apply writes it through the domain
   * `withTrackerTemplate` helper inside the same `character.update` call as
   * the profile merge — every other `extensions` key is preserved. Omitted =
   * the character's template is left untouched.
   */
  trackerTemplate: trackerTemplateSchema.optional(),
  /**
   * Field-baseline Apply (owner decision 2026-12-23): the digests of the card
   * the proposal was written against — the working document when the editor's
   * buffer is clean or absent, the saved card while the buffer is dirty — see
   * {@link coauthorCardBaselineSchema}. With it, Apply writes only the fields
   * the proposal changed and refuses (`card_draft_conflict`) when one and the
   * same field changed on both sides. Absent = written exactly as before this
   * decision (a proposal from a build that predates it).
   */
  cardBaseline: coauthorCardBaselineSchema.optional(),
});

export type CoauthorApplyRequest = z.infer<typeof coauthorApplySchema>;

/**
 * Where a co-author proposed edit lands. Drives which frontend surface shows
 * the diff (the profile body vs a greeting slot).
 */
export const coauthorTargetSchema = z.enum(["profile", "greeting"]);
export type CoauthorTarget = z.infer<typeof coauthorTargetSchema>;

/**
 * The `output` payload of a co-author `tool-result` SSE event (CA-6/CA-9). The
 * backend tool `execute()` returns this shape; it crosses the wire verbatim as
 * the `output` field of the `tool-result` event. The frontend renders it as a
 * collapsible activity card (summary label + mini-diff) and aggregates the
 * turn's outputs into a {@link CoauthorApplyRequest} on Apply (CA-11). The
 * backend canonical definition lives in `services/api/.../coauthor-tools.ts`
 * and imports this type — single source of truth for the wire shape.
 */
export const coauthorToolOutputSchema = z.object({
  target: coauthorTargetSchema,
  greetingIndex: z.number().int().min(0).optional(),
  isAdd: z.boolean().optional(),
  proposed: z.string(),
  summary: z.string(),
  /**
   * Field-baseline Apply (owner decision 2026-12-23): the digests of the card
   * the proposal was written against — the working document when the editor's
   * buffer is clean or absent, the saved card while the buffer is dirty — see
   * {@link coauthorCardBaselineSchema}. The SAME object rides every
   * proposal-carrying result of one turn; the client keeps it with the proposal
   * and sends it back in the Apply request's `cardBaseline`, where Apply writes
   * only the fields the proposal changed and refuses a field changed on both
   * sides. Optional: tools built without a baseline (a caller that predates the
   * decision) answer exactly what they answered before.
   */
  cardBaseline: coauthorCardBaselineSchema.optional(),
});
export type CoauthorToolOutput = z.infer<typeof coauthorToolOutputSchema>;

/**
 * The `output` payload of a `set_tracker_template` `tool-result` SSE event
 * (CT-7a). A PROPOSAL, like {@link coauthorToolOutputSchema} /
 * {@link coauthorLoreBundleOutputSchema} — but its proposed document is a
 * structured object (the domain `TrackerTemplate`), not a string, so it does
 * not reuse the `target`/`proposed` string shape. Carries no `target`: the
 * frontend routes it by tool name, and aggregation follows «the LAST
 * `set_tracker_template` wins» (mirroring `lore_bundle`). The backend tool
 * (`coauthor-tools.ts`) normalizes via the domain `normalizeTrackerTemplate`
 * and echoes the canonical template — this schema is the single source of
 * truth for the wire shape.
 */
export const coauthorTrackerTemplateOutputSchema = z.object({
  trackerTemplate: trackerTemplateSchema,
  summary: z.string(),
  /**
   * Field-baseline Apply (owner decision 2026-12-23): the digests of the card
   * the proposal was written against — the working document when the editor's
   * buffer is clean or absent, the saved card while the buffer is dirty — see
   * {@link coauthorCardBaselineSchema}. The SAME object rides every
   * proposal-carrying result of one turn; the client keeps it with the proposal
   * and sends it back in the Apply request's `cardBaseline`, where Apply writes
   * only the fields the proposal changed and refuses a field changed on both
   * sides. Optional: tools built without a baseline (a caller that predates the
   * decision) answer exactly what they answered before.
   */
  cardBaseline: coauthorCardBaselineSchema.optional(),
});
export type CoauthorTrackerTemplateOutput = z.infer<typeof coauthorTrackerTemplateOutputSchema>;

/**
 * The `output` payload of a `read_skill_file` `tool-result` SSE event (CTX-S4).
 * A read is NOT a proposal — it carries no `target`/`proposed`, so it never
 * enters proposal aggregation (CTX-S6); it is shown only as glanceable tool
 * activity (the file path the model read). The backend sandboxed reader
 * (`skill-read-tool.ts`) returns this shape; it crosses the wire verbatim as
 * the `tool-result` event's `output` and is persisted as the `role:"tool"`
 * row's JSON content. `content` is intentionally NOT surfaced in the activity
 * card (it can be large) — only `path` is rendered.
 */
export const coauthorSkillReadOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});
export type CoauthorSkillReadOutput = z.infer<typeof coauthorSkillReadOutputSchema>;

/**
 * One `search_context` result row (CE-D2). Compact locator metadata only — no
 * entity body (the model fetches full content separately via
 * `read_context_item`, or `read_skill_file` for type "skill"). The backend
 * canonical shape is `ContextSearchToolResult`
 * (`services/api/src/domain/context/context-search-service.ts`); this schema is
 * the single source of truth for the wire/persisted JSON shape.
 */
export const contextSearchResultItemSchema = z.object({
  type: z.string(),
  id: z.string(),
  title: z.string(),
  scope: z.string(),
  ownerId: z.string().nullable(),
  parentId: z.string().nullable(),
  meta: z.record(z.string(), z.string().nullable()),
  matchKind: z.string(),
});
export type ContextSearchResultItem = z.infer<typeof contextSearchResultItemSchema>;

/**
 * The `output` payload of a `search_context` `tool-result` SSE event (CE-D2).
 * A search is NOT a proposal — it carries no `target`/`proposed`, never enters
 * proposal aggregation and is never persisted as a draft; it renders as a
 * glanceable search card (query + result count + located item titles). The
 * backend tool returns at most `DEFAULT_SEARCH_LIMIT` (8) rows, so carrying
 * the full array in an activity stays small.
 */
export const coauthorSearchOutputSchema = z.object({
  results: z.array(contextSearchResultItemSchema),
});
export type CoauthorSearchOutput = z.infer<typeof coauthorSearchOutputSchema>;

/**
 * The `output` payload of a `read_context_item` `tool-result` SSE event
 * (CE-D2). A read, like {@link coauthorSkillReadOutputSchema} — NOT a
 * proposal. `content` is intentionally NOT carried into the activity card
 * (it can be large); only the item's type + title are rendered as the card
 * label. The backend canonical shape is `ContextSearchReadResult`.
 */
export const coauthorContextReadOutputSchema = z.object({
  type: z.string(),
  id: z.string(),
  title: z.string(),
  content: z.string(),
});
export type CoauthorContextReadOutput = z.infer<typeof coauthorContextReadOutputSchema>;

/**
 * Metadata-only catalog entry for a Co-Author skill (CTX-S3 / CTX-S7). One row
 * per discovered skill directory (built-in or user); a user skill shadows a
 * same-id built-in. Deliberately carries NO file body (the manifest text is
 * fetched on demand by the model via `read_skill_file`) and NO absolute
 * filesystem path — only the portable root-relative manifest path crosses the
 * wire. This is the shared wire contract consumed by both the skill-library
 * HTTP routes and the frontend skill manager / module-editor skill picker.
 */
export const skillCatalogEntrySchema = z.object({
  /** Stable skill id = the skill directory name. */
  id: z.string(),
  /** Where the winning copy lives: a user skill shadows a same-id built-in. */
  source: z.enum(["builtin", "user"]),
  name: z.string(),
  description: z.string(),
  /** Path to `SKILL.md` relative to its root (`<id>/SKILL.md`) — portable. */
  manifestPath: z.string(),
  /** True when a user skill with this id shadows a built-in (user precedence). */
  shadowsBuiltin: z.boolean(),
});
export type SkillCatalogEntryDto = z.infer<typeof skillCatalogEntrySchema>;

/** A malformed-manifest notice surfaced with the skill id (no absolute path). */
export const skillCatalogErrorSchema = z.object({
  source: z.enum(["builtin", "user"]),
  id: z.string(),
  reason: z.string(),
});
export type SkillCatalogError = z.infer<typeof skillCatalogErrorSchema>;

/** Merged metadata-only catalog: built-in + user skills (user precedence). */
export const skillCatalogSchema = z.object({
  entries: z.array(skillCatalogEntrySchema),
  errors: z.array(skillCatalogErrorSchema),
});
export type SkillCatalog = z.infer<typeof skillCatalogSchema>;

/** Result of an atomic skill-tree import (CTX-S2). */
export const skillImportResultSchema = z.object({
  /** Top-level directories that contain a SKILL.md after the import (the skills). */
  importedSkillIds: z.array(z.string()),
  /** Every top-level directory written, including non-skill siblings. */
  importedTopLevelDirs: z.array(z.string()),
});
export type SkillImportResult = z.infer<typeof skillImportResultSchema>;

/**
 * Full content view of one skill (AGENT_SHELL_POLISH, AP-21) — the payload of
 * `GET .../skills/:id/content` on BOTH the copilot (per kind) and Co-Author
 * skill routes. The manifest crosses the wire three ways: `content` is the
 * RAW manifest file (frontmatter included); `body` is the same text with the
 * frontmatter block stripped (the skill editor's text view); `files` are the
 * skill folder's POSIX-style relative file paths (the technical-details list)
 * with the manifest itself EXCLUDED — it is already surfaced as
 * `content`/`body`. The read goes through the sandboxed `readSkillFile` (user
 * shadow first), so no absolute filesystem path crosses the wire.
 */
export const skillContentSchema = z.object({
  /** Stable skill id = the skill directory name. */
  id: z.string(),
  /** Root-relative manifest path that was read (`<id>/SKILL.md`) — portable. */
  path: z.string(),
  /** Raw manifest text, YAML frontmatter included. */
  content: z.string(),
  /** The manifest text WITHOUT its frontmatter block. */
  body: z.string(),
  /** Relative file paths inside the skill folder (manifest excluded), sorted. */
  files: z.array(z.string()),
});
export type SkillContentDto = z.infer<typeof skillContentSchema>;

/**
 * Request body of the skill save operation (AGENT_SHELL_POLISH, AP-23a) — the
 * payload of `POST .../skills` (create) and `PUT .../skills/:id` (update) on
 * BOTH the copilot (per kind) and Co-Author skill routes. `name` and
 * `description` become the manifest frontmatter (a create starts from that
 * minimal manifest; an update rebuilds the EXISTING frontmatter with these two
 * keys replaced, every other key kept); `body` is the skill text below the
 * frontmatter fence. The response is the fresh `SkillCatalogEntryDto`.
 */
export const skillSaveSchema = z.object({
  /** Skill display name — the manifest `name`; on create also the source of the generated folder id. */
  name: z.string().min(1),
  /** One-line description — the manifest `description`. */
  description: z.string(),
  /** The skill text below the frontmatter fence (the editor's document). */
  body: z.string(),
});
export type SkillSaveDto = z.infer<typeof skillSaveSchema>;

/**
 * Manual skill-catalog list-order rewrite (ML-7): the position updates for ONE
 * skill library's ids — the payload of `PATCH .../skills/reorder` on BOTH the
 * copilot (per kind, `?kind=`) and Co-Author skill routes. Skills are folders
 * on disk with no DB row of their own, so the order lives in a dedicated
 * table keyed by (library, skill id); the response is the refreshed `SkillCatalog`
 * envelope (known ids in stored positions, ids the table does not know last,
 * alphabetically). Same shape as `reorderCoauthorModulesSchema` /
 * `reorderCopilotProfilesSchema`.
 */
export const reorderSkillsSchema = z.object({
  updates: z.array(z.object({
    /** Skill id — the skill's directory name (the catalog id). */
    id: z.string(),
    sortOrder: z.number(),
  })),
});

/**
 * One exact SEARCH/REPLACE edit applied to a single prose section body. Used by
 * the per-section `edit_*` tools (edit_personality / edit_scenario /
 * edit_examples) and by the frontend operation-card renderer (Wave 6), so the
 * tool definition and the rendered preview agree on the input shape.
 *
 * Semantics (enforced in the backend `execute()`, not by Zod, so rejections
 * surface as actionable tool-errors the model can self-correct from):
 *  - `search` must be non-empty and match EXACTLY ONCE in the current scoped
 *    section body (literal, not regex; case-sensitive).
 *  - `replace` may be empty (deletion) but must differ from `search` (no-op
 *    rejected).
 */
export const coauthorEditItemSchema = z.object({
  search: z
    .string()
    .describe("Exact literal text to find in the current section body. Must occur exactly once; add surrounding context to disambiguate."),
  replace: z
    .string()
    .describe("The replacement text. May be empty to delete the match. Must differ from `search`."),
});
export type CoauthorEditItem = z.infer<typeof coauthorEditItemSchema>;

/**
 * Input for a per-section exact-edit tool. `edits` is applied in array order to
 * the section's CURRENT (cumulative within the turn) body; a batch commits
 * atomically (any failed item rejects the whole batch and changes nothing).
 */
export const coauthorSectionEditInputSchema = z.object({
  edits: z
    .array(coauthorEditItemSchema)
    .describe("Ordered exact SEARCH/REPLACE edits applied to this section's body in array order. Non-empty."),
  summary: z
    .string()
    .max(200)
    .describe("One-line description of what this edit changes, shown above the Apply button."),
});
export type CoauthorSectionEditInput = z.infer<typeof coauthorSectionEditInputSchema>;

/**
 * Input for a per-section whole-write tool (write_personality / write_scenario /
 * write_examples). `content` replaces the ENTIRE body of one section — the
 * correct operation for populating an empty section or an intentional
 * whole-section rewrite. Non-empty (whitespace-only rejected in `execute()`).
 */
export const coauthorSectionWriteInputSchema = z.object({
  content: z
    .string()
    .describe("The full proposed body for this one section (do NOT include the heading)."),
  summary: z
    .string()
    .max(200)
    .describe("One-line description of what this write changes, shown above the Apply button."),
});
export type CoauthorSectionWriteInput = z.infer<typeof coauthorSectionWriteInputSchema>;

/**
 * A backend-applied correction during Co-Author Apply (CA-7 R3). Returned to the
 * frontend so the user is notified (not silently masked) when the model's
 * proposal would have lost data — e.g. an empty `name` restored from the
 * current character. Shared DTO (backend response element + frontend toast).
 */
export const coauthorCorrectionSchema = z.object({
  /** Canonical character field that was corrected, e.g. "name". */
  field: z.string(),
  /** What the backend did, e.g. "restored". */
  action: z.string(),
  /** Human-readable reason for the UI toast. */
  reason: z.string(),
});

export type CoauthorCorrection = z.infer<typeof coauthorCorrectionSchema>;
