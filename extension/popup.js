import { IS_CWS_BUILD, CWS_YOUTUBE_POLICY_NOTICE, isYouTubeDomainUrl } from "./config.js";
import { t, applyI18n, getLanguagePreference, loadLanguagePreference, saveLanguagePreference } from "./i18n.js";

// Configurable URL opened by the "Download Companion App" onboarding button.
// Change this constant if hosting your Companion App release zip on a custom URL.
const COMPANION_DOWNLOAD_URL = "https://github.com/eumr04/MyDvid-Local-Downloader/releases/latest";
const GITHUB_UPDATE_REPO = "eumr04/MyDvid-Local-Downloader";
const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_UPDATE_REPO}/releases/latest`;
const GITHUB_RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${GITHUB_UPDATE_REPO}/main/extension/manifest.json`;
const GITHUB_MAIN_ZIP_URL = `https://github.com/${GITHUB_UPDATE_REPO}/archive/refs/heads/main.zip`;

const SETTINGS_STORAGE_KEY = "mydvidSettings";
const LAST_UPDATE_CHECK_STORAGE_KEY = "mydvid_last_update_check_ts";
const UPDATE_CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const PROBE_CACHE_PREFIX = "probe_cache_";
const PROBE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_DOWNLOAD_DIR_LABEL = "%USERPROFILE%\\Downloads\\Videos";
const QUEUE_RECOMMENDED_THREADS = { 1: 8, 2: 8, 3: 5, 4: 4, 5: 3 };
const QUEUE_LIMIT_OPTIONS = [
  { value: 1, label: "1 at a time" },
  { value: 2, label: "2 parallel" },
  { value: 3, label: "3 parallel" },
  { value: 4, label: "4 parallel" },
  { value: 5, label: "5 parallel" }
];
const DEFAULT_SETTINGS = {
  downloadDir: "",
  openFolderOnFinish: true,
  defaultQuality: "best",
  threads: 8,
  sendCookies: true,
  queueEnabled: false,
  queueMaxConcurrent: 2,
  preQueueThreads: null
};

/**
 * MyDvid Local Downloader — Popup Controller (popup.js)
 *
 * Guarantees:
 * 1. Keeps the main popup compact and focused on Page Extractor, Detected Streams, and a quick
 *    Quality selector, organizing advanced preferences inside the Settings Gear (⚙) drawer.
 * 2. Persists preferences in chrome.storage.local and syncs download_dir + open_folder_on_finish
 *    with native_host/config.json (plus passes them per-job in TRIGGER_DOWNLOAD).
 * 3. Shows the "Companion App Required" onboarding card whenever com.mydvid.host is unreachable,
 *    and keeps it completely hidden (display: none) when connected — with live Retry Connection.
 * 4. Respects IS_CWS_BUILD dual-track policy and preserves HLS MASTER + HLS VARIANT coexistence.
 */

const els = {
  hostStatusDot: document.getElementById("hostStatusDot"),
  openFolderBtn: document.getElementById("openFolderBtn"),
  settingsToggleBtn: document.getElementById("settingsToggleBtn"),
  clearStreamsBtn: document.getElementById("clearStreamsBtn"),
  settingsPanel: document.getElementById("settingsPanel"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  languageSelect: document.getElementById("languageSelect"),
  downloadDirDisplay: document.getElementById("downloadDirDisplay"),
  browseFolderBtn: document.getElementById("browseFolderBtn"),
  resetFolderBtn: document.getElementById("resetFolderBtn"),
  openFolderOnFinishCheckbox: document.getElementById("openFolderOnFinishCheckbox"),
  defaultQualitySelect: document.getElementById("defaultQualitySelect"),
  threadsInput: document.getElementById("threadsInput"),
  threadsConnectionNote: document.getElementById("threadsConnectionNote"),
  sendCookiesCheckbox: document.getElementById("sendCookiesCheckbox"),
  queueEnabledToggle: document.getElementById("queueEnabledToggle"),
  queueSettingsRow: document.getElementById("queueSettingsRow"),
  queueMaxConcurrentSelect: document.getElementById("queueMaxConcurrentSelect"),
  queueThreadCapCaption: document.getElementById("queueThreadCapCaption"),
  settingsInfoTooltip: document.getElementById("settingsInfoTooltip"),
  ytDlpStatusDot: document.getElementById("ytDlpStatusDot"),
  ytDlpVersionPill: document.getElementById("ytDlpVersionPill"),
  ffmpegStatusDot: document.getElementById("ffmpegStatusDot"),
  ffmpegVersionPill: document.getElementById("ffmpegVersionPill"),
  denoStatusDot: document.getElementById("denoStatusDot"),
  denoVersionPill: document.getElementById("denoVersionPill"),
  updateToolsBtn: document.getElementById("updateToolsBtn"),
  updateToolsBtnText: document.getElementById("updateToolsBtnText"),
  toolsStatusText: document.getElementById("toolsStatusText"),
  extVersionPill: document.getElementById("extVersionPill"),
  extUpdateStatusText: document.getElementById("extUpdateStatusText"),
  checkExtUpdateBtn: document.getElementById("checkExtUpdateBtn"),
  checkExtUpdateBtnText: document.getElementById("checkExtUpdateBtnText"),
  controlsBar: document.getElementById("controlsBar"),
  qualityDropdown: document.getElementById("qualityDropdown"),
  qualitySelectBtn: document.getElementById("qualitySelectBtn"),
  qualitySelectLabel: document.getElementById("qualitySelectLabel"),
  qualityMenu: document.getElementById("qualityMenu"),
  probeQualitiesBtn: document.getElementById("probeQualitiesBtn"),
  onboardingSection: document.getElementById("onboardingSection"),
  downloadCompanionBtn: document.getElementById("downloadCompanionBtn"),
  retryConnectionBtn: document.getElementById("retryConnectionBtn"),
  retryConnectionBtnText: document.getElementById("retryConnectionBtnText"),
  downloaderView: document.getElementById("downloaderView"),
  queueControlBar: document.getElementById("queueControlBar"),
  queueStatusBadge: document.getElementById("queueStatusBadge"),
  queueThreadPill: document.getElementById("queueThreadPill"),
  queueLimitDropdown: document.getElementById("queueLimitDropdown"),
  queueLimitSelectBtn: document.getElementById("queueLimitSelectBtn"),
  queueLimitSelectLabel: document.getElementById("queueLimitSelectLabel"),
  queueLimitMenu: document.getElementById("queueLimitMenu"),
  activeDownloadsSection: document.getElementById("activeDownloadsSection"),
  activeDownloadsCount: document.getElementById("activeDownloadsCount"),
  activeDownloadsList: document.getElementById("activeDownloadsList"),
  extractorSection: document.getElementById("extractorSection"),
  platformBadge: document.getElementById("platformBadge"),
  pageHostLabel: document.getElementById("pageHostLabel"),
  pageTitleLabel: document.getElementById("pageTitleLabel"),
  policyNotice: document.getElementById("policyNotice"),
  feedWarning: document.getElementById("feedWarning"),
  downloadPageBtn: document.getElementById("downloadPageBtn"),
  downloadPageBtnText: document.getElementById("downloadPageBtnText"),
  streamsSection: document.getElementById("streamsSection"),
  streamsHeadingText: document.getElementById("streamsHeadingText"),
  streamCountBadge: document.getElementById("streamCountBadge"),
  streamsList: document.getElementById("streamsList"),
  unsupportedSection: document.getElementById("unsupportedSection"),
  statusBanner: document.getElementById("statusBanner")
};

let activeTab = null;
let resolvedPageUrl = null;
let currentStreams = [];
let isExtractorPrimary = false;
let isHostConnected = true;
let settingsOpen = false;
let userSettings = { ...DEFAULT_SETTINGS };
let hasStoredSettings = false;
let userChangedQuality = false;
let qualityOptions = [];
let selectedQualityValue = DEFAULT_SETTINGS.defaultQuality;
let qualityMenuOpen = false;
let qualityActiveIndex = -1;
let isProbing = false;
let resolvedHostDownloadDir = "";
let tabResolvedFromCache = false;
let activeProbeSeq = 0;
let lastPolledJobs = [];
let currentQueuedJobs = [];
let queueLimitMenuOpen = false;
let queueLimitActiveIndex = 1;

function formatRelativeAge(ts) {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return t("just now");
  if (sec < 60) return t("{sec}s ago", { sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t("{min}m ago", { min });
  return t("{h}h ago", { h: Math.floor(min / 60) });
}

function showStatus(text, kind = "info") {
  els.statusBanner.hidden = false;
  els.statusBanner.className = `status-banner ${kind}`;
  els.statusBanner.textContent = t(text);
}

function hideStatus() {
  els.statusBanner.hidden = true;
  els.statusBanner.textContent = "";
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

function sanitizeDefaultQuality(val) {
  const allowed = new Set(["best", "1080p", "720p", "480p", "mp3"]);
  return allowed.has(val) ? val : "best";
}

async function loadStoredSettings() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const saved = stored && stored[SETTINGS_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      hasStoredSettings = true;
      userSettings = {
        downloadDir: typeof saved.downloadDir === "string" ? saved.downloadDir : "",
        openFolderOnFinish:
          typeof saved.openFolderOnFinish === "boolean"
            ? saved.openFolderOnFinish
            : DEFAULT_SETTINGS.openFolderOnFinish,
        defaultQuality: sanitizeDefaultQuality(saved.defaultQuality),
        threads: sanitizeThreads(saved.threads),
        sendCookies:
          typeof saved.sendCookies === "boolean"
            ? saved.sendCookies
            : DEFAULT_SETTINGS.sendCookies,
        queueEnabled:
          typeof saved.queueEnabled === "boolean"
            ? saved.queueEnabled
            : DEFAULT_SETTINGS.queueEnabled,
        queueMaxConcurrent: sanitizeQueueMaxConcurrent(saved.queueMaxConcurrent),
        preQueueThreads:
          saved.preQueueThreads !== null && saved.preQueueThreads !== undefined
            ? sanitizeThreads(saved.preQueueThreads)
            : null
      };
    } else {
      hasStoredSettings = false;
      userSettings = { ...DEFAULT_SETTINGS };
    }
  } catch {
    hasStoredSettings = false;
    userSettings = { ...DEFAULT_SETTINGS };
  }
  renderSettingsControls();
}

async function saveStoredSettings() {
  hasStoredSettings = true;
  try {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: { ...userSettings } });
  } catch {
    // ignore storage errors
  }
}

function updateFolderDisplay(pathStr) {
  const candidate =
    (pathStr && pathStr.trim()) ||
    (resolvedHostDownloadDir && resolvedHostDownloadDir.trim()) ||
    DEFAULT_DOWNLOAD_DIR_LABEL;
  els.downloadDirDisplay.textContent = candidate;
  els.downloadDirDisplay.title = candidate;
}

function updateThreadsConnectionNote() {
  if (!els.threadsConnectionNote) return;
  const threads = sanitizeThreads(userSettings.threads);
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const queueOn = Boolean(userSettings.queueEnabled);
  const total = queueOn ? maxConc * threads : threads;

  if (queueOn && total > 16) {
    els.threadsConnectionNote.classList.add("is-warning");
    els.threadsConnectionNote.textContent = t(
      "\u26A0 {total} total connections ({maxConc} \u00D7 {threads}) \u2014 higher risk of HTTP 429 rate limits",
      { total, maxConc, threads }
    );
  } else {
    els.threadsConnectionNote.classList.remove("is-warning");
    els.threadsConnectionNote.textContent = t(
      "Total max connections: {total} (safe <= 16)",
      { total }
    );
  }
}

function updateQueueThreadCapCaption() {
  if (!els.queueThreadCapCaption) return;
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const rec = getRecommendedThreadsForQueue(maxConc);
  const actual = sanitizeThreads(userSettings.threads);
  if (actual === rec) {
    els.queueThreadCapCaption.textContent = t(
      "Auto-tuned target: {rec} threads/video (max {maxConn} connections)",
      { rec, maxConn: rec * maxConc }
    );
  } else {
    els.queueThreadCapCaption.textContent = t(
      "Recommended: {rec} threads/video \u00B7 Using manual override ({actual}T)",
      { rec, actual }
    );
  }
}

function renderSettingsControls() {
  if (els.languageSelect) {
    els.languageSelect.value = getLanguagePreference();
  }
  updateFolderDisplay(userSettings.downloadDir);
  els.openFolderOnFinishCheckbox.checked = Boolean(userSettings.openFolderOnFinish);
  els.defaultQualitySelect.value = sanitizeDefaultQuality(userSettings.defaultQuality);
  if (els.threadsInput) {
    els.threadsInput.value = String(sanitizeThreads(userSettings.threads));
  }
  els.sendCookiesCheckbox.checked = Boolean(userSettings.sendCookies);
  const queueOn = Boolean(userSettings.queueEnabled);
  const queueMax = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  if (els.queueEnabledToggle) {
    els.queueEnabledToggle.checked = queueOn;
  }
  if (els.queueSettingsRow) {
    els.queueSettingsRow.hidden = !queueOn;
  }
  if (els.queueMaxConcurrentSelect) {
    els.queueMaxConcurrentSelect.value = String(queueMax);
  }
  updateThreadsConnectionNote();
  updateQueueThreadCapCaption();
  renderQueueControlBar();
}

async function handleLanguageChange() {
  await saveLanguagePreference(els.languageSelect ? els.languageSelect.value : "auto");
  try {
    sessionStorage.setItem("mydvidReopenSettings", settingsOpen ? "1" : "0");
  } catch {
    // ignore sessionStorage errors
  }
  window.location.reload();
}

function setSettingsOpen(open) {
  settingsOpen = Boolean(open) && isHostConnected;
  els.settingsPanel.hidden = !settingsOpen;
  els.settingsToggleBtn.setAttribute("aria-expanded", settingsOpen ? "true" : "false");
  if (settingsOpen) {
    closeQualityMenu();
    closeQueueLimitMenu();
    els.settingsToggleBtn.classList.add("active");
    void loadToolsStatus();
  } else {
    hideInfoTooltip();
    els.settingsToggleBtn.classList.remove("active");
  }
}

/**
 * Switches cleanly between the Companion App onboarding view and the active downloader UI.
 */
function applyHostConnectionUI(connected) {
  isHostConnected = Boolean(connected);

  if (isHostConnected) {
    els.onboardingSection.hidden = true;
    els.onboardingSection.style.display = "none";
    els.openFolderBtn.hidden = false;
    els.settingsToggleBtn.hidden = false;
    els.controlsBar.hidden = false;
    els.downloaderView.hidden = false;
    els.clearStreamsBtn.hidden = !(currentStreams && currentStreams.length > 0);
    renderQueueControlBar();
  } else {
    closeQualityMenu();
    closeQueueLimitMenu();
    setSettingsOpen(false);
    els.openFolderBtn.hidden = true;
    els.settingsToggleBtn.hidden = true;
    els.controlsBar.hidden = true;
    els.downloaderView.hidden = true;
    els.clearStreamsBtn.hidden = true;
    els.onboardingSection.hidden = false;
    els.onboardingSection.style.display = "";
  }
}

function detectPlatformLabel(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    if (isYouTubeDomainUrl(rawUrl)) return "YOUTUBE";
    if (h.includes("instagram.com")) return "INSTAGRAM";
    if (h === "x.com" || h.includes(".x.com") || h.includes("twitter.com")) return "X / TWITTER";
    if (h.includes("tiktok.com")) return "TIKTOK";
    if (h.includes("reddit.com") || h.includes("redd.it")) return "REDDIT";
    if (h.includes("facebook.com") || h.includes("fb.watch")) return "FACEBOOK";
    if (h.includes("twitch.tv")) return "TWITCH";
    return "PAGE EXTRACTOR";
  } catch {
    return "PAGE EXTRACTOR";
  }
}

function formatHeightLabel(h) {
  if (h >= 2160) return t("{h}p 4K (MP4)", { h });
  if (h >= 1440) return t("{h}p QHD (MP4)", { h });
  if (h === 1080) return t("1080p HD (MP4)");
  if (h === 720) return t("720p HD (MP4)");
  return t("{h}p (MP4)", { h });
}

function syncQualityTriggerLabel() {
  const match = qualityOptions.find((o) => o.value === selectedQualityValue);
  const labelText = match ? match.label : t("Auto-Best (Up to 4K MP4)");
  els.qualitySelectLabel.textContent = labelText;
  els.qualitySelectBtn.title = labelText;
}

function syncQualityMenuHighlight() {
  const optionButtons = els.qualityMenu.querySelectorAll(".quality-option");
  optionButtons.forEach((btn, idx) => {
    const isSelected = btn.dataset.value === selectedQualityValue;
    btn.classList.toggle("is-selected", isSelected);
    btn.classList.toggle("is-active", idx === qualityActiveIndex);
    btn.setAttribute("aria-selected", isSelected ? "true" : "false");
    const checkEl = btn.querySelector(".quality-option-check");
    if (checkEl) {
      checkEl.textContent = isSelected ? "\u2713" : "";
    }
  });
}

function setQualityValue(value, { fromUser = false } = {}) {
  const match = qualityOptions.find((o) => o.value === value);
  selectedQualityValue = match ? match.value : "best";
  if (fromUser) {
    userChangedQuality = true;
  }
  const selectedIdx = qualityOptions.findIndex((o) => o.value === selectedQualityValue);
  if (selectedIdx >= 0) {
    qualityActiveIndex = selectedIdx;
  }
  syncQualityTriggerLabel();
  syncQualityMenuHighlight();
}

function openQualityMenu() {
  if (els.qualitySelectBtn.disabled || qualityOptions.length === 0) return;
  closeQueueLimitMenu();
  qualityMenuOpen = true;
  const selectedIdx = qualityOptions.findIndex((o) => o.value === selectedQualityValue);
  qualityActiveIndex = selectedIdx >= 0 ? selectedIdx : 0;
  els.qualityDropdown.classList.add("is-open");
  els.qualityMenu.hidden = false;
  els.qualitySelectBtn.setAttribute("aria-expanded", "true");
  syncQualityMenuHighlight();
  const activeEl = els.qualityMenu.querySelectorAll(".quality-option")[qualityActiveIndex];
  if (activeEl) {
    activeEl.scrollIntoView({ block: "nearest" });
  }
}

function closeQualityMenu({ focusTrigger = false } = {}) {
  if (!qualityMenuOpen && els.qualityMenu.hidden) return;
  qualityMenuOpen = false;
  els.qualityDropdown.classList.remove("is-open");
  els.qualityMenu.hidden = true;
  els.qualitySelectBtn.setAttribute("aria-expanded", "false");
  if (focusTrigger && !els.qualitySelectBtn.disabled) {
    els.qualitySelectBtn.focus();
  }
}

function toggleQualityMenu() {
  if (qualityMenuOpen) {
    closeQualityMenu();
  } else {
    openQualityMenu();
  }
}

function moveQualityActiveIndex(delta) {
  if (qualityOptions.length === 0) return;
  if (qualityActiveIndex < 0 || qualityActiveIndex >= qualityOptions.length) {
    const selectedIdx = qualityOptions.findIndex((o) => o.value === selectedQualityValue);
    qualityActiveIndex = selectedIdx >= 0 ? selectedIdx : 0;
  } else {
    qualityActiveIndex =
      (qualityActiveIndex + delta + qualityOptions.length) % qualityOptions.length;
  }
  syncQualityMenuHighlight();
  const activeEl = els.qualityMenu.querySelectorAll(".quality-option")[qualityActiveIndex];
  if (activeEl) {
    activeEl.scrollIntoView({ block: "nearest" });
  }
}

function renderQualityMenu() {
  els.qualityMenu.innerHTML = "";

  if (isProbing) {
    const header = document.createElement("div");
    header.className = "quality-probing-header";
    header.setAttribute("role", "status");
    const spinner = document.createElement("span");
    spinner.className = "quality-probing-spinner";
    spinner.textContent = "\u21BB";
    const text = document.createElement("span");
    text.textContent = t("Syncing available qualities...");
    header.appendChild(spinner);
    header.appendChild(text);
    els.qualityMenu.appendChild(header);
  }

  const selectedIdx = qualityOptions.findIndex((o) => o.value === selectedQualityValue);
  if (qualityActiveIndex < 0 || qualityActiveIndex >= qualityOptions.length) {
    qualityActiveIndex = selectedIdx >= 0 ? selectedIdx : 0;
  }

  qualityOptions.forEach((item, idx) => {
    const optBtn = document.createElement("button");
    optBtn.type = "button";
    optBtn.className = "quality-option";
    optBtn.setAttribute("role", "option");
    optBtn.dataset.value = item.value;
    const isSelected = item.value === selectedQualityValue;
    if (isSelected) optBtn.classList.add("is-selected");
    if (idx === qualityActiveIndex) optBtn.classList.add("is-active");
    optBtn.setAttribute("aria-selected", isSelected ? "true" : "false");

    const labelSpan = document.createElement("span");
    labelSpan.textContent = item.label;

    const checkSpan = document.createElement("span");
    checkSpan.className = "quality-option-check";
    checkSpan.setAttribute("aria-hidden", "true");
    checkSpan.textContent = isSelected ? "\u2713" : "";

    optBtn.appendChild(labelSpan);
    optBtn.appendChild(checkSpan);

    optBtn.addEventListener("mouseenter", () => {
      qualityActiveIndex = idx;
      syncQualityMenuHighlight();
    });
    optBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      setQualityValue(item.value, { fromUser: true });
      closeQualityMenu({ focusTrigger: true });
    });

    els.qualityMenu.appendChild(optBtn);
  });
}

function setProbingState(probing) {
  const next = Boolean(probing);
  if (isProbing === next) return;
  isProbing = next;
  renderQualityMenu();
}

/**
 * Rebuilds the quick Quality dropdown options cleanly.
 * Uses the user's configured defaultQuality (default "best") if available, otherwise "best".
 */
function populateQualityOptions(heights, { preserveCurrentSelection = false } = {}) {
  const desiredValue = preserveCurrentSelection
    ? selectedQualityValue
    : sanitizeDefaultQuality(userSettings.defaultQuality);

  const cleanHeights = Array.isArray(heights)
    ? Array.from(
        new Set(
          heights
            .map((n) => parseInt(n, 10))
            .filter((n) => Number.isFinite(n) && n >= 144 && n <= 4320)
        )
      ).sort((a, b) => b - a)
    : [];

  const nextOptions = [];
  if (cleanHeights.length > 0) {
    const maxH = cleanHeights[0];
    const maxTag = maxH >= 2160 ? "4K" : `${maxH}p`;
    nextOptions.push({ value: "best", label: t("Auto-Best ({tag} Max)", { tag: maxTag }) });
    for (const h of cleanHeights) {
      nextOptions.push({ value: `${h}p`, label: formatHeightLabel(h) });
    }
  } else {
    nextOptions.push(
      { value: "best", label: t("Auto-Best (Up to 4K MP4)") },
      { value: "1080p", label: t("1080p HD (MP4)") },
      { value: "720p", label: t("720p Compact (MP4)") },
      { value: "480p", label: t("{h}p (MP4)", { h: 480 }) }
    );
  }
  nextOptions.push({ value: "mp3", label: t("Audio Only (M4A/MP3)") });

  qualityOptions = nextOptions;

  const hasDesired = qualityOptions.some((o) => o.value === desiredValue);
  if (hasDesired) {
    selectedQualityValue = desiredValue;
  } else if (preserveCurrentSelection && userChangedQuality && cleanHeights.length > 0) {
    const heightMatch = String(desiredValue || "").trim().match(/^(\d{3,4})p$/i);
    if (heightMatch) {
      const targetHeight = parseInt(heightMatch[1], 10);
      const bestMatch =
        cleanHeights.find((h) => h <= targetHeight) ?? cleanHeights[cleanHeights.length - 1];
      selectedQualityValue = `${bestMatch}p`;
    } else {
      selectedQualityValue = "best";
    }
  } else {
    selectedQualityValue = "best";
  }

  const selectedIdx = qualityOptions.findIndex((o) => o.value === selectedQualityValue);
  qualityActiveIndex = selectedIdx >= 0 ? selectedIdx : 0;
  syncQualityTriggerLabel();
  renderQualityMenu();
}

function isGenericFeedRoot(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    const p = u.pathname.replace(/\/+$/, "") || "/";

    if (h.includes("instagram.com")) {
      return p === "/" || p === "/explore" || p === "/reels";
    }
    if (h === "x.com" || h.includes(".x.com") || h.includes("twitter.com")) {
      return !p.includes("/status/") && !p.includes("/i/broadcasts/");
    }
    if (h.includes("youtube.com")) {
      return p === "/" || p === "/feed/subscriptions" || p === "/feed/trending";
    }
    if (h.includes("facebook.com")) {
      return p === "/" && !u.searchParams.has("v");
    }
    if (h.includes("tiktok.com")) {
      return p === "/" || p === "/foryou" || p === "/following";
    }
    return false;
  } catch {
    return false;
  }
}

async function tryResolveVisiblePermalink(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const patterns = [
          /\/(reel|reels|p|tv)\/[A-Za-z0-9_-]+/,
          /\/[^/]+\/status\/\d+/,
          /\/@[^/]+\/video\/\d+/,
          /\/shorts\/[A-Za-z0-9_-]+/,
          /\/watch\?v=[A-Za-z0-9_-]+/
        ];
        const dialog = document.querySelector('[role="dialog"], article');
        const roots = dialog ? [dialog, document] : [document];
        for (const root of roots) {
          const anchors = root.querySelectorAll("a[href]");
          for (const a of anchors) {
            const rect = a.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
            const href = a.getAttribute("href") || "";
            if (patterns.some((rx) => rx.test(href))) {
              return new URL(href, location.origin).href;
            }
          }
        }
        return null;
      }
    });
    return results && results[0] && results[0].result ? results[0].result : null;
  } catch {
    return null;
  }
}

/**
 * Checks Native Messaging host reachability (`com.mydvid.host`).
 * Syncs authoritative host downloadDir & openFolderOnFinish on connect.
 */
async function pingNativeHost({ fromRetry = false } = {}) {
  if (fromRetry) {
    els.retryConnectionBtn.disabled = true;
    els.retryConnectionBtnText.textContent = t("Checking...");
  }

  try {
    const res = await chrome.runtime.sendMessage({ type: "PING_HOST" });
    if (res && res.ok) {
      els.hostStatusDot.classList.remove("offline");
      els.hostStatusDot.classList.add("online");
      els.hostStatusDot.title = t("Connected to Native Host ({runtime})", {
        runtime: res.jsRuntime || "ready"
      });

      // Sync active download_dir & open_folder_on_finish with host config.json cleanly
      let settingsChanged = false;
      if (typeof res.downloadDir === "string" && res.downloadDir.trim()) {
        resolvedHostDownloadDir = res.downloadDir.trim();
        const isPortableDefault =
          typeof res.rawDownloadDir === "string" &&
          res.rawDownloadDir.trim().toLowerCase() === DEFAULT_DOWNLOAD_DIR_LABEL.toLowerCase();
        const desiredStoredDir = isPortableDefault ? "" : resolvedHostDownloadDir;
        if (userSettings.downloadDir !== desiredStoredDir) {
          userSettings.downloadDir = desiredStoredDir;
          settingsChanged = true;
        }
      }
      if (typeof res.openFolderOnFinish === "boolean") {
        if (!hasStoredSettings && userSettings.openFolderOnFinish !== res.openFolderOnFinish) {
          userSettings.openFolderOnFinish = res.openFolderOnFinish;
          settingsChanged = true;
        } else if (hasStoredSettings && userSettings.openFolderOnFinish !== res.openFolderOnFinish) {
          // Push stored extension preference to host if toggled while host was unreachable
          chrome.runtime
            .sendMessage({
              type: "UPDATE_SETTINGS",
              openFolderOnFinish: userSettings.openFolderOnFinish
            })
            .catch(() => {});
        }
      }
      renderSettingsControls();
      if (settingsChanged) {
        await saveStoredSettings();
      }

      applyHostConnectionUI(true);

      if (fromRetry) {
        await loadActiveTabState({ preserveSelections: true });
        showStatus(t("Connected to MyDvid Companion App!"), "success");
        maybeAutoProbeOnOpen();
      } else {
        hideStatus();
      }
      return true;
    }

    els.hostStatusDot.classList.remove("online");
    els.hostStatusDot.classList.add("offline");
    const extId = (res && res.extensionId) || chrome.runtime.id;
    const reason = t((res && res.error) || "Native host not registered");
    els.hostStatusDot.title = t("Companion App offline — run setup.bat (ID: {extId})", { extId });
    applyHostConnectionUI(false);

    if (fromRetry) {
      showStatus(t("Still not connected: {reason} (Ext ID: {extId})", { reason, extId }), "error");
    } else {
      hideStatus();
    }
    return false;
  } catch (err) {
    els.hostStatusDot.classList.remove("online");
    els.hostStatusDot.classList.add("offline");
    els.hostStatusDot.title = t("Companion App check failed");
    applyHostConnectionUI(false);
    if (fromRetry) {
      showStatus(t("Connection check failed: {msg}", { msg: err.message }), "error");
    }
    return false;
  } finally {
    if (fromRetry) {
      els.retryConnectionBtn.disabled = false;
      els.retryConnectionBtnText.textContent = t("Retry Connection");
    }
  }
}

async function handleOpenDownloadsFolder() {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "OPEN_FOLDER",
      downloadDir: userSettings.downloadDir || ""
    });
    if (res && res.ok) {
      showStatus(t("Opened folder: {path}", { path: res.path }), "info");
    } else {
      showStatus(
        t("Could not open folder: {msg}", { msg: t((res && res.error) || "Host unavailable") }),
        "error"
      );
    }
  } catch (err) {
    showStatus(t("Open folder failed: {msg}", { msg: err.message }), "error");
  }
}

async function handleBrowseDownloadFolder() {
  els.browseFolderBtn.disabled = true;
  const prevLabel = els.browseFolderBtn.textContent;
  els.browseFolderBtn.textContent = t("Choosing...");
  try {
    const res = await chrome.runtime.sendMessage({ type: "PICK_FOLDER" });
    if (res && res.ok && !res.cancelled && res.path) {
      userSettings.downloadDir = res.path;
      updateFolderDisplay(res.path);
      await saveStoredSettings();
      showStatus(t("Download folder updated: {path}", { path: res.path }), "success");
    } else if (res && res.ok && res.cancelled) {
      showStatus(t("Folder selection cancelled."), "info");
    } else {
      showStatus(
        t("Folder picker error: {msg}", { msg: t((res && res.error) || "Host unavailable") }),
        "error"
      );
    }
  } catch (err) {
    showStatus(t("Folder picker error: {msg}", { msg: err.message }), "error");
  } finally {
    els.browseFolderBtn.disabled = false;
    els.browseFolderBtn.textContent = prevLabel;
  }
}

let resetBtnFeedbackTimer = null;

async function handleResetDownloadFolder() {
  els.resetFolderBtn.disabled = true;
  if (resetBtnFeedbackTimer !== null) {
    clearTimeout(resetBtnFeedbackTimer);
    resetBtnFeedbackTimer = null;
  }
  try {
    userSettings = { ...DEFAULT_SETTINGS };
    await saveStoredSettings();
    renderSettingsControls();
    setQualityValue(DEFAULT_SETTINGS.defaultQuality, { fromUser: false });
    await syncQueueSettingsToBackground();

    const res = await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      resetAll: true
    });
    if (res && res.ok) {
      resolvedHostDownloadDir = res.downloadDir || "";
      updateFolderDisplay("");
      els.resetFolderBtn.textContent = t("Reset \u2713");
      resetBtnFeedbackTimer = setTimeout(() => {
        resetBtnFeedbackTimer = null;
        els.resetFolderBtn.textContent = t("Reset");
      }, 1800);
      showStatus(t("Settings reset to defaults"), "success");
      setTimeout(() => {
        if (els.statusBanner.classList.contains("success")) {
          hideStatus();
        }
      }, 2400);
    } else {
      showStatus(
        t("Local settings reset; host reset failed: {msg}", {
          msg: t((res && res.error) || "Host unavailable")
        }),
        "error"
      );
    }
  } catch (err) {
    showStatus(t("Reset error: {msg}", { msg: err.message }), "error");
  } finally {
    els.resetFolderBtn.disabled = false;
  }
}

async function handleOpenFolderOnFinishToggle() {
  userSettings.openFolderOnFinish = Boolean(els.openFolderOnFinishCheckbox.checked);
  await saveStoredSettings();
  try {
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      openFolderOnFinish: userSettings.openFolderOnFinish
    });
  } catch {
    // Preference still saved locally and passed per-job on download
  }
}

async function handleDefaultQualityChange() {
  userSettings.defaultQuality = sanitizeDefaultQuality(els.defaultQualitySelect.value);
  await saveStoredSettings();
  const hasOption = qualityOptions.some((o) => o.value === userSettings.defaultQuality);
  if (hasOption) {
    setQualityValue(userSettings.defaultQuality, { fromUser: false });
  }
}

async function syncThreadsToNativeHost(threads) {
  const sanitized = sanitizeThreads(threads);
  try {
    await chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      threads: sanitized,
      concurrent_fragments: sanitized
    });
  } catch {
    // Preference still saved locally and passed per-job on download
  }
}

function handleThreadsInputLive() {
  if (!els.threadsInput) return;
  const parsed = parseInt(els.threadsInput.value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 16) return;
  userSettings.threads = parsed;
  updateThreadsConnectionNote();
  updateQueueThreadCapCaption();
  renderQueueControlBar();
}

async function handleThreadsChange() {
  if (!els.threadsInput) return;
  const sanitized = sanitizeThreads(els.threadsInput.value);
  userSettings.threads = sanitized;
  els.threadsInput.value = String(sanitized);
  await saveStoredSettings();
  updateThreadsConnectionNote();
  updateQueueThreadCapCaption();
  renderQueueControlBar();
  await syncQueueSettingsToBackground();
  void syncThreadsToNativeHost(sanitized);
}

async function handleSendCookiesToggle() {
  userSettings.sendCookies = Boolean(els.sendCookiesCheckbox.checked);
  await saveStoredSettings();
}

async function syncQueueSettingsToBackground() {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "UPDATE_QUEUE_SETTINGS",
      queueEnabled: Boolean(userSettings.queueEnabled),
      queueMaxConcurrent: sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent),
      threads: sanitizeThreads(userSettings.threads),
      preQueueThreads:
        userSettings.preQueueThreads !== null && userSettings.preQueueThreads !== undefined
          ? sanitizeThreads(userSettings.preQueueThreads)
          : null
    });
    if (res && res.ok) {
      if (Array.isArray(res.queuedJobs)) {
        currentQueuedJobs = res.queuedJobs;
      }
      renderDownloadsAndQueue();
      if (res.dispatchedCount > 0) {
        void fetchActiveJobs();
      }
    }
  } catch {
    // Ignore transient disconnect
  }
}

async function handleQueueEnabledToggle() {
  const prevEnabled = Boolean(userSettings.queueEnabled);
  const nextEnabled = Boolean(els.queueEnabledToggle.checked);
  userSettings.queueEnabled = nextEnabled;

  if (!prevEnabled && nextEnabled) {
    userSettings.preQueueThreads = sanitizeThreads(userSettings.threads);
    userSettings.threads = getRecommendedThreadsForQueue(userSettings.queueMaxConcurrent);
  } else if (prevEnabled && !nextEnabled) {
    const restoredThreads =
      userSettings.preQueueThreads !== null && userSettings.preQueueThreads !== undefined
        ? sanitizeThreads(userSettings.preQueueThreads)
        : DEFAULT_SETTINGS.threads;
    userSettings.threads = restoredThreads;
    userSettings.preQueueThreads = null;
  }

  await saveStoredSettings();
  renderSettingsControls();
  await syncQueueSettingsToBackground();
  if (prevEnabled !== nextEnabled) {
    void syncThreadsToNativeHost(userSettings.threads);
  }
}

async function handleQueueMaxConcurrentChange(nextVal) {
  userSettings.queueMaxConcurrent = sanitizeQueueMaxConcurrent(nextVal);
  userSettings.threads = getRecommendedThreadsForQueue(userSettings.queueMaxConcurrent);
  await saveStoredSettings();
  renderSettingsControls();
  await syncQueueSettingsToBackground();
  void syncThreadsToNativeHost(userSettings.threads);
}

function syncQueueLimitDropdown() {
  if (!els.queueLimitMenu || !els.queueLimitSelectLabel || !els.queueLimitSelectBtn) return;
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const match = QUEUE_LIMIT_OPTIONS.find((o) => o.value === maxConc) || QUEUE_LIMIT_OPTIONS[1];
  els.queueLimitSelectLabel.textContent = t(match.label);
  els.queueLimitSelectBtn.title = t("Max concurrent downloads: {label}", {
    label: t(match.label)
  });

  const optionButtons = els.queueLimitMenu.querySelectorAll(".quality-option");
  optionButtons.forEach((btn, idx) => {
    const isSelected = parseInt(btn.dataset.value, 10) === maxConc;
    btn.classList.toggle("is-selected", isSelected);
    btn.classList.toggle("is-active", idx === queueLimitActiveIndex);
    btn.setAttribute("aria-selected", isSelected ? "true" : "false");
    const checkEl = btn.querySelector(".quality-option-check");
    if (checkEl) {
      checkEl.textContent = isSelected ? "\u2713" : "";
    }
  });
}

function renderQueueLimitMenu() {
  if (!els.queueLimitMenu) return;
  els.queueLimitMenu.innerHTML = "";
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const selectedIdx = QUEUE_LIMIT_OPTIONS.findIndex((o) => o.value === maxConc);
  if (queueLimitActiveIndex < 0 || queueLimitActiveIndex >= QUEUE_LIMIT_OPTIONS.length) {
    queueLimitActiveIndex = selectedIdx >= 0 ? selectedIdx : 1;
  }

  QUEUE_LIMIT_OPTIONS.forEach((item, idx) => {
    const optBtn = document.createElement("button");
    optBtn.type = "button";
    optBtn.className = "quality-option";
    optBtn.setAttribute("role", "option");
    optBtn.dataset.value = String(item.value);
    const isSelected = item.value === maxConc;
    if (isSelected) optBtn.classList.add("is-selected");
    if (idx === queueLimitActiveIndex) optBtn.classList.add("is-active");
    optBtn.setAttribute("aria-selected", isSelected ? "true" : "false");

    const labelSpan = document.createElement("span");
    labelSpan.textContent = t(item.label);

    const checkSpan = document.createElement("span");
    checkSpan.className = "quality-option-check";
    checkSpan.setAttribute("aria-hidden", "true");
    checkSpan.textContent = isSelected ? "\u2713" : "";

    optBtn.appendChild(labelSpan);
    optBtn.appendChild(checkSpan);

    optBtn.addEventListener("mouseenter", () => {
      queueLimitActiveIndex = idx;
      syncQueueLimitDropdown();
    });
    optBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeQueueLimitMenu({ focusTrigger: true });
      void handleQueueMaxConcurrentChange(item.value);
    });

    els.queueLimitMenu.appendChild(optBtn);
  });
  syncQueueLimitDropdown();
}

function openQueueLimitMenu() {
  if (!els.queueLimitSelectBtn || els.queueLimitSelectBtn.disabled) return;
  closeQualityMenu();
  queueLimitMenuOpen = true;
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const selectedIdx = QUEUE_LIMIT_OPTIONS.findIndex((o) => o.value === maxConc);
  queueLimitActiveIndex = selectedIdx >= 0 ? selectedIdx : 1;
  els.queueLimitDropdown.classList.add("is-open");
  els.queueLimitMenu.hidden = false;
  els.queueLimitSelectBtn.setAttribute("aria-expanded", "true");
  syncQueueLimitDropdown();
}

function closeQueueLimitMenu({ focusTrigger = false } = {}) {
  if (!els.queueLimitMenu) return;
  if (!queueLimitMenuOpen && els.queueLimitMenu.hidden) return;
  queueLimitMenuOpen = false;
  els.queueLimitDropdown.classList.remove("is-open");
  els.queueLimitMenu.hidden = true;
  els.queueLimitSelectBtn.setAttribute("aria-expanded", "false");
  if (focusTrigger && !els.queueLimitSelectBtn.disabled) {
    els.queueLimitSelectBtn.focus();
  }
}

function toggleQueueLimitMenu() {
  if (queueLimitMenuOpen) {
    closeQueueLimitMenu();
  } else {
    openQueueLimitMenu();
  }
}

function moveQueueLimitActiveIndex(delta) {
  if (queueLimitActiveIndex < 0 || queueLimitActiveIndex >= QUEUE_LIMIT_OPTIONS.length) {
    const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
    const selectedIdx = QUEUE_LIMIT_OPTIONS.findIndex((o) => o.value === maxConc);
    queueLimitActiveIndex = selectedIdx >= 0 ? selectedIdx : 1;
  } else {
    queueLimitActiveIndex =
      (queueLimitActiveIndex + delta + QUEUE_LIMIT_OPTIONS.length) % QUEUE_LIMIT_OPTIONS.length;
  }
  syncQueueLimitDropdown();
}

function renderQueueControlBar() {
  if (!els.queueControlBar) return;
  const queueOn = Boolean(userSettings.queueEnabled);
  if (!queueOn) {
    els.queueControlBar.hidden = true;
    closeQueueLimitMenu();
    return;
  }

  els.queueControlBar.hidden = false;
  const maxConc = sanitizeQueueMaxConcurrent(userSettings.queueMaxConcurrent);
  const runningCount = lastPolledJobs.filter((j) =>
    ACTIVE_STATUS_SET.has(String((j && j.status) || "").toLowerCase())
  ).length;
  const pausedCount = lastPolledJobs.filter(
    (j) => String((j && j.status) || "").toLowerCase() === "paused_offline"
  ).length;
  const waitingCount = Array.isArray(currentQueuedJobs) ? currentQueuedJobs.length : 0;
  const actualThreads = sanitizeThreads(userSettings.threads);
  const totalConns = maxConc * actualThreads;

  if (els.queueStatusBadge) {
    els.queueStatusBadge.textContent = pausedCount > 0
      ? t("QUEUE \u00B7 {running}/{maxConc} Active \u00B7 {paused} Paused \u00B7 {waiting} Waiting", {
          running: runningCount, maxConc, paused: pausedCount, waiting: waitingCount
        })
      : t("QUEUE \u00B7 {running}/{maxConc} Active \u00B7 {waiting} Waiting", {
          running: runningCount, maxConc, waiting: waitingCount
        });
  }
  if (els.queueThreadPill) {
    els.queueThreadPill.textContent = t("{threads}T/vid", { threads: actualThreads });
    els.queueThreadPill.classList.toggle("is-warning", totalConns > 16);
    els.queueThreadPill.title = t(
      "Download Threads: {actual}/video ({maxConc} \u00D7 {actual} = {total} max connections)",
      { actual: actualThreads, maxConc, total: totalConns }
    );
  }
  syncQueueLimitDropdown();
}

let activeInfoTipTrigger = null;

function hideInfoTooltip() {
  activeInfoTipTrigger = null;
  if (!els.settingsInfoTooltip) return;
  els.settingsInfoTooltip.hidden = true;
  els.settingsInfoTooltip.classList.remove("is-below");
  els.settingsInfoTooltip.textContent = "";
}

function showInfoTooltip(triggerEl) {
  if (!els.settingsInfoTooltip || !triggerEl) return;
  const text = (triggerEl.dataset && triggerEl.dataset.tooltip) || "";
  if (!text) return;

  activeInfoTipTrigger = triggerEl;
  const tip = els.settingsInfoTooltip;
  tip.textContent = text;
  tip.classList.remove("is-below");
  tip.hidden = false;
  tip.style.left = "0px";
  tip.style.top = "0px";

  const rect = triggerEl.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const padX = 10;
  const padY = 8;

  let top = rect.top - tipRect.height - 8;
  let isBelow = false;
  if (top < padY) {
    top = rect.bottom + 8;
    isBelow = true;
  }
  top = Math.max(padY, Math.min(window.innerHeight - tipRect.height - padY, top));

  const triggerCenter = rect.left + rect.width / 2;
  let left = triggerCenter - tipRect.width / 2;
  left = Math.max(padX, Math.min(window.innerWidth - tipRect.width - padX, left));

  const arrowLeft = Math.max(12, Math.min(tipRect.width - 12, triggerCenter - left));
  tip.classList.toggle("is-below", isBelow);
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.style.setProperty("--arrow-left", `${Math.round(arrowLeft)}px`);
}

function initSettingsInfoTooltips() {
  const buttons = document.querySelectorAll(".info-tip-btn");
  buttons.forEach((btn) => {
    btn.addEventListener("mouseenter", () => showInfoTooltip(btn));
    btn.addEventListener("mouseleave", () => {
      if (activeInfoTipTrigger === btn && document.activeElement !== btn) {
        hideInfoTooltip();
      }
    });
    btn.addEventListener("focus", () => showInfoTooltip(btn));
    btn.addEventListener("blur", () => {
      if (activeInfoTipTrigger === btn) {
        hideInfoTooltip();
      }
    });
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (activeInfoTipTrigger === btn && !els.settingsInfoTooltip.hidden) {
        hideInfoTooltip();
      } else {
        showInfoTooltip(btn);
      }
    });
  });

  if (els.settingsPanel) {
    els.settingsPanel.addEventListener("scroll", hideInfoTooltip, { passive: true });
  }
}

function setToolsStatusFeedback(text, kind = "info") {
  if (!text) {
    els.toolsStatusText.hidden = true;
    els.toolsStatusText.textContent = "";
    els.toolsStatusText.className = "tools-status-text";
    return;
  }
  els.toolsStatusText.hidden = false;
  els.toolsStatusText.className = `tools-status-text ${kind}`;
  els.toolsStatusText.textContent = text;
}

function renderSingleToolRow(dotEl, pillEl, info) {
  dotEl.classList.remove("installed", "missing");
  pillEl.classList.remove("installed", "missing");
  if (!info) {
    pillEl.textContent = t("Checking...");
    pillEl.title = "";
    return;
  }
  if (info.installed && info.version) {
    dotEl.classList.add("installed");
    pillEl.classList.add("installed");
    const vText = info.version.startsWith("v") ? info.version : `v${info.version}`;
    pillEl.textContent = vText;
    pillEl.title = vText;
  } else {
    dotEl.classList.add("missing");
    pillEl.classList.add("missing");
    pillEl.textContent = t("Not detected");
    pillEl.title = t("Binary not found in PATH or config");
  }
}

function renderToolsStatus(tools) {
  renderSingleToolRow(els.ytDlpStatusDot, els.ytDlpVersionPill, tools && tools.yt_dlp);
  renderSingleToolRow(els.ffmpegStatusDot, els.ffmpegVersionPill, tools && tools.ffmpeg);
  renderSingleToolRow(els.denoStatusDot, els.denoVersionPill, tools && tools.deno);
}

let toolsUpdateInFlight = false;

async function loadToolsStatus() {
  if (!isHostConnected || toolsUpdateInFlight) return;
  renderToolsStatus(null);
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_TOOLS_STATUS" });
    if (res && res.ok && res.tools) {
      renderToolsStatus(res.tools);
    } else {
      renderToolsStatus({
        yt_dlp: { installed: false },
        ffmpeg: { installed: false },
        deno: { installed: false }
      });
      setToolsStatusFeedback(t((res && res.error) || "Could not check tool versions."), "error");
    }
  } catch (err) {
    renderToolsStatus({
      yt_dlp: { installed: false },
      ffmpeg: { installed: false },
      deno: { installed: false }
    });
    setToolsStatusFeedback(t("Tool check failed: {msg}", { msg: err.message }), "error");
  }
}

async function handleUpdateTools() {
  if (!isHostConnected || toolsUpdateInFlight) return;
  toolsUpdateInFlight = true;
  els.updateToolsBtn.disabled = true;
  els.updateToolsBtn.classList.add("is-updating");
  els.updateToolsBtnText.textContent = t("Checking & Updating...");
  setToolsStatusFeedback(t("Checking for yt-dlp, FFmpeg & Deno updates..."), "info");

  try {
    const res = await chrome.runtime.sendMessage({ type: "UPDATE_TOOLS" });
    if (res && res.ok) {
      if (res.tools) renderToolsStatus(res.tools);
      setToolsStatusFeedback(t(res.summary || "All tools are up to date"), "success");
    } else {
      setToolsStatusFeedback(t((res && res.error) || "Tool update failed."), "error");
    }
  } catch (err) {
    setToolsStatusFeedback(t("Update error: {msg}", { msg: err.message }), "error");
  } finally {
    toolsUpdateInFlight = false;
    els.updateToolsBtn.disabled = false;
    els.updateToolsBtn.classList.remove("is-updating");
    els.updateToolsBtnText.textContent = t("Check & Update Tools");
  }
}

let pendingExtUpdate = null;
let extUpdateBusy = false;

function getLocalExtensionVersion() {
  try {
    const manifest = chrome.runtime.getManifest();
    return String((manifest && manifest.version) || "0.0.0").replace(/^v/i, "").trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parseSemverParts(raw) {
  const cleaned = String(raw || "").trim().replace(/^v/i, "").split(/[-+]/)[0];
  if (!/^\d+(?:\.\d+)*$/.test(cleaned)) return null;
  return cleaned.split(".").map((n) => parseInt(n, 10));
}

function compareSemver(remote, local) {
  const rParts = parseSemverParts(remote);
  const lParts = parseSemverParts(local);
  if (!rParts || !lParts) return 0;
  const len = Math.max(rParts.length, lParts.length);
  for (let i = 0; i < len; i++) {
    const r = rParts[i] || 0;
    const l = lParts[i] || 0;
    if (r > l) return 1;
    if (r < l) return -1;
  }
  return 0;
}

function setExtUpdateStatus(text, kind = "") {
  if (!els.extUpdateStatusText) return;
  els.extUpdateStatusText.textContent = text;
  els.extUpdateStatusText.className = kind ? `tools-status-text ${kind}` : "tools-status-text";
}

function initExtensionUpdateUI() {
  const localVer = getLocalExtensionVersion();
  if (els.extVersionPill) {
    els.extVersionPill.textContent = `v${localVer}`;
    els.extVersionPill.title = t("Installed version v{ver}", { ver: localVer });
  }
  pendingExtUpdate = null;
  setExtUpdateStatus(t("Ready to check"));
  if (els.checkExtUpdateBtnText) {
    els.checkExtUpdateBtnText.textContent = t("Check for Updates");
  }
}

async function checkExtensionUpdate() {
  if (extUpdateBusy) return;
  extUpdateBusy = true;
  pendingExtUpdate = null;
  els.checkExtUpdateBtn.disabled = true;
  els.checkExtUpdateBtn.classList.add("is-checking");
  els.checkExtUpdateBtnText.textContent = t("Checking...");
  setExtUpdateStatus(t("Checking..."), "info");

  try {
    await chrome.storage.local.set({ [LAST_UPDATE_CHECK_STORAGE_KEY]: Date.now() });
  } catch {
    // Ignore storage errors
  }

  const localVer = getLocalExtensionVersion();
  let remoteVersion = "";
  let zipUrl = "";
  let apiFailure = "";

  try {
    try {
      const apiRes = await fetch(GITHUB_RELEASES_API_URL, {
        cache: "no-store",
        headers: { Accept: "application/vnd.github+json" }
      });
      if (apiRes.ok) {
        const release = await apiRes.json();
        const tag = String((release && release.tag_name) || "").replace(/^v/i, "").trim();
        if (tag) {
          remoteVersion = tag;
          const assets = Array.isArray(release.assets) ? release.assets : [];
          const zipAsset = assets.find(
            (a) =>
              a &&
              typeof a.browser_download_url === "string" &&
              a.browser_download_url.toLowerCase().endsWith(".zip")
          );
          zipUrl = (zipAsset && zipAsset.browser_download_url) || release.zipball_url || "";
        } else {
          apiFailure = t("Latest release missing tag_name.");
        }
      } else {
        apiFailure = t("GitHub API HTTP {status}", { status: apiRes.status });
      }
    } catch (err) {
      apiFailure = (err && err.message) || t("GitHub API unreachable");
    }

    if (!remoteVersion || !zipUrl) {
      const rawRes = await fetch(`${GITHUB_RAW_MANIFEST_URL}?t=${Date.now()}`, { cache: "no-store" });
      if (!rawRes.ok) {
        const fallbackMsg = t("fallback HTTP {status}", { status: rawRes.status });
        throw new Error(apiFailure ? `${apiFailure}; ${fallbackMsg}` : t("Fallback HTTP {status}", { status: rawRes.status }));
      }
      const manifestData = await rawRes.json();
      const fallbackVer = String((manifestData && manifestData.version) || "").replace(/^v/i, "").trim();
      if (!fallbackVer) {
        throw new Error(t("Remote manifest.json missing version."));
      }
      remoteVersion = fallbackVer;
      zipUrl = GITHUB_MAIN_ZIP_URL;
    }

    if (compareSemver(remoteVersion, localVer) > 0) {
      pendingExtUpdate = { version: remoteVersion, zipUrl };
      setExtUpdateStatus(t("Update available: v{ver}", { ver: remoteVersion }), "info");
      els.checkExtUpdateBtnText.textContent = t("Install Update");
    } else {
      pendingExtUpdate = null;
      setExtUpdateStatus(t("Up to date (v{ver})", { ver: localVer }), "success");
      els.checkExtUpdateBtnText.textContent = t("Check for Updates");
    }
  } catch (err) {
    pendingExtUpdate = null;
    setExtUpdateStatus(t("Check failed: {msg}", { msg: (err && err.message) || String(err) }), "error");
    els.checkExtUpdateBtnText.textContent = t("Check for Updates");
  } finally {
    extUpdateBusy = false;
    els.checkExtUpdateBtn.disabled = false;
    els.checkExtUpdateBtn.classList.remove("is-checking");
  }
}

async function installExtensionUpdate() {
  if (extUpdateBusy || !pendingExtUpdate) return;
  extUpdateBusy = true;
  els.checkExtUpdateBtn.disabled = true;
  els.checkExtUpdateBtn.classList.add("is-checking");
  els.checkExtUpdateBtnText.textContent = t("Installing...");
  setExtUpdateStatus(t("Downloading & installing update..."), "info");

  let reloading = false;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "SELF_UPDATE",
      zipUrl: pendingExtUpdate.zipUrl
    });

    if (res && res.ok) {
      reloading = true;
      setExtUpdateStatus(t("Update installed! Reloading..."), "success");
      els.checkExtUpdateBtnText.textContent = t("Reloading...");
      setTimeout(() => {
        chrome.runtime.reload();
      }, 1000);
      return;
    }

    setExtUpdateStatus(
      t("Install failed: {msg}", { msg: t((res && res.error) || "Unknown error") }),
      "error"
    );
    els.checkExtUpdateBtnText.textContent = t("Install Update");
  } catch (err) {
    setExtUpdateStatus(
      t("Install error: {msg}", { msg: t((err && err.message) || String(err)) }),
      "error"
    );
    els.checkExtUpdateBtnText.textContent = t("Install Update");
  } finally {
    if (!reloading) {
      extUpdateBusy = false;
      els.checkExtUpdateBtn.disabled = false;
      els.checkExtUpdateBtn.classList.remove("is-checking");
    }
  }
}

async function handleExtUpdateClick() {
  if (pendingExtUpdate) {
    await installExtensionUpdate();
  } else {
    await checkExtensionUpdate();
  }
}

async function maybeAutoCheckExtensionUpdate() {
  if (extUpdateBusy || pendingExtUpdate) return;
  try {
    const stored = await chrome.storage.local.get(LAST_UPDATE_CHECK_STORAGE_KEY);
    const lastTs = stored && stored[LAST_UPDATE_CHECK_STORAGE_KEY];
    if (typeof lastTs === "number" && Number.isFinite(lastTs) && (Date.now() - lastTs) < UPDATE_CHECK_COOLDOWN_MS) {
      return;
    }
    if (extUpdateBusy || pendingExtUpdate) return;
    await chrome.storage.local.set({ [LAST_UPDATE_CHECK_STORAGE_KEY]: Date.now() });
  } catch {
    // Proceed with check if storage read/write is unavailable
  }
  await checkExtensionUpdate();
}

const TRANSIENT_QUERY_PARAMS = new Set([
  "t",
  "start",
  "si",
  "feature",
  "pp",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "fbclid",
  "igshid"
]);

function normalizeProbeCacheUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRANSIENT_QUERY_PARAMS.has(k.toLowerCase())) {
        kept.push([k, v]);
      }
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    u.search = "";
    for (const [k, v] of kept) {
      u.searchParams.append(k, v);
    }
    return u.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

function getProbeCacheKey(rawUrl) {
  const normalized = normalizeProbeCacheUrl(rawUrl);
  return normalized ? `${PROBE_CACHE_PREFIX}${normalized}` : "";
}

async function readCachedProbeHeights(rawUrl) {
  try {
    if (!chrome.storage || !chrome.storage.session) return null;
    const key = getProbeCacheKey(rawUrl);
    if (!key) return null;
    const stored = await chrome.storage.session.get(key);
    const entry = stored && stored[key];
    if (!entry || !Array.isArray(entry.heights) || entry.heights.length === 0) {
      return null;
    }
    if (typeof entry.cachedAt !== "number" || Date.now() - entry.cachedAt > PROBE_CACHE_TTL_MS) {
      chrome.storage.session.remove(key).catch(() => {});
      return null;
    }
    return entry.heights;
  } catch {
    return null;
  }
}

async function writeCachedProbeHeights(rawUrl, heights) {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    if (!Array.isArray(heights) || heights.length === 0) return;
    const key = getProbeCacheKey(rawUrl);
    if (!key) return;
    await chrome.storage.session.set({
      [key]: { heights, cachedAt: Date.now() }
    });
  } catch {
    // Ignore session storage quota/unavailable errors
  }
}

function shouldAutoProbeActiveTab() {
  if (!isHostConnected || !activeTab || !resolvedPageUrl) return false;
  if (!/^https?:\/\//i.test(resolvedPageUrl)) return false;
  if (IS_CWS_BUILD && (isYouTubeDomainUrl(activeTab.url || "") || isYouTubeDomainUrl(resolvedPageUrl))) {
    return false;
  }
  if (!isExtractorPrimary) return false;
  if (tabResolvedFromCache) return false;
  if (isGenericFeedRoot(resolvedPageUrl)) return false;
  return true;
}

function maybeAutoProbeOnOpen() {
  if (!shouldAutoProbeActiveTab()) return;
  // Fire-and-forget non-blocking background probe; Download button remains immediately clickable.
  void probeSiteQualities({ auto: true, forceRefresh: false });
}

async function probeSiteQualities({ auto = false, forceRefresh = true } = {}) {
  if (!activeTab || !isHostConnected) return;

  if (
    IS_CWS_BUILD &&
    (isYouTubeDomainUrl(activeTab.url || "") || isYouTubeDomainUrl(resolvedPageUrl || ""))
  ) {
    if (!auto) {
      showStatus(t(CWS_YOUTUBE_POLICY_NOTICE), "error");
    }
    return;
  }

  let probeTargetUrl = resolvedPageUrl;
  let probeReferer = activeTab.url || "";
  let probeOrigin = "";
  let probeUserAgent = navigator.userAgent;
  let probeCookieHeader = "";

  if (!isExtractorPrimary && currentStreams.length > 0) {
    const primaryStream =
      currentStreams.find((s) => s.role === "master") ||
      currentStreams.find((s) => s.role === "stream") ||
      currentStreams[0];
    probeTargetUrl = primaryStream.url;
    probeReferer = primaryStream.referer || primaryStream.frameUrl || activeTab.url || "";
    probeOrigin = primaryStream.origin || "";
    probeUserAgent = primaryStream.userAgent || navigator.userAgent;
    probeCookieHeader = primaryStream.cookieHeader || "";
  }

  if (!probeTargetUrl) return;

  const cacheUrl = isExtractorPrimary ? resolvedPageUrl : probeTargetUrl;

  if (!forceRefresh) {
    const cachedHeights = await readCachedProbeHeights(cacheUrl);
    if (cachedHeights && cachedHeights.length > 0) {
      tabResolvedFromCache = true;
      populateQualityOptions(cachedHeights, { preserveCurrentSelection: true });
      return;
    }
  }

  const seq = ++activeProbeSeq;
  setProbingState(true);
  els.probeQualitiesBtn.disabled = true;
  els.probeQualitiesBtn.classList.add("spinning");
  if (!auto) {
    showStatus(t("Probing available video resolutions via yt-dlp..."), "info");
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: "PROBE_QUALITIES",
      payload: {
        tabId: activeTab.id,
        targetUrl: probeTargetUrl,
        pageUrl: activeTab.url || "",
        referer: probeReferer,
        origin: probeOrigin,
        userAgent: probeUserAgent,
        capturedCookieHeader: probeCookieHeader,
        sendCookies: Boolean(userSettings.sendCookies),
        storeId: activeTab.cookieStoreId || null
      }
    });

    if (seq !== activeProbeSeq) return;

    if (response && response.ok && Array.isArray(response.heights) && response.heights.length > 0) {
      tabResolvedFromCache = true;
      await writeCachedProbeHeights(cacheUrl, response.heights);
      setProbingState(false);
      populateQualityOptions(response.heights, { preserveCurrentSelection: true });
      if (!auto) {
        const count = response.heights.length;
        showStatus(
          t(count > 1 ? "Synced {count} resolutions: {list}" : "Synced {count} resolution: {list}", {
            count,
            list: response.heights.map((h) => `${h}p`).join(", ")
          }),
          "success"
        );
      }
    } else if (response && response.ok) {
      if (!auto) {
        showStatus(t("No distinct video height tiers reported by extractor; keeping standard presets."), "info");
      }
    } else if (!auto) {
      showStatus(
        t("Resolution probe failed: {msg}", { msg: t((response && response.error) || "Unknown error") }),
        "error"
      );
    }
  } catch (err) {
    if (!auto && seq === activeProbeSeq) {
      showStatus(t("Probe error: {msg}", { msg: err.message }), "error");
    }
  } finally {
    if (seq === activeProbeSeq) {
      setProbingState(false);
      els.probeQualitiesBtn.disabled = false;
      els.probeQualitiesBtn.classList.remove("spinning");
    }
  }
}

const ACTIVE_STATUS_SET = new Set(["starting", "downloading", "merging"]);
const TERMINAL_AUTO_HIDE_STATUSES = new Set(["completed", "cancelled"]);
const CARD_AUTO_HIDE_MS = 5000;
const autoHiddenJobIds = new Set();
const cardHideTimers = new Map();

function clearCardHideTimer(jobId) {
  if (!jobId) return;
  const timerId = cardHideTimers.get(jobId);
  if (timerId !== undefined) {
    clearTimeout(timerId);
    cardHideTimers.delete(jobId);
  }
}

function removeJobCardFromUI(card) {
  if (!card || !card.parentNode) return;
  clearCardHideTimer(card.dataset && card.dataset.jobId);
  card.remove();
  const remaining = els.activeDownloadsList.children.length;
  els.activeDownloadsCount.textContent = String(remaining);
  if (remaining === 0) {
    els.activeDownloadsSection.hidden = true;
  }
}

function formatJobStatusLabel(status) {
  switch (String(status || "").toLowerCase()) {
    case "starting":
      return t("Starting...");
    case "downloading":
      return t("Downloading");
    case "merging":
      return t("Merging...");
    case "completed":
      return t("Completed");
    case "failed":
      return t("Failed");
    case "paused_offline":
      return t("Paused \u00B7 Offline");
    case "cancelled":
      return t("Cancelled");
    default:
      return t("Starting...");
  }
}

function formatJobQualityTag(rawQuality) {
  const q = String(rawQuality || "best").trim();
  if (!q || q.toLowerCase() === "best") return t("AUTO");
  if (q.toLowerCase() === "variant_locked") return t("VARIANT_LOCKED");
  return q.toUpperCase();
}

function buildJobCardElement(jobId) {
  const card = document.createElement("div");
  card.className = "download-job-card";
  card.dataset.jobId = jobId;

  const topRow = document.createElement("div");
  topRow.className = "job-top-row";

  const titleEl = document.createElement("div");
  titleEl.className = "job-title";

  const actionsEl = document.createElement("div");
  actionsEl.className = "job-top-actions";

  const qualityEl = document.createElement("span");
  qualityEl.className = "job-quality-tag";

  const resumeBtn = document.createElement("button");
  resumeBtn.type = "button";
  resumeBtn.className = "job-resume-btn";
  resumeBtn.title = t("Resume download");
  resumeBtn.setAttribute("aria-label", t("Resume download"));
  resumeBtn.textContent = "\u21BB";
  resumeBtn.hidden = true;
  resumeBtn.addEventListener("click", async (event) => {
    event.stopPropagation();
    const fallbackTitle = (titleEl.textContent || "").trim();
    clearCardHideTimer(jobId);
    autoHiddenJobIds.delete(jobId);
    card.dataset.actionInFlight = "1";
    resumeBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "RESUME_JOB",
        jobId,
        job_id: jobId,
        title: fallbackTitle
      });
      card.dataset.actionInFlight = "";
      if (res && res.ok) {
        await fetchActiveJobs();
      } else {
        resumeBtn.disabled = false;
        cancelBtn.disabled = false;
        showStatus(
          t("Resume failed: {msg}", { msg: t((res && res.error) || "Could not resume job.") }),
          "error"
        );
      }
    } catch (err) {
      card.dataset.actionInFlight = "";
      resumeBtn.disabled = false;
      cancelBtn.disabled = false;
      showStatus(t("Resume failed: {msg}", { msg: err.message }), "error");
    }
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "job-cancel-btn";
  cancelBtn.title = t("Cancel download");
  cancelBtn.setAttribute("aria-label", t("Cancel download"));
  cancelBtn.textContent = "\u2715";
  cancelBtn.addEventListener("click", async (event) => {
    event.stopPropagation();
    const currentStatus = String(card.dataset.jobStatus || "").toLowerCase();
    const fallbackTitle = (titleEl.textContent || "").trim();
    clearCardHideTimer(jobId);
    card.dataset.actionInFlight = "1";
    cancelBtn.disabled = true;
    try {
      if (ACTIVE_STATUS_SET.has(currentStatus)) {
        await chrome.runtime.sendMessage({
          type: "CANCEL_JOB",
          jobId,
          job_id: jobId,
          title: fallbackTitle
        });
        card.dataset.actionInFlight = "";
        await fetchActiveJobs();
      } else {
        autoHiddenJobIds.add(jobId);
        await chrome.runtime.sendMessage({
          type: "DISMISS_JOB",
          jobId,
          job_id: jobId
        });
        card.dataset.actionInFlight = "";
        removeJobCardFromUI(card);
        void fetchActiveJobs();
      }
    } catch {
      card.dataset.actionInFlight = "";
      cancelBtn.disabled = false;
    }
  });

  card.addEventListener("click", async (event) => {
    if (event.target && event.target.closest(".job-cancel-btn, .job-resume-btn")) return;
    if (String(card.dataset.jobStatus || "").toLowerCase() !== "completed") return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "OPEN_FOLDER",
        downloadDir: card.dataset.downloadDir || userSettings.downloadDir || "",
        finalPath: card.dataset.finalPath || ""
      });
      if (!res || !res.ok) {
        showStatus(
          t("Could not open folder: {msg}", { msg: t((res && res.error) || "Host unavailable") }),
          "error"
        );
      }
    } catch (err) {
      showStatus(t("Open folder failed: {msg}", { msg: err.message }), "error");
    }
  });

  actionsEl.appendChild(qualityEl);
  actionsEl.appendChild(resumeBtn);
  actionsEl.appendChild(cancelBtn);
  topRow.appendChild(titleEl);
  topRow.appendChild(actionsEl);

  const track = document.createElement("div");
  track.className = "job-progress-track";
  const fill = document.createElement("div");
  fill.className = "job-progress-fill";
  track.appendChild(fill);

  const metaRow = document.createElement("div");
  metaRow.className = "job-meta-row";

  const statusEl = document.createElement("span");
  statusEl.className = "job-status-label";

  const metricsEl = document.createElement("span");
  metricsEl.className = "job-metrics";

  metaRow.appendChild(statusEl);
  metaRow.appendChild(metricsEl);

  const errorEl = document.createElement("div");
  errorEl.className = "job-error-text";
  errorEl.hidden = true;

  card.appendChild(topRow);
  card.appendChild(track);
  card.appendChild(metaRow);
  card.appendChild(errorEl);

  return card;
}

function updateJobCardElement(card, job) {
  const status = String(job.status || "starting").toLowerCase();
  const isActive = ACTIVE_STATUS_SET.has(status);
  const rawPct = Number(job.percent);
  const pct = status === "completed"
    ? 100
    : Number.isFinite(rawPct)
      ? Math.max(0, Math.min(100, rawPct))
      : 0;

  card.className = `download-job-card status-${status}`;
  card.dataset.jobStatus = status;
  card.dataset.finalPath = String(job.final_path || "").trim();
  card.dataset.downloadDir = String(job.download_dir || "").trim();
  card.title = status === "completed" ? t("Click to reveal file in Explorer") : "";

  const titleEl = card.querySelector(".job-title");
  const qualityEl = card.querySelector(".job-quality-tag");
  const resumeBtn = card.querySelector(".job-resume-btn");
  const cancelBtn = card.querySelector(".job-cancel-btn");
  const fillEl = card.querySelector(".job-progress-fill");
  const statusEl = card.querySelector(".job-status-label");
  const metricsEl = card.querySelector(".job-metrics");
  const errorEl = card.querySelector(".job-error-text");

  const titleText = String(job.title || t("Video")).trim() || t("Video");
  titleEl.textContent = titleText;
  titleEl.title = titleText;

  qualityEl.textContent = formatJobQualityTag(job.quality);

  const isResumable = status === "paused_offline" || status === "failed";
  const inFlight = card.dataset.actionInFlight === "1";
  if (resumeBtn) {
    resumeBtn.hidden = !isResumable;
    resumeBtn.title = status === "paused_offline" ? t("Resume download") : t("Retry / Resume download");
    resumeBtn.setAttribute("aria-label", resumeBtn.title);
    resumeBtn.disabled = inFlight;
  }

  cancelBtn.hidden = false;
  cancelBtn.title = isActive
    ? t("Cancel download")
    : isResumable
      ? t("Remove & delete partial files")
      : t("Dismiss");
  cancelBtn.setAttribute("aria-label", cancelBtn.title);
  cancelBtn.disabled = inFlight;

  fillEl.style.width = `${pct}%`;
  statusEl.textContent = formatJobStatusLabel(status);

  const metricParts = [];
  const pctText = pct === 100 || pct === 0 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
  metricParts.push(pctText);
  if (isActive && job.speed) {
    metricParts.push(String(job.speed));
  }
  if (isActive && job.eta) {
    metricParts.push(t("ETA {eta}", { eta: job.eta }));
  }
  if (!isActive && job.size) {
    metricParts.push(String(job.size));
  }
  metricsEl.textContent = metricParts.join(" \u2022 ");

  if (status === "paused_offline") {
    const pausedMsg = t("Waiting for internet \u2014 partial data saved");
    errorEl.hidden = false;
    errorEl.textContent = pausedMsg;
    errorEl.title = String(job.error || pausedMsg);
  } else if (status === "failed" && job.error) {
    errorEl.hidden = false;
    errorEl.textContent = t(String(job.error));
    errorEl.title = t(String(job.error));
  } else {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }
}

function buildQueuedJobCardElement(queueId) {
  const card = document.createElement("div");
  card.className = "download-job-card status-queued";
  card.dataset.queueId = queueId;

  const topRow = document.createElement("div");
  topRow.className = "job-top-row";

  const titleEl = document.createElement("div");
  titleEl.className = "job-title";

  const actionsEl = document.createElement("div");
  actionsEl.className = "job-top-actions";

  const qualityEl = document.createElement("span");
  qualityEl.className = "job-quality-tag";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "job-cancel-btn";
  cancelBtn.title = t("Remove from queue");
  cancelBtn.setAttribute("aria-label", t("Remove from queue"));
  cancelBtn.textContent = "\u2715";
  cancelBtn.addEventListener("click", async (event) => {
    event.stopPropagation();
    cancelBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "CANCEL_QUEUED_JOB",
        queueId
      });
      if (res && res.ok && Array.isArray(res.queuedJobs)) {
        currentQueuedJobs = res.queuedJobs;
      } else {
        currentQueuedJobs = currentQueuedJobs.filter((q) => q && q.queueId !== queueId);
      }
      renderDownloadsAndQueue();
    } catch {
      cancelBtn.disabled = false;
    }
  });

  actionsEl.appendChild(qualityEl);
  actionsEl.appendChild(cancelBtn);
  topRow.appendChild(titleEl);
  topRow.appendChild(actionsEl);

  const metaRow = document.createElement("div");
  metaRow.className = "job-meta-row";

  const statusEl = document.createElement("span");
  statusEl.className = "job-status-label";

  const metricsEl = document.createElement("span");
  metricsEl.className = "job-metrics";

  metaRow.appendChild(statusEl);
  metaRow.appendChild(metricsEl);

  card.appendChild(topRow);
  card.appendChild(metaRow);
  return card;
}

function updateQueuedJobCardElement(card, item, position) {
  card.className = "download-job-card status-queued";
  const titleEl = card.querySelector(".job-title");
  const qualityEl = card.querySelector(".job-quality-tag");
  const cancelBtn = card.querySelector(".job-cancel-btn");
  const statusEl = card.querySelector(".job-status-label");
  const metricsEl = card.querySelector(".job-metrics");

  const titleText = String((item && item.titleHint) || t("Queued Video")).trim() || t("Queued Video");
  titleEl.textContent = titleText;
  titleEl.title = titleText;
  qualityEl.textContent = formatJobQualityTag(item && item.quality);
  cancelBtn.disabled = false;
  statusEl.textContent = t("Queued (#{pos})", { pos: position });
  metricsEl.textContent = t("Waiting for slot");
}

function renderDownloadsAndQueue() {
  const nowMs = Date.now();
  const list = lastPolledJobs.filter((job) => {
    if (!job || !job.job_id) return false;
    const st = String(job.status || "").toLowerCase();
    if (!TERMINAL_AUTO_HIDE_STATUSES.has(st)) {
      return true;
    }
    if (autoHiddenJobIds.has(job.job_id)) {
      clearCardHideTimer(job.job_id);
      return false;
    }
    const updatedSec = Number(job.updated_at);
    if (Number.isFinite(updatedSec) && updatedSec > 0 && nowMs - updatedSec * 1000 >= CARD_AUTO_HIDE_MS) {
      autoHiddenJobIds.add(job.job_id);
      clearCardHideTimer(job.job_id);
      return false;
    }
    return true;
  });

  const queuedList = Array.isArray(currentQueuedJobs) ? currentQueuedJobs.filter((q) => q && q.queueId) : [];
  const totalCount = list.length + queuedList.length;

  renderQueueControlBar();

  if (totalCount === 0) {
    for (const jid of Array.from(cardHideTimers.keys())) {
      clearCardHideTimer(jid);
    }
    els.activeDownloadsSection.hidden = true;
    els.activeDownloadsCount.textContent = "0";
    els.activeDownloadsList.innerHTML = "";
    return;
  }

  els.activeDownloadsSection.hidden = false;
  els.activeDownloadsCount.textContent = String(totalCount);

  const existingJobsById = new Map();
  const existingQueuedById = new Map();
  for (const child of Array.from(els.activeDownloadsList.children)) {
    if (child.dataset && child.dataset.jobId) {
      existingJobsById.set(child.dataset.jobId, child);
    } else if (child.dataset && child.dataset.queueId) {
      existingQueuedById.set(child.dataset.queueId, child);
    }
  }

  const nextJobIds = new Set();
  list.forEach((job, idx) => {
    nextJobIds.add(job.job_id);
    let card = existingJobsById.get(job.job_id);
    if (!card) {
      card = buildJobCardElement(job.job_id);
    }
    updateJobCardElement(card, job);

    const currentAtIdx = els.activeDownloadsList.children[idx];
    if (currentAtIdx !== card) {
      els.activeDownloadsList.insertBefore(card, currentAtIdx || null);
    }

    const st = String(job.status || "").toLowerCase();
    if (TERMINAL_AUTO_HIDE_STATUSES.has(st)) {
      if (!cardHideTimers.has(job.job_id)) {
        const updatedSec = Number(job.updated_at);
        const elapsedMs = Number.isFinite(updatedSec) && updatedSec > 0 ? Math.max(0, Date.now() - updatedSec * 1000) : 0;
        const delayMs = Math.max(250, CARD_AUTO_HIDE_MS - elapsedMs);
        const timerId = setTimeout(() => {
          cardHideTimers.delete(job.job_id);
          autoHiddenJobIds.add(job.job_id);
          removeJobCardFromUI(card);
        }, delayMs);
        cardHideTimers.set(job.job_id, timerId);
      }
    } else {
      clearCardHideTimer(job.job_id);
    }
  });

  const nextQueueIds = new Set();
  queuedList.forEach((item, qIdx) => {
    nextQueueIds.add(item.queueId);
    let card = existingQueuedById.get(item.queueId);
    if (!card) {
      card = buildQueuedJobCardElement(item.queueId);
    }
    updateQueuedJobCardElement(card, item, qIdx + 1);

    const domIdx = list.length + qIdx;
    const currentAtIdx = els.activeDownloadsList.children[domIdx];
    if (currentAtIdx !== card) {
      els.activeDownloadsList.insertBefore(card, currentAtIdx || null);
    }
  });

  for (const [jid, card] of existingJobsById.entries()) {
    if (!nextJobIds.has(jid)) {
      clearCardHideTimer(jid);
      card.remove();
    }
  }

  for (const [qid, card] of existingQueuedById.entries()) {
    if (!nextQueueIds.has(qid)) {
      card.remove();
    }
  }
}

function renderActiveDownloads(jobs) {
  lastPolledJobs = Array.isArray(jobs) ? jobs : [];
  renderDownloadsAndQueue();
}

async function fetchQueueState() {
  if (!isHostConnected) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_QUEUE_STATE" });
    if (res && res.ok) {
      if (Array.isArray(res.queuedJobs)) {
        currentQueuedJobs = res.queuedJobs;
      }
      renderDownloadsAndQueue();
    }
  } catch {
    // Ignore transient popup/service-worker disconnect
  }
}

async function fetchActiveJobs() {
  if (!isHostConnected) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_JOBS" });
    if (res && res.ok && Array.isArray(res.jobs)) {
      if (Array.isArray(res.queuedJobs)) {
        currentQueuedJobs = res.queuedJobs;
      }
      renderActiveDownloads(res.jobs);
    }
  } catch {
    // Ignore transient popup/service-worker disconnect
  }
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

function isMasterPlaylist(stream) {
  if (!stream) return false;
  if (isMasterManifestFilename(stream.url)) return true;
  if (Array.isArray(stream.availableHeights) && stream.availableHeights.length > 1) return true;
  return stream.role === "master";
}

function parseStreamHeight(stream) {
  if (!stream) return 0;
  if (Array.isArray(stream.availableHeights) && stream.availableHeights.length > 0) {
    const h = parseInt(stream.availableHeights[0], 10);
    if (Number.isFinite(h) && h >= 144 && h <= 4320) return h;
  }
  const hint = String(stream.resolutionHint || "").trim().toUpperCase();
  if (hint === "4K") return 2160;
  const m = hint.match(/^(\d{3,4})P?$/);
  if (m) {
    const h = parseInt(m[1], 10);
    if (Number.isFinite(h) && h >= 144 && h <= 4320) return h;
  }
  return 0;
}

function normalizeResolutionQuality(rawVal) {
  const cleaned = String(rawVal || "").trim().toLowerCase();
  if (cleaned === "4k") return "2160p";
  const m = cleaned.match(/^(\d{3,4})p?$/);
  if (!m) return "";
  const h = parseInt(m[1], 10);
  return h >= 144 && h <= 4320 ? `${h}p` : "";
}

function sortDetectedStreams(streams) {
  return [...streams].sort((a, b) => {
    const rankA = isMasterPlaylist(a) ? 0 : (a && a.role === "audio" ? 2 : 1);
    const rankB = isMasterPlaylist(b) ? 0 : (b && b.role === "audio" ? 2 : 1);
    if (rankA !== rankB) return rankA - rankB;

    const hDiff = parseStreamHeight(b) - parseStreamHeight(a);
    if (hDiff !== 0) return hDiff;

    return (b.capturedAt || 0) - (a.capturedAt || 0);
  });
}

async function triggerDownload({
  mode,
  targetUrl,
  streamRole = "",
  isMaster = false,
  variantResolution = "",
  referer,
  origin,
  userAgent,
  capturedCookieHeader,
  btn
}) {
  if (!activeTab || !targetUrl) return;

  if (IS_CWS_BUILD && (isYouTubeDomainUrl(activeTab.url || "") || isYouTubeDomainUrl(targetUrl, { includeCdn: true }))) {
    showStatus(t(CWS_YOUTUBE_POLICY_NOTICE), "error");
    return;
  }

  const originalLabel = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = t("Launching...");
  }

  try {
    const selectedQuality = selectedQualityValue || userSettings.defaultQuality || "best";
    const selectedThreads = sanitizeThreads(userSettings.threads);
    const sendCookies = Boolean(userSettings.sendCookies);

    let effectiveQuality = selectedQuality;
    let effectiveStreamRole = streamRole;
    const explicitVariantQuality = normalizeResolutionQuality(variantResolution);

    if (mode === "stream" && streamRole === "audio") {
      effectiveQuality = "mp3";
    } else if (mode === "stream" && isMaster) {
      effectiveQuality = selectedQuality;
    } else if (mode === "stream" && !isMaster) {
      if (selectedQuality !== "mp3" && explicitVariantQuality) {
        effectiveQuality = explicitVariantQuality;
        effectiveStreamRole = "variant";
      } else if (selectedQuality !== "mp3" && streamRole === "variant") {
        effectiveQuality = "variant_locked";
      }
    }

    const response = await chrome.runtime.sendMessage({
      type: "TRIGGER_DOWNLOAD",
      payload: {
        mode,
        targetUrl,
        streamRole: effectiveStreamRole,
        variantResolution: isMaster ? "" : (explicitVariantQuality || variantResolution),
        pageUrl: activeTab.url || "",
        titleHint: String(activeTab.title || "").replace(/\s+/g, " ").trim(),
        referer: referer || activeTab.url || "",
        origin: origin || "",
        userAgent: userAgent || navigator.userAgent,
        capturedCookieHeader: capturedCookieHeader || "",
        sendCookies,
        quality: effectiveQuality,
        threads: selectedThreads,
        downloadDir: userSettings.downloadDir || "",
        openFolderOnFinish: Boolean(userSettings.openFolderOnFinish),
        storeId: activeTab.cookieStoreId || null
      }
    });

    if (response && response.ok) {
      const displayQual =
        effectiveQuality === "variant_locked"
          ? variantResolution || t("LOCKED VARIANT")
          : effectiveQuality.toUpperCase();
      if (response.queued) {
        if (Array.isArray(response.queuedJobs)) {
          currentQueuedJobs = response.queuedJobs;
        }
        renderDownloadsAndQueue();
        showStatus(
          t("Queued (#{pos}) \u2014 {qual}.", { pos: response.position || 1, qual: displayQual }),
          "info"
        );
        void fetchQueueState();
        void fetchActiveJobs();
      } else {
        const shownThreads = response.effectiveThreads || selectedThreads;
        showStatus(
          t("Download started ({qual} \u2022 {threads}T{cookies}).", {
            qual: displayQual,
            threads: shownThreads,
            cookies: sendCookies ? t(" + Cookies") : ""
          }),
          "success"
        );
        void fetchActiveJobs();
      }
      setTimeout(() => {
        if (
          els.statusBanner.classList.contains("success") ||
          (response.queued && els.statusBanner.classList.contains("info"))
        ) {
          hideStatus();
        }
      }, 2400);
    } else {
      const extId = (response && response.extensionId) || chrome.runtime.id;
      showStatus(
        t("Launch failed: {msg} (Ext ID: {extId})", {
          msg: t((response && response.error) || "Unknown error"),
          extId
        }),
        "error"
      );
    }
  } catch (err) {
    showStatus(t("Unexpected error: {msg}", { msg: err.message }), "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  }
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below (e.g. clipboard permission denied).
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function createStreamCard(s, index = -1) {
  const wrap = document.createElement("div");
  wrap.className = "stream-card-wrap";

  const row = document.createElement("div");
  const isMaster = isMasterPlaylist(s);
  const isRecommended = index === 0 && isMaster;
  row.className = `stream-item${isMaster ? " is-master" : ""}${isRecommended ? " stream-card-recommended" : ""}`;

  const meta = document.createElement("div");
  meta.className = "stream-meta";

  const badges = document.createElement("div");
  badges.className = "stream-badges";

  const roleBadge = document.createElement("span");
  if (isMaster) {
    roleBadge.className = "mode-badge mode-master";
    roleBadge.textContent = t("MASTER");
    roleBadge.title = t("Master Playlist — multi-quality stream (uses selected Quality dropdown)");
  } else if (s.role === "audio") {
    roleBadge.className = "mode-badge mode-audio";
    roleBadge.textContent = t("{protocol} AUDIO", { protocol: s.protocol });
    roleBadge.title = t("Audio-only rendition sub-playlist");
  } else if (s.role === "variant" || parseStreamHeight(s) > 0) {
    roleBadge.className = "mode-badge mode-variant";
    roleBadge.textContent = t("{protocol} VARIANT", { protocol: s.protocol });
    roleBadge.title = t("Single-resolution variant stream (locks to this stream's detected resolution)");
  } else {
    roleBadge.className = "mode-badge mode-variant";
    roleBadge.textContent = t("{protocol} STREAM", { protocol: s.protocol });
    roleBadge.title = t("Captured stream playlist");
  }
  badges.appendChild(roleBadge);

  if (Array.isArray(s.availableHeights) && s.availableHeights.length > 0) {
    const resPill = document.createElement("span");
    resPill.className = "res-pill";
    resPill.textContent = s.availableHeights.length > 1
      ? t("Up to {h}p", { h: s.availableHeights[0] })
      : t("{h}P", { h: s.availableHeights[0] });
    resPill.title = t("Available in manifest: {list}", {
      list: s.availableHeights.map((h) => `${h}p`).join(", ")
    });
    badges.appendChild(resPill);
  } else if (s.resolutionHint) {
    const resPill = document.createElement("span");
    resPill.className = "res-pill";
    resPill.textContent = s.resolutionHint;
    badges.appendChild(resPill);
  }

  const age = document.createElement("span");
  age.className = "time-label";
  age.textContent = formatRelativeAge(s.capturedAt);
  badges.appendChild(age);

  const name = document.createElement("div");
  name.className = "stream-name";
  name.textContent = s.shortLabel || s.protocol;
  name.title = s.url;

  meta.appendChild(badges);
  meta.appendChild(name);

  const detectedHeight = !isMaster ? parseStreamHeight(s) : 0;
  const variantResHint = isMaster ? "" : (detectedHeight > 0 ? `${detectedHeight}p` : (s.resolutionHint || ""));

  const actions = document.createElement("div");
  actions.className = "stream-actions";

  const streamUrl = String(s.url || "");

  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "stream-expand-btn";
  expandBtn.setAttribute("aria-expanded", "false");
  expandBtn.setAttribute("aria-label", t("Expand link"));
  expandBtn.title = t("Expand link");
  const chevron = document.createElement("span");
  chevron.className = "stream-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.textContent = "\u25B8";
  expandBtn.appendChild(chevron);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "dl-stream-btn";
  btn.textContent = t("Download");
  btn.addEventListener("click", () =>
    triggerDownload({
      mode: "stream",
      targetUrl: s.url,
      streamRole: isMaster ? "master" : (s.role === "audio" ? "audio" : (s.role === "variant" || detectedHeight > 0 ? "variant" : "stream")),
      isMaster,
      variantResolution: variantResHint,
      referer: s.referer || s.frameUrl || activeTab.url,
      origin: s.origin || "",
      userAgent: s.userAgent || navigator.userAgent,
      capturedCookieHeader: s.cookieHeader || "",
      btn
    })
  );

  const urlPanel = document.createElement("div");
  urlPanel.className = "stream-url-panel";
  urlPanel.hidden = true;

  const urlText = document.createElement("div");
  urlText.className = "stream-url-text";
  urlText.textContent = streamUrl;
  urlText.title = streamUrl;

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "stream-copy-btn";
  copyBtn.textContent = t("Copy link");
  copyBtn.title = t("Copy link");
  copyBtn.setAttribute("aria-label", t("Copy link"));
  let copyFeedbackTimer = null;
  copyBtn.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(streamUrl);
    copyBtn.textContent = t(ok ? "Copied!" : "Copy failed");
    copyBtn.classList.toggle("is-copied", ok);
    if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => {
      copyBtn.textContent = t("Copy link");
      copyBtn.title = t("Copy link");
      copyBtn.setAttribute("aria-label", t("Copy link"));
      copyBtn.classList.remove("is-copied");
      copyFeedbackTimer = null;
    }, 1600);
  });

  urlPanel.appendChild(urlText);
  urlPanel.appendChild(copyBtn);

  expandBtn.addEventListener("click", () => {
    const expanded = expandBtn.getAttribute("aria-expanded") === "true";
    const next = !expanded;
    expandBtn.setAttribute("aria-expanded", String(next));
    expandBtn.classList.toggle("is-expanded", next);
    expandBtn.title = t(next ? "Collapse link" : "Expand link");
    expandBtn.setAttribute("aria-label", expandBtn.title);
    wrap.classList.toggle("is-open", next);
    urlPanel.hidden = !next;
  });

  actions.appendChild(expandBtn);
  actions.appendChild(btn);

  row.appendChild(meta);
  row.appendChild(actions);
  wrap.appendChild(row);
  wrap.appendChild(urlPanel);
  return wrap;
}

function renderStreams(streams) {
  els.streamsList.innerHTML = "";
  if (!streams || streams.length === 0) {
    els.streamsSection.hidden = true;
    els.clearStreamsBtn.hidden = true;
    els.platformBadge.textContent = t("PAGE EXTRACTOR");
    return;
  }

  const sortedStreams = sortDetectedStreams(streams);

  els.streamsSection.hidden = false;
  els.clearStreamsBtn.hidden = !isHostConnected;
  els.streamsHeadingText.textContent = t("OPTION 1 · DETECTED STREAMS");
  els.platformBadge.textContent = t("OPTION 2 · PAGE EXTRACTOR");

  const masterStreams = sortedStreams.filter((s) => isMasterPlaylist(s));

  if (masterStreams.length > 0) {
    els.streamCountBadge.className = "badge badge-recommended";
    els.streamCountBadge.textContent = t("RECOMMENDED");
  } else {
    els.streamCountBadge.className = "stream-count";
    els.streamCountBadge.textContent = String(sortedStreams.length);
  }

  sortedStreams.forEach((s, idx) => {
    els.streamsList.appendChild(createStreamCard(s, idx));
  });
}

async function loadActiveTabState({ preserveSelections = false } = {}) {
  els.unsupportedSection.hidden = true;
  els.extractorSection.hidden = true;
  els.platformBadge.className = "mode-badge mode-extractor";
  els.streamsSection.hidden = true;
  els.policyNotice.hidden = true;
  els.feedWarning.hidden = true;
  els.downloadPageBtn.disabled = false;
  els.downloadPageBtn.title = "";
  els.qualitySelectBtn.disabled = false;
  els.probeQualitiesBtn.disabled = false;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  if (!activeTab || !activeTab.url || !/^https?:\/\//i.test(activeTab.url)) {
    currentStreams = [];
    els.unsupportedSection.hidden = false;
    closeQualityMenu();
    els.qualitySelectBtn.disabled = true;
    els.probeQualitiesBtn.disabled = true;
    els.clearStreamsBtn.hidden = true;
    return;
  }

  resolvedPageUrl = activeTab.url;
  const parsedTabUrl = new URL(activeTab.url);
  const isYouTubeTab = isYouTubeDomainUrl(activeTab.url);

  // Store Edition policy check for YouTube tabs
  if (IS_CWS_BUILD && isYouTubeTab) {
    currentStreams = [];
    isExtractorPrimary = true;
    if (!preserveSelections) {
      userChangedQuality = false;
      populateQualityOptions([], { preserveCurrentSelection: false });
    }
    renderStreams([]);

    const cleanYtTitle = String(activeTab.title || activeTab.url).replace(/\s+/g, " ").trim();
    els.platformBadge.textContent = t("PAGE EXTRACTOR");
    els.pageHostLabel.textContent = `YOUTUBE • ${parsedTabUrl.hostname}`;
    els.pageTitleLabel.textContent = cleanYtTitle;
    els.pageTitleLabel.title = cleanYtTitle;
    els.policyNotice.textContent = t(CWS_YOUTUBE_POLICY_NOTICE);
    els.policyNotice.hidden = false;

    els.extractorSection.hidden = false;
    els.downloadPageBtn.className = "extractor-btn";
    els.downloadPageBtnText.textContent = t("Download Disabled (Store Edition)");
    els.downloadPageBtn.disabled = true;
    els.downloadPageBtn.title = t(CWS_YOUTUBE_POLICY_NOTICE);
    closeQualityMenu();
    els.qualitySelectBtn.disabled = true;
    els.probeQualitiesBtn.disabled = true;
    return;
  }

  const state = await chrome.runtime.sendMessage({
    type: "GET_TAB_STATE",
    tabId: activeTab.id,
    pageUrl: activeTab.url
  });

  const streams = (state && state.streams) || [];
  const extractorPriority = Boolean(state && state.extractorPriority);
  const manifestHeights = (state && state.availableHeights) || [];

  if (!preserveSelections) {
    userChangedQuality = false;
  }

  currentStreams = streams;
  isExtractorPrimary = extractorPriority || streams.length === 0;
  tabResolvedFromCache = false;

  const cleanTitle = String(activeTab.title || activeTab.url).replace(/\s+/g, " ").trim();
  const platformLabel = detectPlatformLabel(activeTab.url);
  els.platformBadge.textContent = streams.length > 0
    ? t("OPTION 2 · PAGE EXTRACTOR")
    : t("PAGE EXTRACTOR");
  els.pageHostLabel.textContent =
    platformLabel !== "PAGE EXTRACTOR"
      ? `${platformLabel} • ${parsedTabUrl.hostname}`
      : parsedTabUrl.hostname;
  els.pageTitleLabel.textContent = cleanTitle;
  els.pageTitleLabel.title = cleanTitle;

  if (isGenericFeedRoot(activeTab.url)) {
    const discovered = await tryResolveVisiblePermalink(activeTab.id);
    if (discovered) {
      resolvedPageUrl = discovered;
      els.feedWarning.hidden = false;
      try {
        els.feedWarning.textContent = t("Detected visible post link: {path}", {
          path: new URL(discovered).pathname
        });
      } catch {
        els.feedWarning.textContent = t("Detected visible post link: {path}", { path: discovered });
      }
    } else {
      els.feedWarning.hidden = false;
      els.feedWarning.textContent = t(
        "You are on a main feed URL. Open a specific post/reel/video permalink first so yt-dlp knows which video to grab."
      );
    }
  }

  if (!extractorPriority && manifestHeights.length > 0) {
    populateQualityOptions(manifestHeights, { preserveCurrentSelection: preserveSelections });
  } else {
    // Instantly restore probed resolutions from chrome.storage.session cache if within 15-min TTL
    const cachedHeights =
      isExtractorPrimary && !isGenericFeedRoot(resolvedPageUrl)
        ? await readCachedProbeHeights(resolvedPageUrl)
        : null;
    if (cachedHeights && cachedHeights.length > 0) {
      tabResolvedFromCache = true;
      populateQualityOptions(cachedHeights, { preserveCurrentSelection: preserveSelections });
    } else {
      populateQualityOptions([], { preserveCurrentSelection: preserveSelections });
    }
  }

  // Dual-option layout:
  // Option 1 (Detected Streams) appears at the top when count > 0, hidden when 0.
  // Option 2 (Page Extractor) is always visible below Option 1 (and at the top when 0 streams).
  els.downloaderView.insertBefore(els.streamsSection, els.extractorSection);
  renderStreams(isYouTubeTab && IS_CWS_BUILD ? [] : streams);

  els.extractorSection.hidden = false;
  els.downloadPageBtn.className = "extractor-btn";
  els.downloadPageBtnText.textContent = extractorPriority
    ? t("Download Video (Extractor)")
    : t("Download Page Video");
}

async function initPopup() {
  await loadLanguagePreference();
  applyI18n(document);
  await loadStoredSettings();
  populateQualityOptions([]);
  renderQueueLimitMenu();
  initExtensionUpdateUI();
  initSettingsInfoTooltips();

  // Header & Settings drawer event listeners
  els.openFolderBtn.addEventListener("click", handleOpenDownloadsFolder);
  els.settingsToggleBtn.addEventListener("click", () => {
    const opening = !settingsOpen;
    setSettingsOpen(opening);
    if (opening && settingsOpen) {
      void maybeAutoCheckExtensionUpdate();
    }
  });
  els.closeSettingsBtn.addEventListener("click", () => setSettingsOpen(false));
  if (els.languageSelect) {
    els.languageSelect.addEventListener("change", handleLanguageChange);
  }
  els.browseFolderBtn.addEventListener("click", handleBrowseDownloadFolder);
  els.resetFolderBtn.addEventListener("click", handleResetDownloadFolder);
  els.openFolderOnFinishCheckbox.addEventListener("change", handleOpenFolderOnFinishToggle);
  els.defaultQualitySelect.addEventListener("change", handleDefaultQualityChange);
  if (els.threadsInput) {
    els.threadsInput.addEventListener("input", handleThreadsInputLive);
    els.threadsInput.addEventListener("change", handleThreadsChange);
    els.threadsInput.addEventListener("blur", () => {
      if (els.threadsInput.value !== String(sanitizeThreads(userSettings.threads))) {
        void handleThreadsChange();
      }
    });
  }
  els.sendCookiesCheckbox.addEventListener("change", handleSendCookiesToggle);
  if (els.queueEnabledToggle) {
    els.queueEnabledToggle.addEventListener("change", handleQueueEnabledToggle);
  }
  if (els.queueMaxConcurrentSelect) {
    els.queueMaxConcurrentSelect.addEventListener("change", () =>
      handleQueueMaxConcurrentChange(els.queueMaxConcurrentSelect.value)
    );
  }
  els.updateToolsBtn.addEventListener("click", handleUpdateTools);
  els.checkExtUpdateBtn.addEventListener("click", handleExtUpdateClick);

  // Onboarding action buttons
  els.downloadCompanionBtn.addEventListener("click", () => {
    chrome.tabs.create({ url: COMPANION_DOWNLOAD_URL }, () => {
      void chrome.runtime.lastError;
    });
  });
  els.retryConnectionBtn.addEventListener("click", () => pingNativeHost({ fromRetry: true }));

  // Downloader action buttons (manual ↻ bypasses session cache & forces a fresh probe)
  els.qualitySelectBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleQualityMenu();
  });
  els.qualitySelectBtn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!qualityMenuOpen) {
        openQualityMenu();
      } else {
        moveQualityActiveIndex(event.key === "ArrowDown" ? 1 : -1);
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!qualityMenuOpen) {
        openQualityMenu();
      } else if (qualityActiveIndex >= 0 && qualityActiveIndex < qualityOptions.length) {
        setQualityValue(qualityOptions[qualityActiveIndex].value, { fromUser: true });
        closeQualityMenu({ focusTrigger: true });
      }
    } else if (event.key === "Escape" && qualityMenuOpen) {
      event.preventDefault();
      closeQualityMenu({ focusTrigger: true });
    }
  });
  if (els.queueLimitSelectBtn) {
    els.queueLimitSelectBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleQueueLimitMenu();
    });
    els.queueLimitSelectBtn.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!queueLimitMenuOpen) {
          openQueueLimitMenu();
        } else {
          moveQueueLimitActiveIndex(event.key === "ArrowDown" ? 1 : -1);
        }
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (!queueLimitMenuOpen) {
          openQueueLimitMenu();
        } else if (queueLimitActiveIndex >= 0 && queueLimitActiveIndex < QUEUE_LIMIT_OPTIONS.length) {
          const chosen = QUEUE_LIMIT_OPTIONS[queueLimitActiveIndex];
          closeQueueLimitMenu({ focusTrigger: true });
          void handleQueueMaxConcurrentChange(chosen.value);
        }
      } else if (event.key === "Escape" && queueLimitMenuOpen) {
        event.preventDefault();
        closeQueueLimitMenu({ focusTrigger: true });
      }
    });
  }
  document.addEventListener("click", (event) => {
    if (qualityMenuOpen && !els.qualityDropdown.contains(event.target)) {
      closeQualityMenu();
    }
    if (queueLimitMenuOpen && els.queueLimitDropdown && !els.queueLimitDropdown.contains(event.target)) {
      closeQueueLimitMenu();
    }
    if (activeInfoTipTrigger && !event.target.closest(".info-tip-btn")) {
      hideInfoTooltip();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && activeInfoTipTrigger && els.settingsInfoTooltip && !els.settingsInfoTooltip.hidden) {
      event.preventDefault();
      hideInfoTooltip();
      return;
    }
    if (qualityMenuOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeQualityMenu({ focusTrigger: true });
      } else if (document.activeElement !== els.qualitySelectBtn) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveQualityActiveIndex(event.key === "ArrowDown" ? 1 : -1);
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (qualityActiveIndex >= 0 && qualityActiveIndex < qualityOptions.length) {
            setQualityValue(qualityOptions[qualityActiveIndex].value, { fromUser: true });
            closeQualityMenu({ focusTrigger: true });
          }
        }
      }
      return;
    }
    if (queueLimitMenuOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeQueueLimitMenu({ focusTrigger: true });
      } else if (document.activeElement !== els.queueLimitSelectBtn) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveQueueLimitActiveIndex(event.key === "ArrowDown" ? 1 : -1);
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (queueLimitActiveIndex >= 0 && queueLimitActiveIndex < QUEUE_LIMIT_OPTIONS.length) {
            const chosen = QUEUE_LIMIT_OPTIONS[queueLimitActiveIndex];
            closeQueueLimitMenu({ focusTrigger: true });
            void handleQueueMaxConcurrentChange(chosen.value);
          }
        }
      }
    }
  });
  els.probeQualitiesBtn.addEventListener("click", () =>
    probeSiteQualities({ auto: false, forceRefresh: true })
  );

  els.downloadPageBtn.addEventListener("click", () =>
    triggerDownload({
      mode: "extractor",
      targetUrl: resolvedPageUrl,
      streamRole: "",
      variantResolution: "",
      referer: activeTab ? activeTab.url : "",
      origin: "",
      userAgent: navigator.userAgent,
      capturedCookieHeader: "",
      btn: els.downloadPageBtn
    })
  );

  els.clearStreamsBtn.addEventListener("click", async () => {
    if (!activeTab) return;
    await chrome.runtime.sendMessage({
      type: "CLEAR_TAB_STREAMS",
      tabId: activeTab.id,
      pageUrl: activeTab.url
    });
    currentStreams = [];
    isExtractorPrimary = true;
    tabResolvedFromCache = false;
    populateQualityOptions([], { preserveCurrentSelection: false });
    renderStreams([]);
    els.extractorSection.hidden = false;
    els.platformBadge.className = "mode-badge mode-extractor";
    els.platformBadge.textContent = t("PAGE EXTRACTOR");
    els.downloadPageBtn.className = "extractor-btn";
    els.downloadPageBtnText.textContent = t("Download Page Video");
    maybeAutoProbeOnOpen();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message) return;
    if (message.type === "JOBS_UPDATED" && Array.isArray(message.jobs)) {
      if (Array.isArray(message.queuedJobs)) {
        currentQueuedJobs = message.queuedJobs;
      }
      renderActiveDownloads(message.jobs);
    } else if (message.type === "QUEUE_UPDATED") {
      if (Array.isArray(message.queuedJobs)) {
        currentQueuedJobs = message.queuedJobs;
      }
      let settingsChanged = false;
      if (typeof message.queueEnabled === "boolean" && userSettings.queueEnabled !== message.queueEnabled) {
        userSettings.queueEnabled = message.queueEnabled;
        settingsChanged = true;
      }
      if (message.queueMaxConcurrent !== undefined) {
        const sanitized = sanitizeQueueMaxConcurrent(message.queueMaxConcurrent);
        if (userSettings.queueMaxConcurrent !== sanitized) {
          userSettings.queueMaxConcurrent = sanitized;
          settingsChanged = true;
        }
      }
      if (message.threads !== undefined) {
        const sanitizedThreads = sanitizeThreads(message.threads);
        if (userSettings.threads !== sanitizedThreads) {
          userSettings.threads = sanitizedThreads;
          settingsChanged = true;
        }
      }
      if (settingsChanged) {
        renderSettingsControls();
      }
      renderDownloadsAndQueue();
    }
  });

  // Load tab state and ping native host concurrently, then kick off non-blocking auto-probe & active jobs fetch
  await Promise.all([loadActiveTabState({ preserveSelections: false }), pingNativeHost({ fromRetry: false })]);
  void fetchQueueState();
  void fetchActiveJobs();
  maybeAutoProbeOnOpen();

  // Keep the Settings drawer open across a language-switch reload
  try {
    if (sessionStorage.getItem("mydvidReopenSettings") === "1") {
      setSettingsOpen(true);
    }
    sessionStorage.removeItem("mydvidReopenSettings");
  } catch {
    // ignore sessionStorage errors
  }
}

document.addEventListener("DOMContentLoaded", () =>
  initPopup().catch((err) => {
    showStatus(t("Initialization error: {msg}", { msg: err && err.message ? err.message : String(err) }), "error");
  })
);
