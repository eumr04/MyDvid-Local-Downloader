/**
 * MyDvid Local Downloader — Localization Module (i18n.js)
 *
 * Localizes the extension UI into English, Simplified Chinese, or Traditional
 * Chinese. In "auto" mode, follows the browser/system UI language:
 *   - zh-TW / zh-HK / zh-MO / zh-Hant -> Traditional Chinese
 *   - other zh-* (zh-CN, zh-SG, ...)  -> Simplified Chinese
 *   - any non-Chinese locale          -> English (verbatim, original behavior)
 * The Settings language selector can override this with a persisted preference.
 *
 * Detection order:
 *   1. chrome.i18n.getUILanguage()  — follows the browser/system UI language
 *   2. navigator.language / navigator.languages
 *
 * Usage:
 *   import { t, applyI18n, isChineseLocale } from "./i18n.js";
 *   t("Download Complete")                       -> "下载完成" / "下載完成"
 *   t("Total max connections: {total} (safe <= 16)", { total: 8 })
 *   applyI18n(document)  // translates static popup.html text, title, aria-label, data-tooltip
 */

const ZH_DICT = Object.freeze({
  // -------------------------------------------------------------------------
  // popup.html — static UI, tooltips, aria labels
  // -------------------------------------------------------------------------
  "Checking local Native Host...": "正在检测本地原生宿主...",
  "Open Downloads Folder": "打开下载文件夹",
  "Settings": "设置",
  "Clear captured streams for this tab": "清除此标签页捕获的流",
  "Clear": "清除",
  "Close Settings": "关闭设置",
  "Download Folder": "下载文件夹",
  "Browse...": "浏览...",
  "Reset all settings to defaults": "将所有设置恢复为默认值",
  "Reset": "重置",
  "Auto-Open Folder on Finish": "完成后自动打开文件夹",
  "About Auto-Open Folder on Finish": "关于「完成后自动打开文件夹」",
  "Automatically opens Windows Explorer and highlights the finished file when a download completes.": "下载完成时自动打开 Windows 资源管理器并高亮显示已下载的文件。",
  "Open folder & highlight file": "打开文件夹并高亮文件",
  "Reveal and highlight the finished file in Windows Explorer": "在 Windows 资源管理器中显示并高亮已完成的文件",
  "Default Quality": "默认画质",
  "Auto-Best": "自动最佳",
  "Audio Only (M4A/MP3)": "仅音频（M4A/MP3）",
  "Download Threads": "下载线程数",
  "About Download Threads": "关于「下载线程数」",
  "Parallel connections per video (yt-dlp -N). Higher speeds up single downloads, but high values with multiple active videos can trigger HTTP 429 limits.": "每个视频的并行连接数（yt-dlp -N）。数值越大，单个下载越快；但同时下载多个视频时，过高的数值可能触发 HTTP 429 限流。",
  "Total max connections: {total} (safe <= 16)": "最大总连接数：{total}（安全范围 ≤ 16）",
  "Total max connections: 8 (safe <= 16)": "最大总连接数：8（安全范围 ≤ 16）",
  "Download Queue Mode": "下载队列模式",
  "About Download Queue Mode": "关于「下载队列模式」",
  "Limits how many videos download at once to prevent websites from blocking your IP (HTTP 429), and auto-tunes Download Threads.": "限制同时下载的视频数量，避免网站封禁您的 IP（HTTP 429），并自动调整「下载线程数」。",
  "Limit parallel downloads & auto-tune threads": "限制并行下载数并自动调整线程",
  "Queue excess downloads and auto-tune Download Threads": "将超出的下载排队并自动调整下载线程数",
  "Max Concurrent Downloads": "最大同时下载数",
  "About Max Concurrent Downloads": "关于「最大同时下载数」",
  "Sets parallel downloads (1–5) and automatically adjusts Download Threads to keep total connections within a safe limit (<= 16).": "设置并行下载数（1–5），并自动调整「下载线程数」以将总连接数控制在安全范围内（≤ 16）。",
  "1 at a time": "每次 1 个",
  "2 parallel": "2 个并行",
  "3 parallel": "3 个并行",
  "4 parallel": "4 个并行",
  "5 parallel": "5 个并行",
  "Auto-tuned target: {rec} threads/video (max {maxConn} connections)": "自动调整目标：每个视频 {rec} 线程（最多 {maxConn} 个连接）",
  "Auto-tuned target: 8 threads/video (max 16 connections)": "自动调整目标：每个视频 8 线程（最多 16 个连接）",
  "Recommended: {rec} threads/video · Using manual override ({actual}T)": "推荐：每个视频 {rec} 线程 · 当前为手动设置（{actual}T）",
  "Include Browser Session Cookies": "包含浏览器会话 Cookie",
  "About Include Browser Session Cookies": "关于「包含浏览器会话 Cookie」",
  "Sends your active browser cookies to yt-dlp so private, age-restricted, or member-only videos can be downloaded.": "将当前浏览器的 Cookie 发送给 yt-dlp，以便下载私密、年龄限制或会员专属视频。",
  "Ephemeral local cookiejar for protected videos": "为受保护视频使用临时本地 Cookie 文件",
  "Send domain-scoped browser cookies to yt-dlp": "向 yt-dlp 发送按域名范围划分的浏览器 Cookie",
  "ENGINE & TOOLS": "引擎与工具",
  "EXTENSION UPDATE": "扩展更新",
  "Checking...": "检测中...",
  "Not detected": "未检测到",
  "Binary not found in PATH or config": "在 PATH 或配置中未找到可执行文件",
  "Check & Update Tools": "检查并更新工具",
  "Could not check tool versions.": "无法检查工具版本。",
  "Tool check failed: {msg}": "工具检测失败：{msg}",
  "Checking & Updating...": "正在检查并更新...",
  "Checking for yt-dlp, FFmpeg & Deno updates...": "正在检查 yt-dlp、FFmpeg 和 Deno 的更新...",
  "All tools are up to date": "所有工具均为最新版本",
  "Tool update failed.": "工具更新失败。",
  "Update error: {msg}": "更新出错：{msg}",
  "Ready to check": "准备检查",
  "Check for Updates": "检查更新",
  "Installed version v{ver}": "已安装版本 v{ver}",
  "Install Update": "安装更新",
  "Update available: v{ver}": "发现新版本：v{ver}",
  "Up to date (v{ver})": "已是最新版本（v{ver}）",
  "Check failed: {msg}": "检查失败：{msg}",
  "Installing...": "正在安装...",
  "Downloading & installing update...": "正在下载并安装更新...",
  "Update installed! Reloading...": "更新已安装！正在重新加载...",
  "Reloading...": "正在重新加载...",
  "Install failed: {msg}": "安装失败：{msg}",
  "Install error: {msg}": "安装出错：{msg}",
  "Unknown error": "未知错误",
  "Latest release missing tag_name.": "最新发行版缺少 tag_name。",
  "GitHub API HTTP {status}": "GitHub API 返回 HTTP {status}",
  "GitHub API unreachable": "无法访问 GitHub API",
  "fallback HTTP {status}": "回退请求 HTTP {status}",
  "Fallback HTTP {status}": "回退请求 HTTP {status}",
  "Remote manifest.json missing version.": "远程 manifest.json 缺少版本号。",
  "Quality": "画质",
  "Auto-Best (Up to 4K MP4)": "自动最佳（最高 4K MP4）",
  "Auto-Best ({tag} Max)": "自动最佳（最高 {tag}）",
  "{h}p 4K (MP4)": "{h}p 4K（MP4）",
  "{h}p QHD (MP4)": "{h}p QHD（MP4）",
  "1080p HD (MP4)": "1080p 高清（MP4）",
  "720p HD (MP4)": "720p 高清（MP4）",
  "720p Compact (MP4)": "720p 紧凑（MP4）",
  "{h}p (MP4)": "{h}p（MP4）",
  "Syncing available qualities...": "正在同步可用画质...",
  "Sync exact available site resolutions via yt-dlp": "通过 yt-dlp 同步站点实际可用的分辨率",

  // Onboarding card
  "SETUP REQUIRED": "需要设置",
  "Companion App Required": "需要安装配套程序",
  "MyDvid runs 100% locally on your PC and needs the lightweight Windows companion host.": "MyDvid 100% 在本机运行，需要安装轻量的 Windows 配套宿主程序。",
  "Download & extract the MyDvid Companion package.": "下载并解压 MyDvid 配套程序包。",
  "Double-click setup.bat to install dependencies (yt-dlp, FFmpeg, Python) and register the host.": "双击 setup.bat 安装依赖（yt-dlp、FFmpeg、Python）并注册宿主程序。",
  "Click Retry Connection below.": "点击下方「重试连接」。",
  "Download Companion App": "下载配套程序",
  "Retry Connection": "重试连接",

  // Queue bar / sections / badges / empty state
  "QUEUE · {running}/{maxConc} Active · {paused} Paused · {waiting} Waiting": "队列 · {running}/{maxConc} 进行中 · {paused} 已暂停 · {waiting} 等待中",
  "QUEUE · {running}/{maxConc} Active · {waiting} Waiting": "队列 · {running}/{maxConc} 进行中 · {waiting} 等待中",
  "QUEUE · 0/2 Active · 0 Waiting": "队列 · 0/2 进行中 · 0 等待中",
  "Max concurrent downloads": "最大同时下载数",
  "{threads}T/vid": "{threads} 线程/视频",
  "6T/vid": "6 线程/视频",
  "Auto-scaled fragment threads per video": "每个视频自动调整的分片线程数",
  "ACTIVE DOWNLOADS": "进行中的下载",
  "OPTION 1 · DETECTED STREAMS": "选项 1 · 检测到的流",
  "PAGE EXTRACTOR": "页面提取",
  "OPTION 2 · PAGE EXTRACTOR": "选项 2 · 页面提取",
  "Loading active tab...": "正在读取当前标签页...",
  "Download Page Video": "下载页面视频",
  "Download Video (Extractor)": "下载视频（提取器）",
  "Download Disabled (Store Edition)": "下载已禁用（商店版）",
  "Internal Browser Page": "浏览器内部页面",
  "Open an HTTP/HTTPS video page or course lecture to capture streams.": "请打开 HTTP/HTTPS 视频页面或课程讲座页面以捕获流。",

  // -------------------------------------------------------------------------
  // popup.js — dynamic text, status banners, job cards, stream cards
  // -------------------------------------------------------------------------
  "just now": "刚刚",
  "{sec}s ago": "{sec} 秒前",
  "{min}m ago": "{min} 分钟前",
  "{h}h ago": "{h} 小时前",
  "⚠ {total} total connections ({maxConc} × {threads}) — higher risk of HTTP 429 rate limits": "⚠ 总连接数 {total}（{maxConc} × {threads}）——更容易触发 HTTP 429 限流",
  "Max concurrent downloads: {label}": "最大同时下载数：{label}",
  "Download Threads: {actual}/video ({maxConc} × {actual} = {total} max connections)": "下载线程数：每个视频 {actual}（{maxConc} × {actual} = 最多 {total} 个连接）",
  "Connected to Native Host ({runtime})": "已连接原生宿主（{runtime}）",
  "Connected to MyDvid Companion App!": "已连接 MyDvid 配套程序！",
  "Native host not registered": "原生宿主未注册",
  "Companion App offline — run setup.bat (ID: {extId})": "配套程序离线 —— 请运行 setup.bat（扩展 ID：{extId}）",
  "Still not connected: {reason} (Ext ID: {extId})": "仍未连接：{reason}（扩展 ID：{extId}）",
  "Companion App check failed": "配套程序检测失败",
  "Connection check failed: {msg}": "连接检查失败：{msg}",
  "Opened folder: {path}": "已打开文件夹：{path}",
  "Could not open folder: {msg}": "无法打开文件夹：{msg}",
  "Open folder failed: {msg}": "打开文件夹失败：{msg}",
  "Host unavailable": "宿主不可用",
  "Choosing...": "选择中...",
  "Download folder updated: {path}": "下载文件夹已更新：{path}",
  "Folder selection cancelled.": "已取消文件夹选择。",
  "Folder picker error: {msg}": "文件夹选择出错：{msg}",
  "Reset ✓": "已重置 ✓",
  "Settings reset to defaults": "设置已恢复默认值",
  "Local settings reset; host reset failed: {msg}": "本地设置已重置；宿主重置失败：{msg}",
  "Reset error: {msg}": "重置出错：{msg}",
  "Probing available video resolutions via yt-dlp...": "正在通过 yt-dlp 探测可用视频分辨率...",
  "Synced {count} resolutions: {list}": "已同步 {count} 个分辨率：{list}",
  "Synced {count} resolution: {list}": "已同步 {count} 个分辨率：{list}",
  "No distinct video height tiers reported by extractor; keeping standard presets.": "提取器未返回明确的分辨率档位，保留标准预设。",
  "Resolution probe failed: {msg}": "分辨率探测失败：{msg}",
  "Probe error: {msg}": "探测出错：{msg}",

  // Job status labels
  "Starting...": "正在开始...",
  "Downloading": "下载中",
  "Merging...": "正在合并...",
  "Completed": "已完成",
  "Failed": "失败",
  "Paused · Offline": "已暂停 · 离线",
  "Cancelled": "已取消",
  "AUTO": "自动",
  "VARIANT_LOCKED": "锁定变体",
  "Video": "视频",

  // Job card buttons / tooltips / metrics
  "Resume download": "继续下载",
  "Retry / Resume download": "重试 / 继续下载",
  "Cancel download": "取消下载",
  "Resume failed: {msg}": "继续下载失败：{msg}",
  "Could not resume job.": "无法继续该任务。",
  "Click to reveal file in Explorer": "点击在资源管理器中显示文件",
  "Remove & delete partial files": "移除并删除部分文件",
  "Dismiss": "关闭",
  "ETA {eta}": "剩余 {eta}",
  "Waiting for internet — partial data saved": "等待网络连接 —— 已保存部分数据",
  "Remove from queue": "从队列中移除",
  "Queued Video": "排队中的视频",
  "Queued (#{pos})": "排队中（第 {pos} 位）",
  "Waiting for slot": "等待空闲槽位",

  // Trigger download feedback
  "Launching...": "正在启动...",
  "LOCKED VARIANT": "锁定变体",
  "Queued (#{pos}) — {qual}.": "已加入队列（第 {pos} 位）—— {qual}。",
  "Download started ({qual} • {threads}T{cookies}).": "下载已开始（{qual} • {threads}T{cookies}）。",
  " + Cookies": " + Cookie",
  "Launch failed: {msg} (Ext ID: {extId})": "启动失败：{msg}（扩展 ID：{extId}）",
  "Unexpected error: {msg}": "发生意外错误：{msg}",
  "Initialization error: {msg}": "初始化出错：{msg}",

  // Stream cards
  "MASTER": "主播放列表",
  "Master Playlist — multi-quality stream (uses selected Quality dropdown)": "主播放列表 —— 多画质流（使用所选画质）",
  "{protocol} AUDIO": "{protocol} 音频",
  "Audio-only rendition sub-playlist": "仅音频子播放列表",
  "{protocol} VARIANT": "{protocol} 变体",
  "Single-resolution variant stream (locks to this stream's detected resolution)": "单一分辨率变体流（锁定为此流检测到的分辨率）",
  "{protocol} STREAM": "{protocol} 流",
  "Captured stream playlist": "捕获的流播放列表",
  "Up to {h}p": "最高 {h}p",
  "{h}P": "{h}P",
  "Available in manifest: {list}": "清单中可用分辨率：{list}",
  "Download": "下载",
  "RECOMMENDED": "推荐",
  "Detected visible post link: {path}": "检测到可见的帖子链接：{path}",
  "You are on a main feed URL. Open a specific post/reel/video permalink first so yt-dlp knows which video to grab.": "当前位于主信息流页面。请先打开具体的帖子 / Reels / 视频链接，以便 yt-dlp 识别要下载的视频。",

  // -------------------------------------------------------------------------
  // config.js / background.js — policy notice, toasts, notifications, errors
  // -------------------------------------------------------------------------
  "YouTube downloads are disabled in the Store Edition": "商店版已禁用 YouTube 下载",
  "MyDvid Local Downloader": "MyDvid 本地下载器",
  "LOCAL": "本地",
  "Rate limited by server (HTTP 429/403): Too many simultaneous requests from your IP. Lower Max Concurrent downloads or Download Threads in Settings and wait 1–2 minutes before retrying.": "已被服务器限流（HTTP 429/403）：来自当前 IP 的并发请求过多。请在设置中降低「最大同时下载数」或「下载线程数」，并等待 1–2 分钟后重试。",
  "Download failed or was interrupted.": "下载失败或已中断。",
  "Download Failed": "下载失败",
  "Download Complete": "下载完成",
  "Download Cancelled": "下载已取消",
  "Download Paused (Offline)": "下载已暂停（离线）",
  "Connection Restored": "网络已恢复",
  "Resuming {count} paused downloads from saved progress.": "正在从已保存的进度恢复 {count} 个暂停的下载。",
  "Resuming {count} paused download from saved progress.": "正在从已保存的进度恢复 {count} 个暂停的下载。",
  "{title} — Waiting for internet; partial data saved.": "{title} —— 等待网络连接，已保存部分数据。",
  "Video download": "视频下载",
  "Download was cancelled.": "下载已取消。",
  "Cannot update while downloads are active, paused, or queued. Wait for them to finish or cancel them first.": "有下载正在进行、已暂停或排队中，无法更新。请等待其完成或先取消后再试。",
  "Empty response from Native Host.": "原生宿主返回空响应。",
  "Native polling port closed.": "原生轮询端口已关闭。",
  "Native polling port disconnected.": "原生轮询端口已断开。",
  "Native polling port timed out.": "原生轮询端口超时。",

  // -------------------------------------------------------------------------
  // native_host/bridge.py — common error messages surfaced in popup status bar
  // -------------------------------------------------------------------------
  "Invalid job_id.": "无效的任务 ID。",
  "Saved job specification not found; cannot resume.": "未找到已保存的任务信息，无法继续。",
  "Invalid saved job specification.": "已保存的任务信息无效。",
  "yt-dlp executable not found.": "未找到 yt-dlp 可执行文件。",
  "Resolution probe timed out after 25s.": "分辨率探测超时（25 秒）。",
  "open_folder is supported on Windows only.": "仅 Windows 支持打开文件夹。",
  "Cannot update tools while a download is in progress.": "有下载正在进行，无法更新工具。",
  "Cannot update extension while a download is in progress.": "有下载正在进行，无法更新扩展。",
  "Invalid update archive structure": "更新压缩包结构无效",
  "Invalid update archive URL path.": "更新压缩包地址路径无效。",
  "Download process terminated unexpectedly.": "下载进程意外终止。",
  "Cancelled by user": "用户已取消",
  "Failed to launch silent runner.py background process.": "启动后台 runner.py 进程失败。",
  "Missing directory path.": "缺少目录路径。",
  "Directory path is empty after sanitization.": "目录路径清理后为空。",
  "Directory path exceeds maximum length.": "目录路径超过最大长度。",
  "Missing target URL.": "缺少目标 URL。",
  "URL exceeds maximum allowed length (8192 chars).": "URL 超过最大允许长度（8192 字符）。",
  "Incomplete 4-byte Native Messaging length header.": "原生消息长度头不完整（不足 4 字节）。",
  "Truncated Native Messaging JSON payload.": "原生消息 JSON 负载被截断。",
  "Expected JSON object payload.": "原生消息负载应为 JSON 对象。",
  "Rejected directory path starting with '-'.": "拒绝以 '-' 开头的目录路径。",
  "Directory path must include a valid Windows drive or UNC root.": "目录路径必须包含有效的 Windows 盘符或 UNC 根路径。",
  "Download folder cannot be set inside MyDvidExt internal staging/cache directories.": "下载文件夹不能设置在 MyDvidExt 内部暂存/缓存目录中。",
  "Rejected URL starting with '-' (CLI option injection guard).": "拒绝以 '-' 开头的 URL（防止命令行参数注入）。",
  "Download cancelled (terminal window closed).": "下载已取消（终端窗口已关闭）。",
  "Download interrupted by user.": "下载被用户中断。",
  "Paused — waiting for internet connection...": "已暂停 —— 等待网络连接...",
  "Job specification not found (already executed or expired).": "未找到任务信息（已执行或已过期）。",
  "yt-dlp finished without producing a media file.": "yt-dlp 已结束但未生成媒体文件。",
  "Download cancelled by user (Ctrl+C).": "用户已取消下载（Ctrl+C）。",
  "Unexpected error in runner.py": "runner.py 发生意外错误",
  "Download cancelled or interrupted.": "下载已取消或中断。",

  // -------------------------------------------------------------------------
  // Detected streams — expandable URL panel & copy button
  // -------------------------------------------------------------------------
  "Expand link": "展开链接",
  "Collapse link": "折叠链接",
  "Copy link": "复制链接",
  "Copied!": "已复制！",
  "Copy failed": "复制失败",
  "Stream URL": "流链接",
  "Language": "语言",
  "Auto (System)": "跟随系统"
});

/**
 * Rich-text fragments containing inline markup (<strong>, <code>) that cannot be
 * translated by per-text-node lookup. Referenced via data-i18n-html attributes
 * and rendered via safe DOM node creation (no innerHTML).
 */
const ZH_RICH = Object.freeze({
  onboardingStep1: Object.freeze([
    "下载并解压 ",
    Object.freeze({ tag: "strong", text: "MyDvid 配套程序包" }),
    "。"
  ]),
  onboardingStep2: Object.freeze([
    "双击 ",
    Object.freeze({ tag: "code", text: "setup.bat" }),
    " 安装依赖（",
    Object.freeze({ tag: "code", text: "yt-dlp" }),
    "、",
    Object.freeze({ tag: "code", text: "FFmpeg" }),
    "、",
    Object.freeze({ tag: "code", text: "Python" }),
    "）并注册宿主程序。"
  ]),
  onboardingStep3: Object.freeze([
    "点击下方",
    Object.freeze({ tag: "strong", text: "「重试连接」" }),
    "。"
  ])
});

/**
 * Prefix patterns for dynamic backend error strings (e.g. "Update failed: xxx").
 * Only applied when an exact dictionary lookup misses, so UI titles and user
 * data are never accidentally rewritten.
 */
const ZH_ERROR_PREFIXES = Object.freeze([
  [/^Update failed:\s*/i, "更新失败："],
  [/^Selected path is not an existing directory:\s*/i, "所选路径不是有效目录："],
  [/^Download directory does not exist:\s*/i, "下载目录不存在："],
  [/^Missing required binaries in PATH:\s*/i, "PATH 中缺少必需的组件："],
  [/^Update URL must belong to\s*/i, "更新地址必须属于 "],
  [/^Failed to update cancelled job status:\s*/i, "更新已取消任务状态失败："],
  [/^Failed to read saved job specification:\s*/i, "读取已保存任务信息失败："],
  [/^Unknown action:\s*/i, "未知操作："],
  [/^Unsupported or malformed URL scheme:\s*/i, "不支持或格式错误的 URL 协议："],
  [/^Out-of-range threads value\s*/i, "线程数超出范围："],
  [/^Invalid threads value\s*/i, "无效的线程数："],
  [/^GitHub API HTTP\s*/i, "GitHub API HTTP "],
  [/^Unknown error:\s*/i, "未知错误："],
  [/^Invalid Native Messaging payload size:\s*(\d+)\s*bytes\.$/i, "无效的原生消息负载大小：$1 字节。"],
  [/^Unexpanded environment variable in directory path:\s*/i, "目录路径中存在未展开的环境变量："],
  [/^Directory path contains invalid character in segment\s+(.+)\.$/i, "目录路径段 $1 包含非法字符。"],
  [/^Directory path uses reserved Windows device name\s+(.+)\.$/i, "目录路径使用了 Windows 保留设备名 $1。"],
  [/^Unsafe archive entry:\s*/i, "不安全的压缩包条目："],
  [/^Path traversal in archive entry:\s*/i, "压缩包条目存在路径穿越："],
  [/^Download exited with code\s+(\d+)\.$/i, "下载退出，代码 $1。"],
  [/^Updated\s+/i, "已更新 "],
  [/^Check complete \((.+) not detected\)$/i, "检查完成（未检测到 $1）"]
]);

const ZH_TW_DICT = Object.freeze({
  // Traditional Chinese (Taiwan) — aligned with Microsoft Taiwan (zh-TW) UI terminology
  "Checking local Native Host...": "正在偵測本機原生宿主...",
  "Open Downloads Folder": "開啟下載資料夾",
  "Settings": "設定",
  "Clear captured streams for this tab": "清除此分頁擷取的串流",
  "Clear": "清除",
  "Close Settings": "關閉設定",
  "Download Folder": "下載資料夾",
  "Browse...": "瀏覽...",
  "Reset all settings to defaults": "將所有設定恢復為預設值",
  "Reset": "重設",
  "Auto-Open Folder on Finish": "完成後自動開啟資料夾",
  "About Auto-Open Folder on Finish": "關於「完成後自動開啟資料夾」",
  "Automatically opens Windows Explorer and highlights the finished file when a download completes.": "下載完成時自動開啟 Windows 檔案總管並醒目顯示已下載的檔案。",
  "Open folder & highlight file": "開啟資料夾並醒目顯示檔案",
  "Reveal and highlight the finished file in Windows Explorer": "在 Windows 檔案總管中顯示並標示已完成的檔案",
  "Default Quality": "預設畫質",
  "Auto-Best": "自動最佳",
  "Audio Only (M4A/MP3)": "僅音訊（M4A/MP3）",
  "Download Threads": "下載執行緒數",
  "About Download Threads": "關於「下載執行緒數」",
  "Parallel connections per video (yt-dlp -N). Higher speeds up single downloads, but high values with multiple active videos can trigger HTTP 429 limits.": "每個影片的並行連線數（yt-dlp -N）。數值越大，單一影片下載越快；但同時下載多個影片時，過高的數值可能觸發 HTTP 429 限流。",
  "Total max connections: {total} (safe <= 16)": "最大總連線數：{total}（安全範圍 ≤ 16）",
  "Total max connections: 8 (safe <= 16)": "最大總連線數：8（安全範圍 ≤ 16）",
  "Download Queue Mode": "下載佇列模式",
  "About Download Queue Mode": "關於「下載佇列模式」",
  "Limits how many videos download at once to prevent websites from blocking your IP (HTTP 429), and auto-tunes Download Threads.": "限制同時下載的影片數量，避免網站封鎖您的 IP（HTTP 429），並自動調整「下載執行緒數」。",
  "Limit parallel downloads & auto-tune threads": "限制並行下載數並自動調整執行緒",
  "Queue excess downloads and auto-tune Download Threads": "將超出的下載排入佇列並自動調整下載執行緒數",
  "Max Concurrent Downloads": "最大同時下載數",
  "About Max Concurrent Downloads": "關於「最大同時下載數」",
  "Sets parallel downloads (1–5) and automatically adjusts Download Threads to keep total connections within a safe limit (<= 16).": "設定並行下載數（1–5），並自動調整「下載執行緒數」以將總連線數控制在安全範圍內（≤ 16）。",
  "1 at a time": "每次 1 個",
  "2 parallel": "2 個並行",
  "3 parallel": "3 個並行",
  "4 parallel": "4 個並行",
  "5 parallel": "5 個並行",
  "Auto-tuned target: {rec} threads/video (max {maxConn} connections)": "自動調整目標：每個影片 {rec} 執行緒（最多 {maxConn} 個連線）",
  "Auto-tuned target: 8 threads/video (max 16 connections)": "自動調整目標：每個影片 8 執行緒（最多 16 個連線）",
  "Recommended: {rec} threads/video · Using manual override ({actual}T)": "建議：每個影片 {rec} 執行緒 · 目前為手動設定（{actual}T）",
  "Include Browser Session Cookies": "包含瀏覽器工作階段 Cookie",
  "About Include Browser Session Cookies": "關於「包含瀏覽器工作階段 Cookie」",
  "Sends your active browser cookies to yt-dlp so private, age-restricted, or member-only videos can be downloaded.": "將目前瀏覽器的 Cookie 傳送給 yt-dlp，以便下載私密、年齡限制或會員專屬影片。",
  "Ephemeral local cookiejar for protected videos": "為受保護影片使用暫存本機 Cookie 檔案",
  "Send domain-scoped browser cookies to yt-dlp": "向 yt-dlp 傳送按網域範圍劃分的瀏覽器 Cookie",
  "ENGINE & TOOLS": "引擎與工具",
  "EXTENSION UPDATE": "擴充功能更新",
  "Checking...": "檢查中...",
  "Not detected": "未偵測到",
  "Binary not found in PATH or config": "在 PATH 或設定中未找到可執行檔",
  "Check & Update Tools": "檢查並更新工具",
  "Could not check tool versions.": "無法檢查工具版本。",
  "Tool check failed: {msg}": "工具檢查失敗：{msg}",
  "Checking & Updating...": "正在檢查並更新...",
  "Checking for yt-dlp, FFmpeg & Deno updates...": "正在檢查 yt-dlp、FFmpeg 和 Deno 的更新...",
  "All tools are up to date": "所有工具均為最新版本",
  "Tool update failed.": "工具更新失敗。",
  "Update error: {msg}": "更新出錯：{msg}",
  "Ready to check": "準備檢查",
  "Check for Updates": "檢查更新",
  "Installed version v{ver}": "已安裝版本 v{ver}",
  "Install Update": "安裝更新",
  "Update available: v{ver}": "發現新版本：v{ver}",
  "Up to date (v{ver})": "已是最新版本（v{ver}）",
  "Check failed: {msg}": "檢查失敗：{msg}",
  "Installing...": "正在安裝...",
  "Downloading & installing update...": "正在下載並安裝更新...",
  "Update installed! Reloading...": "更新已安裝！正在重新載入...",
  "Reloading...": "正在重新載入...",
  "Install failed: {msg}": "安裝失敗：{msg}",
  "Install error: {msg}": "安裝出錯：{msg}",
  "Unknown error": "未知錯誤",
  "Latest release missing tag_name.": "最新發行版缺少 tag_name。",
  "GitHub API HTTP {status}": "GitHub API 傳回 HTTP {status}",
  "GitHub API unreachable": "無法存取 GitHub API",
  "fallback HTTP {status}": "備援請求 HTTP {status}",
  "Fallback HTTP {status}": "備援請求 HTTP {status}",
  "Remote manifest.json missing version.": "遠端 manifest.json 缺少版本號。",
  "Quality": "畫質",
  "Auto-Best (Up to 4K MP4)": "自動最佳（最高 4K MP4）",
  "Auto-Best ({tag} Max)": "自動最佳（最高 {tag}）",
  "{h}p 4K (MP4)": "{h}p 4K（MP4）",
  "{h}p QHD (MP4)": "{h}p QHD（MP4）",
  "1080p HD (MP4)": "1080p 高畫質（MP4）",
  "720p HD (MP4)": "720p 高畫質（MP4）",
  "720p Compact (MP4)": "720p 精簡（MP4）",
  "{h}p (MP4)": "{h}p（MP4）",
  "Syncing available qualities...": "正在同步可用畫質...",
  "Sync exact available site resolutions via yt-dlp": "透過 yt-dlp 同步網站實際可用的解析度",
  "SETUP REQUIRED": "需要設定",
  "Companion App Required": "需要安裝配套程式",
  "MyDvid runs 100% locally on your PC and needs the lightweight Windows companion host.": "MyDvid 100% 在本機執行，需要安裝輕量的 Windows 配套宿主程式。",
  "Download & extract the MyDvid Companion package.": "下載並解壓縮 MyDvid 配套程式包。",
  "Double-click setup.bat to install dependencies (yt-dlp, FFmpeg, Python) and register the host.": "按兩下 setup.bat 安裝相依套件（yt-dlp、FFmpeg、Python）並註冊宿主程式。",
  "Click Retry Connection below.": "點選下方「重試連線」。",
  "Download Companion App": "下載配套程式",
  "Retry Connection": "重試連線",
  "QUEUE · {running}/{maxConc} Active · {paused} Paused · {waiting} Waiting": "佇列 · {running}/{maxConc} 進行中 · {paused} 已暫停 · {waiting} 等待中",
  "QUEUE · {running}/{maxConc} Active · {waiting} Waiting": "佇列 · {running}/{maxConc} 進行中 · {waiting} 等待中",
  "QUEUE · 0/2 Active · 0 Waiting": "佇列 · 0/2 進行中 · 0 等待中",
  "Max concurrent downloads": "最大同時下載數",
  "{threads}T/vid": "{threads} 執行緒/影片",
  "6T/vid": "6 執行緒/影片",
  "Auto-scaled fragment threads per video": "每個影片自動調整的分片執行緒數",
  "ACTIVE DOWNLOADS": "進行中的下載",
  "OPTION 1 · DETECTED STREAMS": "選項 1 · 偵測到的串流",
  "PAGE EXTRACTOR": "頁面提取",
  "OPTION 2 · PAGE EXTRACTOR": "選項 2 · 頁面提取",
  "Loading active tab...": "正在讀取目前分頁...",
  "Download Page Video": "下載頁面影片",
  "Download Video (Extractor)": "下載影片（提取器）",
  "Download Disabled (Store Edition)": "下載已停用（商店版）",
  "Internal Browser Page": "瀏覽器內部頁面",
  "Open an HTTP/HTTPS video page or course lecture to capture streams.": "請開啟 HTTP/HTTPS 影片頁面或課程講座頁面以擷取串流。",
  "just now": "剛剛",
  "{sec}s ago": "{sec} 秒前",
  "{min}m ago": "{min} 分鐘前",
  "{h}h ago": "{h} 小時前",
  "⚠ {total} total connections ({maxConc} × {threads}) — higher risk of HTTP 429 rate limits": "⚠ 總連線數 {total}（{maxConc} × {threads}）——更容易觸發 HTTP 429 限流",
  "Max concurrent downloads: {label}": "最大同時下載數：{label}",
  "Download Threads: {actual}/video ({maxConc} × {actual} = {total} max connections)": "下載執行緒數：每個影片 {actual}（{maxConc} × {actual} = 最多 {total} 個連線）",
  "Connected to Native Host ({runtime})": "已連線原生宿主（{runtime}）",
  "Connected to MyDvid Companion App!": "已連線 MyDvid 配套程式！",
  "Native host not registered": "原生宿主未註冊",
  "Companion App offline — run setup.bat (ID: {extId})": "配套程式離線 —— 請執行 setup.bat（擴充功能 ID：{extId}）",
  "Still not connected: {reason} (Ext ID: {extId})": "仍未連線：{reason}（擴充功能 ID：{extId}）",
  "Companion App check failed": "配套程式檢查失敗",
  "Connection check failed: {msg}": "連線檢查失敗：{msg}",
  "Opened folder: {path}": "已開啟資料夾：{path}",
  "Could not open folder: {msg}": "無法開啟資料夾：{msg}",
  "Open folder failed: {msg}": "開啟資料夾失敗：{msg}",
  "Host unavailable": "宿主不可用",
  "Choosing...": "選擇中...",
  "Download folder updated: {path}": "下載資料夾已更新：{path}",
  "Folder selection cancelled.": "已取消資料夾選擇。",
  "Folder picker error: {msg}": "資料夾選擇出錯：{msg}",
  "Reset ✓": "已重設 ✓",
  "Settings reset to defaults": "設定已恢復預設值",
  "Local settings reset; host reset failed: {msg}": "本機設定已重設；宿主重設失敗：{msg}",
  "Reset error: {msg}": "重設出錯：{msg}",
  "Probing available video resolutions via yt-dlp...": "正在透過 yt-dlp 探測可用影片解析度...",
  "Synced {count} resolutions: {list}": "已同步 {count} 個解析度：{list}",
  "Synced {count} resolution: {list}": "已同步 {count} 個解析度：{list}",
  "No distinct video height tiers reported by extractor; keeping standard presets.": "提取器未傳回明確的解析度檔位，保留標準預設。",
  "Resolution probe failed: {msg}": "解析度探測失敗：{msg}",
  "Probe error: {msg}": "探測出錯：{msg}",
  "Starting...": "正在開始...",
  "Downloading": "下載中",
  "Merging...": "正在合併...",
  "Completed": "已完成",
  "Failed": "失敗",
  "Paused · Offline": "已暫停 · 離線",
  "Cancelled": "已取消",
  "AUTO": "自動",
  "VARIANT_LOCKED": "鎖定變體",
  "Video": "影片",
  "Resume download": "繼續下載",
  "Retry / Resume download": "重試 / 繼續下載",
  "Cancel download": "取消下載",
  "Resume failed: {msg}": "繼續下載失敗：{msg}",
  "Could not resume job.": "無法繼續該任務。",
  "Click to reveal file in Explorer": "點選在檔案總管中顯示檔案",
  "Remove & delete partial files": "移除並刪除部分檔案",
  "Dismiss": "關閉",
  "ETA {eta}": "剩餘 {eta}",
  "Waiting for internet — partial data saved": "等待網路連線 —— 已儲存部分資料",
  "Remove from queue": "從佇列中移除",
  "Queued Video": "排隊中的影片",
  "Queued (#{pos})": "排隊中（第 {pos} 位）",
  "Waiting for slot": "等待空閒槽位",
  "Launching...": "正在啟動...",
  "LOCKED VARIANT": "鎖定變體",
  "Queued (#{pos}) — {qual}.": "已加入佇列（第 {pos} 位）—— {qual}。",
  "Download started ({qual} • {threads}T{cookies}).": "下載已開始（{qual} • {threads}T{cookies}）。",
  " + Cookies": " + Cookie",
  "Launch failed: {msg} (Ext ID: {extId})": "啟動失敗：{msg}（擴充功能 ID：{extId}）",
  "Unexpected error: {msg}": "發生意外錯誤：{msg}",
  "Initialization error: {msg}": "初始化出錯：{msg}",
  "MASTER": "主播放清單",
  "Master Playlist — multi-quality stream (uses selected Quality dropdown)": "主播放清單 —— 多畫質串流（使用所選畫質）",
  "{protocol} AUDIO": "{protocol} 音訊",
  "Audio-only rendition sub-playlist": "僅音訊子播放清單",
  "{protocol} VARIANT": "{protocol} 變體",
  "Single-resolution variant stream (locks to this stream's detected resolution)": "單一解析度變體串流（鎖定為此串流偵測到的解析度）",
  "{protocol} STREAM": "{protocol} 串流",
  "Captured stream playlist": "擷取的串流播放清單",
  "Up to {h}p": "最高 {h}p",
  "{h}P": "{h}P",
  "Available in manifest: {list}": "清單中可用解析度：{list}",
  "Download": "下載",
  "RECOMMENDED": "推薦",
  "Detected visible post link: {path}": "偵測到可見的貼文連結：{path}",
  "You are on a main feed URL. Open a specific post/reel/video permalink first so yt-dlp knows which video to grab.": "目前位於主動態牆頁面。請先開啟具體的貼文 / Reels / 影片連結，以便 yt-dlp 識別要下載的影片。",
  "YouTube downloads are disabled in the Store Edition": "商店版已停用 YouTube 下載",
  "MyDvid Local Downloader": "MyDvid 本機下載器",
  "LOCAL": "本機",
  "Rate limited by server (HTTP 429/403): Too many simultaneous requests from your IP. Lower Max Concurrent downloads or Download Threads in Settings and wait 1–2 minutes before retrying.": "已被伺服器限流（HTTP 429/403）：來自目前 IP 的同時請求過多。請在設定中降低「最大同時下載數」或「下載執行緒數」，並等待 1–2 分鐘後重試。",
  "Download failed or was interrupted.": "下載失敗或已中斷。",
  "Download Failed": "下載失敗",
  "Download Complete": "下載完成",
  "Download Cancelled": "下載已取消",
  "Download Paused (Offline)": "下載已暫停（離線）",
  "Connection Restored": "網路已恢復",
  "Resuming {count} paused downloads from saved progress.": "正在從已儲存的進度恢復 {count} 個暫停的下載。",
  "Resuming {count} paused download from saved progress.": "正在從已儲存的進度恢復 {count} 個暫停的下載。",
  "{title} — Waiting for internet; partial data saved.": "{title} —— 等待網路連線，已儲存部分資料。",
  "Video download": "影片下載",
  "Download was cancelled.": "下載已取消。",
  "Cannot update while downloads are active, paused, or queued. Wait for them to finish or cancel them first.": "有下載正在進行、已暫停或排隊中，無法更新。請等待其完成或先取消後再試。",
  "Empty response from Native Host.": "原生宿主傳回空回應。",
  "Native polling port closed.": "原生輪詢連接埠已關閉。",
  "Native polling port disconnected.": "原生輪詢連接埠已中斷連線。",
  "Native polling port timed out.": "原生輪詢連接埠逾時。",
  "Invalid job_id.": "無效的任務 ID。",
  "Saved job specification not found; cannot resume.": "未找到已儲存的任務資訊，無法繼續。",
  "Invalid saved job specification.": "已儲存的任務資訊無效。",
  "yt-dlp executable not found.": "未找到 yt-dlp 可執行檔。",
  "Resolution probe timed out after 25s.": "解析度探測逾時（25 秒）。",
  "open_folder is supported on Windows only.": "僅 Windows 支援開啟資料夾。",
  "Cannot update tools while a download is in progress.": "有下載正在進行，無法更新工具。",
  "Cannot update extension while a download is in progress.": "有下載正在進行，無法更新擴充功能。",
  "Invalid update archive structure": "更新壓縮檔結構無效",
  "Invalid update archive URL path.": "更新壓縮檔網址路徑無效。",
  "Download process terminated unexpectedly.": "下載處理程序意外終止。",
  "Cancelled by user": "使用者已取消",
  "Failed to launch silent runner.py background process.": "啟動背景 runner.py 處理程序失敗。",
  "Missing directory path.": "缺少目錄路徑。",
  "Directory path is empty after sanitization.": "目錄路徑清理後為空。",
  "Directory path exceeds maximum length.": "目錄路徑超過最大長度。",
  "Missing target URL.": "缺少目標 URL。",
  "URL exceeds maximum allowed length (8192 chars).": "URL 超過最大允許長度（8192 字元）。",
  "Incomplete 4-byte Native Messaging length header.": "原生訊息長度標頭不完整（不足 4 位元組）。",
  "Truncated Native Messaging JSON payload.": "原生訊息 JSON 負載遭到截斷。",
  "Expected JSON object payload.": "原生訊息負載應為 JSON 物件。",
  "Rejected directory path starting with '-'.": "已拒絕以 '-' 開頭的目錄路徑。",
  "Directory path must include a valid Windows drive or UNC root.": "目錄路徑必須包含有效的 Windows 磁碟機代號或 UNC 根路徑。",
  "Download folder cannot be set inside MyDvidExt internal staging/cache directories.": "下載資料夾不可設定在 MyDvidExt 內部暫存/快取目錄中。",
  "Rejected URL starting with '-' (CLI option injection guard).": "已拒絕以 '-' 開頭的 URL（命令列引數注入防護）。",
  "Download cancelled (terminal window closed).": "下載已取消（終端機視窗已關閉）。",
  "Download interrupted by user.": "下載已由使用者中斷。",
  "Paused — waiting for internet connection...": "已暫停 —— 等待網路連線...",
  "Job specification not found (already executed or expired).": "未找到任務資訊（已執行或已過期）。",
  "yt-dlp finished without producing a media file.": "yt-dlp 已結束但未產生媒體檔案。",
  "Download cancelled by user (Ctrl+C).": "使用者已取消下載（Ctrl+C）。",
  "Unexpected error in runner.py": "runner.py 發生意外錯誤",
  "Download cancelled or interrupted.": "下載已取消或中斷。",
  "Expand link": "展開連結",
  "Collapse link": "摺疊連結",
  "Copy link": "複製連結",
  "Copied!": "已複製！",
  "Copy failed": "複製失敗",
  "Stream URL": "串流連結",
  "Language": "語言",
  "Auto (System)": "跟隨系統"
});

const ZH_TW_RICH = Object.freeze({
  onboardingStep1: Object.freeze([
    "下載並解壓縮 ",
    Object.freeze({ tag: "strong", text: "MyDvid 配套程式包" }),
    "。"
  ]),
  onboardingStep2: Object.freeze([
    "按兩下 ",
    Object.freeze({ tag: "code", text: "setup.bat" }),
    " 安裝相依套件（",
    Object.freeze({ tag: "code", text: "yt-dlp" }),
    "、",
    Object.freeze({ tag: "code", text: "FFmpeg" }),
    "、",
    Object.freeze({ tag: "code", text: "Python" }),
    "）並註冊宿主程式。"
  ]),
  onboardingStep3: Object.freeze([
    "點選下方",
    Object.freeze({ tag: "strong", text: "「重試連線」" }),
    "。"
  ])
});

const ZH_TW_ERROR_PREFIXES = Object.freeze([
  [/^Update failed:\s*/i, "更新失敗："],
  [/^Selected path is not an existing directory:\s*/i, "所選路徑不是有效目錄："],
  [/^Download directory does not exist:\s*/i, "下載目錄不存在："],
  [/^Missing required binaries in PATH:\s*/i, "PATH 中缺少必需的元件："],
  [/^Update URL must belong to\s*/i, "更新網址必須屬於 "],
  [/^Failed to update cancelled job status:\s*/i, "更新已取消任務狀態失敗："],
  [/^Failed to read saved job specification:\s*/i, "讀取已儲存任務資訊失敗："],
  [/^Unknown action:\s*/i, "未知操作："],
  [/^Unsupported or malformed URL scheme:\s*/i, "不支援或格式錯誤的 URL 通訊協定："],
  [/^Out-of-range threads value\s*/i, "執行緒數超出範圍："],
  [/^Invalid threads value\s*/i, "無效的執行緒數："],
  [/^GitHub API HTTP\s*/i, "GitHub API HTTP "],
  [/^Unknown error:\s*/i, "未知錯誤："],
  [/^Invalid Native Messaging payload size:\s*(\d+)\s*bytes\.$/i, "無效的原生訊息負載大小：$1 位元組。"],
  [/^Unexpanded environment variable in directory path:\s*/i, "目錄路徑中存在未展開的環境變數："],
  [/^Directory path contains invalid character in segment\s+(.+)\.$/i, "目錄路徑區段 $1 包含無效字元。"],
  [/^Directory path uses reserved Windows device name\s+(.+)\.$/i, "目錄路徑使用了 Windows 保留裝置名稱 $1。"],
  [/^Unsafe archive entry:\s*/i, "不安全的壓縮檔項目："],
  [/^Path traversal in archive entry:\s*/i, "壓縮檔項目存在路徑穿越："],
  [/^Download exited with code\s+(\d+)\.$/i, "下載失敗，退出代碼 $1。"],
  [/^Updated\s+/i, "已更新 "],
  [/^Check complete \((.+) not detected\)$/i, "檢查完成（未偵測到 $1）"]
]);

/**
 * Language preference stored in chrome.storage.local.
 *   "auto"   — follow browser/system UI language (detected automatically)
 *   "zh"     — force Simplified Chinese
 *   "zh-TW"  — force Traditional Chinese
 *   "en"     — force English
 */
export const LANGUAGE_PREF_KEY = "mydvidLanguagePref";
let languageOverride = "auto";

function normalizeLanguagePref(value) {
  return value === "zh" || value === "zh-TW" || value === "en" ? value : "auto";
}

export function getLanguagePreference() {
  return languageOverride;
}

export function setLanguagePreference(value) {
  languageOverride = normalizeLanguagePref(value);
  return languageOverride;
}

/**
 * Resolves a BCP 47 UI language tag to "zh-CN", "zh-TW", or null (English)
 * using standard Intl.Locale parsing and maximize() for missing script subtags.
 * Explicit script subtags (Hans / Hant) always take precedence over region.
 */
export function resolveChineseLocaleTag(rawTag) {
  if (typeof rawTag !== "string") return null;
  const normalized = rawTag.trim().replace(/_/g, "-");
  if (!normalized) return null;

  if (typeof Intl !== "undefined" && typeof Intl.Locale === "function") {
    try {
      const parsed = new Intl.Locale(normalized);
      if (parsed.language !== "zh") return null;
      const script = parsed.script || parsed.maximize().script;
      if (script === "Hant") return "zh-TW";
      if (script === "Hans") return "zh-CN";
      const region = (parsed.region || "").toUpperCase();
      return region === "TW" || region === "HK" || region === "MO" ? "zh-TW" : "zh-CN";
    } catch {
      return null;
    }
  }

  const parts = normalized.toLowerCase().split("-");
  if (parts[0] !== "zh") return null;
  const subtags = parts.slice(1);
  if (subtags.includes("hans")) return "zh-CN";
  if (subtags.includes("hant")) return "zh-TW";
  if (subtags.some((s) => s === "tw" || s === "hk" || s === "mo")) return "zh-TW";
  return "zh-CN";
}

/**
 * Resolves the active Chinese variant ("zh-CN" or "zh-TW") for auto mode,
 * or null when the effective UI language is English.
 */
export function getActiveChineseLocale() {
  if (languageOverride === "zh") return "zh-CN";
  if (languageOverride === "zh-TW") return "zh-TW";
  if (languageOverride === "en") return null;
  return resolveChineseLocaleTag(detectUILanguage());
}

export async function loadLanguagePreference() {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      const stored = await chrome.storage.local.get(LANGUAGE_PREF_KEY);
      return setLanguagePreference(stored && stored[LANGUAGE_PREF_KEY]);
    }
  } catch {
    // ignore storage errors; keep "auto"
  }
  return setLanguagePreference("auto");
}

export async function saveLanguagePreference(value) {
  const pref = setLanguagePreference(value);
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [LANGUAGE_PREF_KEY]: pref });
    }
  } catch {
    // ignore storage errors; in-memory override still applies
  }
  return pref;
}

export function detectUILanguage() {
  try {
    if (typeof chrome !== "undefined" && chrome.i18n && typeof chrome.i18n.getUILanguage === "function") {
      const uiLang = chrome.i18n.getUILanguage();
      if (uiLang) return uiLang;
    }
  } catch {
    //chrome.i18n unavailable outside extension context
  }
  try {
    if (typeof navigator !== "undefined") {
      if (navigator.language) return navigator.language;
      if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
        return navigator.languages[0];
      }
    }
  } catch {
    // ignore
  }
  return "";
}

export function isChineseLocale() {
  return getActiveChineseLocale() !== null;
}

function interpolate(str, vars) {
  if (!vars || !str.includes("{")) return str;
  return str.replace(/\{(\w+)\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined
      ? String(vars[key])
      : match;
  });
}

function translateErrorPrefix(en, prefixes) {
  for (const [pattern, zh] of prefixes) {
    if (pattern.test(en)) {
      return en.replace(pattern, zh);
    }
  }
  return null;
}

/**
 * Translates an English UI message into Simplified or Traditional Chinese when
 * the active locale is Chinese. Supports {name} placeholders via `vars`.
 * Untranslated strings pass through unchanged (safe fallback).
 */
export function t(template, vars) {
  const en = template === null || template === undefined ? "" : String(template);
  const locale = getActiveChineseLocale();
  if (!locale) return interpolate(en, vars);

  const dict = locale === "zh-TW" ? ZH_TW_DICT : ZH_DICT;
  const prefixes = locale === "zh-TW" ? ZH_TW_ERROR_PREFIXES : ZH_ERROR_PREFIXES;
  let zh = dict[en];
  if (zh === undefined) {
    zh = translateErrorPrefix(en, prefixes);
  }
  return interpolate(zh === null || zh === undefined ? en : zh, vars);
}

/**
 * Translates a single DOM text/attribute value, preserving surrounding whitespace.
 */
function translateText(raw, dict) {
  if (!raw || typeof raw !== "string") return raw;
  const leading = raw.match(/^\s*/)[0];
  const trailing = raw.match(/\s*$/)[0];
  const core = raw.slice(leading.length, raw.length - trailing.length);
  if (!core) return raw;
  const mapped = dict[core];
  if (mapped === undefined) return raw;
  return leading + mapped + trailing;
}

const TRANSLATABLE_ATTRS = ["title", "aria-label", "data-tooltip", "placeholder", "alt"];
const ALLOWED_RICH_TAGS = Object.freeze(new Set(["strong", "code"]));

/**
 * Renders frozen rich-text token segments into `el` using safe DOM nodes
 * (createTextNode / createElement + textContent) with zero innerHTML usage.
 */
function renderRichSegments(el, segments) {
  const doc = el.ownerDocument || document;
  const frag = doc.createDocumentFragment();
  for (const seg of segments) {
    if (typeof seg === "string") {
      frag.appendChild(doc.createTextNode(seg));
    } else if (seg && ALLOWED_RICH_TAGS.has(seg.tag)) {
      const node = doc.createElement(seg.tag);
      node.textContent = seg.text;
      frag.appendChild(node);
    }
  }
  el.replaceChildren(frag);
}

/**
 * Applies dictionary translations to static DOM text nodes and accessibility /
 * tooltip attributes once at popup startup. Dynamic content is translated via t().
 */
export function applyI18n(root = document) {
  const locale = getActiveChineseLocale();
  if (!locale) return;
  const dict = locale === "zh-TW" ? ZH_TW_DICT : ZH_DICT;
  const richDict = locale === "zh-TW" ? ZH_TW_RICH : ZH_RICH;
  if (root && root.documentElement) {
    root.documentElement.lang = locale;
  }
  if (typeof document === "undefined" || typeof document.createTreeWalker !== "function") return;

  const richNodes = root.querySelectorAll ? root.querySelectorAll("[data-i18n-html]") : [];
  for (const el of richNodes) {
    const key = el.getAttribute("data-i18n-html");
    if (key && richDict[key]) renderRichSegments(el, richDict[key]);
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("script, style")) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const raw = node.nodeValue;
    const mapped = translateText(raw, dict);
    if (mapped !== raw) node.nodeValue = mapped;
  }

  const elements = root.querySelectorAll ? root.querySelectorAll("*") : [];
  for (const el of elements) {
    for (const attr of TRANSLATABLE_ATTRS) {
      if (!el.hasAttribute(attr)) continue;
      const raw = el.getAttribute(attr);
      const mapped = translateText(raw, dict);
      if (mapped !== raw) el.setAttribute(attr, mapped);
    }
  }
}
