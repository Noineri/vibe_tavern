import type { LorebookRuntimeApi } from "../contract/runtime-api.js";
import type { StoreContainer, CreateLoreEntryData, UpdateLoreEntryData } from "@vibe-tavern/db";
import type {
	BulkContentCleanupWarning,
	BulkContentCounts,
	BulkContentItemResult,
	BulkContentResponse,
	BulkLorebookActionRequest,
	BulkLoreEntryActionRequest,
} from "@vibe-tavern/api-contracts";
import { notFound } from "../../shared/errors.js";
import { importLorebook } from "../../domain/lorebook/lorebook-import-service.js";
import { exportLorebookToStWithWarnings } from "@vibe-tavern/import-export";

export class LorebookAdapter implements LorebookRuntimeApi {
	constructor(private readonly stores: StoreContainer) {}

	// ─── Lorebook CRUD ──────────────────────────────────────────────────

	listAllLorebooks = () => this.stores.lorebooks.listAllLorebooks();

	listLorebooks = (scopeType: string, ownerId?: string) =>
		this.stores.lorebooks.listLorebooksByScope(scopeType, ownerId);

	listParticipatingLorebooks = async (chatId: string) => {
		// Fail-closed: the chat's character/persona pairing defines the bindings —
		// an unknown chat has no participating set.
		const chat = await this.stores.chats.getById(chatId);
		if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
		return this.stores.lorebooks.listParticipatingForChat(chat.characterId, chat.personaId, chatId);
	};

	createLorebook = (body: { name: string; description?: string; scopeType: string; links?: Array<{ targetType: string; targetId: string }>; chatId?: string; scanDepth?: number; tokenBudget?: number; tokenBudgetPercent?: number | null; recursiveScanning?: boolean }) =>
		this.stores.lorebooks.createLorebook(body);

	updateLorebookMeta = (lorebookId: string, body: { name?: string; description?: string; scanDepth?: number; tokenBudget?: number; tokenBudgetPercent?: number | null; recursiveScanning?: boolean; enabled?: boolean; scopeType?: string }) =>
		this.stores.lorebooks.updateLorebook(lorebookId, body);

	deleteLorebook = async (lorebookId: string) => {
		await this.stores.lorebooks.deleteLorebook(lorebookId);
	};

	// ─── Bulk content actions (BC-22) ───────────────────────────────────

	/**
	 * Delete / enable / disable several whole lorebooks — one outcome per input
	 * ID (BULK_CONTENT_ACTIONS_PLAN.md Wave 2.1; request/result shapes are
	 * BC-11's `bulkLorebookActionRequestSchema` / `bulkContentResponseSchema`).
	 *
	 * Delete reuses `deleteLorebook` per admitted ID — the SAME awaited path
	 * the single DELETE route uses, so the leftover-file cleanup
	 * (`content.deleteEntity`) stays single-sourced (BC-21 header: no store-level
	 * book bulk delete by design). Absent books are per-item "already-absent".
	 *
	 * Cleanup warnings are factual and DB-level only (BC-11; since SU-5/B
	 * lorebooks have NO file mirror, so a file-sync warning must never exist):
	 * entries that cascaded with the book ("cascaded-children") and link rows
	 * referencing the removed book ("dangling-refs-cleaned"), attached only
	 * when the book actually carried them.
	 *
	 * A store throw is re-read before reporting: row gone (a follow-up cleanup
	 * failed after the row delete) reports applied — never a failed delete for
	 * a completed deletion; row still present reports the honest per-item
	 * failed("internal") — a store error is never swallowed into a success.
	 */
	bulkMutateLorebooks = async (body: BulkLorebookActionRequest): Promise<BulkContentResponse> => {
		if (body.action === "delete") {
			const results: BulkContentItemResult[] = [];
			for (const id of body.lorebookIds) {
				results.push(await this.bulkDeleteOneLorebook(id));
			}
			return { status: "done", result: { results, counts: tallyBulkItemResults(results) } };
		}
		const result = await this.stores.lorebooks.bulkSetLorebooksEnabled(body.lorebookIds, body.enabled === true);
		return { status: "done", result };
	};

	private bulkDeleteOneLorebook = async (id: string): Promise<BulkContentItemResult> => {
		if (!(await this.stores.lorebooks.getLorebook(id))) {
			return { id, outcome: "already-absent" };
		}
		// Pre-delete reads make the warnings factual: the cascade claims describe
		// rows that actually go with THIS book.
		const hadEntries = (await this.stores.lorebooks.listEntries(id)).length > 0;
		const hadLinks = (await this.stores.lorebooks.getLinks(id)).length > 0;
		const warnings: BulkContentCleanupWarning[] = [
			...(hadEntries ? ["cascaded-children" as const] : []),
			...(hadLinks ? ["dangling-refs-cleaned" as const] : []),
		];
		try {
			await this.deleteLorebook(id);
		} catch {
			if (await this.stores.lorebooks.getLorebook(id)) {
				// The delete itself was refused — the row still exists.
				return { id, outcome: "failed", reason: "internal" };
			}
			// The row is gone: the throw came from a follow-up cleanup after the
			// delete landed. Falls through to applied — never a failed delete.
		}
		return { id, outcome: "applied", ...(warnings.length > 0 ? { warnings } : {}) };
	};

	duplicateLorebook = (lorebookId: string, overrides?: { name?: string; scopeType?: string; characterId?: string | null; personaId?: string | null }) =>
		this.stores.lorebooks.duplicateLorebook(lorebookId, overrides);

	exportLorebook = async (lorebookId: string) => {
		const lorebook = await this.stores.lorebooks.getLorebook(lorebookId);
		if (!lorebook) throw new Error(`Lorebook '${lorebookId}' not found`);
		const entries = await this.stores.lorebooks.listEntries(lorebookId);
		// Pure serializer lives next to its inverse (importStLorebookJson) in the
		// import-export package; the store stays DB-only. Its structural read
		// contract accepts store entities without casting and returns any named
		// ST-export deviations alongside the download data.
		return exportLorebookToStWithWarnings(lorebook, entries);
	};

	getLorebookLinks = (lorebookId: string) =>
		this.stores.lorebooks.getLinks(lorebookId);

	setLorebookLinks = (lorebookId: string, links: Array<{ targetType: string; targetId: string }>) =>
		this.stores.lorebooks.setLinks(lorebookId, links);

	// ─── Lore entries ───────────────────────────────────────────────────

	createLoreEntry = (lorebookId: string, body: Record<string, unknown>) =>
		this.stores.lorebooks.createEntry(lorebookId, body as CreateLoreEntryData);

	updateLoreEntry = (_lorebookId: string, entryId: string, body: Record<string, unknown>) =>
		this.stores.lorebooks.updateEntry(entryId, body as UpdateLoreEntryData);

	deleteLoreEntry = (_lorebookId: string, entryId: string) =>
		this.stores.lorebooks.deleteEntry(entryId);

	/**
	 * Delete / enable / disable selected entries of ONE book, or set ONE prompt
	 * role on them (BC-22 + BLR-1; request is BC-11's
	 * `bulkLoreEntryActionRequestSchema`, a discriminated union on `action`).
	 * The route already proved the body's `lorebookId` equals the path's scope
	 * key, so the path value drives the store call. The store scope-checks
	 * every ID against that book inside the write transaction (BC-21): a
	 * foreign ID refuses the whole request with zero writes, surfaced here as
	 * the typed conflict arm with a UI-safe detail sentence — the store's
	 * `foreignEntryId` field folds into `detail` because the wire conflict
	 * schema is strict over exactly `conflict` + `detail`. The `setRole` arm
	 * dispatches to the store's role-only bulk method (BLR-1: writes only
	 * `role` + the ordinary updatedAt; disabled entries included; entries
	 * already at the role report "unchanged" with no write); the union's
	 * discriminated `action` narrows that arm's REQUIRED role with no cast.
	 * The client parses the body status-independently.
	 */
	bulkMutateLoreEntries = async (lorebookId: string, body: BulkLoreEntryActionRequest): Promise<BulkContentResponse> => {
		const result = body.action === "setRole"
			? await this.stores.lorebooks.bulkSetEntriesRole(lorebookId, body.role, body.entryIds)
			: await this.stores.lorebooks.bulkMutateEntries(lorebookId, body.action, body.entryIds);
		if (result.status === "conflict") {
			return {
				status: "conflict",
				conflict: result.conflict,
				detail: `Entry '${result.foreignEntryId}' does not belong to lorebook '${lorebookId}'.`,
			};
		}
		return { status: "done", result: result.result };
	};

	listLoreEntries = (lorebookId: string) =>
		this.stores.lorebooks.listEntries(lorebookId);

	reorderLoreEntries = (lorebookId: string, updates: Array<{ id: string; sortOrder: number; position?: string }>) =>
		this.stores.lorebooks.reorderEntries(lorebookId, updates);

	testLoreActivation = async (lorebookId: string, body: { text: string }) => {
		const entries = await this.stores.lorebooks.listEntries(lorebookId);
		const activated = entries.filter(e =>
			e.enabled && e.keys.some(k => k && body.text.toLowerCase().includes(k.toLowerCase()))
		);
		return { activatedIds: activated.map(e => e.id), totalEntries: entries.length };
	};

	importLorebook = (lorebookId: string | null, body: { format: string; data: unknown; mode: string; scopeType?: string; characterId?: string; personaId?: string; chatId?: string; fallbackName?: string; enabled?: boolean }) =>
		importLorebook(this.stores, lorebookId, body);
}

/**
 * fork #1 of the tally derivation in packages/db/src/stores/lorebook-bulk-actions.ts
 * (`tally` is private there; the package graph db ← domain only forbids
 * importing it, and BC-22 must not edit packages/db — BC-21 owns that file).
 * Counts must equal the per-item tally — same discriminants and key names as
 * BC-11's `bulkContentCountsSchema` refinement, so `bulkContentResultSchema`
 * accepts the block unchanged. Needed only for the book-delete path, which
 * composes per-ID outcomes the store never sees as one result.
 */
function tallyBulkItemResults(results: ReadonlyArray<BulkContentItemResult>): BulkContentCounts {
	const counts: BulkContentCounts = { applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 };
	for (const item of results) {
		if (item.outcome === "applied") counts.applied += 1;
		else if (item.outcome === "unchanged") counts.unchanged += 1;
		else if (item.outcome === "already-absent") counts.alreadyAbsent += 1;
		else counts.failed += 1;
	}
	return counts;
}
