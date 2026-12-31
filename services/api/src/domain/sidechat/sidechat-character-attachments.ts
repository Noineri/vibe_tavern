/**
 * Sidechat `@` character file snapshots (SIDECHAT_ATTACHMENT_AND_TOOL_DISPLAY_REPORT,
 * Step 5): resolve selected character identities into ordinary immutable
 * markdown file attachments stored through the existing asset service, so they
 * ride the standard sent-file lifecycle (view, summarize, exclude, delete,
 * reload, edit-last, regenerate, and branch fork) without creating a permanent
 * thread `contextLinks` entry.
 *
 * Uses `CharacterStore.getProfileMdText` — the canonical VTF `profile.md`
 * projection (frontmatter `name`, `tags`, `creator`, `character_version`,
 * `creator_notes`, `vt.mes_example_*`, plus `# PERSONALITY`, `# SCENARIO`,
 * `# EXAMPLES`) — omitting `vt.storage_id`, arbitrary `extensions`,
 * `stOriginalJson`, avatar metadata, and raw storage paths.
 */

import { characterSnapshotFileName, type Attachment, type ExperienceCopilotThreadId } from "@vibe-tavern/domain";
import type { CharacterStore, ExperienceCopilotStore } from "@vibe-tavern/db";
import { isChatOwnedAgentThread } from "../agent/agent-thread-owner.js";
import { RpSyncThreadNotChatOwnedError } from "./rp-sync.js";

/** Upload seam backed by `AssetService.upload` in production. */
export type SidechatTextAttachmentUploader = (file: {
	name: string;
	content: string;
	mimeType: string;
}) => Promise<{ assetId: string; tokenCount?: number }>;

export interface SidechatCharacterAttachmentDeps {
	readonly experienceCopilot: Pick<ExperienceCopilotStore, "getById">;
	readonly characters: Pick<CharacterStore, "getProfileMdText">;
	readonly getCharacterById?: (id: string) => Promise<{ id: string; name: string } | null>;
	readonly uploadTextAttachment?: SidechatTextAttachmentUploader;
}

/** Resolve character selections once at send time into ordinary text-file
 *  attachments. Dangling IDs are skipped (matching preset behavior); duplicate
 *  IDs in one send snapshot once while distinct IDs sharing a display name
 *  each keep their own snapshot and asset. Every created assetId is reported
 *  via `onAssetCreated` immediately after upload so pre-save aborts or errors
 *  can clean up unreferenced files. */
export async function resolveSidechatCharacterAttachments(
	deps: SidechatCharacterAttachmentDeps,
	threadId: ExperienceCopilotThreadId,
	selections: readonly { characterId: string }[],
	options: {
		signal?: AbortSignal;
		onAssetCreated?: (assetId: string) => void;
	} = {},
): Promise<Attachment[]> {
	if (selections.length === 0) return [];
	const thread = await deps.experienceCopilot.getById(threadId);
	if (thread === null || !isChatOwnedAgentThread(thread) || thread.branchId === null) {
		throw new RpSyncThreadNotChatOwnedError(threadId);
	}
	if (!deps.getCharacterById || !deps.uploadTextAttachment) {
		throw new Error("Sidechat character attachment snapshot storage is not configured.");
	}
	const seen = new Set<string>();
	const snapshots: Attachment[] = [];
	for (const selection of selections) {
		if (seen.has(selection.characterId)) continue;
		seen.add(selection.characterId);
		options.signal?.throwIfAborted();
		const character = await deps.getCharacterById(selection.characterId);
		if (character === null) continue;
		const markdown = await deps.characters.getProfileMdText(character.id);
		options.signal?.throwIfAborted();
		const fileName = characterSnapshotFileName(character.name);
		const uploaded = await deps.uploadTextAttachment({
			name: fileName,
			content: markdown,
			mimeType: "text/markdown",
		});
		options.onAssetCreated?.(uploaded.assetId);
		options.signal?.throwIfAborted();
		snapshots.push({
			id: crypto.randomUUID(),
			assetId: uploaded.assetId,
			type: "file",
			name: fileName,
			mimeType: "text/markdown",
			sizeBytes: Buffer.byteLength(markdown, "utf8"),
			...(uploaded.tokenCount !== undefined ? { tokenCount: uploaded.tokenCount } : {}),
		});
	}
	return snapshots;
}

/** Delete assets created during a turn that failed or aborted before the user
 *  message row committed. Checks persisted references first so a committed
 *  row (or fork copy) can never lose its backing file. */
export async function cleanupUnreferencedCreatedAssets(
	store: Pick<ExperienceCopilotStore, "getById"> & {
		hasMessageAttachmentAssetReference?: (assetId: string) => Promise<boolean>;
	},
	assetIds: readonly string[],
	cleanup?: (assetId: string) => void | Promise<void>,
): Promise<void> {
	if (!cleanup || assetIds.length === 0) return;
	for (const assetId of new Set(assetIds)) {
		const referenced = store.hasMessageAttachmentAssetReference
			? await store.hasMessageAttachmentAssetReference(assetId)
			: false;
		if (!referenced) await cleanup(assetId);
	}
}
