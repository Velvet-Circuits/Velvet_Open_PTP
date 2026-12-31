; MIT — installer for the x64 preview ZIP; no automatic clock/service activation.
; ISCC /DPayloadDir=<extracted zip> /DOutputDir=<dist> /DVersion=0.1.1 WindowsClient.iss
#ifndef PayloadDir
  #error PayloadDir must be defined
#endif
#ifndef OutputDir
  #error OutputDir must be defined
#endif
#ifndef Version
  #error Version must be defined
#endif

[Setup]
AppId={{1E2994E6-0604-4B5D-924F-23B07CE5802B}
AppName=Velvet Open PTP Windows Client
AppVersion={#Version}-preview
AppPublisher=Velvet Circuits
AppPublisherURL=https://github.com/Velvet-Circuits/Velvet_Open_PTP
DefaultDirName={localappdata}\Programs\Velvet Open PTP Windows Client
DefaultGroupName=Velvet Open PTP
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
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
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "Start-WebUI.cmd"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Windows PTP Client"; Filename: "{app}\Start-WebUI.cmd"; WorkingDir: "{app}"
Name: "{group}\Windows PTP Client documentation"; Filename: "{app}\README.md"
Name: "{group}\Uninstall Windows PTP Client"; Filename: "{uninstallexe}"

[Messages]
WelcomeLabel2=This preview installs the Windows PTP client, local Web UI and documentation.%n%nBefore upgrading, stop the managed PTP engine and management server gracefully. The installer will not stop or start a clock process. Node.js 20+ is required separately for the Web UI.
