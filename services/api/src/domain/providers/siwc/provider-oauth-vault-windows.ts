import { join } from "node:path";

// PowerShell 5.1 ships with Windows. The .NET Framework overloads set the DACL
// in the create call, and checking a FileStream checks the handle we actually use.
// Only paths/control data go into the environment: secret bytes use private pipes.
const OWNER_ONLY_IO = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = $env:VT_SIWC_VAULT_ROOT
$path = $env:VT_SIWC_VAULT_PATH
$op = $env:VT_SIWC_VAULT_OPERATION
$limit = [int]$env:VT_SIWC_VAULT_LIMIT

function Assert-OwnerOnly($acl) {
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($owner.Value -ne $sid.Value -or -not $acl.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'Unprotected ACL' }
  $rule = $rules[0]
  if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { throw 'Unprotected ACL' }
}

try {
  if ($root -notmatch '^[A-Za-z]:\\') { throw 'Not a local drive path' }
  $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
  if ($drive.DriveType -notin @('Fixed', 'Removable') -or $drive.DriveFormat -notin @('NTFS', 'ReFS')) { throw 'Cannot prove local ACL support' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  for ($dir = [IO.Path]::GetDirectoryName($root); $dir; $dir = [IO.Path]::GetDirectoryName($dir)) {
    $attributes = [IO.File]::GetAttributes($dir)
    if (-not ($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected parent' }
  }

  if (-not [IO.Directory]::Exists($root)) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetOwner($sid)
    $security.SetAccessRuleProtection($true, $false)
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inheritance, 'None', 'Allow'))
    [void][IO.Directory]::CreateDirectory($root, $security)
  }
  $attributes = [IO.File]::GetAttributes($root)
  if (-not ($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected vault directory' }
  Assert-OwnerOnly ([IO.Directory]::GetAccessControl($root))

  if ($op -eq 'stage') {
    $security = [Security.AccessControl.FileSecurity]::new()
    $security.SetOwner($sid)
    $security.SetAccessRuleProtection($true, $false)
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $stream = [IO.FileStream]::new($path, 'CreateNew', 'FullControl', 'None', 4096, 'None', $security)
    try {
      Assert-OwnerOnly ($stream.GetAccessControl())
      [Console]::OpenStandardInput().CopyTo($stream)
      if ($stream.Length -ne $limit) { throw 'Incomplete credential write' }
      $stream.Flush($true)
    } finally { $stream.Dispose() }
  } else {
    try { $attributes = [IO.File]::GetAttributes($path) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { exit 2 }
    if (($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected vault file' }
    $share = [IO.FileShare]::Read -bor [IO.FileShare]::Delete
    try { $stream = [IO.FileStream]::new($path, 'Open', 'Read', $share) } catch [IO.FileNotFoundException] { exit 2 }
    try {
      Assert-OwnerOnly ($stream.GetAccessControl())
      if ($op -eq 'read') {
        if ($stream.Length -gt $limit) { exit 4 }
        $stream.CopyTo([Console]::OpenStandardOutput())
      }
    } finally { $stream.Dispose() }
  }
  exit 0
} catch { exit 3 }
`;

type WindowsVaultOperation = "stage" | "read" | "verify";
type WindowsVaultResult =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "missing" | "unsafe" | "oversized" };

export async function runWindowsVaultOperation(
  root: string,
  path: string,
  operation: WindowsVaultOperation,
  limit: number,
  content?: string,
): Promise<WindowsVaultResult> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return { kind: "unsafe" };
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const processHandle = Bun.spawn({
    cmd: [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", OWNER_ONLY_IO],
    // Detached or packaged servers may have no console for this child to inherit.
    windowsHide: true,
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      VT_SIWC_VAULT_ROOT: root,
      VT_SIWC_VAULT_PATH: path,
      VT_SIWC_VAULT_OPERATION: operation,
      VT_SIWC_VAULT_LIMIT: String(content === undefined ? limit : Buffer.byteLength(content)),
    },
    stdin: content === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const writeInput = async () => {
    if (content === undefined || !processHandle.stdin) return;
    try {
      processHandle.stdin.write(content);
    } finally {
      await processHandle.stdin.end();
    }
  };
  // A failed ACL check may close the pipe without consuming the input. The
  // child verifies the exact byte count before returning success.
  const [bytes, exitCode] = await Promise.all([new Response(processHandle.stdout).bytes(), processHandle.exited, writeInput().catch(() => undefined)]);
  if (exitCode === 0) return { kind: "ok", bytes };
  if (exitCode === 2) return { kind: "missing" };
  if (exitCode === 4) return { kind: "oversized" };
  return { kind: "unsafe" };
}
