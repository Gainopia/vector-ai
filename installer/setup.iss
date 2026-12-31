; Builds installer\vector-ai-Setup.exe. Run build.ps1, which prepares obj\setup first.
[Setup]
AppId={{6C0E7B52-3C0F-4E0B-9C55-7D1D3C9E2A41}
AppName=vector-ai
AppVersion={#Version}
AppPublisher=Gainopia
VersionInfoVersion={#Version}
DefaultDirName={autopf}\vector-ai
DisableProgramGroupPage=yes
DisableDirPage=no
; For this user only, so no administrator password is needed.
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
AppMutex=FuryVector.Server
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\vector-ai.exe
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
OutputDir=.
OutputBaseFilename=vector-ai-Setup

[Languages]
Name: "ar"; MessagesFile: "compiler:Languages\Arabic.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
ar.RemoveData=هل تريد أيضاً حذف إعداداتك المحفوظة في البرنامج؟
en.RemoveData=Also delete your saved settings?

[Tasks]
Name: desktopicon; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; Files of an older version.
Type: filesandordirs; Name: "{app}\wwwroot"
Type: filesandordirs; Name: "{app}\dotnet"
Type: files; Name: "{app}\FURY Vector.*"
Type: files; Name: "{app}\vector.ai.exe"

[Files]
Source: "..\obj\setup\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{autoprograms}\vector-ai"; Filename: "{app}\vector-ai.exe"
Name: "{autodesktop}\vector-ai"; Filename: "{app}\vector-ai.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\vector-ai.exe"; Description: "{cm:LaunchProgram,vector-ai}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if (Step = usPostUninstall) and not UninstallSilent then
    if (DirExists(ExpandConstant('{localappdata}\vector-ai')) or DirExists(ExpandConstant('{localappdata}\vector.ai')) or DirExists(ExpandConstant('{localappdata}\FURY Vector'))) and (MsgBox(CustomMessage('RemoveData'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES) then
    begin
      DelTree(ExpandConstant('{localappdata}\vector-ai'), True, True, True);
      DelTree(ExpandConstant('{localappdata}\vector.ai'), True, True, True);
      DelTree(ExpandConstant('{localappdata}\FURY Vector'), True, True, True);
    end;
end;
