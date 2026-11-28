# Builds bgmtts_sapi.dll for x64 and x86 with MSVC (NMake) -> build\win\sapi\<arch>\bgmtts_sapi.dll
#   powershell -ExecutionPolicy Bypass -File windows\sapi-engine\build.ps1 [-Config Release|Debug]
param([string]$Config = "Release", [string[]]$Arch = @("x64", "x86"))
$ErrorActionPreference = "Stop"
$src = $PSScriptRoot
$root = (Resolve-Path "$src\..\..").Path
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw "Visual Studio with C++ tools not found" }
$vcvars = Join-Path $vs "VC\Auxiliary\Build\vcvarsall.bat"
foreach ($a in $Arch) {
    $vcArch = @{ x64 = "x64"; x86 = "x64_x86" }[$a]
    $bdir = Join-Path $root "build\win\sapi-obj\$a"
    $out = Join-Path $root "build\win\sapi\$a"
    New-Item -ItemType Directory -Force $bdir, $out | Out-Null
    $cmd = "`"$vcvars`" $vcArch >nul && cmake -S `"$src`" -B `"$bdir`" -G `"NMake Makefiles`" -DCMAKE_BUILD_TYPE=$Config " +
           "-DCMAKE_LIBRARY_OUTPUT_DIRECTORY=`"$out`" -DCMAKE_RUNTIME_OUTPUT_DIRECTORY=`"$out`" >nul && cmake --build `"$bdir`""
    cmd /c $cmd
    if ($LASTEXITCODE -ne 0) { throw "build failed for $a" }
    Write-Host "$a -> $out\bgmtts_sapi.dll"
}
