import type { AssemblePromptResponse } from "@vibe-tavern/domain";

export function buildEmptyPromptTrace(): AssemblePromptResponse {
  return {
    layers: [],
    tokenAccounting: {},
    activatedLoreEntries: [],
    scriptInjections: [],
    retrievedMemories: [],
    finalPayload: {},
  };
}

export * from "./domain/chat/chat-application-service.js";
export * from "./domain/prompt/prompt-assembly-service.js";
export type { AppType } from "./api/routes/index.js";
export type { RecoveryStatusResponse } from "./api/contract/recovery-api.js";
export type { RecoveryBackupsResponse } from "./api/contract/recovery-api.js";
export type { RecoveryRestoreResponse } from "./api/contract/recovery-api.js";
// BR-10: the Data section's wire shapes, TYPE-only re-exports (type imports
// vanish from the web bundle — the barrel's value exports stay server-only).
export type { BackupValidateWireResponse, BackupRestoreStatus } from "./api/contract/backup-api.js";
export type { RestorableArchive, RestorableArchiveKind } from "./api/contract/backup-api.js";
// RV-11: the merge accounting rides BackupRestoreStatus (`mergeAccounting`)
// and the live merge's answer — the ONE declaration, re-exported for the
// client (type-only, like every wire shape above).
export type { MergeAccounting, MergePreviewDriftReason } from "./api/contract/backup-api.js";
// RV-15: the prior-install surface's wire shapes — the inventory row, its
// two kinds and its stable blocked reasons (type-only, like every wire
// shape above).
export type { PriorInstallEntry, PriorInstallBlockedReason, PriorInstallKind } from "./api/contract/backup-api.js";
// OF-13: the running restore preparation's step facts — the progress routes'
// wire answer and the step codes the interface words (type-only, like every
// wire shape above).
export type { RestoreProgressWireResponse } from "./api/contract/backup-api.js";
export type { RestoreProgressStep } from "./domain/backup/restore-progress.js";
export type { StorageUsageReport, TraceCleanupPreview, TraceCleanupResult } from "./api/contract/storage-api.js";
// RV-14: the run request (scope + preview token) and the three-way
// compaction status — the client seam and the cleanup block read both.
export type { TraceCleanupRunRequest } from "./api/contract/storage-api.js";
export type { TraceCleanupCompaction, TraceCleanupToken } from "./domain/storage/trace-cleanup.js";
// Image-gen static capability table: lives in the DOMAIN leaf
// (packages/domain/src/imagegen-capabilities.ts) — NOT re-exported from this
// barrel. apps/web imports it from @vibe-tavern/domain directly: this barrel
// exposes the full server surface (db, bun:sqlite), and any browser-side
// import through it breaks the web bundle (caught by dev-server tests,
// 2026-09-14). API-side code keeps importing it from the image-gen registry,
// which re-exports the domain table.
