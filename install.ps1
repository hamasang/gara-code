# Gara installer / updater (Windows)
#
# Usage: clone the repo, then run:
#   powershell -ExecutionPolicy Bypass -File install.ps1
#
# Requirements: git, Node.js (>=20), and an SSH key registered on GitHub.
# Installs the 'release' branch as a tarball (same as 'gara update') to avoid broken symlinks.

$ErrorActionPreference = "Stop"
$repo = "https://github.com/hamasang/gara-code.git"
$branch = "release"

function Need($name) {
  if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
    throw "'$name' not found. Please install it first."
  }
}
Need git
Need node
$npm = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) { "npm.cmd" } else { "npm" }
Need $npm

# Node.js >= 20 required
$nodeMajor = 0
try { if ((node -v) -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] } } catch {}
if ($nodeMajor -lt 20) {
  throw "Node.js >= 20 is required (current: $(try { node -v } catch { 'none' })). Get it from https://nodejs.org or nvm-windows."
}

$tmp = Join-Path $env:TEMP ("gara-install-" + [guid]::NewGuid().ToString("N"))

Write-Host ""
Write-Host "Installing Gara: fetching '$branch' branch..." -ForegroundColor Cyan
git clone --quiet --depth 1 --branch $branch $repo $tmp
if ($LASTEXITCODE -ne 0) { throw "git clone failed - check your network access and repository URL" }

Push-Location $tmp
try {
  Write-Host "Packaging (npm pack)..." -ForegroundColor Cyan
  & $npm pack --silent | Out-Null
  $tgz = Get-ChildItem -Filter *.tgz | Select-Object -First 1
  if (-not $tgz) { throw "failed to create tarball (.tgz)" }

  Write-Host "Installing globally (npm install -g)..." -ForegroundColor Cyan
  & $npm install -g $tgz.FullName
  if ($LASTEXITCODE -ne 0) { throw "npm install -g failed" }
}
finally {
  Pop-Location
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done!" -ForegroundColor Green
Write-Host "Open a new terminal and run 'gara'. (First run shows the setup wizard.)" -ForegroundColor Gray
Write-Host "To update later, just run 'gara update'." -ForegroundColor Gray
