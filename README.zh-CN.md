# MyDvid 本地下载器

[English](README.md) | 简体中文

**适用于 Windows 的 100% 本地、零遥测 HLS/DASH 与平台视频下载器**
由 Manifest V3 Chromium 扩展 + 原生消息宿主（`com.mydvid.host`）+ `yt-dlp` + `FFmpeg` 驱动。

---

## v1.3.2 新特性

- **完整中文本地化（简体中文 / 繁體中文）与语言切换器：** 根据浏览器/Windows 语言自动切换简体或繁体中文（`Intl.Locale` + `GetUserPreferredUILanguages`），在「设置」顶部提供带地球图标与原生语言名称保护的**语言**选择器（`跟随系统` / `English` / `简体中文` / `繁體中文`），原生宿主采用规范英文 JSON 协议并由客户端统一本地化，支持本地文件夹选择弹窗标题随所选语言同步。
- **流链接展开与一键复制：** 每条检测到的流卡片均支持展开查看完整 `.m3u8` / `.mpd` 链接并一键复制到剪贴板。
- **网络弹性恢复与分级暂存回收：** 网络断开时保留 `.part` 暂存文件（`--socket-timeout 10 --continue`），将活动任务暂停为 `paused_offline` 并冻结队列，网络恢复后跨越 MV3 Service Worker 唤醒自动续传，在暂停/失败卡片上提供手动「继续/重试（`↻`）」按钮，并自动清理孤立的暂存目录（`15 分钟`）、过期的 `failed` 任务（`2 小时`）和过期的 `paused_offline` 任务（`6 小时`）。
- **可选下载队列模式与动态线程调整：** 通过内联 `#queueControlBar`、排队卡片、`1.5 秒`错峰启动、MV3 后台自动出队限制并行下载数（`1`–`5`），并双向自动调整下载线程数（`1->8`、`2->8`、`3->5`、`4->4`、`5->3`，目标总连接数 `<= 16`），支持 `preQueueThreads` 还原、设置页完整「重置」、手动覆盖、HTTP 429/403 限流诊断及 `!` 设置信息提示。
- **实时更新的画质下拉框：** 自定义深色画质下拉框（`#qualityDropdown`）在后台 `yt-dlp` 探测期间实时更新可用分辨率，带内联「正在同步可用画质...」提示与完整键盘导航。
- **无终端多任务进度 UI 与工具栏徽章：** 在后台静默运行 `yt-dlp` 与 `FFmpeg`（`CREATE_NO_WINDOW`），在弹窗内以并发「进行中的下载」卡片展示（动画进度条、百分比、速度、ETA、`✕` 取消/关闭、完成后点击定位文件），任务活动期间持久 `connectNative` 轮询，以及实时工具栏徽章进度（`44%`，并发任务显示 `2·44%`）。
- **零输入固定扩展 ID 与自动安装 `Deno` + `FFmpeg`：** `setup.bat` / `install.ps1` 自动安装 Python 3.13、`yt-dlp`、`FFmpeg`（含直链 ZIP 备用方案）与 `Deno`（用于 YouTube EJS 校验），并将原生消息锁定到固定扩展 ID（`ngdlfplnglbaaeapjkoapondmjojamie`），无需手动复制 ID。
- **横屏/竖屏分辨率限制与强化的 MP4 重封装：** 使用 `yt-dlp` 原生 `-S res:<cap>` 排序（1080p 以内 `vcodec:h264,acodec:aac`；2K/4K/自动最佳 `vcodec:h264,vcodec:vp9,acodec:aac`），同时支持 16:9 横屏与 9:16 竖屏视频，隔离纯音频（`mp3`）提取，并将非 AAC/MP3 的 MP4 音轨重封装为 AAC（`-c:v copy`，`mov_text` 字幕并在失败时自动 `-sn` 回退）。
- **常显双选项 UI 与乐观流捕获：**
  - **选项 1（`OPTION 1 · DETECTED STREAMS`）：** 立即保留捕获的 `.m3u8` / `.mpd` 清单（含需 Cookie 的流），异步补全 `HLS MASTER`（`#EXT-X-STREAM-INF`）与 `HLS VARIANT`（`#EXTINF`）元数据，将捕获的流按优先级排序为扁平列表并优先高亮 `MASTER` 播放列表；每条流可通过 Download 按钮左侧的折叠图标展开查看完整链接并一键复制。
  - **选项 2（`PAGE EXTRACTOR` / `OPTION 2 · PAGE EXTRACTOR`）：** 对支持的站点常显天蓝色提取器卡片，未检测到流时自动置顶。
- **干净的取消、提前取消保护与独立 Explorer 定位：** 取消活动下载（`✕`）时从启动起即跟踪子进程 PID，终止整个 `runner.py` / `yt-dlp` / `FFmpeg` 进程树，清除残留的 `.part`、`-Frag*`、`-.ytdl`、`.temp.*` 与未合并的 `.f*` 文件，触发「下载已取消」通知，并在 5 秒后自动隐藏完成/取消卡片（同时在磁盘保留任务状态 90 秒供 MV3 唤醒使用）。完成通知与卡片通过独立分离进程在 Windows 资源管理器中定位并高亮实际下载的文件。
- **内置引擎与工具检查/更新器：** 在「设置（`⚙`）」中一键「检查并更新工具」，显示 `yt-dlp`、`FFmpeg`、`Deno` 实时版本，并在无下载活动时干净地更新它们，同时支持仓库固定版本的扩展自更新。

---

## 主要特性

- **100% 本地且零开放端口：** 使用 Chromium 原生消息（`stdin`/`stdout` `<I` 长度前缀二进制管道），通过 Windows 注册表 `allowed_origins` 锁定到精确的扩展 ID——无本地 HTTP 服务器、无云代理、零遥测。
- **清爽弹窗与设置抽屉（`⚙`）：** 主弹窗专注于「页面提取器」、「检测到的流」与快捷「画质」选择，一键「打开下载文件夹（`📂`）」，下滑「设置」抽屉可配置自定义下载文件夹（`浏览...` / `重置`）、下载完成后 Explorer 定位（`explorer /select`）、默认画质、下载线程数（`1`–`16`）、可选下载队列模式（`1`–`5` 并行）、浏览器 Cookie 以及界面语言（跟随系统 / English / 简体中文 / 繁體中文）。
- **双模式智能捕获：**
  - **模式 1 — HLS 与 DASH 流嗅探：** 非阻塞的 `webRequest.onBeforeSendHeaders`（`extraHeaders`）捕获 `.m3u8` 与 `.mpd` 清单，以及精确的 `Referer`、`Origin`（保持严格的 iframe/CDN 源检查）、`User-Agent` 和 `Cookie` 头。并列显示 **`HLS MASTER`**（含解析的 `#EXT-X-STREAM-INF` / MPD 分辨率档位）与 **`HLS VARIANT`** 流，不隐藏单轨变体。
  - **模式 2 — 专用页面提取器：** 对支持的视频页面一键 `yt-dlp` 提取（无原始清单时自动回退），并支持按需探测分辨率（`↻`）。
- **应用绑定加密安全的 Cookie：** 通过 `chrome.cookies` 收集按域名范围划分及 CHIPS（`partitionKey`）的 Cookie 到短期、ACL 受限的 Netscape cookiejar（`%LOCALAPPDATA%\MyDvidExt\jobs\<uuid>\cookies.txt`），规避 Windows Chromium v127+ DPAPI 数据库锁/加密错误。
- **原子暂存、状态通知与干净取消清理：**
  - 下载在隔离的每任务暂存目录（`%LOCALAPPDATA%\MyDvidExt\staging\<job_id>\`）中静默运行，通过原子进度 JSON 更新（`%LOCALAPPDATA%\MyDvid\jobs\<job_id>.json`），以 `-c:v copy` 校验/重封装非 AAC MP4 音轨，并原子地（防冲突）移动到配置的下载文件夹。
  - 触发真实的「下载完成」「下载失败」「下载已取消」浏览器通知（点击完成通知或完成卡片可在 Explorer 中定位/高亮文件），可选下载完成后自动打开 Explorer（`explorer /select` / `SHOpenFolderAndSelectItems`）——绝不自动播放或执行媒体文件。
  - 点击活动任务的 `✕` 通过 `taskkill /F /T` 终止进程树，删除 `.part`、`-Frag*`、`-.ytdl`、`.temp.*` 与未合并的中间文件，并在 5 秒后（或立即通过 `✕` 关闭）自动隐藏完成/取消卡片。
- **弹窗内引导式初始化：** 自动检测本地配套宿主是否已注册；若缺失，显示内置安装卡片，提供一键下载与实时「重试连接」恢复。

---

## 架构

```text
┌──────────────────────────────────────────────────────────────┐
│ 浏览器扩展（Manifest V3 — Brave / Chrome / Edge）           │
│  ├─ config.js     : 双轨开关（IS_CWS_BUILD）                │
│  ├─ i18n.js       : 中文本地化与语言偏好                     │
│  ├─ background.js : HLS/DASH 嗅探、CHIPS Cookie、通知       │
│  └─ popup.html/js : 紧凑 UI、设置抽屉、引导页               │
└──────────────────────────────┬───────────────────────────────┘
                               │ Chromium 原生消息（stdio <I 帧）
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 本地 Windows 配套宿主（native_host/）                       │
│  ├─ host.bat      : 生成的启动脚本，固定 PATH              │
│  ├─ bridge.py     : 校验、文件夹选择、任务轮询/取消         │
│  └─ runner.py     : 静默 yt-dlp / FFmpeg / Explorer 定位   │
└──────────────────────────────────────────────────────────────┘
```

---

## Windows 一键安装（`setup.bat`）

1. **克隆或解压本仓库**到电脑上的固定目录（例如 `C:\Tools\MyDvid-Local-Downloader`）。
2. **双击项目根目录的 `setup.bat`**，脚本会根据系统语言自动显示中文或英文提示：
   - 从系统与用户环境变量刷新 `PATH`。
   - 自动安装 **Python 3.13**、**yt-dlp**、**FFmpeg** 与 **Deno**（若 `winget` 无法安装 `FFmpeg`/`Deno`，则使用直链 ZIP 备用方案）并更新用户 `PATH`。
   - 生成 `native_host\host.bat` 与无 BOM 的 `native_host\com.mydvid.host.json`，锁定扩展 ID `ngdlfplnglbaaeapjkoapondmjojamie`。
   - 为 **Brave**、**Google Chrome**、**Microsoft Edge** 在 `HKCU` 注册 `NativeMessagingHosts`。
   - 将 `extension\` 文件夹路径复制到剪贴板，并打开 `brave://extensions`（若已安装 Brave）。
3. **加载扩展**（GitHub 未打包版）：
   - 开启「开发者模式」（`brave://extensions`、`chrome://extensions` 或 `edge://extensions` 右上角）。
   - 点击「加载已解压的扩展程序」，按 `Ctrl+V` 粘贴复制的 `extension` 目录路径。
   - 打开 MyDvid 弹窗（若已打开则点击「重试连接」）。

---

## 双轨构建模式（`extension/config.js`）

由 [`extension/config.js`](extension/config.js) 中的单个常量控制两种发行轨道：

| 构建标志 | 目标轨道 | 行为 |
| :--- | :--- | :--- |
| `IS_CWS_BUILD = false` *（默认）* | **GitHub 版** | 完整的 `yt-dlp` 提取器与 HLS/DASH 流捕获支持。 |
| `IS_CWS_BUILD = true` | **商店版**（Chrome 网上应用店 / Edge 加载项） | 应用浏览器扩展商店策略要求的域名限制。 |

另可在 [`extension/popup.js`](extension/popup.js) 顶部配置：
- `COMPANION_DOWNLOAD_URL`：原生宿主尚未安装时，「下载配套程序」按钮打开的目标 URL。

---

## 便携配置（`native_host/config.json`）

`native_host/config.json` 中的所有路径均支持 Windows 环境变量展开（`%USERPROFILE%`、`%LOCALAPPDATA%`），`download_dir` / `open_folder_on_finish` 也可直接在弹窗的「设置（`⚙`）」抽屉中修改：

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

## 卸载

要移除全部 `HKCU` 原生消息注册表项、生成的宿主文件、临时 `%LOCALAPPDATA%\MyDvidExt` / `%LOCALAPPDATA%\MyDvid` 缓存以及 `%LOCALAPPDATA%\MyDvid\bin` 用户 `Path` 条目：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

---

## 隐私与许可

- **隐私：** 100% 本地处理，无外部服务器或遥测。详见 [`PRIVACY.md`](PRIVACY.md)。
- **许可：** 基于 [MIT 许可证](LICENSE) 发布。
