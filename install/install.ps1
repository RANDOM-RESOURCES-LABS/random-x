# random OpenCode setup for Windows. First time (PowerShell):
#   git clone https://github.com/RANDOM-RESOURCES-LABS/random-x.git "$HOME\.random-x"; & "$HOME\.random-x\install\install.ps1"
# Later (update): run the same script again. Options are passed on (see: node tools\eg-opencode.mjs).
$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host "Node.js is missing: installing the LTS version with winget (it may ask you to accept its terms)."
    winget install -e --id OpenJS.NodeJS.LTS
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Node.js 20 or newer is needed: https://nodejs.org, then open a new PowerShell and run this again."
    exit 1
  }
}
$major = [int](node -p "process.versions.node.split('.')[0]")
if ($major -lt 20) {
  Write-Host "Node.js $(node -v) is too old; 20 or newer is needed. Update it, then run this again."
  exit 1
}
& node "$Repo\tools\eg-opencode.mjs" install @args
exit $LASTEXITCODE
