# Installs or updates AI Office on Windows. Needs only PowerShell 5.1 (built into Windows 10 and 11); no admin rights.
#
#   irm https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.ps1 | iex
#
# What it does:
#   1. Downloads the official Node.js 22 (nodejs.org) into AI Office's own folder and checks its SHA-256.
#      It is not added to PATH, so the Node.js you use yourself is not touched.
#   2. Downloads AI Office from GitHub Releases, checks its SHA-256 and installs its packages (npm ci).
#   3. Puts the `ai-office` command on your PATH and starts AI Office when you sign in to Windows (Task Scheduler).
#   4. Opens it in your browser.
# Running it again updates AI Office (`ai-office update` does exactly that). Your data stays in %USERPROFILE%\.ai-office.
#
# Environment (optional):
#   AI_OFFICE_VERSION   install this version instead of the latest (for example 0.5.0)
#   AI_OFFICE_PACKAGE   install from this local ai-office-<version>.tar.gz (testing)
#   AI_OFFICE_ROOT      where the app goes (default %LOCALAPPDATA%\ai-office)
#   AI_OFFICE_NO_START  set to 1 to install without starting

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is much slower with the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Releases = 'https://github.com/ozgunakin/ai-office-releases/releases'
$Root = if ($env:AI_OFFICE_ROOT) { $env:AI_OFFICE_ROOT } else { Join-Path $env:LOCALAPPDATA 'ai-office' }
$DataDir = if ($env:AI_OFFICE_HOME) { $env:AI_OFFICE_HOME } else { Join-Path $HOME '.ai-office' }
$Updating = $env:AI_OFFICE_UPDATE -eq '1'

function Step([string] $text) { Write-Host "==> $text" -ForegroundColor Cyan }
function Fail([string] $text) { Write-Host "AI Office could not be installed: $text" -ForegroundColor Red; throw $text }

function Fetch([string] $uri, [string] $out) {
  for ($i = 1; $i -le 3; $i++) {
    try { Invoke-WebRequest -Uri $uri -OutFile $out -UseBasicParsing; return }
    catch { if ($i -eq 3) { Fail "download failed: $uri ($($_.Exception.Message))" }; Start-Sleep -Seconds (2 * $i) }
  }
}
function Sha256([string] $file) { (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() }
# A line of a SHA256SUMS file: "<hash>  <name>" (or "<hash> *<name>")
function HashFor([string] $sums, [string] $name) {
  foreach ($line in (Get-Content -LiteralPath $sums)) {
    $parts = $line.Trim() -split '\s+', 2
    if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $name) { return $parts[0].ToLowerInvariant() }
  }
  return $null
}

# ---------- Checks ----------
if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Fail 'this installer is for Windows. On a Mac: brew install ozgunakin/ai-office/ai-office' }
if ([Environment]::OSVersion.Version.Major -lt 10) { Fail 'Windows 10 or 11 is needed.' }
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$nodeArch = switch ($arch) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { Fail "this processor ($arch) is not supported." } }
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $tar)) { Fail 'tar.exe is missing (Windows 10 version 1803 or newer has it).' }

$work = Join-Path ([IO.Path]::GetTempPath()) ("ai-office-install-" + [IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Force -Path $work | Out-Null
try {
  # ---------- AI Office package ----------
  if ($env:AI_OFFICE_PACKAGE) {
    $pkg = (Resolve-Path $env:AI_OFFICE_PACKAGE).Path
    if ((Split-Path $pkg -Leaf) -notmatch '^ai-office-(\d+\.\d+\.\d+)\.tar\.gz$') { Fail 'AI_OFFICE_PACKAGE must be an ai-office-<version>.tar.gz file.' }
    $version = $Matches[1]
    Step "Using the local package $pkg"
  } else {
    $sums = Join-Path $work 'SHA256SUMS'
    if ($env:AI_OFFICE_VERSION) { $base = "$Releases/download/v$($env:AI_OFFICE_VERSION.TrimStart('v'))" } else { $base = "$Releases/latest/download" }
    Fetch "$base/SHA256SUMS" $sums
    $line = Get-Content -LiteralPath $sums | Where-Object { $_ -match 'ai-office-(\d+\.\d+\.\d+)\.tar\.gz' } | Select-Object -First 1
    if (-not $line) { Fail 'the release does not list a package.' }
    $null = $line -match 'ai-office-(\d+\.\d+\.\d+)\.tar\.gz'
    $version = $Matches[1]
    $name = "ai-office-$version.tar.gz"
    Step "Downloading AI Office $version"
    $pkg = Join-Path $work $name
    Fetch "$Releases/download/v$version/$name" $pkg
    if ((Sha256 $pkg) -ne (HashFor $sums $name)) { Fail "the download of $name is damaged (SHA-256 does not match). Try again." }
  }

  # ---------- Node.js (AI Office's own copy) ----------
  $nodeDir = Join-Path $Root 'node'
  $node = Join-Path $nodeDir 'node.exe'
  $needNode = $true
  if (Test-Path $node) {
    $v = (& $node -p 'process.versions.node' 2>$null)
    if ($v -match '^22\.(\d+)\.' -and [int]$Matches[1] -ge 13) { $needNode = $false }
  }
  $nodeZip = $null
  if ($needNode) {
    $nsums = Join-Path $work 'node-SHASUMS256.txt'
    Fetch 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' $nsums
    $zipName = (Get-Content -LiteralPath $nsums | Where-Object { $_ -match "node-v22\.\d+\.\d+-win-$nodeArch\.zip$" } | Select-Object -First 1) -split '\s+' | Select-Object -Last 1
    if (-not $zipName) { Fail "Node.js for $nodeArch was not found on nodejs.org." }
    Step "Downloading Node.js ($zipName) for AI Office"
    $nodeZip = Join-Path $work $zipName
    Fetch "https://nodejs.org/dist/latest-v22.x/$zipName" $nodeZip
    if ((Sha256 $nodeZip) -ne (HashFor $nsums $zipName)) { Fail 'the Node.js download is damaged (SHA-256 does not match). Try again.' }
  }

  # ---------- Unpack and install packages (next to the running version; nothing is replaced yet) ----------
  $appRoot = Join-Path $Root 'app'
  $target = Join-Path $appRoot $version
  $staging = Join-Path $appRoot (".staging-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path $staging | Out-Null
  Step 'Unpacking'
  & $tar -xzf $pkg -C $staging
  if ($LASTEXITCODE -ne 0) { Fail 'the package could not be unpacked.' }
  $inner = Join-Path $staging "ai-office-$version"
  if (-not (Test-Path (Join-Path $inner 'package.json'))) { Fail 'the package looks incomplete.' }

  # A new Node.js replaces the old one only after the service has stopped (below); packages install with the new one from staging
  $useNode = $node
  if ($nodeZip) {
    # Next to the final place (same drive), so it can be moved there later
    $nodeStage = Join-Path $Root (".node-" + [IO.Path]::GetRandomFileName())
    New-Item -ItemType Directory -Force -Path $nodeStage | Out-Null
    & $tar -xf $nodeZip -C $nodeStage # tar.exe opens zip too, much faster than Expand-Archive
    if ($LASTEXITCODE -ne 0) { Fail 'Node.js could not be unpacked.' }
    $useNode = Join-Path (Get-ChildItem -LiteralPath $nodeStage -Directory | Select-Object -First 1).FullName 'node.exe'
  }
  $npm = Join-Path (Split-Path $useNode) 'node_modules\npm\bin\npm-cli.js'
  Step 'Installing packages (a minute or two)'
  $oldPath = $env:Path
  $env:Path = "$(Split-Path $useNode);$env:Path"
  Push-Location $inner
  try { & $useNode $npm ci --omit=dev --no-audit --no-fund --loglevel=error } finally { Pop-Location; $env:Path = $oldPath }
  if ($LASTEXITCODE -ne 0) { Fail 'installing packages failed (npm ci). Your current version, if any, was not changed.' }

  # ---------- Stop the running version, back up the database, switch ----------
  $current = Join-Path $appRoot 'current'
  $cli = Join-Path $current 'bin\ai-office.mjs'
  $wasRunning = $false
  if ((Test-Path $cli) -and (Test-Path $node)) {
    $status = (& $node $cli status 2>$null) -join "`n"
    $wasRunning = $status -match '^Running'
    & $node $cli stop | Out-Null
  }
  $db = Join-Path $DataDir 'office.db'
  if (Test-Path $db) {
    $backup = Join-Path $DataDir 'backups\office.before-update.db'
    New-Item -ItemType Directory -Force -Path (Split-Path $backup) | Out-Null
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    # A consistent copy even if the old version stopped mid-write (the JavaScript goes in a file: PowerShell 5.1 mangles quotes in arguments)
    $js = Join-Path $work 'backup.js'
    Set-Content -LiteralPath $js -Encoding ASCII -Value "const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(process.argv[2]); d.exec('VACUUM INTO \'' + process.argv[3].replace(/'/g, '\'\'') + '\''); d.close();"
    & $useNode $js $db $backup
    if ($LASTEXITCODE -eq 0) { Step "Database backed up to $backup" }
  }
  if ($nodeZip) {
    if (Test-Path $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
    Move-Item -LiteralPath (Split-Path $useNode) -Destination $nodeDir
    Remove-Item -LiteralPath $nodeStage -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $target) { Remove-Item -LiteralPath $target -Recurse -Force }
  Move-Item -LiteralPath $inner -Destination $target
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path $current) { cmd /d /c rmdir "$current" | Out-Null }
  New-Item -ItemType Junction -Path $current -Target $target | Out-Null

  # ---------- The ai-office command ----------
  $bin = Join-Path $Root 'bin'
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  # `ai-office update` runs the installer straight from this file, so no AI Office Node.js is running while it is replaced
  $shim = @(
    '@echo off',
    'setlocal',
    'set "AI_OFFICE_NODE=%~dp0..\node\node.exe"',
    'set "AI_OFFICE_APP=%~dp0..\app\current"',
    'if /i "%~1"=="update" goto update',
    'if /i "%~1"=="upgrade" goto update',
    '"%AI_OFFICE_NODE%" "%AI_OFFICE_APP%\bin\ai-office.mjs" %*',
    'exit /b %errorlevel%',
    ':update',
    'set "AI_OFFICE_UPDATE=1"',
    ('powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm ' + $Releases + '/latest/download/install.ps1 | iex"'),
    'exit /b %errorlevel%'
  ) -join "`r`n"
  $shimFile = Join-Path $bin 'ai-office.cmd'
  # cmd.exe reads a running batch file as it goes: rewrite it only when it changed
  $oldShim = if (Test-Path $shimFile) { [IO.File]::ReadAllText($shimFile) } else { '' }
  if ($oldShim -ne ($shim + "`r`n")) { [IO.File]::WriteAllText($shimFile, $shim + "`r`n", [Text.Encoding]::ASCII) }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $bin)) {
    [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';') + $bin) | Where-Object { $_ }) -join ';', 'User')
  }
  if (-not (($env:Path -split ';') -contains $bin)) { $env:Path = "$env:Path;$bin" }

  # Older versions: keep the one before this, remove the rest
  Get-ChildItem -LiteralPath $appRoot -Directory | Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and $_.Name -ne $version } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -Skip 1 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  # Leftovers of a run that stopped half-way
  Get-ChildItem -LiteralPath $Root -Directory -Filter '.node-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath (Join-Path $Root 'app') -Directory -Filter '.staging-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------- Start ----------
$aio = Join-Path $Root 'bin\ai-office.cmd'
Write-Host ''
Write-Host "AI Office $version is installed." -ForegroundColor Green
if ($env:AI_OFFICE_NO_START -eq '1') { Write-Host 'Start it with: ai-office start'; return }
if ($Updating -and -not $wasRunning) { Write-Host 'It was not running before; start it with: ai-office start'; return }
& $aio start
if ($LASTEXITCODE -ne 0) { Write-Host 'Check what is missing with: ai-office doctor'; return }
if (-not $Updating) { & $aio open }

Write-Host ''
$pf = $env:ProgramFiles
if (-not (Test-Path (Join-Path $HOME '.local\bin\claude.exe'))) {
  Write-Host 'To use a Claude subscription, install Claude Code: https://claude.com/product/claude-code'
}
if (-not ((Test-Path (Join-Path $pf 'Git\bin\bash.exe')) -or (Get-Command git -ErrorAction SilentlyContinue))) {
  Write-Host 'Claude Code on Windows needs Git for Windows: https://git-scm.com/download/win'
}
if (-not (Test-Path (Join-Path $pf 'Tailscale\tailscale.exe'))) {
  Write-Host 'To use AI Office from your phone, install Tailscale: https://tailscale.com/download'
}
Write-Host 'Open a new terminal to use the ai-office command (ai-office help lists everything).'
