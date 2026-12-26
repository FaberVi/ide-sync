<#
.SYNOPSIS
  Restarts Cursor on this workspace so a freshly installed IDE Sync build
  activates immediately, without a manual Developer: Reload Window.

.DESCRIPTION
  Spawns a detached finisher process (via WMI, so it survives Cursor's
  exit even when this script was launched from inside Cursor), asks every
  Cursor main window to close gracefully, waits for all Cursor processes
  to exit, force-terminates any stragglers, then relaunches Cursor.exe on
  the workspace folder.

  Note: Cursor autosaves editor state, but integrated terminals and any
  running agent/chat session in the closing window are interrupted.

  With -Repack it first rebuilds the VSIX from this repo and force-installs
  it, which makes the script a one-command dev loop:
    pnpm build -> package -> install -> restart Cursor.

.PARAMETER Workspace
  Folder to open in Cursor. Defaults to the folder containing this script.

.PARAMETER Force
  Skip the graceful-close wait in the finisher and terminate Cursor
  processes immediately.

.PARAMETER Repack
  Run `pnpm run package` and force-install the newest ide-sync-*.vsix
  before restarting.

.EXAMPLE
  .\restart-cursor.ps1
  .\restart-cursor.ps1 -Repack
#>
[CmdletBinding()]
param(
    [string]$Workspace = $PSScriptRoot,
    [switch]$Force,
    [switch]$Repack
)

$ErrorActionPreference = 'Stop'

function Resolve-CursorExe {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\cursor\Cursor.exe'),
        (Join-Path $env:ProgramFiles 'Cursor\Cursor.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Cursor\Cursor.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) { return $candidate }
    }
    throw "Cursor.exe not found in the standard install locations. Set up Cursor first, then rerun."
}

function Resolve-CursorCli([string]$CursorExe) {
    $bundled = Join-Path (Split-Path $CursorExe) 'resources\app\bin\cursor.cmd'
    if (Test-Path $bundled) { return $bundled }
    $onPath = Get-Command cursor -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    throw "cursor CLI not found (looked for $bundled and PATH)."
}

$cursorExe = Resolve-CursorExe
$workspacePath = (Resolve-Path $Workspace).Path

if ($Repack) {
    Write-Host "Packaging IDE Sync from $workspacePath ..."
    Push-Location $workspacePath
    try {
        & pnpm run package
        if ($LASTEXITCODE -ne 0) { throw "pnpm run package failed (exit $LASTEXITCODE)." }
        $vsix = Get-ChildItem -Path $workspacePath -Filter 'ide-sync-*.vsix' |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $vsix) { throw "No ide-sync-*.vsix found in $workspacePath after packaging." }
        $cli = Resolve-CursorCli $cursorExe
        Write-Host "Installing $($vsix.Name) ..."
        & $cli --install-extension $vsix.FullName --force
        if ($LASTEXITCODE -ne 0) { throw "Extension install failed (exit $LASTEXITCODE)." }
    } finally {
        Pop-Location
    }
}

# Detached finisher: waits for Cursor to exit (gracefully, then forced),
# then relaunches it. Created through WMI so it is not part of Cursor's
# process tree and survives being launched from inside Cursor itself.
$graceSeconds = if ($Force) { 0 } else { 25 }
$finisherPath = Join-Path $env:TEMP 'ide-sync-restart-finisher.ps1'
$finisherScript = @"
`$deadline = (Get-Date).AddSeconds($graceSeconds)
while ((Get-Process -Name Cursor -ErrorAction SilentlyContinue) -and (Get-Date) -lt `$deadline) {
    Start-Sleep -Milliseconds 500
}
if (Get-Process -Name Cursor -ErrorAction SilentlyContinue) {
    Stop-Process -Name Cursor -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}
Start-Process -FilePath '$cursorExe' -ArgumentList '"$workspacePath"'
Remove-Item `$MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
"@
Set-Content -Path $finisherPath -Value $finisherScript -Encoding ASCII
$cmdLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$finisherPath`""
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine }
if ($created.ReturnValue -ne 0) {
    throw "Could not spawn the detached restart finisher (WMI error $($created.ReturnValue))."
}

Write-Host "Closing Cursor windows gracefully (finisher pid $($created.ProcessId) will force-terminate stragglers after ${graceSeconds}s and relaunch) ..."
$mainWindows = Get-Process -Name Cursor -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 }
foreach ($proc in $mainWindows) {
    $null = $proc.CloseMainWindow()
}
Write-Host "Restart handed off to the finisher. Cursor will reopen on $workspacePath."
