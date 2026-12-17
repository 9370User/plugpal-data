# Copies every offline road graph (release "roads" of 9370User/plugpal-data) to a folder on this PC,
# as a backup to restore R2 or GitHub one day. A country is downloaded again only when its graph changed.
#
#   powershell -ExecutionPolicy Bypass -File E:\plugpal-data\scripts\backup-roads.ps1 [-Dest E:\plugpal-data-backup]
#
# Restore: upload the files of <Dest>\roads to the release "roads" (gh release upload roads <files> --clobber)
# and to R2 as v2/<CC>/roads.json and v2/<CC>/roads.bin.gz.
# Uses direct download links only (no GitHub API, so no rate limit); falls back to R2.
param([string]$Dest = 'E:\plugpal-data-backup')

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'
$dir = Join-Path $Dest 'roads'
New-Item -ItemType Directory -Force $dir | Out-Null

$sources = @(
  @{ name = 'GitHub'; url = { param($cc, $ext) "https://github.com/9370User/plugpal-data/releases/download/roads/roads-$cc.$ext" } },
  @{ name = 'R2'; url = { param($cc, $ext) "https://pub-f33ace9b9c68411cba29b69f7b3b3a26.r2.dev/v2/$cc/roads.$ext" } }
)

function Get-Text($url) {
  try { return (Invoke-WebRequest -UseBasicParsing $url).Content } catch { return $null }
}

# Morocco and France have their own station data, so they are not in the world list.
$countries = @('MA', 'FR') + @((Invoke-RestMethod 'https://chargemycar-40707.web.app/data/v2/WW/countries.json').countries.code | Where-Object { $_ -notin 'MA', 'FR' })
$saved = 0; $same = 0; $missing = @(); $bytes = 0
foreach ($cc in $countries) {
  $jsonFile = Join-Path $dir "roads-$cc.json"
  $binFile = Join-Path $dir "roads-$cc.bin.gz"
  $done = $false
  foreach ($s in $sources) {
    $meta = Get-Text (& $s.url $cc 'json')
    if (-not $meta) { continue }
    $m = $meta | ConvertFrom-Json
    if ((Test-Path $jsonFile) -and (Test-Path $binFile) -and
        ((Get-Content -Raw $jsonFile | ConvertFrom-Json).generatedAt -eq $m.generatedAt) -and
        ((Get-Item $binFile).Length -eq $m.gzBytes)) {
      $same++; $done = $true; break
    }
    $tmp = "$binFile.part"
    try { Invoke-WebRequest -UseBasicParsing (& $s.url $cc 'bin.gz') -OutFile $tmp } catch { continue }
    if ((Get-Item $tmp).Length -ne $m.gzBytes) { Remove-Item $tmp; continue }
    Move-Item -Force $tmp $binFile
    [IO.File]::WriteAllText($jsonFile, $meta)
    $saved++; $bytes += $m.gzBytes; $done = $true
    break
  }
  if (-not $done) { $missing += $cc }
}

$total = (Get-ChildItem $dir -Filter '*.bin.gz' | Measure-Object Length -Sum)
"Backup in {0}: {1} countries ({2:N0} MB). Downloaded now: {3} ({4:N0} MB), unchanged: {5}." -f $dir, $total.Count, ($total.Sum / 1MB), $saved, ($bytes / 1MB), $same
if ($missing.Count) { "Not published yet: {0}" -f ($missing -join ', ') }
