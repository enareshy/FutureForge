<#
.SYNOPSIS
  Builds the offline bundle for an on-prem install (docs/ONPREM_PROPOSAL.md).

.DESCRIPTION
  Collects what an air-gapped site needs into one folder and describes it in manifest.json:
    images\*.tar         container images (docker save), when -Images is given and docker is available
    manifests\*.yaml     the rendered Kubernetes manifests of a profile (kubectl kustomize), when available
    extra files          anything passed with -Include (a VM image, model weights, the SBOM)
    SHA256SUMS           the SHA-256 of every file
    manifest.json        product version, profile, build time, every file with its size and hash
  Signing: when -SigningCertThumbprint is given, manifest.json is signed with that code-signing certificate
  (detached CMS signature manifest.json.p7s). Without a certificate the bundle is unsigned and install.ps1 refuses it
  unless -AllowUnsigned is passed (for a lab).

  -DryRun lists what would be collected and writes nothing.

.EXAMPLE
  .\build-bundle.ps1 -Version 0.1.0 -Profile onprem -Images futureforge/enterprise-api:0.1.0,futureforge/enterprise-web:0.1.0 -Out C:\bundles\ff-0.1.0
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Version,
  [ValidateSet("onprem", "dedicated", "shared")] [string] $Profile = "onprem",
  [Parameter(Mandatory)] [string] $Out,
  [string[]] $Images = @(),
  [string[]] $Include = @(),
  [string] $SigningCertThumbprint = "",
  [switch] $DryRun
)
$ErrorActionPreference = "Stop"
$repo = Resolve-Path (Join-Path $PSScriptRoot "..\..")

function Get-Sha256([string] $path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

Write-Host "Bundle $Version for profile '$Profile' -> $Out"
if ($DryRun) {
  Write-Host "Dry run. Would collect:"
  foreach ($i in $Images) { Write-Host "  image    $i" }
  Write-Host "  manifests of deploy\kubernetes\enterprise\overlays\$Profile"
  foreach ($f in $Include) { Write-Host "  file     $f" }
  Write-Host ("  signing  " + $(if ($SigningCertThumbprint) { "with certificate $SigningCertThumbprint" } else { "none (unsigned lab bundle)" }))
  return
}

if (Test-Path $Out) { if ((Get-ChildItem $Out -Force | Measure-Object).Count) { throw "$Out already exists and is not empty" } }
New-Item -ItemType Directory -Force (Join-Path $Out "images"), (Join-Path $Out "manifests") | Out-Null

# Images
foreach ($image in $Images) {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw "docker is needed to save images" }
  $name = ($image -replace "[^A-Za-z0-9._-]", "_") + ".tar"
  Write-Host "Saving $image"
  docker save -o (Join-Path $Out "images\$name") $image
  if ($LASTEXITCODE -ne 0) { throw "docker save failed for $image" }
}

# Manifests
$overlay = Join-Path $repo "deploy\kubernetes\enterprise\overlays\$Profile"
if (Get-Command kubectl -ErrorAction SilentlyContinue) {
  kubectl kustomize $overlay | Set-Content -Encoding UTF8 (Join-Path $Out "manifests\enterprise-$Profile.yaml")
  if ($LASTEXITCODE -ne 0) { throw "kubectl kustomize failed" }
} else {
  Write-Warning "kubectl is not installed: the manifests were not rendered. Copying the kustomize sources instead (render them on the target)."
  Copy-Item -Recurse -Force (Join-Path $repo "deploy\kubernetes\enterprise") (Join-Path $Out "manifests\enterprise-source")
}

# Extra files and the installer itself
foreach ($f in $Include) { Copy-Item -Recurse -Force $f $Out }
Copy-Item (Join-Path $PSScriptRoot "install.ps1") $Out

# Manifest and checksums
$files = Get-ChildItem $Out -Recurse -File | Where-Object { $_.Name -notin @("manifest.json", "manifest.json.p7s", "SHA256SUMS") }
$entries = foreach ($f in $files) {
  $rel = $f.FullName.Substring((Resolve-Path $Out).Path.Length).TrimStart("\", "/") -replace "\\", "/"
  [ordered]@{ path = $rel; bytes = $f.Length; sha256 = Get-Sha256 $f.FullName }
}
$manifest = [ordered]@{ product = "futureforge"; version = $Version; profile = $Profile; built_at = (Get-Date).ToUniversalTime().ToString("o"); files = @($entries) }
$manifestPath = Join-Path $Out "manifest.json"
$manifest | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 $manifestPath
($entries | ForEach-Object { "$($_.sha256)  $($_.path)" }) | Set-Content -Encoding ASCII (Join-Path $Out "SHA256SUMS")

# Signature (detached CMS) over the manifest
if ($SigningCertThumbprint) {
  $cert = Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -ErrorAction SilentlyContinue | Where-Object Thumbprint -eq $SigningCertThumbprint | Select-Object -First 1
  if (-not $cert) { throw "Certificate $SigningCertThumbprint was not found" }
  Add-Type -AssemblyName System.Security
  $content = [IO.File]::ReadAllBytes($manifestPath)
  $info = New-Object Security.Cryptography.Pkcs.ContentInfo (, $content)
  $cms = New-Object Security.Cryptography.Pkcs.SignedCms($info, $true)
  $cms.ComputeSignature((New-Object Security.Cryptography.Pkcs.CmsSigner($cert)))
  [IO.File]::WriteAllBytes("$manifestPath.p7s", $cms.Encode())
  Write-Host "Signed manifest.json with $($cert.Subject)"
} else {
  Write-Warning "No signing certificate given: this bundle is unsigned (lab use only)."
}
Write-Host "Done: $($entries.Count) files."
