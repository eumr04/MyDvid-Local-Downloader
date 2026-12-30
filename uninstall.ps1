<#
.SYNOPSIS
    Removes the MyDvid Native Messaging Host registration from Brave, Chrome, and Edge,
    and cleans up generated host files and temporary job cache.
#>

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

# Follow Windows UI language automatically (zh* -> Chinese, otherwise English)
$IsZhLocale = $false
try {
    $IsZhLocale = ((Get-UICulture).Name -match '^zh')
} catch {}
function L([string]$zh, [string]$en) {
    if ($IsZhLocale) { return $zh }
    return $en
}

$HostName = "com.mydvid.host"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NativeManifestPath = Join-Path $RootDir "native_host\$HostName.json"
$HostBatPath = Join-Path $RootDir "native_host\host.bat"
$RegistryPaths = @(
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)
$LocalCachePaths = @(
    (Join-Path $env:LOCALAPPDATA "MyDvidExt"),
    (Join-Path $env:LOCALAPPDATA "MyDvid")
)
$MyDvidBinDir = (Join-Path $env:LOCALAPPDATA "MyDvid\bin").Trim().TrimEnd("\")

Write-Host (L "正在移除 MyDvid 原生消息宿主注册..." "Removing MyDvid Native Messaging Host registration...") -ForegroundColor Cyan

foreach ($RegPath in $RegistryPaths) {
    if (Test-Path -Path $RegPath) {
        Remove-Item -Path $RegPath -Recurse -Force
        Write-Host (L "  [完成] 已移除注册表项：$RegPath" "  [OK] Removed registry key: $RegPath") -ForegroundColor Green
    }
    else {
        Write-Host (L "  [信息] 注册表项不存在：$RegPath" "  [INFO] Registry key not present: $RegPath") -ForegroundColor DarkGray
    }
}

foreach ($GeneratedFile in @($NativeManifestPath, $HostBatPath)) {
    if (Test-Path -LiteralPath $GeneratedFile) {
        Remove-Item -LiteralPath $GeneratedFile -Force
        Write-Host (L "  [完成] 已移除生成的文件：$GeneratedFile" "  [OK] Removed generated file: $GeneratedFile") -ForegroundColor Green
    }
}

foreach ($CacheDir in $LocalCachePaths) {
    if (Test-Path -LiteralPath $CacheDir) {
        Remove-Item -LiteralPath $CacheDir -Recurse -Force
        Write-Host (L "  [完成] 已清理本地数据目录：$CacheDir" "  [OK] Cleaned local data directory: $CacheDir") -ForegroundColor Green
    }
}

$EnvKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
if ($EnvKey) {
    $PathRemoved = $false
    try {
        $RawPath = $EnvKey.GetValue("Path", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -ne $RawPath) {
            $RawStr = [string]$RawPath
            $Segments = @($RawStr.Split(";") | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
            $Kept = New-Object System.Collections.Generic.List[string]
            foreach ($Seg in $Segments) {
                $TrimmedSeg = $Seg.TrimEnd("\")
                $ExpandedSeg = [Environment]::ExpandEnvironmentVariables($Seg).TrimEnd("\")
                if ($TrimmedSeg -ieq $MyDvidBinDir -or $TrimmedSeg -ieq "%LOCALAPPDATA%\MyDvid\bin" -or $ExpandedSeg -ieq $MyDvidBinDir) {
                    $PathRemoved = $true
                    continue
                }
                $Kept.Add($Seg)
            }
            if ($PathRemoved) {
                if ($Kept.Count -gt 0) {
                    $EnvKey.SetValue("Path", ($Kept -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString)
                }
                else {
                    $EnvKey.DeleteValue("Path", $false)
                }
                Write-Host (L "  [完成] 已从用户 Path 中移除 $MyDvidBinDir" "  [OK] Removed $MyDvidBinDir from User Path") -ForegroundColor Green
            }
        }
    }
    finally {
        $EnvKey.Dispose()
    }

    if ($PathRemoved) {
        try {
            if (-not ([System.Management.Automation.PSTypeName]"MyDvid.Win32Env").Type) {
                Add-Type -Namespace "MyDvid" -Name "Win32Env" -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(
    System.IntPtr hWnd,
    uint Msg,
    System.UIntPtr wParam,
    string lParam,
    uint fuFlags,
    uint uTimeout,
    out System.UIntPtr lpdwResult
);
"@
            }
            $Result = [System.UIntPtr]::Zero
            [void][MyDvid.Win32Env]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$Result)
        }
        catch {
            Write-Host (L "  [警告] 无法广播 WM_SETTINGCHANGE 消息：$($_.Exception.Message)" "  [WARN] Could not broadcast WM_SETTINGCHANGE: $($_.Exception.Message)") -ForegroundColor Yellow
        }
    }
}

Write-Host (L "卸载完成。您还可以在 brave://extensions 中移除该扩展。" "Uninstall complete. You can also remove the extension from brave://extensions.") -ForegroundColor Green
