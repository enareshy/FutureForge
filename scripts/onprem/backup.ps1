<#
.SYNOPSIS
  Backs up the Docker Compose install (deploy/compose) and proves the backup restores.

.DESCRIPTION
  -Backup  (default)  writes, into a new folder under -Out:
                        helix.dump        the database (pg_dump custom format, taken inside the db container)
                        files\            the stored files (copied out of the api container)
                        manifest.json     what was backed up, the SHA-256 of every file, and the row count of every table at backup time
  -Drill              takes a backup, restores the database dump into a scratch database (helix_drill) in the same server, compares the row count
                      of every table with the live one, checks the files were copied whole, drops the scratch database, and writes drill-evidence.json
                      next to the backup: what was done, when, by whom, how long it took, and whether it passed. Exit code 0 only when it passed.
  -Verify <folder>    checks a backup folder against its manifest (every file present, every hash equal) without touching the install.

  The secrets (deploy\compose\secrets) are NOT part of the backup: keep them somewhere else. Without the database password the dump is
  still restorable (it carries no password), but the install cannot be started on the restored data without the same auth and signing secrets.
  Nothing here stops the install; a drill on a busy system can show small differences in tables that change all the time (sessions, jobs),
  which the evidence lists by name.

.EXAMPLE
  .\backup.ps1 -Drill -Out C:\backups\futureforge
#>
[CmdletBinding()]
param(
  [string] $Out = "",
  [switch] $Backup,
  [switch] $Drill,
  [string] $Verify = "",
  [string] $ComposeFile = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Out) { $Out = Join-Path $root "..\..\backups" }
if (-not $ComposeFile) { $ComposeFile = Join-Path $root "..\..\deploy\compose\docker-compose.yml" }
$ComposeFile = (Resolve-Path $ComposeFile).Path
function Compose { & docker compose -f $ComposeFile @args; if ($LASTEXITCODE -ne 0) { throw "docker compose $($args -join ' ') failed" } }
function Sha256([string] $path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

$countSql = @"
SELECT table_name || '=' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name
"@
function Counts([string] $database) {
  $lines = Compose exec -T db psql -U helix_app -d $database -At -c $countSql
  $map = [ordered]@{}
  foreach ($l in $lines) { if ($l -match "^(.+?)=(\d+)$") { $map[$Matches[1]] = [int64]$Matches[2] } }
  return $map
}

# ── Verify a backup folder ───────────────────────────────────────────────────
if ($Verify) {
  $manifestPath = Join-Path $Verify "manifest.json"
  if (-not (Test-Path $manifestPath)) { throw "$Verify has no manifest.json" }
  $m = Get-Content $manifestPath -Raw | ConvertFrom-Json
  $bad = @()
  foreach ($f in $m.files) {
    $p = Join-Path $Verify $f.path
    if (-not (Test-Path $p)) { $bad += "missing: $($f.path)"; continue }
    if ((Sha256 $p) -ne $f.sha256) { $bad += "changed: $($f.path)" }
  }
  if ($bad.Count) { $bad | ForEach-Object { Write-Host $_ }; Write-Host "Backup $Verify does NOT verify."; exit 1 }
  Write-Host "Backup $Verify verifies: $($m.files.Count) files, all hashes equal."
  exit 0
}

# ── Take a backup ────────────────────────────────────────────────────────────
$started = Get-Date
$stamp = $started.ToUniversalTime().ToString("yyyyMMdd-HHmmss")
New-Item -ItemType Directory -Force $Out | Out-Null
$dest = Join-Path (Resolve-Path $Out).Path "ff-$stamp"
New-Item -ItemType Directory -Force $dest | Out-Null
Write-Host "Backing up to $dest"

$running = Compose ps --status running --services
if (-not ($running -contains "db")) { throw "The db service is not running; start the install first (docker compose up -d)." }

Compose exec -T db pg_dump -U helix_app -Fc -f /tmp/helix.dump helix
Compose cp db:/tmp/helix.dump (Join-Path $dest "helix.dump")
Compose exec -T db rm -f /tmp/helix.dump
$liveCounts = Counts "helix"

$filesDir = Join-Path $dest "files"
New-Item -ItemType Directory -Force $filesDir | Out-Null
Compose cp "api:/data/files/." $filesDir

$entries = foreach ($f in Get-ChildItem $dest -Recurse -File | Where-Object { $_.Name -ne "manifest.json" }) {
  $rel = $f.FullName.Substring($dest.Length).TrimStart("\", "/") -replace "\\", "/"
  [ordered]@{ path = $rel; bytes = $f.Length; sha256 = Sha256 $f.FullName }
}
$manifest = [ordered]@{
  product = "futureforge"; kind = "compose-backup"; taken_at = $started.ToUniversalTime().ToString("o"); host = $env:COMPUTERNAME
  database = [ordered]@{ name = "helix"; format = "pg_dump custom"; tables = $liveCounts.Count; rows = ($liveCounts.Values | Measure-Object -Sum).Sum }
  row_counts = $liveCounts
  files = @($entries)
}
$manifest | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 (Join-Path $dest "manifest.json")
$dump = Get-Item (Join-Path $dest "helix.dump")
Write-Host ("Backup done: database {0:N1} MB, {1} tables, {2} files." -f ($dump.Length / 1MB), $liveCounts.Count, @($entries | Where-Object { $_.path -like "files/*" }).Count)

if (-not $Drill) { Write-Host "Check it any time with: backup.ps1 -Verify `"$dest`""; exit 0 }

# ── Restore drill ────────────────────────────────────────────────────────────
Write-Host "Restore drill: restoring into a scratch database (helix_drill) ..."
$failures = @()
$restoreSeconds = 0
$restored = [ordered]@{}
try {
  Compose exec -T db psql -U helix_app -d postgres -c "DROP DATABASE IF EXISTS helix_drill" | Out-Null
  Compose exec -T db psql -U helix_app -d postgres -c "CREATE DATABASE helix_drill" | Out-Null
  Compose cp (Join-Path $dest "helix.dump") db:/tmp/drill.dump
  $t = Get-Date
  Compose exec -T db pg_restore -U helix_app -d helix_drill --no-owner --exit-on-error /tmp/drill.dump
  $restoreSeconds = [math]::Round(((Get-Date) - $t).TotalSeconds, 1)
  $restored = Counts "helix_drill"
} catch {
  $failures += "restore failed: $($_.Exception.Message)"
} finally {
  try { Compose exec -T db rm -f /tmp/drill.dump | Out-Null } catch {}
  try { Compose exec -T db psql -U helix_app -d postgres -c "DROP DATABASE IF EXISTS helix_drill" | Out-Null } catch { $failures += "could not drop the scratch database: $($_.Exception.Message)" }
}

$differences = @()
foreach ($name in $liveCounts.Keys) {
  if (-not $restored.Contains($name)) { $differences += [ordered]@{ table = $name; backup = $liveCounts[$name]; restored = $null }; continue }
  if ($restored[$name] -ne $liveCounts[$name]) { $differences += [ordered]@{ table = $name; backup = $liveCounts[$name]; restored = $restored[$name] } }
}
if ($restored.Count -eq 0) { $failures += "the restored database has no tables" }
if ($differences.Count) { $failures += "$($differences.Count) table(s) differ between the backup and the restore" }

# The files copied are the files in the manifest: verify the folder as a backup would be verified.
& (Join-Path $root "backup.ps1") -Verify $dest *> $null
if ($LASTEXITCODE -ne 0) { $failures += "the backup folder does not verify against its manifest" }

$passed = ($failures.Count -eq 0)
$evidence = [ordered]@{
  drill = "restore"; passed = $passed; started_at = $started.ToUniversalTime().ToString("o"); finished_at = (Get-Date).ToUniversalTime().ToString("o")
  duration_seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1); restore_seconds = $restoreSeconds
  performed_by = "$env:USERDOMAIN\$env:USERNAME"; host = $env:COMPUTERNAME; backup = (Split-Path $dest -Leaf)
  tables_backed_up = $liveCounts.Count; tables_restored = $restored.Count; rows_backed_up = ($liveCounts.Values | Measure-Object -Sum).Sum
  dump_sha256 = (Sha256 (Join-Path $dest "helix.dump")); differences = $differences; failures = $failures
}
$evidence | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 (Join-Path $dest "drill-evidence.json")
if ($passed) { Write-Host ("Drill PASSED: {0} tables and {1} rows restored in {2}s. Evidence: {3}" -f $restored.Count, $evidence.rows_backed_up, $restoreSeconds, (Join-Path $dest "drill-evidence.json")); exit 0 }
$failures | ForEach-Object { Write-Host "FAILED: $_" }
$differences | ForEach-Object { Write-Host ("  {0}: backup {1}, restored {2}" -f $_.table, $_.backup, $_.restored) }
Write-Host "Drill FAILED. Evidence: $(Join-Path $dest 'drill-evidence.json')"
exit 1
