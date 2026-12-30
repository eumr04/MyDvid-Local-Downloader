#!/usr/bin/env python3
"""
MyDvid Local Downloader — Chromium Native Messaging Bridge (bridge.py)

Security & Protocol Guarantees:
1. Reads/writes strict 4-byte little-endian (<I) binary length-prefixed UTF-8 JSON
   over sys.stdin.buffer / sys.stdout.buffer without text-mode CRLF corruption.
2. Enforces strict URL scheme validation (http/https only, rejects leading '-' option
   injection, strips CR/LF/NUL control characters).
3. Isolates sensitive cookies and headers inside a short-lived, ACL-restricted
   per-user job folder (%LOCALAPPDATA%\\MyDvidExt\\jobs\\<uuid>\\) so URLs, semicolons,
   User-Agents, and cookies NEVER cross wt.exe / shell command-line boundaries.
4. Spawns Windows Terminal (or fallback Python console) with detached handles
   (close_fds=True, DEVNULL stdio, breakaway/new process group) so Brave's Native
   Messaging pipe closes cleanly and downloads survive browser restarts.
"""

from __future__ import annotations

import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import uuid
import zipfile
from typing import Any, BinaryIO

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(SCRIPT_DIR, "config.json")
RUNNER_PATH = os.path.join(SCRIPT_DIR, "runner.py")
DEFAULT_DOWNLOAD_DIR_RAW = r"%USERPROFILE%\Downloads\Videos"
DEFAULT_STAGING_DIR_RAW = r"%LOCALAPPDATA%\MyDvidExt\staging"

MAX_MESSAGE_BYTES = 4 * 1024 * 1024  # 4 MB ceiling
STALE_JOB_MAX_AGE_SEC = 3600         # Sweep orphaned job dirs older than 1 hour
ORPHAN_STAGING_TTL_SECONDS = 15 * 60 # 15 minutes for orphaned staging dirs
FAILED_JOB_TTL_SECONDS = 2 * 3600    # 2 hours for failed jobs
PAUSED_OFFLINE_TTL_SECONDS = 6 * 3600  # 6 hours for paused_offline jobs
COMPLETED_JOB_TTL_SEC = 90           # Retain completed job JSON on disk for 90s for MV3 alarm wakeups
CANCELLED_JOB_TTL_SEC = 5            # Auto-remove cancelled job cards after 5 seconds
_LAST_ORPHAN_STAGING_SWEEP_TS = 0.0
STATIC_QUALITIES = {"best", "mp3", "variant_locked"}
DYNAMIC_HEIGHT_RE = re.compile(r"^(\d{3,4})p$")
JOB_ID_RE = re.compile(r"^(?:job_\d+_[0-9a-f]{6}|[0-9a-f]{32})$")
ILLEGAL_WIN_SEGMENT_CHARS_RE = re.compile(r'[<>:"/\\|?*]')
RESERVED_WIN_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
ALLOWED_MODES = {"stream", "extractor"}
ALLOWED_ROLES = {"", "master", "variant", "audio", "stream"}
BINARY_DEPENDENT_ACTIONS = {"ping", "probe", "download", "resume_job", "get_tools_status", "update_tools"}
MIN_THREADS = 1
MAX_THREADS = 16
DEFAULT_THREADS = 8
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")


def is_chinese_system_locale() -> bool:
    """Return True when the Windows UI / system locale is Chinese."""
    if os.name == "nt":
        try:
            import ctypes
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            # Prefer modern Windows MUI API GetUserPreferredUILanguages (BCP 47 tags)
            MUI_LANGUAGE_NAME = 0x8
            ERROR_INSUFFICIENT_BUFFER = 122
            num_langs = ctypes.c_uint32(0)
            buf_len = ctypes.c_uint32(0)
            fn = kernel32.GetUserPreferredUILanguages
            fn.argtypes = [
                ctypes.c_uint32,
                ctypes.POINTER(ctypes.c_uint32),
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint32),
            ]
            fn.restype = ctypes.c_int
            ok = fn(MUI_LANGUAGE_NAME, ctypes.byref(num_langs), None, ctypes.byref(buf_len))
            if (ok or ctypes.get_last_error() == ERROR_INSUFFICIENT_BUFFER) and buf_len.value > 0:
                for _ in range(2):
                    buf = ctypes.create_unicode_buffer(buf_len.value)
                    if fn(MUI_LANGUAGE_NAME, ctypes.byref(num_langs), ctypes.byref(buf), ctypes.byref(buf_len)):
                        langs = [item for item in buf[:buf_len.value].split("\x00") if item]
                        if langs:
                            return langs[0].lower().startswith("zh")
                        break
                    if ctypes.get_last_error() != ERROR_INSUFFICIENT_BUFFER or buf_len.value == 0:
                        break
        except Exception:
            pass
        try:
            import ctypes
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            get_default = kernel32.GetUserDefaultUILanguage
            get_default.argtypes = []
            get_default.restype = ctypes.c_uint16
            lang_id = int(get_default())
            if lang_id:
                # Windows primary language ID 0x04 = Chinese (zh-CN, zh-TW, zh-HK, zh-SG, zh-MO)
                return (lang_id & 0x03FF) == 0x04
        except Exception:
            pass
    try:
        import locale
        loc = locale.getlocale()[0] or ""
        if loc.lower().startswith("zh"):
            return True
    except Exception:
        pass
    for var in ("LANG", "LC_ALL", "LC_MESSAGES"):
        if os.environ.get(var, "").lower().startswith("zh"):
            return True
    return False


ZH_LOCALE = is_chinese_system_locale()


def L(zh: str, en: str) -> str:
    """Return the localized message for the current Windows UI language."""
    return zh if ZH_LOCALE else en


# ---------------------------------------------------------------------------
# Binary Native Messaging Framing
# ---------------------------------------------------------------------------
def read_exact(stream: BinaryIO, length: int) -> bytes:
    """Read exact byte count from pipe even if OS delivers chunks."""
    chunks: list[bytes] = []
    remaining = length
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_native_message() -> dict[str, Any] | None:
    raw_len = read_exact(sys.stdin.buffer, 4)
    if not raw_len:
        return None
    if len(raw_len) < 4:
        raise ValueError(L("原生消息长度头不完整（不足 4 字节）。", "Incomplete 4-byte Native Messaging length header."))

    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0 or msg_len > MAX_MESSAGE_BYTES:
        raise ValueError(L(f"无效的原生消息负载大小：{msg_len} 字节。", f"Invalid Native Messaging payload size: {msg_len} bytes."))

    payload_bytes = read_exact(sys.stdin.buffer, msg_len)
    if len(payload_bytes) < msg_len:
        raise ValueError(L("原生消息 JSON 负载被截断。", "Truncated Native Messaging JSON payload."))

    data = json.loads(payload_bytes.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError(L("原生消息负载应为 JSON 对象。", "Expected JSON object payload."))
    return data


def send_native_message(payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


# ---------------------------------------------------------------------------
# Config & Environment Discovery
# ---------------------------------------------------------------------------
def load_raw_config() -> dict[str, Any]:
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_raw_config(raw_cfg: dict[str, Any]) -> None:
    tmp_path = f"{CONFIG_PATH}.{uuid.uuid4().hex}.tmp"
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(raw_cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    atomic_replace_with_retry(tmp_path, CONFIG_PATH)


def load_config() -> dict[str, Any]:
    data = dict(load_raw_config())
    for path_key in ("download_dir", "staging_dir"):
        raw_val = data.get(path_key)
        if isinstance(raw_val, str) and raw_val.strip():
            data[path_key] = os.path.abspath(
                os.path.expandvars(os.path.expanduser(raw_val))
            )
    return data


def validate_directory_path(raw_path: Any, allow_empty: bool = False) -> str:
    if not isinstance(raw_path, str) or not raw_path.strip():
        if allow_empty:
            return ""
        raise ValueError(L("缺少目录路径。", "Missing directory path."))
    cleaned = CONTROL_CHARS_RE.sub("", raw_path).strip()
    if not cleaned:
        if allow_empty:
            return ""
        raise ValueError(L("目录路径清理后为空。", "Directory path is empty after sanitization."))
    if len(cleaned) > 4096:
        raise ValueError(L("目录路径超过最大长度。", "Directory path exceeds maximum length."))
    if cleaned.startswith("-"):
        raise ValueError(L("拒绝以 '-' 开头的目录路径。", "Rejected directory path starting with '-'."))
    expanded = os.path.expandvars(os.path.expanduser(cleaned))
    if "%" in expanded:
        raise ValueError(L(f"目录路径中存在未展开的环境变量：{cleaned!r}", f"Unexpanded environment variable in directory path: {cleaned!r}"))
    normalized = os.path.abspath(expanded)

    if os.name == "nt":
        drive, tail = os.path.splitdrive(normalized)
        if not drive:
            raise ValueError(L("目录路径必须包含有效的 Windows 盘符或 UNC 根路径。", "Directory path must include a valid Windows drive or UNC root."))
        for part in re.split(r"[\\/]+", tail):
            if not part:
                continue
            if ILLEGAL_WIN_SEGMENT_CHARS_RE.search(part):
                raise ValueError(L(f"目录路径段 {part!r} 包含非法字符。", f"Directory path contains invalid character in segment {part!r}."))
            stem = part.split(".")[0].upper()
            if stem in RESERVED_WIN_NAMES:
                raise ValueError(L(f"目录路径使用了 Windows 保留设备名 {part!r}。", f"Directory path uses reserved Windows device name {part!r}."))

    return normalized


def ensure_not_internal_dir(target_dir: str, cfg: dict[str, Any]) -> None:
    norm_target = os.path.normcase(os.path.abspath(target_dir))
    staging_raw = cfg.get("staging_dir") or DEFAULT_STAGING_DIR_RAW
    staging_abs = os.path.normcase(
        os.path.abspath(os.path.expandvars(os.path.expanduser(staging_raw)))
    )
    local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
    internal_root = os.path.normcase(os.path.abspath(os.path.join(local_app_data, "MyDvidExt")))
    if norm_target == staging_abs or norm_target == internal_root or norm_target.startswith(internal_root + os.sep):
        raise ValueError(L("下载文件夹不能设置在 MyDvidExt 内部暂存/缓存目录中。", "Download folder cannot be set inside MyDvidExt internal staging/cache directories."))


def resolve_download_dir(cfg: dict[str, Any], override_dir: Any = None) -> str:
    if isinstance(override_dir, str) and override_dir.strip():
        resolved = validate_directory_path(override_dir)
        ensure_not_internal_dir(resolved, cfg)
        return resolved
    configured = cfg.get("download_dir") or DEFAULT_DOWNLOAD_DIR_RAW
    resolved = validate_directory_path(configured)
    ensure_not_internal_dir(resolved, cfg)
    return resolved


def refresh_windows_path() -> str:
    """
    Refresh os.environ['PATH'] on Windows from HKLM/HKCU Registry Path values and
    prepend MyDvid/WinGet binary folders so newly installed tools (such as ffmpeg)
    are discovered immediately without requiring a browser restart.
    """
    current_path = os.environ.get("PATH", "")
    if os.name != "nt":
        return current_path

    priority_dirs: list[str] = []
    mydvid_bin = os.path.expandvars(r"%LOCALAPPDATA%\MyDvid\bin")
    if os.path.isdir(mydvid_bin):
        priority_dirs.append(mydvid_bin)

    deno_user_bin = os.path.expanduser(r"~\.deno\bin")
    if os.path.isdir(deno_user_bin):
        priority_dirs.append(deno_user_bin)

    winget_links = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Links")
    if os.path.isdir(winget_links):
        priority_dirs.append(winget_links)

    gyan_bin_glob = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin")
    for candidate_dir in sorted(glob.glob(gyan_bin_glob)):
        if os.path.isfile(os.path.join(candidate_dir, "ffmpeg.exe")):
            priority_dirs.append(candidate_dir)

    deno_pkg_glob = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\DenoLand.Deno*")
    for candidate_dir in sorted(glob.glob(deno_pkg_glob)):
        if os.path.isfile(os.path.join(candidate_dir, "deno.exe")):
            priority_dirs.append(candidate_dir)

    reg_segments: list[str] = []
    try:
        import winreg

        for root_hive, subkey in (
            (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
            (winreg.HKEY_CURRENT_USER, r"Environment"),
        ):
            try:
                with winreg.OpenKey(root_hive, subkey) as key:
                    val, _ = winreg.QueryValueEx(key, "Path")
                    if isinstance(val, str) and val.strip():
                        expanded = os.path.expandvars(val)
                        reg_segments.extend(seg.strip() for seg in expanded.split(os.pathsep) if seg.strip())
            except OSError:
                continue
    except Exception:
        pass

    existing_segments = [seg.strip() for seg in current_path.split(os.pathsep) if seg.strip()]
    deduped: list[str] = []
    seen: set[str] = set()
    for seg in [*priority_dirs, *reg_segments, *existing_segments]:
        cleaned = seg.strip().strip('"')
        if not cleaned:
            continue
        norm = os.path.normcase(os.path.abspath(cleaned))
        if norm not in seen:
            seen.add(norm)
            deduped.append(cleaned)

    refreshed = os.pathsep.join(deduped)
    os.environ["PATH"] = refreshed
    return refreshed


def resolve_binary(name: str, cfg: dict[str, Any]) -> str | None:
    bins = cfg.get("binaries") or {}
    pinned = bins.get(name) or bins.get(name.replace("-", "_"))
    if pinned:
        expanded = os.path.expandvars(os.path.expanduser(pinned))
        if os.path.isfile(expanded):
            return expanded
    found = shutil.which(name)
    if found:
        return found
    if os.name == "nt":
        exe_name = name if name.lower().endswith(".exe") else f"{name}.exe"
        for candidate_template in (
            rf"%LOCALAPPDATA%\MyDvid\bin\{exe_name}",
            os.path.join(os.path.expanduser(r"~\.deno\bin"), exe_name),
            rf"%LOCALAPPDATA%\Microsoft\WinGet\Links\{exe_name}",
        ):
            candidate = os.path.expandvars(candidate_template)
            if os.path.isfile(candidate):
                return candidate
    if name == "wt":
        wt_alias = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe")
        if os.path.exists(wt_alias):
            return wt_alias
    return None


def detect_js_runtime(cfg: dict[str, Any]) -> str:
    if resolve_binary("deno", cfg):
        return "deno"
    if resolve_binary("node", cfg):
        return "node (auto-fallback)"
    return "none"


# ---------------------------------------------------------------------------
# Validation & Sanitization
# ---------------------------------------------------------------------------
def clean_header_value(val: Any, max_len: int = 2048) -> str:
    if not isinstance(val, str):
        return ""
    cleaned = CONTROL_CHARS_RE.sub("", val).strip()
    return cleaned[:max_len]


def validate_http_url(raw_url: Any, allow_empty: bool = False) -> str:
    if not isinstance(raw_url, str) or not raw_url.strip():
        if allow_empty:
            return ""
        raise ValueError(L("缺少目标 URL。", "Missing target URL."))

    cleaned = CONTROL_CHARS_RE.sub("", raw_url).strip()
    if len(cleaned) > 8192:
        raise ValueError(L("URL 超过最大允许长度（8192 字符）。", "URL exceeds maximum allowed length (8192 chars)."))
    if cleaned.startswith("-"):
        raise ValueError(L("拒绝以 '-' 开头的 URL（防止命令行参数注入）。", "Rejected URL starting with '-' (CLI option injection guard)."))

    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        if allow_empty:
            return ""
        raise ValueError(L(f"不支持或格式错误的 URL 协议：{parsed.scheme!r}", f"Unsupported or malformed URL scheme: {parsed.scheme!r}"))

    return cleaned


def validate_origin(raw_origin: Any) -> str:
    cleaned = clean_header_value(raw_origin, max_len=512)
    if not cleaned or cleaned.lower() == "null":
        return ""
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        return ""
    # Reconstruct strict scheme://host[:port] origin
    netloc = parsed.netloc
    return f"{parsed.scheme.lower()}://{netloc}"


def validate_quality(raw_quality: Any) -> str:
    """
    Validate quality token 1-to-1 with popup.js and runner.py:
    accepts 'best', 'mp3', 'variant_locked', or any explicit height '<N>p' (144p..4320p)
    such as '2160p', '1440p', '1080p', '720p', '480p', '360p', '240p'.
    """
    cleaned = clean_header_value(raw_quality, max_len=32).lower()
    if cleaned in STATIC_QUALITIES:
        return cleaned
    m = DYNAMIC_HEIGHT_RE.match(cleaned)
    if m:
        height = int(m.group(1))
        if 144 <= height <= 4320:
            return f"{height}p"
    return "best"


def validate_threads(raw_threads: Any) -> int:
    """
    Strictly validate concurrent fragment thread count (-N):
    - Defaults to 8 when omitted / None.
    - Rejects booleans, non-integers (strings, floats, objects), and values outside 1..16.
    """
    if raw_threads is None:
        return DEFAULT_THREADS
    if isinstance(raw_threads, bool) or not isinstance(raw_threads, int):
        raise ValueError(L(f"无效的线程数 {raw_threads!r}：必须是 {MIN_THREADS} 到 {MAX_THREADS} 之间的整数。", f"Invalid threads value {raw_threads!r}: must be an integer between {MIN_THREADS} and {MAX_THREADS}."))
    if raw_threads < MIN_THREADS or raw_threads > MAX_THREADS:
        raise ValueError(L(f"线程数超出范围 {raw_threads}：必须在 {MIN_THREADS} 到 {MAX_THREADS} 之间。", f"Out-of-range threads value {raw_threads}: must be between {MIN_THREADS} and {MAX_THREADS}."))
    return raw_threads


# ---------------------------------------------------------------------------
# Ephemeral ACL-Locked Job & Netscape CookieJar Management
# ---------------------------------------------------------------------------
def get_jobs_root() -> str:
    local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
    root = os.path.join(local_app_data, "MyDvidExt", "jobs")
    created_new = not os.path.isdir(root)
    os.makedirs(root, exist_ok=True)

    if created_new and os.name == "nt":
        # Lock directory ACL strictly to current logged-in Windows user
        username = os.environ.get("USERNAME", "")
        userdomain = os.environ.get("USERDOMAIN", "")
        principal = f"{userdomain}\\{username}" if userdomain and username else username
        if principal:
            try:
                subprocess.run(
                    ["icacls", root, "/inheritance:r", "/grant:r", f"{principal}:(OI)(CI)F"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                    timeout=5,
                    check=False,
                )
            except Exception:
                pass
    return root


def get_live_jobs_dir() -> str:
    local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
    root = os.path.join(local_app_data, "MyDvid", "jobs")
    os.makedirs(root, exist_ok=True)
    return root


def atomic_replace_with_retry(
    tmp_path: str,
    target_path: str,
    retries: int = 5,
    delay_sec: float = 0.025,
) -> None:
    try:
        for attempt in range(retries + 1):
            try:
                os.replace(tmp_path, target_path)
                return
            except PermissionError:
                if attempt >= retries:
                    raise
                time.sleep(delay_sec * (attempt + 1))
    finally:
        _safe_unlink(tmp_path)


def write_live_job_atomic(live_jobs_dir: str, job_id: str, payload: dict[str, Any]) -> None:
    os.makedirs(live_jobs_dir, exist_ok=True)
    job_path = os.path.join(live_jobs_dir, f"{job_id}.json")
    tmp_path = f"{job_path}.{uuid.uuid4().hex}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
            f.write("\n")
        atomic_replace_with_retry(tmp_path, job_path)
    finally:
        _safe_unlink(tmp_path)


def is_process_running(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            SYNCHRONIZE = 0x00100000
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            WAIT_TIMEOUT = 0x00000102
            ERROR_ACCESS_DENIED = 5

            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.WaitForSingleObject.restype = wintypes.DWORD
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL

            handle = kernel32.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return ctypes.GetLastError() == ERROR_ACCESS_DENIED
            try:
                return kernel32.WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def handle_get_jobs() -> dict[str, Any]:
    live_jobs_dir = get_live_jobs_dir()
    now = time.time()
    jobs_out: list[dict[str, Any]] = []

    try:
        entries = list(os.scandir(live_jobs_dir))
    except OSError:
        entries = []

    for entry in entries:
        if not entry.is_file(follow_symlinks=False):
            continue
        if not entry.name.endswith(".json"):
            continue
        jid = entry.name[:-5]
        if not JOB_ID_RE.match(jid):
            continue

        try:
            with open(entry.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                continue
        except Exception:
            continue

        status = str(data.get("status") or "starting").lower()
        try:
            pid = int(data.get("pid") or 0)
        except (TypeError, ValueError):
            pid = 0
        try:
            updated_at = float(data.get("updated_at") or now)
        except (TypeError, ValueError):
            updated_at = now

        if status in ("starting", "downloading", "merging"):
            dead = (pid > 0 and not is_process_running(pid)) or (pid <= 0 and (now - updated_at) >= 15)
            if dead:
                status = "failed"
                data["status"] = "failed"
                data["speed"] = ""
                data["eta"] = ""
                if not data.get("error"):
                    data["error"] = "Download process terminated unexpectedly."
                data["updated_at"] = now
                updated_at = now
                try:
                    write_live_job_atomic(live_jobs_dir, jid, data)
                except OSError:
                    pass

        if status == "cancelled" and (now - updated_at) > CANCELLED_JOB_TTL_SEC:
            try:
                os.remove(entry.path)
            except OSError:
                pass
            continue

        if status == "completed" and (now - updated_at) > COMPLETED_JOB_TTL_SEC:
            try:
                os.remove(entry.path)
            except OSError:
                pass
            continue

        if status == "failed" and (now - updated_at) > FAILED_JOB_TTL_SECONDS:
            _purge_expired_job_artifacts(jid, live_jobs_dir)
            continue

        if status == "paused_offline" and (now - updated_at) > PAUSED_OFFLINE_TTL_SECONDS:
            _purge_expired_job_artifacts(jid, live_jobs_dir)
            continue

        try:
            pct = float(data.get("percent") or 0.0)
        except (TypeError, ValueError):
            pct = 0.0
        pct = max(0.0, min(100.0, pct))

        try:
            dl_bytes = max(0, int(data.get("downloaded_bytes") or 0))
        except (TypeError, ValueError):
            dl_bytes = 0
        try:
            tot_bytes = max(0, int(data.get("total_bytes") or 0))
        except (TypeError, ValueError):
            tot_bytes = 0

        jobs_out.append({
            "job_id": jid,
            "pid": pid,
            "title": str(data.get("title") or L("视频", "Video")),
            "quality": str(data.get("quality") or "best"),
            "status": status,
            "percent": round(pct, 1),
            "progress": round(pct, 1),
            "speed": str(data.get("speed") or ""),
            "eta": str(data.get("eta") or ""),
            "size": str(data.get("size") or ""),
            "downloaded_bytes": dl_bytes,
            "total_bytes": tot_bytes,
            "error": str(data.get("error") or ""),
            "download_dir": str(data.get("download_dir") or ""),
            "final_path": str(data.get("final_path") or ""),
            "updated_at": updated_at,
        })

    global _LAST_ORPHAN_STAGING_SWEEP_TS
    if (now - _LAST_ORPHAN_STAGING_SWEEP_TS) >= 60.0:
        _LAST_ORPHAN_STAGING_SWEEP_TS = now
        sweep_orphan_staging_dirs()

    jobs_out.sort(key=lambda j: j.get("job_id", ""), reverse=True)
    return {"ok": True, "jobs": jobs_out}


def _safe_unlink(path: str) -> None:
    try:
        if os.path.isfile(path) or os.path.islink(path):
            os.remove(path)
    except OSError:
        pass


def _final_merged_exists(base_stem: str, search_dirs: list[str]) -> bool:
    if not base_stem:
        return False
    final_exts = (".mp4", ".mkv", ".webm", ".mov", ".avi", ".mp3", ".m4a")
    for folder in search_dirs:
        if not folder or not os.path.isdir(folder):
            continue
        for ext in final_exts:
            candidate = os.path.join(folder, f"{base_stem}{ext}")
            if os.path.isfile(candidate):
                return True
    return False


def purge_cancelled_tracked_files(
    tracked_files: list[str],
    output_dir: str = "",
    download_dir: str = "",
) -> None:
    """
    Delete leftover .part, -Frag*, .ytdl, .temp.*, and unmerged .f<num>.*
    intermediate files matching any tracked download path.
    """
    search_dirs: list[str] = []
    for d in (output_dir, download_dir):
        if isinstance(d, str) and d.strip():
            search_dirs.append(os.path.abspath(d.strip()))

    for raw_fp in tracked_files:
        if not isinstance(raw_fp, str) or not raw_fp.strip():
            continue
        fp = os.path.abspath(raw_fp.strip())
        parent_dir = os.path.dirname(fp)
        base_name = os.path.basename(fp)
        if not parent_dir or not base_name or not os.path.isdir(parent_dir):
            continue

        stem, _ = os.path.splitext(base_name)
        base_stem = re.sub(r"\.f\d+$", "", stem, flags=re.IGNORECASE)
        dirs_for_check = [parent_dir, *[d for d in search_dirs if os.path.normcase(d) != os.path.normcase(parent_dir)]]
        merged_exists = _final_merged_exists(base_stem, dirs_for_check)

        # Direct temp/fragment suffixes for the exact tracked filepath
        for direct in (f"{fp}.part", f"{fp}.ytdl", f"{fp}.temp", f"{fp}.tmp"):
            _safe_unlink(direct)
        for match in glob.glob(f"{glob.escape(fp)}.temp.*"):
            _safe_unlink(match)

        # Glob matches across stem and base_stem (covering .part, .part-Frag*, .ytdl, .temp.*)
        stems_to_scan = [s for s in dict.fromkeys((stem, base_stem)) if s]
        for s in stems_to_scan:
            escaped_prefix = glob.escape(os.path.join(parent_dir, s))
            for pattern in (
                f"{escaped_prefix}*.part",
                f"{escaped_prefix}*.part-Frag*",
                f"{escaped_prefix}*.ytdl",
                f"{escaped_prefix}*.temp.*",
            ):
                for match in glob.glob(pattern):
                    _safe_unlink(match)

        # Remove unmerged intermediate format files (<stem>.f[0-9]*.*) if final merged output does not exist
        if base_stem and not merged_exists:
            fmt_rx = re.compile(rf"^{re.escape(base_stem)}\.f\d+\.[^.]+$", re.IGNORECASE)
            escaped_base = glob.escape(os.path.join(parent_dir, base_stem))
            for match in glob.glob(f"{escaped_base}.f[0-9]*.*"):
                if fmt_rx.match(os.path.basename(match)):
                    _safe_unlink(match)


def handle_cancel_job(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    raw_id = msg.get("job_id") if "job_id" in msg else msg.get("jobId")
    job_id = str(raw_id or "").strip()
    if not JOB_ID_RE.match(job_id):
        return {"ok": False, "error": L("无效的任务 ID。", "Invalid job_id.")}

    live_jobs_dir = get_live_jobs_dir()
    job_path = os.path.join(live_jobs_dir, f"{job_id}.json")
    data: dict[str, Any] = {}
    if os.path.isfile(job_path):
        try:
            with open(job_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    data = loaded
        except Exception:
            data = {}

    try:
        pid = int(data.get("pid") or 0)
    except (TypeError, ValueError):
        pid = 0

    tracked_files = data.get("tracked_files") if isinstance(data.get("tracked_files"), list) else []
    output_dir = str(data.get("output_dir") or "").strip()
    download_dir = str(data.get("download_dir") or "").strip()
    title = str(data.get("title") or "Video").strip()

    if pid > 0:
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                    timeout=5,
                    check=False,
                )
            except Exception:
                pass
        else:
            try:
                import signal
                os.kill(pid, signal.SIGTERM)
            except Exception:
                pass

    # Wait briefly for Windows file handles to unlock after process-tree termination
    time.sleep(0.4)

    purge_cancelled_tracked_files(tracked_files, output_dir=output_dir, download_dir=download_dir)

    # Clean up ephemeral cookie/staging dirs for the cancelled job
    jobs_root = get_jobs_root()
    ephemeral_job_dir = os.path.join(jobs_root, job_id)
    if os.path.isdir(ephemeral_job_dir):
        shutil.rmtree(ephemeral_job_dir, ignore_errors=True)
    raw_staging_root = cfg.get("staging_dir") or DEFAULT_STAGING_DIR_RAW
    staging_root = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_staging_root)))
    ephemeral_stage_dir = os.path.join(staging_root, job_id)
    if os.path.isdir(ephemeral_stage_dir):
        shutil.rmtree(ephemeral_stage_dir, ignore_errors=True)

    # Atomically update <job_id>.json so the cancelled card remains visible for 5s
    now = time.time()
    updated = {
        "job_id": job_id,
        "pid": pid,
        "title": title,
        "quality": str(data.get("quality") or "best"),
        "status": "cancelled",
        "percent": float(data.get("percent") or 0.0),
        "speed": "",
        "eta": "",
        "size": str(data.get("size") or ""),
        "error": L("用户已取消", "Cancelled by user"),
        "download_dir": download_dir,
        "output_dir": output_dir,
        "tracked_files": [],
        "final_path": "",
        "updated_at": now,
    }
    try:
        write_live_job_atomic(live_jobs_dir, job_id, updated)
    except OSError as exc:
        return {"ok": False, "error": L(f"更新已取消任务状态失败：{exc}", f"Failed to update cancelled job status: {exc}")}

    return {"ok": True, "job_id": job_id, "title": title, "status": "cancelled"}


def _resolve_staging_root(cfg: dict[str, Any] | None = None) -> str:
    loaded = cfg if cfg is not None else load_config()
    raw_staging_root = loaded.get("staging_dir") or DEFAULT_STAGING_DIR_RAW
    return os.path.abspath(os.path.expandvars(os.path.expanduser(raw_staging_root)))


def _purge_expired_job_artifacts(job_id: str, live_jobs_dir: str, cfg: dict[str, Any] | None = None) -> None:
    if not job_id or not JOB_ID_RE.match(job_id):
        return
    loaded = cfg if cfg is not None else load_config()
    try:
        dl_dir = resolve_download_dir(loaded)
    except Exception:
        dl_dir = ""
    abs_dl = os.path.normcase(os.path.abspath(dl_dir)) if dl_dir else ""

    staging_root = _resolve_staging_root(loaded)
    stage_dir = os.path.join(staging_root, job_id)
    if os.path.isdir(stage_dir):
        if not abs_dl or os.path.normcase(os.path.abspath(stage_dir)) != abs_dl:
            shutil.rmtree(stage_dir, ignore_errors=True)

    jobs_root = get_jobs_root()
    job_dir = os.path.join(jobs_root, job_id)
    if os.path.isdir(job_dir):
        if not abs_dl or os.path.normcase(os.path.abspath(job_dir)) != abs_dl:
            shutil.rmtree(job_dir, ignore_errors=True)

    _safe_unlink(os.path.join(live_jobs_dir, f"{job_id}.json"))


def sweep_orphan_staging_dirs(cfg: dict[str, Any] | None = None) -> None:
    loaded = cfg if cfg is not None else load_config()
    staging_root = _resolve_staging_root(loaded)
    if not staging_root or not os.path.isdir(staging_root):
        return
    jobs_root = get_jobs_root()
    live_jobs_dir = get_live_jobs_dir()
    try:
        dl_dir = resolve_download_dir(loaded)
    except Exception:
        dl_dir = ""
    abs_dl = os.path.normcase(os.path.abspath(dl_dir)) if dl_dir else ""
    now = time.time()
    try:
        for entry in os.scandir(staging_root):
            if not entry.is_dir(follow_symlinks=False):
                continue
            entry_abs = os.path.normcase(os.path.abspath(entry.path))
            if abs_dl and entry_abs == abs_dl:
                continue
            has_job_spec = os.path.isfile(os.path.join(jobs_root, entry.name, "job.json"))
            has_status = os.path.isfile(os.path.join(live_jobs_dir, f"{entry.name}.json"))
            if has_job_spec or has_status:
                continue
            try:
                if (now - entry.stat(follow_symlinks=False).st_mtime) > ORPHAN_STAGING_TTL_SECONDS:
                    shutil.rmtree(entry.path, ignore_errors=True)
            except OSError:
                continue
    except OSError:
        pass


def get_preserved_job_ids(live_jobs_dir: str) -> set[str]:
    preserved: set[str] = set()
    if not live_jobs_dir or not os.path.isdir(live_jobs_dir):
        return preserved
    now = time.time()
    try:
        for entry in os.scandir(live_jobs_dir):
            if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".json"):
                continue
            jid = entry.name[:-5]
            if not JOB_ID_RE.match(jid):
                continue
            try:
                with open(entry.path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if not isinstance(data, dict):
                    continue
                status = str(data.get("status") or "").lower()
                try:
                    updated_at = float(data.get("updated_at") or 0.0)
                except (TypeError, ValueError):
                    updated_at = 0.0
                if updated_at <= 0.0:
                    updated_at = entry.stat(follow_symlinks=False).st_mtime
                age = max(0.0, now - updated_at)
                if status in ("starting", "downloading", "merging"):
                    preserved.add(jid)
                elif status == "failed" and age <= FAILED_JOB_TTL_SECONDS:
                    preserved.add(jid)
                elif status == "paused_offline" and age <= PAUSED_OFFLINE_TTL_SECONDS:
                    preserved.add(jid)
            except Exception:
                continue
    except OSError:
        pass
    return preserved


def handle_dismiss_job(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    raw_id = msg.get("job_id") if "job_id" in msg else msg.get("jobId")
    job_id = str(raw_id or "").strip()
    if not JOB_ID_RE.match(job_id):
        return {"ok": False, "error": L("无效的任务 ID。", "Invalid job_id.")}

    live_jobs_dir = get_live_jobs_dir()
    job_path = os.path.join(live_jobs_dir, f"{job_id}.json")

    data: dict[str, Any] = {}
    if os.path.isfile(job_path):
        try:
            with open(job_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    data = loaded
        except Exception:
            data = {}

    status = str(data.get("status") or "").lower()
    if status != "completed":
        tracked_files = data.get("tracked_files") if isinstance(data.get("tracked_files"), list) else []
        output_dir = str(data.get("output_dir") or "").strip()
        download_dir = str(data.get("download_dir") or "").strip()
        if tracked_files:
            purge_cancelled_tracked_files(tracked_files, output_dir=output_dir, download_dir=download_dir)

        jobs_root = get_jobs_root()
        ephemeral_job_dir = os.path.join(jobs_root, job_id)
        if os.path.isdir(ephemeral_job_dir):
            shutil.rmtree(ephemeral_job_dir, ignore_errors=True)

        raw_staging_root = cfg.get("staging_dir") or DEFAULT_STAGING_DIR_RAW
        staging_root = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_staging_root)))
        ephemeral_stage_dir = os.path.join(staging_root, job_id)
        if os.path.isdir(ephemeral_stage_dir):
            shutil.rmtree(ephemeral_stage_dir, ignore_errors=True)

    _safe_unlink(job_path)
    return {"ok": True, "job_id": job_id}


def handle_resume_job(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    raw_id = msg.get("jobId") if "jobId" in msg else msg.get("job_id")
    job_id = str(raw_id or "").strip()
    if not JOB_ID_RE.match(job_id):
        return {"ok": False, "error": L("无效的任务 ID。", "Invalid job_id.")}

    jobs_root = get_jobs_root()
    live_jobs_dir = get_live_jobs_dir()
    job_dir = os.path.join(jobs_root, job_id)
    job_json_path = os.path.join(job_dir, "job.json")
    if not os.path.isfile(job_json_path):
        return {"ok": False, "error": L("未找到已保存的任务信息，无法继续。", "Saved job specification not found; cannot resume.")}

    try:
        with open(job_json_path, "r", encoding="utf-8") as f:
            job_spec = json.load(f)
        if not isinstance(job_spec, dict):
            return {"ok": False, "error": L("已保存的任务信息无效。", "Invalid saved job specification.")}
    except Exception as exc:
        return {"ok": False, "error": L(f"读取已保存的任务信息失败：{exc}", f"Failed to read saved job specification: {exc}")}

    if msg.get("threads") is not None:
        validated_threads = validate_threads(msg.get("threads"))
        if job_spec.get("threads") != validated_threads:
            job_spec["threads"] = validated_threads
            job_json_tmp = f"{job_json_path}.{uuid.uuid4().hex}.tmp"
            try:
                with open(job_json_tmp, "w", encoding="utf-8", newline="\n") as f:
                    json.dump(job_spec, f, indent=2, ensure_ascii=False)
                    f.write("\n")
                atomic_replace_with_retry(job_json_tmp, job_json_path)
            finally:
                _safe_unlink(job_json_tmp)

    status_file = os.path.join(live_jobs_dir, f"{job_id}.json")
    existing_state: dict[str, Any] = {}
    if os.path.isfile(status_file):
        try:
            with open(status_file, "r", encoding="utf-8") as sf:
                loaded = json.load(sf)
                if isinstance(loaded, dict):
                    existing_state = loaded
        except Exception:
            existing_state = {}

    existing_status = str(existing_state.get("status") or "").lower()
    try:
        existing_pid = int(existing_state.get("pid") or 0)
    except (TypeError, ValueError):
        existing_pid = 0
    if existing_status in ("starting", "downloading", "merging") and existing_pid > 0 and is_process_running(existing_pid):
        return {
            "ok": True,
            "job_id": job_id,
            "jobId": job_id,
            "alreadyRunning": True,
            "title": str(existing_state.get("title") or job_spec.get("titleHint") or "Video"),
            "downloadDir": str(existing_state.get("download_dir") or resolve_download_dir(cfg, job_spec.get("downloadDir"))),
        }

    raw_staging_root = cfg.get("staging_dir") or DEFAULT_STAGING_DIR_RAW
    staging_root = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_staging_root)))
    job_staging_dir = os.path.join(staging_root, job_id)
    os.makedirs(job_staging_dir, exist_ok=True)

    effective_download_dir = str(
        existing_state.get("download_dir")
        or resolve_download_dir(cfg, job_spec.get("downloadDir"))
    ).strip()
    display_title = str(
        existing_state.get("title")
        or job_spec.get("titleHint")
        or job_spec.get("targetUrl")
        or "Video"
    )[:300]
    raw_q = str(job_spec.get("quality") or "best")
    vres = str(job_spec.get("variantResolution") or "")
    display_quality = str(
        existing_state.get("quality")
        or (vres if (raw_q == "variant_locked" and vres) else raw_q)
    )
    try:
        prev_pct = max(0.0, min(100.0, float(existing_state.get("percent") or 0.0)))
    except (TypeError, ValueError):
        prev_pct = 0.0

    seed_payload = {
        "job_id": job_id,
        "pid": 0,
        "title": display_title,
        "quality": display_quality,
        "status": "starting",
        "percent": round(prev_pct, 1),
        "progress": round(prev_pct, 1),
        "speed": "",
        "eta": "",
        "size": str(existing_state.get("size") or ""),
        "downloaded_bytes": int(existing_state.get("downloaded_bytes") or 0),
        "total_bytes": int(existing_state.get("total_bytes") or 0),
        "error": "",
        "download_dir": effective_download_dir,
        "output_dir": str(existing_state.get("output_dir") or job_staging_dir),
        "tracked_files": existing_state.get("tracked_files") if isinstance(existing_state.get("tracked_files"), list) else [],
        "final_path": "",
        "updated_at": time.time(),
    }
    write_live_job_atomic(live_jobs_dir, job_id, seed_payload)

    try:
        launch_mode, runner_pid = spawn_detached_runner(job_id, cfg)
        if runner_pid > 0:
            should_record_pid = True
            if os.path.isfile(status_file):
                try:
                    with open(status_file, "r", encoding="utf-8") as sf:
                        cur = json.load(sf)
                    if isinstance(cur, dict) and str(cur.get("status") or "").lower() != "starting":
                        should_record_pid = False
                except Exception:
                    pass
            if should_record_pid:
                seed_payload["pid"] = runner_pid
                seed_payload["updated_at"] = time.time()
                write_live_job_atomic(live_jobs_dir, job_id, seed_payload)
    except Exception as spawn_exc:
        seed_payload["status"] = "failed"
        seed_payload["error"] = str(spawn_exc)[:240]
        seed_payload["updated_at"] = time.time()
        write_live_job_atomic(live_jobs_dir, job_id, seed_payload)
        return {"ok": False, "error": str(spawn_exc)[:240]}

    return {
        "ok": True,
        "job_id": job_id,
        "jobId": job_id,
        "title": display_title,
        "terminal": launch_mode,
        "downloadDir": effective_download_dir,
    }


def sweep_stale_jobs(jobs_root: str) -> None:
    now = time.time()
    live_jobs_dir = get_live_jobs_dir()
    preserved_ids = get_preserved_job_ids(live_jobs_dir)
    sweep_orphan_staging_dirs()
    try:
        for entry in os.scandir(jobs_root):
            if not entry.is_dir():
                continue
            if entry.name in preserved_ids:
                continue
            try:
                if (now - entry.stat().st_mtime) > STALE_JOB_MAX_AGE_SEC:
                    shutil.rmtree(entry.path, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass


def write_netscape_cookie_file(cookie_path: str, cookies: list[Any]) -> int:
    """
    Write spec-compliant Netscape HTTP Cookie File compatible with Python's
    MozillaCookieJar / yt-dlp YoutubeDLCookieJar.
    Crucial rule: include_subdomains ('TRUE'/'FALSE') MUST match leading '.' on domain.
    """
    lines = [
        "# Netscape HTTP Cookie File",
        "# https://curl.se/docs/http-cookies.html",
        "# Ephemeral local cookiejar generated by MyDvid; deleted automatically on exit.",
        "",
    ]
    count = 0

    for item in cookies:
        if not isinstance(item, dict):
            continue
        raw_domain = clean_header_value(item.get("domain", ""), 255).replace("\t", "")
        name = clean_header_value(item.get("name", ""), 255).replace("\t", "")
        value = clean_header_value(item.get("value", ""), 4096).replace("\t", "")
        path = clean_header_value(item.get("path", "/"), 512).replace("\t", "") or "/"

        if not raw_domain or not name:
            continue

        include_sub = bool(item.get("includeSubdomains", raw_domain.startswith(".")))
        if include_sub:
            domain = raw_domain if raw_domain.startswith(".") else f".{raw_domain}"
            sub_flag = "TRUE"
        else:
            domain = raw_domain.lstrip(".")
            sub_flag = "FALSE"

        if not domain or domain == ".":
            continue

        secure_flag = "TRUE" if bool(item.get("secure", False)) else "FALSE"
        try:
            exp_int = max(0, int(item.get("expirationDate") or 0))
        except (ValueError, TypeError):
            exp_int = 0

        lines.append(f"{domain}\t{sub_flag}\t{path}\t{secure_flag}\t{exp_int}\t{name}\t{value}")
        count += 1

    if count > 0:
        with open(cookie_path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(lines) + "\n")
    return count


# ---------------------------------------------------------------------------
# Silent Background Runner Spawner (Zero Terminal Windows)
# ---------------------------------------------------------------------------
def spawn_detached_runner(job_id: str, cfg: dict[str, Any]) -> tuple[str, int]:
    child_env = os.environ.copy()
    child_env["PYTHONUNBUFFERED"] = "1"
    python_exe = sys.executable
    if os.name == "nt" and os.path.basename(python_exe).lower() == "pythonw.exe":
        console_python = os.path.join(os.path.dirname(python_exe), "python.exe")
        if os.path.isfile(console_python):
            python_exe = console_python

    cmd = [python_exe, "-u", RUNNER_PATH, "--job-id", job_id]
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "env": child_env,
        "close_fds": True,
    }

    if os.name == "nt":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        breakaway = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x00000001)
        startupinfo.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
        popen_kwargs["startupinfo"] = startupinfo

        flag_attempts = (
            create_no_window | new_group | breakaway,
            create_no_window | new_group,
            create_no_window,
        )
        for flags in flag_attempts:
            try:
                kw = dict(popen_kwargs)
                kw["creationflags"] = flags
                proc = subprocess.Popen(cmd, **kw)
                return "silent", int(proc.pid or 0)
            except OSError:
                continue

        raise RuntimeError(L("启动后台 runner.py 进程失败。", "Failed to launch silent runner.py background process."))

    # Note: ZERO user-controlled strings, URLs, or semicolons are passed on argv!
    proc = subprocess.Popen(cmd, **popen_kwargs)
    return "detached", int(proc.pid or 0)


# ---------------------------------------------------------------------------
# Headless Format Probe (yt-dlp -J --no-playlist)
# ---------------------------------------------------------------------------
def probe_available_heights(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    yt_dlp_exe = resolve_binary("yt-dlp", cfg)
    if not yt_dlp_exe:
        return {"ok": False, "error": L("未找到 yt-dlp 可执行文件。", "yt-dlp executable not found.")}

    target_url = validate_http_url(msg.get("targetUrl"), allow_empty=False)
    referer = validate_http_url(msg.get("referer"), allow_empty=True)
    origin = validate_origin(msg.get("origin"))
    user_agent = clean_header_value(msg.get("userAgent"), max_len=1024)
    send_cookies = bool(msg.get("sendCookies", False))
    raw_cookies = msg.get("cookies") if isinstance(msg.get("cookies"), list) else []

    deno_exe = resolve_binary("deno", cfg)
    node_exe = resolve_binary("node", cfg)

    jobs_root = get_jobs_root()
    probe_dir = os.path.join(jobs_root, f"probe_{uuid.uuid4().hex}")
    os.makedirs(probe_dir, exist_ok=True)

    try:
        cmd: list[str] = [
            yt_dlp_exe,
            "-J",
            "--no-playlist",
            "--no-warnings",
            "--socket-timeout",
            "12",
        ]
        if deno_exe:
            cmd.extend(["--js-runtimes", f"deno:{deno_exe}"])
        elif node_exe:
            cmd.extend(["--js-runtimes", f"node:{node_exe}"])

        if referer:
            cmd.extend(["--referer", referer])
        if origin:
            cmd.extend(["--add-header", f"Origin:{origin}"])
        if user_agent:
            cmd.extend(["--user-agent", user_agent])

        if send_cookies and raw_cookies:
            cookie_path = os.path.join(probe_dir, "cookies.txt")
            if write_netscape_cookie_file(cookie_path, raw_cookies) > 0:
                cmd.extend(["--cookies", cookie_path])

        cmd.extend(["--", target_url])

        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            timeout=25,
            shell=False,
        )
        if proc.returncode != 0:
            err_tail = (proc.stderr or "").strip().splitlines()
            short_err = err_tail[-1] if err_tail else f"yt-dlp exited with code {proc.returncode}"
            return {"ok": False, "error": short_err[:240]}

        info = json.loads(proc.stdout)
        formats = info.get("formats")
        if not formats and isinstance(info.get("entries"), list) and info["entries"]:
            first_entry = info["entries"][0] or {}
            formats = first_entry.get("formats")

        heights: set[int] = set()
        for fmt in formats or []:
            if not isinstance(fmt, dict):
                continue
            vcodec = str(fmt.get("vcodec") or "").lower()
            ext = str(fmt.get("ext") or "").lower()
            note = str(fmt.get("format_note") or "").lower()
            if vcodec == "none" or ext == "mhtml" or "storyboard" in note:
                continue

            h = fmt.get("height")
            w = fmt.get("width")
            if isinstance(h, (int, float)) and h > 0:
                h_int = int(h)
                w_int = int(w) if isinstance(w, (int, float)) and w > 0 else 0
                tier = w_int if (w_int > 0 and h_int > w_int) else h_int
                if 144 <= tier <= 4320:
                    heights.add(tier)

        sorted_heights = sorted(heights, reverse=True)
        return {
            "ok": True,
            "heights": sorted_heights,
            "title": clean_header_value(info.get("title", ""), max_len=200),
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": L("分辨率探测超时（25 秒）。", "Resolution probe timed out after 25s.")}
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:240]}
    finally:
        shutil.rmtree(probe_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Native Windows Folder Picker & Explorer Opener
# ---------------------------------------------------------------------------
def open_native_folder_dialog(initial_dir: str) -> str | None:
    """
    Show a topmost native Windows folder selection dialog.
    Prefers tkinter.filedialog.askdirectory and falls back to PowerShell
    System.Windows.Forms.FolderBrowserDialog if tkinter is unavailable.
    """
    init_dir = initial_dir if (initial_dir and os.path.isdir(initial_dir)) else os.path.expanduser("~")
    picker_title = (
        "选择 MyDvid 下载文件夹"
        if is_chinese_system_locale()
        else "Select MyDvid Download Folder"
    )

    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        try:
            root.withdraw()
            root.attributes("-topmost", True)
            root.update()
            root.focus_force()
            selected = filedialog.askdirectory(
                parent=root,
                title=picker_title,
                initialdir=init_dir,
                mustexist=True,
            )
            return selected.strip() if isinstance(selected, str) and selected.strip() else None
        finally:
            try:
                root.destroy()
            except Exception:
                pass
    except Exception:
        pass

    if os.name == "nt":
        desc_line = "$dlg.Description = '%s'; " % picker_title.replace("'", "''")
        ps_script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
            + desc_line
            + "$dlg.UseDescriptionForTitle = $true; "
            "if ($env:MYDVID_INIT_DIR -and (Test-Path -LiteralPath $env:MYDVID_INIT_DIR)) { "
            "  $dlg.SelectedPath = $env:MYDVID_INIT_DIR "
            "}; "
            "$owner = New-Object System.Windows.Forms.Form; "
            "$owner.TopMost = $true; "
            "$res = $dlg.ShowDialog($owner); "
            "$owner.Dispose(); "
            "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }"
        )
        env = os.environ.copy()
        env["MYDVID_INIT_DIR"] = init_dir
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-STA", "-Command", ps_script],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            timeout=300,
            check=False,
        )
        chosen = (proc.stdout or "").strip()
        if proc.returncode == 0 and chosen:
            return chosen

    return None


def handle_pick_folder(cfg: dict[str, Any]) -> dict[str, Any]:
    current_dir = resolve_download_dir(cfg)
    selected = open_native_folder_dialog(current_dir)
    if not selected:
        return {"ok": True, "cancelled": True, "path": current_dir}

    normalized = validate_directory_path(selected)
    ensure_not_internal_dir(normalized, cfg)
    if not os.path.isdir(normalized):
        return {"ok": False, "error": L(f"所选路径不是有效目录：{normalized}", f"Selected path is not an existing directory: {normalized}")}

    raw_cfg = load_raw_config()
    raw_cfg["download_dir"] = normalized
    save_raw_config(raw_cfg)
    return {"ok": True, "cancelled": False, "path": normalized}


def _reveal_file_via_win32_shell(clean_dest: str) -> bool:
    import ctypes
    from ctypes import wintypes

    COINIT_APARTMENTTHREADED = 0x2

    ole32 = ctypes.windll.ole32
    shell32 = ctypes.windll.shell32

    ole32.CoInitializeEx.argtypes = [wintypes.LPVOID, wintypes.DWORD]
    ole32.CoInitializeEx.restype = ctypes.c_long
    ole32.CoUninitialize.argtypes = []
    ole32.CoUninitialize.restype = None

    shell32.ILCreateFromPathW.argtypes = [ctypes.c_wchar_p]
    shell32.ILCreateFromPathW.restype = ctypes.c_void_p

    shell32.SHOpenFolderAndSelectItems.argtypes = [
        ctypes.c_void_p,
        wintypes.UINT,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    shell32.SHOpenFolderAndSelectItems.restype = ctypes.c_long

    shell32.ILFree.argtypes = [ctypes.c_void_p]
    shell32.ILFree.restype = None

    hr_com = ole32.CoInitializeEx(None, COINIT_APARTMENTTHREADED)
    com_initialized = hr_com in (0, 1)
    pidl = None
    try:
        pidl = shell32.ILCreateFromPathW(os.path.abspath(clean_dest))
        if not pidl:
            return False
        hr_open = shell32.SHOpenFolderAndSelectItems(pidl, 0, None, 0)
        if hr_open == 0:
            time.sleep(1.2)
            return True
        return False
    finally:
        if pidl:
            shell32.ILFree(pidl)
        if com_initialized:
            ole32.CoUninitialize()


def _reveal_file_and_wait_from_env() -> None:
    target = os.environ.get("MYDVID_REVEAL_PATH", "").strip()
    if target and os.path.isfile(target):
        try:
            _reveal_file_via_win32_shell(target)
        except Exception:
            pass


def _launch_explorer_detached(target_path: str, *, select_file: bool = False) -> bool:
    if os.name != "nt":
        return False
    clean_path = os.path.normpath(os.path.abspath(target_path))
    if clean_path.startswith("\\\\?\\"):
        clean_path = clean_path[4:]

    win_dir = os.environ.get("SystemRoot") or os.environ.get("WINDIR") or r"C:\Windows"
    explorer_exe = os.path.join(win_dir, "explorer.exe")
    if not os.path.isfile(explorer_exe):
        explorer_exe = shutil.which("explorer.exe") or ""
    if not explorer_exe or not os.path.isfile(explorer_exe):
        return False

    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x00000001)
    startupinfo.wShowWindow = 1  # SW_SHOWNORMAL

    breakaway = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
    new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
    for flags in (breakaway | new_group, new_group, 0):
        try:
            if select_file:
                cmd_arg: Any = f'"{explorer_exe}" /select,"{clean_path}"'
                subprocess.Popen(
                    cmd_arg,
                    executable=explorer_exe,
                    shell=False,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    close_fds=True,
                    startupinfo=startupinfo,
                    creationflags=flags,
                )
            else:
                subprocess.Popen(
                    [explorer_exe, clean_path],
                    shell=False,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    close_fds=True,
                    startupinfo=startupinfo,
                    creationflags=flags,
                )
            return True
        except OSError:
            continue
    return False


def _launch_win32_reveal_helper(clean_dest: str) -> bool:
    if os.name != "nt":
        return False
    python_exe = sys.executable
    if os.path.basename(python_exe).lower() == "pythonw.exe":
        console_python = os.path.join(os.path.dirname(python_exe), "python.exe")
        if os.path.isfile(console_python):
            python_exe = console_python

    child_env = os.environ.copy()
    child_env["MYDVID_REVEAL_PATH"] = clean_dest
    child_env["MYDVID_HOST_DIR"] = SCRIPT_DIR

    create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
    breakaway = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)
    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x00000001)
    startupinfo.wShowWindow = getattr(subprocess, "SW_HIDE", 0)

    cmd = [
        python_exe,
        "-c",
        "import os, sys; sys.path.insert(0, os.environ['MYDVID_HOST_DIR']); import bridge; bridge._reveal_file_and_wait_from_env()",
    ]
    for flags in (create_no_window | new_group | breakaway, create_no_window | new_group):
        try:
            subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=child_env,
                close_fds=True,
                startupinfo=startupinfo,
                creationflags=flags,
            )
            return True
        except OSError:
            continue
    return False


def handle_open_folder(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    override_dir = msg.get("download_dir") or msg.get("downloadDir") or msg.get("path")
    raw_final = msg.get("final_path") or msg.get("finalPath")
    if isinstance(raw_final, str) and raw_final.strip():
        cleaned_final = clean_header_value(raw_final, max_len=4096)
        if cleaned_final and not cleaned_final.startswith("-"):
            expanded_final = os.path.expandvars(os.path.expanduser(cleaned_final))
            if "%" not in expanded_final:
                clean_final = os.path.abspath(expanded_final)
                parent_dir = os.path.dirname(clean_final)
                if parent_dir:
                    validate_directory_path(parent_dir)
                    ensure_not_internal_dir(parent_dir, cfg)
                if os.name == "nt" and os.path.isfile(clean_final):
                    if "," not in clean_final and _launch_explorer_detached(clean_final, select_file=True):
                        return {"ok": True, "path": clean_final, "revealed": True}
                    if _launch_win32_reveal_helper(clean_final):
                        return {"ok": True, "path": clean_final, "revealed": True}
                    try:
                        if _reveal_file_via_win32_shell(clean_final):
                            return {"ok": True, "path": clean_final, "revealed": True}
                    except Exception:
                        pass
                if not override_dir and parent_dir and os.path.isdir(parent_dir):
                    override_dir = parent_dir

    target_dir = resolve_download_dir(cfg, override_dir=override_dir)
    os.makedirs(target_dir, exist_ok=True)
    if not os.path.isdir(target_dir):
        return {"ok": False, "error": L(f"下载目录不存在：{target_dir}", f"Download directory does not exist: {target_dir}")}

    if os.name == "nt":
        if not _launch_explorer_detached(target_dir, select_file=False):
            os.startfile(target_dir)
    else:
        return {"ok": False, "error": L("open_folder 仅在 Windows 上受支持。", "open_folder is supported on Windows only.")}

    return {"ok": True, "path": target_dir}


def handle_reset_config() -> dict[str, Any]:
    raw_cfg = load_raw_config()
    raw_cfg["download_dir"] = DEFAULT_DOWNLOAD_DIR_RAW
    raw_cfg["open_folder_on_finish"] = True
    raw_cfg["concurrent_fragments"] = DEFAULT_THREADS
    save_raw_config(raw_cfg)
    refreshed_cfg = load_config()
    return {
        "ok": True,
        "downloadDir": resolve_download_dir(refreshed_cfg),
        "rawDownloadDir": raw_cfg.get("download_dir", DEFAULT_DOWNLOAD_DIR_RAW),
        "openFolderOnFinish": bool(refreshed_cfg.get("open_folder_on_finish", True)),
        "concurrentFragments": int(refreshed_cfg.get("concurrent_fragments") or DEFAULT_THREADS),
    }


def handle_update_settings(msg: dict[str, Any]) -> dict[str, Any]:
    raw_cfg = load_raw_config()
    current_cfg = load_config()

    if msg.get("resetDownloadDir") is True:
        raw_cfg["download_dir"] = DEFAULT_DOWNLOAD_DIR_RAW
    elif isinstance(msg.get("downloadDir"), str) and msg["downloadDir"].strip():
        raw_val = msg["downloadDir"].strip()
        validated = validate_directory_path(raw_val)
        ensure_not_internal_dir(validated, current_cfg)
        raw_cfg["download_dir"] = raw_val if "%" in raw_val else validated
    elif isinstance(msg.get("download_dir"), str) and msg["download_dir"].strip():
        raw_val = msg["download_dir"].strip()
        validated = validate_directory_path(raw_val)
        ensure_not_internal_dir(validated, current_cfg)
        raw_cfg["download_dir"] = raw_val if "%" in raw_val else validated

    if "openFolderOnFinish" in msg:
        raw_cfg["open_folder_on_finish"] = bool(msg["openFolderOnFinish"])
    elif "open_folder_on_finish" in msg:
        raw_cfg["open_folder_on_finish"] = bool(msg["open_folder_on_finish"])

    if "threads" in msg:
        raw_cfg["concurrent_fragments"] = validate_threads(msg["threads"])
    elif "concurrent_fragments" in msg:
        raw_cfg["concurrent_fragments"] = validate_threads(msg["concurrent_fragments"])

    save_raw_config(raw_cfg)
    refreshed_cfg = load_config()
    return {
        "ok": True,
        "downloadDir": resolve_download_dir(refreshed_cfg),
        "rawDownloadDir": raw_cfg.get("download_dir", DEFAULT_DOWNLOAD_DIR_RAW),
        "openFolderOnFinish": bool(refreshed_cfg.get("open_folder_on_finish", True)),
        "concurrentFragments": int(refreshed_cfg.get("concurrent_fragments") or DEFAULT_THREADS),
    }


def _run_tool_subprocess(args: list[str], timeout_sec: int) -> subprocess.CompletedProcess[str] | None:
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": timeout_sec,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    try:
        return subprocess.run(args, **kwargs)
    except Exception:
        return None


def _query_tools_status(cfg: dict[str, Any]) -> dict[str, dict[str, Any]]:
    yt_dlp_bin = resolve_binary("yt-dlp", cfg)
    ffmpeg_bin = resolve_binary("ffmpeg", cfg)
    deno_bin = resolve_binary("deno", cfg)

    yt_installed = False
    yt_version = ""
    if yt_dlp_bin:
        proc = _run_tool_subprocess([yt_dlp_bin, "--version"], timeout_sec=10)
        if proc and proc.returncode == 0 and proc.stdout.strip():
            yt_installed = True
            yt_version = proc.stdout.strip().splitlines()[0].strip()

    ff_installed = False
    ff_version = ""
    if ffmpeg_bin:
        proc = _run_tool_subprocess([ffmpeg_bin, "-version"], timeout_sec=10)
        if proc and proc.returncode == 0 and proc.stdout.strip():
            first_line = proc.stdout.strip().splitlines()[0].strip()
            m = re.search(r"ffmpeg\s+version\s+(\S+)", first_line, re.IGNORECASE)
            ff_installed = True
            ff_version = m.group(1) if m else first_line[:48]

    deno_installed = False
    deno_version = ""
    if deno_bin:
        proc = _run_tool_subprocess([deno_bin, "--version"], timeout_sec=10)
        if proc and proc.returncode == 0 and proc.stdout.strip():
            first_line = proc.stdout.strip().splitlines()[0].strip()
            m = re.search(r"deno\s+(\S+)", first_line, re.IGNORECASE)
            deno_installed = True
            deno_version = m.group(1) if m else first_line[:48]

    return {
        "yt_dlp": {"installed": yt_installed, "version": yt_version},
        "ffmpeg": {"installed": ff_installed, "version": ff_version},
        "deno": {"installed": deno_installed, "version": deno_version},
    }


def handle_get_tools_status(cfg: dict[str, Any]) -> dict[str, Any]:
    return {
        "ok": True,
        "tools": _query_tools_status(cfg),
    }


def _has_active_download_job(cfg: dict[str, Any]) -> bool:
    res = handle_get_jobs()
    for job in res.get("jobs") or []:
        if str(job.get("status") or "").lower() in ("starting", "downloading", "merging"):
            return True
    return False


def handle_update_tools(cfg: dict[str, Any]) -> dict[str, Any]:
    if _has_active_download_job(cfg):
        return {
            "ok": False,
            "error": L("有下载正在进行，无法更新工具。", "Cannot update tools while a download is in progress."),
        }

    before = _query_tools_status(cfg)
    yt_dlp_bin = resolve_binary("yt-dlp", cfg)
    winget_bin = resolve_binary("winget", cfg)

    if yt_dlp_bin:
        proc = _run_tool_subprocess([yt_dlp_bin, "-U"], timeout_sec=90)
        combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).lower() if proc else ""
        cannot_self_update = (
            proc is None
            or proc.returncode != 0
            or "installed yt-dlp with pip" in combined
            or "using the package manager" in combined
            or "cannot self-update" in combined
            or "unable to self-update" in combined
        )
        if cannot_self_update:
            in_python_scripts = "scripts" in os.path.dirname(yt_dlp_bin).lower()
            if in_python_scripts or "pip" in combined:
                _run_tool_subprocess([sys.executable, "-m", "pip", "install", "-U", "yt-dlp"], timeout_sec=90)
            elif winget_bin:
                _run_tool_subprocess(
                    [
                        winget_bin,
                        "upgrade",
                        "--id",
                        "yt-dlp.yt-dlp",
                        "-e",
                        "--accept-source-agreements",
                        "--accept-package-agreements",
                    ],
                    timeout_sec=90,
                )

    if winget_bin:
        ff_proc = _run_tool_subprocess(
            [
                winget_bin,
                "upgrade",
                "--id",
                "Gyan.FFmpeg",
                "-e",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ],
            timeout_sec=90,
        )
        ff_out = ((ff_proc.stdout or "") + "\n" + (ff_proc.stderr or "")).lower() if ff_proc else ""
        if ff_proc is None or (
            ff_proc.returncode != 0
            and ("no installed package found" in ff_out or "no package found" in ff_out)
        ):
            _run_tool_subprocess(
                [
                    winget_bin,
                    "upgrade",
                    "--id",
                    "BtbN.FFmpeg.GPL",
                    "-e",
                    "--accept-source-agreements",
                    "--accept-package-agreements",
                ],
                timeout_sec=90,
            )

    deno_bin = resolve_binary("deno", cfg)
    in_winget_deno = bool(deno_bin and "winget" in deno_bin.lower())
    if in_winget_deno and winget_bin:
        _run_tool_subprocess(
            [
                winget_bin,
                "upgrade",
                "--id",
                "DenoLand.Deno",
                "-e",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ],
            timeout_sec=90,
        )
    elif deno_bin:
        _run_tool_subprocess([deno_bin, "upgrade", "--quiet"], timeout_sec=90)
    elif winget_bin:
        _run_tool_subprocess(
            [
                winget_bin,
                "upgrade",
                "--id",
                "DenoLand.Deno",
                "-e",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ],
            timeout_sec=90,
        )

    after = _query_tools_status(cfg)

    updates: list[str] = []
    if after["yt_dlp"]["installed"] and after["yt_dlp"]["version"] != before["yt_dlp"]["version"]:
        updates.append(f"yt-dlp to {after['yt_dlp']['version']}")
    if after["ffmpeg"]["installed"] and after["ffmpeg"]["version"] != before["ffmpeg"]["version"]:
        updates.append(f"FFmpeg to {after['ffmpeg']['version']}")
    if after["deno"]["installed"] and after["deno"]["version"] != before["deno"]["version"]:
        updates.append(f"Deno to {after['deno']['version']}")

    if updates:
        summary = f"Updated {' and '.join(updates)}"
    elif after["yt_dlp"]["installed"] and after["ffmpeg"]["installed"] and after["deno"]["installed"]:
        summary = "All tools are up to date"
    else:
        missing = [
            name
            for name, key in (("yt-dlp", "yt_dlp"), ("FFmpeg", "ffmpeg"), ("Deno", "deno"))
            if not after[key]["installed"]
        ]
        summary = f"Check complete ({', '.join(missing)} not detected)"

    return {
        "ok": True,
        "tools": after,
        "summary": summary,
    }


GITHUB_UPDATE_REPO = "eumr04/MyDvid-Local-Downloader"
DEFAULT_SELF_UPDATE_ZIP_URL = f"https://github.com/{GITHUB_UPDATE_REPO}/archive/refs/heads/main.zip"
PRESERVED_UPDATE_PATHS = {
    "native_host/config.json",
    "native_host/host.bat",
    "native_host/com.mydvid.host.json",
}


def _find_update_archive_root(extract_dir: str) -> str | None:
    def _has_required_dirs(path: str) -> bool:
        return (
            os.path.isdir(os.path.join(path, "extension"))
            and os.path.isdir(os.path.join(path, "native_host"))
        )

    if _has_required_dirs(extract_dir):
        return extract_dir

    try:
        entries = sorted(os.scandir(extract_dir), key=lambda e: e.name)
    except OSError:
        entries = []

    for entry in entries:
        if entry.is_dir(follow_symlinks=False) and _has_required_dirs(entry.path):
            return entry.path

    base_depth = extract_dir.rstrip(os.sep).count(os.sep)
    for root, dirnames, _ in os.walk(extract_dir):
        depth = root.rstrip(os.sep).count(os.sep) - base_depth
        if depth >= 2:
            dirnames[:] = []
            continue
        if _has_required_dirs(root):
            return root
    return None


def _safe_extract_zip(zip_path: str, extract_dir: str) -> None:
    abs_extract = os.path.abspath(extract_dir)
    with zipfile.ZipFile(zip_path, "r") as zf:
        for member in zf.infolist():
            member_name = member.filename
            if not member_name or member_name.startswith(("/", "\\")):
                raise ValueError(L(f"不安全的压缩包条目：{member_name!r}", f"Unsafe archive entry: {member_name!r}"))
            target_path = os.path.abspath(os.path.join(abs_extract, member_name))
            if target_path != abs_extract and not target_path.startswith(abs_extract + os.sep):
                raise ValueError(L(f"压缩包条目存在路径穿越：{member_name!r}", f"Path traversal in archive entry: {member_name!r}"))
            zf.extract(member, abs_extract)


def apply_update_from_zip(zip_path: str, install_root: str, extract_parent_dir: str | None = None) -> dict[str, Any]:
    """
    Extract zip_path into a temporary extract folder, validate that the archive
    contains extension/ and native_host/ (with extension/manifest.json), and
    atomically copy updated files into install_root while preserving local bindings.
    """
    own_tmp = extract_parent_dir is None
    work_dir = extract_parent_dir or tempfile.mkdtemp(prefix="mydvid_extract_")
    extract_dir = os.path.join(work_dir, "extracted")
    os.makedirs(extract_dir, exist_ok=True)

    try:
        try:
            _safe_extract_zip(zip_path, extract_dir)
        except Exception:
            return {"ok": False, "error": L("更新压缩包结构无效", "Invalid update archive structure")}

        archive_root = _find_update_archive_root(extract_dir)
        if not archive_root:
            return {"ok": False, "error": L("更新压缩包结构无效", "Invalid update archive structure")}

        manifest_src = os.path.join(archive_root, "extension", "manifest.json")
        if not os.path.isfile(manifest_src):
            return {"ok": False, "error": L("更新压缩包结构无效", "Invalid update archive structure")}

        try:
            with open(manifest_src, "r", encoding="utf-8") as mf:
                manifest_obj = json.load(mf)
            if not isinstance(manifest_obj, dict) or not str(manifest_obj.get("version") or "").strip():
                return {"ok": False, "error": L("更新压缩包结构无效", "Invalid update archive structure")}
        except Exception:
            return {"ok": False, "error": L("更新压缩包结构无效", "Invalid update archive structure")}

        abs_install = os.path.abspath(install_root)
        for root, dirnames, filenames in os.walk(archive_root):
            dirnames[:] = [d for d in dirnames if d != "__pycache__" and d != ".git"]
            for fname in filenames:
                src_file = os.path.join(root, fname)
                rel_path = os.path.relpath(src_file, archive_root)
                rel_posix = rel_path.replace("\\", "/").lower()
                if rel_posix in PRESERVED_UPDATE_PATHS:
                    continue

                dest_file = os.path.join(abs_install, rel_path)
                dest_dir = os.path.dirname(dest_file)
                os.makedirs(dest_dir, exist_ok=True)
                tmp_dest = f"{dest_file}.{uuid.uuid4().hex}.upd.tmp"
                try:
                    shutil.copyfile(src_file, tmp_dest)
                    atomic_replace_with_retry(tmp_dest, dest_file)
                finally:
                    _safe_unlink(tmp_dest)

        pycache_dir = os.path.join(abs_install, "native_host", "__pycache__")
        if os.path.isdir(pycache_dir):
            try:
                for entry in os.scandir(pycache_dir):
                    if entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(".pyc"):
                        try:
                            os.remove(entry.path)
                        except OSError:
                            pass
            except OSError:
                pass

        installed_manifest = os.path.join(abs_install, "extension", "manifest.json")
        new_version = str(manifest_obj.get("version") or "").strip()
        try:
            with open(installed_manifest, "r", encoding="utf-8") as imf:
                loaded = json.load(imf)
                if isinstance(loaded, dict) and loaded.get("version"):
                    new_version = str(loaded["version"]).strip()
        except Exception:
            pass

        return {"ok": True, "version": new_version}
    finally:
        if own_tmp:
            shutil.rmtree(work_dir, ignore_errors=True)


def handle_self_update(msg: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    if _has_active_download_job(cfg):
        return {
            "ok": False,
            "error": L("有下载正在进行，无法更新扩展。", "Cannot update extension while a download is in progress."),
        }

    raw_url = msg.get("zip_url") if "zip_url" in msg else msg.get("zipUrl")
    zip_url = str(raw_url or "").strip() or DEFAULT_SELF_UPDATE_ZIP_URL

    try:
        zip_url = validate_http_url(zip_url, allow_empty=False)
        parsed = urllib.parse.urlsplit(zip_url)
        host_lower = (parsed.hostname or "").lower()
        unquoted_path = urllib.parse.unquote(parsed.path or "")
        if ".." in (parsed.path or "") or "\\" in (parsed.path or "") or ".." in unquoted_path or "\\" in unquoted_path:
            return {"ok": False, "error": L("更新压缩包地址路径无效。", "Invalid update archive URL path.")}
        path_lower = unquoted_path.lower()
        repo_slug = GITHUB_UPDATE_REPO.lower()
        allowed_repo_url = (
            (host_lower == "github.com" and path_lower.startswith((f"/{repo_slug}/releases/download/", f"/{repo_slug}/archive/")))
            or (host_lower == "api.github.com" and path_lower.startswith(f"/repos/{repo_slug}/zipball/"))
            or (host_lower == "codeload.github.com" and path_lower.startswith(f"/{repo_slug}/"))
        )
        if parsed.scheme.lower() != "https" or not allowed_repo_url:
            return {"ok": False, "error": L(f"更新地址必须属于 https://github.com/{GITHUB_UPDATE_REPO}。", f"Update URL must belong to https://github.com/{GITHUB_UPDATE_REPO}.")}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}

    install_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    tmp_root = tempfile.mkdtemp(prefix="mydvid_upd_")
    zip_path = os.path.join(tmp_root, "update.zip")

    try:
        req = urllib.request.Request(zip_url, headers={"User-Agent": "MyDvid-Updater"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            with open(zip_path, "wb") as out_f:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    out_f.write(chunk)

        result = apply_update_from_zip(zip_path, install_root, extract_parent_dir=tmp_root)
    except Exception as exc:
        result = {"ok": False, "error": L(f"更新失败：{str(exc)[:220]}", f"Update failed: {str(exc)[:220]}")}
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)

    return result


# ---------------------------------------------------------------------------
# Request Dispatch
# ---------------------------------------------------------------------------
def handle_request(msg: dict[str, Any]) -> dict[str, Any]:
    action = msg.get("action", "")
    if action == "get_jobs":
        return handle_get_jobs()
    if action == "dismiss_job":
        return handle_dismiss_job(msg, load_config())

    if action in BINARY_DEPENDENT_ACTIONS:
        refresh_windows_path()
    cfg = load_config()
    raw_cfg = load_raw_config()

    if action == "ping":
        yt_dlp_bin = resolve_binary("yt-dlp", cfg)
        ffmpeg_bin = resolve_binary("ffmpeg", cfg)
        missing = []
        if not yt_dlp_bin:
            missing.append("yt-dlp")
        if not ffmpeg_bin:
            missing.append("ffmpeg")
        if missing:
            return {
                "ok": False,
                "error": L(f"PATH 中缺少必需的组件：{', '.join(missing)}", f"Missing required binaries in PATH: {', '.join(missing)}"),
            }
        return {
            "ok": True,
            "version": "1.3.1",
            "jsRuntime": detect_js_runtime(cfg),
            "downloadDir": resolve_download_dir(cfg),
            "rawDownloadDir": raw_cfg.get("download_dir", DEFAULT_DOWNLOAD_DIR_RAW),
            "openFolderOnFinish": bool(cfg.get("open_folder_on_finish", True)),
        }

    if action == "pick_folder":
        return handle_pick_folder(cfg)

    if action == "open_folder":
        return handle_open_folder(msg, cfg)

    if action in ("update_settings", "save_config"):
        return handle_update_settings(msg)

    if action == "reset_config":
        return handle_reset_config()

    if action == "get_tools_status":
        return handle_get_tools_status(cfg)

    if action == "update_tools":
        return handle_update_tools(cfg)

    if action == "self_update":
        return handle_self_update(msg, cfg)

    if action == "cancel_job":
        return handle_cancel_job(msg, cfg)

    if action == "resume_job":
        return handle_resume_job(msg, cfg)

    if action == "probe":
        return probe_available_heights(msg, cfg)

    if action == "download":
        target_url = validate_http_url(msg.get("targetUrl"), allow_empty=False)
        page_url = validate_http_url(msg.get("pageUrl"), allow_empty=True)
        referer = validate_http_url(msg.get("referer"), allow_empty=True)
        origin = validate_origin(msg.get("origin"))
        user_agent = clean_header_value(msg.get("userAgent"), max_len=1024)
        title_hint = clean_header_value(msg.get("titleHint"), max_len=300)
        variant_res = clean_header_value(msg.get("variantResolution"), max_len=32)

        mode = msg.get("mode", "extractor")
        if mode not in ALLOWED_MODES:
            mode = "extractor"

        stream_role = clean_header_value(msg.get("streamRole"), max_len=16).lower()
        if stream_role not in ALLOWED_ROLES:
            stream_role = ""

        quality = validate_quality(msg.get("quality", "best"))
        threads = validate_threads(msg.get("threads"))

        raw_dl_override = msg.get("download_dir") if msg.get("download_dir") is not None else msg.get("downloadDir")
        resolved_dl_override = (
            validate_directory_path(raw_dl_override, allow_empty=True)
            if isinstance(raw_dl_override, str)
            else ""
        )
        if resolved_dl_override:
            ensure_not_internal_dir(resolved_dl_override, cfg)
        effective_download_dir = resolved_dl_override or resolve_download_dir(cfg)

        if "open_folder_on_finish" in msg:
            open_folder_on_finish = bool(msg["open_folder_on_finish"])
        elif "openFolderOnFinish" in msg:
            open_folder_on_finish = bool(msg["openFolderOnFinish"])
        else:
            open_folder_on_finish = bool(cfg.get("open_folder_on_finish", True))

        send_cookies = bool(msg.get("sendCookies", False))
        raw_cookies = msg.get("cookies") if isinstance(msg.get("cookies"), list) else []

        jobs_root = get_jobs_root()
        live_jobs_dir = get_live_jobs_dir()
        sweep_stale_jobs(jobs_root)

        job_id = f"job_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"
        job_dir = os.path.join(jobs_root, job_id)
        os.makedirs(job_dir, exist_ok=True)

        cookie_count = 0
        cookie_path = os.path.join(job_dir, "cookies.txt")
        if send_cookies and raw_cookies:
            cookie_count = write_netscape_cookie_file(cookie_path, raw_cookies)

        job_spec = {
            "jobId": job_id,
            "createdAt": int(time.time()),
            "mode": mode,
            "streamRole": stream_role,
            "variantResolution": variant_res,
            "quality": quality,
            "threads": threads,
            "targetUrl": target_url,
            "pageUrl": page_url,
            "titleHint": title_hint,
            "referer": referer,
            "origin": origin,
            "userAgent": user_agent,
            "downloadDir": resolved_dl_override,
            "openFolderOnFinish": open_folder_on_finish,
            "hasCookies": cookie_count > 0,
            "cookieCount": cookie_count,
        }

        job_json_path = os.path.join(job_dir, "job.json")
        job_json_tmp = f"{job_json_path}.{uuid.uuid4().hex}.tmp"
        try:
            with open(job_json_tmp, "w", encoding="utf-8", newline="\n") as f:
                json.dump(job_spec, f, indent=2, ensure_ascii=False)
                f.write("\n")
            atomic_replace_with_retry(job_json_tmp, job_json_path)
        finally:
            _safe_unlink(job_json_tmp)

        # Support test/dry-run mode during automated verification without popping a GUI window
        if msg.get("dryRun") is True:
            return {
                "ok": True,
                "dryRun": True,
                "job_id": job_id,
                "jobId": job_id,
                "jobDir": job_dir,
                "downloadDir": effective_download_dir,
                "cookieCount": cookie_count,
                "jsRuntime": detect_js_runtime(cfg),
            }

        display_quality = (
            variant_res if (quality == "variant_locked" and variant_res) else quality
        )
        display_title = (title_hint or target_url or "Video")[:300]

        seed_payload = {
            "job_id": job_id,
            "pid": 0,
            "title": display_title,
            "quality": display_quality,
            "status": "starting",
            "percent": 0.0,
            "speed": "",
            "eta": "",
            "size": "",
            "error": "",
            "download_dir": effective_download_dir,
            "output_dir": "",
            "tracked_files": [],
            "final_path": "",
            "updated_at": time.time(),
        }

        # Pre-seed per-job JSON state as 'starting' before spawning runner so immediate polls never race
        write_live_job_atomic(live_jobs_dir, job_id, seed_payload)
        try:
            launch_mode, runner_pid = spawn_detached_runner(job_id, cfg)
            if runner_pid > 0:
                status_file = os.path.join(live_jobs_dir, f"{job_id}.json")
                should_record_pid = True
                if os.path.isfile(status_file):
                    try:
                        with open(status_file, "r", encoding="utf-8") as sf:
                            existing_state = json.load(sf)
                        if (
                            isinstance(existing_state, dict)
                            and str(existing_state.get("status") or "").lower() != "starting"
                        ):
                            should_record_pid = False
                    except Exception:
                        pass
                if should_record_pid:
                    seed_payload["pid"] = runner_pid
                    seed_payload["updated_at"] = time.time()
                    write_live_job_atomic(live_jobs_dir, job_id, seed_payload)
        except Exception as spawn_exc:
            write_live_job_atomic(
                live_jobs_dir,
                job_id,
                {
                    "job_id": job_id,
                    "pid": 0,
                    "title": display_title,
                    "quality": display_quality,
                    "status": "failed",
                    "percent": 0.0,
                    "speed": "",
                    "eta": "",
                    "size": "",
                    "error": str(spawn_exc)[:240],
                    "download_dir": effective_download_dir,
                    "final_path": "",
                    "updated_at": time.time(),
                },
            )
            shutil.rmtree(job_dir, ignore_errors=True)
            raise

        return {
            "ok": True,
            "job_id": job_id,
            "jobId": job_id,
            "terminal": launch_mode,
            "downloadDir": effective_download_dir,
            "cookieCount": cookie_count,
            "jsRuntime": detect_js_runtime(cfg),
        }

    return {"ok": False, "error": L(f"未知操作：{action!r}", f"Unknown action: {action!r}")}


def main() -> int:
    try:
        while True:
            msg = read_native_message()
            if msg is None:
                return 0
            try:
                response = handle_request(msg)
            except Exception as req_exc:
                response = {"ok": False, "error": str(req_exc)}
            send_native_message(response)
    except Exception as exc:
        try:
            send_native_message({"ok": False, "error": str(exc)})
        except Exception:
            sys.stderr.write(f"[MyDvid bridge fatal] {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
