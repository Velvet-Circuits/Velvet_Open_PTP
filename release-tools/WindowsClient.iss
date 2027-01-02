; MIT - machine-wide x64 installer with explicit Windows Time lifecycle.
#ifndef PayloadDir
  #error PayloadDir must be defined
#endif
#ifndef OutputDir
  #error OutputDir must be defined
#endif
#ifndef Version
  #error Version must be defined
#endif
#ifndef ClockControl
  #error ClockControl must be defined
#endif

[Setup]
AppId={{1E2994E6-0604-4B5D-924F-23B07CE5802B}
AppName=Velvet Open PTP Windows Client
AppVersion={#Version}-preview
AppPublisher=Velvet Circuits
AppPublisherURL=https://github.com/Velvet-Circuits/Velvet_Open_PTP
DefaultDirName={autopf}\Velvet Open PTP Windows Client
DefaultGroupName=Velvet Open PTP
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UsePreviousAppDir=no
DisableDirPage=yes
AppMutex=Global\VelvetOpenPTPWindowsClientSetupAndLaunch
OutputDir={#OutputDir}
OutputBaseFilename=Velvet_Open_PTP_Windows_{#Version}-preview_x64_Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
DisableProgramGroupPage=yes
LicenseFile={#PayloadDir}\licenses\Velvet-LICENSE.txt

[Files]
Source: "{#ClockControl}"; Flags: dontcopy
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#ClockControl}"; DestDir: "{app}"; Flags: ignoreversion
Source: "Start-WebUI.cmd"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Windows PTP Client"; Filename: "{app}\VelvetPTP.exe"; WorkingDir: "{app}"
Name: "{group}\Reset administrator password"; Filename: "{app}\VelvetPTP.exe"; Parameters: "--reset-password"; WorkingDir: "{app}"
Name: "{group}\Windows PTP Client documentation"; Filename: "{app}\README.md"
Name: "{group}\Uninstall Windows PTP Client"; Filename: "{uninstallexe}"

[UninstallDelete]
Type: files; Name: "{app}\web\admin-password.json"

[Messages]
WelcomeLabel2=This preview installs the Windows PTP client in Program Files.%n%nSetup stops Windows Time (W32Time). Windows Time will be started again when the client is uninstalled. If you explicitly configure NTP peers from the Web UI, the original peer list is backed up and restored before Windows Time starts on uninstall. While PTP is managing the clock, Windows Time startup is temporarily disabled and the original startup mode is journaled for restoration. On first launch choose an administrator password; reset it from the Start menu with UAC. The launcher requests administrator approval, and PTP must be started explicitly in the Web UI.%n%nUse this installer only on an authorized PTP client computer. Stop any previous PTP client and management server gracefully before updating. Node.js 20+ must be installed separately in Program Files.

[Code]
var
  HelperExtracted: Boolean;
  FreshLease: Boolean;
  SetupSucceeded: Boolean;

function HelperPath: String;
begin
  if not HelperExtracted then begin
    ExtractTemporaryFile('VelvetPTP.exe');
    HelperExtracted := True;
  end;
  Result := ExpandConstant('{tmp}\VelvetPTP.exe');
end;

function RunSetupHelper(Mode: String): Integer;
var
  Status: Integer;
begin
  if not Exec(HelperPath, Mode, ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Status) then
    Result := -1
  else
    Result := Status;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if CompareText(ExpandConstant('{app}'), ExpandConstant('{autopf}\Velvet Open PTP Windows Client')) <> 0 then begin
    Result := 'Install into the protected default Program Files directory.';
    exit;
  end;
  { Never execute the older per-user uninstaller as an administrator. }
  if FileExists(ExpandConstant('{localappdata}\Programs\Velvet Open PTP Windows Client\unins000.exe')) then begin
    Result := 'Remove the older per-user preview from Windows Installed apps first. Configuration and logs are retained. Then run this installer again.';
    exit;
  end;
  if RunSetupHelper('--check') <> 0 then
    Result := 'Client preflight failed. See the preceding diagnostic; no Windows Time change was requested.';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Status: Integer;
begin
  if CurStep = ssInstall then begin
    Status := RunSetupHelper('--install');
    if Status = 10 then FreshLease := True
    else if Status <> 0 then begin
      MsgBox('Unable to prepare Windows Time. Setup will not proceed.', mbError, MB_OK);
      Abort;
    end;
  end;
  if CurStep = ssDone then SetupSucceeded := True;
end;

procedure DeinitializeSetup;
begin
  if FreshLease and not SetupSucceeded then begin
    if RunSetupHelper('--rollback') <> 0 then
      MsgBox('Windows Time rollback could not be confirmed. Review its status before using this machine for timing.', mbError, MB_OK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Status: Integer;
begin
  if CurUninstallStep = usUninstall then begin
    if not Exec(ExpandConstant('{app}\VelvetPTP.exe'), '--uninstall',
      ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Status) then
      Status := -1;
    if Status <> 0 then begin
      MsgBox('Uninstall was stopped: Windows Time could not be restored safely. Stop the PTP engine and management server before retrying. If peers were changed outside Velvet, review the preceding diagnostic; the protected backup has been retained.', mbError, MB_OK);
      Abort;
    end;
  end;
end;
