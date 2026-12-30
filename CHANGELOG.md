# Changelog

All notable changes to **MyDvid Local Downloader** are documented in this file.

## [Unreleased]

### Added
- **Full Chinese Localization:** Automatic Chinese UI across the extension (popup, settings, notifications, `_locales` metadata), installation/uninstall scripts (`install.ps1`, `uninstall.ps1`, `setup.bat`), and native host (`bridge.py`, `runner.py`) whenever the Windows/Chromium UI language is Chinese; English environments remain unchanged. A **Language** selector (`Auto (System)` / `English` / `简体中文` / `繁體中文`) in Settings lets users override and persist the preference, syncing to the background service worker as well. Both Simplified (`zh-CN`) and Traditional (`zh-TW`, `zh-HK`, `zh-Hant`) Chinese variants are supported, including a full Traditional Chinese dictionary and `_locales/zh_TW` metadata. Added `README.zh-CN.md` with a language switcher in `README.md`.
- **Stream Link Expand & Copy:** Each detected stream now has a collapse/expand toggle next to its Download button to reveal the full stream URL, plus a one-click Copy button that writes the URL to the clipboard with visual feedback.

## [1.3.1] - 2026-12-14

### Added & Fixed
- **Network-Resilient Download Recovery:** Preserves partial `.part` staging files on internet disconnects (`--socket-timeout 10` + `--continue`), pauses active jobs as `paused_offline` while freezing the queue, auto-resumes across MV3 Service Worker sleep cycles upon reconnection (`gstatic.com/generate_204` verification + staggered resume), and adds manual Resume/Retry (`↻`) controls on paused and failed cards.
- **Tiered Automatic Garbage Collection:** Automatically cleans up orphaned staging folders after `15m`, abandoned `failed` jobs after `2h`, and abandoned `paused_offline` jobs after `6h`.
- **Queue Thread Restore & Full Reset:** Restores `preQueueThreads` (defaulting to `8`) across UI and `native_host/config.json` when turning **Download Queue Mode** OFF, and upgrades Settings **Reset** to perform a full end-to-end reset (`reset_config`).

## [1.3.0] - 2026-12-14

### Added
- **Optional Download Queue Mode (`1`–`5` Concurrent Downloads):** Added an opt-in Queue Mode (off by default to preserve unlimited immediate downloads) with an inline `#queueControlBar` in the main popup (live active/waiting counters, thread pill, and quick `#queueLimitDropdown`), queued download cards with `✕` cancellation, `1.5s` staggered job dispatch, and MV3 background auto-dequeue across Service Worker wakeups.
- **Two-Way Dynamic Thread Budget Sync & Manual Override:** Enabling Queue Mode or changing **Max Concurrent Downloads** automatically tunes **Download Threads** (`1->8`, `2->8`, `3->5`, `4->4`, `5->3`, targeting `<= 16` total connections) and persists `concurrent_fragments` to `native_host/config.json`, while honoring manual user overrides (`1`–`16`) with a live connection count and amber HTTP 429 warning when total connections exceed `16`.
- **HTTP 429 / 403 Rate-Limit Diagnostics:** Added rate-limit signature detection (`HTTP Error 429`, `Too Many Requests`, `Error 1015`, `HTTP Error 403`) in `native_host/runner.py` and `extension/background.js` with clear, actionable guidance in failed download cards and notifications.
- **Interactive `!` Settings Info Tooltips:** Added circular `!` tooltip triggers next to key Settings controls with floating viewport-clamped dark popovers supporting hover, focus, scroll hiding, and `Escape` dismissal.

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
