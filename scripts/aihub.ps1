# -Detached and -StopHeadless are set by a restart started inside an AiHub-hosted terminal, which hands the restart
# to a detached copy of this script with the answers it already got (A51). They are not meant to be typed.
param([ValidateSet('start', 'stop', 'restart', 'watchdog')] $Command = 'start', [switch]$Diagnostics, [switch]$NoBrowser, [int]$Minutes = 5, [switch]$Detached, [ValidateSet('ask', 'true', 'false')] [string]$StopHeadless = 'ask')

$repoFolder = Split-Path -Parent $PSScriptRoot
$port = if ($env:AIHUB_PORT) { [int]$env:AIHUB_PORT } else { 4317 }
$baseUrl = "http://127.0.0.1:$port"
$statusUrl = "$baseUrl/api/status"
$launcherLogPath = Join-Path $repoFolder 'logs\launcher.log'
$requestTimeoutSeconds = 5
$stopWaitSeconds = 40
# Open Claude Code sessions retry a dropped MCP server for about 31 s (5 tries, 1+2+4+8+16 s). A restart that is
# back inside that window reconnects them by itself; a slower one leaves them needing /mcp reconnect aihub.
$reconnectWindowSeconds = 31

function Write-LauncherLog([string] $message) {
    $line = "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff')) [pid $PID] $message"
    Write-Host $line
    New-Item -ItemType Directory -Force (Split-Path -Parent $launcherLogPath) | Out-Null
    Add-Content -Path $launcherLogPath -Value $line
}

# A frozen server keeps the port open but never answers, so it is killed by whoever owns the port.
function Stop-ServerOnPort {
    $listeners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    foreach ($ownerPid in ($listeners.OwningProcess | Sort-Object -Unique)) {
        $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerPid"
        $isAiHubServer = $null -ne $owner -and $owner.Name -eq 'node.exe' -and $owner.CommandLine -match 'src[\\/]+server[\\/]+main\.ts'
        if (-not $isAiHubServer) {
            $shownCommandLine = if ($null -eq $owner) { 'not readable' } else { $owner.CommandLine }
            Write-LauncherLog "Port $port is owned by pid $ownerPid ($($owner.Name)), which is not AiHub's server; nothing was killed. Command line: $shownCommandLine"
            throw "Port $port is owned by pid $ownerPid ($($owner.Name)), whose command line is not AiHub's server (node running src\server\main.ts): $shownCommandLine. Nothing was killed. Stop that process yourself or set AIHUB_PORT to a free port."
        }

        Stop-Process -Id $ownerPid -Force
        Write-LauncherLog "Killed the unresponsive AiHub server (pid $ownerPid, command line: $($owner.CommandLine))."
    }
}

# A detached restart has no one at its hidden console; its answers came from the terminal that started it.
function Test-CanAskUser {
    return -not $Detached -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
}

# AiHub gives its hosted terminals AIHUB_HOSTED=1 and AIHUB_HOST_PORT (src/server/terminals.ts). A terminal hosted by
# an AiHub on another port is not killed by stopping this one. An older AiHub sets no host port, so assume this one.
function Test-InsideHostingAiHub {
    if ($env:AIHUB_HOSTED -ne '1') {
        return $false
    }

    if ([string]::IsNullOrEmpty($env:AIHUB_HOST_PORT)) {
        return $true
    }

    # A non-numeric value is treated like an empty one (an older AiHub), so this AiHub is assumed to be the host.
    $hostPort = 0
    if (-not [int]::TryParse($env:AIHUB_HOST_PORT, [ref]$hostPort)) {
        Write-LauncherLog "AIHUB_HOST_PORT '$env:AIHUB_HOST_PORT' is not a whole number, so it was ignored; treating this terminal as hosted by the AiHub on port $port, the same as when AIHUB_HOST_PORT is empty."
        return $true
    }

    return $hostPort -eq $port
}

function Confirm-HostedChatsStop {
    try {
        $hostedChats = (Invoke-RestMethod "$baseUrl/api/hosted-chats" -TimeoutSec $requestTimeoutSeconds).chats
        $resumableCount = 0
        foreach ($hostedChat in $hostedChats) {
            $isResumable = $hostedChat.state -eq 'live' -and -not [string]::IsNullOrEmpty($hostedChat.sessionId)
            $chatName = if ($null -eq $hostedChat.story) { "cwd $($hostedChat.cwd)" } else { "story $($hostedChat.story.id)" }
            $chatGate = if ($null -eq $hostedChat.story) { 'none' } else { $hostedChat.story.gate }
            $chatAgents = if ($hostedChat.runningAgents.Count -eq 0) { 'none' } else { ($hostedChat.runningAgents | ForEach-Object { "$($_.role) ($($_.agentId))" }) -join ', ' }
            if ($isResumable) {
                $resumableCount++
                Write-LauncherLog "Hosted chat: $chatName, Gate: $chatGate, running agents: $chatAgents; will be resumed after AiHub starts again."
            } elseif ($hostedChat.state -eq 'lost') {
                Write-LauncherLog "Hosted chat: $chatName, Gate: $chatGate, running agents: $chatAgents; already lost, it is not resumed when AiHub starts (use its Resume button)."
            } else {
                Write-LauncherLog "Hosted chat: $chatName, Gate: $chatGate, running agents: $chatAgents; has no session id yet, so it will not be resumed after AiHub starts again."
            }
        }

        if ($resumableCount -gt 0 -and (Test-CanAskUser)) {
            $goAheadAnswer = Read-Host 'Go ahead? [y/N]'
            if ($goAheadAnswer -notmatch '^[yY]') {
                Write-LauncherLog 'Stop cancelled by the user; AiHub keeps running'
                return $false
            }
        }
    } catch {
        Write-LauncherLog "The hosted chats could not be read ($($_.Exception.Message)); going on with the shutdown."
    }

    return $true
}

# Returns 'true' or 'false' for /api/shutdown?stopHeadless=. A given -StopHeadless answer is used as is.
function Get-StopHeadlessAnswer {
    if ($StopHeadless -ne 'ask') {
        Write-LauncherLog "Stop headless runs: '$StopHeadless', given on the command line (Detached $Detached)."
        return $StopHeadless
    }

    $stopHeadlessAnswer = 'false'
    try {
        $headless = Invoke-RestMethod "$baseUrl/api/headless/running" -TimeoutSec $requestTimeoutSeconds
        if ($headless.count -gt 0 -and (Test-CanAskUser)) {
            $answer = Read-Host "Also stop $($headless.count) headless run(s)? [y/N]"
            if ($answer -match '^[yY]') {
                $stopHeadlessAnswer = 'true'
            }
        }

        Write-LauncherLog "Stop headless runs: '$stopHeadlessAnswer' ($($headless.count) headless run(s) running)."
    } catch {
        Write-LauncherLog "The headless runs could not be read ($($_.Exception.Message)); they are left running."
    }

    return $stopHeadlessAnswer
}

# Runs the restart in a copy of this script that AiHub's shutdown cannot kill. Stopping AiHub kills each hosted
# terminal with 'taskkill /T', which follows the parent-process chain, and ends the pty console. A process made by
# WMI (Win32_Process.Create) has WmiPrvSE.exe as its parent and its own hidden console, so it is in neither. It
# also starts with the user's default environment, so the AIHUB_* variables of this shell are passed on by hand.
function Start-DetachedRestart([string] $stopHeadlessAnswer) {
    $scriptPath = Join-Path $PSScriptRoot 'aihub.ps1'
    $shellPath = (Get-Process -Id $PID).Path
    $passedVariables = @(Get-ChildItem Env: | Where-Object { $_.Name -like 'AIHUB_*' -and $_.Name -notin @('AIHUB_HOSTED', 'AIHUB_HOST_PORT') })
    $commandLines = @($passedVariables | ForEach-Object { "`$env:$($_.Name) = '$($_.Value -replace "'", "''")'" })
    $diagnosticsSwitch = if ($Diagnostics) { ' -Diagnostics' } else { '' }
    $commandLines += "& '$($scriptPath -replace "'", "''")' restart -Detached -StopHeadless $stopHeadlessAnswer$diagnosticsSwitch"
    $encodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($commandLines -join [Environment]::NewLine))
    $commandLine = "`"$shellPath`" -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encodedCommand"
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine; CurrentDirectory = $repoFolder; ProcessStartupInformation = $startup }
    if ($created.ReturnValue -ne 0) {
        throw "Win32_Process.Create returned $($created.ReturnValue)"
    }

    Write-LauncherLog "restart_detached: inside an AiHub-hosted terminal (AIHUB_HOSTED $env:AIHUB_HOSTED, AIHUB_HOST_PORT '$env:AIHUB_HOST_PORT', port $port), so the restart was handed to a detached copy: pid $($created.ProcessId), shell '$shellPath', script '$scriptPath', StopHeadless $stopHeadlessAnswer, Diagnostics $Diagnostics, passed variables '$(($passedVariables.Name) -join ', ')'. It logs to '$launcherLogPath' with its own pid."
    return $created.ProcessId
}

function Stop-AiHub {
    if (-not (Confirm-HostedChatsStop)) {
        return $false
    }

    try {
        $stopHeadlessAnswer = Get-StopHeadlessAnswer
        Write-LauncherLog "Asking AiHub on $baseUrl to shut down (stopHeadless $stopHeadlessAnswer)."
        Invoke-RestMethod -Method Post "$baseUrl/api/shutdown?stopHeadless=$stopHeadlessAnswer" -TimeoutSec $requestTimeoutSeconds | Out-Null
    } catch {
        Write-LauncherLog "AiHub did not accept a shutdown request ($($_.Exception.Message)); checking who owns port $port."
        Stop-ServerOnPort
        return $true
    }

    # The server exits by itself within a few seconds (hosted terminals are killed first). If it still holds the
    # port after the wait, it is stuck, so it is killed the same way as an unresponsive one.
    $deadline = (Get-Date).AddSeconds($stopWaitSeconds)
    while ((Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
    }

    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
        Write-LauncherLog "AiHub accepted the shutdown but still holds port $port after $stopWaitSeconds s; killing it."
        Stop-ServerOnPort
    } else {
        Write-LauncherLog "AiHub stopped; port $port is free."
    }

    return $true
}

function Build-WebClient {
    Write-LauncherLog 'Building the web client: npm run build.'
    Push-Location $repoFolder
    try {
        $buildOutput = (npm run build 2>&1 | Out-String)
        $buildExitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    Write-LauncherLog "npm run build finished with exit code $buildExitCode. Output:$([Environment]::NewLine)$buildOutput"
    if ($buildExitCode -ne 0) {
        throw "npm run build failed with exit code $buildExitCode; see '$launcherLogPath'. The running AiHub, if any, was left alone."
    }
}

$parentProcessId = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").ParentProcessId
$parentProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $parentProcessId"
Write-LauncherLog "Launcher started: command '$Command', port $port, repo '$repoFolder', NoBrowser $NoBrowser, Diagnostics $Diagnostics, Detached $Detached, StopHeadless $StopHeadless, AIHUB_HOSTED '$env:AIHUB_HOSTED', AIHUB_HOST_PORT '$env:AIHUB_HOST_PORT', parent process '$($parentProcess.Name)' (pid $parentProcessId), log '$launcherLogPath'."

if ($Command -eq 'watchdog') {
    Write-LauncherLog "Starting the watchdog: check every $Minutes min, restart after two hung results in a row, log '$(Join-Path $repoFolder 'logs\watchdog.log')'. Stop it with Ctrl+C."
    node (Join-Path $PSScriptRoot 'aihub-watchdog.ts') --minutes $Minutes
    return
}

$restartTimer = $null
$isWebBuilt = $false
if ($Command -eq 'stop') {
    Stop-AiHub | Out-Null
    return
}

if ($Command -eq 'restart' -and -not $Detached -and (Test-InsideHostingAiHub)) {
    # Run here, the stop would kill this script with its terminal before the new server is started (A51). The
    # questions are asked here, where someone can answer them; the detached copy only acts on the answers.
    Write-LauncherLog "restart_inside_hosted_terminal: AIHUB_HOSTED $env:AIHUB_HOSTED, AIHUB_HOST_PORT '$env:AIHUB_HOST_PORT', port $port; asking first, then detaching the restart."
    if (-not (Confirm-HostedChatsStop)) {
        Write-LauncherLog 'Restart cancelled; AiHub keeps running.'
        return
    }

    $stopHeadlessAnswer = Get-StopHeadlessAnswer
    try {
        $detachedPid = Start-DetachedRestart $stopHeadlessAnswer
    } catch {
        Write-LauncherLog "restart_detach_failed: $($_.Exception.Message). Nothing was stopped; AiHub keeps running."
        throw "This terminal is hosted by the AiHub on port $port, so a restart from here would kill itself before AiHub starts again, and it could not be detached ($($_.Exception.Message)). Run 'scripts\aihub.ps1 restart' from a terminal outside AiHub."
    }

    Write-Host "The restart runs on its own now (pid $detachedPid). This terminal is hosted by AiHub, so it closes when AiHub stops; AiHub resumes its chats when it is back. Progress: '$launcherLogPath'."
    return
}

if ($Command -eq 'restart') {
    $restartTimer = [Diagnostics.Stopwatch]::StartNew()
    Build-WebClient
    $isWebBuilt = $true
    if (-not (Stop-AiHub)) {
        Write-LauncherLog 'Restart cancelled; AiHub keeps running.'
        return
    }

    Write-LauncherLog "Stopped after $([math]::Round($restartTimer.Elapsed.TotalSeconds, 1)) s; starting."
    # The AiHub window is still open and reloads by itself once the server answers.
    $NoBrowser = $true
}

$isRunning = $false
try {
    $status = Invoke-RestMethod $statusUrl -TimeoutSec $requestTimeoutSeconds
    $isRunning = $true
    $listenerPids = (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).OwningProcess | Sort-Object -Unique
    Write-LauncherLog "AiHub is already running on $baseUrl (version $($status.version), started $($status.startedAt), listener pid(s) $($listenerPids -join ', ')); reusing it, no second server started."
} catch {
    Write-LauncherLog "No answer from $statusUrl within $requestTimeoutSeconds s ($($_.Exception.Message)); checking who owns port $port."
    Stop-ServerOnPort
    $isRunning = $false
}

if (-not $isRunning) {
    if (-not (Test-Path (Join-Path $repoFolder 'node_modules'))) {
        Write-LauncherLog "No node_modules in '$repoFolder'; running npm install."
        Push-Location $repoFolder
        npm install
        Pop-Location
        Write-LauncherLog "npm install finished with exit code $LASTEXITCODE."
    }

    if (-not $isWebBuilt) {
        Build-WebClient
        $isWebBuilt = $true
    }

    $previousDiagnostics = $env:AIHUB_DIAGNOSTICS
    if ($Diagnostics) {
        $env:AIHUB_DIAGNOSTICS = '1'
    }

    try {
        # F8: window style 7 shows the server window minimized without activating it, so a launch by a Claude flow
        # (restart, start -NoBrowser) never takes the focus. Start-Process -WindowStyle Minimized activates the window.
        $windowShell = New-Object -ComObject WScript.Shell
        $windowShell.CurrentDirectory = $repoFolder
        $windowShell.Run('cmd.exe /c npm run dev', 7, $false) | Out-Null
        $serverWindow = Get-CimInstance Win32_Process -Filter "ParentProcessId = $PID AND Name = 'cmd.exe'" | Sort-Object CreationDate | Select-Object -Last 1
        $serverWindowPid = if ($null -eq $serverWindow) { 'unknown' } else { $serverWindow.ProcessId }
        Write-LauncherLog "window_opened_background: started the AiHub server 'cmd.exe /c npm run dev' in '$repoFolder' through WScript.Shell.Run window style 7 (minimized, not activated), cmd pid $serverWindowPid. Waiting up to 60 s for $statusUrl."
    } finally {
        if ($null -eq $previousDiagnostics) {
            Remove-Item Env:AIHUB_DIAGNOSTICS -ErrorAction SilentlyContinue
        } else {
            $env:AIHUB_DIAGNOSTICS = $previousDiagnostics
        }
    }

    $startTimer = [Diagnostics.Stopwatch]::StartNew()
    $deadline = (Get-Date).AddSeconds(60)
    while (-not $isRunning -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        try {
            $status = Invoke-RestMethod $statusUrl -TimeoutSec $requestTimeoutSeconds
            $isRunning = $true
        } catch {
            $isRunning = $false
        }
    }

    if (-not $isRunning) {
        Write-LauncherLog "AiHub did not answer on $baseUrl within 60 seconds; the server window (cmd pid $serverWindowPid) shows why."
        throw "AiHub did not answer on $baseUrl within 60 seconds."
    }

    Write-LauncherLog "AiHub answered after $([math]::Round($startTimer.Elapsed.TotalSeconds, 1)) s (version $($status.version), started $($status.startedAt))."
}

if ($null -ne $restartTimer) {
    $restartSeconds = [math]::Round($restartTimer.Elapsed.TotalSeconds, 1)
    if ($restartSeconds -le $reconnectWindowSeconds) {
        Write-LauncherLog "AiHub restarted in $restartSeconds s, inside the $reconnectWindowSeconds s MCP retry window: open Claude sessions should reconnect by themselves."
    } else {
        Write-LauncherLog "AiHub restarted in $restartSeconds s, past the $reconnectWindowSeconds s MCP retry window: run /mcp reconnect aihub in open Claude sessions whose /mcp shows aihub as failed."
    }
}

if ($NoBrowser) {
    Write-LauncherLog 'NoBrowser set; not opening the AiHub window.'
    return
}

# Chrome writes this shortcut when AiHub is installed as an app. It opens AiHub in its own window instead of a tab.
$appShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Chrome Apps\AiHub.lnk'
if (Test-Path $appShortcut) {
    Write-LauncherLog "Opening the AiHub app window through '$appShortcut'."
    Start-Process $appShortcut
} else {
    Write-LauncherLog "No Chrome app shortcut at '$appShortcut'; opening $baseUrl in a Chrome tab."
    Write-Host 'Opening AiHub in a Chrome tab. Click "Install app" at the top right to give it its own window.'
    Start-Process chrome $baseUrl
}
