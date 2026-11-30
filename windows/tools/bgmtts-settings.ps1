# BGMTTS — the stress model ("речник") of the Windows voices: choose it, download base/large with progress, delete.
#   powershell -ExecutionPolicy Bypass -File bgmtts-settings.ps1                 # window
#   ... -File bgmtts-settings.ps1 -Status | -Model base [-Download] | -Remove base   # command line
# Per user, without admin rights: models in %LOCALAPPDATA%\BGMTTS\models, the choice in HKCU\Software\BGMTTS
# (StressModel). The voice host loads the chosen model before the next reading (windows/host/bgmtts_host.py).
param([ValidateSet("small", "base", "large")][string]$Model = "", [switch]$Download,
      [ValidateSet("base", "large")][string]$Remove = "", [switch]$Status)

$ErrorActionPreference = "Stop"
# monydochev/bgmtts, the same files and revisions as the browser extensions (core/models.js); a file that did not
# change keeps its revision. A model of an older revision has another size, so it shows as not downloaded.
$Models = [ordered]@{
    small = @{ Title = "Малък · 18 MB (вграден)"; File = "stress_small.onnx"; Bytes = 18430612; Builtin = $true }
    base  = @{ Title = "Среден · 100 MB"; File = "stress_base.onnx"; Bytes = 100648995
               Rev = "0bc570f9fd43ba1844fdce72d5249c2b53450fe5"
               Sha = "bc64b1a562d969001268b67d5cbd6812ed598224fe4e0251e8806848978040ec" }
    large = @{ Title = "Голям · 240 MB"; File = "stress_large.onnx"; Bytes = 238771807
               Rev = "d7e561f8da91dba67e0dd7c9b047ff6ea59a83d9"
               Sha = "f757c2845b333499b15f5266e7dd171f9ae1b5d75f24d098ff481364d76a5cd9" }
}
$Dir = Join-Path $env:LOCALAPPDATA "BGMTTS\models"
$RegKey = "HKCU:\Software\BGMTTS"

function Get-Chosen {
    $v = (Get-ItemProperty -Path $RegKey -Name StressModel -ErrorAction SilentlyContinue).StressModel
    if ($v -and $Models.Contains($v)) { $v } else { "small" }
}
function Set-Chosen([string]$name) {
    if (-not (Test-Path $RegKey)) { New-Item -Path $RegKey -Force | Out-Null }
    Set-ItemProperty -Path $RegKey -Name StressModel -Value $name
}
function Test-Installed([string]$name) {
    $m = $Models[$name]
    if ($m.Builtin) { return $true }
    $p = Join-Path $Dir $m.File
    (Test-Path $p) -and (Get-Item $p).Length -eq $m.Bytes
}
function Remove-Model([string]$name) {
    $p = Join-Path $Dir $Models[$name].File
    if (Test-Path $p) { Remove-Item $p -Force }
}

# The download runs in its own runspace and reports through a synchronized hashtable, so the window stays responsive.
$DownloadScript = {
    param($sync, $url, $part, $final, $bytes, $sha)
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $req = [Net.HttpWebRequest]::Create($url)
        $req.UserAgent = "bgmtts-settings"
        $req.AllowAutoRedirect = $true
        $res = $req.GetResponse()
        $in = $res.GetResponseStream()
        $out = [IO.File]::Create($part)
        try {
            $buf = New-Object byte[] (1MB)
            while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
                if ($sync.Cancel) { throw "cancelled" }
                $out.Write($buf, 0, $n)
                $sync.Loaded += $n
                if ($sync.Loaded -gt $bytes) { throw "the file is larger than expected" }
            }
        } finally { $out.Close(); $in.Close(); $res.Close() }
        if ($sync.Loaded -ne $bytes) { throw "incomplete download ($($sync.Loaded) of $bytes bytes)" }
        $sync.Phase = "verify"
        $h = (Get-FileHash -Algorithm SHA256 -Path $part).Hash.ToLower()
        if ($h -ne $sha) { throw "checksum mismatch" }
        Move-Item -Force $part $final
        $sync.Phase = "done"
    } catch {
        Remove-Item $part -Force -ErrorAction SilentlyContinue
        $sync.Error = if ($sync.Cancel) { "" } else { $_.Exception.Message }
        $sync.Phase = "failed"
    }
}

function Start-ModelDownload([string]$name) {
    $m = $Models[$name]
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $sync = [hashtable]::Synchronized(@{ Name = $name; Loaded = [long]0; Total = $m.Bytes; Phase = "download"; Error = ""; Cancel = $false })
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript($DownloadScript).AddArgument($sync).AddArgument("https://huggingface.co/monydochev/bgmtts/resolve/$($m.Rev)/$($m.File)").AddArgument((Join-Path $Dir "$($m.File).part")).AddArgument((Join-Path $Dir $m.File)).AddArgument($m.Bytes).AddArgument($m.Sha)
    $sync.Handle = $ps.BeginInvoke()
    $sync.PS = $ps
    $sync
}

$cli = $Status -or $Model -or $Remove
if ($cli) {
    if ($Remove) { Remove-Model $Remove; Write-Host "Изтрит: $Remove" }
    if ($Model) {
        if ($Download -and -not (Test-Installed $Model)) {
            $s = Start-ModelDownload $Model
            while ($s.Phase -eq "download" -or $s.Phase -eq "verify") {
                Write-Host ("`r{0}: {1:N1} / {2:N1} MB {3}" -f $Model, ($s.Loaded / 1MB), ($s.Total / 1MB), $s.Phase) -NoNewline
                Start-Sleep -Milliseconds 500
            }
            Write-Host ""
            $s.PS.Dispose()
            if ($s.Phase -ne "done") { Write-Host "Грешка: $($s.Error)" -ForegroundColor Red; exit 1 }
        }
        Set-Chosen $Model
        Write-Host "Избран: $Model$(if (-not (Test-Installed $Model)) { ' (не е изтеглен: гласът ползва малкия)' })"
    }
    foreach ($k in $Models.Keys) { Write-Host ("{0,-6} {1}{2}" -f $k, $(if (Test-Installed $k) { "изтеглен" } else { "-" }), $(if ((Get-Chosen) -eq $k) { "  <- избран" })) }
    exit 0
}

# ---- window ------------------------------------------------------------------------------------------------
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form -Property @{
    Text = "BGMTTS — речник за ударенията"; StartPosition = "CenterScreen"; FormBorderStyle = "FixedDialog"
    MaximizeBox = $false; MinimizeBox = $false; AutoScaleMode = "Dpi"; ClientSize = New-Object Drawing.Size(460, 230)
    Font = New-Object Drawing.Font("Segoe UI", 9.5)
}
$intro = New-Object Windows.Forms.Label -Property @{
    Text = "Моделът, който слага ударенията на гласовете BGMTTS Симона и BGMTTS Симеон. По-големият е по-точен при редки думи и имена. Сваля се от huggingface.co (хранилището на bgmtts)."
    Location = New-Object Drawing.Point(14, 12); Size = New-Object Drawing.Size(432, 52)
}
$label = New-Object Windows.Forms.Label -Property @{ Text = "Речник:"; Location = New-Object Drawing.Point(14, 76); AutoSize = $true }
$combo = New-Object Windows.Forms.ComboBox -Property @{ DropDownStyle = "DropDownList"; Location = New-Object Drawing.Point(80, 72); Width = 220 }
foreach ($k in $Models.Keys) { [void]$combo.Items.Add($Models[$k].Title) }
$btnGet = New-Object Windows.Forms.Button -Property @{ Text = "Свали"; Location = New-Object Drawing.Point(310, 71); Width = 66 }
$btnDel = New-Object Windows.Forms.Button -Property @{ Text = "Изтрий"; Location = New-Object Drawing.Point(380, 71); Width = 66 }
$infoLabel = New-Object Windows.Forms.Label -Property @{ Location = New-Object Drawing.Point(14, 110); Size = New-Object Drawing.Size(432, 40) }
$bar = New-Object Windows.Forms.ProgressBar -Property @{ Location = New-Object Drawing.Point(14, 152); Size = New-Object Drawing.Size(432, 14); Maximum = 1000; Visible = $false }
$btnClose = New-Object Windows.Forms.Button -Property @{ Text = "Затвори"; Location = New-Object Drawing.Point(366, 190); Width = 80 }
$form.Controls.AddRange(@($intro, $label, $combo, $btnGet, $btnDel, $infoLabel, $bar, $btnClose))
$form.CancelButton = $btnClose

$keys = @($Models.Keys)
$script:dl = $null
$selected = { $keys[$combo.SelectedIndex] }

function Update-View {
    $name = & $selected
    $busy = $null -ne $script:dl
    $inst = Test-Installed $name
    $combo.Enabled = -not $busy
    $btnGet.Text = if ($busy) { "Откажи" } else { "Свали" }
    $btnGet.Visible = $busy -or (-not $inst)
    $btnDel.Visible = -not $busy -and $inst -and -not $Models[$name].Builtin
    $bar.Visible = $busy
    if ($busy) { return }
    $infoLabel.Text = if ($Models[$name].Builtin) { "Вграден, работи веднага." }
        elseif ($inst) { "Изтеглен. Гласът ще го зареди при следващото четене." }
        else { "Не е изтеглен. Дотогава гласът ползва малкия речник." }
}

$combo.SelectedIndex = $keys.IndexOf((Get-Chosen))
$combo.add_SelectedIndexChanged({ Set-Chosen (& $selected); Update-View })
$btnGet.add_Click({
    if ($script:dl) { $script:dl.Cancel = $true; return }
    $script:dl = Start-ModelDownload (& $selected)
    $timer.Start()
    Update-View
})
$btnDel.add_Click({ Remove-Model (& $selected); Update-View })
$btnClose.add_Click({ $form.Close() })

$timer = New-Object Windows.Forms.Timer -Property @{ Interval = 200 }
$timer.add_Tick({
    $s = $script:dl
    if (-not $s) { $timer.Stop(); return }
    $bar.Value = [int][Math]::Min(1000, 1000 * $s.Loaded / $s.Total)
    $infoLabel.Text = if ($s.Phase -eq "verify") { "Проверявам файла…" }
        else { "Свалям: {0:N1} от {1:N1} MB ({2:N0}%)" -f ($s.Loaded / 1MB), ($s.Total / 1MB), (100 * $s.Loaded / $s.Total) }
    if ($s.Phase -eq "done" -or $s.Phase -eq "failed") {
        $timer.Stop()
        $s.PS.Dispose()
        $script:dl = $null
        Update-View
        if ($s.Phase -eq "done") { $infoLabel.Text = "Изтеглен и проверен. Гласът ще го зареди при следващото четене." }
        elseif ($s.Error) { $infoLabel.Text = "Не се изтегли: $($s.Error)" }
        else { $infoLabel.Text = "Свалянето е отказано." }
    }
})
$form.add_FormClosing({ if ($script:dl) { $script:dl.Cancel = $true } })

Update-View
if ($env:BGMTTS_SETTINGS_SHOT) {  # development: a picture of the window, then close
    $form.add_Shown({
        $form.Refresh()
        $bmp = New-Object Drawing.Bitmap($form.Width, $form.Height)
        $form.DrawToBitmap($bmp, (New-Object Drawing.Rectangle(0, 0, $form.Width, $form.Height)))
        $bmp.Save($env:BGMTTS_SETTINGS_SHOT)
        $form.Close()
    })
}
[void]$form.ShowDialog()
