import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createDb, ProviderOAuthStore } from "@vibe-tavern/db";
import { createProviderOAuthVault, PROVIDER_OAUTH_VAULT_DIRECTORY, type ProviderOAuthCredentialRecord } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import { runWindowsVaultOperation } from "../src/domain/providers/siwc/provider-oauth-vault-windows.js";
import { snapshotDatabase } from "../src/domain/update/update-db-snapshot.js";

const CREDS = {
  registrationId: "reg_Alpha", issuer: "https://issuer.example.test", subject: "subject-one", clientId: "issued-client-one",
  accessToken: "synthetic-access-marker", refreshToken: "synthetic-refresh-marker", idToken: "synthetic-id-marker",
  expiresAt: "2026-12-02T12:42:00.000Z", scopes: ["openid", "chatgpt.tokens.use.direct"],
} satisfies ProviderOAuthCredentialRecord;
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function createFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-siwc-vault-"));
  const root = join(dataDir, PROVIDER_OAUTH_VAULT_DIRECTORY);
  const reopen = () => createProviderOAuthVault(dataDir);
  return { dataDir, root, vault: reopen(), reopen };
}

/** Native NTFS reader/check separate from the code under test. No fixture credentials go to a command line. */
async function windowsAcl(path: string, script: string, step: "directory inspection" | "file inspection" | "file mutation") {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error("Windows test requires its native PowerShell");
  const child = (() => {
    try { return Bun.spawn({
    cmd: [join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`],
    // An inherited PowerShell 7 module path can break the Get-Acl provider in Windows PowerShell 5.1; use isolated environment and direct .NET metadata instead.
    env: { SystemRoot: systemRoot, WINDIR: systemRoot, VT_VAULT_TEST_PATH: path, VT_VAULT_TEST_DIRECTORY: step === "directory inspection" ? "1" : "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
    }); } catch { throw new Error(`${step}: native child spawn failed`); }
  })();
  const [body, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code, `${step}: native child exit`).toBe(0);
  return body.trim() === "private" ? "private" : "not private";
}

const EXPECT_PRIVATE_ACL = `
  $acl = if ($env:VT_VAULT_TEST_DIRECTORY -eq "1") { [IO.Directory]::GetAccessControl($env:VT_VAULT_TEST_PATH) } else { [IO.File]::GetAccessControl($env:VT_VAULT_TEST_PATH) }
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  $others = @($rules | Where-Object { $_.IdentityReference -ne $sid })
  if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -eq $sid -and $acl.AreAccessRulesProtected -and $rules.Count -gt 0 -and $others.Count -eq 0) { 'private' } else { 'not private' }
`;

const GRANT_EVERYONE_READ = `
  $acl = [IO.File]::GetAccessControl($env:VT_VAULT_TEST_PATH)
  $guest = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($guest, 'Read', 'Allow')
  $acl.AddAccessRule($rule)
  [IO.File]::SetAccessControl($env:VT_VAULT_TEST_PATH, $acl)
`;

describe("local provider credential vault", () => {
  test("creates a single independent UUIDv4 host ID even on overlapping first use and restart", async () => {
    const { root, vault, reopen } = await createFixture();
    const other = reopen();
    const [first, simultaneous] = await Promise.all([vault.getHostId(), other.getHostId()]);
    expect(first).toMatch(HOST_ID);
    expect(simultaneous).toBe(first);
    expect(await reopen().getHostId()).toBe(first);
    expect(await readdir(root)).toEqual(["host-id"]);
    expect(await (await createFixture()).vault.getHostId()).not.toBe(first);
  });

  test("round-trips and atomically replaces a complete set with no staging files left", async () => {
    const { root, vault, reopen } = await createFixture();
    await vault.save(CREDS);
    const reopened = reopen();
    expect(await reopened.read(CREDS.registrationId)).toEqual(CREDS);
    const replacement = { ...CREDS, accessToken: "next-access-marker", refreshToken: "next-refresh-marker", scopes: ["openid"], expiresAt: "2026-12-02T13:42:00.000Z" };
    const [concurrent] = await Promise.all([reopened.read(CREDS.registrationId), vault.save(replacement)]);
    expect(concurrent).toEqual(concurrent?.accessToken === CREDS.accessToken ? CREDS : replacement);
    expect(await reopened.read(CREDS.registrationId)).toEqual(replacement);
    expect(await readdir(root)).toHaveLength(1);
  });

  test("isolates exact registration IDs on case-insensitive filesystems and removes just the selected set", async () => {
    const { vault } = await createFixture();
    const other = { ...CREDS, registrationId: "reg_alpha", clientId: "issued-other-client", refreshToken: null };
    await vault.save(CREDS);
    await vault.save(other);
    await vault.remove(CREDS.registrationId);
    expect(await vault.read(CREDS.registrationId)).toBeNull();
    expect(await vault.read(other.registrationId)).toEqual(other);
    await expect(vault.read("../fake")).rejects.toMatchObject({ code: "invalid_record" });
  });

  test("verifies native owner-only directory/file permissions and fails closed if a file becomes readable by others", async () => {
    const { root, vault } = await createFixture();
    await vault.save(CREDS).catch(() => { throw new Error("owner save: failed"); });
    const ownerRecord = await vault.read(CREDS.registrationId).catch(() => { throw new Error("owner read: failed"); });
    expect(isDeepStrictEqual(ownerRecord, CREDS), "owner read: record matches").toBe(true);
    const files = await readdir(root);
    expect(files, "initial file set").toHaveLength(1);
    const path = join(root, files[0]!);
    if (process.platform === "win32") {
      expect(await windowsAcl(root, EXPECT_PRIVATE_ACL, "directory inspection"), "directory inspection: ACL").toBe("private");
      expect(await windowsAcl(path, EXPECT_PRIVATE_ACL, "file inspection"), "file inspection: ACL").toBe("private");
      await windowsAcl(path, GRANT_EVERYONE_READ, "file mutation");
    } else {
      expect((await lstat(root)).mode & 0o777).toBe(0o700);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      await chmod(path, 0o644);
    }
    const originalBytes = await readFile(path);
    const refusalResult = (operation: Promise<unknown>) => operation.then(
      () => "resolved",
      (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "privacy_unavailable" ? "privacy_unavailable" : "other rejection",
    );
    expect(await refusalResult(vault.read(CREDS.registrationId)), "modified file: read refusal").toBe("privacy_unavailable");
    expect(await refusalResult(vault.save({ ...CREDS, accessToken: "must-not-replace" })), "modified file: write refusal").toBe("privacy_unavailable");
    expect(await readdir(root), "modified file: unchanged file set").toEqual(files);
    expect((await readFile(path)).equals(originalBytes), "modified file: unchanged bytes").toBe(true);
  });

  test("declines to create credentials inside an unprotected root or follow a redirected vault directory", async () => {
    const { dataDir, root, vault } = await createFixture();
    await mkdir(root);
    if (process.platform !== "win32") await chmod(root, 0o755);
    await expect(vault.save(CREDS)).rejects.toMatchObject({ code: "privacy_unavailable" });
    expect(await readdir(root)).toEqual([]);
    const redirected = await createFixture();
    const destination = join(dataDir, "outside");
    await mkdir(destination, { mode: 0o700 });
    await symlink(destination, redirected.root, process.platform === "win32" ? "junction" : "dir");
    await expect(redirected.vault.save(CREDS)).rejects.toMatchObject({ code: "privacy_unavailable" });
    expect(await readdir(destination)).toEqual([]);
  });

  test("Windows native metadata distinguishes missing files from unsafe kinds and redirected ancestors", async () => {
    if (process.platform !== "win32") return;
    const { dataDir, root, vault } = await createFixture();
    await vault.getHostId();
    const host = join(root, "host-id");
    expect((await runWindowsVaultOperation(root, join(root, "absent"), "read", 1024)).kind).toBe("missing");
    expect((await runWindowsVaultOperation(root, root, "read", 1024)).kind).toBe("unsafe");
    expect((await runWindowsVaultOperation(host, host, "read", 1024)).kind).toBe("unsafe");
    const redirected = join(dataDir, "redirected");
    await symlink(root, redirected, "junction");
    expect((await runWindowsVaultOperation(root, redirected, "read", 1024)).kind).toBe("unsafe");
    expect((await runWindowsVaultOperation(join(redirected, "nested"), host, "read", 1024)).kind).toBe("unsafe");
  });

  test("rejects a malformed replacement without writing it or echoing token values in the error", async () => {
    const { root, vault } = await createFixture();
    await vault.save(CREDS);
    const bad = { ...CREDS, scopes: ["openid scope"], leakedValue: "different-secret-marker" };
    const failed = await vault.save(bad).then(() => null, (error: unknown) => error);
    expect(failed).toMatchObject({ code: "invalid_record" });
    expect(String(failed)).not.toContain("secret-marker");
    expect(await vault.read(CREDS.registrationId)).toEqual(CREDS);
    const files = await readdir(root);
    expect(files).toHaveLength(1);
    // Truncate the existing private file without relaxing its permissions.
    await Bun.write(join(root, files[0]!), '{"refreshToken":"corrupt-secret-marker"');
    const readError = await vault.read(CREDS.registrationId).then(() => null, (error: unknown) => error);
    expect(readError).toMatchObject({ code: "invalid_record" });
    expect(String(readError)).not.toContain("corrupt-secret-marker");
  });

  test("the real updater's SQLite snapshot contains account metadata but no vault secrets or host ID", async () => {
    const { dataDir, vault } = await createFixture();
    const dbPath = join(dataDir, "vibe-tavern.db");
    const db = await createDb(dbPath);
    await new ProviderOAuthStore(db).saveRegistration({
      id: CREDS.registrationId, issuer: CREDS.issuer, subject: CREDS.subject, clientId: CREDS.clientId,
      email: null, displayLabel: "Synthetic account",
    });
    const hostId = await vault.getHostId();
    await vault.save(CREDS);
    const snapshot = await snapshotDatabase(dbPath, dataDir, "siwc-test");
    expect(snapshot.ok).toBe(true);
    if (!snapshot.path) throw new Error("Expected the real pre-update DB snapshot");
    for (const path of [dbPath, snapshot.path]) {
      const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
      for (const privateValue of [CREDS.accessToken, CREDS.refreshToken, CREDS.idToken, hostId]) {
        expect(bytes.includes(privateValue)).toBe(false);
      }
    }
    expect(Buffer.from(await Bun.file(snapshot.path).arrayBuffer()).includes(CREDS.clientId)).toBe(true);
  });
});
