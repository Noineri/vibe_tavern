/**
 * The RP prompt view renderer (SIDECHAT_PLAN Wave 5b / SC-23c, shared with
 * SC-23e) — PURE: plain inputs in, one `<rp_prompt>` string out. No store
 * reads or writes, no db import, no logger, clock, or randomness; nothing is
 * ever truncated.
 *
 * WHAT IT RENDERS: a stored trace's FINAL PAYLOAD (the exact order, roles and
 * same-role merges the RP model received) with each payload entry's layer
 * attribution — the payload's own `layerId` / `messageId` plus `mergedFrom`,
 * the SAME attribution the trace UI reads (trace-payload-view.ts). An entry
 * (or reliably attributed part of a merged entry) becomes a self-closing
 * `<known …/>` placeholder ONLY when Sidechat's current verified context
 * inventory ({@link SidechatHeldContext}) holds the EXACT same text (and
 * matching source identity/title where applicable) — a matching sourceType or
 * sourceId alone never collapses a block.
 *
 * «Already holds» (derived once in sidechat-context.ts from what Sidechat
 * actually renders this turn):
 * - `character`: only the exact formatted texts present inside `<character>`
 *   (`profile.md`: `character_base`, `character_scenario`, `mes_example`).
 *   Character `systemPrompt`, `postHistoryInstructions`, `depthPrompt`, and
 *   legacy `personality` live outside `profile.md`, so they stay in full.
 * - `persona`: exact `PROMPT_FORMAT.personaBlock(...)` for the active persona.
 * - `loreEntry`: exact `{ title, text }` for the same lore entry id in
 *   `<active_lore>`. Changed or absent lore stays in full.
 * - `summaryMemory`: exact `PROMPT_FORMAT.summaryMemory(source, content)` for
 *   an enabled live summary rendered as `<rp_summary>`.
 * - `objectiveTask` / `objectiveLongTerm`: exact formatted line currently in
 *   `<objectives>`.
 * - `sceneState`: exact `PROMPT_FORMAT.sceneState(currentSceneText)` when it
 *   matches `<current_scene>` with no extra lead or older scenes.
 * - `chatHistory`: exact message text held for that `messageId` in surviving
 *   `<rp_message>` rows (not excluded by summaries) or `<rp_selection_changed>`
 *   `previous`/`current` entries.
 * Everything else (preset blocks, custom injects, author's note, insights
 * instructions, tool profile, retrieval memory, script injections, media
 * layers, unknown layers) stays in full.
 *
 * PAYLOAD-FAITHFUL MERGES: `assemble.ts` joins consecutive same-role messages
 * with `\n\n` in `mergedFrom` order. When a merged entry's contributing refs
 * attribute unambiguously to `entry.content` along exact `\n\n` boundaries:
 * - if every part is verified held, it collapses to one `<known …/>` marker
 *   (history-only joins the surrounding history run; mixed held kinds join
 *   with `+` and keep `positions` when any history ref was absorbed);
 * - otherwise it renders inside `<merged role="…">…</merged>`, keeping the
 *   recorded merge boundary and order while replacing only verified held parts
 *   with `<known …/>` and keeping unique or changed parts as `<block>`.
 * If attribution cannot be proven without inventing boundaries (missing layer
 * metadata/text, mismatched join, ambiguity, or 2+ unknown history refs), the
 * entire entry stays one indivisible `<block>` with its full `entry.content`.
 *
 * GRAMMAR (read by `ooc.md` and `director.md`):
 *
 *   <rp_prompt preset="…">
 *   <block id="prompt_preset_system" role="system">…text…</block>
 *   <known layer="character" role="system"/>
 *   <merged role="user">
 *   <block id="preset_injection_open" role="user" depth="1">…</block>
 *   <known layer="history" positions="3"/>
 *   <block id="preset_injection_close" role="user" depth="0">…</block>
 *   </merged>
 *   <known layer="lore" entries="Tavern" role="system"/>
 *   <known layer="history" positions="0–39"/>
 *   <block id="history" role="user" position="40">…edited text…</block>
 *   </rp_prompt>
 *
 * ESCAPING: the sidechat XML family's pinned sets (sidechat-xml.ts) — text
 * content escapes `& < >`; attribute values escape `& < > "`. Nothing is
 * ever truncated.
 */

import { PROMPT_LAYER_SOURCE_TYPE } from "@vibe-tavern/prompt-pipeline";
import { escapeXmlAttribute, escapeXmlText } from "./sidechat-xml.js";

// ─── Inputs ──────────────────────────────────────────────────────────────────

/** One layer's attribution and recorded text — the fields the view verifies
 *  against {@link SidechatHeldContext} and renders `id` / `depth` from. */
export interface RpPromptViewLayer {
	readonly id: string;
	readonly sourceType: string;
	readonly sourceId: string;
	readonly sourceName: string;
	readonly injectionDepth?: number;
	/** Recorded layer text from `assembledLayers`. Optional only because
	 *  stored JSON is narrowed defensively; absent text fails closed (never
	 *  collapsed to `<known/>`, never split out of a merge). */
	readonly text?: string;
}

/** One final-payload entry, position-enriched: the pipeline's payload message
 *  shape plus the branch position of each history message — the entry's own
 *  and every history message the payload's merge absorbed into it. */
export interface RpPromptViewMessage {
	readonly role: "system" | "user" | "assistant" | "tool";
	readonly content: string;
	readonly messageId?: string;
	readonly layerId?: string;
	readonly position?: number;
	readonly mergedFrom?: ReadonlyArray<{ messageId?: string; layerId?: string; position?: number }>;
}

/** Verified content inventory of what Sidechat ACTUALLY holds this turn. */
export interface SidechatHeldContext {
	readonly character: {
		readonly id: string;
		readonly texts: ReadonlySet<string>;
	} | null;
	readonly persona: {
		readonly id: string;
		readonly text: string;
	} | null;
	readonly loreById: ReadonlyMap<string, { readonly title: string; readonly text: string }>;
	readonly summariesById: ReadonlyMap<string, string>;
	readonly objectiveTaskText: string | null;
	readonly objectiveLongTermText: string | null;
	readonly sceneStateText: string | null;
	readonly historyTextsByMessageId: ReadonlyMap<string, ReadonlySet<string>>;
}

/** An empty verified context inventory — nothing collapses to `<known/>`. */
export function createEmptySidechatHeldContext(): SidechatHeldContext {
	return {
		character: null,
		persona: null,
		loreById: new Map(),
		summariesById: new Map(),
		objectiveTaskText: null,
		objectiveLongTermText: null,
		sceneStateText: null,
		historyTextsByMessageId: new Map(),
	};
}

/** The render input: the trace's preset name, the payload in order, its
 *  layers, and Sidechat's verified context inventory for this turn. */
export interface RpPromptViewInput {
	readonly presetName: string;
	readonly messages: readonly RpPromptViewMessage[];
	readonly layers: readonly RpPromptViewLayer[];
	readonly heldContext: SidechatHeldContext;
}

// ─── The held decision (exact content + identity verification) ───────────────

const MERGE_SEPARATOR = "\n\n";

/** The placeholder label for a held source type (`character_system_prompt`
 *  never matches `profile.md`, so it stays in full unless explicitly held). */
const HELD_LAYER_LABEL: Record<string, string> = {
	[PROMPT_LAYER_SOURCE_TYPE.character]: "character",
	[PROMPT_LAYER_SOURCE_TYPE.characterSystemPrompt]: "character",
	[PROMPT_LAYER_SOURCE_TYPE.persona]: "persona",
	[PROMPT_LAYER_SOURCE_TYPE.loreEntry]: "lore",
	[PROMPT_LAYER_SOURCE_TYPE.summaryMemory]: "summary",
	[PROMPT_LAYER_SOURCE_TYPE.objectiveTask]: "objective",
	[PROMPT_LAYER_SOURCE_TYPE.objectiveLongTerm]: "objective",
	[PROMPT_LAYER_SOURCE_TYPE.sceneState]: "scene",
	[PROMPT_LAYER_SOURCE_TYPE.chatHistory]: "history",
};

/** True ONLY when Sidechat's current verified context holds this exact layer
 *  text (and matching identity/title where applicable). */
function isLayerHeld(
	layer: RpPromptViewLayer,
	text: string,
	held: SidechatHeldContext,
): boolean {
	if (typeof layer.text !== "string" || layer.text !== text) return false;
	switch (layer.sourceType) {
		case PROMPT_LAYER_SOURCE_TYPE.character:
			return held.character !== null && held.character.id === layer.sourceId && held.character.texts.has(text);
		case PROMPT_LAYER_SOURCE_TYPE.characterSystemPrompt:
			// `systemPrompt` lives in instructions.md, outside profile.md.
			return false;
		case PROMPT_LAYER_SOURCE_TYPE.persona:
			return held.persona !== null && held.persona.id === layer.sourceId && held.persona.text === text;
		case PROMPT_LAYER_SOURCE_TYPE.loreEntry: {
			const entry = held.loreById.get(layer.sourceId);
			return entry !== undefined && entry.title === layer.sourceName && entry.text === text;
		}
		case PROMPT_LAYER_SOURCE_TYPE.summaryMemory:
			return held.summariesById.get(layer.sourceId) === text;
		case PROMPT_LAYER_SOURCE_TYPE.objectiveTask:
			return held.objectiveTaskText !== null && held.objectiveTaskText === text;
		case PROMPT_LAYER_SOURCE_TYPE.objectiveLongTerm:
			return held.objectiveLongTermText !== null && held.objectiveLongTermText === text;
		case PROMPT_LAYER_SOURCE_TYPE.sceneState:
			return held.sceneStateText !== null && held.sceneStateText === text;
		default:
			return false;
	}
}

/** True ONLY when Sidechat's flow currently holds this exact history text for
 *  the same `messageId`. */
function isHistoryHeld(
	messageId: string | undefined,
	content: string,
	held: SidechatHeldContext,
): boolean {
	if (messageId === undefined) return false;
	return held.historyTextsByMessageId.get(messageId)?.has(content) === true;
}

// ─── Merge attribution (exact `\n\n` boundary proof only) ────────────────────

interface MergeRef {
	readonly messageId?: string;
	readonly layerId?: string;
	readonly position?: number;
}

type AttributedPart =
	| {
		readonly kind: "layer";
		readonly ref: MergeRef;
		readonly layer: RpPromptViewLayer;
		readonly text: string;
		readonly held: boolean;
	}
	| {
		readonly kind: "history";
		readonly ref: MergeRef;
		readonly text: string;
		readonly held: boolean;
	};

type RefInfo =
	| {
		readonly kind: "layer";
		readonly layer: RpPromptViewLayer;
		readonly candidates: readonly string[];
	}
	| {
		readonly kind: "history";
		readonly candidates: readonly string[];
	};

function toAttributedPart(ref: MergeRef, info: RefInfo, text: string, held: SidechatHeldContext): AttributedPart {
	if (info.kind === "layer") {
		return { kind: "layer", ref, layer: info.layer, text, held: isLayerHeld(info.layer, text, held) };
	}
	return { kind: "history", ref, text, held: isHistoryHeld(ref.messageId, text, held) };
}

/** Attribute a merged entry's `content` back onto its ordered refs using only
 *  exact `\n\n` concatenation matching. Returns `null` on any missing layer
 *  text, ambiguity, mismatch, or 2+ unknown history slices — callers then emit
 *  the entry as one indivisible `<block>`. */
function attributeMergedParts(
	entry: RpPromptViewMessage,
	layersById: ReadonlyMap<string, RpPromptViewLayer>,
	held: SidechatHeldContext,
): AttributedPart[] | null {
	const primaryRef: MergeRef = {
		...(entry.messageId !== undefined ? { messageId: entry.messageId } : {}),
		...(entry.layerId !== undefined ? { layerId: entry.layerId } : {}),
		...(entry.position !== undefined ? { position: entry.position } : {}),
	};
	const refs: MergeRef[] = [primaryRef, ...(entry.mergedFrom ?? [])];
	const infos: RefInfo[] = [];

	for (const ref of refs) {
		if (ref.layerId !== undefined && ref.messageId !== undefined) return null;
		if (ref.layerId !== undefined) {
			const layer = layersById.get(ref.layerId);
			if (layer === undefined || typeof layer.text !== "string") return null;
			infos.push({ kind: "layer", layer, candidates: [layer.text] });
		} else if (ref.messageId !== undefined) {
			const known = held.historyTextsByMessageId.get(ref.messageId);
			infos.push({ kind: "history", candidates: known ? [...known] : [] });
		} else {
			return null;
		}
	}

	const leftParts: AttributedPart[] = [];
	let remaining = entry.content;
	let left = 0;
	while (left < refs.length) {
		const info = infos[left]!;
		if (info.candidates.length === 0) break;
		const isLast = left === refs.length - 1;
		const matches = info.candidates.filter((text) =>
			isLast ? remaining === text : remaining.startsWith(text + MERGE_SEPARATOR),
		);
		if (matches.length > 1) return null;
		if (matches.length === 0) {
			if (info.kind === "layer") return null;
			break;
		}
		const matched = matches[0]!;
		remaining = isLast ? "" : remaining.slice(matched.length + MERGE_SEPARATOR.length);
		leftParts.push(toAttributedPart(refs[left]!, info, matched, held));
		left += 1;
	}

	if (left === refs.length) {
		return remaining === "" ? leftParts : null;
	}

	const rightPartsReversed: AttributedPart[] = [];
	let right = refs.length - 1;
	while (right > left) {
		const info = infos[right]!;
		if (info.candidates.length === 0) break;
		const matches = info.candidates.filter((text) => remaining.endsWith(MERGE_SEPARATOR + text));
		if (matches.length > 1) return null;
		if (matches.length === 0) {
			if (info.kind === "layer") return null;
			break;
		}
		const matched = matches[0]!;
		remaining = remaining.slice(0, remaining.length - matched.length - MERGE_SEPARATOR.length);
		rightPartsReversed.push(toAttributedPart(refs[right]!, info, matched, held));
		right -= 1;
	}

	if (left === right) {
		const info = infos[left]!;
		if (info.kind !== "history" || remaining.length === 0) return null;
		return [
			...leftParts,
			{ kind: "history", ref: refs[left]!, text: remaining, held: false },
			...rightPartsReversed.reverse(),
		];
	}

	return null;
}

// ─── The renderer ───────────────────────────────────────────────────────────

/** Render the `<rp_prompt>` view. Null when the payload carries no messages
 *  (the caller omits the section — the sidechat-xml null convention). */
export function renderRpPromptView(input: RpPromptViewInput): string | null {
	if (input.messages.length === 0) return null;

	const layersById = new Map<string, RpPromptViewLayer>();
	for (const layer of input.layers) layersById.set(layer.id, layer);

	const lines: string[] = [`<rp_prompt preset="${escapeXmlAttribute(input.presetName)}">`];

	/** History-entry accumulator: contiguous fully-held history entries flush
	 *  as ONE `<known layer="history" positions="…"/>` placeholder. */
	let historyRunPositions: number[] = [];
	let hasHistoryRun = false;
	const flushHistoryRun = () => {
		if (!hasHistoryRun) return;
		lines.push(renderHistoryPlaceholder(historyRunPositions));
		historyRunPositions = [];
		hasHistoryRun = false;
	};

	for (const entry of input.messages) {
		const isMerged = (entry.mergedFrom?.length ?? 0) > 0;
		if (isMerged) {
			const parts = attributeMergedParts(entry, layersById, input.heldContext);
			if (parts !== null) {
				if (parts.every((part) => part.held)) {
					if (parts.every((part) => part.kind === "history")) {
						hasHistoryRun = true;
						for (const part of parts) {
							if (part.ref.position !== undefined) historyRunPositions.push(part.ref.position);
						}
						continue;
					}
					flushHistoryRun();
					lines.push(renderMergedKnownPlaceholder(parts, entry.role));
					continue;
				}
				flushHistoryRun();
				lines.push(...renderMergedParts(parts, entry.role));
				continue;
			}
			// Indivisible fallback — cannot split without inventing boundaries or
			// losing text; preserve `entry.content` intact in one `<block>`.
			flushHistoryRun();
			lines.push(renderIndivisibleEntry(entry, layersById, input.heldContext));
			continue;
		}

		if (entry.layerId === undefined) {
			if (isHistoryHeld(entry.messageId, entry.content, input.heldContext)) {
				hasHistoryRun = true;
				if (entry.position !== undefined) historyRunPositions.push(entry.position);
				continue;
			}
			flushHistoryRun();
			lines.push(renderHistoryBlock(entry.role, entry.content, entry.position !== undefined ? [entry.position] : []));
			continue;
		}

		flushHistoryRun();
		const layer = layersById.get(entry.layerId);
		if (layer !== undefined && isLayerHeld(layer, entry.content, input.heldContext)) {
			lines.push(renderKnownLayerPlaceholder([layer], entry.role, []));
			continue;
		}
		lines.push(renderBlock(entry.layerId, entry.role, layer, entry.content));
	}
	flushHistoryRun();

	lines.push("</rp_prompt>");
	return lines.join("\n");
}

// ─── Entry renderers ────────────────────────────────────────────────────────

/** Render an indivisible merged entry without splitting or discarding text. */
function renderIndivisibleEntry(
	entry: RpPromptViewMessage,
	layersById: ReadonlyMap<string, RpPromptViewLayer>,
	held: SidechatHeldContext,
): string {
	if (entry.layerId !== undefined) {
		return renderBlock(entry.layerId, entry.role, layersById.get(entry.layerId), entry.content);
	}
	const absorbedLayers = (entry.mergedFrom ?? []).flatMap((ref) =>
		ref.layerId !== undefined ? [ref.layerId] : [],
	);
	const forcing = absorbedLayers
		.map((id) => layersById.get(id))
		.find((layer): layer is RpPromptViewLayer => layer !== undefined && !isLayerHeld(layer, layer.text ?? "", held));
	const positions = entryPositions(entry);
	if (forcing !== undefined) {
		return renderBlock(forcing.id, entry.role, forcing, entry.content, positions);
	}
	return renderHistoryBlock(entry.role, entry.content, positions);
}

/** Render a attributed mixed merge inside `<merged role="…">…</merged>`,
 *  collapsing consecutive held history parts within the same message. */
function renderMergedParts(
	parts: readonly AttributedPart[],
	role: RpPromptViewMessage["role"],
): string[] {
	const out: string[] = [`<merged role="${role}">`];
	let heldHistoryPositions: number[] = [];
	let hasHeldHistory = false;
	const flushHeldHistory = () => {
		if (!hasHeldHistory) return;
		out.push(renderHistoryPlaceholder(heldHistoryPositions));
		heldHistoryPositions = [];
		hasHeldHistory = false;
	};
	for (const part of parts) {
		if (part.kind === "history" && part.held) {
			hasHeldHistory = true;
			if (part.ref.position !== undefined) heldHistoryPositions.push(part.ref.position);
			continue;
		}
		flushHeldHistory();
		if (part.kind === "history") {
			out.push(renderHistoryBlock(role, part.text, part.ref.position !== undefined ? [part.ref.position] : []));
		} else if (part.held) {
			out.push(renderKnownLayerPlaceholder([part.layer], role, []));
		} else {
			out.push(renderBlock(part.layer.id, role, part.layer, part.text));
		}
	}
	flushHeldHistory();
	out.push("</merged>");
	return out;
}

/** A full entry: the payload text verbatim, the entry's role, `depth` only
 *  for in-chat injects, and `position`/`positions` when known on history. */
function renderBlock(
	id: string,
	role: RpPromptViewMessage["role"],
	layer: RpPromptViewLayer | undefined,
	content: string,
	positions: readonly number[] = [],
): string {
	const depth = layer?.injectionDepth;
	const posAttr = formatPositionAttribute(positions);
	return `<block id="${escapeXmlAttribute(id)}" role="${role}"${
		typeof depth === "number" ? ` depth="${depth}"` : ""
	}${posAttr}>${escapeXmlText(content)}</block>`;
}

/** A full unheld/changed history message block with known position(s). */
function renderHistoryBlock(
	role: RpPromptViewMessage["role"],
	content: string,
	positions: readonly number[],
): string {
	const posAttr = formatPositionAttribute(positions);
	return `<block id="history" role="${role}"${posAttr}>${escapeXmlText(content)}</block>`;
}

/** A placeholder for a contiguous run of verified held history entries. */
function renderHistoryPlaceholder(positions: readonly number[]): string {
	return `<known layer="history"${positions.length > 0 ? ` positions="${escapeXmlAttribute(formatPositionRanges(positions))}"` : ""}/>`;
}

/** A placeholder for a fully-held merged entry spanning non-history layers
 *  (and optionally absorbed held history positions). */
function renderMergedKnownPlaceholder(
	parts: readonly AttributedPart[],
	role: RpPromptViewMessage["role"],
): string {
	const labels: string[] = [];
	const loreTitles: string[] = [];
	const positions: number[] = [];
	for (const part of parts) {
		if (part.kind === "history") {
			if (!labels.includes("history")) labels.push("history");
			if (part.ref.position !== undefined) positions.push(part.ref.position);
			continue;
		}
		const label = HELD_LAYER_LABEL[part.layer.sourceType];
		if (label === undefined) continue;
		if (!labels.includes(label)) labels.push(label);
		if (part.layer.sourceType === PROMPT_LAYER_SOURCE_TYPE.loreEntry) {
			loreTitles.push(part.layer.sourceName);
		}
	}
	const entries = loreTitles.length > 0 ? ` entries="${escapeXmlAttribute(loreTitles.join(", "))}"` : "";
	const posAttr = positions.length > 0 ? ` positions="${escapeXmlAttribute(formatPositionRanges(positions))}"` : "";
	return `<known layer="${escapeXmlAttribute(labels.join("+"))}"${entries}${posAttr} role="${role}"/>`;
}

/** A placeholder for one or more verified held layers sharing a role. */
function renderKnownLayerPlaceholder(
	contributing: readonly RpPromptViewLayer[],
	role: RpPromptViewMessage["role"],
	positions: readonly number[],
): string {
	const labels: string[] = [];
	const loreTitles: string[] = [];
	for (const layer of contributing) {
		const label = HELD_LAYER_LABEL[layer.sourceType];
		if (label === undefined) continue;
		if (!labels.includes(label)) labels.push(label);
		if (layer.sourceType === PROMPT_LAYER_SOURCE_TYPE.loreEntry) {
			loreTitles.push(layer.sourceName);
		}
	}
	const entries = loreTitles.length > 0 ? ` entries="${escapeXmlAttribute(loreTitles.join(", "))}"` : "";
	const posAttr = positions.length > 0 ? ` positions="${escapeXmlAttribute(formatPositionRanges(positions))}"` : "";
	return `<known layer="${escapeXmlAttribute(labels.join("+"))}"${entries}${posAttr} role="${role}"/>`;
}

// ─── Positions ───────────────────────────────────────────────────────────────

function formatPositionAttribute(positions: readonly number[]): string {
	if (positions.length === 0) return "";
	const sorted = [...new Set(positions)].sort((a, b) => a - b);
	return sorted.length === 1
		? ` position="${sorted[0]}"`
		: ` positions="${escapeXmlAttribute(formatPositionRanges(sorted))}"`;
}

/** The branch positions one history payload entry covers: its own plus the
 *  position of every history message the payload's merge absorbed into it. */
function entryPositions(entry: RpPromptViewMessage): number[] {
	const positions: number[] = [];
	if (entry.position !== undefined) positions.push(entry.position);
	for (const ref of entry.mergedFrom ?? []) {
		if (ref.position !== undefined) positions.push(ref.position);
	}
	return positions;
}

/** Compress sorted positions into `a–b` ranges (single: `a`; gaps: `, `). */
function formatPositionRanges(positions: readonly number[]): string {
	const sorted = [...new Set(positions)].sort((a, b) => a - b);
	const parts: string[] = [];
	let start = sorted[0];
	let prev = sorted[0];
	for (const position of sorted.slice(1)) {
		if (position === prev + 1) {
			prev = position;
			continue;
		}
		parts.push(start === prev ? `${start}` : `${start}–${prev}`);
		start = position;
		prev = position;
	}
	if (sorted.length > 0) parts.push(start === prev ? `${start}` : `${start}–${prev}`);
	return parts.join(", ");
}
