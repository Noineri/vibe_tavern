import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_OAUTH_VAULT_DIRECTORY, type ProviderOAuthCredentialRecord } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import { createFixtureVault } from "./provider-oauth-vault-io-fixture.js";

const record: ProviderOAuthCredentialRecord = {
  registrationId: "reg_fixture", issuer: "https://issuer.example.test", subject: "synthetic-subject",
  clientId: "synthetic-client", accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
  idToken: "synthetic-id", expiresAt: "2026-12-02T12:42:00.000Z", scopes: ["openid"],
};

describe("provider OAuth synthetic OS I/O fixture", () => {
  test("keeps the vault's file publication and restart while counting native-boundary calls", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-vault-io-fixture-"));
    const first = createFixtureVault(root);
    const hostId = await first.vault.getHostId();
    await first.vault.save(record);
    const reopened = createFixtureVault(root);
    expect(await reopened.vault.getHostId()).toBe(hostId);
    expect(await reopened.vault.read(record.registrationId)).toEqual(record);
    expect((await readdir(join(root, PROVIDER_OAUTH_VAULT_DIRECTORY))).length).toBe(2);
    if (process.platform === "win32") {
      expect(first.operations).toEqual(["read", "stage", "verify", "stage"]);
      expect(reopened.operations).toEqual(["read", "read"]);
    } else {
      expect(first.operations).toEqual([]);
    }
  });
});
