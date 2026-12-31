import { join } from "node:path";

// PowerShell 5.1 ships with Windows. The .NET Framework overloads set the DACL
// in the create call, and checking a FileStream checks the handle we actually use.
// Only paths/control data go into the environment: secret bytes use private pipes.
const OWNER_ONLY_IO = String.raw`
$trace = $env:VT_SIWC_VAULT_TRACE -eq '1'
if ($trace) { $clock = [Diagnostics.Stopwatch]::StartNew() }
function Trace-Phase($phase) {
  if ($trace) { [Console]::Error.WriteLine(('{0} {1}' -f $phase, $clock.ElapsedMilliseconds)) }
}
Trace-Phase 'entry'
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
  Trace-Phase 'drive'
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  Trace-Phase 'sid'
  for ($dir = [IO.Path]::GetDirectoryName($root); $dir; $dir = [IO.Path]::GetDirectoryName($dir)) {
    $attributes = [IO.File]::GetAttributes($dir)
    if (-not ($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected parent' }
  }

  Trace-Phase 'parents'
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
    try { $attributes = [IO.File]::GetAttributes($path) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { Trace-Phase 'work'; exit 2 }
    if (($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected vault file' }
    $share = [IO.FileShare]::Read -bor [IO.FileShare]::Delete
    try { $stream = [IO.FileStream]::new($path, 'Open', 'Read', $share) } catch [IO.FileNotFoundException] { Trace-Phase 'work'; exit 2 }
    try {
      Assert-OwnerOnly ($stream.GetAccessControl())
      if ($op -eq 'read') {
        if ($stream.Length -gt $limit) { Trace-Phase 'work'; exit 4 }
        $stream.CopyTo([Console]::OpenStandardOutput())
      }
    } finally { $stream.Dispose() }
  }
  Trace-Phase 'work'
  exit 0
} catch { Trace-Phase 'work'; exit 3 }
`;

type ChildTracePhase = "entry" | "drive" | "sid" | "parents" | "work";
type WindowsVaultTracePhase = "spawn" | "exit" | "drain" | `arrival-${ChildTracePhase}` | `child-${ChildTracePhase}`;
type WindowsVaultTrace = (phase: WindowsVaultTracePhase, elapsedMs: number) => void;

async function traceWindowsStderr(stream: ReadableStream<Uint8Array>, trace: WindowsVaultTrace, started: number): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    pending += decoder.decode(value, { stream: true });
    if (pending.length > 4096) { pending = ""; continue; }
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const match = /^(entry|drive|sid|parents|work) (\d{1,9})\r?$/.exec(line);
      if (!match) continue;
      const phase = match[1] as ChildTracePhase;
      trace(`arrival-${phase}`, performance.now() - started);
      trace(`child-${phase}`, Number(match[2]));
    }
  }
}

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
  trace?: WindowsVaultTrace,
): Promise<WindowsVaultResult> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return { kind: "unsafe" };
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const started = performance.now();
  const processHandle = Bun.spawn({
    cmd: [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", OWNER_ONLY_IO],
    // Detached or packaged servers may have no console for this child to inherit.
    windowsHide: true,
    env: {
      ...(trace ? { VT_SIWC_VAULT_TRACE: "1" } : {}),
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      VT_SIWC_VAULT_ROOT: root,
      VT_SIWC_VAULT_PATH: path,
      VT_SIWC_VAULT_OPERATION: operation,
      VT_SIWC_VAULT_LIMIT: String(content === undefined ? limit : Buffer.byteLength(content)),
    },
    stdin: content === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: trace ? "pipe" : "ignore",
  });
  trace?.("spawn", performance.now() - started);
  const traceDone = trace && processHandle.stderr ? traceWindowsStderr(processHandle.stderr, trace, started) : Promise.resolve();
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
  const [bytes, exitCode] = await Promise.all([
    new Response(processHandle.stdout).bytes().then((bytes) => { trace?.("drain", performance.now() - started); return bytes; }),
    processHandle.exited.then((code) => { trace?.("exit", performance.now() - started); return code; }),
    writeInput().catch(() => undefined), traceDone,
  ]);
  if (exitCode === 0) return { kind: "ok", bytes };
  if (exitCode === 2) return { kind: "missing" };
  if (exitCode === 4) return { kind: "oversized" };
  return { kind: "unsafe" };
}
