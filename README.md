# MyDvid Local Downloader

English | [简体中文](README.zh-CN.md)

**100% Local, Zero-Telemetry HLS/DASH & Platform Video Downloader for Windows**  
Powered by a Manifest V3 Chromium Extension + Native Messaging (`com.mydvid.host`) + `yt-dlp` + `FFmpeg`.

---

## What's New in v1.3.2

- **Full Chinese Localization (`zh-CN` & `zh-TW`) & Language Switcher:** Automatic Simplified and Traditional Chinese UI following browser/Windows locale (`Intl.Locale` + `GetUserPreferredUILanguages`), a Settings **Language** selector (`Auto (System)` / `English` / `简体中文` / `繁體中文`) with an unmistakable inline SVG globe icon and endonym safeguards, canonical English native-host wire protocol with client-side translation, and `README.zh-CN.md`.
- **Stream Link Expand & Copy:** Expand any detected stream card to inspect its full `.m3u8` / `.mpd` URL and copy it to the clipboard in one click.
- **Network-Resilient Download Recovery & Tiered Staging GC:** Preserves `.part` staging files on internet disconnects (`--socket-timeout 10 --continue`), pauses active jobs as `paused_offline` while freezing the queue, auto-resumes across MV3 Service Worker wakeups when connectivity returns, exposes manual Resume/Retry (`↻`) buttons on paused/failed cards, and automatically prunes orphaned staging dirs (`15m`), stale `failed` jobs (`2h`), and stale `paused_offline` jobs (`6h`).
- **Optional Download Queue Mode & Dynamic Thread Scaling:** Limit parallel downloads (`1`–`5`) with an inline `#queueControlBar`, queued cards, `1.5s` staggered launches, MV3 background auto-dequeue, and two-way thread auto-tuning (`1->8`, `2->8`, `3->5`, `4->4`, `5->3` targeting `<= 16` total connections) with `preQueueThreads` restore, full Settings **Reset**, manual user override, HTTP 429/403 rate-limit diagnostics, and interactive `!` Settings info tooltips.
- **Live-Updating Quality Dropdown:** Custom dark-themed quality dropdown (`#qualityDropdown`) updates available resolutions in real time even while open during background `yt-dlp` probing, with an inline `"Syncing available qualities..."` indicator and full keyboard navigation.
- **Zero-Terminal Multi-Download Progress UI & Toolbar Badge:** Runs `yt-dlp` and `FFmpeg` silently in the background (`CREATE_NO_WINDOW`) with concurrent **"Active Downloads"** cards inside the popup (animated progress bar, percentage, speed, ETA, `✕` cancel/dismiss, and click-to-reveal on completed cards), persistent `connectNative` polling while jobs are active, and live toolbar badge progress (`44%`, or `2·44%` for concurrent jobs).
- **Zero-Input Fixed Extension ID & Automatic `Deno` + `FFmpeg` Setup:** `setup.bat` / `install.ps1` automatically provisions Python 3.13, `yt-dlp`, `FFmpeg` (with direct zip fallback), and `Deno` (for YouTube EJS challenges) while locking Native Messaging to the fixed Extension ID (`ngdlfplnglbaaeapjkoapondmjojamie`) without manual ID copying.
- **Landscape & Portrait Resolution Capping + Hardened MP4 Remuxing:** Uses `yt-dlp`'s native `-S res:<cap>` sorting (`vcodec:h264,acodec:aac` up to 1080p; `vcodec:h264,vcodec:vp9,acodec:aac` for 2K/4K/Auto-Best) across both 16:9 landscape and 9:16 portrait videos, keeps audio-only (`mp3`) extraction isolated, and remuxes non-AAC/MP3 MP4 audio to AAC (`-c:v copy`, `mov_text` subtitles with automatic `-sn` fallback).
- **Always-Visible Dual-Option UI & Optimistic Stream Capture:**
  - **Option 1 (`OPTION 1 · DETECTED STREAMS`):** Immediately retains captured `.m3u8` / `.mpd` manifests (including cookie-gated streams), enriches `HLS MASTER` (`#EXT-X-STREAM-INF`) vs `HLS VARIANT` (`#EXTINF`) metadata asynchronously, and sorts captured streams into a flat prioritized list with `MASTER` playlists highlighted first.
  - **Option 2 (`PAGE EXTRACTOR` / `OPTION 2 · PAGE EXTRACTOR`):** Always-visible sky-blue extractor card for supported sites, automatically elevated to the top when no streams are detected.
- **Clean Cancellation, Early-Cancel Guard & Detached Explorer Reveal:** Cancelling an active download (`✕`) tracks child PIDs immediately from launch, terminates the entire `runner.py` / `yt-dlp` / `FFmpeg` process tree, purges leftover `.part`, `-Frag*`, `.ytdl`, `.temp.*`, and unmerged `.f*` files, fires a **Download Cancelled** toast notification, and auto-hides completed/cancelled popup cards after 5 seconds (while retaining job status on disk for 90s for MV3 wakeups). Completed notifications and cards reveal/highlight the exact downloaded file in Windows Explorer via a detached breakaway process.
- **Built-in Engine & Tools Checker/Updater:** One-click **Check & Update Tools** inside **Settings (`⚙`)** displays live `yt-dlp`, `FFmpeg`, and `Deno` versions and updates them cleanly when no downloads are active, alongside repository-pinned extension self-updates.

---

## Key Features

- **100% Local & Zero Open Ports:** Uses Chromium Native Messaging (`stdin`/`stdout` `<I` length-prefixed binary pipe) locked via Windows Registry `allowed_origins` to your exact Extension ID—no local HTTP servers, no cloud proxies, and zero telemetry.
- **Decluttered Popup & Settings Gear Drawer (`⚙`):** Keep the main popup focused on **Page Extractor**, **Detected Streams**, and quick **Quality** selection, with one-click **Open Downloads Folder (`📂`)** and a slide-down **Settings** drawer for custom download folder (`Browse...` / `Reset`), post-download Explorer reveal (`explorer /select`), default quality, download threads (`1`–`16`), optional Download Queue Mode (`1`–`5` parallel), and browser cookies.
- **Dual-Mode Smart Capture:**
  - **Mode 1 — HLS & DASH Stream Sniffer:** Non-blocking `webRequest.onBeforeSendHeaders` (`extraHeaders`) captures `.m3u8` and `.mpd` manifests along with exact `Referer`, `Origin` (preserving strict iframe/CDN origin checks), `User-Agent`, and `Cookie` headers. Displays both **`HLS MASTER`** (with parsed `#EXT-X-STREAM-INF` / MPD resolution tiers) and **`HLS VARIANT`** streams side-by-side without hiding single-track variants.
  - **Mode 2 — Dedicated Page Extractor:** One-click `yt-dlp` extraction for supported video pages (or automatic fallback when no raw manifest is present), plus on-demand resolution probing (`↻`).
- **App-Bound-Encryption Safe Cookies:** Collects domain-scoped + CHIPS (`partitionKey`) cookies via `chrome.cookies` into a short-lived, ACL-restricted Netscape cookiejar (`%LOCALAPPDATA%\MyDvidExt\jobs\<uuid>\cookies.txt`), avoiding Windows Chromium v127+ DPAPI database lock/encryption errors.
- **Atomic Staging, Status Toasts & Clean Cancel Purge:**
  - Downloads run silently inside isolated per-job staging folders (`%LOCALAPPDATA%\MyDvidExt\staging\<job_id>\`) with atomic progress JSON updates (`%LOCALAPPDATA%\MyDvid\jobs\<job_id>.json`), verify/remux non-AAC MP4 audio with `-c:v copy`, and move completed files atomically (collision-safe) to your configured download folder.
  - Fires real **Download Complete**, **Download Failed**, and **Download Cancelled** browser notifications (click a completion toast or completed card to reveal/highlight the file in Explorer) and optionally auto-opens Explorer on finish (`explorer /select` / `SHOpenFolderAndSelectItems`)—never auto-playing or executing media files.
  - Clicking `✕` on an active job terminates the process tree via `taskkill /F /T`, deletes `.part`, `-Frag*`, `.ytdl`, `.temp.*`, and unmerged intermediate files, and auto-hides completed/cancelled cards after 5 seconds (or immediately via `✕` dismiss).
- **Guided In-Popup Onboarding:** Automatically detects whether the local Companion Host is registered; if missing, presents a built-in setup card with one-click download and live **Retry Connection** recovery.

---

## Architecture

```text
┌──────────────────────────────────────────────────────────────┐
│ Browser Extension (Manifest V3 — Brave / Chrome / Edge)      │
│  ├─ config.js     : Dual-track switch (IS_CWS_BUILD)         │
│  ├─ background.js : HLS/DASH sniffer, CHIPS cookies, toasts  │
│  └─ popup.html/js : Compact UI, Settings drawer, onboarding  │
└──────────────────────────────┬───────────────────────────────┘
                               │ Chromium Native Messaging (stdio <I framing)
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ Local Windows Companion Host (native_host/)                  │
│  ├─ host.bat      : Generated launcher with pinned PATH      │
│  ├─ bridge.py     : Validation, folder picker, job poll/cancel  │
│  └─ runner.py     : Silent yt-dlp / FFmpeg / Explorer reveal │
└──────────────────────────────────────────────────────────────┘
```

---

## One-Click Windows Setup (`setup.bat`)

1. **Clone or extract this repository** to a permanent folder on your PC (for example, `C:\Tools\MyDvid-Local-Downloader`).
2. **Double-click `setup.bat`** in the project root.
   - Refreshes `PATH` from Machine and User environment variables.
   - Automatically installs **Python 3.13**, **yt-dlp**, **FFmpeg**, and **Deno** (with direct ZIP fallbacks if `winget` cannot install `FFmpeg`/`Deno`) and updates user `PATH`.
   - Generates `native_host\host.bat` and BOM-free `native_host\com.mydvid.host.json` locked to Extension ID `ngdlfplnglbaaeapjkoapondmjojamie`.
   - Registers `NativeMessagingHosts` in `HKCU` for **Brave**, **Google Chrome**, and **Microsoft Edge**.
   - Copies the `extension\` folder path to your clipboard and opens `brave://extensions` (if Brave is installed).
3. **Load the extension** (for GitHub Unpacked Edition):
   - Enable **Developer mode** (top-right of `brave://extensions`, `chrome://extensions`, or `edge://extensions`).
   - Click **Load unpacked** and press `Ctrl+V` to paste the copied `extension` directory path.
   - Open the MyDvid popup (or click **Retry Connection** if it was already open).

---

## Dual-Track Build Modes (`extension/config.js`)

MyDvid supports two distribution tracks controlled by a single constant in [`extension/config.js`](extension/config.js):

| Build Flag | Target Track | Behavior |
| :--- | :--- | :--- |
| `IS_CWS_BUILD = false` *(Default)* | **GitHub Edition** | Full `yt-dlp` extractor and HLS/DASH stream capture support. |
| `IS_CWS_BUILD = true` | **Store Edition** (Chrome Web Store / Edge Add-ons) | Applies domain restrictions required by browser extension store policies. |

Also configurable at the top of [`extension/popup.js`](extension/popup.js):
- `COMPANION_DOWNLOAD_URL`: Target URL opened by the **Download Companion App** button when the Native Host is not yet installed.

---

## Portable Configuration (`native_host/config.json`)

All paths in `native_host/config.json` support Windows environment variable expansion (`%USERPROFILE%`, `%LOCALAPPDATA%`), and `download_dir` / `open_folder_on_finish` can also be changed directly inside the popup's **Settings (`⚙`)** drawer:

```json
{
  "host_name": "com.mydvid.host",
  "download_dir": "%USERPROFILE%\\Downloads\\Videos",
  "staging_dir": "%LOCALAPPDATA%\\MyDvidExt\\staging",
  "open_folder_on_finish": true,
  "concurrent_fragments": 8,
  "prefer_windows_terminal": true,
  "auto_close_seconds_on_success": 3,
  "output_template": "%(title).120B [%(id)s].%(ext)s"
}
```

---

## Uninstallation

To remove all `HKCU` Native Messaging registry entries, generated host files, temporary `%LOCALAPPDATA%\MyDvidExt` / `%LOCALAPPDATA%\MyDvid` caches, and the `%LOCALAPPDATA%\MyDvid\bin` User `Path` entry:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

---

## Privacy & License

- **Privacy:** 100% local processing with zero external servers or telemetry. See [`PRIVACY.md`](PRIVACY.md).
- **License:** Released under the [MIT License](LICENSE).
