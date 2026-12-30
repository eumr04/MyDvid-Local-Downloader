/**
 * MyDvid Local Downloader — Shared Extension Build Configuration (config.js)
 *
 * Dual-Track Distribution Switch:
 * - IS_CWS_BUILD = false (Default — GitHub Edition):
 *     Unconstrained support across all sites, extractors, and HLS/DASH streams.
 * - IS_CWS_BUILD = true  (Store Edition — Chrome Web Store / Edge Add-ons):
 *     Excludes youtube.com and youtu.be from stream capture and disables the
 *     Page Extractor download button on YouTube tabs with a clear policy notice.
 */
export const IS_CWS_BUILD = false;

// Raw English string; wrap with t(...) at display sites so language switching works live.
export const CWS_YOUTUBE_POLICY_NOTICE = "YouTube downloads are disabled in the Store Edition";

/**
 * Checks whether a URL belongs to YouTube (youtube.com, *.youtube.com, youtu.be,
 * youtube-nocookie.com, and optionally googlevideo.com CDN hosts).
 */
export function isYouTubeDomainUrl(rawUrl, { includeCdn = false } = {}) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, "");
    if (
      h === "youtube.com" ||
      h.endsWith(".youtube.com") ||
      h === "youtu.be" ||
      h.endsWith(".youtu.be") ||
      h === "youtube-nocookie.com" ||
      h.endsWith(".youtube-nocookie.com")
    ) {
      return true;
    }
    if (includeCdn && (h === "googlevideo.com" || h.endsWith(".googlevideo.com"))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
