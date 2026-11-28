# Lists the BGMTTS voices as 64-bit and 32-bit programs see them and speaks a sample sentence with each.
#   powershell -ExecutionPolicy Bypass -File try-voice.ps1 [-Text "..."] [-Quiet]
param([string]$Text = "Здравейте! Това е българският глас BGMTTS. Работи на вашия компютър, без интернет.", [switch]$Quiet)

$list = @'
$v = New-Object -ComObject SAPI.SpVoice
foreach ($t in $v.GetVoices()) { if ($t.GetAttribute("Vendor") -eq "BGMTTS") { $t.Id } }
'@
$ok = $true
foreach ($ps in @("$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe", "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe")) {
    $bits = if ($ps -like "*SysWOW64*") { "32-bit" } else { "64-bit" }
    $ids = & $ps -NoProfile -Command $list
    if ($ids) { Write-Host "$bits програми виждат: $($ids -replace '.*\\', '' -join ', ')" }
    else { Write-Host "$bits програми НЕ виждат гласовете BGMTTS" -ForegroundColor Red; $ok = $false }
}
if (-not $ok -or $Quiet) { exit [int](-not $ok) }

$v = New-Object -ComObject SAPI.SpVoice
# take the tokens out of the COM collection first: changing $v.Voice while enumerating GetVoices() can restart
# the enumeration (endless repetition)
$tokens = @()
$all = $v.GetVoices()
for ($i = 0; $i -lt $all.Count; $i++) { if ($all.Item($i).GetAttribute("Vendor") -eq "BGMTTS") { $tokens += $all.Item($i) } }
foreach ($t in $tokens) {
    Write-Host "Говори: $($t.GetDescription())"
    $v.Voice = $t
    $sw = [Diagnostics.Stopwatch]::StartNew()
    [void]$v.Speak($Text)
    Write-Host ("  {0:N1} s" -f $sw.Elapsed.TotalSeconds)
}
Write-Host "Готово."
