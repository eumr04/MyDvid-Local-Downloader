<#
.SYNOPSIS
    MyDvid Local Downloader — One-Click Windows Companion App & Native Host Installer.

.DESCRIPTION
    1. Refreshes session PATH from Machine and User environment variables.
    2. Checks for python (excluding the Windows Store stub) and yt-dlp; if missing and
       winget is available, installs Python 3.13 and yt-dlp (bundling FFmpeg & Deno) automatically.
    3. Verifies ffmpeg and deno availability and warns clearly if a manual PATH refresh is needed.
    4. Preserves or generates the deterministic 2048-bit RSA SPKI "key" inside extension\manifest.json
       and resolves the 32-character Chromium Extension ID.
    5. Generates native_host\host.bat and BOM-free native_host\com.mydvid.host.json using exact local
       paths (keeping native_host\config.json portable) and registers NativeMessagingHosts in HKCU
       for Brave, Google Chrome, and Microsoft Edge.
    6. Copies the full extension\ path to the Windows clipboard, prints clear 3-step instructions,
       and opens brave://extensions if Brave is installed.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$ExtensionId = "",

    [Parameter(Mandatory = $false)]
    [switch]$NoBrowserLaunch
)

$ErrorActionPreference = "Stop"
$HostName = "com.mydvid.host"
$FixedExtensionId = "ngdlfplnglbaaeapjkoapondmjojamie"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExtDirPath = Join-Path $RootDir "extension"
$ExtManifestPath = Join-Path $ExtDirPath "manifest.json"
$NativeDir = Join-Path $RootDir "native_host"
$HostBatPath = Join-Path $NativeDir "host.bat"
$ConfigJsonPath = Join-Path $NativeDir "config.json"
$NativeManifestPath = Join-Path $NativeDir "$HostName.json"

# Register under Brave, Chrome, and Edge in HKCU (locked via allowed_origins to chrome-extension://<ID>/)
$RegistryPaths = @(
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath    = [Environment]::GetEnvironmentVariable("Path", "User")
    $myDvidBin   = Join-Path $env:LOCALAPPDATA "MyDvid\bin"
    $denoUserBin = Join-Path $env:USERPROFILE ".deno\bin"
    $wingetLinks = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"

    $combined = New-Object System.Collections.Generic.List[string]
    $seen = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($rawSeg in @(($myDvidBin, $denoUserBin, $wingetLinks, $machinePath, $userPath, $env:Path) -join ";").Split(";")) {
        $seg = $rawSeg.Trim()
        if ($seg -and $seen.Add($seg)) {
            $combined.Add($seg)
        }
    }
    $env:Path = ($combined -join ";")
}

function Resolve-ValidExecutable {
    param(
        [Parameter(Mandatory = $true)][string]$Name
    )
    $candidates = @(Get-Command $Name -All -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -eq "Application" })
    foreach ($cmd in $candidates) {
        $src = $cmd.Source
        if (-not $src -or -not (Test-Path -LiteralPath $src)) { continue }

        # Exclude Microsoft Store App Execution Alias stub (0-byte / WindowsApps python redirector)
        if ($Name -eq "python" -and $src -like "*\Microsoft\WindowsApps\python*.exe") {
            continue
        }

        if ($Name -eq "python") {
            try {
                $verOut = & $src -c "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')" 2>&1
                if ($LASTEXITCODE -ne 0 -or -not $verOut) { continue }
            }
            catch { continue }
        }
        return $src
    }
    return $null
}

function Find-FallbackBinary {
    param([Parameter(Mandatory = $true)][string]$Name)

    if ($Name -eq "python") {
        $pyDirs = @(
            (Join-Path $env:LOCALAPPDATA "Programs\Python"),
            (Join-Path $env:ProgramFiles "Python*")
        )
        foreach ($pattern in $pyDirs) {
            $found = Get-ChildItem -Path $pattern -Directory -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending |
                ForEach-Object { Join-Path $_.FullName "python.exe" } |
                Where-Object { Test-Path -LiteralPath $_ } |
                Select-Object -First 1
            if ($found) { return $found }
        }
    }

    $wingetPkgRoot = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path -LiteralPath $wingetPkgRoot) {
        $exeMap = @{
            "yt-dlp" = "yt-dlp.exe"
            "ffmpeg" = "ffmpeg.exe"
            "deno"   = "deno.exe"
        }
        if ($exeMap.ContainsKey($Name)) {
            $exeName = $exeMap[$Name]
            $found = Get-ChildItem -Path $wingetPkgRoot -Filter $exeName -Recurse -File -ErrorAction SilentlyContinue |
                Select-Object -First 1
            if ($found) { return $found.FullName }
        }
    }

    if ($Name -eq "wt") {
        $wtAlias = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\wt.exe"
        if (Test-Path -LiteralPath $wtAlias) { return $wtAlias }
    }

    return $null
}

function Install-WithWinget {
    param(
        [Parameter(Mandatory = $true)][string]$PackageId,
        [Parameter(Mandatory = $true)][string]$DisplayName,
        [Parameter(Mandatory = $true)][string]$WingetExe
    )
    Write-Host "  [AUTO] Installing $DisplayName via WinGet ($PackageId)..." -ForegroundColor Cyan
    & $WingetExe install --id $PackageId -e --accept-package-agreements --accept-source-agreements
    $code = $LASTEXITCODE
    Refresh-SessionPath
    if ($code -ne 0) {
        Write-Host "  [WARN] WinGet exited with code $code for $PackageId (checking if binary is now available)..." -ForegroundColor Yellow
    }
}

function Find-FfmpegExecutable {
    $inPath = Resolve-ValidExecutable -Name "ffmpeg"
    if ($inPath -and (Test-Path -LiteralPath $inPath)) {
        return $inPath
    }

    $directCandidates = @(
        (Join-Path $env:LOCALAPPDATA "MyDvid\bin\ffmpeg.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\ffmpeg.exe")
    )
    foreach ($candidate in $directCandidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    $gyanGlob = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe"
    $gyanMatch = Get-ChildItem -Path $gyanGlob -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($gyanMatch -and (Test-Path -LiteralPath $gyanMatch.FullName)) {
        return $gyanMatch.FullName
    }

    $fallback = Find-FallbackBinary -Name "ffmpeg"
    if ($fallback -and (Test-Path -LiteralPath $fallback)) {
        return $fallback
    }
    return $null
}

function Add-UserPathAndBroadcast {
    param([Parameter(Mandatory = $true)][string]$DirPath)

    $normalizedTarget = $DirPath.Trim().TrimEnd("\")
    if (-not $normalizedTarget) { return }

    $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    if (-not $envKey) {
        $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")
    }
    try {
        $rawPath = $envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $rawPath) { $rawPath = "" }
        $rawStr = [string]$rawPath

        $segments = @($rawStr.Split(";") | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
        $alreadyPresent = $false
        foreach ($seg in $segments) {
            $expandedSeg = [Environment]::ExpandEnvironmentVariables($seg).TrimEnd("\")
            if ($seg.TrimEnd("\") -ieq $normalizedTarget -or $expandedSeg -ieq $normalizedTarget) {
                $alreadyPresent = $true
                break
            }
        }

        if (-not $alreadyPresent) {
            $newSegments = @($segments + $normalizedTarget)
            $newPathValue = ($newSegments -join ";")
            $envKey.SetValue("Path", $newPathValue, [Microsoft.Win32.RegistryValueKind]::ExpandString)
            Write-Host "  [OK] Added $normalizedTarget to User Path in Windows Registry" -ForegroundColor Green
        }
    }
    finally {
        $envKey.Dispose()
    }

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
        $result = [System.UIntPtr]::Zero
        [void][MyDvid.Win32Env]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result)
    }
    catch {
        Write-Host "  [WARN] Could not broadcast WM_SETTINGCHANGE: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Install-FfmpegDirectFallback {
    $ffmpegUrl = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
    $destBinDir = Join-Path $env:LOCALAPPDATA "MyDvid\bin"
    $runId = [Guid]::NewGuid().ToString("N")
    $tempZip = Join-Path $env:TEMP "mydvid_ffmpeg_$runId.zip"
    $tempExtract = Join-Path $env:TEMP "mydvid_ffmpeg_$runId"

    Write-Host "  [AUTO] Downloading FFmpeg essentials zip fallback ($ffmpegUrl)..." -ForegroundColor Cyan
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    try {
        Invoke-WebRequest -Uri $ffmpegUrl -OutFile $tempZip -UseBasicParsing -ErrorAction Stop
        if (-not (Test-Path -LiteralPath $tempZip)) {
            throw "Downloaded archive missing at $tempZip"
        }

        New-Item -ItemType Directory -Path $tempExtract -Force | Out-Null
        Expand-Archive -LiteralPath $tempZip -DestinationPath $tempExtract -Force

        $ffmpegFile = Get-ChildItem -Path $tempExtract -Filter "ffmpeg.exe" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
        $ffprobeFile = Get-ChildItem -Path $tempExtract -Filter "ffprobe.exe" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1

        if (-not $ffmpegFile) {
            throw "ffmpeg.exe was not found inside the downloaded archive."
        }

        New-Item -ItemType Directory -Path $destBinDir -Force | Out-Null
        Copy-Item -LiteralPath $ffmpegFile.FullName -Destination (Join-Path $destBinDir "ffmpeg.exe") -Force
        if ($ffprobeFile) {
            Copy-Item -LiteralPath $ffprobeFile.FullName -Destination (Join-Path $destBinDir "ffprobe.exe") -Force
        }

        Write-Host "  [OK] Extracted FFmpeg binaries to $destBinDir" -ForegroundColor Green
        Add-UserPathAndBroadcast -DirPath $destBinDir
        Refresh-SessionPath
    }
    finally {
        if (Test-Path -LiteralPath $tempZip) {
            Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $tempExtract) {
            Remove-Item -LiteralPath $tempExtract -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Find-DenoExecutable {
    $inPath = Resolve-ValidExecutable -Name "deno"
    if ($inPath -and (Test-Path -LiteralPath $inPath)) {
        return $inPath
    }

    $directCandidates = @(
        (Join-Path $env:USERPROFILE ".deno\bin\deno.exe"),
        (Join-Path $env:LOCALAPPDATA "MyDvid\bin\deno.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\deno.exe")
    )
    foreach ($candidate in $directCandidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    $fallback = Find-FallbackBinary -Name "deno"
    if ($fallback -and (Test-Path -LiteralPath $fallback)) {
        return $fallback
    }
    return $null
}

function Install-DenoDirectFallback {
    $denoUrl = "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"
    $destBinDir = Join-Path $env:LOCALAPPDATA "MyDvid\bin"
    $runId = [Guid]::NewGuid().ToString("N")
    $tempZip = Join-Path $env:TEMP "mydvid_deno_$runId.zip"
    $tempExtract = Join-Path $env:TEMP "mydvid_deno_$runId"

    Write-Host "  [AUTO] Downloading Deno runtime zip fallback ($denoUrl)..." -ForegroundColor Cyan
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    try {
        Invoke-WebRequest -Uri $denoUrl -OutFile $tempZip -UseBasicParsing -ErrorAction Stop
        if (-not (Test-Path -LiteralPath $tempZip)) {
            throw "Downloaded archive missing at $tempZip"
        }

        New-Item -ItemType Directory -Path $tempExtract -Force | Out-Null
        Expand-Archive -LiteralPath $tempZip -DestinationPath $tempExtract -Force

        $denoFile = Get-ChildItem -Path $tempExtract -Filter "deno.exe" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $denoFile) {
            throw "deno.exe was not found inside the downloaded archive."
        }

        New-Item -ItemType Directory -Path $destBinDir -Force | Out-Null
        Copy-Item -LiteralPath $denoFile.FullName -Destination (Join-Path $destBinDir "deno.exe") -Force

        Write-Host "  [OK] Extracted Deno runtime to $destBinDir" -ForegroundColor Green
        Add-UserPathAndBroadcast -DirPath $destBinDir
        Refresh-SessionPath
    }
    finally {
        if (Test-Path -LiteralPath $tempZip) {
            Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $tempExtract) {
            Remove-Item -LiteralPath $tempExtract -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Find-BraveExecutable {
    $cmd = Get-Command "brave.exe" -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }

    $regLocations = @(
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\brave.exe",
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\brave.exe"
    )
    foreach ($rp in $regLocations) {
        if (Test-Path -Path $rp) {
            $val = (Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue)."(Default)"
            if ($val -and (Test-Path -LiteralPath $val)) {
                return $val
            }
        }
    }

    $candidates = @(
        (Join-Path $env:ProgramFiles "BraveSoftware\Brave-Browser\Application\brave.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "BraveSoftware\Brave-Browser\Application\brave.exe"),
        (Join-Path $env:LOCALAPPDATA "BraveSoftware\Brave-Browser\Application\brave.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) {
            return $c
        }
    }
    return $null
}

function Encode-DerLength {
    param([int]$Length)
    if ($Length -lt 0x80) {
        return [byte[]]@([byte]$Length)
    }
    elseif ($Length -le 0xFF) {
        return [byte[]]@(0x81, [byte]$Length)
    }
    else {
        $hi = [byte](($Length -shr 8) -band 0xFF)
        $lo = [byte]($Length -band 0xFF)
        return [byte[]]@(0x82, $hi, $lo)
    }
}

function Encode-DerTlv {
    param(
        [byte]$Tag,
        [byte[]]$Value
    )
    [byte[]]$lenBytes = @(Encode-DerLength -Length $Value.Length)
    $out = New-Object byte[] (1 + $lenBytes.Length + $Value.Length)
    $out[0] = $Tag
    [Array]::Copy($lenBytes, 0, $out, 1, $lenBytes.Length)
    [Array]::Copy($Value, 0, $out, 1 + $lenBytes.Length, $Value.Length)
    return $out
}

function Encode-DerUnsignedInteger {
    param([byte[]]$Bytes)
    $idx = 0
    while ($idx -lt ($Bytes.Length - 1) -and $Bytes[$idx] -eq 0) {
        $idx++
    }
    [byte[]]$trimmed = @($Bytes[$idx..($Bytes.Length - 1)])
    if ($trimmed[0] -ge 0x80) {
        $prefixed = New-Object byte[] ($trimmed.Length + 1)
        $prefixed[0] = 0x00
        [Array]::Copy($trimmed, 0, $prefixed, 1, $trimmed.Length)
        return (Encode-DerTlv -Tag 0x02 -Value $prefixed)
    }
    return (Encode-DerTlv -Tag 0x02 -Value $trimmed)
}

function New-RsaSpkiBase64 {
    $rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider(2048)
    try {
        $params = $rsa.ExportParameters($false)
        [byte[]]$modTlv = @(Encode-DerUnsignedInteger -Bytes $params.Modulus)
        [byte[]]$expTlv = @(Encode-DerUnsignedInteger -Bytes $params.Exponent)

        $seqInner = New-Object byte[] ($modTlv.Length + $expTlv.Length)
        [Array]::Copy($modTlv, 0, $seqInner, 0, $modTlv.Length)
        [Array]::Copy($expTlv, 0, $seqInner, $modTlv.Length, $expTlv.Length)
        [byte[]]$rsaPubKeyDer = @(Encode-DerTlv -Tag 0x30 -Value $seqInner)

        $bitStringInner = New-Object byte[] ($rsaPubKeyDer.Length + 1)
        $bitStringInner[0] = 0x00
        [Array]::Copy($rsaPubKeyDer, 0, $bitStringInner, 1, $rsaPubKeyDer.Length)
        [byte[]]$bitStringDer = @(Encode-DerTlv -Tag 0x03 -Value $bitStringInner)

        [byte[]]$algIdDer = @(
            0x30, 0x0D,
            0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01,
            0x05, 0x00
        )

        $spkiInner = New-Object byte[] ($algIdDer.Length + $bitStringDer.Length)
        [Array]::Copy($algIdDer, 0, $spkiInner, 0, $algIdDer.Length)
        [Array]::Copy($bitStringDer, 0, $spkiInner, $algIdDer.Length, $bitStringDer.Length)
        [byte[]]$spkiDer = @(Encode-DerTlv -Tag 0x30 -Value $spkiInner)

        return [Convert]::ToBase64String($spkiDer)
    }
    finally {
        $rsa.PersistKeyInCsp = $false
        $rsa.Dispose()
    }
}

function Get-ChromiumExtensionIdFromKey {
    param([Parameter(Mandatory = $true)][string]$Base64Key)
    $spkiBytes = [Convert]::FromBase64String($Base64Key)
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $digest = $sha256.ComputeHash($spkiBytes)
    }
    finally {
        $sha256.Dispose()
    }

    $chars = New-Object char[] 32
    $baseChar = [int][char]'a'
    for ($i = 0; $i -lt 16; $i++) {
        $b = $digest[$i]
        $hi = ($b -shr 4) -band 0x0F
        $lo = $b -band 0x0F
        $chars[$i * 2] = [char]($baseChar + $hi)
        $chars[$i * 2 + 1] = [char]($baseChar + $lo)
    }
    return (-join $chars)
}

function Get-InstalledBrowserOrigins {
    param([Parameter(Mandatory = $true)][string]$ExpectedExtPath)

    $origins = New-Object System.Collections.Generic.List[string]
    $normalizedExpected = $ExpectedExtPath.TrimEnd("\")
    $userDataRoots = @(
        (Join-Path $env:LOCALAPPDATA "BraveSoftware\Brave-Browser\User Data"),
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\User Data")
    )

    foreach ($udRoot in $userDataRoots) {
        if (-not $udRoot -or -not (Test-Path -LiteralPath $udRoot)) { continue }
        $prefFiles = Get-ChildItem -Path $udRoot -Directory -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName "Preferences" } |
            Where-Object { Test-Path -LiteralPath $_ }

        foreach ($prefPath in $prefFiles) {
            try {
                $prefRaw = Get-Content -LiteralPath $prefPath -Raw -Encoding UTF8 -ErrorAction Stop
                $prefObj = $prefRaw | ConvertFrom-Json -ErrorAction Stop
                $settings = $prefObj.extensions.settings
                if (-not $settings) { continue }

                foreach ($prop in $settings.PSObject.Properties) {
                    $extId = [string]$prop.Name
                    if ($extId -notmatch "^[a-p]{32}$") { continue }
                    $entry = $prop.Value
                    $entryPath = if ($entry.path) { ([string]$entry.path).TrimEnd("\") } else { "" }
                    $entryName = if ($entry.manifest -and $entry.manifest.name) { [string]$entry.manifest.name } else { "" }
                    if ($entryPath -ieq $normalizedExpected -or $entryName -eq "MyDvid Local Downloader") {
                        $origins.Add("chrome-extension://$extId/")
                    }
                }
            }
            catch {
                # Ignore unreadable/locked browser Preferences files
            }
        }
    }
    return @($origins)
}

try {
    Write-Host ""
    Write-Host "================================================================" -ForegroundColor Cyan
    Write-Host " MyDvid Local Downloader - One-Click Companion Setup" -ForegroundColor Cyan
    Write-Host "================================================================" -ForegroundColor Cyan

    # ---------------------------------------------------------------------------
    # Step 1: Refresh PATH & Provision / Validate Local Dependencies
    # ---------------------------------------------------------------------------
    Write-Host "`n[1/5] Refreshing PATH & checking local dependencies..." -ForegroundColor White

    Refresh-SessionPath
    $WingetPath = Resolve-ValidExecutable -Name "winget"

    $PythonPath = Resolve-ValidExecutable -Name "python"
    if (-not $PythonPath) { $PythonPath = Find-FallbackBinary -Name "python" }

    if (-not $PythonPath) {
        if ($WingetPath) {
            Install-WithWinget -PackageId "Python.Python.3.13" -DisplayName "Python 3.13" -WingetExe $WingetPath
            $PythonPath = Resolve-ValidExecutable -Name "python"
            if (-not $PythonPath) { $PythonPath = Find-FallbackBinary -Name "python" }
        }
    }

    $YtDlpPath = Resolve-ValidExecutable -Name "yt-dlp"
    if (-not $YtDlpPath) { $YtDlpPath = Find-FallbackBinary -Name "yt-dlp" }

    if (-not $YtDlpPath) {
        if ($WingetPath) {
            Install-WithWinget -PackageId "yt-dlp.yt-dlp" -DisplayName "yt-dlp" -WingetExe $WingetPath
            $YtDlpPath = Resolve-ValidExecutable -Name "yt-dlp"
            if (-not $YtDlpPath) { $YtDlpPath = Find-FallbackBinary -Name "yt-dlp" }
        }
    }
    else {
        Write-Host "  [AUTO] Updating yt-dlp..." -ForegroundColor Cyan
        try {
            & $YtDlpPath -U | Out-Null
        }
        catch {
            Write-Host "  [WARN] yt-dlp self-update skipped: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    # Explicitly verify/install FFmpeg (WinGet Gyan.FFmpeg -> direct gyan.dev zip fallback)
    Refresh-SessionPath
    $FfmpegPath = Find-FfmpegExecutable
    if (-not $FfmpegPath) {
        if ($WingetPath) {
            Install-WithWinget -PackageId "Gyan.FFmpeg" -DisplayName "FFmpeg (Gyan.FFmpeg)" -WingetExe $WingetPath
            $FfmpegPath = Find-FfmpegExecutable
        }
        if (-not $FfmpegPath) {
            try {
                Install-FfmpegDirectFallback
            }
            catch {
                Write-Host "  [WARN] FFmpeg direct ZIP fallback failed: $($_.Exception.Message)" -ForegroundColor Yellow
            }
            $FfmpegPath = Find-FfmpegExecutable
        }
    }

    # Explicitly verify/install Deno JS runtime for YouTube EJS challenges
    Refresh-SessionPath
    $DenoPath = Find-DenoExecutable
    $NodePath = Resolve-ValidExecutable -Name "node"
    if (-not $DenoPath) {
        if ($WingetPath) {
            Install-WithWinget -PackageId "DenoLand.Deno" -DisplayName "Deno (YouTube JS runtime)" -WingetExe $WingetPath
            $DenoPath = Find-DenoExecutable
        }
        if (-not $DenoPath -and -not $NodePath) {
            try {
                Install-DenoDirectFallback
            }
            catch {
                Write-Host "  [WARN] Deno direct ZIP fallback failed: $($_.Exception.Message)" -ForegroundColor Yellow
            }
            $DenoPath = Find-DenoExecutable
        }
    }

    # Re-refresh PATH and verify ffmpeg, deno, node, and Windows Terminal
    Refresh-SessionPath
    $FfmpegInPath = Resolve-ValidExecutable -Name "ffmpeg"
    if (-not $FfmpegPath -or -not (Test-Path -LiteralPath $FfmpegPath)) {
        $FfmpegPath = Find-FfmpegExecutable
    }

    $DenoInPath   = Resolve-ValidExecutable -Name "deno"
    if (-not $DenoPath -or -not (Test-Path -LiteralPath $DenoPath)) {
        $DenoPath = Find-DenoExecutable
    }

    $NodePath     = Resolve-ValidExecutable -Name "node"
    $WtPath       = Resolve-ValidExecutable -Name "wt"
    if (-not $WtPath) { $WtPath = Find-FallbackBinary -Name "wt" }

    $MissingFatal = @()
    if (-not $PythonPath) {
        $MissingFatal += "Python 3.10+ (winget install -e --id Python.Python.3.13)"
    }
    if (-not $YtDlpPath) {
        $MissingFatal += "yt-dlp (winget install -e --id yt-dlp.yt-dlp)"
    }
    if (-not $FfmpegPath -or -not (Test-Path -LiteralPath $FfmpegPath)) {
        $MissingFatal += "FFmpeg (winget install --id Gyan.FFmpeg -e)"
    }

    if ($MissingFatal.Count -gt 0) {
        Write-Host "  [ERROR] Required dependencies could not be found or installed:" -ForegroundColor Red
        foreach ($item in $MissingFatal) {
            Write-Host "    - $item" -ForegroundColor Red
        }
        if (-not $WingetPath) {
            Write-Host "  [HINT] 'winget' was not found on this machine. Install Python 3.13, yt-dlp, and FFmpeg manually, then re-run setup.bat." -ForegroundColor Yellow
        }
        throw "Missing required runtime dependencies."
    }

    Write-Host "  [OK] Python : $PythonPath" -ForegroundColor Green
    Write-Host "  [OK] yt-dlp : $YtDlpPath" -ForegroundColor Green

    if ($FfmpegInPath) {
        Write-Host "  [OK] FFmpeg : $FfmpegInPath" -ForegroundColor Green
    }
    else {
        Write-Host "  [OK] FFmpeg : $FfmpegPath (verified on disk; pinned into host.bat PATH)" -ForegroundColor Green
        Write-Host "  [WARN] 'ffmpeg' is not yet visible in older terminal sessions. Restart open terminals or browsers if needed." -ForegroundColor Yellow
    }

    if ($DenoInPath) {
        Write-Host "  [OK] Deno   : $DenoInPath" -ForegroundColor Green
    }
    elseif ($DenoPath) {
        Write-Host "  [OK] Deno   : $DenoPath (detected in WinGet package; pinned into host.bat PATH)" -ForegroundColor Green
        Write-Host "  [WARN] 'deno' is not yet visible in your global shell PATH. Restart open terminals or sign out/in to refresh PATH manually." -ForegroundColor Yellow
    }
    elseif ($NodePath) {
        Write-Host "  [OK] JS EJS : Node.js ($NodePath) [auto-fallback enabled]" -ForegroundColor Green
        Write-Host "  [WARN] 'deno' not found in PATH (Node.js will handle EJS challenges). If WinGet just installed Deno, restart your terminal/browser to refresh PATH." -ForegroundColor Yellow
    }
    else {
        Write-Host "  [WARN] Neither 'deno' nor 'node' found in PATH. Restart your terminal/browser if WinGet just installed yt-dlp/Deno, or run: winget install -e --id DenoLand.Deno" -ForegroundColor Yellow
    }

    if ($WtPath) {
        Write-Host "  [OK] Term   : Windows Terminal ($WtPath)" -ForegroundColor Green
    }
    else {
        Write-Host "  [INFO] Windows Terminal (wt.exe) not found; standalone Python console will be used." -ForegroundColor DarkGray
    }

    # ---------------------------------------------------------------------------
    # Step 2: Resolve or Compute Deterministic Extension ID
    # ---------------------------------------------------------------------------
    Write-Host "`n[2/5] Resolving Chromium Extension ID..." -ForegroundColor White

    if (-not (Test-Path -LiteralPath $ExtManifestPath)) {
        throw "Extension manifest not found at: $ExtManifestPath"
    }

    $ExtManifestRaw = Get-Content -LiteralPath $ExtManifestPath -Raw -Encoding UTF8
    $ExtManifestObj = $ExtManifestRaw | ConvertFrom-Json

    $ResolvedId = $FixedExtensionId

    if ($ExtensionId.Trim() -ne "") {
        $Candidate = $ExtensionId.Trim().ToLowerInvariant()
        if ($Candidate -notmatch "^[a-p]{32}$") {
            throw "Invalid -ExtensionId '$ExtensionId'. Chromium Extension IDs must be exactly 32 characters using letters a-p."
        }
        $ResolvedId = $Candidate
        Write-Host "  [OK] Using manual override Extension ID: $ResolvedId" -ForegroundColor Green
    }
    else {
        $ExistingKey = ""
        if ($ExtManifestObj.PSObject.Properties.Match("key").Count -gt 0 -and $ExtManifestObj.key) {
            $ExistingKey = [string]$ExtManifestObj.key
        }

        if (-not $ExistingKey) {
            $NewKey = New-RsaSpkiBase64
            if ($ExtManifestObj.PSObject.Properties.Match("key").Count -gt 0) {
                $ExtManifestObj.key = $NewKey
            }
            else {
                $ExtManifestObj | Add-Member -NotePropertyName "key" -NotePropertyValue $NewKey
            }
            $ManifestJsonOut = $ExtManifestObj | ConvertTo-Json -Depth 10
            Write-Utf8NoBom -Path $ExtManifestPath -Content ($ManifestJsonOut + "`n")
            $ExistingKey = $NewKey
            Write-Host "  [OK] Generated static 2048-bit RSA public key in extension\manifest.json" -ForegroundColor Green
        }
        else {
            Write-Host "  [OK] Using deterministic RSA public key in extension\manifest.json" -ForegroundColor Green
        }

        $ResolvedId = Get-ChromiumExtensionIdFromKey -Base64Key $ExistingKey
        Write-Host "  [OK] Extension ID : $ResolvedId" -ForegroundColor Green
    }

    # ---------------------------------------------------------------------------
    # Step 3: Generate host.bat & Ensure Portable Download Folder
    # ---------------------------------------------------------------------------
    Write-Host "`n[3/5] Generating host.bat & verifying download directory..." -ForegroundColor White

    $BinDirs = New-Object System.Collections.Generic.List[string]
    $SeenBinDirs = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($binFile in @($PythonPath, $YtDlpPath, $FfmpegPath, $DenoPath, $NodePath)) {
        if ($binFile) {
            $dir = Split-Path -Parent $binFile
            if ($dir -and $SeenBinDirs.Add($dir)) {
                $BinDirs.Add($dir)
            }
        }
    }
    $ExtraPathPrefix = ($BinDirs -join ";")

    $HostBatLines = @(
        "@echo off",
        "setlocal",
        "set PYTHONIOENCODING=utf-8",
        "set PYTHONUNBUFFERED=1"
    )
    if ($ExtraPathPrefix) {
        $HostBatLines += "set `"PATH=$ExtraPathPrefix;%PATH%`""
    }
    $HostBatLines += "`"$PythonPath`" -u `"%~dp0bridge.py`" %*"
    Write-Utf8NoBom -Path $HostBatPath -Content (($HostBatLines -join "`r`n") + "`r`n")
    Write-Host "  [OK] Wrote launcher : $HostBatPath" -ForegroundColor Green

    $CfgDlRaw = "%USERPROFILE%\Downloads\Videos"
    if (Test-Path -LiteralPath $ConfigJsonPath) {
        $CfgObj = Get-Content -LiteralPath $ConfigJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($CfgObj.download_dir) {
            $CfgDlRaw = [string]$CfgObj.download_dir
        }
    }
    $DefaultDlDir = [Environment]::ExpandEnvironmentVariables($CfgDlRaw)
    try {
        if (-not (Test-Path -LiteralPath $DefaultDlDir)) {
            New-Item -ItemType Directory -Path $DefaultDlDir -Force -ErrorAction Stop | Out-Null
            Write-Host "  [OK] Created download folder  : $DefaultDlDir" -ForegroundColor Green
        }
        else {
            Write-Host "  [OK] Verified download folder : $DefaultDlDir" -ForegroundColor Green
        }
    }
    catch {
        Write-Host "  [INFO] Download folder will be created on first download: $DefaultDlDir" -ForegroundColor Yellow
    }

    # ---------------------------------------------------------------------------
    # Step 4: Generate BOM-Free com.mydvid.host.json & Register HKCU Keys
    # ---------------------------------------------------------------------------
    Write-Host "`n[4/5] Writing Native Messaging manifest & registering browsers..." -ForegroundColor White

    $AllowedOrigins = New-Object System.Collections.Generic.List[string]
    $SeenOrigins = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($candidateOrigin in @(
        "chrome-extension://$FixedExtensionId/",
        "chrome-extension://$ResolvedId/"
    )) {
        if ($SeenOrigins.Add($candidateOrigin)) {
            $AllowedOrigins.Add($candidateOrigin)
        }
    }
    foreach ($discoveredOrigin in (Get-InstalledBrowserOrigins -ExpectedExtPath $ExtDirPath)) {
        if ($SeenOrigins.Add($discoveredOrigin)) {
            $AllowedOrigins.Add($discoveredOrigin)
        }
    }

    $NativeManifestObj = [ordered]@{
        name            = $HostName
        description     = "MyDvid Local yt-dlp & FFmpeg Native Messaging Host"
        path            = $HostBatPath
        type            = "stdio"
        allowed_origins = @($AllowedOrigins)
    }

    Write-Utf8NoBom -Path $NativeManifestPath -Content (($NativeManifestObj | ConvertTo-Json -Depth 6) + "`n")
    Write-Host "  [OK] Wrote manifest : $NativeManifestPath" -ForegroundColor Green

    foreach ($RegPath in $RegistryPaths) {
        $ParentRegPath = Split-Path -Parent $RegPath
        if (-not (Test-Path -Path $ParentRegPath)) {
            New-Item -Path $ParentRegPath -Force | Out-Null
        }
        if (-not (Test-Path -Path $RegPath)) {
            New-Item -Path $RegPath -Force | Out-Null
        }
        Set-ItemProperty -Path $RegPath -Name "(Default)" -Value $NativeManifestPath

        $VerifiedValue = (Get-ItemProperty -Path $RegPath)."(Default)"
        if ($VerifiedValue -ne $NativeManifestPath) {
            throw "Registry verification failed for $RegPath"
        }
        Write-Host "  [OK] Registered HKCU: $RegPath" -ForegroundColor Green
    }

    # ---------------------------------------------------------------------------
    # Step 5: Copy Extension Path to Clipboard, Print Instructions & Open Brave
    # ---------------------------------------------------------------------------
    Write-Host "`n[5/5] Finalizing onboarding shortcuts..." -ForegroundColor White

    $CopiedToClipboard = $false
    try {
        Set-Clipboard -Value $ExtDirPath -ErrorAction Stop
        $CopiedToClipboard = $true
        Write-Host "  [OK] Copied extension folder path to clipboard!" -ForegroundColor Green
    }
    catch {
        Write-Host "  [INFO] Could not copy to clipboard automatically; copy the path shown below." -ForegroundColor Yellow
    }

    $BraveExe = Find-BraveExecutable
    if ($BraveExe -and -not $NoBrowserLaunch) {
        try {
            Start-Process -FilePath $BraveExe -ArgumentList "brave://extensions" | Out-Null
            Write-Host "  [OK] Opened brave://extensions in Brave Browser" -ForegroundColor Green
        }
        catch {
            Write-Host "  [INFO] Open brave://extensions manually in Brave Browser." -ForegroundColor Yellow
        }
    }
    elseif ($BraveExe) {
        Write-Host "  [OK] Brave detected at: $BraveExe (browser launch skipped via -NoBrowserLaunch)" -ForegroundColor DarkGray
    }

    Write-Host ""
    Write-Host "================================================================" -ForegroundColor Green
    Write-Host " Setup Complete! You can now load the extension folder in your browser." -ForegroundColor Green
    Write-Host "================================================================" -ForegroundColor Green
    Write-Host " Finish loading the extension in 3 quick steps:" -ForegroundColor White
    Write-Host "   1. In Brave (brave://extensions), Chrome (chrome://extensions), or Edge (edge://extensions),"
    Write-Host "      enable 'Developer mode' in the top-right corner."
    if ($CopiedToClipboard) {
        Write-Host "   2. Click 'Load unpacked' and press Ctrl+V to paste (already in your clipboard):"
    }
    else {
        Write-Host "   2. Click 'Load unpacked' and select this folder:"
    }
    Write-Host "      $ExtDirPath" -ForegroundColor Cyan
    Write-Host "   3. Extension ID is fixed to '$ResolvedId' (click 'Retry Connection' inside the MyDvid popup if already open)." -ForegroundColor Cyan
    Write-Host ""
}
catch {
    Write-Host ""
    Write-Host "Setup failed: $_" -ForegroundColor Red
    exit 1
}
