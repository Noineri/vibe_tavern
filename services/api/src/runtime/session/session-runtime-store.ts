import { createStoreContainer, type StoreContainer } from '@vibe-tavern/db';
import { resolve } from 'node:path';

function resolveRootDir(): string {
  return resolve(process.env.VIBE_TAVERN_ROOT_DIR ?? process.cwd());
}

function resolveDataDir(rootDir: string, dataDir?: string): string {
  if (dataDir) return resolve(dataDir);
  if (process.env.VIBE_TAVERN_DATA_DIR) return resolve(process.env.VIBE_TAVERN_DATA_DIR);
  return resolve(rootDir, 'data');
}

function resolveDbPath(rootDir: string, resolvedDataDir: string): string {
  const configuredDbPath = process.env.VIBE_TAVERN_DB_PATH;
  if (configuredDbPath) return resolve(rootDir, configuredDbPath);
  return resolve(resolvedDataDir, 'vibe-tavern.db');
}

export interface RuntimeStorePaths {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
}

export function resolveRuntimeStorePaths(dataDir?: string): RuntimeStorePaths {
  const rootDir = resolveRootDir();
  const resolvedDataDir = resolveDataDir(rootDir, dataDir);
  return {
    rootDir,
    dataDir: resolvedDataDir,
    dbPath: resolveDbPath(rootDir, resolvedDataDir),
  };
}

/** The store-open decisions a caller can hand the boot. The storage-reconcile
 *  field is the restore-point gate's decision (see packages/db
 *  BootDataPassesOptions): present → the gated pass runs at the end of
 *  createDb; absent → it is skipped entirely (tests, scripts). A denied gate
 *  refuses the start before the store opens — no restore point, no start
 *  (owner decision 2026-12-07) — so it never reaches this option. `onOpened`
 *  (SU-12/A1) travels straight into createDb and fires the moment the
 *  database FILE is open — before migrations and the storage update — so the
 *  server reports `store-opened` from the real open, not from the open
 *  returning. */
export interface CreateRuntimeStoreOptions {
  readonly storageReconcile?: { readonly dataDir: string };
  readonly onOpened?: () => void;
}

export async function createRuntimeStore(dataDir?: string, options?: CreateRuntimeStoreOptions): Promise<StoreContainer> {
  const paths = resolveRuntimeStorePaths(dataDir);

  console.log(`[db] Database: ${paths.dbPath}`);
  // The options ride straight into createDb — the only one that matters here
  // is the storage-reconcile gate decision (see BootDataPassesOptions): the
  // server's restore-point gate has already decided before this store opens.
  // Callers without options (tests, scripts) never run the gated pass.
  return await createStoreContainer(paths.dbPath, paths.dataDir, options);
}
