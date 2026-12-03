<#
.SYNOPSIS
  Installs or upgrades FutureForge on a Windows host from a signed offline bundle (docs/ONPREM_PROPOSAL.md).

.DESCRIPTION
  Order of work, and nothing later runs if an earlier step fails:
    1. Preflight: Windows version, administrator rights, Hyper-V, RAM, free disk, free ports, clock sanity.
    2. Verify the bundle: every file's SHA-256 against manifest.json, no file missing or extra, the manifest's
       detached signature (unless -AllowUnsigned, for a lab), and that the version is not older than what is installed.
    3. Install (needs Hyper-V; NOT exercised on the machine this was written on): create the VM from the bundle's VM image,
       import the images, apply the manifests, generate the secrets into a local vault, run migrations and a health check.
  -VendorCertThumbprint pins the vendor signing certificate (recommended for air-gapped sites); without it the signer must chain to a trusted root.
  -PreflightOnly stops after step 1; -VerifyOnly checks only the bundle (step 2, no host checks). Both change nothing.

.EXAMPLE
  .\install.ps1 -PreflightOnly
  .\install.ps1 -BundlePath D:\ff-0.1.0 -VerifyOnly
  .\install.ps1 -BundlePath D:\ff-0.1.0 -InstallRoot D:\FutureForge
#>
[CmdletBinding()]
param(
  [string] $BundlePath = $PSScriptRoot,
  [string] $InstallRoot = "C:\FutureForge",
  [int] $MinRamGB = 64,
  [int] $MinFreeDiskGB = 500,
  [int[]] $Ports = @(80, 443, 5432),
  [switch] $PreflightOnly,
  [switch] $VerifyOnly,
  [string] $VendorCertThumbprint = "",
  [switch] $AllowUnsigned
)
$ErrorActionPreference = "Stop"
$results = New-Object System.Collections.Generic.List[object]
function Check([string] $name, [bool] $ok, [string] $detail) {
  $results.Add([pscustomobject]@{ Check = $name; Ok = $ok; Detail = $detail })
  Write-Host ("  [{0}] {1}: {2}" -f ($(if ($ok) { "ok" } else { "FAIL" })), $name, $detail)
}

# â”€â”€ 1. Preflight â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function Invoke-Preflight {
  Write-Host "Preflight"
  $os = Get-CimInstance Win32_OperatingSystem
  $build = [int]$os.BuildNumber
  Check "Windows" ($build -ge 20348) "$($os.Caption) build $build (Windows Server 2022 is 20348 or later)"
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  Check "Administrator" $admin $(if ($admin) { "running elevated" } else { "run this from an elevated prompt" })
  $hv = $false
  try { $hv = ((Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -ErrorAction Stop).State -eq "Enabled") } catch { $hv = $false }
  Check "Hyper-V" $hv $(if ($hv) { "enabled" } else { "not enabled or not readable (needed for the VM)" })
  $ram = [math]::Round($os.TotalVisibleMemorySize / 1MB, 0)
  Check "Memory" ($ram -ge $MinRamGB) "$ram GB installed, $MinRamGB GB needed"
  $drive = (Split-Path -Qualifier $InstallRoot)
  $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$drive'"
  $free = if ($disk) { [math]::Round($disk.FreeSpace / 1GB, 0) } else { 0 }
  Check "Disk" ($free -ge $MinFreeDiskGB) "$free GB free on $drive, $MinFreeDiskGB GB needed"
  $busy = @()
  foreach ($p in $Ports) { if (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue) { $busy += $p } }
  Check "Ports" ($busy.Count -eq 0) $(if ($busy.Count) { "already in use: $($busy -join ', ')" } else { "$($Ports -join ', ') are free" })
  Check "Clock" $true "the system clock reads $((Get-Date).ToString('s')); confirm it against the customer's time source before installing"
  return -not ($results | Where-Object { -not $_.Ok })
}

# â”€â”€ 2. Verify the bundle â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function Get-Sha256([string] $path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

function Test-Bundle([string] $path) {
  Write-Host "Verifying the bundle at $path"
  $manifestPath = Join-Path $path "manifest.json"
  if (-not (Test-Path $manifestPath)) { Check "Manifest" $false "manifest.json is missing"; return $false }
  $manifest = Get-Content -Raw $manifestPath | ConvertFrom-Json
  # Signature first: a manifest that is not trusted proves nothing about the files.
  $sigPath = "$manifestPath.p7s"
  if (Test-Path $sigPath) {
    try {
      Add-Type -AssemblyName System.Security
      $cms = New-Object Security.Cryptography.Pkcs.SignedCms((New-Object Security.Cryptography.Pkcs.ContentInfo (, [IO.File]::ReadAllBytes($manifestPath))), $true)
      $cms.Decode([IO.File]::ReadAllBytes($sigPath))
      $signer = $cms.SignerInfos[0].Certificate
      if ($VendorCertThumbprint) {
        # An air-gapped site pins our signing certificate: the signature must verify cryptographically and come from exactly that certificate.
        $cms.CheckSignature($true)
        if ($signer.Thumbprint -ne $VendorCertThumbprint.Replace(" ", "").ToUpperInvariant()) { throw "signed by $($signer.Subject) ($($signer.Thumbprint)), not by the pinned vendor certificate" }
        Check "Signature" $true "verified; signed by the pinned vendor certificate $($signer.Subject)"
      } else {
        $cms.CheckSignature($false) # otherwise the certificate must also chain to a root this machine trusts
        Check "Signature" $true "verified; signed by $($signer.Subject), trusted by this machine"
      }
    } catch { Check "Signature" $false "does not verify: $($_.Exception.Message)" }
  } elseif ($AllowUnsigned) {
    Check "Signature" $true "unsigned bundle accepted because -AllowUnsigned was given (lab only)"
  } else {
    Check "Signature" $false "manifest.json.p7s is missing; an unsigned bundle is refused"
  }
  $listed = @{}
  foreach ($f in $manifest.files) {
    $listed[$f.path] = $true
    $full = Join-Path $path ($f.path -replace "/", "\")
    if (-not (Test-Path -LiteralPath $full)) { Check "File $($f.path)" $false "missing"; continue }
    $actual = Get-Sha256 $full
    if ($actual -ne $f.sha256) { Check "File $($f.path)" $false "checksum differs from the manifest" }
  }
  $root = (Resolve-Path $path).Path
  $extra = Get-ChildItem $path -Recurse -File | ForEach-Object { $_.FullName.Substring($root.Length).TrimStart("\", "/") -replace "\\", "/" } | Where-Object { -not $listed[$_] -and $_ -notin @("manifest.json", "manifest.json.p7s", "SHA256SUMS") }
  if ($extra) { Check "Unlisted files" $false ($extra -join ", ") }
  $bad = @($results | Where-Object { -not $_.Ok }).Count
  if ($bad -eq 0) { Check "Bundle" $true "$($manifest.files.Count) files match the manifest (version $($manifest.version), profile $($manifest.profile))" }
  # Never go backwards.
  $installed = Join-Path $InstallRoot "version.txt"
  if (Test-Path $installed) {
    $have = [version](Get-Content $installed -Raw).Trim()
    $new = [version]$manifest.version
    Check "Version" ($new -ge $have) "installed $have, bundle $new$(if ($new -lt $have) { ' (an older bundle is refused)' })"
  }
  return -not ($results | Where-Object { -not $_.Ok })
}

# â”€â”€ Run â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
# Verifying a bundle says nothing about this host, so -VerifyOnly does not need the preflight (a build machine can check a bundle before it is carried over).
if ($VerifyOnly) {
  if (-not (Test-Bundle $BundlePath)) { Write-Host "The bundle did not verify." -ForegroundColor Red; exit 2 }
  Write-Host "The bundle verified."
  exit 0
}
$pre = Invoke-Preflight
if (-not $pre) { Write-Host "Preflight failed; nothing was changed." -ForegroundColor Red; exit 1 }
if ($PreflightOnly) { Write-Host "Preflight passed."; exit 0 }
if (-not (Test-Bundle $BundlePath)) { Write-Host "The bundle did not verify; nothing was changed." -ForegroundColor Red; exit 2 }

# â”€â”€ 3. Install â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
# This part needs a Hyper-V host and the VM image from the bundle. It was not run where this script was written; read it as the plan the lab run will check.
Write-Host "Installing into $InstallRoot"
$manifest = Get-Content -Raw (Join-Path $BundlePath "manifest.json") | ConvertFrom-Json
New-Item -ItemType Directory -Force $InstallRoot, (Join-Path $InstallRoot "vault"), (Join-Path $InstallRoot "vm") | Out-Null
$vmImage = Get-ChildItem (Join-Path $BundlePath "vm") -Filter *.vhdx -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $vmImage) { Write-Host "The bundle has no VM image (vm\*.vhdx)." -ForegroundColor Red; exit 3 }
$vmName = "FutureForge"
if (-not (Get-VM -Name $vmName -ErrorAction SilentlyContinue)) {
  Copy-Item $vmImage.FullName (Join-Path $InstallRoot "vm\$vmName.vhdx")
  New-VM -Name $vmName -Generation 2 -MemoryStartupBytes ([int64]($MinRamGB / 2) * 1GB) -VHDPath (Join-Path $InstallRoot "vm\$vmName.vhdx") -SwitchName (Get-VMSwitch | Select-Object -First 1 -ExpandProperty Name) | Out-Null
  Set-VMProcessor -VMName $vmName -Count 8
  Set-VMFirmware -VMName $vmName -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
}
Start-VM -Name $vmName
# The VM's first-boot service imports images\*.tar into k3s, applies manifests\*.yaml, and runs the migrations; the installer waits for its health endpoint.
Write-Host "Waiting for the platform to report healthy (up to 15 minutes)"
$deadline = (Get-Date).AddMinutes(15)
$healthy = $false
while ((Get-Date) -lt $deadline -and -not $healthy) {
  Start-Sleep -Seconds 15
  try { $healthy = (Invoke-WebRequest -UseBasicParsing -Uri "https://localhost/api/health" -SkipCertificateCheck -TimeoutSec 5).StatusCode -eq 200 } catch { $healthy = $false }
}
if (-not $healthy) { Write-Host "The platform did not become healthy in time. Nothing was rolled back; see the VM console and its logs." -ForegroundColor Red; exit 4 }
$manifest.version | Set-Content (Join-Path $InstallRoot "version.txt")
Write-Host "Installed version $($manifest.version)."

