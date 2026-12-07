# install.ps1 - build Phantom and install phm + compatible ashlr into ~/.local/bin (Windows)
#
# The Windows counterpart of install.sh. Idempotent: safe to re-run after pulling updates.
# Usage (from the repository root, in PowerShell 5.1 or 7):
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#
# Windows symlinks need Developer Mode or an elevated shell, so instead of
# linking bin/ashlr this writes small shims next to each other in ~/.local/bin:
#   phm.cmd / ashlr.cmd   for PowerShell and cmd
#   phm / ashlr           for Git Bash and other sh shells
# A file there that this installer did not write is never replaced.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$RepoDir = $PSScriptRoot
$BinSrc = Join-Path $RepoDir 'bin\ashlr'
$InstallDir = Join-Path $HOME '.local\bin'
$Aliases = @('phm', 'ashlr')
$Marker = 'Phantom installer shim'

function Write-Step([string]$Message) { Write-Host "  $Message" }
function Write-Ok([string]$Message) { Write-Host '  ok  ' -ForegroundColor Green -NoNewline; Write-Host $Message }
function Write-Warn([string]$Message) { Write-Host '  warn ' -ForegroundColor Yellow -NoNewline; Write-Host $Message }
function Stop-Install([string]$Message) {
  Write-Host '  fail ' -ForegroundColor Red -NoNewline
  Write-Host $Message
  exit 1
}

Write-Host ''
Write-Host 'Phantom installer (Windows)'
Write-Host '----------------------------------------'

# 1. Verify Node
Write-Step 'Checking Node.js version...'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Stop-Install 'Node.js not found. Install Node v22.15+ and retry.'
}
# Compare in PowerShell: Windows PowerShell 5.1 strips embedded quotes from native arguments, so no `node -e`.
$nodeVersion = [version]((& node --version).Trim().TrimStart('v') -replace '[-+].*$', '')
if ($nodeVersion -lt [version]'22.15.0') {
  Stop-Install "Node v22.15+ required; found $(& node --version). Please upgrade."
}
Write-Ok "Node $(& node --version)"

# npm.cmd, not npm.ps1: the .ps1 shim is blocked under the default execution policy.
$npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue)
if (-not $npm) { Stop-Install 'npm.cmd not found next to Node. Reinstall Node.js and retry.' }

Push-Location $RepoDir
try {
  # 2. Install npm dependencies
  Write-Step 'Installing npm dependencies...'
  & $npm.Source install --silent
  if ($LASTEXITCODE -ne 0) { Stop-Install 'npm install failed.' }
  Write-Ok 'npm install'

  # 3. Build
  Write-Step 'Building TypeScript...'
  & $npm.Source run build --silent
  if ($LASTEXITCODE -ne 0) {
    Write-Host ''
    & $npm.Source run build
    Stop-Install 'Build failed. Fix the errors above and retry.'
  }
  Write-Ok 'npm run build -> dist/'
} finally {
  Pop-Location
}

# 4. Ensure bin/ashlr exists
if (-not (Test-Path -LiteralPath $BinSrc -PathType Leaf)) {
  Stop-Install "bin\ashlr not found at $BinSrc"
}

# 5. Create ~/.local/bin if missing
if (-not (Test-Path -LiteralPath $InstallDir -PathType Container)) {
  New-Item -ItemType Directory -Path $InstallDir | Out-Null
  Write-Ok "created $InstallDir"
}

# 6. Preflight every shim, then write. Never replace a file this installer did not write.
$posixBin = $BinSrc -replace '\\', '/'
$shims = @()
foreach ($alias in $Aliases) {
  $shims += [pscustomobject]@{
    Path = Join-Path $InstallDir "$alias.cmd"
    Text = "@echo off`r`nrem $Marker for $alias. Re-run install.ps1 to update.`r`nnode `"$BinSrc`" %*`r`n"
  }
  $shims += [pscustomobject]@{
    Path = Join-Path $InstallDir $alias
    Text = "#!/bin/sh`n# $Marker for $alias. Re-run install.ps1 to update.`nexec node `"$posixBin`" `"`$@`"`n"
  }
}
foreach ($shim in $shims) {
  $item = Get-Item -LiteralPath $shim.Path -Force -ErrorAction SilentlyContinue
  if ($null -eq $item) { continue }
  $ours = (-not $item.PSIsContainer) -and (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) -and
    ([IO.File]::ReadAllText($shim.Path).Contains($Marker))
  if (-not $ours) {
    Stop-Install "$($shim.Path) belongs to another file or link. Move it manually and retry."
  }
}
# Write shim bytes with FileMode.CreateNew. CreateNew fails if the name already
# exists, including when that name is a symlink or junction, so the write cannot
# follow a link planted between the preflight and the open. An update of a shim
# this installer already owns is published by replacing the destination with a
# CreateNew temp file after a fresh check that the destination is still our
# regular file.
function Write-ShimFile([string]$Path, [string]$Text) {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $bytes = $utf8NoBom.GetBytes($Text)
  $temp = Join-Path (Split-Path -Parent $Path) ('.' + [IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('n') + '.new')
  $stream = $null
  try {
    $stream = [System.IO.File]::Open($temp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
    $stream.Dispose()
    $stream = $null
    $existing = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
      [System.IO.File]::Move($temp, $Path)
      $temp = $null
      return
    }
    $ours = (-not $existing.PSIsContainer) -and (-not ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) -and
      ([IO.File]::ReadAllText($Path).Contains($Marker))
    if (-not $ours) {
      Stop-Install "$Path changed before it could be updated. Move it manually and retry."
    }
    [System.IO.File]::Replace($temp, $Path, $null)
    $temp = $null
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
    if ($null -ne $temp -and (Test-Path -LiteralPath $temp)) {
      Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
  }
}
foreach ($shim in $shims) {
  Write-ShimFile $shim.Path $shim.Text
  Write-Ok "shim written ($($shim.Path) -> $BinSrc)"
}

# 7. PATH check (the user PATH in the registry, and this session)
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$onPath = @(($userPath, $env:Path) -join ';' -split ';' | Where-Object { $_ } |
  ForEach-Object { $_.TrimEnd('\') }) -contains $InstallDir.TrimEnd('\')
if (-not $onPath) {
  Write-Warn "$InstallDir is not on your PATH."
  Write-Host '       To add it for your user, run:'
  Write-Host ''
  Write-Host "         [Environment]::SetEnvironmentVariable('Path', `"$InstallDir;`" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')"
  Write-Host ''
  Write-Host '       Then open a new terminal.'
}

# 8. Smoke-test
foreach ($alias in $Aliases) {
  Write-Step "Verifying $alias help..."
  & (Join-Path $InstallDir "$alias.cmd") help *> $null
  if ($LASTEXITCODE -ne 0) {
    & (Join-Path $InstallDir "$alias.cmd") help
    Stop-Install "$alias help exited non-zero. Check the output above."
  }
  Write-Ok "$alias help succeeded"
}

Write-Host ''
Write-Host 'Installation complete.' -ForegroundColor Green
Write-Host ''
Write-Host '  phm index           # scan Desktop and build the index'
Write-Host '  phm go              # fuzzy-jump to any project'
Write-Host '  phm status          # repo health overview'
Write-Host '  phm help            # full command reference'
Write-Host '  ashlr remains a compatible alias; phantom belongs to Phantom Secrets.'
Write-Host ''
