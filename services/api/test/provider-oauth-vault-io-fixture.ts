import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createProviderOAuthVault } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import type { WindowsVaultOperationRunner } from "../src/domain/providers/siwc/provider-oauth-vault-fs.js";

/** Synthetic-only filesystem adapter at the Windows OS helper boundary. The
 * vault still serializes, stages, publishes and reopens real files; native
 * owner-only ACL creation and refusal are covered by provider-oauth-vault.test.
 * Never use this fixture with non-synthetic credentials. */
export function createFixtureVault(dataDir: string) {
  const operations: string[] = [];
  const windowsOperation: WindowsVaultOperationRunner = async (root, path, operation, limit, content) => {
    operations.push(operation);
    await mkdir(root, { recursive: true });
    if (operation === "stage") {
      if (content === undefined) return { kind: "unsafe" };
      await writeFile(path, content, { flag: "wx" });
      return { kind: "ok", bytes: new Uint8Array() };
    }
    try {
      if (!(await stat(path)).isFile()) return { kind: "unsafe" };
      if (operation === "verify") return { kind: "ok", bytes: new Uint8Array() };
      const bytes = await readFile(path);
      return bytes.length > limit ? { kind: "oversized" } : { kind: "ok", bytes };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      throw error;
    }
  };
  return { vault: createProviderOAuthVault(dataDir, { windowsOperation }), operations };
}
