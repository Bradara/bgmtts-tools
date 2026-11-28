# Compiles the installer -> dist\bgmtts-setup-<version>.exe
#   powershell -ExecutionPolicy Bypass -File windows\installer\build.ps1 [-Version 0.1.0]
# Needs Inno Setup 6 (https://jrsoftware.org/isinfo.php) and build\win\root (windows\host\build_host.py).
param([string]$Version = "")
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
if (-not $Version) { $Version = (Get-Content "$root\package.json" -Raw | ConvertFrom-Json).version }
if (-not (Test-Path "$root\build\win\root\host\bgmtts_host.py")) { throw "build\win\root is missing - run windows\host\build_host.py" }
$iscc = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
          "$env:ProgramFiles\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw "Inno Setup 6 (ISCC.exe) not found" }
& $iscc /Qp "/DAppVersion=$Version" "$PSScriptRoot\bgmtts.iss"
if ($LASTEXITCODE) { throw "ISCC failed ($LASTEXITCODE)" }
Get-Item "$root\dist\bgmtts-setup-$Version.exe" | ForEach-Object { "{0} ({1:N1} MB)" -f $_.FullName, ($_.Length / 1MB) }
