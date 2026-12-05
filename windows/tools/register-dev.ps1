# Per-user DEVELOPMENT registration of the BGMTTS SAPI engine (no admin rights needed).
#
# SAPI lists only voices under HKLM, so these voices do NOT appear in voice lists; programs that create the token
# by id (windows\sapi-engine\test\sapi_test.exe) can use them. For a normal installation use the installer.
#
#   powershell -ExecutionPolicy Bypass -File windows\tools\register-dev.ps1            # register
#   powershell -ExecutionPolicy Bypass -File windows\tools\register-dev.ps1 -Packaged  # use build\win\root (the
#                                                                                       installed layout)
#   powershell -ExecutionPolicy Bypass -File windows\tools\register-dev.ps1 -Remove    # remove everything again
param([switch]$Remove, [switch]$Packaged)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
$pkg = "$root\build\win\root"
$dll64 = if ($Packaged) { "$pkg\x64\bgmtts_sapi.dll" } else { "$root\build\win\sapi\x64\bgmtts_sapi.dll" }
$dll32 = if ($Packaged) { "$pkg\x86\bgmtts_sapi.dll" } else { "$root\build\win\sapi\x86\bgmtts_sapi.dll" }
$clsid = "{F9FEAB77-A8AB-4585-82BB-9239C11AFEDE}"
$tokens = "HKCU:\Software\BGMTTS-dev\Tokens"

if ($Remove) {
    # COM class (64-bit view and the 32-bit view under WOW6432Node)
    foreach ($k in "HKCU:\Software\Classes\CLSID\$clsid", "HKCU:\Software\Classes\WOW6432Node\CLSID\$clsid") {
        if (Test-Path $k) { Remove-Item $k -Recurse -Force }
    }
    if (Test-Path "HKCU:\Software\BGMTTS-dev") { Remove-Item "HKCU:\Software\BGMTTS-dev" -Recurse -Force }
    Write-Host "removed the per-user development registration"
    return
}

foreach ($d in $dll64, $dll32) { if (-not (Test-Path $d)) { throw "missing $d - run windows\sapi-engine\build.ps1" } }
& "$env:WINDIR\System32\regsvr32.exe" /s /n /i:user $dll64; if ($LASTEXITCODE) { throw "regsvr32 x64 failed" }
& "$env:WINDIR\SysWOW64\regsvr32.exe" /s /n /i:user $dll32; if ($LASTEXITCODE) { throw "regsvr32 x86 failed" }

$hostCmd = ""
if (-not $Packaged) {
    $py = "$root\.venv\Scripts\pythonw.exe"
    if (-not (Test-Path $py)) { throw "missing $py (python -m venv .venv + bgmtts wheel)" }
    $hostCmd = "`"$py`" `"$root\windows\host\bgmtts_host.py`" --models `"$root\build\assets`""
}

foreach ($v in @(
    @{ Id = "BGMTTS_bgBG_Woman"; Name = "BGMTTS Симона"; Voice = "woman"; Gender = "Female" },
    @{ Id = "BGMTTS_bgBG_Man"; Name = "BGMTTS Симеон"; Voice = "man"; Gender = "Male" },
    @{ Id = "BGMTTS_bgBG_Woman2"; Name = "BGMTTS Симона 2"; Voice = "woman2"; Gender = "Female" },
    @{ Id = "BGMTTS_bgBG_Man2"; Name = "BGMTTS Симеон 2"; Voice = "man2"; Gender = "Male" },
    @{ Id = "BGMTTS_bgBG_Woman3"; Name = "BGMTTS Симона 3"; Voice = "woman3"; Gender = "Female" })) {
    $k = "$tokens\$($v.Id)"
    New-Item -Path "$k\Attributes" -Force | Out-Null
    Set-ItemProperty $k -Name "(default)" -Value $v.Name
    Set-ItemProperty $k -Name "402" -Value $v.Name
    Set-ItemProperty $k -Name "CLSID" -Value $clsid
    Set-ItemProperty $k -Name "BgmttsVoice" -Value $v.Voice
    if ($Packaged) {
        Set-ItemProperty $k -Name "BgmttsRoot" -Value $pkg
        Remove-ItemProperty $k -Name "BgmttsHostCommand" -ErrorAction SilentlyContinue
    } else {
        Set-ItemProperty $k -Name "BgmttsHostCommand" -Value $hostCmd
        Remove-ItemProperty $k -Name "BgmttsRoot" -ErrorAction SilentlyContinue
    }
    $attr = @{ Name = $v.Name; Language = "402"; Gender = $v.Gender; Age = "Adult"; Vendor = "BGMTTS" }
    foreach ($a in $attr.GetEnumerator()) { Set-ItemProperty "$k\Attributes" -Name $a.Key -Value $a.Value }
    Write-Host "token HKEY_CURRENT_USER\Software\BGMTTS-dev\Tokens\$($v.Id)"
}
if ($Packaged) { Write-Host "root: $pkg (installed layout)" } else { Write-Host "host: $hostCmd" }
