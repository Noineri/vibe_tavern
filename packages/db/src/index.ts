export * from './db-schema.js';
export { characterVersionDocumentFromSql, characterVersionSqlColumns } from './stores/character-projection.js';
export { canonicalJsonString } from './file-store.js';
export { createDb, closeAllDbs, openedDatabases, resolveMigrationsFolder, type AppDb, type DbTransaction } from './db-connection.js';
export { readSchemaVersion } from './schema-version.js';
export { enableTestDbTemplate, type CreateDbOptions } from './db-template.js';
export { runTraceStorageConversion, isTraceStorageConversionRunning, TRACE_STORAGE_CONVERSION_MARKER, type TraceStorageConversionOptions, type TraceStorageConversionStats } from './trace-storage-converter.js';
export { vacuumTraceStorageOnce, vacuumDatabase, markTraceStorageVacuumed, TRACE_STORAGE_VACUUM_MARKER, type TraceStorageVacuumOptions } from './trace-storage-vacuum.js';
export { readDbstatTableSizes, tableHasRows } from './storage-usage.js';
export { PromptTraceStore, type PromptTrace, type SaveTraceData, type TraceCleanupByteEstimate } from './stores/prompt-trace-store.js';
export {
  createStoreContainer,
  IncrementingStoreIdGenerator,
  resolveStoreRuntime,
  SystemStoreClock,
  type StoreClock,
  type StoreContainer,
  type StoreIdGenerator,
  type StoreRuntimeOptions,
} from './persistence.js';
export { createFileStore, renameWithRetry, writeFileAtomic, STORAGE_FOLDERS, IMAGE_EXTENSIONS, type FileStore, type StorageFolder } from './file-store.js';
export { ContentStore } from './content-store.js';
export {
  auditStorageDivergence,
  type DivergenceClass,
  type DivergenceClassCounts,
  type EntityDivergence,
  type StorageDivergenceAuditInput,
  type StorageDivergenceReport,
} from './storage-divergence-audit.js';
export {
  buildContextSearchIndex,
  DEFAULT_SEARCH_LIMIT,
  type ContextChannel,
  type ContextMatchKind,
  type ContextSearchIndex,
  type ContextSearchOptions,
  type ContextSearchResult,
  type IndexedContextRecord,
} from './context-search-index.js';

// VTF codecs — exposed for the Vibe MD editor sync core (apps/web) and other
// consumers that need to parse/serialize the canonical profile.md document
// (structural pinning, body ↔ prose-field bridging). The folder facade below
// remains server-side (store-facing); only the leaf codecs are re-exported.
export {
  parseProfileMd,
  serializeProfileMd,
  splitFrontmatter,
  DEFAULT_MES_EXAMPLE_MODE,
  DEFAULT_DEPTH,
  type VtfProfile,
  type ProfileMd,
  type ParsedProfile,
  type FrontmatterEntry,
  type BodySection,
} from './vtf/profile-md.js';
export {
  readInstructions,
  writeInstructions,
  EMPTY_INSTRUCTIONS,
  type VtfInstructions,
} from './vtf/instructions.js';
export {
  packMonolith,
  unpackMonolith,
  serializeCharacterFolder,
  parseCharacterFolder,
  // The ONE Character → VtfProfile mapping, exported for the co-author card
  // baseline: the Apply-time live projection must derive through the same
  // composition `CharacterStore.getProfileMdText` uses, never a hand-read of
  // the row's fields (which would word null/"" differently than the codec).
  profileFromCharacter,
  type VtfCharacterContent,
  type FolderFileEntry,
} from './vtf/index.js';
export {
  compileGreetingsInline,
  splitGreetingsInline,
  greetingsFromCharacter,
  characterFromGreetings,
  type VtfGreeting,
} from './vtf/greetings.js';
export * from './stores/index.js';
export {
  migrateToReadableFolders,
  type MigrationStep,
  type ArchivedFlatFile,
  type ReadableFolderMigrationReport,
  type ReadableFolderMigrationOptions,
} from './migration/readable-folders.js';
