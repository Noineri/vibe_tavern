import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, statfs, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runWindowsVaultOperation } from "./provider-oauth-vault-windows.js";

export class VaultPrivacyError extends Error {}
export class VaultFileSizeError extends Error {}

const OWNER_DIRECTORY_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;
const FILE_PERMISSION_BITS = 0o777;
const OTHER_WRITE_BITS = 0o022;
const STICKY_BIT = 0o1000;

// Native Linux filesystems with real Unix ownership/modes. Do not assume the
// same guarantees on network, FUSE, or FAT-style emulated permission mounts.
const LINUX_LOCAL_FILESYSTEMS = new Set([
  0xef53,     // ext2/3/4
  0x9123683e, // btrfs
  0x58465342, // XFS
  0x2fc12fc1, // ZFS
  0xf2f52010, // F2FS
  0x794c7630, // overlayfs
  0x01021994, // tmpfs
]);

export function hasVaultFsCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function assertTrustedPosixParents(parent: string): Promise<void> {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new VaultPrivacyError();
  for (let current = parent; ; current = dirname(current)) {
    const s = await lstat(current);
    if (!s.isDirectory() || (s.uid !== uid && s.uid !== 0)
      || ((s.mode & OTHER_WRITE_BITS) !== 0 && (s.mode & STICKY_BIT) === 0)) throw new VaultPrivacyError();
    if (dirname(current) === current) break;
  }

  if (process.platform === "linux") {
    if (!LINUX_LOCAL_FILESYSTEMS.has((await statfs(parent)).type >>> 0)) throw new VaultPrivacyError();
  } else if (process.platform === "darwin") {
    const df = Bun.spawn({ cmd: ["/bin/df", "-l", parent], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    if (await df.exited !== 0) throw new VaultPrivacyError();
  } else {
    throw new VaultPrivacyError();
  }
}

async function assertNoMacAcl(path: string): Promise<void> {
  // Darwin extended ACLs can grant access beyond POSIX mode bits. Refuse any
  // extended ACL rather than trying to infer its effective permissions.
  if (process.platform !== "darwin") return;
  const ls = Bun.spawn({ cmd: ["/bin/ls", "-lde", path], env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [output, code] = await Promise.all([new Response(ls.stdout).text(), ls.exited]);
  const lines = output.trimEnd().split("\n");
  if (code !== 0 || lines.length !== 1 || !/^[d-][rwx-]{9}[@ ]/.test(lines[0] ?? "")) throw new VaultPrivacyError();
}

function assertPosixPrivate(s: Stats, mode: number): void {
  if (s.uid !== process.geteuid?.() || (s.mode & FILE_PERMISSION_BITS) !== mode) throw new VaultPrivacyError();
}

export async function prepareVaultRoot(dataDir: string, directoryName: string): Promise<string> {
  try {
    const parent = await realpath(dataDir);
    const root = join(parent, directoryName);
    // Windows validates the native drive, directory, and file handle in the
    // same helper operation, and installs a protected ACL when creating them.
    if (process.platform === "win32") return root;
    await assertTrustedPosixParents(parent);
    try {
      await mkdir(root, { mode: OWNER_DIRECTORY_MODE });
    } catch (error) {
      if (!hasVaultFsCode(error, "EEXIST")) throw error;
    }
    const s = await lstat(root);
    if (!s.isDirectory()) throw new VaultPrivacyError();
    assertPosixPrivate(s, OWNER_DIRECTORY_MODE);
    await assertNoMacAcl(root);
    return root;
  } catch {
    throw new VaultPrivacyError();
  }
}

async function readPosixFile<T>(path: string, allowHostIdLink: boolean, read: (fd: FileHandle, s: Stats) => Promise<T>): Promise<T | null> {
  let fd: FileHandle | undefined;
  try {
    // lstat avoids opening a device/FIFO; O_NOFOLLOW and fstat check the
    // handle again before any read, including after a concurrent rename.
    const candidate = await lstat(path);
    if (!candidate.isFile()) throw new VaultPrivacyError();
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await fd.stat();
    if (!opened.isFile() || (!allowHostIdLink && opened.nlink > 1)) throw new VaultPrivacyError();
    assertPosixPrivate(opened, OWNER_FILE_MODE);
    await assertNoMacAcl(path);
    return await read(fd, opened);
  } catch (error) {
    if (hasVaultFsCode(error, "ENOENT")) return null;
    if (hasVaultFsCode(error, "ELOOP") || hasVaultFsCode(error, "EACCES") || hasVaultFsCode(error, "EPERM")) throw new VaultPrivacyError();
    throw error;
  } finally {
    await fd?.close();
  }
}

export type WindowsVaultOperationRunner = typeof runWindowsVaultOperation;

async function windowsFileOperation(root: string, path: string, operation: "read" | "verify" | "stage", limit: number, content?: string, runner: WindowsVaultOperationRunner = runWindowsVaultOperation) {
  const result = await runner(root, path, operation, limit, content);
  if (result.kind === "ok") return result.bytes;
  if (result.kind === "missing") return null;
  if (result.kind === "oversized") throw new VaultFileSizeError();
  throw new VaultPrivacyError();
}

export async function verifyPrivateVaultFile(root: string, path: string, hostFile: boolean, runner?: WindowsVaultOperationRunner): Promise<boolean> {
  if (process.platform === "win32") return (await windowsFileOperation(root, path, "verify", 0, undefined, runner)) !== null;
  return (await readPosixFile(path, hostFile, async () => true)) === true;
}

export async function readPrivateVaultFile(root: string, path: string, maxBytes: number, hostFile: boolean, runner?: WindowsVaultOperationRunner): Promise<Uint8Array | null> {
  if (process.platform === "win32") return windowsFileOperation(root, path, "read", maxBytes, undefined, runner);
  return readPosixFile(path, hostFile, async (fd, s) => {
    if (s.size > maxBytes) throw new VaultFileSizeError();
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await fd.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new VaultFileSizeError();
    return buffer.subarray(0, total);
  });
}

export async function stagePrivateVaultFile(root: string, path: string, content: string, runner?: WindowsVaultOperationRunner): Promise<void> {
  if (process.platform === "win32") {
    if ((await windowsFileOperation(root, path, "stage", 0, content, runner)) === null) throw new VaultPrivacyError();
    return;
  }
  const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, OWNER_FILE_MODE);
  try {
    assertPosixPrivate(await fd.stat(), OWNER_FILE_MODE);
    await assertNoMacAcl(path);
    await fd.writeFile(content);
    await fd.sync();
  } finally {
    await fd.close();
  }
}

export async function syncVaultDirectory(root: string): Promise<void> {
  if (process.platform !== "linux") return;
  const fd = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
