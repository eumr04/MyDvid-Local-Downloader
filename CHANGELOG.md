# Changelog

All notable changes to **MyDvid Local Downloader** are documented in this file.

## [1.3.2] - 2026-12-30

### Added
- **Full Chinese Localization (`zh-CN` & `zh-TW`) & Language Switcher (PR #1 by `@aonzey`):** Added automatic Simplified and Traditional Chinese localization across the extension UI (popup, settings, notifications, `_locales/en`, `_locales/zh_CN`, `_locales/zh_TW`), Windows installers (`install.ps1`, `uninstall.ps1`), and native host console output, plus a persisted **Language** selector (`Auto (System)` / `English` / `简体中文` / `繁體中文`) in Settings synced live to the MV3 Service Worker and `README.zh-CN.md`.
- **Stream Link Expand & Copy (PR #1 by `@aonzey`):** Added a collapse/expand toggle next to each detected stream's Download button to inspect the full stream URL safely (`textContent`) with one-click clipboard copy and visual confirmation.
- **Language-Independent Switcher Safeguards:** Added a crisp inline SVG globe icon (`currentColor`), universal trilingual tooltip/aria-label (`Language / 语言 / 語言`), explicit endonym `lang`/`dir` attributes (`English`, `简体中文`, `繁體中文`), and keyboard `:focus-visible` styling so users can always locate the Language control and switch back cleanly.

### Fixed & Hardened
- **Canonical English Wire Protocol & Whitelisted Folder Picker `ui_lang`:** Kept all `bridge.py` and `runner.py` JSON wire payloads in canonical English for client-side localization across `en`, `zh-CN`, and `zh-TW` (single source of truth in `extension/i18n.js` with 253 dictionary keys and 22 dynamic error/summary prefixes), while passing an optional `ui_lang` strictly validated against a hardcoded whitelist on `pick_folder` to localize the native Windows folder dialog safely.
- **i18n Runtime & Security Hardening:** Replaced stale module-load translations with runtime `t(...)` helpers (`getRateLimitFriendlyMessage()`, raw `CWS_YOUTUBE_POLICY_NOTICE`), awaited `langReady` across MV3 Service Worker wakeups, upgraded locale matching to standard BCP 47 `Intl.Locale` + `.maximize()`, replaced `.innerHTML` rich-text localization with safe DOM node builders (`createElement`/`textContent`), kept `setup.bat` pure ASCII + CRLF, upgraded Windows UI language detection to `GetUserPreferredUILanguages` (with `ERROR_INSUFFICIENT_BUFFER` handling and `GetUserDefaultUILanguage` fallback), and refined Taiwan `zh-TW` terminology.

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
