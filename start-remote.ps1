param(
    [ValidateRange(1024, 65535)]
    [int] $Port = 8767,
    [switch] $Configure,
    [switch] $Background
)

$ErrorActionPreference = 'Stop'
$dashboardUrl = "http://127.0.0.1:$Port"

function Get-DashboardState {
    try {
        $reply = Invoke-RestMethod -Uri "$dashboardUrl/api/state" -TimeoutSec 2 -UseBasicParsing
        return $reply.state
    }
    catch {
        return $null
    }
}

function Open-Dashboard {
    $browserUrl = $dashboardUrl
    if ($Configure) { $browserUrl += '/?telegram=setup' }
    Write-Output "Alpha Research is running at $dashboardUrl. Set up Telegram in the dashboard."
    try {
        Start-Process -FilePath $browserUrl
    }
    catch {
        Write-Warning "Could not open the browser. Open $dashboardUrl directly."
    }
}

$existing = Get-DashboardState
if ($existing.telegramRemoteSetup -eq $true) {
    Open-Dashboard
    return
}
if ($existing) {
    throw "Port $Port already has a dashboard without web setup. Close that dashboard or choose a port with -Port."
}

$nodeExe = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$launch = [System.Diagnostics.ProcessStartInfo]::new()
$launch.FileName = $nodeExe
$launch.Arguments = "local-web.mjs --telegram-remote --port $Port"
$launch.WorkingDirectory = $PSScriptRoot
$launch.UseShellExecute = $false
$launch.CreateNoWindow = [bool]$Background
$runner = [System.Diagnostics.Process]::Start($launch)
$startupTimer = [System.Diagnostics.Stopwatch]::StartNew()
while (!$runner.HasExited -and $startupTimer.Elapsed.TotalSeconds -lt 14) {
    if ((Get-DashboardState).telegramRemoteSetup -eq $true) {
        Open-Dashboard
        if (!$Background) {
            $runner.WaitForExit()
            exit $runner.ExitCode
        }
        return
    }
    Start-Sleep -Milliseconds 250
}
if ($Background -and $runner.HasExited) {
    throw 'The remote dashboard could not start. Run the script without -Background to see the error.'
}
if ($runner.HasExited) { exit $runner.ExitCode }
throw "The dashboard did not confirm it was ready. Check $dashboardUrl."
