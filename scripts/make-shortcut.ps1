param([string] $ShortcutPath = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'AiHub.lnk'))

$launcherPath = Join-Path $PSScriptRoot 'aihub.ps1'
$repoFolder = Split-Path -Parent $PSScriptRoot
$pwshPath = (Get-Command pwsh).Source
$chromeAppIconPath = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\Default\Web Applications\_crx_pebcbnejoidnjeiihpecknaboaeipfpj\AiHub.ico'
$minimizedWindowStyle = 7

$shell = New-Object -ComObject WScript.Shell
if (Test-Path $ShortcutPath) {
    $previousShortcut = $shell.CreateShortcut($ShortcutPath)
    Write-Host "Replacing '$ShortcutPath', which ran '$($previousShortcut.TargetPath)' with arguments '$($previousShortcut.Arguments)'."
}

$shortcut = $shell.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = $pwshPath
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcherPath`""
$shortcut.WorkingDirectory = $repoFolder
$shortcut.WindowStyle = $minimizedWindowStyle
$shortcut.Description = 'Start the AiHub server if it is not running, then open the AiHub window'
if (Test-Path $chromeAppIconPath) {
    $shortcut.IconLocation = "$chromeAppIconPath,0"
} else {
    Write-Host "No Chrome app icon at '$chromeAppIconPath' (AiHub is not installed as a Chrome app); the shortcut keeps the pwsh icon."
}

$shortcut.Save()
Write-Host "Wrote '$ShortcutPath': '$pwshPath' $($shortcut.Arguments), working folder '$repoFolder', icon '$($shortcut.IconLocation)'. Launcher log: '$(Join-Path $repoFolder 'logs\launcher.log')'."
