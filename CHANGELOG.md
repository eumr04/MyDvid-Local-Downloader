# Changelog

All notable changes to **MyDvid Local Downloader** are documented in this file.

## [1.2.1] - 2026-12-10

### Changed
- **Live-Updating Custom Quality Dropdown (`#qualityDropdown`):** Replaced the native `<select>` quality control in the popup with a custom HTML/CSS/JS listbox dropdown that updates available resolutions live in real time while open as background probing completes, includes an inline `"Syncing available qualities..."` status header during active probes, and supports full keyboard navigation (`ArrowUp`, `ArrowDown`, `Enter`, `Space`, `Escape`, plus click-outside to close).

## [1.2.0] - 2026-12-09

### Added
- **Deno Runtime Status & Updater:** Surfaced `Deno` installation status and version in **Settings -> Engine & Tools**, with integrated `winget` / `deno upgrade` checks alongside `yt-dlp` and `FFmpeg`.
- **Click-to-Reveal Completed Files:** Clicking a **Download Complete** toast notification or a completed download card in the popup reveals and highlights the exact downloaded file in Windows Explorer.
- **Persistent Native Polling Port:** Added a dedicated `chrome.runtime.connectNative` port in `background.js` while downloads are active (disconnecting automatically when idle, with `sendNativeMessage` fallback).

### Fixed & Hardened
- **Portrait & Landscape Resolution Capping:** Switched quality capping to `yt-dlp`'s native `-S res:<cap>` sorting so both 16:9 landscape and 9:16 portrait videos (Shorts/Reels) match the selected resolution tier cleanly, while keeping audio-only (`mp3`) extraction isolated from video/container flags and preserving nearest-tier dropdown fallback.
- **Hardened MP4 Audio & Subtitle Remuxing:** Broadened non-AAC/MP3 audio detection and switched FFmpeg remuxing to `-map 0:v -map 0:a? -map 0:s? -dn -c:v copy -c:a aac -b:a 192k -c:s mov_text -movflags +faststart`, with an automatic subtitle-drop retry (`-sn`) for non-text subtitle streams.
- **Detached 64-bit Win32 Explorer File Reveal:** Launched `explorer.exe /select` detached (`CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP` + `SW_SHOWNORMAL`) and updated `_reveal_file_via_win32_shell` to `CoInitializeEx(None, 0x2)` + 64-bit-safe `ILCreateFromPathW` (`c_void_p`) so Explorer windows never close when short-lived host/runner processes exit.
- **Job Lifecycle, Race Prevention & Windows NTFS Safety:** Recorded child `PID` immediately into `<job_id>.json` for early cancellations, added disk `"cancelled"` guards in `runner.py`, decoupled 90s on-disk job retention from 5s popup card auto-hide, prevented secondary `bv*+ba` audio pass progress resets/size overwrites, and added `os.replace` retry loops on Windows `PermissionError`.
- **Update & Cleanup Hardening:** Blocked extension self-updates while downloads are active, pinned update archive URLs strictly to `eumr04/MyDvid-Local-Downloader`, scoped `capturedCookieHeader` deduplication per target host, removed redundant `activeTab` permission, and updated `uninstall.ps1` to clean `%LOCALAPPDATA%\MyDvid` and its User `Path` entry.

## [1.1.0] - 2026-12-06

### Added
- Zero-terminal multi-download progress UI and toolbar badge (`CREATE_NO_WINDOW`).
- Fixed Extension ID (`ngdlfplnglbaaeapjkoapondmjojamie`) with automated `Python`, `yt-dlp`, `FFmpeg`, and `Deno` provisioning via `setup.bat` / `install.ps1`.
- Dual-option popup layout (**Detected Streams** + **Page Extractor**), clean process-tree cancellation, and built-in **Engine & Tools** + extension update checker.
