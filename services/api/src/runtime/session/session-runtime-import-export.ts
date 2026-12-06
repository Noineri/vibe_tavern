import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { type StoreContainer, type FileStore, STORAGE_FOLDERS, unpackMonolith } from "@vibe-tavern/db";
import type {
	ChatId,
	PersonaId,
	PromptPresetId,
} from "@vibe-tavern/domain";
import { brandId, type CharacterId, REGEX_TARGET_TYPE } from "@vibe-tavern/domain";
import { findDroppedStMacroWarnings } from "@vibe-tavern/prompt-pipeline";
import type { IChatOrder } from "./session-runtime-chat-order.js";
import {
	flattenV2CompatFields,
	importCharacterCardV3Json,
	parseSillyTavernChat,
	serializeSillyTavernChat,
	vtfContentToImportedBundle,
	type ImportedCharacterCardBundle,
} from "@vibe-tavern/import-export";
import type { ChatApplicationService } from "../../domain/chat/chat-application-service.js";
import { notFound, validation } from "../../shared/errors.js";
import type { CharacterRecord } from "../../domain/character/character-runtime.js";
import { importLorebook } from "../../domain/lorebook/lorebook-import-service.js";

export interface ImportExportResolver {
	getCharacter(characterId: string): Promise<CharacterRecord>;
	getPersona(
		personaId: string,
	): Promise<{ id: string; name: string; description: string } | null>;
}

export interface ImportExportModuleDeps {
	stores: StoreContainer;
	resolver: ImportExportResolver;
	chatApp: ChatApplicationService;
	chatOrder: IChatOrder;
	fileStore: FileStore;
	resolveDefaultPersonaId(): Promise<PersonaId>;
	resolveDefaultPromptPresetId(): Promise<PromptPresetId>;
	getSnapshot(chatId: ChatId): Promise<import("./session-runtime.js").SessionSnapshot>;
	seedImportedOpening(
		chatId: ChatId,
		firstMessage: string,
		alternateGreetings?: string[],
		opts?: { withTrace?: boolean },
	): Promise<void>;
}

export interface ImportResult {
	activeChatId: ChatId;
	// Optional under the lean mass-import path (skip O(N²) getSnapshot).
	// Full single-card import always returns a snapshot.
	snapshot?: import("./session-runtime.js").SessionSnapshot;
	// Set on the lean path so the frontend can resolve the avatar upload
	// without the snapshot. Absent on the full path (use snapshot.character.id).
	characterId?: CharacterId;
	imported: {
		kind: "character" | "lorebook" | "chat";
		name: string;
		fileName: string;
		warningCount: number;
		warnings: string[];
		attachedToCharacterName?: string;
	};
	/** RX-15 UI surface: how many regex RULES landed in the card's single
	 *  Regex Profile bundle (RXU-23) — 0 on no-regex cards, all-duplicate
	 *  re-imports, and contained regex failures (always 0 on paths that skip
	 *  regex import). Present on character imports; omitted otherwise. */
	createdRegexPresets?: number;
}

export async function exportCharacter(
	deps: ImportExportModuleDeps,
	characterId: string,
): Promise<Record<string, unknown>> {
	const character = await deps.stores.characters.getById(characterId);
	if (!character) {
		throw notFound("Character", `Character '${characterId}' was not found.`);
	}

	let characterRecord: CharacterRecord | null = null;
	try {
		characterRecord = await deps.resolver.getCharacter(characterId);
	} catch { /* character may be missing (deleted/unsaved); leave characterRecord null and fall back to card.name below */ }

	const data: Record<string, unknown> = {
		name: character.name,
		description: character.description,
		personality: character.personalitySummary ?? "",
		scenario: character.defaultScenario ?? "",
		first_mes: character.firstMessage ?? "",
		mes_example: character.mesExample ?? "",
		creator_notes: character.creatorNotes ?? "",
		system_prompt: character.systemPrompt ?? characterRecord?.systemPrompt ?? "",
		post_history_instructions: character.postHistoryInstructions ?? "",
		character_book: character.characterBook ?? undefined,
		depth_prompt: character.depthPrompt ?? "",
		depth_prompt_depth: character.depthPromptDepth,
		depth_prompt_role: character.depthPromptRole ?? "",
		alternate_greetings: character.alternateGreetings ?? [],
		extensions: character.extensions,
		tags: character.tags,
	};

	// Merge original unknown fields for lossless round-trip
	// SU-6/B: the channel is the DB column `characters.st_original_json` — the
	// payload import persisted there and, on pre-SU-6 installs, what the SU-3
	// reconcile pass copied from data/characters/<dir>/original.json. No text
	// file is read; a stale legacy original.json on disk is ignored.
	const original = await deps.stores.characters.getStOriginal(characterId);
	if (original) {
		// Original wins for unknown fields, current data wins for known fields
		const origData = (original as Record<string, unknown>).data as Record<string, unknown> | undefined;
		const mergedData = { ...(origData ?? {}), ...data };
		const merged = { ...(original as Record<string, unknown>), data: mergedData };
		// Flatten V2 compat fields to the top level so strict V2 parsers
		// (janitor.ai et al.) can read the card. `data` stays canonical.
		return flattenV2CompatFields(merged);
	}

	return flattenV2CompatFields({ data });
}

export async function exportChatJsonl(
	deps: ImportExportModuleDeps,
	chatId: string,
): Promise<string> {
	const chat = await deps.stores.chats.getById(chatId as ChatId);
	if (!chat) {
		throw notFound("Chat", `Chat '${chatId}' was not found.`);
	}
	const messages = await deps.stores.messages.getMessages(chat.activeBranchId);

	const { characterName, userName } = await resolveChatNames(deps, chat.characterId, chat.personaId);

	return serializeSillyTavernChat({
		userName,
		characterName,
		messages: await Promise.all(messages.map(async (message) => {
			const variants = await deps.stores.messages.getVariants(message.id);
			const swipes = variants.length > 1 ? variants.map((v) => v.content) : undefined;
			const selectedVariant = variants.find((v) => v.isSelected);
			const swipeId = selectedVariant?.variantIndex ?? 0;
			return {
				name: message.role === "user" ? userName : characterName,
				isUser: message.role === "user",
				isSystem: message.role === "system",
				content: selectedVariant?.content ?? message.content,
				sendDate: message.createdAt,
				swipes,
				swipeId: swipes ? swipeId : undefined,
			};
		})),
	});
}

export async function exportPromptTrace(
	deps: ImportExportModuleDeps,
	traceId: string,
): Promise<import("@vibe-tavern/domain").PromptTraceRecordDto> {
	const trace = await deps.stores.traces.getTrace(traceId);
	if (!trace) {
		throw notFound("PromptTrace", `Prompt trace '${traceId}' was not found.`);
	}
	return {
		id: trace.id,
		chatId: trace.chatId as import("@vibe-tavern/domain").ChatId,
		branchId: trace.branchId as import("@vibe-tavern/domain").ChatBranchId,
		messageId: trace.messageId as import("@vibe-tavern/domain").MessageId,
		model: trace.model,
		presetName: trace.presetName,
		latencyMs: trace.latencyMs,
		createdAt: trace.createdAt,
		layers: trace.assembledLayers as import("@vibe-tavern/domain").PromptTraceRecordDto["layers"],
		tokenAccounting: trace.tokenAccounting,
		activatedLoreEntries: trace.activatedLoreEntries as string[],
		activatedLoreDetail: trace.activatedLoreDetail ?? [],
		scriptInjections: trace.scriptInjections as import("@vibe-tavern/domain").PromptTraceRecordDto["scriptInjections"],
		retrievedMemories: trace.retrievedMemories as Array<Record<string, unknown>>,
		finalPayload: trace.finalPayload,
		compactionSummary: trace.compactionSummary ?? null,
		sentConfig: trace.sentConfig ?? undefined,
		providerResponse: trace.providerResponse ?? undefined,
	};
}

export async function mirrorChatTranscript(
	deps: ImportExportModuleDeps,
	chatId: string,
): Promise<string[]> {
	const chat = await deps.stores.chats.getById(chatId as ChatId);
	if (!chat) {
		throw notFound("Chat", `Chat '${chatId}' was not found.`);
	}

	const branches = await deps.stores.chats.getBranches(chat.id);
	const { characterName, userName } = await resolveChatNames(deps, chat.characterId, chat.personaId);

	const writtenPaths: string[] = [];
	for (const branch of branches) {
		const messages = await deps.stores.messages.getMessages(branch.id);

		const jsonl = serializeSillyTavernChat({
			userName,
			characterName,
			messages: await Promise.all(messages.map(async (message) => {
				const variants = await deps.stores.messages.getVariants(message.id);
				const swipes = variants.length > 1 ? variants.map((v) => v.content) : undefined;
				const selectedVariant = variants.find((v) => v.isSelected);
				const swipeId = selectedVariant?.variantIndex ?? 0;
				return {
					name: message.role === "user" ? userName : characterName,
					isUser: message.role === "user",
					isSystem: message.role === "system",
					content: selectedVariant?.content ?? message.content,
					sendDate: message.createdAt,
					swipes,
					swipeId: swipes ? swipeId : undefined,
				};
			})),
		});

		const filePath = deps.fileStore.resolvePath(
			STORAGE_FOLDERS.chatMirrors,
			`${chatId}/branches/${branch.id}.jsonl`,
		);
		const dir = resolve(filePath, "..");
		await mkdir(dir, { recursive: true });
		await Bun.write(filePath, jsonl);
		writtenPaths.push(filePath);
	}

	return writtenPaths;
}

export async function mirrorPromptTrace(
	deps: ImportExportModuleDeps,
	traceId: string,
): Promise<string> {
	const trace = await deps.stores.traces.getTrace(traceId);
	if (!trace) {
		throw notFound("PromptTrace", `Prompt trace '${traceId}' was not found.`);
	}
	const date = trace.createdAt.split("T")[0];
	const filePath = deps.fileStore.resolvePath(
		STORAGE_FOLDERS.traces,
		`${date}/${traceId}.json`,
	);
		await deps.fileStore.writeJson(filePath, trace);
	return filePath;
}

export async function importJson(
	deps: ImportExportModuleDeps,
	input: {
		fileName: string;
		jsonText?: string;
		monolithText?: string;
		chatId?: string;
		skipExisting?: boolean;
		lean?: boolean;
		/** User-approved on a single card; forced by bulk import. */
		importEmbeddedBook?: boolean;
		/** RXU-23: master switch for the imported card's Regex Profile bundle —
		 *  true lands the Profile enabled (source-enabled rules act at once);
		 *  omitted/false keeps it disabled. Source rule states always survive. */
		enableImportedRegexProfile?: boolean;
	},
): Promise<ImportResult> {
	const jsonText = input.jsonText?.trim() ?? "";
	const monolithText = input.monolithText?.trim() ?? "";
	if (!jsonText && !monolithText) {
		throw validation("Import payload is empty.");
	}

	// JSONL chat import is JSON-text only (there is no monolith equivalent).
	if (jsonText && input.fileName.toLowerCase().endsWith(".jsonl")) {
		return importSillyTavernChat(deps, input.fileName, jsonText, input.chatId, input.lean);
	}

	// Build the bundle from whichever native source is present. A VTF monolith
	// (a standalone `.md` file or a PNG `vtmd` chunk) wins when supplied — it is
	// the lossless native representation; ST V2/V3 JSON stays the fallback.
	// `parsed` is the original JSON card on the JSON path (persisted into
	// `characters.st_original_json` for the lossless ST round-trip — SU-6/B,
	// formerly data/characters/<dir>/original.json) and null on the monolith
	// path — no original to keep there, since the field set is already lossless
	// and a non-JSON `original.*` would break `exportCharacter`'s JSON merge.
	let parsed: Record<string, unknown> | null = null;
	let imported: ImportedCharacterCardBundle;
	if (monolithText) {
		imported = vtfContentToImportedBundle(unpackMonolith(monolithText), monolithText);
	} else {
		parsed = JSON.parse(jsonText) as Record<string, unknown>;
		const isCharacterCard = parsed.spec === "chara_card_v3" || parsed.spec === "chara_card_v2" || (!!parsed.name && !parsed.spec);
		if (!isCharacterCard) throw validation("Lorebook import is not supported in phase 1.");
		imported = importCharacterCardV3Json(parsed);
	}
	// st-macro-parity step 8: warn about ST macros VT deliberately does not
	// support (dropped list from the report's Verdict). The scan runs here — not
	// inside the import-export parser — because the checker derives "supported"
	// from the prompt-pipeline macro registry and packages stay domain-only
	// below this layer. The card's own text fields are scanned; the embedded
	// character book is a lorebook-import surface and keeps its own warnings.
	imported.warnings.push(
		...findDroppedStMacroWarnings([
			imported.normalized.description,
			imported.normalized.personality,
			imported.normalized.scenario,
			imported.normalized.firstMessage,
			imported.normalized.exampleMessages,
			imported.normalized.systemPrompt,
			imported.normalized.postHistoryInstructions,
			imported.normalized.depthPrompt,
			imported.normalized.creatorNotes,
			...imported.normalized.alternateGreetings,
			...imported.normalized.groupOnlyGreetings,
		]),
	);
	{
		// Upsert character via new CharacterStore
		const existing = await deps.stores.characters.getById(imported.character.id);
		let characterId: string;

		if (existing && input.skipExisting) {
			// Character already imported — skip, return existing snapshot
			const existingChats = await deps.stores.chats.listByCharacter(imported.character.id);
			const lastChat = existingChats[existingChats.length - 1];
			const chatId = lastChat?.id ?? (await deps.chatApp.createChat({
				characterId: imported.character.id as CharacterId,
				personaId: await deps.resolveDefaultPersonaId(),
				title: imported.character.name,
				promptPresetId: await deps.resolveDefaultPromptPresetId(),
			})).id as ChatId;

			// Update character data in case card was updated
			await deps.stores.characters.update(imported.character.id, {
				name: imported.character.name,
				description: imported.character.description,
				personalitySummary: imported.character.personalitySummary,
				defaultScenario: imported.character.defaultScenario,
				firstMessage: imported.character.firstMessage,
				mesExample: imported.character.mesExample,
				mesExampleMode: imported.character.mesExampleMode,
				mesExampleDepth: imported.character.mesExampleDepth,
				alternateGreetings: imported.character.alternateGreetings,
				postHistoryInstructions: imported.character.postHistoryInstructions,
				creatorNotes: imported.character.creatorNotes,
				characterBook: imported.character.characterBook,
				depthPrompt: imported.character.depthPrompt,
				depthPromptDepth: imported.character.depthPromptDepth,
				depthPromptRole: imported.character.depthPromptRole,
				extensions: imported.character.extensions,
				systemPrompt: imported.character.systemPrompt,
				tags: imported.character.tags,
			});
			// Save original JSON for lossless round-trip
			// SU-6/B: into characters.st_original_json — no text file is written.
			if (parsed) {
				await deps.stores.characters.saveStOriginal(imported.character.id, parsed);
			}

			return {
				activeChatId: chatId as ChatId,
				snapshot: input.lean ? undefined : await deps.getSnapshot(chatId as ChatId),
				characterId: imported.character.id as CharacterId,
				imported: {
					kind: "character",
					name: imported.character.name,
					fileName: input.fileName,
					warningCount: imported.warnings.length,
					warnings: imported.warnings,
				},
			};
		}

		if (existing) {
			characterId = imported.character.id;
			await deps.stores.characters.update(imported.character.id, {
				name: imported.character.name,
				description: imported.character.description,
				personalitySummary: imported.character.personalitySummary,
				defaultScenario: imported.character.defaultScenario,
				firstMessage: imported.character.firstMessage,
				mesExample: imported.character.mesExample,
				mesExampleMode: imported.character.mesExampleMode,
				mesExampleDepth: imported.character.mesExampleDepth,
				alternateGreetings: imported.character.alternateGreetings,
				postHistoryInstructions: imported.character.postHistoryInstructions,
				creatorNotes: imported.character.creatorNotes,
				characterBook: imported.character.characterBook,
				depthPrompt: imported.character.depthPrompt,
				depthPromptDepth: imported.character.depthPromptDepth,
				depthPromptRole: imported.character.depthPromptRole,
				extensions: imported.character.extensions,
				systemPrompt: imported.character.systemPrompt,
				tags: imported.character.tags,
			});
			// Save original JSON for lossless round-trip
			// SU-6/B: into characters.st_original_json — no text file is written.
			if (parsed) {
				await deps.stores.characters.saveStOriginal(characterId, parsed);
			}
			} else {
			const created = await deps.stores.characters.create({
				name: imported.character.name,
				description: imported.character.description,
				personalitySummary: imported.character.personalitySummary,
				defaultScenario: imported.character.defaultScenario,
				firstMessage: imported.character.firstMessage,
				mesExample: imported.character.mesExample,
				mesExampleMode: imported.character.mesExampleMode,
				mesExampleDepth: imported.character.mesExampleDepth,
				alternateGreetings: imported.character.alternateGreetings,
				postHistoryInstructions: imported.character.postHistoryInstructions,
				creatorNotes: imported.character.creatorNotes,
				characterBook: imported.character.characterBook,
				depthPrompt: imported.character.depthPrompt,
				depthPromptDepth: imported.character.depthPromptDepth,
				depthPromptRole: imported.character.depthPromptRole,
				extensions: imported.character.extensions,
				systemPrompt: imported.character.systemPrompt,
				tags: imported.character.tags,
			});
			characterId = created.id;
			// Save original JSON for lossless round-trip
			// SU-6/B: into characters.st_original_json — no text file is written.
			if (parsed) {
				await deps.stores.characters.saveStOriginal(characterId, parsed);
			}
			}

		if (input.importEmbeddedBook && imported.character.characterBook) {
			await importLorebook(deps.stores, null, {
				format: "character_book",
				data: imported.character.characterBook,
				mode: "new",
				scopeType: "entity",
				characterId,
				fallbackName: `${imported.character.name}'s Lorebook`,
			});
		}

		const chat = await deps.chatApp.createChat({
			characterId: characterId as CharacterId,
			personaId: await deps.resolveDefaultPersonaId(),
			title: imported.character.name,
			promptPresetId: await deps.resolveDefaultPromptPresetId(),
		});

		// RX-15 UI surface / RXU-23: embedded `regex_scripts` land as ONE Regex
		// Profile bundle — every member rule keeps its SOURCE state (RXU-11
		// parsers deliver it; no force-disable pass) and the Profile master
		// switch alone comes from the request option (default off). Runs for
		// both fresh-create and update paths (but NOT the skipExisting early
		// return above). Never-throw: a regex failure must not fail the card
		// import.
		const createdRegexPresets = await importCardRegexScripts(
			deps.stores,
			imported.regexScripts,
			characterId as CharacterId,
			imported.character.name,
			input.enableImportedRegexProfile ?? false,
		);

		const createdId = chat.id as ChatId;
		deps.chatOrder.add(createdId);
		await deps.seedImportedOpening(
			createdId,
			imported.normalized.firstMessage,
			imported.normalized.alternateGreetings,
			// Mass-import doesn't need a trace — the user hasn't opened the chat
			// yet. assemblePrompt (called inside seedImportedOpening to build the
			// trace) runs the full lore-activation engine on the greeting text,
			// which is O(entries × message × keys) and can blow up to tens of
			// seconds on a single card when a global lorebook has a pathological
			// regex key (observed: 68s on one card). Skipping it collapses the
			// whole import from ~38s to seconds. The trace rebuilds on the first
			// real turn, same as a freshly-created chat.
			{ withTrace: false },
		);

		return {
			activeChatId: createdId,
			snapshot: input.lean ? undefined : await deps.getSnapshot(createdId),
			characterId: characterId as CharacterId,
			createdRegexPresets,
			imported: {
				kind: "character",
				name: imported.character.name,
				fileName: input.fileName,
				warningCount: imported.warnings.length,
				warnings: imported.warnings,
			},
		};
	}
}

/**
 * RX-15 UI surface / RXU-23: create ONE Regex Profile from a card's embedded
 * `regex_scripts` drafts, atomically linked to the imported character.
 *
 * Source fidelity: member rules keep their source enabled/disabled states
 * exactly as parsed (RXU-11); `enableProfile` sets ONLY the Profile master
 * switch (the sole bundle-level gate — importing never requires enabling
 * rules one by one). Idempotent: re-importing the same card against the same
 * character does NOT duplicate rules — drafts whose (name + findRegex) key
 * matches a rule this character already owns (a Profile member of a
 * character-linked Profile, or a legacy standalone rule linked to the
 * character by the pre-RXU-23 per-rule path) are skipped; when every draft
 * is a duplicate NO Profile is created (a bundle needs ≥ 1 rule). Never
 * throws — a regex failure logs and returns 0; the card import itself must
 * not fail.
 */
async function importCardRegexScripts(
	stores: StoreContainer,
	drafts: ImportedCharacterCardBundle["regexScripts"],
	characterId: CharacterId,
	characterName: string,
	enableProfile: boolean,
): Promise<number> {
	if (drafts.length === 0) return 0;

	try {
		// Rules this character already owns — dedupe key (name + findRegex).
		// Profile members (the shape this function writes): members of Profiles
		// linked to this character. listAll()/listProfiles() + per-entity link
		// reads are fine at import time (N rules, tiny).
		const existingKeys = new Set<string>();
		const profiles = await stores.regex.listProfiles();
		for (const profile of profiles) {
			const profileLinks = await stores.regex.getProfileLinks(profile.id);
			const linkedHere = profileLinks.some(
				(link) => link.targetType === REGEX_TARGET_TYPE.Character && link.targetId === characterId,
			);
			if (!linkedHere) continue;
			for (const memberId of await stores.regex.listProfileMemberIds(profile.id)) {
				const member = await stores.regex.getById(memberId);
				if (member) existingKeys.add(`${member.name}${member.findRegex}`);
			}
		}
		// Legacy shape: standalone rules linked to this character directly
		// (written by the pre-RXU-23 per-rule import path).
		for (const preset of await stores.regex.listAll()) {
			if (preset.profileId !== null) continue; // members covered above
			const links = await stores.regex.getLinks(preset.id);
			if (links.some((link) => link.targetType === REGEX_TARGET_TYPE.Character && link.targetId === characterId)) {
				existingKeys.add(`${preset.name}${preset.findRegex}`);
			}
		}

		// Element type of the bundle's `rules` input, derived from the store
		// method so this stays in lockstep with RegexStore's contract.
		type BundleRuleDraft = Parameters<StoreContainer["regex"]["createProfileBundle"]>[0]["rules"][number];
		const rules = [] as BundleRuleDraft[];
		for (const draft of drafts) {
			const key = `${draft.name}${draft.findRegex}`;
			// One rule per key: DB-owned (above) or earlier in this same card.
			if (existingKeys.has(key)) continue;
			existingKeys.add(key);
			rules.push({
				name: draft.name,
				findRegex: draft.findRegex,
				replaceString: draft.replaceString,
				trimStrings: draft.trimStrings,
				substituteRegex: draft.substituteRegex,
				// Source state, no normalization — the master switch is the only gate.
				disabled: draft.disabled,
				markdownOnly: draft.markdownOnly,
				promptOnly: draft.promptOnly,
				runOnEdit: draft.runOnEdit,
				minDepth: draft.minDepth,
				maxDepth: draft.maxDepth,
				placement: draft.placement,
				isGlobal: draft.isGlobal,
				sortOrder: draft.sortOrder,
			});
		}

		// All duplicates → nothing to bundle; a Profile requires ≥ 1 member rule.
		if (rules.length === 0) return 0;

		// ONE atomic write (RXU-12): the store transaction guarantees the
		// Profile, its character link, and every member rule land together or
		// not at all — no partial bundle can survive a failure.
		const bundle = await stores.regex.createProfileBundle({
			name: `${characterName}'s Regex`,
			disabled: !enableProfile,
			isGlobal: false,
			sortOrder: 0,
			links: [{ targetType: REGEX_TARGET_TYPE.Character, targetId: characterId }],
			rules,
		});
		return bundle.rules.length;
	} catch (err) {
		// Never break the card import over a regex hiccup.
		console.warn(
			"[import] regex profile bundle failed for character", characterId,
			err instanceof Error ? err.message : err,
		);
		return 0;
	}
}

export interface BatchImportItem {
	fileName: string;
	jsonText?: string;
	monolithText?: string;
	chatId?: string;
	skipExisting?: boolean;
	importEmbeddedBook?: boolean;
	/** RXU-23: per-item master switch for the card's Regex Profile bundle —
	 *  carried into {@link importJson} verbatim by the loop's `{ ...item }`
	 *  spread, defaulting false there. */
	enableImportedRegexProfile?: boolean;
}

export interface BatchImportResult {
	results: Array<{
		fileName: string;
		characterId?: CharacterId;
		activeChatId?: ChatId;
		error?: string;
	}>;
}

/**
 * Mass-import batch: process N character cards in one request. Loops the
 * existing {@link importJson} per item with per-item try/catch — a failed item
 * is collected into `results[].error` rather than aborting the batch (one bad
 * card must not roll back the others). Defaults to `lean: true` because the
 * only mass-import caller reads nothing but the ids.
 *
 * No cross-store transaction wraps the loop: each store owns its connection
 * and existing per-method transactions are intentional (see persistence.ts).
 * The server is already ~8ms/card after Wave 1 (bench #4), so sequential
 * per-item processing here is not a bottleneck — the win is eliminating N
 * HTTP roundtrips and letting the frontend parallelize.
 */
export async function importJsonBatch(
	deps: ImportExportModuleDeps,
	input: { items: BatchImportItem[]; lean?: boolean },
): Promise<BatchImportResult> {
	const lean = input.lean ?? true;
	const results: BatchImportResult["results"] = [];
	const batchStart = (typeof Bun !== "undefined" ? Bun.nanoseconds() : Date.now() * 1e6);
	const slowCards: string[] = [];
	for (const item of input.items) {
		const cardStart = (typeof Bun !== "undefined" ? Bun.nanoseconds() : Date.now() * 1e6);
		try {
			const r = await importJson(deps, { ...item, lean, importEmbeddedBook: true });
			const cardMs = ((typeof Bun !== "undefined" ? Bun.nanoseconds() : Date.now() * 1e6) - cardStart) / 1e6;
			if (cardMs > 50) slowCards.push(`${item.fileName}=${cardMs.toFixed(0)}ms`);
			results.push({
				fileName: item.fileName,
				characterId: r.characterId,
				activeChatId: r.activeChatId,
			});
		} catch (err) {
			const cardMs = ((typeof Bun !== "undefined" ? Bun.nanoseconds() : Date.now() * 1e6) - cardStart) / 1e6;
			slowCards.push(`${item.fileName}=ERR${cardMs.toFixed(0)}ms`);
			results.push({
				fileName: item.fileName,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	const batchMs = ((typeof Bun !== "undefined" ? Bun.nanoseconds() : Date.now() * 1e6) - batchStart) / 1e6;
	console.log(
		`[import-batch] ${input.items.length} cards in ${batchMs.toFixed(0)}ms (avg ${(batchMs / input.items.length).toFixed(1)}ms/card)` +
			(slowCards.length ? ` | slow: ${slowCards.join(", ")}` : ""),
	);
	return { results };
}

async function importSillyTavernChat(
	deps: ImportExportModuleDeps,
	fileName: string,
	jsonlContent: string,
	sourceChatId?: string,
	lean?: boolean,
): Promise<ImportResult> {
	if (!sourceChatId) {
		throw validation("Select a character/chat before importing a SillyTavern JSONL chat.");
	}

	const sourceChat = await deps.stores.chats.getById(sourceChatId as ChatId);
	if (!sourceChat) {
		throw notFound("Chat", `Chat '${sourceChatId}' was not found.`);
	}

	const parsed = parseSillyTavernChat(jsonlContent);
	const importedMessages = parsed.messages.filter((message) => message.content.trim());
	if (importedMessages.length === 0) {
		throw validation("No messages were found in the SillyTavern JSONL file.");
	}

	const title = fileName.replace(/\.jsonl$/i, "") || parsed.metadata.characterName || sourceChat.title;
	const chat = await deps.chatApp.createChat({
		characterId: sourceChat.characterId as CharacterId,
		personaId: (sourceChat.personaId as PersonaId | null) ?? await deps.resolveDefaultPersonaId(),
		title,
		promptPresetId: sourceChat.promptPresetId as PromptPresetId,
	});
	const createdId = chat.id as ChatId;
	deps.chatOrder.add(createdId);

	// Rebuild every message's variants in ONE pass via addMessagesBatch. The
	// per-message addMessage + addVariant loop it replaces fought itself: each
	// addVariant deselects the previous and selects itself, so after the loop the
	// implicit selection was the LAST swipe, and the `findIndex(by content)` +
	// `if (selectedIndex > 0)` restore then (a) never ran when the chosen swipe
	// was index 0 and (b) matched duplicate-content swipes to the first hit —
	// so the round-trip "export chat → import back" landed on the wrong swipe.
	// addMessagesBatch derives the selection from `isSelected` directly and
	// writes dense variantIndex values in a single transaction, so the chosen
	// swipe survives for every position. It also keeps the chosen variant 0's
	// reasoning, which the old `addMessage` path dropped (addMessage takes none).
	await deps.stores.messages.addMessagesBatch(
		importedMessages.map((imported) => ({
			chatId: createdId,
			branchId: chat.activeBranchId,
			role: imported.role,
			authorType:
				imported.role === "user" ? "user" : imported.role === "system" ? "system" : "assistant",
			variants:
				imported.variants.length > 0
					? imported.variants.map((variant) => ({
							content: variant.content,
							reasoning: variant.reasoning,
							isSelected: variant.isSelected,
						}))
					: [{ content: imported.content, isSelected: true }],
		})),
	);

	return {
		activeChatId: createdId,
		snapshot: lean ? undefined : await deps.getSnapshot(createdId),
		characterId: sourceChat.characterId as CharacterId,
		imported: {
			kind: "chat",
			name: title,
			fileName,
			warningCount: 0,
			warnings: [],
			attachedToCharacterName: parsed.metadata.characterName,
		},
	};
}

async function resolveChatNames(
	deps: ImportExportModuleDeps,
	characterId: string,
	personaId: string | null,
): Promise<{ characterName: string; userName: string }> {
	let characterName = "Assistant";
	try {
		characterName = (await deps.resolver.getCharacter(characterId)).name;
	} catch { /* character may have been deleted; keep the default "Assistant" name */ }
	const persona = await deps.resolver.getPersona(
		personaId ?? (await deps.resolveDefaultPersonaId()) as string,
	);
	const userName = persona?.name ?? "User";
	return { characterName, userName };
}
