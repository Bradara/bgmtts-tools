# Builds everything for Windows: models, SAPI engine (x64 + x86), packaged host, installer.
#   powershell -ExecutionPolicy Bypass -File windows\build-all.ps1
# Output: dist\bgmtts-setup-<version>.exe
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..").Path
Set-Location $root
$env:PYTHONIOENCODING = "utf-8"
$py = "$root\.venv2\Scripts\python.exe"
if (-not (Test-Path $py)) { throw "missing .venv2 (python -m venv .venv2; .venv2\Scripts\pip install third_party\bgmtts2-model\bgmtts2-0.4.0-py3-none-any.whl)" }

& $py -I scripts\build_assets.py;                              if ($LASTEXITCODE) { throw "build_assets failed" }
& powershell -NoProfile -ExecutionPolicy Bypass -File windows\sapi-engine\build.ps1; if ($LASTEXITCODE) { throw "sapi build failed" }
& $py -I windows\host\build_host.py --check;                   if ($LASTEXITCODE) { throw "host build/check failed" }
& powershell -NoProfile -ExecutionPolicy Bypass -File windows\installer\build.ps1;   if ($LASTEXITCODE) { throw "installer failed" }
