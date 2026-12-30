import { IS_CWS_BUILD, CWS_YOUTUBE_POLICY_NOTICE, isYouTubeDomainUrl } from "./config.js";
import { t, getActiveChineseLocale, loadLanguagePreference, setLanguagePreference, LANGUAGE_PREF_KEY } from "./i18n.js";

// Keep the language-load promise so MV3 Service Worker wake-ups can await the
// persisted preference before building localized notifications/responses.
const langReady = loadLanguagePreference();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[LANGUAGE_PREF_KEY]) {
    setLanguagePreference(changes[LANGUAGE_PREF_KEY].newValue);
  }
});

/**
 * MyDvid Local Downloader — Manifest V3 Service Worker (background.js)
 *
 * Responsibilities:
 * 1. Non-blocking webRequest.onBeforeSendHeaders ("requestHeaders", "extraHeaders")
 *    to capture .m3u8 (HLS) and .mpd (DASH) manifests with exact Referer, Origin,
 *    User-Agent, and Cookie headers per tab.
 * 2. Instant background parsing of #EXT-X-STREAM-INF / MPD Representation heights
 *    so the popup Quality dropdown shows only resolutions genuinely offered by the stream.
 * 3. Serialized Promise-mutex writes to chrome.storage.session so rapid concurrent
 *    manifest requests never drop updates and survive MV3 Service Worker suspension.
 * 4. CHIPS (partitionKey) + storeId aware cookie harvesting via chrome.cookies for
 *    both Mode 1 (protected course / CDN streams), Mode 2 (extractors), and live probes.
 * 5. Strict Chromium Native Messaging dispatch to com.mydvid.host.
 */

const NATIVE_HOST_NAME = "com.mydvid.host";
const MAX_STREAMS_PER_TAB = 25;
const SPA_GRACE_WINDOW_MS = 3500;
const MANIFEST_FETCH_TIMEOUT_MS = 4500;
const ACTIVE_JOBS_STORAGE_KEY = "activeDownloadJobs";
const PAUSED_OFFLINE_STORAGE_KEY = "pausedOfflineJobs";
const NOTIF_FOLDERS_STORAGE_KEY = "notifDownloadDirs";
const SETTINGS_STORAGE_KEY = "mydvidSettings";
const QUEUED_JOBS_STORAGE_KEY = "mydvid_queued_jobs_v1";
const QUEUE_RECOMMENDED_THREADS = { 1: 8, 2: 8, 3: 5, 4: 4, 5: 3 };
const QUEUE_DISPATCH_STAGGER_MS = 1500;
const PAUSED_OFFLINE_STATUS = "paused_offline";
const CONNECTIVITY_PROBE_URL = "https://www.gstatic.com/generate_204";
const CONNECTIVITY_PROBE_COOLDOWN_MS = 4000;
const OFFLINE_POLL_INTERVAL_MS = 3000;
const RATE_LIMIT_ERROR_RE = /(?:HTTP\s+Error\s+429|Too\s+Many\s+Requests|Error\s+1015|HTTP\s+Error\s+403)/i;
function getRateLimitFriendlyMessage() {
  return t(
    "Rate limited by server (HTTP 429/403): Too many simultaneous requests from your IP. Lower Max Concurrent downloads or Download Threads in Settings and wait 1\u20132 minutes before retrying."
  );
}
const JOB_POLL_INTERVAL_MS = 800;
const JOB_POLL_ALARM_NAME = "mydvid_job_poll";
const ACTIVE_JOB_STATUSES = new Set(["starting", "downloading", "merging"]);

function isNavigatorOffline() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function hasPausedOfflineInList(jobs) {
  if (!Array.isArray(jobs)) return false;
  return jobs.some(
    (j) => String((j && j.status) || "").toLowerCase() === PAUSED_OFFLINE_STATUS
  );
}

async function probeInternetConnectivity() {
  await langReady;
  if (isNavigatorOffline()) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(CONNECTIVITY_PROBE_URL, {
        method: "HEAD",
        cache: "no-store",
        signal: controller.signal
      });
      return Boolean(res && (res.ok || res.status === 204 || res.type === "opaque"));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function sanitizeThreads(val) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return 8;
  return Math.max(1, Math.min(16, n));
}

function sanitizeQueueMaxConcurrent(val) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return 2;
  return Math.max(1, Math.min(5, n));
}

function getRecommendedThreadsForQueue(maxConcurrent) {
  return QUEUE_RECOMMENDED_THREADS[sanitizeQueueMaxConcurrent(maxConcurrent)] || 8;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatJobErrorReason(rawError) {
  const text = String(rawError || "").trim();
  if (text && RATE_LIMIT_ERROR_RE.test(text)) {
    return getRateLimitFriendlyMessage();
  }
  return t(text) || t("Download failed or was interrupted.");
}

const EXTRACTOR_PRIORITY_HOSTS = [
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "x.com",
  "twitter.com",
  "tiktok.com",
  "reddit.com",
  "redd.it",
  "facebook.com",
  "fb.watch",
  "twitch.tv",
  "dailymotion.com",
  "bilibili.com"
];

const IGNORED_STREAM_HOSTS = [
  "doubleclick.net",
  "googlesyndication.com",
  "imasdk.googleapis.com",
  "innovid.com",
  "fwmrm.net",
  "spotxchange.com",
  "jwpltx.com",
  "demdex.net",
  "omtrdc.net"
];

const SEGMENT_EXT_REGEX = /\.(ts|dts|m4s|m4f|cmfv|cmfa|aac|mp3|vtt|srt|webvtt|jpg|jpeg|png|gif|webp|woff2?|js|css|json|key|bin)$/i;

const MULTI_LABEL_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "co.kr", "com.br", "com.mx", "com.tr",
  "com.sg", "com.hk", "com.tw", "co.in", "co.nz", "co.za"
]);

// Track in-flight manifest inspections to avoid duplicate fetches
const inFlightManifestParses = new Set();

// ---------------------------------------------------------------------------
// In-Memory Promise Mutex for chrome.storage.session Serialization
// ---------------------------------------------------------------------------
let storageChain = Promise.resolve();

function withSessionLock(taskFn) {
  const next = storageChain.then(taskFn, taskFn);
  storageChain = next.catch((err) => {
    console.error("[MyDvid] Session storage error:", err);
  });
  return next;
}

let queueChain = Promise.resolve();

function withQueueLock(taskFn) {
  const next = queueChain.then(taskFn, taskFn);
  queueChain = next.catch((err) => {
    console.error("[MyDvid] Queue lock error:", err);
  });
  return next;
}

async function readQueueSettings() {
  await langReady;
  try {
    const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const saved = stored && stored[SETTINGS_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      return {
        queueEnabled: typeof saved.queueEnabled === "boolean" ? saved.queueEnabled : false,
        queueMaxConcurrent: sanitizeQueueMaxConcurrent(saved.queueMaxConcurrent),
        threads: sanitizeThreads(saved.threads)
      };
    }
  } catch {
    // Fallback to defaults if local storage is unavailable
  }
  return { queueEnabled: false, queueMaxConcurrent: 2, threads: 8 };
}

async function writeQueueSettings({ queueEnabled, queueMaxConcurrent, threads, preQueueThreads }) {
  await langReady;
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const current =
    stored && stored[SETTINGS_STORAGE_KEY] && typeof stored[SETTINGS_STORAGE_KEY] === "object"
      ? { ...stored[SETTINGS_STORAGE_KEY] }
      : {};
  if (typeof queueEnabled === "boolean") {
    current.queueEnabled = queueEnabled;
  } else if (typeof current.queueEnabled !== "boolean") {
    current.queueEnabled = false;
  }
  if (queueMaxConcurrent !== undefined) {
    current.queueMaxConcurrent = sanitizeQueueMaxConcurrent(queueMaxConcurrent);
  } else {
    current.queueMaxConcurrent = sanitizeQueueMaxConcurrent(current.queueMaxConcurrent);
  }
  if (threads !== undefined) {
    current.threads = sanitizeThreads(threads);
  } else {
    current.threads = sanitizeThreads(current.threads);
  }
  if (preQueueThreads === null) {
    current.preQueueThreads = null;
  } else if (preQueueThreads !== undefined) {
    current.preQueueThreads = sanitizeThreads(preQueueThreads);
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: current });
  return {
    queueEnabled: current.queueEnabled,
    queueMaxConcurrent: current.queueMaxConcurrent,
    threads: current.threads,
    preQueueThreads: current.preQueueThreads ?? null
  };
}

async function readQueuedJobs() {
  await langReady;
  return withSessionLock(async () => {
    const stored = await chrome.storage.session.get(QUEUED_JOBS_STORAGE_KEY);
    const list = stored && stored[QUEUED_JOBS_STORAGE_KEY];
    return Array.isArray(list) ? list : [];
  });
}

async function writeQueuedJobs(list) {
  await langReady;
  const safeList = Array.isArray(list) ? list : [];
  await withSessionLock(async () => {
    await chrome.storage.session.set({ [QUEUED_JOBS_STORAGE_KEY]: safeList });
  });
  return safeList;
}

function sanitizeQueuedJobsForUI(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => ({
    queueId: item.queueId,
    queuedAt: item.queuedAt,
    titleHint: item.titleHint || t("Video"),
    quality: item.quality || "best",
    targetUrl: item.targetUrl || ""
  }));
}

function broadcastQueueUpdated(queueState) {
  try {
    const res = chrome.runtime.sendMessage({ type: "QUEUE_UPDATED", ...queueState });
    if (res && typeof res.catch === "function") {
      res.catch(() => {});
    }
  } catch {
    // Popup closed
  }
}

function tabStorageKey(tabId) {
  return `tab_${tabId}`;
}

// ---------------------------------------------------------------------------
// Domain, URL & Manifest Resolution Parsing Helpers
// ---------------------------------------------------------------------------
function hostMatchesList(hostname, domainList) {
  const clean = (hostname || "").toLowerCase().replace(/^\.+/, "");
  return domainList.some((d) => clean === d || clean.endsWith(`.${d}`));
}

function isExtractorPriorityUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return hostMatchesList(u.hostname, EXTRACTOR_PRIORITY_HOSTS);
  } catch {
    return false;
  }
}

function isYouTubeUrl(rawUrl) {
  return isYouTubeDomainUrl(rawUrl);
}

function isStoreBlockedYouTubeUrl(rawUrl) {
  return Boolean(IS_CWS_BUILD) && isYouTubeDomainUrl(rawUrl, { includeCdn: true });
}

function getBaseDomain(hostname) {
  if (!hostname) return "";
  const clean = hostname.toLowerCase().replace(/\.$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean) || !clean.includes(".")) {
    return clean;
  }
  const parts = clean.split(".");
  if (parts.length <= 2) return clean;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_LABEL_TLDS.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function safeSendResponse(sendResponse, payload) {
  try {
    sendResponse(payload);
  } catch {
    // Popup may have closed before async handler completed
  }
}

function dirnameFromWindowsPath(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  const trimmed = filePath.trim().replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return idx > 0 ? trimmed.slice(0, idx) : "";
}

function normalizeDedupUrl(rawUrl) {
  // Deduplicate only identical stream URLs so per-resolution tokenized variant URLs
  // (e.g., stream.m3u8?res=1080&token=... vs stream.m3u8?res=720&token=...) never overwrite each other.
  return String(rawUrl || "").trim();
}

function hintToNumericHeight(hint) {
  if (!hint) return null;
  const upper = String(hint).toUpperCase().trim();
  if (upper === "4K") return 2160;
  const m = upper.match(/^(\d{3,4})P?$/);
  if (!m) return null;
  const val = parseInt(m[1], 10);
  return val >= 144 && val <= 4320 ? val : null;
}

/**
 * Extracts sorted unique video resolution heights (e.g. [1080, 720, 480, 360])
 * from HLS (#EXT-X-STREAM-INF) or DASH (<Representation>) manifest text.
 */
function parseManifestTextHeights(text) {
  if (!text || typeof text !== "string") return [];
  const heights = new Set();

  // 1. HLS Master Playlist (#EXT-X-STREAM-INF)
  if (text.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;

      const resMatch = line.match(/RESOLUTION\s*=\s*(\d+)\s*x\s*(\d+)/i);
      if (resMatch) {
        const w = parseInt(resMatch[1], 10);
        const h = parseInt(resMatch[2], 10);
        // Use min(w, h) for vertical 9:16 streams (e.g. 720x1280 -> 720p), or h for standard landscape
        const tier = w > 0 && h > 0 ? (h > w ? w : h) : h;
        if (tier >= 144 && tier <= 4320) heights.add(tier);
        continue;
      }

      // Fallback: NAME="720p" or resolution token in the rendition URI line immediately following
      const nameMatch = line.match(/NAME\s*=\s*"?(\d{3,4})p?"?/i);
      if (nameMatch) {
        const val = parseInt(nameMatch[1], 10);
        if (val >= 144 && val <= 4320) heights.add(val);
        continue;
      }

      const nextUri = (lines[i + 1] || "").trim();
      if (nextUri && !nextUri.startsWith("#")) {
        const uriMatch = nextUri.match(/(?:^|[\/_\-=.,])(2160|1440|1080|720|540|480|360|240)p?(?:$|[\/_\-?.&,])/i);
        if (uriMatch) heights.add(parseInt(uriMatch[1], 10));
      }
    }
  }

  // 2. DASH MPD XML (<Representation ... width="..." height="...">)
  if (heights.size === 0 && text.includes("<MPD")) {
    const repRegex = /<Representation\b([^>]*)>/gi;
    let match;
    while ((match = repRegex.exec(text)) !== null) {
      const attrs = match[1] || "";
      if (/mimeType\s*=\s*"audio\//i.test(attrs)) continue;
      const hMatch = attrs.match(/\bheight\s*=\s*"(\d+)"/i);
      const wMatch = attrs.match(/\bwidth\s*=\s*"(\d+)"/i);
      if (hMatch) {
        const h = parseInt(hMatch[1], 10);
        const w = wMatch ? parseInt(wMatch[1], 10) : 0;
        const tier = w > 0 && h > w ? w : h;
        if (tier >= 144 && tier <= 4320) heights.add(tier);
      }
    }
  }

  return Array.from(heights).sort((a, b) => b - a);
}

/**
 * Extracts a resolution hint (e.g. "720p") from an HLS media playlist (#EXTINF)
 * when the URL itself did not contain a resolution token.
 */
function extractVariantResolutionHint(text, urlResolutionHint) {
  if (urlResolutionHint) return urlResolutionHint;
  if (!text || typeof text !== "string") return null;

  // Check #EXT-X-STREAM-INF-like or custom resolution comments/tags or segment URIs
  const resAttr = text.match(/RESOLUTION\s*=\s*(\d+)\s*x\s*(\d+)/i);
  if (resAttr) {
    const w = parseInt(resAttr[1], 10);
    const h = parseInt(resAttr[2], 10);
    const tier = w > 0 && h > 0 ? (h > w ? w : h) : h;
    if (tier >= 144 && tier <= 4320) return `${tier}p`;
  }

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/(?:^|[\/_\-=.,])(2160|1440|1080|720|540|480|360|240)p?(?:$|[\/_\-?.&,])/i);
    if (m) return `${m[1]}p`;
    break; // Inspect first media segment URI only
  }

  return null;
}

/**
 * Performs a non-blocking cookie-less (`credentials: 'omit'`) enrichment fetch of a
 * candidate manifest URL using the tab's Referer and User-Agent.
 * Returns null if unfetchable, cookie-locked (HTTP 400+), or non-manifest so the
 * caller can safely keep the captured stream without dropping it.
 * Classifies HLS MASTER only when #EXT-X-STREAM-INF is present, and HLS VARIANT
 * when #EXTINF is present.
 */
async function probeAndClassifyManifest(rawUrl, protocol, { referer, urlResolutionHint } = {}) {
  await langReady;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MANIFEST_FETCH_TIMEOUT_MS);
  try {
    const fetchOpts = {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    };

    if (referer && /^https?:\/\//i.test(referer)) {
      fetchOpts.referrer = referer;
      fetchOpts.referrerPolicy = "unsafe-url";
    }

    const res = await fetch(rawUrl, fetchOpts);
    if (!res.ok || res.status >= 400) {
      return null;
    }

    const text = (await res.text()).slice(0, 512 * 1024);
    const trimmedStart = text.replace(/^\uFEFF/, "").trimStart();

    if (protocol === "HLS") {
      if (!trimmedStart.startsWith("#EXTM3U")) {
        return null;
      }

      if (text.includes("#EXT-X-STREAM-INF")) {
        const availableHeights = parseManifestTextHeights(text);
        return {
          role: "master",
          availableHeights,
          resolutionHint: availableHeights.length > 0 ? `${availableHeights[0]}p` : urlResolutionHint || null
        };
      }

      if (text.includes("#EXTINF")) {
        return {
          role: "variant",
          availableHeights: [],
          resolutionHint: extractVariantResolutionHint(text, urlResolutionHint)
        };
      }

      return null;
    }

    if (protocol === "DASH") {
      if (!text.includes("<MPD")) {
        return null;
      }
      const availableHeights = parseManifestTextHeights(text);
      return {
        role: "master",
        availableHeights,
        resolutionHint: availableHeights.length > 0 ? `${availableHeights[0]}p` : urlResolutionHint || null
      };
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function aggregateTabHeights(streams) {
  if (!Array.isArray(streams) || streams.length === 0) return [];

  // Prefer the newest master playlist's parsed #EXT-X-STREAM-INF / MPD heights
  const masterWithHeights = streams.find(
    (s) => s.role === "master" && Array.isArray(s.availableHeights) && s.availableHeights.length > 0
  );
  if (masterWithHeights) {
    return masterWithHeights.availableHeights;
  }

  // Fallback: collect resolution hints observed on variant URLs in this tab
  const collected = new Set();
  for (const s of streams) {
    if (Array.isArray(s.availableHeights)) {
      for (const h of s.availableHeights) collected.add(h);
    }
    const hintH = hintToNumericHeight(s.resolutionHint);
    if (hintH) collected.add(hintH);
  }
  return Array.from(collected).sort((a, b) => b - a);
}

/**
 * Inspects a request URL and returns manifest metadata if it is an HLS (.m3u8)
 * or DASH (.mpd) stream manifest, or null if it is noise / segment traffic.
 */
function classifyManifestUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (hostMatchesList(host, IGNORED_STREAM_HOSTS)) {
    return null;
  }

  if (host.endsWith(".googlevideo.com") || isStoreBlockedYouTubeUrl(rawUrl)) {
    return null;
  }

  const pathLower = parsed.pathname.toLowerCase();
  if (SEGMENT_EXT_REGEX.test(pathLower)) {
    return null;
  }

  let protocol = null;
  if (
    pathLower.endsWith(".m3u8") ||
    pathLower.includes(".m3u8/") ||
    pathLower.includes("manifest(format=m3u8")
  ) {
    protocol = "HLS";
  } else if (
    pathLower.endsWith(".mpd") ||
    pathLower.includes(".mpd/") ||
    pathLower.includes("manifest(format=mpd")
  ) {
    protocol = "DASH";
  } else {
    return null;
  }

  const fullLower = rawUrl.toLowerCase();
  if (fullLower.includes("widevine") || fullLower.includes("playready") || fullLower.includes("fairplay")) {
    return null;
  }

  const resMatch = fullLower.match(/(?:^|[\/_\-=.,])(2160p|1440p|1080p|720p|540p|480p|360p|240p|4k)(?:$|[\/_\-&=.,])/i);
  const resolutionHint = resMatch ? resMatch[1].toUpperCase() : null;

  const fileName = pathLower.split("/").pop() || "";
  const shortFile = safeDecodeURIComponent(fileName || protocol).slice(0, 48);
  return {
    protocol,
    resolutionHint,
    host: parsed.hostname,
    shortLabel: shortFile
  };
}

function isMasterManifestFilename(rawUrl) {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    const fileName = pathname.split("/").pop() || "";
    return fileName === "playlist.m3u8" || fileName === "master.m3u8";
  } catch {
    const clean = String(rawUrl || "").split(/[?#]/)[0].toLowerCase();
    const fileName = clean.split("/").pop() || "";
    return fileName === "playlist.m3u8" || fileName === "master.m3u8";
  }
}

function isMasterPlaylistStream(s) {
  if (!s) return false;
  if (isMasterManifestFilename(s.url)) return true;
  if (Array.isArray(s.availableHeights) && s.availableHeights.length > 1) return true;
  return s.role === "master";
}

function getStreamSortHeight(s) {
  if (!s) return 0;
  if (Array.isArray(s.availableHeights) && s.availableHeights.length > 0) {
    const h = parseInt(s.availableHeights[0], 10);
    if (Number.isFinite(h) && h > 0) return h;
  }
  return hintToNumericHeight(s.resolutionHint) || 0;
}

function getStreamCategoryRank(s) {
  if (isMasterPlaylistStream(s)) return 0;
  if (s && s.role === "audio") return 2;
  return 1;
}

function sortTabStreams(streams) {
  streams.sort((a, b) => {
    const rankDiff = getStreamCategoryRank(a) - getStreamCategoryRank(b);
    if (rankDiff !== 0) return rankDiff;
    const hDiff = getStreamSortHeight(b) - getStreamSortHeight(a);
    if (hDiff !== 0) return hDiff;
    return (b.capturedAt || 0) - (a.capturedAt || 0);
  });
}

// ---------------------------------------------------------------------------
// Badge Management
// ---------------------------------------------------------------------------
let activeDownloadBadgeText = "";
let lastAppliedBadgeText = "";
let lastAppliedBadgeColor = "";

async function refreshBadge(tabId, tabData, tabUrl) {
  await langReady;
  try {
    if (activeDownloadBadgeText) {
      const badgeColor = activeDownloadBadgeText === "OFF" ? "#f59e0b" : "#10b981";
      await chrome.action.setBadgeBackgroundColor({ tabId, color: badgeColor });
      await chrome.action.setBadgeText({ tabId, text: activeDownloadBadgeText });
      return;
    }
    if (tabUrl && isExtractorPriorityUrl(tabUrl)) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      return;
    }
    const streams = (tabData && Array.isArray(tabData.streams)) ? tabData.streams : [];
    const masterOrPrimaryCount = streams.filter((s) => s.role !== "audio").length || streams.length;
    if (masterOrPrimaryCount > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#10b981" });
      await chrome.action.setBadgeText({
        tabId,
        text: masterOrPrimaryCount > 9 ? "9+" : String(masterOrPrimaryCount)
      });
    } else {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }
  } catch {
    // Tab may have closed
  }
}

async function applyDownloadProgressBadge(jobs) {
  await langReady;
  const list = Array.isArray(jobs) ? jobs : [];
  const activeJobs = list.filter((j) =>
    ACTIVE_JOB_STATUSES.has(String((j && j.status) || "").toLowerCase())
  );
  const hasPausedOffline = hasPausedOfflineInList(list);

  if (activeJobs.length > 0 || hasPausedOffline) {
    let badgeText = "";
    let badgeColor = "#10b981";
    if (activeJobs.length === 0 && hasPausedOffline) {
      badgeText = "OFF";
      badgeColor = "#f59e0b";
    } else if (activeJobs.length === 1) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(activeJobs[0].percent) || 0)));
      badgeText = `${pct}%`;
    } else {
      const totalPct = activeJobs.reduce(
        (sum, j) => sum + Math.max(0, Math.min(100, Number(j.percent) || 0)),
        0
      );
      const avgPct = Math.round(totalPct / activeJobs.length);
      badgeText = `${activeJobs.length}·${avgPct}%`;
    }

    activeDownloadBadgeText = badgeText;
    if (badgeText !== lastAppliedBadgeText || badgeColor !== lastAppliedBadgeColor) {
      lastAppliedBadgeText = badgeText;
      lastAppliedBadgeColor = badgeColor;
      try {
        await chrome.action.setBadgeBackgroundColor({ color: badgeColor });
        await chrome.action.setBadgeText({ text: badgeText });
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
          if (typeof tab.id !== "number") continue;
          chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: badgeColor }).catch(() => {});
          chrome.action.setBadgeText({ tabId: tab.id, text: badgeText }).catch(() => {});
        }
      } catch {
        // Ignore badge update errors
      }
    }
    return;
  }

  if (activeDownloadBadgeText !== "" || lastAppliedBadgeText !== "") {
    activeDownloadBadgeText = "";
    lastAppliedBadgeText = "";
    lastAppliedBadgeColor = "";
    try {
      await chrome.action.setBadgeText({ text: "" });
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (typeof tab.id !== "number") continue;
        const key = tabStorageKey(tab.id);
        const stored = await chrome.storage.session.get(key);
        const tabData = stored[key] || { pageUrl: tab.url || null, streams: [] };
        await refreshBadge(tab.id, tabData, tab.url || tabData.pageUrl || "");
      }
    } catch {
      // Ignore tab query/badge restore errors
    }
  }
}

// ---------------------------------------------------------------------------
// Mode 1: Non-Blocking webRequest Header & Manifest Sniffer
// ---------------------------------------------------------------------------
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;

    if (
      IS_CWS_BUILD &&
      (isStoreBlockedYouTubeUrl(details.url) ||
        isStoreBlockedYouTubeUrl(details.initiator) ||
        isStoreBlockedYouTubeUrl(details.documentUrl))
    ) {
      return;
    }

    const meta = classifyManifestUrl(details.url);
    if (!meta) return;

    let referer = null;
    let origin = null;
    let userAgent = null;
    let cookieHeader = null;

    if (Array.isArray(details.requestHeaders)) {
      for (const h of details.requestHeaders) {
        if (!h || !h.name) continue;
        const name = h.name.toLowerCase();
        if (name === "referer") referer = h.value || null;
        else if (name === "origin") origin = h.value || null;
        else if (name === "user-agent") userAgent = h.value || null;
        else if (name === "cookie") cookieHeader = h.value || null;
      }
    }

    if (!referer && details.initiator && details.initiator.startsWith("http")) {
      referer = `${details.initiator}/`;
    }

    if (IS_CWS_BUILD && (isStoreBlockedYouTubeUrl(referer) || isStoreBlockedYouTubeUrl(origin))) {
      return;
    }

    const capturedAt = Date.now();
    const dedupKey = normalizeDedupUrl(details.url);
    const inflightKey = `${details.tabId}|${dedupKey}`;
    if (inFlightManifestParses.has(inflightKey)) {
      return;
    }
    inFlightManifestParses.add(inflightKey);

    const entryId = `${capturedAt}_${Math.random().toString(36).slice(2, 8)}`;

    // Store and badge immediately so protected/cookie-gated streams are never dropped
    // if background cookie-less probing fails, then enrich role/heights asynchronously.
    (async () => {
      await langReady;
      try {
        await withSessionLock(async () => {
          const key = tabStorageKey(details.tabId);
          const stored = await chrome.storage.session.get(key);
          const tabData = stored[key] || { pageUrl: null, streams: [] };

          if (IS_CWS_BUILD && isStoreBlockedYouTubeUrl(tabData.pageUrl)) {
            return;
          }

          const existingIdx = tabData.streams.findIndex((s) => s.dedupKey === dedupKey);
          const existing = existingIdx >= 0 ? tabData.streams[existingIdx] : null;
          const fallbackRole =
            meta.protocol === "DASH" || isMasterManifestFilename(details.url) ? "master" : "stream";

          const entry = {
            id: entryId,
            url: details.url,
            dedupKey,
            protocol: meta.protocol,
            role: existing && existing.role && existing.role !== "stream" ? existing.role : fallbackRole,
            resolutionHint: meta.resolutionHint || (existing && existing.resolutionHint) || null,
            availableHeights:
              existing && Array.isArray(existing.availableHeights) && existing.availableHeights.length > 0
                ? existing.availableHeights
                : [],
            host: meta.host,
            shortLabel: meta.shortLabel,
            referer,
            origin,
            userAgent,
            cookieHeader,
            frameUrl: details.documentUrl || details.initiator || null,
            capturedAt
          };

          if (existingIdx >= 0) {
            tabData.streams[existingIdx] = entry;
          } else {
            tabData.streams.unshift(entry);
          }

          sortTabStreams(tabData.streams);

          if (tabData.streams.length > MAX_STREAMS_PER_TAB) {
            tabData.streams = tabData.streams.slice(0, MAX_STREAMS_PER_TAB);
          }

          await chrome.storage.session.set({ [key]: tabData });
          await refreshBadge(details.tabId, tabData, tabData.pageUrl);
        });

        const verified = await probeAndClassifyManifest(details.url, meta.protocol, {
          referer,
          urlResolutionHint: meta.resolutionHint
        });
        if (!verified) {
          return;
        }

        await withSessionLock(async () => {
          const key = tabStorageKey(details.tabId);
          const stored = await chrome.storage.session.get(key);
          const tabData = stored[key];
          if (!tabData || !Array.isArray(tabData.streams)) return;

          const targetIdx = tabData.streams.findIndex((s) => s.id === entryId);
          if (targetIdx < 0) return;

          const current = tabData.streams[targetIdx];
          tabData.streams[targetIdx] = {
            ...current,
            role: verified.role,
            resolutionHint: verified.resolutionHint || current.resolutionHint || null,
            availableHeights: verified.availableHeights
          };

          sortTabStreams(tabData.streams);
          await chrome.storage.session.set({ [key]: tabData });
          await refreshBadge(details.tabId, tabData, tabData.pageUrl);
        });
      } finally {
        inFlightManifestParses.delete(inflightKey);
      }
    })();
  },
  { urls: ["*://*/*"] },
  ["requestHeaders", "extraHeaders"]
);

// ---------------------------------------------------------------------------
// Tab Lifecycle & SPA Navigation Handling
// ---------------------------------------------------------------------------
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const newUrl = changeInfo.url;
    withSessionLock(async () => {
      const key = tabStorageKey(tabId);
      const stored = await chrome.storage.session.get(key);
      const tabData = stored[key];
      if (!tabData) {
        await chrome.storage.session.set({ [key]: { pageUrl: newUrl, streams: [] } });
        return;
      }

      const oldClean = (tabData.pageUrl || "").split("#")[0];
      const newClean = newUrl.split("#")[0];
      if (oldClean && oldClean !== newClean) {
        const cutoff = Date.now() - SPA_GRACE_WINDOW_MS;
        tabData.streams = (tabData.streams || []).filter((s) => s.capturedAt >= cutoff);
      }
      tabData.pageUrl = newUrl;
      await chrome.storage.session.set({ [key]: tabData });
      await refreshBadge(tabId, tabData, newUrl);
    });
  } else if (changeInfo.status === "loading" && tab && tab.url) {
    withSessionLock(async () => {
      const key = tabStorageKey(tabId);
      const stored = await chrome.storage.session.get(key);
      const tabData = stored[key];
      if (tabData) {
        const cutoff = Date.now() - 1500;
        tabData.streams = (tabData.streams || []).filter((s) => s.capturedAt >= cutoff);
        tabData.pageUrl = tab.url;
        await chrome.storage.session.set({ [key]: tabData });
        await refreshBadge(tabId, tabData, tab.url);
      }
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  withSessionLock(async () => {
    await chrome.storage.session.remove(tabStorageKey(tabId));
  });
});

// ---------------------------------------------------------------------------
// Cookie Collection (CHIPS PartitionKey + StoreId + Request Header Merge)
// ---------------------------------------------------------------------------
async function queryCookiesSafe(details) {
  await langReady;
  try {
    return await chrome.cookies.getAll(details);
  } catch {
    return [];
  }
}

async function collectSessionCookies({ pageUrl, targetUrl, referer, storeId, capturedCookieHeader }) {
  await langReady;
  const candidateDomains = new Set();
  for (const raw of [pageUrl, targetUrl, referer]) {
    if (!raw) continue;
    try {
      const h = new URL(raw).hostname;
      const base = getBaseDomain(h);
      if (base) candidateDomains.add(base);
    } catch {
      // ignore invalid URL
    }
  }

  let topLevelSite = null;
  try {
    if (pageUrl) {
      const u = new URL(pageUrl);
      topLevelSite = `${u.protocol}//${getBaseDomain(u.hostname)}`;
    }
  } catch {
    topLevelSite = null;
  }

  const cookieMap = new Map();

  for (const domain of candidateDomains) {
    const baseQuery = { domain };
    if (storeId) baseQuery.storeId = storeId;

    const unpartitioned = await queryCookiesSafe(baseQuery);
    for (const c of unpartitioned) {
      cookieMap.set(`${c.domain}|${c.path}|${c.name}`, c);
    }

    if (topLevelSite) {
      const partitioned = await queryCookiesSafe({
        ...baseQuery,
        partitionKey: { topLevelSite }
      });
      for (const c of partitioned) {
        cookieMap.set(`${c.domain}|${c.path}|${c.name}`, c);
      }
    }
  }

  let targetHost = "";
  let isHttps = false;
  if (targetUrl) {
    try {
      const targetParsed = new URL(targetUrl);
      targetHost = targetParsed.hostname.toLowerCase().replace(/\.$/, "");
      isHttps = targetParsed.protocol === "https:";
    } catch {
      targetHost = "";
    }
  }

  function cookieMatchesTargetHost(cookie, host) {
    if (!host || !cookie || !cookie.domain) return false;
    const cleanDom = String(cookie.domain).toLowerCase().replace(/^\.+/, "").replace(/\.$/, "");
    if (!cleanDom) return false;
    if (cookie.hostOnly) {
      return host === cleanDom;
    }
    return host === cleanDom || host.endsWith(`.${cleanDom}`);
  }

  const normalized = [];
  const seenNamesOnTarget = new Set();

  for (const c of cookieMap.values()) {
    const rawDom = c.domain || "";
    const includeSubdomains = !c.hostOnly && rawDom.startsWith(".");
    const domain = includeSubdomains || !rawDom.startsWith(".") ? rawDom : rawDom.slice(1);
    normalized.push({
      domain,
      includeSubdomains,
      path: c.path || "/",
      secure: Boolean(c.secure),
      expirationDate: c.expirationDate ? Math.floor(c.expirationDate) : 0,
      name: c.name,
      value: c.value
    });
    if (cookieMatchesTargetHost(c, targetHost)) {
      seenNamesOnTarget.add(c.name);
    }
  }

  if (capturedCookieHeader && targetHost) {
    const pairs = capturedCookieHeader.split(";");
    for (const pair of pairs) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!name || seenNamesOnTarget.has(name)) continue;
      normalized.push({
        domain: targetHost,
        includeSubdomains: false,
        path: "/",
        secure: isHttps,
        expirationDate: 0,
        name,
        value
      });
      seenNamesOnTarget.add(name);
    }
  }

  return normalized;
}

// ---------------------------------------------------------------------------
// Native Messaging Bridge Communication
// ---------------------------------------------------------------------------
function sendToNativeHost(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError.message,
            extensionId: chrome.runtime.id
          });
          return;
        }
        resolve(response || { ok: false, error: t("Empty response from Native Host.") });
      });
    } catch (err) {
      resolve({
        ok: false,
        error: err && err.message ? err.message : String(err),
        extensionId: chrome.runtime.id
      });
    }
  });
}

let pollNativePort = null;
const pollPendingQueue = [];

function disconnectPollNativePort() {
  while (pollPendingQueue.length > 0) {
    const pending = pollPendingQueue.shift();
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, portDisconnected: true, error: t("Native polling port closed.") });
    }
  }
  if (pollNativePort) {
    const portToClose = pollNativePort;
    pollNativePort = null;
    try {
      portToClose.disconnect();
    } catch {
      // ignore disconnect error
    }
  }
}

function ensurePollNativePort() {
  if (pollNativePort) return pollNativePort;
  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onMessage.addListener((msg) => {
    const pending = pollPendingQueue.shift();
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(msg || { ok: false, error: t("Empty response from Native Host.") });
    }
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (pollNativePort === port) {
      pollNativePort = null;
    }
    while (pollPendingQueue.length > 0) {
      const pending = pollPendingQueue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, portDisconnected: true, error: t("Native polling port disconnected.") });
      }
    }
  });
  pollNativePort = port;
  return port;
}

async function sendPollNativeRequest(payload) {
  await langReady;
  const portRes = await new Promise((resolve) => {
    try {
      const port = ensurePollNativePort();
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = pollPendingQueue.indexOf(entry);
          if (idx >= 0) pollPendingQueue.splice(idx, 1);
          disconnectPollNativePort();
          resolve({ ok: false, portDisconnected: true, error: t("Native polling port timed out.") });
        }, 6000)
      };
      pollPendingQueue.push(entry);
      port.postMessage(payload);
    } catch (err) {
      disconnectPollNativePort();
      resolve({
        ok: false,
        portDisconnected: true,
        error: err && err.message ? err.message : String(err)
      });
    }
  });

  if (portRes && portRes.portDisconnected) {
    return sendToNativeHost(payload);
  }
  return portRes;
}

// ---------------------------------------------------------------------------
// Active Download Job Polling, Completion/Failure Notifications & Click Reveal
// ---------------------------------------------------------------------------
const notifFolderCache = new Map();
const cancelledJobIds = new Set();
let jobPollTimer = null;
let jobPollInFlight = false;
let consecutivePollErrors = 0;

async function recordNotificationFolder(notifId, { downloadDir = "", finalPath = "" } = {}) {
  await langReady;
  const entry = {
    downloadDir: String(downloadDir || "").trim(),
    finalPath: String(finalPath || "").trim()
  };
  notifFolderCache.set(notifId, entry);
  await withSessionLock(async () => {
    const stored = await chrome.storage.session.get(NOTIF_FOLDERS_STORAGE_KEY);
    const mapObj =
      stored && stored[NOTIF_FOLDERS_STORAGE_KEY] && typeof stored[NOTIF_FOLDERS_STORAGE_KEY] === "object"
        ? { ...stored[NOTIF_FOLDERS_STORAGE_KEY] }
        : {};
    mapObj[notifId] = { ...entry, createdAt: Date.now() };

    // Cap stored notification entries to the 30 most recent
    const entries = Object.entries(mapObj);
    if (entries.length > 30) {
      entries.sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
      const trimmed = Object.fromEntries(entries.slice(0, 30));
      await chrome.storage.session.set({ [NOTIF_FOLDERS_STORAGE_KEY]: trimmed });
    } else {
      await chrome.storage.session.set({ [NOTIF_FOLDERS_STORAGE_KEY]: mapObj });
    }
  });
}

async function consumeNotificationFolder(notifId) {
  await langReady;
  let foundEntry = null;
  if (notifFolderCache.has(notifId)) {
    foundEntry = notifFolderCache.get(notifId);
    notifFolderCache.delete(notifId);
  }
  await withSessionLock(async () => {
    const stored = await chrome.storage.session.get(NOTIF_FOLDERS_STORAGE_KEY);
    const mapObj = stored && stored[NOTIF_FOLDERS_STORAGE_KEY];
    if (mapObj && typeof mapObj === "object" && Object.prototype.hasOwnProperty.call(mapObj, notifId)) {
      if (foundEntry === null) {
        const storedVal = mapObj[notifId];
        if (typeof storedVal === "string") {
          foundEntry = { downloadDir: storedVal, finalPath: "" };
        } else if (storedVal && typeof storedVal === "object") {
          foundEntry = {
            downloadDir: String(storedVal.downloadDir || ""),
            finalPath: String(storedVal.finalPath || "")
          };
        }
      }
      delete mapObj[notifId];
      await chrome.storage.session.set({ [NOTIF_FOLDERS_STORAGE_KEY]: mapObj });
    }
  });
  if (typeof foundEntry === "string") {
    return { downloadDir: foundEntry, finalPath: "" };
  }
  return foundEntry || { downloadDir: "", finalPath: "" };
}

function notifyDownloadToast({ title, message, openFolderDir = null, finalPath = "" }) {
  try {
    if (!chrome.notifications || typeof chrome.notifications.create !== "function") {
      return null;
    }
    const prefix = openFolderDir !== null || finalPath ? "mydvid_done_" : "mydvid_info_";
    const notifId = `${prefix}${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (openFolderDir !== null || finalPath) {
      void recordNotificationFolder(notifId, {
        downloadDir: openFolderDir || "",
        finalPath: finalPath || ""
      });
    }
    chrome.notifications.create(
      notifId,
      {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: title || t("MyDvid Local Downloader"),
        message: String(message || "").slice(0, 260)
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
    return notifId;
  } catch {
    return null;
  }
}

function syncJobPollAlarm(shouldRun) {
  try {
    if (!chrome.alarms) return;
    if (shouldRun) {
      chrome.alarms.create(JOB_POLL_ALARM_NAME, { periodInMinutes: 0.5 });
    } else {
      const maybePromise = chrome.alarms.clear(JOB_POLL_ALARM_NAME);
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {});
      }
    }
  } catch {
    // Alarms API unavailable in environment
  }
}

function stopJobPolling() {
  if (jobPollTimer !== null) {
    clearTimeout(jobPollTimer);
    jobPollTimer = null;
  }
  consecutivePollErrors = 0;
  syncJobPollAlarm(false);
  disconnectPollNativePort();
}

function scheduleJobPoll(delayMs = JOB_POLL_INTERVAL_MS) {
  if (jobPollTimer !== null) {
    clearTimeout(jobPollTimer);
  }
  jobPollTimer = setTimeout(() => {
    jobPollTimer = null;
    void pollActiveDownloadJobs();
  }, delayMs);
}

function broadcastJobsUpdated(jobs, queuedJobs = null) {
  try {
    const msg = { type: "JOBS_UPDATED", jobs };
    if (Array.isArray(queuedJobs)) {
      msg.queuedJobs = queuedJobs;
    }
    const res = chrome.runtime.sendMessage(msg);
    if (res && typeof res.catch === "function") {
      res.catch(() => {});
    }
  } catch {
    // Popup closed
  }
}

function countActiveJobsFromList(jobs) {
  if (!Array.isArray(jobs)) return 0;
  return jobs.filter((j) =>
    ACTIVE_JOB_STATUSES.has(String((j && j.status) || "").toLowerCase())
  ).length;
}

async function getLiveActiveJobCount(polledJobs = null) {
  await langReady;
  let jobsList = Array.isArray(polledJobs) ? polledJobs : null;
  if (!jobsList) {
    try {
      const res = await sendToNativeHost({ action: "get_jobs" });
      if (res && res.ok && Array.isArray(res.jobs)) {
        jobsList = res.jobs;
      }
    } catch {
      jobsList = null;
    }
  }

  const stored = await withSessionLock(async () => {
    const data = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
    return (data && data[ACTIVE_JOBS_STORAGE_KEY] && typeof data[ACTIVE_JOBS_STORAGE_KEY] === "object")
      ? data[ACTIVE_JOBS_STORAGE_KEY]
      : {};
  });

  if (!jobsList) {
    return Object.keys(stored).length;
  }

  const activeIds = new Set();
  const seenIds = new Set();
  for (const job of jobsList) {
    if (!job || !job.job_id) continue;
    seenIds.add(job.job_id);
    if (ACTIVE_JOB_STATUSES.has(String(job.status || "").toLowerCase())) {
      activeIds.add(job.job_id);
    }
  }

  const now = Date.now();
  for (const [jid, meta] of Object.entries(stored)) {
    if (!seenIds.has(jid) && meta && typeof meta.startedAt === "number" && now - meta.startedAt < 2500) {
      activeIds.add(jid);
    }
  }

  return activeIds.size;
}

async function dispatchQueuedJobsLocked({ polledJobs = null, flushAll = false } = {}) {
  await langReady;
  const { queueEnabled, queueMaxConcurrent, threads } = await readQueueSettings();
  const queue = await readQueuedJobs();
  if (queue.length === 0) {
    return {
      dispatchedCount: 0,
      remainingQueue: [],
      queueEnabled,
      queueMaxConcurrent,
      threads,
      frozenOffline: false
    };
  }

  // Freeze queue dispatch whenever offline or any download is paused_offline
  let jobsSnapshot = Array.isArray(polledJobs) ? polledJobs : null;
  if (!jobsSnapshot && !isNavigatorOffline()) {
    try {
      const snapRes = await sendToNativeHost({ action: "get_jobs" });
      if (snapRes && snapRes.ok && Array.isArray(snapRes.jobs)) {
        jobsSnapshot = snapRes.jobs;
      }
    } catch {
      jobsSnapshot = null;
    }
  }
  if (isNavigatorOffline() || (jobsSnapshot && hasPausedOfflineInList(jobsSnapshot))) {
    syncJobPollAlarm(true);
    return {
      dispatchedCount: 0,
      remainingQueue: queue,
      queueEnabled,
      queueMaxConcurrent,
      threads,
      frozenOffline: true
    };
  }

  const shouldFlushAll = flushAll || !queueEnabled;
  let activeCount = shouldFlushAll ? 0 : await getLiveActiveJobCount(jobsSnapshot);
  let dispatchedCount = 0;
  let launchAttempts = 0;
  let latestSettings = { queueEnabled, queueMaxConcurrent, threads };

  while (queue.length > 0 && (shouldFlushAll || activeCount < latestSettings.queueMaxConcurrent)) {
    if (launchAttempts > 0) {
      await sleepMs(QUEUE_DISPATCH_STAGGER_MS);
    }
    if (isNavigatorOffline()) {
      syncJobPollAlarm(true);
      break;
    }
    latestSettings = await readQueueSettings();
    const effectiveFlush = flushAll || !latestSettings.queueEnabled;
    if (launchAttempts > 0 && !effectiveFlush) {
      try {
        const liveRes = await sendToNativeHost({ action: "get_jobs" });
        if (liveRes && liveRes.ok && Array.isArray(liveRes.jobs)) {
          if (hasPausedOfflineInList(liveRes.jobs)) {
            syncJobPollAlarm(true);
            break;
          }
          activeCount = await getLiveActiveJobCount(liveRes.jobs);
        } else {
          activeCount = await getLiveActiveJobCount(null);
        }
      } catch {
        activeCount = await getLiveActiveJobCount(null);
      }
      if (activeCount >= latestSettings.queueMaxConcurrent) {
        break;
      }
    }
    launchAttempts += 1;

    const item = queue.shift();
    await writeQueuedJobs(queue);
    broadcastQueueUpdated({
      queueEnabled: latestSettings.queueEnabled,
      queueMaxConcurrent: latestSettings.queueMaxConcurrent,
      threads: latestSettings.threads,
      queuedJobs: sanitizeQueuedJobsForUI(queue)
    });

    const basePayload = item && item.payload && typeof item.payload === "object" ? item.payload : {};
    const dispatchThreads = sanitizeThreads(latestSettings.threads);
    const dispatchPayload = {
      ...basePayload,
      action: "download",
      threads: dispatchThreads
    };

    const result = await sendToNativeHost(dispatchPayload);
    if (result && result.ok) {
      dispatchedCount += 1;
      activeCount += 1;
      const launchedJobId = result.job_id || result.jobId;
      if (launchedJobId && !result.dryRun) {
        await trackActiveDownloadJob({
          jobId: launchedJobId,
          title: item.titleHint || dispatchPayload.titleHint || dispatchPayload.targetUrl || t("Video"),
          downloadDir: result.downloadDir || item.downloadDir || ""
        });
      }
    } else {
      notifyDownloadToast({
        title: t("Download Failed"),
        message: formatJobErrorReason(result && result.error)
      });
    }
  }

  if (dispatchedCount > 0) {
    syncJobPollAlarm(true);
    scheduleJobPoll(50);
  }

  broadcastQueueUpdated({
    queueEnabled: latestSettings.queueEnabled,
    queueMaxConcurrent: latestSettings.queueMaxConcurrent,
    threads: latestSettings.threads,
    queuedJobs: sanitizeQueuedJobsForUI(queue)
  });

  return {
    dispatchedCount,
    remainingQueue: queue,
    queueEnabled: latestSettings.queueEnabled,
    queueMaxConcurrent: latestSettings.queueMaxConcurrent,
    threads: latestSettings.threads,
    frozenOffline: false
  };
}

let autoResumeInFlight = false;
let lastConnectivityProbeAt = 0;

async function handleConnectivityRestored({ forceProbe = false } = {}) {
  await langReady;
  if (autoResumeInFlight || isNavigatorOffline()) {
    return { online: false, resumedCount: 0 };
  }
  const now = Date.now();
  if (!forceProbe && now - lastConnectivityProbeAt < CONNECTIVITY_PROBE_COOLDOWN_MS) {
    return { online: false, resumedCount: 0, throttled: true };
  }

  autoResumeInFlight = true;
  lastConnectivityProbeAt = now;
  try {
    const isOnline = await probeInternetConnectivity();
    if (!isOnline) {
      return { online: false, resumedCount: 0 };
    }

    const summary = await withQueueLock(async () => {
      const jobsRes = await sendToNativeHost({ action: "get_jobs" });
      const jobsList = jobsRes && jobsRes.ok && Array.isArray(jobsRes.jobs) ? jobsRes.jobs : [];
      const pausedJobs = jobsList.filter(
        (j) => j && j.job_id && String(j.status || "").toLowerCase() === PAUSED_OFFLINE_STATUS
      );

      const { threads } = await readQueueSettings();
      let resumedCount = 0;

      for (let i = 0; i < pausedJobs.length; i++) {
        if (isNavigatorOffline()) break;
        if (i > 0) {
          await sleepMs(QUEUE_DISPATCH_STAGGER_MS);
        }
        const job = pausedJobs[i];
        const res = await sendToNativeHost({
          action: "resume_job",
          jobId: job.job_id,
          threads: sanitizeThreads(threads)
        });
        if (res && res.ok) {
          resumedCount += 1;
          await trackActiveDownloadJob({
            jobId: job.job_id,
            title: res.title || job.title || t("Video"),
            downloadDir: res.downloadDir || job.download_dir || ""
          });
        }
      }

      if (resumedCount > 0) {
        notifyDownloadToast({
          title: t("Connection Restored"),
          message: t(resumedCount > 1
            ? "Resuming {count} paused downloads from saved progress."
            : "Resuming {count} paused download from saved progress.", { count: resumedCount }),
          openFolderDir: null
        });
      }

      const dispatchRes = await dispatchQueuedJobsLocked();
      if (resumedCount > 0 || dispatchRes.dispatchedCount > 0) {
        syncJobPollAlarm(true);
        scheduleJobPoll(150);
      }
      return { online: true, resumedCount, dispatchedCount: dispatchRes.dispatchedCount };
    });

    return summary;
  } catch {
    return { online: false, resumedCount: 0 };
  } finally {
    autoResumeInFlight = false;
  }
}

async function processPolledJobs(jobs) {
  await langReady;
  const rawList = Array.isArray(jobs) ? jobs : [];
  const list = rawList.map((job) => {
    if (!job || typeof job !== "object") return job;
    const status = String(job.status || "").toLowerCase();
    if (status === "failed" && job.error && RATE_LIMIT_ERROR_RE.test(String(job.error))) {
      return { ...job, error: getRateLimitFriendlyMessage() };
    }
    return job;
  });
  const notificationsToFire = [];
  const pausedOfflineIds = [];

  await withSessionLock(async () => {
    const stored = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
    const currentJobs =
      stored && stored[ACTIVE_JOBS_STORAGE_KEY] && typeof stored[ACTIVE_JOBS_STORAGE_KEY] === "object"
        ? { ...stored[ACTIVE_JOBS_STORAGE_KEY] }
        : {};

    const seenIds = new Set();
    for (const job of list) {
      if (!job || !job.job_id) continue;
      const jid = job.job_id;
      seenIds.add(jid);
      const status = String(job.status || "").toLowerCase();

      if (ACTIVE_JOB_STATUSES.has(status)) {
        if (!currentJobs[jid]) {
          currentJobs[jid] = {
            jobId: jid,
            title: String(job.title || t("Video")).trim().slice(0, 260),
            downloadDir: String(job.download_dir || "").trim(),
            startedAt: Date.now()
          };
        } else if (job.title) {
          currentJobs[jid].title = String(job.title).trim().slice(0, 260);
        }
      } else if (status === PAUSED_OFFLINE_STATUS) {
        pausedOfflineIds.push(jid);
        if (currentJobs[jid]) {
          const tracked = currentJobs[jid];
          delete currentJobs[jid];
          notificationsToFire.push({
            title: t("Download Paused (Offline)"),
            message: t("{title} — Waiting for internet; partial data saved.", {
              title: String(job.title || tracked.title || t("Video")).trim()
            }),
            openFolderDir: null
          });
        }
      } else if (status === "completed") {
        if (currentJobs[jid]) {
          const tracked = currentJobs[jid];
          delete currentJobs[jid];
          const doneTitle = String(job.title || tracked.title || t("Video download")).trim();
          const folderDir =
            job.download_dir ||
            dirnameFromWindowsPath(job.final_path) ||
            tracked.downloadDir ||
            "";
          notificationsToFire.push({
            title: t("Download Complete"),
            message: doneTitle,
            openFolderDir: folderDir,
            finalPath: String(job.final_path || "").trim()
          });
        }
      } else if (status === "failed") {
        if (currentJobs[jid]) {
          delete currentJobs[jid];
          if (!cancelledJobIds.has(jid)) {
            const errReason = formatJobErrorReason(job.error);
            notificationsToFire.push({
              title: t("Download Failed"),
              message: errReason,
              openFolderDir: null
            });
          }
        }
      } else if (status === "cancelled") {
        delete currentJobs[jid];
      }
    }

    for (const trackedId of Object.keys(currentJobs)) {
      if (!seenIds.has(trackedId)) {
        delete currentJobs[trackedId];
      }
    }
    for (const cancelledId of Array.from(cancelledJobIds)) {
      if (!seenIds.has(cancelledId)) {
        cancelledJobIds.delete(cancelledId);
      }
    }

    await chrome.storage.session.set({
      [ACTIVE_JOBS_STORAGE_KEY]: currentJobs,
      [PAUSED_OFFLINE_STORAGE_KEY]: pausedOfflineIds
    });
  });

  for (const item of notificationsToFire) {
    notifyDownloadToast(item);
  }

  await applyDownloadProgressBadge(list);

  const polledActiveCount = countActiveJobsFromList(list);
  const pausedOfflineCount = pausedOfflineIds.length;
  const dispatchRes = await withQueueLock(() => dispatchQueuedJobsLocked({ polledJobs: list }));
  const queuedForUI = sanitizeQueuedJobsForUI(dispatchRes.remainingQueue);
  broadcastJobsUpdated(list, queuedForUI);

  if (pausedOfflineCount > 0 && !isNavigatorOffline()) {
    void handleConnectivityRestored({ forceProbe: false });
  }

  return {
    activeCount: polledActiveCount + dispatchRes.dispatchedCount,
    pausedOfflineCount,
    queuedCount: dispatchRes.remainingQueue.length,
    queuedJobs: queuedForUI
  };
}

async function trackActiveDownloadJob({ jobId, title, downloadDir }) {
  await langReady;
  if (!jobId) return;
  await withSessionLock(async () => {
    const stored = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
    const activeJobs =
      stored && stored[ACTIVE_JOBS_STORAGE_KEY] && typeof stored[ACTIVE_JOBS_STORAGE_KEY] === "object"
        ? { ...stored[ACTIVE_JOBS_STORAGE_KEY] }
        : {};
    activeJobs[jobId] = {
      jobId,
      title: String(title || t("Video")).trim().slice(0, 260),
      downloadDir: String(downloadDir || "").trim(),
      startedAt: Date.now()
    };
    await chrome.storage.session.set({ [ACTIVE_JOBS_STORAGE_KEY]: activeJobs });
  });
  syncJobPollAlarm(true);
  scheduleJobPoll(50);
}

async function pollActiveDownloadJobs() {
  await langReady;
  if (jobPollInFlight) return;
  jobPollInFlight = true;

  try {
    const res = await sendPollNativeRequest({ action: "get_jobs" });

    if (!res || !res.ok || !Array.isArray(res.jobs)) {
      consecutivePollErrors += 1;
      if (consecutivePollErrors >= 6) {
        await withSessionLock(async () => {
          await chrome.storage.session.set({ [ACTIVE_JOBS_STORAGE_KEY]: {} });
        });
        await applyDownloadProgressBadge([]);
        stopJobPolling();
      } else {
        syncJobPollAlarm(true);
        scheduleJobPoll(JOB_POLL_INTERVAL_MS);
      }
      return;
    }

    consecutivePollErrors = 0;
    const { activeCount, pausedOfflineCount, queuedCount } = await processPolledJobs(res.jobs);
    const remainingQueued = queuedCount > 0 || (await readQueuedJobs()).length > 0;

    if (activeCount > 0 || pausedOfflineCount > 0 || remainingQueued) {
      syncJobPollAlarm(true);
      const nextDelay =
        activeCount === 0 && (pausedOfflineCount > 0 || isNavigatorOffline())
          ? OFFLINE_POLL_INTERVAL_MS
          : JOB_POLL_INTERVAL_MS;
      scheduleJobPoll(nextDelay);
    } else {
      stopJobPolling();
    }
  } catch {
    await applyDownloadProgressBadge([]);
    stopJobPolling();
  } finally {
    jobPollInFlight = false;
  }
}

self.addEventListener("online", () => {
  void handleConnectivityRestored({ forceProbe: true });
});

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (!notificationId || !notificationId.startsWith("mydvid_done_")) {
      return;
    }
    (async () => {
      await langReady;
      try {
        const info = await consumeNotificationFolder(notificationId);
        const payload = { action: "open_folder" };
        if (info && typeof info.downloadDir === "string" && info.downloadDir.trim()) {
          payload.download_dir = info.downloadDir.trim();
        }
        if (info && typeof info.finalPath === "string" && info.finalPath.trim()) {
          payload.final_path = info.finalPath.trim();
        }
        await sendToNativeHost(payload);
        if (chrome.notifications && typeof chrome.notifications.clear === "function") {
          chrome.notifications.clear(notificationId, () => {
            void chrome.runtime.lastError;
          });
        }
      } catch {
        // Ignore click errors
      }
    })();
  });
}

if (chrome.notifications && chrome.notifications.onClosed) {
  chrome.notifications.onClosed.addListener((notificationId) => {
    if (notificationId && notificationId.startsWith("mydvid_done_")) {
      void consumeNotificationFolder(notificationId);
    }
  });
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === JOB_POLL_ALARM_NAME) {
      void pollActiveDownloadJobs();
      if (!isNavigatorOffline()) {
        void handleConnectivityRestored({ forceProbe: true });
      }
    }
  });
}

// Resume polling automatically if the MV3 Service Worker wakes up while jobs are active, paused_offline, or queued
async function resumeJobPollingIfNeeded() {
  await langReady;
  try {
    const stored = await chrome.storage.session.get([
      ACTIVE_JOBS_STORAGE_KEY,
      PAUSED_OFFLINE_STORAGE_KEY,
      QUEUED_JOBS_STORAGE_KEY
    ]);
    const active = stored && stored[ACTIVE_JOBS_STORAGE_KEY];
    const paused = stored && stored[PAUSED_OFFLINE_STORAGE_KEY];
    const queued = stored && stored[QUEUED_JOBS_STORAGE_KEY];
    const hasActive = Boolean(active && typeof active === "object" && Object.keys(active).length > 0);
    const hasPaused = Array.isArray(paused) && paused.length > 0;
    const hasQueued = Array.isArray(queued) && queued.length > 0;
    if (hasActive || hasPaused || hasQueued) {
      syncJobPollAlarm(true);
      scheduleJobPoll(600);
      if ((hasPaused || hasQueued) && !isNavigatorOffline()) {
        void handleConnectivityRestored({ forceProbe: true });
      }
    }
  } catch {
    // Session storage unavailable
  }
}

if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void resumeJobPollingIfNeeded();
  });
}

void resumeJobPollingIfNeeded();

// ---------------------------------------------------------------------------
// Popup <-> Service Worker RPC Handler
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "GET_TAB_STATE") {
    const { tabId, pageUrl } = message;
    (async () => {
      await langReady;
      try {
        let tabData = await withSessionLock(async () => {
          const key = tabStorageKey(tabId);
          const stored = await chrome.storage.session.get(key);
          return stored[key] || { pageUrl, streams: [] };
        });

        const extractorPriority = isExtractorPriorityUrl(pageUrl || "");
        const defaultSendCookies = true;

        if (IS_CWS_BUILD && isStoreBlockedYouTubeUrl(pageUrl || "")) {
          safeSendResponse(sendResponse, {
            ok: true,
            streams: [],
            availableHeights: [],
            extractorPriority: true,
            defaultSendCookies: false,
            storeBlocked: true,
            storePolicyNotice: t(CWS_YOUTUBE_POLICY_NOTICE),
            extensionId: chrome.runtime.id
          });
          return;
        }

        const streams = IS_CWS_BUILD
          ? (tabData.streams || []).filter(
              (s) =>
                !isStoreBlockedYouTubeUrl(s.url) &&
                !isStoreBlockedYouTubeUrl(s.referer) &&
                !isStoreBlockedYouTubeUrl(s.origin) &&
                !isStoreBlockedYouTubeUrl(s.frameUrl)
            )
          : tabData.streams || [];
        const availableHeights = aggregateTabHeights(streams);

        safeSendResponse(sendResponse, {
          ok: true,
          streams,
          availableHeights,
          extractorPriority,
          defaultSendCookies,
          extensionId: chrome.runtime.id
        });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          streams: [],
          availableHeights: [],
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "CLEAR_TAB_STREAMS") {
    const { tabId, pageUrl } = message;
    withSessionLock(async () => {
      const key = tabStorageKey(tabId);
      await chrome.storage.session.set({
        [key]: { pageUrl: pageUrl || null, streams: [] }
      });
      await refreshBadge(tabId, { streams: [] }, pageUrl);
      safeSendResponse(sendResponse, { ok: true });
    }).catch((err) => {
      safeSendResponse(sendResponse, {
        ok: false,
        error: err && err.message ? err.message : String(err)
      });
    });
    return true;
  }

  if (message.type === "PROBE_QUALITIES") {
    (async () => {
      await langReady;
      try {
        const {
          tabId,
          targetUrl,
          pageUrl,
          referer,
          origin,
          userAgent,
          capturedCookieHeader,
          sendCookies,
          storeId
        } = message.payload || {};

        if (
          IS_CWS_BUILD &&
          (isStoreBlockedYouTubeUrl(targetUrl) || isStoreBlockedYouTubeUrl(pageUrl))
        ) {
          safeSendResponse(sendResponse, {
            ok: false,
            error: t(CWS_YOUTUBE_POLICY_NOTICE),
            extensionId: chrome.runtime.id
          });
          return;
        }

        let cookies = [];
        if (sendCookies) {
          cookies = await collectSessionCookies({
            pageUrl,
            targetUrl,
            referer,
            storeId,
            capturedCookieHeader
          });
        }

        const result = await sendToNativeHost({
          action: "probe",
          targetUrl,
          pageUrl: pageUrl || "",
          referer: referer || "",
          origin: origin || "",
          userAgent: userAgent || navigator.userAgent || "",
          sendCookies: Boolean(sendCookies),
          cookies
        });

        // Cache probed heights back onto matching stream entry if applicable
        if (result && result.ok && Array.isArray(result.heights) && result.heights.length > 0 && typeof tabId === "number") {
          const dedup = normalizeDedupUrl(targetUrl || "");
          await withSessionLock(async () => {
            const key = tabStorageKey(tabId);
            const stored = await chrome.storage.session.get(key);
            const current = stored[key];
            if (!current || !Array.isArray(current.streams)) return;
            const match = current.streams.find((s) => s.dedupKey === dedup);
            if (match) {
              match.availableHeights = result.heights;
              await chrome.storage.session.set({ [key]: current });
            }
          });
        }

        safeSendResponse(sendResponse, result);
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "TRIGGER_DOWNLOAD" || message.type === "START_DOWNLOAD") {
    (async () => {
      await langReady;
      try {
        const {
          mode,
          targetUrl,
          streamRole,
          variantResolution,
          pageUrl,
          titleHint,
          referer,
          origin,
          userAgent,
          capturedCookieHeader,
          sendCookies,
          quality,
          threads,
          downloadDir,
          openFolderOnFinish,
          storeId
        } = message.payload || {};

        if (
          IS_CWS_BUILD &&
          (isStoreBlockedYouTubeUrl(targetUrl) || isStoreBlockedYouTubeUrl(pageUrl))
        ) {
          safeSendResponse(sendResponse, {
            ok: false,
            error: t(CWS_YOUTUBE_POLICY_NOTICE),
            extensionId: chrome.runtime.id
          });
          return;
        }

        let cookies = [];
        if (sendCookies) {
          cookies = await collectSessionCookies({
            pageUrl,
            targetUrl,
            referer,
            storeId,
            capturedCookieHeader
          });
        }

        const requestedThreads = sanitizeThreads(threads);
        const nativePayload = {
          action: "download",
          mode: mode || "extractor",
          targetUrl,
          streamRole: streamRole || "",
          variantResolution: variantResolution || "",
          pageUrl: pageUrl || "",
          titleHint: titleHint || "",
          referer: referer || "",
          origin: origin || "",
          userAgent: userAgent || navigator.userAgent || "",
          quality: quality || "best",
          threads: requestedThreads,
          sendCookies: Boolean(sendCookies),
          cookies
        };
        if (typeof downloadDir === "string" && downloadDir.trim()) {
          nativePayload.download_dir = downloadDir.trim();
        }
        if (typeof openFolderOnFinish === "boolean") {
          nativePayload.open_folder_on_finish = openFolderOnFinish;
        }

        const cleanTitle = String(titleHint || targetUrl || t("Video")).replace(/\s+/g, " ").trim().slice(0, 200);
        const { queueEnabled } = await readQueueSettings();

        if (!queueEnabled) {
          const result = await sendToNativeHost(nativePayload);
          if (result && result.ok) {
            const launchedJobId = result.job_id || result.jobId;
            if (launchedJobId && !result.dryRun) {
              await trackActiveDownloadJob({
                jobId: launchedJobId,
                title: cleanTitle,
                downloadDir: result.downloadDir || (typeof downloadDir === "string" ? downloadDir.trim() : "")
              });
            }
          } else {
            notifyDownloadToast({
              title: t("Download Failed"),
              message: formatJobErrorReason(result && result.error)
            });
          }
          safeSendResponse(sendResponse, result);
          return;
        }

        const outcome = await withQueueLock(async () => {
          const settings = await readQueueSettings();
          const dispatchThreads = sanitizeThreads(
            threads !== undefined ? requestedThreads : settings.threads
          );
          if (!settings.queueEnabled) {
            nativePayload.threads = dispatchThreads;
            const result = await sendToNativeHost(nativePayload);
            if (result && result.ok) {
              const launchedJobId = result.job_id || result.jobId;
              if (launchedJobId && !result.dryRun) {
                await trackActiveDownloadJob({
                  jobId: launchedJobId,
                  title: cleanTitle,
                  downloadDir: result.downloadDir || (typeof downloadDir === "string" ? downloadDir.trim() : "")
                });
              }
            } else {
              notifyDownloadToast({
                title: t("Download Failed"),
                message: formatJobErrorReason(result && result.error)
              });
            }
            return result;
          }

          let liveJobsSnapshot = null;
          let activeCount = 0;
          try {
            const liveRes = await sendToNativeHost({ action: "get_jobs" });
            if (liveRes && liveRes.ok && Array.isArray(liveRes.jobs)) {
              liveJobsSnapshot = liveRes.jobs;
              activeCount = await getLiveActiveJobCount(liveJobsSnapshot);
            } else {
              activeCount = await getLiveActiveJobCount(null);
            }
          } catch {
            activeCount = await getLiveActiveJobCount(null);
          }
          const isPausedOfflineState = isNavigatorOffline() || hasPausedOfflineInList(liveJobsSnapshot);

          if (!isPausedOfflineState && activeCount < settings.queueMaxConcurrent) {
            nativePayload.threads = dispatchThreads;
            const result = await sendToNativeHost(nativePayload);
            if (result && result.ok) {
              const launchedJobId = result.job_id || result.jobId;
              if (launchedJobId && !result.dryRun) {
                await trackActiveDownloadJob({
                  jobId: launchedJobId,
                  title: cleanTitle,
                  downloadDir: result.downloadDir || (typeof downloadDir === "string" ? downloadDir.trim() : "")
                });
              }
            } else {
              notifyDownloadToast({
                title: t("Download Failed"),
                message: formatJobErrorReason(result && result.error)
              });
            }
            return { ...result, effectiveThreads: dispatchThreads };
          }

          const queue = await readQueuedJobs();
          const entry = {
            queueId: `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            queuedAt: Date.now(),
            titleHint: cleanTitle,
            quality: nativePayload.quality,
            requestedThreads,
            downloadDir: typeof downloadDir === "string" ? downloadDir.trim() : "",
            targetUrl: targetUrl || "",
            payload: nativePayload
          };
          queue.push(entry);
          await writeQueuedJobs(queue);

          syncJobPollAlarm(true);
          scheduleJobPoll(JOB_POLL_INTERVAL_MS);

          const queuedJobs = sanitizeQueuedJobsForUI(queue);
          broadcastQueueUpdated({
            queueEnabled: settings.queueEnabled,
            queueMaxConcurrent: settings.queueMaxConcurrent,
            queuedJobs
          });

          return {
            ok: true,
            queued: true,
            queueId: entry.queueId,
            position: queue.length,
            queuedJobs
          };
        });

        safeSendResponse(sendResponse, outcome);
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        notifyDownloadToast({
          title: t("Download Failed"),
          message: errMsg
        });
        safeSendResponse(sendResponse, {
          ok: false,
          error: errMsg,
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "OPEN_FOLDER") {
    (async () => {
      await langReady;
      try {
        const payload = { action: "open_folder" };
        if (typeof message.downloadDir === "string" && message.downloadDir.trim()) {
          payload.download_dir = message.downloadDir.trim();
        }
        const rawFinal = message.finalPath || message.final_path;
        if (typeof rawFinal === "string" && rawFinal.trim()) {
          payload.final_path = rawFinal.trim();
        }
        const result = await sendToNativeHost(payload);
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "PICK_FOLDER") {
    (async () => {
      await langReady;
      try {
        const result = await sendToNativeHost({
          action: "pick_folder",
          ui_lang: getActiveChineseLocale() || "en"
        });
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "UPDATE_SETTINGS") {
    (async () => {
      await langReady;
      try {
        if (message.resetAll === true) {
          const result = await sendToNativeHost({ action: "reset_config" });
          safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
          return;
        }
        const payload = { action: "update_settings" };
        if (message.resetDownloadDir === true) {
          payload.resetDownloadDir = true;
        } else if (typeof message.downloadDir === "string" && message.downloadDir.trim()) {
          payload.downloadDir = message.downloadDir.trim();
        }
        if (typeof message.openFolderOnFinish === "boolean") {
          payload.openFolderOnFinish = message.openFolderOnFinish;
        }
        if (message.threads !== undefined || message.concurrent_fragments !== undefined) {
          const sanitized = sanitizeThreads(
            message.threads !== undefined ? message.threads : message.concurrent_fragments
          );
          payload.threads = sanitized;
          payload.concurrent_fragments = sanitized;
        }
        const result = await sendToNativeHost(payload);
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "GET_TOOLS_STATUS" || message.type === "get_tools_status") {
    (async () => {
      await langReady;
      try {
        const result = await sendToNativeHost({ action: "get_tools_status" });
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "UPDATE_TOOLS" || message.type === "update_tools") {
    (async () => {
      await langReady;
      try {
        const result = await sendToNativeHost({ action: "update_tools" });
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "GET_JOBS") {
    (async () => {
      await langReady;
      try {
        const res = await sendToNativeHost({ action: "get_jobs" });
        let queuedJobs = [];
        if (res && res.ok && Array.isArray(res.jobs)) {
          const processed = await processPolledJobs(res.jobs);
          queuedJobs = processed.queuedJobs;
          if (processed.activeCount > 0 || processed.pausedOfflineCount > 0 || processed.queuedCount > 0 || (await readQueuedJobs()).length > 0) {
            syncJobPollAlarm(true);
            if (jobPollTimer === null && !jobPollInFlight) {
              const nextDelay =
                processed.activeCount === 0 && (processed.pausedOfflineCount > 0 || isNavigatorOffline())
                  ? OFFLINE_POLL_INTERVAL_MS
                  : JOB_POLL_INTERVAL_MS;
              scheduleJobPoll(nextDelay);
            }
          } else {
            stopJobPolling();
          }
        } else {
          queuedJobs = sanitizeQueuedJobsForUI(await readQueuedJobs());
        }
        safeSendResponse(sendResponse, { ...res, queuedJobs, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          jobs: [],
          queuedJobs: [],
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "GET_QUEUE_STATE") {
    (async () => {
      await langReady;
      try {
        const { queueEnabled, queueMaxConcurrent, threads } = await readQueueSettings();
        const queue = await readQueuedJobs();
        safeSendResponse(sendResponse, {
          ok: true,
          queueEnabled,
          queueMaxConcurrent,
          threads,
          queuedJobs: sanitizeQueuedJobsForUI(queue),
          extensionId: chrome.runtime.id
        });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          queueEnabled: false,
          queueMaxConcurrent: 2,
          threads: 8,
          queuedJobs: [],
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "CANCEL_QUEUED_JOB") {
    (async () => {
      await langReady;
      const queueId = String(message.queueId || message.queue_id || "").trim();
      try {
        const outcome = await withQueueLock(async () => {
          const { queueEnabled, queueMaxConcurrent, threads } = await readQueueSettings();
          const queue = await readQueuedJobs();
          const nextQueue = queue.filter((item) => item && item.queueId !== queueId);
          const removed = nextQueue.length !== queue.length;
          if (removed) {
            await writeQueuedJobs(nextQueue);
          }
          const queuedJobs = sanitizeQueuedJobsForUI(nextQueue);
          broadcastQueueUpdated({ queueEnabled, queueMaxConcurrent, threads, queuedJobs });
          return { ok: true, removed, queuedJobs };
        });
        safeSendResponse(sendResponse, { ...outcome, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "UPDATE_QUEUE_SETTINGS") {
    (async () => {
      await langReady;
      try {
        const outcome = await withQueueLock(async () => {
          const prev = await readQueueSettings();
          const hasEnabled = typeof message.queueEnabled === "boolean";
          const hasMax = message.queueMaxConcurrent !== undefined;
          const hasThreads = message.threads !== undefined;
          const hasPreQueue = Object.prototype.hasOwnProperty.call(message, "preQueueThreads");
          const next = await writeQueueSettings({
            queueEnabled: hasEnabled ? message.queueEnabled : prev.queueEnabled,
            queueMaxConcurrent: hasMax ? message.queueMaxConcurrent : prev.queueMaxConcurrent,
            threads: hasThreads ? message.threads : prev.threads,
            preQueueThreads: hasPreQueue ? message.preQueueThreads : undefined
          });

          let dispatchedCount = 0;
          let remainingQueue = await readQueuedJobs();

          if (prev.queueEnabled && !next.queueEnabled && remainingQueue.length > 0) {
            const flushed = await dispatchQueuedJobsLocked({ flushAll: true });
            dispatchedCount = flushed.dispatchedCount;
            remainingQueue = flushed.remainingQueue;
          } else if (next.queueEnabled && remainingQueue.length > 0 && next.queueMaxConcurrent > prev.queueMaxConcurrent) {
            const dispatched = await dispatchQueuedJobsLocked();
            dispatchedCount = dispatched.dispatchedCount;
            remainingQueue = dispatched.remainingQueue;
          }

          const queuedJobs = sanitizeQueuedJobsForUI(remainingQueue);
          broadcastQueueUpdated({
            queueEnabled: next.queueEnabled,
            queueMaxConcurrent: next.queueMaxConcurrent,
            threads: next.threads,
            queuedJobs
          });

          return {
            ok: true,
            queueEnabled: next.queueEnabled,
            queueMaxConcurrent: next.queueMaxConcurrent,
            threads: next.threads,
            dispatchedCount,
            queuedJobs
          };
        });
        safeSendResponse(sendResponse, { ...outcome, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "CANCEL_JOB") {
    (async () => {
      await langReady;
      const jobId = String(message.jobId || message.job_id || "").trim();
      const fallbackTitle = String(message.title || "").trim();
      if (jobId) {
        cancelledJobIds.add(jobId);
      }
      try {
        const res = await sendToNativeHost({ action: "cancel_job", job_id: jobId });
        if (res && res.ok) {
          const cancelTitle = String(res.title || fallbackTitle || t("Download was cancelled.")).trim() || t("Download was cancelled.");
          notifyDownloadToast({
            title: t("Download Cancelled"),
            message: cancelTitle,
            openFolderDir: null
          });
        } else if (jobId) {
          cancelledJobIds.delete(jobId);
        }
        scheduleJobPoll(30);
        safeSendResponse(sendResponse, { ...res, extensionId: chrome.runtime.id });
      } catch (err) {
        if (jobId) {
          cancelledJobIds.delete(jobId);
        }
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "RESUME_JOB") {
    (async () => {
      await langReady;
      const jobId = String(message.jobId || message.job_id || "").trim();
      try {
        const { threads } = await readQueueSettings();
        const res = await sendToNativeHost({
          action: "resume_job",
          jobId,
          threads: sanitizeThreads(threads)
        });
        if (res && res.ok) {
          await trackActiveDownloadJob({
            jobId,
            title: res.title || message.title || t("Video"),
            downloadDir: res.downloadDir || ""
          });
          syncJobPollAlarm(true);
          scheduleJobPoll(100);
        }
        safeSendResponse(sendResponse, { ...res, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "DISMISS_JOB") {
    (async () => {
      await langReady;
      const jobId = String(message.jobId || message.job_id || "").trim();
      try {
        if (jobId) {
          cancelledJobIds.delete(jobId);
          await withSessionLock(async () => {
            const stored = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
            const activeJobs =
              stored && stored[ACTIVE_JOBS_STORAGE_KEY] && typeof stored[ACTIVE_JOBS_STORAGE_KEY] === "object"
                ? { ...stored[ACTIVE_JOBS_STORAGE_KEY] }
                : null;
            if (activeJobs && Object.prototype.hasOwnProperty.call(activeJobs, jobId)) {
              delete activeJobs[jobId];
              await chrome.storage.session.set({ [ACTIVE_JOBS_STORAGE_KEY]: activeJobs });
            }
          });
        }
        const res = await sendToNativeHost({ action: "dismiss_job", job_id: jobId });
        safeSendResponse(sendResponse, { ...res, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "SELF_UPDATE") {
    (async () => {
      await langReady;
      try {
        const queuedJobs = await readQueuedJobs();
        const jobsRes = await sendToNativeHost({ action: "get_jobs" });
        const jobsList = jobsRes && jobsRes.ok && Array.isArray(jobsRes.jobs) ? jobsRes.jobs : [];
        const activeCount = await getLiveActiveJobCount(jobsList);
        const pausedOffline = hasPausedOfflineInList(jobsList);
        if (queuedJobs.length > 0 || activeCount > 0 || pausedOffline) {
          safeSendResponse(sendResponse, {
            ok: false,
            error: t("Cannot update while downloads are active, paused, or queued. Wait for them to finish or cancel them first."),
            extensionId: chrome.runtime.id
          });
          return;
        }
        const zipUrl = String(message.zipUrl || message.zip_url || "").trim();
        const res = await sendToNativeHost({ action: "self_update", zip_url: zipUrl });
        safeSendResponse(sendResponse, { ...res, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "PING_HOST") {
    (async () => {
      await langReady;
      try {
        const result = await sendToNativeHost({ action: "ping" });
        safeSendResponse(sendResponse, { ...result, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  return false;
});
