import { createHash } from "node:crypto";
import { link, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { canonicalUtcInstantSchema } from "@vibe-tavern/api-contracts";
import { isProviderPlanBindingId } from "@vibe-tavern/domain";
import { z } from "zod";
import {
  hasVaultFsCode, prepareVaultRoot, readPrivateVaultFile, stagePrivateVaultFile, syncVaultDirectory,
  verifyPrivateVaultFile, VaultFileSizeError, VaultPrivacyError, type WindowsVaultOperationRunner,
} from "./provider-oauth-vault-fs.js";

/** Install-local. Never put this directory in a data export or restore. */
export const PROVIDER_OAUTH_VAULT_DIRECTORY = "local-provider-auth";
const HOST_ID_FILE = "host-id";
const HOST_ID_PATTERN = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOST_ID_MAX_BYTES = 64;
const CREDENTIAL_FILE_MAX_BYTES = 256 * 1024;

// RFC 6749 scope tokens are separated on receipt, not inferred from the request.
const scopeTokenSchema = z.string().min(1).max(256).regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/);
const opaqueTokenSchema = z.string().min(1).regex(/^[\x21-\x7E]+$/);
const credentialSchema = z.strictObject({
  registrationId: z.string().refine(isProviderPlanBindingId),
  issuer: z.string().min(1).max(2048),
  subject: z.string().min(1).max(1024),
  clientId: z.string().min(1).max(1024).refine((id) => id !== "dynamic_agent_client"),
  accessToken: opaqueTokenSchema,
  refreshToken: opaqueTokenSchema.nullable(),
  idToken: opaqueTokenSchema,
  expiresAt: canonicalUtcInstantSchema,
  scopes: z.array(scopeTokenSchema).max(128),
});
const credentialFileSchema = z.strictObject({ version: z.literal(1), credential: credentialSchema });

type Credential = z.infer<typeof credentialSchema>;
export type ProviderOAuthCredentialRecord = Readonly<Omit<Credential, "scopes">> & { readonly scopes: readonly string[] };

export interface ProviderOAuthVault {
  getHostId(): Promise<string>;
  read(registrationId: string): Promise<ProviderOAuthCredentialRecord | null>;
  save(credential: ProviderOAuthCredentialRecord): Promise<void>;
  remove(registrationId: string): Promise<void>;
}

const ERROR_MESSAGES = {
  invalid_record: "Invalid local provider credential record.",
  privacy_unavailable: "Owner-only access to local provider credentials could not be verified.",
  storage_unavailable: "Local provider credential storage is unavailable.",
} as const;

export class ProviderOAuthVaultError extends Error {
  constructor(readonly code: keyof typeof ERROR_MESSAGES) {
    super(ERROR_MESSAGES[code]);
    this.name = "ProviderOAuthVaultError";
  }
}

function credentialFileName(registrationId: string): string {
  if (!isProviderPlanBindingId(registrationId)) throw new ProviderOAuthVaultError("invalid_record");
  // Hash exact bytes so case-insensitive filesystems and device names cannot alias IDs.
  return `registration-${createHash("sha256").update(registrationId).digest("hex")}.json`;
}

function readHostId(bytes: Uint8Array): string {
  const hostId = new TextDecoder().decode(bytes);
  if (!HOST_ID_PATTERN.test(hostId)) throw new ProviderOAuthVaultError("invalid_record");
  return hostId;
}

function readCredential(bytes: Uint8Array, registrationId: string): ProviderOAuthCredentialRecord {
  try {
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const parsed = credentialFileSchema.safeParse(decoded);
    if (parsed.success && parsed.data.credential.registrationId === registrationId) return parsed.data.credential;
  } catch {
    throw new ProviderOAuthVaultError("invalid_record");
  }
  throw new ProviderOAuthVaultError("invalid_record");
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!hasVaultFsCode(error, "ENOENT")) throw error;
  }
}

async function publish(root: string, destination: string, content: string, createOnly: boolean, windowsOperation?: WindowsVaultOperationRunner): Promise<boolean> {
  const staged = join(root, `.stage-${crypto.randomUUID()}`);
  try {
    await stagePrivateVaultFile(root, staged, content, windowsOperation);
    if (createOnly) {
      // A hard link publishes the complete host ID without replacing a winner
      // from another process. It is used only for this non-secret identifier.
      try {
        await link(staged, destination);
      } catch (error) {
        if (hasVaultFsCode(error, "EEXIST")) return false;
        throw error;
      }
    } else {
      await rename(staged, destination);
    }
  } finally {
    await unlinkIfPresent(staged);
  }
  await syncVaultDirectory(root);
  return true;
}

/** The caller has already verified identity and owns this local data directory.
 * The vault checks privacy on every use; no credential is materialized into an
 * app profile, backup, log, secondary store, or failed-operation diagnostic.
 * `windowsOperation` is an OS-boundary seam for synthetic test fixtures only;
 * production callers must use the default native owner-only implementation. */
export function createProviderOAuthVault(dataDir: string, options: { windowsOperation?: WindowsVaultOperationRunner } = {}): ProviderOAuthVault {
  async function withPrivateRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
    try {
      return await run(await prepareVaultRoot(dataDir, PROVIDER_OAUTH_VAULT_DIRECTORY));
    } catch (error) {
      if (error instanceof ProviderOAuthVaultError) throw error;
      if (error instanceof VaultPrivacyError) throw new ProviderOAuthVaultError("privacy_unavailable");
      if (error instanceof VaultFileSizeError) throw new ProviderOAuthVaultError("invalid_record");
      throw new ProviderOAuthVaultError("storage_unavailable");
    }
  }

  return {
    getHostId: () => withPrivateRoot(async (root) => {
      const path = join(root, HOST_ID_FILE);
      const existing = await readPrivateVaultFile(root, path, HOST_ID_MAX_BYTES, true, options.windowsOperation);
      if (existing !== null) return readHostId(existing);
      const generated = `urn:uuid:${crypto.randomUUID()}`;
      if (await publish(root, path, generated, true, options.windowsOperation)) return generated;
      const winner = await readPrivateVaultFile(root, path, HOST_ID_MAX_BYTES, true, options.windowsOperation);
      if (winner === null) throw new ProviderOAuthVaultError("storage_unavailable");
      return readHostId(winner);
    }),
    read: async (registrationId) => {
      const fileName = credentialFileName(registrationId);
      return withPrivateRoot(async (root) => {
        const bytes = await readPrivateVaultFile(root, join(root, fileName), CREDENTIAL_FILE_MAX_BYTES, false, options.windowsOperation);
        return bytes === null ? null : readCredential(bytes, registrationId);
      });
    },
    save: async (credential) => {
      const parsed = credentialSchema.safeParse(credential);
      if (!parsed.success) throw new ProviderOAuthVaultError("invalid_record");
      const fileName = credentialFileName(parsed.data.registrationId);
      const content = JSON.stringify({ version: 1, credential: parsed.data });
      if (Buffer.byteLength(content) > CREDENTIAL_FILE_MAX_BYTES) throw new ProviderOAuthVaultError("invalid_record");
      return withPrivateRoot(async (root) => {
        const path = join(root, fileName);
        await verifyPrivateVaultFile(root, path, false, options.windowsOperation);
        await publish(root, path, content, false, options.windowsOperation);
      });
    },
    remove: async (registrationId) => {
      const fileName = credentialFileName(registrationId);
      return withPrivateRoot(async (root) => {
        const path = join(root, fileName);
        if (!(await verifyPrivateVaultFile(root, path, false, options.windowsOperation))) return;
        await unlinkIfPresent(path);
        await syncVaultDirectory(root);
      });
    },
  };
}
