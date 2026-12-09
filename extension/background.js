import { IS_CWS_BUILD, CWS_YOUTUBE_POLICY_NOTICE, isYouTubeDomainUrl } from "./config.js";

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
const NOTIF_FOLDERS_STORAGE_KEY = "notifDownloadDirs";
const JOB_POLL_INTERVAL_MS = 800;
const JOB_POLL_ALARM_NAME = "mydvid_job_poll";
const ACTIVE_JOB_STATUSES = new Set(["starting", "downloading", "merging"]);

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

async function refreshBadge(tabId, tabData, tabUrl) {
  try {
    if (activeDownloadBadgeText) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#10b981" });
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
  const list = Array.isArray(jobs) ? jobs : [];
  const activeJobs = list.filter((j) =>
    ACTIVE_JOB_STATUSES.has(String((j && j.status) || "").toLowerCase())
  );

  if (activeJobs.length > 0) {
    let badgeText;
    if (activeJobs.length === 1) {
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
    if (badgeText !== lastAppliedBadgeText) {
      lastAppliedBadgeText = badgeText;
      try {
        await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
        await chrome.action.setBadgeText({ text: badgeText });
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
          if (typeof tab.id !== "number") continue;
          chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#10b981" }).catch(() => {});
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
  try {
    return await chrome.cookies.getAll(details);
  } catch {
    return [];
  }
}

async function collectSessionCookies({ pageUrl, targetUrl, referer, storeId, capturedCookieHeader }) {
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
        resolve(response || { ok: false, error: "Empty response from Native Host." });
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
      pending.resolve({ ok: false, portDisconnected: true, error: "Native polling port closed." });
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
      pending.resolve(msg || { ok: false, error: "Empty response from Native Host." });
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
        pending.resolve({ ok: false, portDisconnected: true, error: "Native polling port disconnected." });
      }
    }
  });
  pollNativePort = port;
  return port;
}

async function sendPollNativeRequest(payload) {
  const portRes = await new Promise((resolve) => {
    try {
      const port = ensurePollNativePort();
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = pollPendingQueue.indexOf(entry);
          if (idx >= 0) pollPendingQueue.splice(idx, 1);
          disconnectPollNativePort();
          resolve({ ok: false, portDisconnected: true, error: "Native polling port timed out." });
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
        title: title || "MyDvid Local Downloader",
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

function broadcastJobsUpdated(jobs) {
  try {
    const res = chrome.runtime.sendMessage({ type: "JOBS_UPDATED", jobs });
    if (res && typeof res.catch === "function") {
      res.catch(() => {});
    }
  } catch {
    // Popup closed
  }
}

async function processPolledJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const notificationsToFire = [];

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
            title: String(job.title || "Video").trim().slice(0, 260),
            downloadDir: String(job.download_dir || "").trim(),
            startedAt: Date.now()
          };
        } else if (job.title) {
          currentJobs[jid].title = String(job.title).trim().slice(0, 260);
        }
      } else if (status === "completed") {
        if (currentJobs[jid]) {
          const tracked = currentJobs[jid];
          delete currentJobs[jid];
          const doneTitle = String(job.title || tracked.title || "Video download").trim();
          const folderDir =
            job.download_dir ||
            dirnameFromWindowsPath(job.final_path) ||
            tracked.downloadDir ||
            "";
          notificationsToFire.push({
            title: "Download Complete",
            message: doneTitle,
            openFolderDir: folderDir,
            finalPath: String(job.final_path || "").trim()
          });
        }
      } else if (status === "failed") {
        if (currentJobs[jid]) {
          delete currentJobs[jid];
          if (!cancelledJobIds.has(jid)) {
            const errReason = String(job.error || "Download failed or was interrupted.").trim();
            notificationsToFire.push({
              title: "Download Failed",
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

    await chrome.storage.session.set({ [ACTIVE_JOBS_STORAGE_KEY]: currentJobs });
  });

  for (const item of notificationsToFire) {
    notifyDownloadToast(item);
  }

  await applyDownloadProgressBadge(list);
  broadcastJobsUpdated(list);

  const activeCount = list.filter((j) =>
    ACTIVE_JOB_STATUSES.has(String((j && j.status) || "").toLowerCase())
  ).length;
  return activeCount;
}

async function trackActiveDownloadJob({ jobId, title, downloadDir }) {
  if (!jobId) return;
  await withSessionLock(async () => {
    const stored = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
    const activeJobs =
      stored && stored[ACTIVE_JOBS_STORAGE_KEY] && typeof stored[ACTIVE_JOBS_STORAGE_KEY] === "object"
        ? { ...stored[ACTIVE_JOBS_STORAGE_KEY] }
        : {};
    activeJobs[jobId] = {
      jobId,
      title: String(title || "Video").trim().slice(0, 260),
      downloadDir: String(downloadDir || "").trim(),
      startedAt: Date.now()
    };
    await chrome.storage.session.set({ [ACTIVE_JOBS_STORAGE_KEY]: activeJobs });
  });
  syncJobPollAlarm(true);
  scheduleJobPoll(50);
}

async function pollActiveDownloadJobs() {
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
    const activeCount = await processPolledJobs(res.jobs);

    if (activeCount > 0) {
      syncJobPollAlarm(true);
      scheduleJobPoll(JOB_POLL_INTERVAL_MS);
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

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (!notificationId || !notificationId.startsWith("mydvid_done_")) {
      return;
    }
    (async () => {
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
    }
  });
}

// Resume polling automatically if the MV3 Service Worker wakes up while jobs are active
(async () => {
  try {
    const stored = await chrome.storage.session.get(ACTIVE_JOBS_STORAGE_KEY);
    const active = stored && stored[ACTIVE_JOBS_STORAGE_KEY];
    if (active && typeof active === "object" && Object.keys(active).length > 0) {
      syncJobPollAlarm(true);
      scheduleJobPoll(600);
    }
  } catch {
    // Session storage unavailable
  }
})();

// ---------------------------------------------------------------------------
// Popup <-> Service Worker RPC Handler
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "GET_TAB_STATE") {
    const { tabId, pageUrl } = message;
    (async () => {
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
            storePolicyNotice: CWS_YOUTUBE_POLICY_NOTICE,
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
            error: CWS_YOUTUBE_POLICY_NOTICE,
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

  if (message.type === "TRIGGER_DOWNLOAD") {
    (async () => {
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
            error: CWS_YOUTUBE_POLICY_NOTICE,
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
          threads: threads === undefined ? 8 : threads,
          sendCookies: Boolean(sendCookies),
          cookies
        };
        if (typeof downloadDir === "string" && downloadDir.trim()) {
          nativePayload.download_dir = downloadDir.trim();
        }
        if (typeof openFolderOnFinish === "boolean") {
          nativePayload.open_folder_on_finish = openFolderOnFinish;
        }

        const result = await sendToNativeHost(nativePayload);
        const cleanTitle = String(titleHint || targetUrl || "Video").replace(/\s+/g, " ").trim().slice(0, 200);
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
            title: "Download Failed",
            message: (result && result.error) || "Failed to launch local download job."
          });
        }
        safeSendResponse(sendResponse, result);
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        notifyDownloadToast({
          title: "Download Failed",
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
      try {
        const result = await sendToNativeHost({ action: "pick_folder" });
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
      try {
        const payload = { action: "update_settings" };
        if (message.resetDownloadDir === true) {
          payload.resetDownloadDir = true;
        } else if (typeof message.downloadDir === "string" && message.downloadDir.trim()) {
          payload.downloadDir = message.downloadDir.trim();
        }
        if (typeof message.openFolderOnFinish === "boolean") {
          payload.openFolderOnFinish = message.openFolderOnFinish;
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
      try {
        const res = await sendToNativeHost({ action: "get_jobs" });
        if (res && res.ok && Array.isArray(res.jobs)) {
          const activeCount = await processPolledJobs(res.jobs);
          if (activeCount > 0) {
            syncJobPollAlarm(true);
            if (jobPollTimer === null && !jobPollInFlight) {
              scheduleJobPoll(JOB_POLL_INTERVAL_MS);
            }
          } else {
            stopJobPolling();
          }
        }
        safeSendResponse(sendResponse, { ...res, extensionId: chrome.runtime.id });
      } catch (err) {
        safeSendResponse(sendResponse, {
          ok: false,
          jobs: [],
          error: err && err.message ? err.message : String(err),
          extensionId: chrome.runtime.id
        });
      }
    })();
    return true;
  }

  if (message.type === "CANCEL_JOB") {
    (async () => {
      const jobId = String(message.jobId || message.job_id || "").trim();
      const fallbackTitle = String(message.title || "").trim();
      if (jobId) {
        cancelledJobIds.add(jobId);
      }
      try {
        const res = await sendToNativeHost({ action: "cancel_job", job_id: jobId });
        if (res && res.ok) {
          const cancelTitle = String(res.title || fallbackTitle || "Download was cancelled.").trim() || "Download was cancelled.";
          notifyDownloadToast({
            title: "Download Cancelled",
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

  if (message.type === "DISMISS_JOB") {
    (async () => {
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
      try {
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
