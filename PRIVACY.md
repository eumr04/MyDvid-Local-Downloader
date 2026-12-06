# Privacy Policy — MyDvid Local Downloader

**Last Updated:** November 2026

## Core Privacy Guarantee: 100% Local Execution

**MyDvid Local Downloader** operates strictly on your local Windows machine.  
It runs **zero external backend servers**, embeds **zero analytics or tracking SDKs**, and transmits **zero telemetry, browsing history, URLs, or cookies** to the developer or any third party.

---

## How Data Is Handled Locally

1. **Stream Manifest Inspection (`webRequest` & `storage`):**
   - The browser extension inspects outgoing HTTP/HTTPS request headers locally inside your browser to identify `.m3u8` (HLS) and `.mpd` (DASH) video manifests on the active tab.
   - Detected stream metadata is held strictly in volatile in-memory browser session storage (`chrome.storage.session`) scoped per tab and cleared automatically when the tab or browser closes.

2. **Optional Authenticated Downloads (`cookies`):**
   - Only when you initiate a download or resolution probe with the **Cookies** toggle enabled, the extension reads cookies scoped exclusively to the target video/page domain (including partitioned CHIPS cookies where applicable).
   - Those cookies are passed across Chromium's local `stdio` Native Messaging pipe (`com.mydvid.host`) to an ACL-restricted per-user folder (`%LOCALAPPDATA%\MyDvidExt\jobs\<job-id>\cookies.txt`) for `yt-dlp`, and are **immediately deleted** when the download finishes, fails, or is cancelled (with an additional automatic 24-hour startup sweep for any interrupted sessions).

3. **Active Tab & Permalink Discovery (`tabs`, `activeTab`, `scripting`):**
   - Used solely when you open the extension popup to read the active tab's URL/title and, on generic social feed URLs, locate the visible video post permalink on demand without injecting permanent content scripts into every webpage.

4. **Local Companion App Bridge (`nativeMessaging`), Wake-Up Alarms (`alarms`), & Status Toasts (`notifications`):**
   - Communication between the browser extension and the local Python bridge (`bridge.py` / `runner.py`) uses Chromium's standard Native Messaging binary `stdin`/`stdout` pipe locked via `allowed_origins` to the extension's ID—never an open local HTTP/WebSocket port.
   - `alarms` and `notifications` are used solely to poll local job status and display local browser notifications when a download completes, fails, or is cancelled (with click-to-open-folder support).

---

## Third-Party Data Sharing

- **Data Collected Externally:** None.
- **Data Sold or Transferred to Third Parties:** None.
- **Remote Code Execution:** None. All media extraction and remuxing are performed locally on your computer by open-source `yt-dlp` and `FFmpeg` binaries installed on your system.

---

## Contact

For questions or security disclosures regarding this privacy policy, please open an issue on the official GitHub repository:  
https://github.com/eumr04/MyDvid-Local-Downloader
