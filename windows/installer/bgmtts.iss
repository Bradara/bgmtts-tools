; BGMTTS — Windows installer: adds the SAPI 5 voices "BGMTTS Симона", "BGMTTS Симеон",
; "BGMTTS Симона 2" and "BGMTTS Симеон 2" (bgmtts2).
; Build: powershell -File windows\installer\build.ps1   (needs build\win\root from windows\host\build_host.py)

#ifndef AppVersion
  #define AppVersion "0.4.0"
#endif
#define Root "..\..\build\win\root"
#define Clsid "{{F9FEAB77-A8AB-4585-82BB-9239C11AFEDE}"
#define TokensKey "SOFTWARE\Microsoft\Speech\Voices\Tokens"
#define HostExe "{app}\host\python\bgmtts-host.exe"

[Setup]
AppId={{CFD173E7-26D1-4A91-9F82-DCDA134A3863}
AppName=BGMTTS
AppVerName=BGMTTS {#AppVersion}
AppVersion={#AppVersion}
AppPublisher=BGMTTS project
AppPublisherURL=https://huggingface.co/monydochev/bgmtts
AppComments=Български глас за Windows (SAPI 5), офлайн. Гласове: bgmtts от monydochev, MIT.
DefaultDirName={autopf}\BGMTTS
DefaultGroupName=BGMTTS
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
LicenseFile=..\..\LICENSE
OutputDir=..\..\dist
OutputBaseFilename=bgmtts-setup-{#AppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
UninstallDisplayName=BGMTTS — български глас (SAPI)
UninstallDisplayIcon={app}\host\python\bgmtts-host.exe
CloseApplications=no
VersionInfoVersion={#AppVersion}
VersionInfoDescription=BGMTTS — Bulgarian SAPI voices
; the stress model choice and the downloaded models are per user (HKCU, %LOCALAPPDATA%), removed on uninstall
UsedUserAreasWarning=no

[Languages]
Name: "bg"; MessagesFile: "compiler:Languages\Bulgarian.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
bg.TaskAutostart=Стартирай гласа при влизане в Windows (бърз първи отговор, ~300 MB памет)
en.TaskAutostart=Start the voice at sign-in (fast first response, ~300 MB of memory)
bg.RunNow=Стартирай гласа сега
en.RunNow=Start the voice now
bg.TryVoice=Проба на гласа BGMTTS
en.TryVoice=Try the BGMTTS voice
bg.Settings=BGMTTS — речник за ударенията
en.Settings=BGMTTS — stress model

[Tasks]
Name: "autostart"; Description: "{cm:TaskAutostart}"

[Files]
Source: "{#Root}\x64\bgmtts_sapi.dll"; DestDir: "{app}\x64"; Flags: ignoreversion restartreplace uninsrestartdelete
Source: "{#Root}\x86\bgmtts_sapi.dll"; DestDir: "{app}\x86"; Flags: ignoreversion restartreplace uninsrestartdelete 32bit
Source: "{#Root}\host\*"; DestDir: "{app}\host"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Root}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\tools\try-voice.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "..\tools\bgmtts-settings.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion

[Icons]
Name: "{group}\{cm:TryVoice}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\tools\try-voice.ps1"""; WorkingDir: "{app}"
Name: "{group}\{cm:Settings}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\tools\bgmtts-settings.ps1"""; \
  WorkingDir: "{app}"; IconFilename: "{app}\host\python\bgmtts-host.exe"

[Registry]
; COM class of the engine, 64-bit and 32-bit views
Root: HKLM64; Subkey: "Software\Classes\CLSID\{#Clsid}"; ValueType: string; ValueData: "BGMTTS SAPI engine"; Flags: uninsdeletekey
Root: HKLM64; Subkey: "Software\Classes\CLSID\{#Clsid}\InprocServer32"; ValueType: string; ValueData: "{app}\x64\bgmtts_sapi.dll"
Root: HKLM64; Subkey: "Software\Classes\CLSID\{#Clsid}\InprocServer32"; ValueType: string; ValueName: "ThreadingModel"; ValueData: "Both"
Root: HKLM32; Subkey: "Software\Classes\CLSID\{#Clsid}"; ValueType: string; ValueData: "BGMTTS SAPI engine"; Flags: uninsdeletekey
Root: HKLM32; Subkey: "Software\Classes\CLSID\{#Clsid}\InprocServer32"; ValueType: string; ValueData: "{app}\x86\bgmtts_sapi.dll"
Root: HKLM32; Subkey: "Software\Classes\CLSID\{#Clsid}\InprocServer32"; ValueType: string; ValueName: "ThreadingModel"; ValueData: "Both"

#define Voice(View, Id, Name, VoiceId, Gender) \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + """; ValueType: string; ValueData: """ + Name + """; Flags: uninsdeletekey" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + """; ValueType: string; ValueName: ""402""; ValueData: """ + Name + """" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + """; ValueType: string; ValueName: ""CLSID""; ValueData: """ + Clsid + """" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + """; ValueType: string; ValueName: ""BgmttsVoice""; ValueData: """ + VoiceId + """" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + """; ValueType: string; ValueName: ""BgmttsRoot""; ValueData: ""{app}""" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Name""; ValueData: """ + Name + """" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Language""; ValueData: ""402""" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Gender""; ValueData: """ + Gender + """" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Age""; ValueData: ""Adult""" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Vendor""; ValueData: ""BGMTTS""" + NewLine + \
  "Root: " + View + "; Subkey: """ + TokensKey + "\" + Id + "\Attributes""; ValueType: string; ValueName: ""Version""; ValueData: """ + AppVersion + """" + NewLine

; voice tokens: the 64-bit and the 32-bit SAPI read different views of HKLM\SOFTWARE
#emit Voice("HKLM64", "BGMTTS_bgBG_Woman", "BGMTTS Симона", "woman", "Female")
#emit Voice("HKLM64", "BGMTTS_bgBG_Man", "BGMTTS Симеон", "man", "Male")
#emit Voice("HKLM64", "BGMTTS_bgBG_Woman2", "BGMTTS Симона 2", "woman2", "Female")
#emit Voice("HKLM64", "BGMTTS_bgBG_Man2", "BGMTTS Симеон 2", "man2", "Male")
#emit Voice("HKLM64", "BGMTTS_bgBG_Woman3", "BGMTTS Симона 3", "woman3", "Female")
#emit Voice("HKLM32", "BGMTTS_bgBG_Woman", "BGMTTS Симона", "woman", "Female")
#emit Voice("HKLM32", "BGMTTS_bgBG_Man", "BGMTTS Симеон", "man", "Male")
#emit Voice("HKLM32", "BGMTTS_bgBG_Woman2", "BGMTTS Симона 2", "woman2", "Female")
#emit Voice("HKLM32", "BGMTTS_bgBG_Man2", "BGMTTS Симеон 2", "man2", "Male")
#emit Voice("HKLM32", "BGMTTS_bgBG_Woman3", "BGMTTS Симона 3", "woman3", "Female")

; the stress model choice of the user who uninstalls (bgmtts-settings.ps1 creates it)
Root: HKCU; Subkey: "Software\BGMTTS"; Flags: uninsdeletekey dontcreatekey

; start the host at sign-in for every user (one host per Windows session)
Root: HKLM64; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "BGMTTS host"; \
  ValueData: """{#HostExe}"" ""{app}\host\bgmtts_host.py"""; Tasks: autostart; Flags: uninsdeletevalue

[Run]
; The host is NOT started here: when the installer itself is started from an elevated program, "runasoriginaluser"
; is elevated too. The first program that speaks starts the host with its own rights (and it starts at sign-in
; with the autostart task); its pipe accepts this user's programs even if it does run elevated.
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\tools\try-voice.ps1"""; \
  Description: "{cm:TryVoice}"; Flags: nowait runasoriginaluser postinstall unchecked

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM bgmtts-host.exe"; Flags: runhidden; RunOnceId: "StopHost"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\host"
Type: filesandordirs; Name: "{localappdata}\BGMTTS\models"

[Code]
procedure StopHosts();
var
  rc: Integer;
begin
  { all sessions: the files of a running host cannot be replaced }
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM bgmtts-host.exe', '', SW_HIDE, ewWaitUntilTerminated, rc);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopHosts();
  Result := '';
end;

// ISCC /DDUMP writes the preprocessed script to build\win (to check the generated [Registry] lines)
#ifdef DUMP
#expr SaveToFile(AddBackslash(SourcePath) + "..\..\build\win\bgmtts.preprocessed.iss")
#endif
