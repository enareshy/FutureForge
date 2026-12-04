<#
.SYNOPSIS
  Backs up the Docker Compose install (deploy/compose) and proves the backup restores.

.DESCRIPTION
  -Backup  (default)  writes, into a new folder under -Out:
                        helix.dump        the database (pg_dump custom format, taken inside the db container)
                        ai.dump           the AI platform database, only when the ai profile is running and objects\ (the uploaded documents, copied out of the object store; a copy taken during an upload can miss it)
                        files\            the stored files (copied out of the api container)
                        manifest.json     what was backed up, the SHA-256 of every file, and the row count of every table at backup time
  -Drill              takes a backup, restores the database dump into a scratch database (helix_drill) in the same server, compares the row count
                      of every table with the live one, checks the files were copied whole, drops the scratch database, and writes drill-evidence.json
                      next to the backup: what was done, when, by whom, how long it took, and whether it passed. Exit code 0 only when it passed.
  -Keep <n>           with -Backup or -Drill: afterwards delete the oldest ff-* backup folders under -Out so that n remain (never touches anything else; 0 = keep all)
  -Schedule <HH:mm>   registers a daily Windows scheduled task "FutureForge backup" that runs -Backup -Keep 14 at that time (add -Keep to change it) as the current user;
                      -Unschedule removes it. The folder, retention and time are shown by: schtasks /Query /TN "FutureForge backup" /V /FO LIST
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
  [string] $ComposeFile = "",
  [int] $Keep = 0,
  [string] $Schedule = "",
  [switch] $Unschedule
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
$aiCountSql = $countSql -replace "table_schema = 'public'", "table_schema = 'ai'"
function Counts([string] $database, [string] $service = "db", [string] $user = "helix_app", [string] $sql = $countSql) {
  $lines = Compose exec -T $service psql -U $user -d $database -At -c $sql
  $map = [ordered]@{}
  foreach ($l in $lines) { if ($l -match "^(.+?)=(\d+)$") { $map[$Matches[1]] = [int64]$Matches[2] } }
  return $map
}

# ── Scheduled task ───────────────────────────────────────────────────────────
$taskName = "FutureForge backup"
if ($Unschedule) {
  schtasks /Delete /TN $taskName /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "could not remove the scheduled task (is it registered?)" }
  Write-Host "Removed the scheduled task '$taskName'."; exit 0
}
if ($Schedule) {
  if ($Schedule -notmatch "^\d{2}:\d{2}$") { throw "-Schedule takes a time like 02:00" }
  $retain = if ($Keep -gt 0) { $Keep } else { 14 }
  $outAbs = (New-Item -ItemType Directory -Force $Out).FullName
  $self = $MyInvocation.MyCommand.Path
  $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $self + '" -Backup -Keep ' + $retain + ' -Out "' + $outAbs + '" -ComposeFile "' + $ComposeFile + '"'
  schtasks /Create /TN $taskName /SC DAILY /ST $Schedule /TR $cmd /F | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "could not register the scheduled task" }
  Write-Host "Registered '$taskName': daily at $Schedule, keeping the newest $retain backups in $outAbs."; exit 0
}

function Prune-Backups {
  if ($Keep -le 0) { return }
  $old = Get-ChildItem (Resolve-Path $Out).Path -Directory | Where-Object { $_.Name -match "^ff-\d{8}-\d{6}$" } | Sort-Object Name -Descending | Select-Object -Skip $Keep
  foreach ($d in $old) { Remove-Item -Recurse -Force -LiteralPath $d.FullName; Write-Host "Removed old backup $($d.Name)" }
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

# The AI platform keeps its own database (profile "ai"); back it up too when it is running.
$hasAi = $running -contains "ai-db"
$aiCounts = [ordered]@{}
if ($hasAi) {
  Compose exec -T ai-db pg_dump -U helix -Fc -f /tmp/ai.dump helix
  Compose cp ai-db:/tmp/ai.dump (Join-Path $dest "ai.dump")
  Compose exec -T ai-db rm -f /tmp/ai.dump
  $aiCounts = Counts "helix" "ai-db" "helix" $aiCountSql
  if ($running -contains "ai-objectstore") {
    $objDir = Join-Path $dest "objects"
    New-Item -ItemType Directory -Force $objDir | Out-Null
    Compose cp "ai-objectstore:/data/." $objDir
  }
}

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
  ai_database = if ($hasAi) { [ordered]@{ name = "helix (ai-db)"; format = "pg_dump custom"; tables = $aiCounts.Count; rows = ($aiCounts.Values | Measure-Object -Sum).Sum; row_counts = $aiCounts } } else { $null }
  files = @($entries)
}
$manifest | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 (Join-Path $dest "manifest.json")
$dump = Get-Item (Join-Path $dest "helix.dump")
Write-Host ("Backup done: database {0:N1} MB, {1} tables, {2} files{3}." -f ($dump.Length / 1MB), $liveCounts.Count, @($entries | Where-Object { $_.path -like "files/*" }).Count, $(if ($hasAi) { ", AI database $($aiCounts.Count) tables" } else { "" }))

if (-not $Drill) { Prune-Backups; Write-Host "Check it any time with: backup.ps1 -Verify `"$dest`""; exit 0 }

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
  # TimescaleDB asks for these two calls around a restore (they stop its background jobs and rebuild its catalog links); with no hypertables they do nothing.
  $hasTimescale = (Compose exec -T db psql -U helix_app -d helix_drill -At -c "SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'") -contains "1"
  if ($hasTimescale) { Compose exec -T db psql -U helix_app -d helix_drill -q -c "SELECT timescaledb_pre_restore()" | Out-Null }
  Compose exec -T db pg_restore -U helix_app -d helix_drill --no-owner --exit-on-error /tmp/drill.dump
  if ($hasTimescale) { Compose exec -T db psql -U helix_app -d helix_drill -q -c "SELECT timescaledb_post_restore()" | Out-Null }
  $restoreSeconds = [math]::Round(((Get-Date) - $t).TotalSeconds, 1)
  $restored = Counts "helix_drill"
} catch {
  $failures += "restore failed: $($_.Exception.Message)"
} finally {
  try { Compose exec -T db rm -f /tmp/drill.dump | Out-Null } catch {}
  try { Compose exec -T db psql -U helix_app -d postgres -c "DROP DATABASE IF EXISTS helix_drill" | Out-Null } catch { $failures += "could not drop the scratch database: $($_.Exception.Message)" }
}

# The AI database, same way, into its own scratch database.
$aiRestored = [ordered]@{}
if ($hasAi) {
  try {
    Compose exec -T ai-db psql -U helix -d postgres -c "DROP DATABASE IF EXISTS helix_drill" | Out-Null
    Compose exec -T ai-db psql -U helix -d postgres -c "CREATE DATABASE helix_drill" | Out-Null
    Compose cp (Join-Path $dest "ai.dump") ai-db:/tmp/drill.dump
    Compose exec -T ai-db pg_restore -U helix -d helix_drill --no-owner --exit-on-error /tmp/drill.dump
    $aiRestored = Counts "helix_drill" "ai-db" "helix" $aiCountSql
  } catch {
    $failures += "AI database restore failed: $($_.Exception.Message)"
  } finally {
    try { Compose exec -T ai-db rm -f /tmp/drill.dump | Out-Null } catch {}
    try { Compose exec -T ai-db psql -U helix -d postgres -c "DROP DATABASE IF EXISTS helix_drill" | Out-Null } catch { $failures += "could not drop the AI scratch database: $($_.Exception.Message)" }
  }
}

$differences = @()
foreach ($name in $liveCounts.Keys) {
  if (-not $restored.Contains($name)) { $differences += [ordered]@{ table = $name; backup = $liveCounts[$name]; restored = $null }; continue }
  if ($restored[$name] -ne $liveCounts[$name]) { $differences += [ordered]@{ table = $name; backup = $liveCounts[$name]; restored = $restored[$name] } }
}
if ($restored.Count -eq 0) { $failures += "the restored database has no tables" }
if ($hasAi) {
  foreach ($name in $aiCounts.Keys) {
    if (-not $aiRestored.Contains($name)) { $differences += [ordered]@{ table = "ai.$name"; backup = $aiCounts[$name]; restored = $null } }
    elseif ($aiRestored[$name] -ne $aiCounts[$name]) { $differences += [ordered]@{ table = "ai.$name"; backup = $aiCounts[$name]; restored = $aiRestored[$name] } }
  }
  if ($aiRestored.Count -eq 0) { $failures += "the restored AI database has no tables" }
}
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
  dump_sha256 = (Sha256 (Join-Path $dest "helix.dump")); ai_tables_backed_up = $aiCounts.Count; ai_tables_restored = $aiRestored.Count; differences = $differences; failures = $failures
}
$evidence | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 (Join-Path $dest "drill-evidence.json")
if ($passed) { Prune-Backups; Write-Host ("Drill PASSED: {0} tables and {1} rows restored in {2}s. Evidence: {3}" -f $restored.Count, $evidence.rows_backed_up, $restoreSeconds, (Join-Path $dest "drill-evidence.json")); exit 0 }
$failures | ForEach-Object { Write-Host "FAILED: $_" }
$differences | ForEach-Object { Write-Host ("  {0}: backup {1}, restored {2}" -f $_.table, $_.backup, $_.restored) }
Write-Host "Drill FAILED. Evidence: $(Join-Path $dest 'drill-evidence.json')"
exit 1
