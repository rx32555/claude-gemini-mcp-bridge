# Installs Node.js (LTS) or Git for Windows from their official sources, for machines without winget (e.g. Windows
# Sandbox). Used by setup.cmd (Node) and setup.mjs (git); it can also be run by hand:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-windows.ps1 -What node
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-windows.ps1 -What git
#
# -DownloadOnly downloads and verifies the installer without running it.
# Node: the newest LTS listed in https://nodejs.org/dist/index.json, MSI checked against the official SHASUMS256.txt.
# Git: the latest release of github.com/git-for-windows/git, checked against the SHA-256 that GitHub publishes for it.
# Windows asks for permission (UAC) when the installer starts.

param(
  [Parameter(Mandatory = $true)][ValidateSet('node', 'git')][string]$What,
  [switch]$DownloadOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads very slow in Windows PowerShell 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$arm = $env:PROCESSOR_ARCHITECTURE -eq 'ARM64'

function Test-Sha256([string]$File, [string]$Expected) {
  $actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLower()
  if (-not $Expected -or $actual -ne $Expected.ToLower()) { throw "SHA-256 mismatch for $File (expected $Expected, got $actual)" }
  Write-Host "SHA-256 verified."
}

if ($What -eq 'node') {
  # Saved first: in Windows PowerShell 5.1, Invoke-RestMethod passes a JSON array down the pipeline as ONE object.
  $all = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json'
  $release = $all | Where-Object { $_.lts } | Select-Object -First 1
  $version = $release.version
  $name = "node-$version-$(if ($arm) { 'arm64' } else { 'x64' }).msi"
  $base = "https://nodejs.org/dist/$version"
  $file = Join-Path $env:TEMP $name
  Write-Host "Downloading Node.js $version (LTS) from $base/$name"
  Invoke-WebRequest -Uri "$base/$name" -OutFile $file -UseBasicParsing
  $sums = (Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing).Content -split "`n"
  $line = $sums | Where-Object { $_ -match ("\s" + [regex]::Escape($name) + "\s*$") } | Select-Object -First 1
  Test-Sha256 $file (($line -split '\s+')[0])
  if ($DownloadOnly) { Write-Host "Downloaded to $file (not installed: -DownloadOnly)."; exit 0 }
  Write-Host "Installing Node.js $version (Windows will ask for permission)..."
  $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i', "`"$file`"", '/passive', '/norestart' -Wait -PassThru
  exit $p.ExitCode
}

# git
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -Headers @{ 'User-Agent' = 'claude-gemini-mcp-bridge-setup' }
$pattern = if ($arm) { '^Git-.*-arm64\.exe$' } else { '^Git-.*-64-bit\.exe$' }
$asset = $release.assets | Where-Object { $_.name -match $pattern } | Select-Object -First 1
if (-not $asset) { throw "No installer found in $($release.html_url)" }
$file = Join-Path $env:TEMP $asset.name
Write-Host "Downloading $($asset.name) ($($release.tag_name)) from $($asset.browser_download_url)"
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing
Test-Sha256 $file (($asset.digest -replace '^sha256:', ''))
if ($DownloadOnly) { Write-Host "Downloaded to $file (not installed: -DownloadOnly)."; exit 0 }
Write-Host "Installing Git for Windows (Windows will ask for permission)..."
$p = Start-Process -FilePath $file -ArgumentList '/VERYSILENT', '/NORESTART', '/SP-' -Wait -PassThru
exit $p.ExitCode
