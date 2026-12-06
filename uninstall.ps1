<#
.SYNOPSIS
    Removes the MyDvid Native Messaging Host registration from Brave, Chrome, and Edge,
    and cleans up generated host files and temporary job cache.
#>

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$HostName = "com.mydvid.host"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NativeManifestPath = Join-Path $RootDir "native_host\$HostName.json"
$HostBatPath = Join-Path $RootDir "native_host\host.bat"
$RegistryPaths = @(
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)
$LocalCachePath = Join-Path $env:LOCALAPPDATA "MyDvidExt"

Write-Host "Removing MyDvid Native Messaging Host registration..." -ForegroundColor Cyan

foreach ($RegPath in $RegistryPaths) {
    if (Test-Path -Path $RegPath) {
        Remove-Item -Path $RegPath -Recurse -Force
        Write-Host "  [OK] Removed registry key: $RegPath" -ForegroundColor Green
    }
    else {
        Write-Host "  [INFO] Registry key not present: $RegPath" -ForegroundColor DarkGray
    }
}

foreach ($GeneratedFile in @($NativeManifestPath, $HostBatPath)) {
    if (Test-Path -LiteralPath $GeneratedFile) {
        Remove-Item -LiteralPath $GeneratedFile -Force
        Write-Host "  [OK] Removed generated file: $GeneratedFile" -ForegroundColor Green
    }
}

if (Test-Path -LiteralPath $LocalCachePath) {
    Remove-Item -LiteralPath $LocalCachePath -Recurse -Force
    Write-Host "  [OK] Cleaned ephemeral job directory: $LocalCachePath" -ForegroundColor Green
}

Write-Host "Uninstall complete. You can also remove the extension from brave://extensions." -ForegroundColor Green
