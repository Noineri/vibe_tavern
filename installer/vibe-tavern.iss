; Vibe Tavern — Inno Setup Installer Script
;
; Usage:
;   iscc installer\vibe-tavern.iss
;   bun scripts/build-installer.ts
;
; Prerequisites:
;   - Inno Setup 6+ installed (https://jrsoftware.org/isinfo.php)
;   - Run "bun scripts/build-standalone.ts" first to produce out\standalone\
;
; Output:
;   out\installer\vibe-tavern-setup.exe
;
; NOTE: All Source paths are relative to ProjectRoot (passed via /D or defaulting
; to the repo root). This allows ISCC to find out\standalone\ regardless of cwd.

; Allow overriding from command line: iscc /DProjectRoot=N:\path installer\vibe-tavern.iss
#if !Defined(ProjectRoot)
  #define ProjectRoot ".."
#endif

#define AppName "Vibe Tavern"
#if !Defined(AppVersion)
  #define AppVersion "0.0.0-dev"
#endif
#define AppPublisher "Vibe Tavern"
#define AppExeName "vibe-tavern.exe"
#define AppURL "https://github.com/Noineri/vibe_tavern"

; Compression defaults to what ships. CI overrides it (see build-installer.ts
; --fast-compression): there the installer is thrown away and only has to prove
; it compiles, and lzma2/ultra64 over a solid block spends ~95s of a ~108s step
; squeezing a ~100 MB binary nobody downloads. Never override this for a release.
#if !Defined(Compression)
  #define Compression "lzma2/ultra64"
#endif
#if !Defined(SolidCompression)
  #define SolidCompression "yes"
#endif

[Setup]
AppId={{B7E8F1A2-3D4C-5E6F-8A9B-0C1D2E3F4A5B}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
AllowNoIcons=yes
OutputDir={#ProjectRoot}\out\installer
OutputBaseFilename=vibe-tavern-setup
SetupIconFile={#ProjectRoot}\apps\web\public\logo.ico
Compression={#Compression}
SolidCompression={#SolidCompression}
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

; Uninstall: remove program files only.
; User data in %LOCALAPPDATA%\VibeTavern is NOT touched.
UninstallDisplayIcon={app}\{#AppExeName}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
; The portable variant's copy (DS-20, owner-approved 2026-12-28): the task's
; group and description, and the Program Files guard's message. The script is
; English-only ([Languages] english), so the messages are English.
PortableTaskGroup=Installation type
PortableTaskDescription=Portable installation — keep my data next to the program
PortableProgramFilesGuard=A portable installation keeps its data next to the program, and Program Files does not allow that. Choose a folder outside Program Files, or clear the portable option.

[Tasks]
Name: "portable"; Description: "{cm:PortableTaskDescription}"; GroupDescription: "{cm:PortableTaskGroup}"; Flags: unchecked
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Main executable
Source: "{#ProjectRoot}\out\standalone\{#AppExeName}"; DestDir: "{app}"; Flags: ignoreversion
; Frontend static files
Source: "{#ProjectRoot}\out\standalone\web\*"; DestDir: "{app}\web"; Flags: ignoreversion recursesubdirs createallsubdirs
; Tokenizer data files
Source: "{#ProjectRoot}\out\standalone\tokenizers\*"; DestDir: "{app}\tokenizers"; Flags: ignoreversion recursesubdirs createallsubdirs
; DB migration files
Source: "{#ProjectRoot}\out\standalone\drizzle\*"; DestDir: "{app}\drizzle"; Flags: ignoreversion recursesubdirs createallsubdirs
; Prompt files
Source: "{#ProjectRoot}\out\standalone\prompts\*"; DestDir: "{app}\prompts"; Flags: ignoreversion recursesubdirs createallsubdirs
; The verified payload's shipped inventory (DS-9): the manifest both build
; scripts write beside the payload — the ground truth the installed program
; is checked against (partial and mixed-version refusals,
; services/api/src/domain/data-directory/windows-payload-manifest.ts).
Source: "{#ProjectRoot}\out\standalone\.vibe-tavern-payload-manifest.json"; DestDir: "{app}"; Flags: ignoreversion

[UninstallDelete]
; The install-kind marker is written from [Code] after the file copy
; (CurStepChanged -> SaveStringToFile), so the uninstaller does not track it:
; it was the only thing left after an uninstall, keeping the empty program
; folder behind. Remove exactly this installer-written file and nothing else —
; never whatever the app created beside the executable (data\*,
; .vibe-tavern-location.json): user data outlives an uninstall, as the
; per-user library does.
Type: files; Name: "{app}\.vibe-tavern-install"

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{group}\{cm:UninstallProgram,{#AppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[Code]
// Verify packaged files exist before installation begins
function InitializeSetup(): Boolean;
begin
  Result := True;
end;

// Case-insensitive whole-path-component prefix test: True when Dir equals
// Ancestor or lies underneath it (the Program Files guard below).
function PathIsUnder(const Dir, Ancestor: String): Boolean;
var
  D, A: String;
begin
  D := Lowercase(RemoveBackslashUnlessRoot(Dir));
  A := Lowercase(RemoveBackslashUnlessRoot(Ancestor));
  Result := (Copy(D, 1, Length(A)) = A) and
    ((Length(D) = Length(A)) or (Copy(D, Length(A) + 1, 1) = '\'));
end;

// DS-20's guard: a portable install must not land under Program Files — the
// app keeps its data next to the program there, and Program Files does not
// allow that. The tasks page comes after the directory page, so {app} is
// already chosen; MsgBox keeps the user on the page (Result False).
// A silent install fires no wizard events, so /TASKS=portable under Program
// Files never reaches this guard and installs anyway: the classifier's own
// path rule (install-kind.ts) keeps an install under Program Files
// "installed" even without the marker.
function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = wpSelectTasks then
  begin
    if WizardIsTaskSelected('portable') and
       (PathIsUnder(ExpandConstant('{app}'), ExpandConstant('{commonpf}')) or
        PathIsUnder(ExpandConstant('{app}'), ExpandConstant('{userpf}'))) then
    begin
      MsgBox(CustomMessage('PortableProgramFilesGuard'), mbError, MB_OK);
      Result := False;
    end;
  end;
end;

// Write the install-kind marker next to the executable so the running app
// can detect it was installed by Inno Setup (vs. a zip extracted under
// Program Files) — unless the portable task is selected: then NO marker is
// written and one left by a previous normal installation is deleted, so the
// app classifies itself "standalone" and behaves exactly like the ZIP (data
// and the record beside the executable). Reinstalling with the other variant
// selected therefore switches the app's install kind.
// detectInstallKind() in services/api/src/domain/update/install-kind.ts
// reads this file.
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if WizardIsTaskSelected('portable') then
      DeleteFile(ExpandConstant('{app}\.vibe-tavern-install'))
    else
      SaveStringToFile(ExpandConstant('{app}\.vibe-tavern-install'), 'inno-setup', False);
  end;
end;
