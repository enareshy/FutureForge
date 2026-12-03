<#
.SYNOPSIS
  Creates deploy\compose\secrets\ with random values, once (the Windows twin of deploy/compose/new-secrets.sh).
  Never commit the folder (it is ignored). Keep a copy somewhere safe: the database password cannot be recovered from the running database.
#>
$ErrorActionPreference = "Stop"
$dir = Join-Path $PSScriptRoot "..\..\deploy\compose\secrets"
New-Item -ItemType Directory -Force $dir | Out-Null
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
foreach ($name in "pg_password", "HELIX_AUTH_SECRET", "FILE_SIGNING_SECRET", "ai_pg_password", "ai_api_pw", "ai_worker_pw", "ai_migrate_pw", "ai_sync_secret") {
  $path = Join-Path $dir $name
  if (Test-Path $path) { Write-Host "$name already exists; left alone"; continue }
  $bytes = New-Object byte[] 48
  $rng.GetBytes($bytes)
  [IO.File]::WriteAllText($path, (($bytes | ForEach-Object { $_.ToString("x2") }) -join ""))
  Write-Host "created $name"
}
