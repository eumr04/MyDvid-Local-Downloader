#!/usr/bin/env python3
"""
MyDvid Local Downloader — Isolated Terminal Execution Engine (runner.py)

Invoked inside Windows Terminal (or standalone console) via:
    python.exe runner.py <32-char-hex-job-id>

Responsibilities:
1. Sweeps abandoned subdirectories older than 24 hours (86400s) in staging and jobs
   roots at startup (strictly excluding active <job_id> and never touching download_dir).
2. Hooks Win32 SetConsoleCtrlHandler (CTRL_C, CTRL_BREAK, CTRL_CLOSE, CTRL_LOGOFF,
   CTRL_SHUTDOWN) + atexit so closing the terminal window ('X') immediately kills the
   active yt-dlp/ffmpeg child process tree (taskkill /F /T) and wipes <staging_dir>\\<job_id>\\
   and <jobs>\\<job_id>\\ before Windows terminates the process.
3. Auto-detects JavaScript runtime for YouTube EJS (Deno default -> Node fallback).
4. Executes yt-dlp via managed subprocess.Popen inside <staging_dir>\\<job_id>\\ with
   validated -N threads and bounded resolution selectors.
5. Verifies staged .mp4 audio codec and converts non-AAC (Opus/Vorbis/FLAC) audio to AAC
   with zero video re-encoding (-c:v copy) before moving atomically to download_dir.
6. Auto-closes after 3 seconds on exit code 0; stays open with diagnostics on error.
"""

from __future__ import annotations

import atexit
import codecs
import datetime
import errno
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from typing import Any

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(SCRIPT_DIR, "config.json")
JOB_ID_RE = re.compile(r"^(?:job_\d+_[0-9a-f]{6}|[0-9a-f]{32})$")
HEIGHT_QUALITY_RE = re.compile(r"^(\d{3,4})p$", re.IGNORECASE)
TEMP_ARTIFACT_RE = re.compile(
    r"(\.part$|\.ytdl$|\.temp$|\.tmp$|\.aac_remux\.mp4$|(?:\.part)?-Frag\d+)",
    re.IGNORECASE,
)

ABANDONED_FOLDER_MAX_AGE_SEC = 86400  # 24 hours
ORPHAN_STAGING_TTL_SECONDS = 15 * 60   # 15 minutes for orphaned staging dirs
FAILED_JOB_TTL_SECONDS = 2 * 3600      # 2 hours for failed jobs
PAUSED_OFFLINE_TTL_SECONDS = 6 * 3600  # 6 hours for paused_offline jobs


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
    """Return the Chinese or English console message based on the system locale."""
    return zh if ZH_LOCALE else en


# Win32 Console Control Event constants
CTRL_C_EVENT = 0
CTRL_BREAK_EVENT = 1
CTRL_CLOSE_EVENT = 2
CTRL_LOGOFF_EVENT = 5
CTRL_SHUTDOWN_EVENT = 6
HANDLED_CTRL_EVENTS = {
    CTRL_C_EVENT,
    CTRL_BREAK_EVENT,
    CTRL_CLOSE_EVENT,
    CTRL_LOGOFF_EVENT,
    CTRL_SHUTDOWN_EVENT,
}

# Module-level process & cleanup state (prevents GC of ctypes callback and races)
_PROC_LOCK = threading.Lock()
_CLEANUP_LOCK = threading.Lock()
_STATUS_LOCK = threading.Lock()
_ABORT_EVENT = threading.Event()
_ACTIVE_PROC: subprocess.Popen[Any] | None = None
_CONSOLE_CTRL_HANDLER_REF: Any = None
_FINAL_STATUS_WRITTEN: bool = False
_PRESERVE_JOB_FOR_RESUME: bool = False

_CURRENT_JOB_ID: str = ""
_CURRENT_JOB_DIR: str = ""
_CURRENT_STAGING_DIR: str = ""
_CURRENT_DOWNLOAD_DIR: str = ""
_CURRENT_STATUS_PATH: str = ""
_CURRENT_TITLE_HINT: str = ""
_CURRENT_QUALITY_LABEL: str = "best"
_CURRENT_SELECTED_META_PATH: str = ""
_RUNTIME_QUALITY_SYNCED: bool = False
_LAST_PROGRESS_WRITE_TS: float = 0.0
_DOWNLOAD_PASS_COUNT: int = 0
_PRIMARY_STREAM_COMPLETED: bool = False
_SEEN_DOWNLOAD_DESTS: set[str] = set()
_LIVE_STATE: dict[str, Any] = {
    "status": "starting",
    "percent": 0.0,
    "speed": "",
    "eta": "",
    "size": "",
    "downloaded_bytes": 0,
    "total_bytes": 0,
    "error": "",
    "final_path": "",
    "output_dir": "",
    "tracked_files": [],
}

YT_PROGRESS_PCT_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%", re.IGNORECASE)
YT_PROGRESS_SIZE_RE = re.compile(r"\bof\s+(?:~\s*)?([0-9.]+\s*[KMGTP]?i?B)\b", re.IGNORECASE)
YT_PROGRESS_SPEED_RE = re.compile(r"\bat\s+([0-9.]+\s*[KMGTP]?i?B/s)\b", re.IGNORECASE)
YT_PROGRESS_ETA_RE = re.compile(r"\bETA\s+([0-9:]+)\b", re.IGNORECASE)
YT_STAGE_MERGING_RE = re.compile(r"\[(?:Merger|ExtractAudio|VideoRemuxer|Fixup[^\]]*)\]", re.IGNORECASE)
YT_DL_DEST_PATH_RE = re.compile(r"\[download\]\s+Destination:\s+(.+)$", re.IGNORECASE)
YT_EXTRACT_DEST_PATH_RE = re.compile(r"\[ExtractAudio\]\s+Destination:\s+(.+)$", re.IGNORECASE)
YT_MERGER_PATH_RE = re.compile(r'\[Merger\]\s+Merging formats into\s+(?:"([^"]+)"|(.+))$', re.IGNORECASE)

ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
C_RESET = "\033[0m"
C_BOLD = "\033[1m"
C_GREEN = "\033[92m"
C_CYAN = "\033[96m"
C_YELLOW = "\033[93m"
C_RED = "\033[91m"
C_DIM = "\033[90m"


# ---------------------------------------------------------------------------
# Managed Child Process Execution, Signal Handling & Thread-Safe Cleanup
# ---------------------------------------------------------------------------
def remove_dir_with_retries(target_dir: str, attempts: int = 8) -> None:
    """
    Remove a directory tree with short backoff retries in case Windows takes a few
    milliseconds to release .part / .ytdl file handles after child termination.
    """
    for attempt in range(attempts):
        if not os.path.exists(target_dir):
            return
        shutil.rmtree(target_dir, ignore_errors=True)
        if not os.path.exists(target_dir):
            return
        if attempt < attempts - 1:
            time.sleep(0.05 * (attempt + 1))


def terminate_active_child() -> None:
    """
    Immediately kill the active yt-dlp / ffmpeg child process tree so open file
    locks inside <staging_dir>\\<job_id>\\ are released before cleanup runs.
    """
    with _PROC_LOCK:
        proc = _ACTIVE_PROC

    if proc is None or proc.poll() is not None:
        return

    pid = proc.pid
    if sys.platform == "win32" and pid and pid > 0:
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                timeout=3,
                check=False,
            )
        except Exception:
            pass

    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass

    try:
        proc.wait(timeout=1.5)
    except Exception:
        pass


def cleanup_ephemeral_dirs(force: bool = False) -> None:
    """
    Idempotent, thread-safe cleanup removing ONLY the current job's ephemeral
    cookie/metadata folder and <staging_dir>\\<job_id>\\ folder.
    Preserves both directories when _PRESERVE_JOB_FOR_RESUME is True (unless forced).
    Never touches download_dir or any sibling job's folders.
    """
    with _CLEANUP_LOCK:
        if _PRESERVE_JOB_FOR_RESUME and not force:
            return
        job_id = _CURRENT_JOB_ID
        job_dir = _CURRENT_JOB_DIR
        staging_dir = _CURRENT_STAGING_DIR
        dl_dir = _CURRENT_DOWNLOAD_DIR

        if not job_id:
            return

        if job_dir and os.path.basename(job_dir) == job_id and os.path.isdir(job_dir):
            if not dl_dir or os.path.normcase(job_dir) != os.path.normcase(dl_dir):
                remove_dir_with_retries(job_dir)

        if staging_dir and os.path.basename(staging_dir) == job_id and os.path.isdir(staging_dir):
            if not dl_dir or os.path.normcase(staging_dir) != os.path.normcase(dl_dir):
                remove_dir_with_retries(staging_dir)


def get_live_jobs_dir(local_app_data: str | None = None) -> str:
    base = local_app_data or os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
    root = os.path.join(base, "MyDvid", "jobs")
    os.makedirs(root, exist_ok=True)
    return root


def _read_existing_status_on_disk(status_path: str) -> str:
    try:
        with open(status_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return str(data.get("status") or "").lower()
    except Exception:
        pass
    return ""


def _read_status_and_updated_at(status_path: str) -> tuple[str, float]:
    status = ""
    updated_at = 0.0
    try:
        with open(status_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            status = str(data.get("status") or "").lower()
            try:
                updated_at = float(data.get("updated_at") or 0.0)
            except (TypeError, ValueError):
                updated_at = 0.0
    except Exception:
        pass
    if updated_at <= 0.0:
        try:
            updated_at = os.stat(status_path, follow_symlinks=False).st_mtime
        except OSError:
            updated_at = time.time()
    return status, updated_at


def _purge_job_artifacts(
    job_id: str,
    staging_root: str = "",
    jobs_root: str = "",
    status_root: str = "",
    download_dir: str = "",
) -> None:
    if not job_id or not JOB_ID_RE.match(job_id):
        return
    abs_dl = os.path.normcase(os.path.abspath(download_dir)) if download_dir else ""

    if staging_root and os.path.isdir(staging_root):
        cand_stage = os.path.join(staging_root, job_id)
        if os.path.isdir(cand_stage):
            if not abs_dl or os.path.normcase(os.path.abspath(cand_stage)) != abs_dl:
                shutil.rmtree(cand_stage, ignore_errors=True)

    if jobs_root and os.path.isdir(jobs_root):
        cand_job = os.path.join(jobs_root, job_id)
        if os.path.isdir(cand_job):
            if not abs_dl or os.path.normcase(os.path.abspath(cand_job)) != abs_dl:
                shutil.rmtree(cand_job, ignore_errors=True)

    if status_root and os.path.isdir(status_root):
        _safe_unlink_file(os.path.join(status_root, f"{job_id}.json"))


def _safe_unlink_file(path: str) -> None:
    try:
        if path and (os.path.isfile(path) or os.path.islink(path)):
            os.remove(path)
    except OSError:
        pass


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
        _safe_unlink_file(tmp_path)


def check_cancelled_on_disk() -> bool:
    global _FINAL_STATUS_WRITTEN
    if _ABORT_EVENT.is_set():
        return True
    with _STATUS_LOCK:
        status_path = _CURRENT_STATUS_PATH
        if status_path and os.path.isfile(status_path):
            if _read_existing_status_on_disk(status_path) == "cancelled":
                _FINAL_STATUS_WRITTEN = True
                _ABORT_EVENT.set()
                return True
    return _ABORT_EVENT.is_set()


def _add_tracked_file_locked(raw_path: str) -> bool:
    cleaned = str(raw_path or "").strip().strip('"')
    if not cleaned:
        return False
    abs_path = os.path.abspath(cleaned)
    norm_new = os.path.normcase(abs_path)
    tracked: list[str] = _LIVE_STATE.setdefault("tracked_files", [])
    if any(os.path.normcase(existing) == norm_new for existing in tracked):
        return False
    tracked.append(abs_path)
    parent = os.path.dirname(abs_path)
    if parent:
        _LIVE_STATE["output_dir"] = parent
    return True


def write_job_status(
    status: str,
    *,
    title: str | None = None,
    quality: str | None = None,
    percent: float | None = None,
    speed: str | None = None,
    eta: str | None = None,
    size: str | None = None,
    downloaded_bytes: int | None = None,
    total_bytes: int | None = None,
    final_path: str | None = None,
    error: str | None = None,
    download_dir: str | None = None,
    output_dir: str | None = None,
    tracked_file: str | None = None,
    min_interval_sec: float = 0.0,
) -> None:
    """
    Atomically persist per-job progress & status to
    %LOCALAPPDATA%\\MyDvid\\jobs\\<job_id>.json via write .tmp + os.replace.
    """
    global _FINAL_STATUS_WRITTEN, _LAST_PROGRESS_WRITE_TS, _CURRENT_QUALITY_LABEL

    with _STATUS_LOCK:
        status_path = _CURRENT_STATUS_PATH
        job_id = _CURRENT_JOB_ID
        if not status_path or not job_id:
            return
        if _FINAL_STATUS_WRITTEN:
            return

        added_tracked = _add_tracked_file_locked(tracked_file) if tracked_file else False
        if output_dir is not None and str(output_dir).strip():
            _LIVE_STATE["output_dir"] = str(output_dir).strip()

        now = time.time()
        prev_status = str(_LIVE_STATE.get("status") or "starting")
        if (
            min_interval_sec > 0.0
            and not added_tracked
            and status == prev_status
            and (now - _LAST_PROGRESS_WRITE_TS) < min_interval_sec
        ):
            # Update in-memory values even if throttled for disk flush
            if percent is not None:
                _LIVE_STATE["percent"] = max(0.0, min(100.0, float(percent)))
            if speed is not None:
                _LIVE_STATE["speed"] = str(speed).strip()
            if eta is not None:
                _LIVE_STATE["eta"] = str(eta).strip()
            if size is not None:
                _LIVE_STATE["size"] = str(size).strip()
            if downloaded_bytes is not None:
                _LIVE_STATE["downloaded_bytes"] = max(0, int(downloaded_bytes))
            if total_bytes is not None:
                _LIVE_STATE["total_bytes"] = max(0, int(total_bytes))
            return

        if status != "cancelled" and os.path.isfile(status_path):
            if _read_existing_status_on_disk(status_path) == "cancelled":
                _FINAL_STATUS_WRITTEN = True
                _ABORT_EVENT.set()
                return

        if percent is not None:
            _LIVE_STATE["percent"] = max(0.0, min(100.0, float(percent)))
        if speed is not None:
            _LIVE_STATE["speed"] = str(speed).strip()
        if eta is not None:
            _LIVE_STATE["eta"] = str(eta).strip()
        if size is not None:
            _LIVE_STATE["size"] = str(size).strip()
        if downloaded_bytes is not None:
            _LIVE_STATE["downloaded_bytes"] = max(0, int(downloaded_bytes))
        if total_bytes is not None:
            _LIVE_STATE["total_bytes"] = max(0, int(total_bytes))
        if final_path is not None:
            _LIVE_STATE["final_path"] = str(final_path).strip()
        if error is not None:
            _LIVE_STATE["error"] = str(error).strip()[:280]
        _LIVE_STATE["status"] = status

        resolved_title = (title if title is not None else _CURRENT_TITLE_HINT) or "Video"
        resolved_quality = (quality if quality is not None else _CURRENT_QUALITY_LABEL) or "best"
        _CURRENT_QUALITY_LABEL = str(resolved_quality).strip()[:40]
        resolved_dl = download_dir if download_dir is not None else _CURRENT_DOWNLOAD_DIR
        resolved_out_dir = str(_LIVE_STATE.get("output_dir") or _CURRENT_STAGING_DIR or resolved_dl or "").strip()

        pct_rounded = round(float(_LIVE_STATE["percent"]), 1)
        payload = {
            "job_id": job_id,
            "pid": os.getpid(),
            "title": str(resolved_title).strip()[:300],
            "quality": str(resolved_quality).strip()[:40],
            "status": status,
            "percent": pct_rounded,
            "progress": pct_rounded,
            "speed": _LIVE_STATE["speed"],
            "eta": _LIVE_STATE["eta"],
            "size": _LIVE_STATE["size"],
            "downloaded_bytes": int(_LIVE_STATE.get("downloaded_bytes") or 0),
            "total_bytes": int(_LIVE_STATE.get("total_bytes") or 0),
            "error": _LIVE_STATE["error"],
            "download_dir": str(resolved_dl or "").strip(),
            "output_dir": resolved_out_dir,
            "tracked_files": list(_LIVE_STATE.get("tracked_files") or []),
            "final_path": _LIVE_STATE["final_path"],
            "updated_at": now,
        }

        tmp_path = f"{status_path}.{uuid.uuid4().hex}.tmp"
        try:
            os.makedirs(os.path.dirname(status_path), exist_ok=True)
            with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
                json.dump(payload, f, indent=2, ensure_ascii=False)
                f.write("\n")
            atomic_replace_with_retry(tmp_path, status_path)
            _LAST_PROGRESS_WRITE_TS = now
            if status in ("completed", "failed", "cancelled", "paused_offline"):
                _FINAL_STATUS_WRITTEN = True
        except OSError:
            pass
        finally:
            _safe_unlink_file(tmp_path)


def _resolve_video_tier_from_dims(raw_height: Any, raw_width: Any) -> int:
    try:
        h = int(float(str(raw_height).strip()))
    except (TypeError, ValueError):
        return 0
    try:
        w = int(float(str(raw_width).strip()))
    except (TypeError, ValueError):
        w = 0
    if h <= 0:
        return 0
    tier = w if (w > 0 and h > w) else h
    return tier if 144 <= tier <= 4320 else 0


def sync_runtime_selected_quality() -> None:
    """
    Once yt-dlp finishes format selection and writes before_dl metadata to
    selected_format.txt, sync the real selected stream height (e.g. '1080p')
    into <job_id>.json so the extension badge always reflects reality.
    """
    global _RUNTIME_QUALITY_SYNCED, _CURRENT_QUALITY_LABEL
    quality = str(_CURRENT_QUALITY_LABEL or "best").strip() or "best"
    if _RUNTIME_QUALITY_SYNCED:
        return
    if quality.lower() == "mp3":
        _RUNTIME_QUALITY_SYNCED = True
        return
    meta_path = _CURRENT_SELECTED_META_PATH
    if not meta_path or not os.path.isfile(meta_path):
        return
    try:
        with open(meta_path, "r", encoding="utf-8", errors="replace") as f:
            lines = [ln.strip() for ln in f.read().splitlines() if ln.strip()]
    except OSError:
        return

    for line in lines:
        parts = line.split("|")
        if len(parts) < 2:
            continue
        tier = _resolve_video_tier_from_dims(parts[0], parts[1])
        if tier > 0:
            new_quality = f"{tier}p"
            _RUNTIME_QUALITY_SYNCED = True
            if new_quality.lower() != quality.lower():
                quality = new_quality
                _CURRENT_QUALITY_LABEL = quality
                write_job_status(
                    str(_LIVE_STATE.get("status") or "downloading"),
                    quality=quality,
                    min_interval_sec=0.0,
                )
            return


def parse_yt_dlp_progress_line(raw_line: str) -> None:
    global _DOWNLOAD_PASS_COUNT, _PRIMARY_STREAM_COMPLETED
    clean = ANSI_ESCAPE_RE.sub("", raw_line or "").strip()
    if not clean:
        return

    if not _RUNTIME_QUALITY_SYNCED:
        sync_runtime_selected_quality()

    dl_dest_match = YT_DL_DEST_PATH_RE.search(clean)
    if dl_dest_match:
        dest_path = dl_dest_match.group(1).strip()
        norm_dest = os.path.normcase(os.path.abspath(dest_path.strip('"')))
        if norm_dest and norm_dest not in _SEEN_DOWNLOAD_DESTS:
            _SEEN_DOWNLOAD_DESTS.add(norm_dest)
            _DOWNLOAD_PASS_COUNT += 1
        next_status = "downloading" if _LIVE_STATE.get("status") == "starting" else str(_LIVE_STATE.get("status") or "downloading")
        write_job_status(next_status, tracked_file=dest_path)
        return

    extract_dest_match = YT_EXTRACT_DEST_PATH_RE.search(clean)
    if extract_dest_match:
        dest_path = extract_dest_match.group(1).strip()
        write_job_status(
            "merging",
            percent=max(float(_LIVE_STATE.get("percent") or 0.0), 99.0),
            speed="",
            eta="",
            tracked_file=dest_path,
        )
        return

    merger_match = YT_MERGER_PATH_RE.search(clean)
    if merger_match:
        merged_path = (merger_match.group(1) or merger_match.group(2) or "").strip()
        write_job_status(
            "merging",
            percent=max(float(_LIVE_STATE.get("percent") or 0.0), 99.0),
            speed="",
            eta="",
            tracked_file=merged_path,
        )
        return

    if YT_STAGE_MERGING_RE.search(clean):
        write_job_status(
            "merging",
            percent=max(float(_LIVE_STATE.get("percent") or 0.0), 99.0),
            speed="",
            eta="",
        )
        return

    pct_match = YT_PROGRESS_PCT_RE.search(clean)
    if pct_match:
        try:
            raw_pct = float(pct_match.group(1))
        except ValueError:
            raw_pct = float(_LIVE_STATE.get("percent") or 0.0)
        size_m = YT_PROGRESS_SIZE_RE.search(clean)
        speed_m = YT_PROGRESS_SPEED_RE.search(clean)
        eta_m = YT_PROGRESS_ETA_RE.search(clean)

        existing_size = str(_LIVE_STATE.get("size") or "")
        if _DOWNLOAD_PASS_COUNT >= 2 and _PRIMARY_STREAM_COMPLETED:
            effective_pct = max(float(_LIVE_STATE.get("percent") or 0.0), min(raw_pct, 99.0))
            next_size = existing_size if existing_size else (size_m.group(1).replace(" ", "") if size_m else "")
        else:
            if _DOWNLOAD_PASS_COUNT <= 1 and raw_pct >= 100.0:
                _PRIMARY_STREAM_COMPLETED = True
            effective_pct = min(raw_pct, 99.0) if raw_pct >= 100.0 else raw_pct
            next_size = size_m.group(1).replace(" ", "") if size_m else existing_size

        total_b = _parse_size_to_bytes(next_size)
        dl_b = int(total_b * (effective_pct / 100.0)) if total_b > 0 else int(_LIVE_STATE.get("downloaded_bytes") or 0)

        write_job_status(
            "downloading",
            percent=effective_pct,
            size=next_size,
            downloaded_bytes=dl_b if dl_b > 0 else None,
            total_bytes=total_b if total_b > 0 else None,
            speed=speed_m.group(1).replace(" ", "") if speed_m else ("" if raw_pct >= 100.0 else _LIVE_STATE.get("speed", "")),
            eta=eta_m.group(1) if eta_m else ("" if raw_pct >= 100.0 else _LIVE_STATE.get("eta", "")),
            min_interval_sec=0.0 if raw_pct >= 100.0 else 0.25,
        )
        return

    if "has already been downloaded" in clean.lower():
        if _DOWNLOAD_PASS_COUNT <= 1:
            _PRIMARY_STREAM_COMPLETED = True
        write_job_status("downloading", percent=max(float(_LIVE_STATE.get("percent") or 0.0), 99.0), speed="", eta="")


def derive_completed_title(final_path: str, fallback_title: str) -> str:
    if final_path:
        stem = os.path.splitext(os.path.basename(final_path))[0].strip()
        # Strip collision suffix like ' (1)' and trailing ' [video_id]' from default template
        cleaned = re.sub(r"\s+\(\d+\)$", "", stem)
        cleaned = re.sub(r"\s+\[[A-Za-z0-9_-]{3,36}\]$", "", cleaned).strip()
        if cleaned:
            return cleaned
        if stem:
            return stem
    return (fallback_title or "Video").strip()


def _on_console_ctrl_event(ctrl_type: int) -> bool:
    """
    Win32 PHANDLER_ROUTINE invoked on a separate OS thread when the user closes
    the terminal window (CTRL_CLOSE_EVENT=2), presses Ctrl+C/Break, or logs off.
    """
    global _PRESERVE_JOB_FOR_RESUME
    if int(ctrl_type) in HANDLED_CTRL_EVENTS:
        _PRESERVE_JOB_FOR_RESUME = False
        _ABORT_EVENT.set()
        reason = (
            L("下载已取消（终端窗口已关闭）。", "Download cancelled (terminal window closed).")
            if int(ctrl_type) == CTRL_CLOSE_EVENT
            else L("下载被用户中断。", "Download interrupted by user.")
        )
        write_job_status("failed", error=reason)
        terminate_active_child()
        cleanup_ephemeral_dirs(force=True)
        return True
    return False


def _on_process_atexit() -> None:
    terminate_active_child()
    cleanup_ephemeral_dirs()


def register_lifecycle_handlers() -> bool:
    """
    Register Win32 SetConsoleCtrlHandler (pinned in module global _CONSOLE_CTRL_HANDLER_REF
    to prevent garbage collection) plus standard atexit fallback.
    """
    global _CONSOLE_CTRL_HANDLER_REF
    atexit.register(_on_process_atexit)

    if sys.platform != "win32":
        return False
    if _CONSOLE_CTRL_HANDLER_REF is not None:
        return True

    try:
        import ctypes
        from ctypes import wintypes

        handler_proto = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.DWORD)
        _CONSOLE_CTRL_HANDLER_REF = handler_proto(_on_console_ctrl_event)

        kernel32 = ctypes.windll.kernel32
        kernel32.SetConsoleCtrlHandler.argtypes = [handler_proto, wintypes.BOOL]
        kernel32.SetConsoleCtrlHandler.restype = wintypes.BOOL
        return bool(kernel32.SetConsoleCtrlHandler(_CONSOLE_CTRL_HANDLER_REF, True))
    except Exception:
        return False


def _windows_hidden_popen_kwargs() -> dict[str, Any]:
    if os.name != "nt":
        return {}
    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x00000001)
    startupinfo.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
    return {
        "startupinfo": startupinfo,
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
    }


def init_windows_console() -> None:
    """
    Reattach standard handles and Python stdio streams directly to CONIN$/CONOUT$
    on Windows, enable VT100 ANSI processing via SetConsoleMode, and set the
    console window title.
    """
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        GENERIC_READ = 0x80000000
        GENERIC_WRITE = 0x40000000
        FILE_SHARE_READ = 0x00000001
        FILE_SHARE_WRITE = 0x00000002
        OPEN_EXISTING = 3
        STD_INPUT_HANDLE = -10
        STD_OUTPUT_HANDLE = -11
        STD_ERROR_HANDLE = -12
        ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004
        INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value

        kernel32 = ctypes.windll.kernel32
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.SetStdHandle.argtypes = [wintypes.DWORD, wintypes.HANDLE]
        kernel32.SetStdHandle.restype = wintypes.BOOL
        kernel32.GetConsoleMode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetConsoleMode.restype = wintypes.BOOL
        kernel32.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.SetConsoleMode.restype = wintypes.BOOL
        kernel32.SetConsoleTitleW.argtypes = [wintypes.LPCWSTR]
        kernel32.SetConsoleTitleW.restype = wintypes.BOOL

        h_out = kernel32.CreateFileW(
            "CONOUT$",
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            0,
            None,
        )
        h_in = kernel32.CreateFileW(
            "CONIN$",
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ,
            None,
            OPEN_EXISTING,
            0,
            None,
        )

        if h_in and h_in != INVALID_HANDLE_VALUE:
            kernel32.SetStdHandle(STD_INPUT_HANDLE, h_in)
            try:
                sys.stdin = open("CONIN$", "r", encoding="utf-8", errors="replace")
            except Exception:
                pass

        if h_out and h_out != INVALID_HANDLE_VALUE:
            kernel32.SetStdHandle(STD_OUTPUT_HANDLE, h_out)
            kernel32.SetStdHandle(STD_ERROR_HANDLE, h_out)
            try:
                sys.stdout = open("CONOUT$", "w", encoding="utf-8", errors="replace", buffering=1)
                sys.stderr = open("CONOUT$", "w", encoding="utf-8", errors="replace", buffering=1)
            except Exception:
                pass

            mode = wintypes.DWORD()
            if kernel32.GetConsoleMode(h_out, ctypes.byref(mode)):
                kernel32.SetConsoleMode(h_out, mode.value | ENABLE_VIRTUAL_TERMINAL_PROCESSING)
        elif hasattr(sys.stdout, "reconfigure"):
            try:
                sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass

        try:
            kernel32.SetConsoleOutputCP(65001)
            kernel32.SetConsoleCP(65001)
        except Exception:
            pass

        try:
            kernel32.SetConsoleTitleW("MyDvid — Downloading...")
        except Exception:
            pass
    except Exception:
        pass


def write_last_download_log(
    cmd: list[str],
    exit_code: int,
    output_text: str,
    job_id: str = "",
) -> None:
    try:
        local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
        log_dir = os.path.join(local_app_data, "MyDvid")
        os.makedirs(log_dir, exist_ok=True)
        log_path = os.path.join(log_dir, "last_download.log")
        timestamp = datetime.datetime.now().isoformat(timespec="seconds")
        cmd_str = subprocess.list2cmdline(cmd) if os.name == "nt" else " ".join(cmd)
        with open(log_path, "w", encoding="utf-8", errors="replace", newline="\n") as f:
            f.write(f"[{timestamp}] job_id={job_id} exit_code={exit_code}\n")
            f.write(f"CMD: {cmd_str}\n")
            f.write("-" * 72 + "\n")
            f.write(output_text or "(no output)\n")
            if output_text and not output_text.endswith("\n"):
                f.write("\n")
    except OSError:
        pass


RATE_LIMIT_ERROR_RE = re.compile(
    r"(?:HTTP\s+Error\s+429|Too\s+Many\s+Requests|Error\s+1015|HTTP\s+Error\s+403)",
    re.IGNORECASE,
)
RATE_LIMIT_FRIENDLY_MESSAGE = (
    "Rate limited by server (HTTP 429/403): Too many simultaneous requests from your IP. "
    "Lower Max Concurrent downloads or Download Threads in Settings and wait 1\u20132 minutes before retrying."
)
NETWORK_ERROR_RE = re.compile(
    r"(?:NameResolutionError|Failed\s+to\s+resolve|Temporary\s+failure\s+in\s+name\s+resolution|"
    r"ConnectionResetError|ConnectionAbortedError|WinError\s+10051|WinError\s+10054|"
    r"WinError\s+10060|WinError\s+10065|WinError\s+11001|Network\s+is\s+unreachable|"
    r"No\s+route\s+to\s+host|timed\s+out)",
    re.IGNORECASE,
)
PAUSED_OFFLINE_MESSAGE = L("已暂停 —— 等待网络连接...", "Paused \u2014 waiting for internet connection...")


def is_network_disconnect_error(output_text: str) -> bool:
    clean_text = ANSI_ESCAPE_RE.sub("", output_text or "")
    return bool(NETWORK_ERROR_RE.search(clean_text))


def _parse_size_to_bytes(size_str: str) -> int:
    if not size_str:
        return 0
    m = re.match(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGTP]?i?B)\s*$", size_str, re.IGNORECASE)
    if not m:
        return 0
    val = float(m.group(1))
    unit = m.group(2).lower()
    factors = {
        "b": 1,
        "kb": 1000, "kib": 1024,
        "mb": 1000 ** 2, "mib": 1024 ** 2,
        "gb": 1000 ** 3, "gib": 1024 ** 3,
        "tb": 1000 ** 4, "tib": 1024 ** 4,
        "pb": 1000 ** 5, "pib": 1024 ** 5,
    }
    return max(0, int(val * factors.get(unit, 1)))


def _sum_staging_bytes(staging_dir: str) -> int:
    if not staging_dir or not os.path.isdir(staging_dir):
        return 0
    total = 0
    try:
        for entry in os.scandir(staging_dir):
            if entry.is_file(follow_symlinks=False):
                try:
                    total += entry.stat(follow_symlinks=False).st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


def get_preserved_job_ids(status_root: str) -> set[str]:
    preserved: set[str] = set()
    if not status_root or not os.path.isdir(status_root):
        return preserved
    now = time.time()
    try:
        for entry in os.scandir(status_root):
            if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".json"):
                continue
            jid = entry.name[:-5]
            if not JOB_ID_RE.match(jid):
                continue
            status, updated_at = _read_status_and_updated_at(entry.path)
            age = max(0.0, now - updated_at)
            if status in ("starting", "downloading", "merging"):
                preserved.add(jid)
            elif status == "failed" and age <= FAILED_JOB_TTL_SECONDS:
                preserved.add(jid)
            elif status == "paused_offline" and age <= PAUSED_OFFLINE_TTL_SECONDS:
                preserved.add(jid)
    except OSError:
        pass
    return preserved


def extract_yt_dlp_error(output_text: str, exit_code: int) -> str:
    clean_text = ANSI_ESCAPE_RE.sub("", output_text or "")
    if RATE_LIMIT_ERROR_RE.search(clean_text):
        return RATE_LIMIT_FRIENDLY_MESSAGE
    lines = [line.strip() for line in clean_text.splitlines() if line.strip()]
    for line in reversed(lines):
        m = re.match(r"^ERROR:\s*(.+)$", line, re.IGNORECASE)
        if m and m.group(1).strip():
            return m.group(1).strip()[:260]
    for line in reversed(lines):
        m = re.match(r"^WARNING:\s*(.+)$", line, re.IGNORECASE)
        if m and m.group(1).strip():
            return m.group(1).strip()[:260]
    if lines:
        return lines[-1][:260]
    return f"yt-dlp exited with code {exit_code}."


def run_managed_process(
    cmd: list[str],
    capture_pipes: bool = False,
    combine_output: bool = False,
    on_output_line: Any = None,
) -> tuple[int, str, str]:
    """
    Spawn and track a child process via subprocess.Popen in _ACTIVE_PROC so signal
    handlers can immediately terminate the entire process tree.
    """
    global _ACTIVE_PROC

    hidden_kw = _windows_hidden_popen_kwargs()
    child_env = os.environ.copy()
    child_env["PYTHONUNBUFFERED"] = "1"

    with _PROC_LOCK:
        if _ABORT_EVENT.is_set():
            return 130, "", ""
        if combine_output:
            proc = subprocess.Popen(
                cmd,
                shell=False,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
                env=child_env,
                **hidden_kw,
            )
        elif capture_pipes:
            proc = subprocess.Popen(
                cmd,
                shell=False,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                universal_newlines=True,
                encoding="utf-8",
                errors="replace",
                env=child_env,
                **hidden_kw,
            )
        else:
            proc = subprocess.Popen(
                cmd,
                shell=False,
                stdin=subprocess.DEVNULL,
                env=child_env,
                **hidden_kw,
            )
        _ACTIVE_PROC = proc

    try:
        if combine_output:
            captured_chunks: list[str] = []
            if proc.stdout is not None:
                decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                pending = ""
                fd = proc.stdout.fileno()
                while True:
                    try:
                        raw = os.read(fd, 4096)
                    except OSError:
                        break
                    if not raw:
                        break
                    text_chunk = decoder.decode(raw, final=False)
                    if not text_chunk:
                        continue
                    captured_chunks.append(text_chunk)
                    if sys.stdout and sys.stdout.isatty():
                        sys.stdout.write(text_chunk)
                        sys.stdout.flush()
                    pending += text_chunk
                    if "\r" in pending or "\n" in pending:
                        parts = re.split(r"[\r\n]+", pending)
                        pending = parts.pop()
                        for segment in parts:
                            if segment and on_output_line is not None:
                                on_output_line(segment)
                tail = decoder.decode(b"", final=True)
                if tail:
                    captured_chunks.append(tail)
                    pending += tail
                if pending.strip() and on_output_line is not None:
                    for segment in re.split(r"[\r\n]+", pending):
                        if segment:
                            on_output_line(segment)
            rc = proc.wait()
            combined_log = "".join(captured_chunks).replace("\r\n", "\n").replace("\r", "\n")
            return rc, combined_log, ""
        if capture_pipes:
            out, err = proc.communicate()
            return proc.returncode, out or "", err or ""
        rc = proc.wait()
        return rc, "", ""
    finally:
        with _PROC_LOCK:
            if _ACTIVE_PROC is proc:
                _ACTIVE_PROC = None


# ---------------------------------------------------------------------------
# 24-Hour Startup Sweep for Abandoned Staging & Job Directories
# ---------------------------------------------------------------------------
def sweep_abandoned_subdirs(
    parent_dir: str,
    current_job_id: str,
    download_dir: str,
    max_age_sec: int = ABANDONED_FOLDER_MAX_AGE_SEC,
    preserved_ids: set[str] | None = None,
    jobs_root: str = "",
    status_root: str = "",
    is_staging_root: bool = False,
) -> int:
    """
    Scan parent_dir for orphaned subdirectories:
    - For staging_root: orphaned staging dirs lacking both jobs/<job_id>/job.json
      and <status_root>/<job_id>.json are deleted after ORPHAN_STAGING_TTL_SECONDS (15m).
    - Skips current_job_id, preserved resumable jobs, and download_dir.
    """
    if not parent_dir or not os.path.isdir(parent_dir):
        return 0

    abs_parent = os.path.normcase(os.path.abspath(parent_dir))
    abs_dl = os.path.normcase(os.path.abspath(download_dir)) if download_dir else ""
    if abs_dl and abs_parent == abs_dl:
        return 0

    now = time.time()
    removed = 0

    try:
        for entry in os.scandir(parent_dir):
            if not entry.is_dir(follow_symlinks=False):
                continue
            if entry.name == current_job_id:
                continue
            if preserved_ids and entry.name in preserved_ids:
                continue
            entry_abs = os.path.normcase(os.path.abspath(entry.path))
            if abs_dl and entry_abs == abs_dl:
                continue

            effective_ttl = max_age_sec
            if is_staging_root and jobs_root and status_root:
                has_job_spec = os.path.isfile(os.path.join(jobs_root, entry.name, "job.json"))
                has_status = os.path.isfile(os.path.join(status_root, f"{entry.name}.json"))
                if not has_job_spec and not has_status:
                    effective_ttl = ORPHAN_STAGING_TTL_SECONDS

            try:
                mtime = entry.stat(follow_symlinks=False).st_mtime
                if (now - mtime) > effective_ttl:
                    shutil.rmtree(entry.path, ignore_errors=True)
                    removed += 1
            except OSError:
                continue
    except OSError:
        pass

    return removed


def sweep_abandoned_status_files(
    status_root: str,
    current_job_id: str,
    max_age_sec: int = ABANDONED_FOLDER_MAX_AGE_SEC,
    staging_root: str = "",
    jobs_root: str = "",
    download_dir: str = "",
) -> int:
    """
    Enforce tiered retention on %LOCALAPPDATA%\\MyDvid\\jobs\\ status files:
    - failed: purge status JSON + staging + job dir after FAILED_JOB_TTL_SECONDS (2h).
    - paused_offline: purge status JSON + staging + job dir after PAUSED_OFFLINE_TTL_SECONDS (6h).
    - completed / cancelled: remove status JSON after max_age_sec.
    """
    if not status_root or not os.path.isdir(status_root):
        return 0

    now = time.time()
    removed = 0
    active_name = f"{current_job_id}.json"

    try:
        for entry in os.scandir(status_root):
            if not entry.is_file(follow_symlinks=False):
                continue
            if entry.name == active_name or entry.name.startswith(f"{active_name}."):
                continue
            if entry.name.endswith(".json"):
                jid = entry.name[:-5]
                status, updated_at = _read_status_and_updated_at(entry.path)
                age = now - updated_at
                if status == "failed":
                    if age > FAILED_JOB_TTL_SECONDS:
                        _purge_job_artifacts(jid, staging_root, jobs_root, status_root, download_dir)
                        removed += 1
                    continue
                if status == "paused_offline":
                    if age > PAUSED_OFFLINE_TTL_SECONDS:
                        _purge_job_artifacts(jid, staging_root, jobs_root, status_root, download_dir)
                        removed += 1
                    continue
                if status not in ("completed", "cancelled"):
                    continue
                if age > max_age_sec:
                    _safe_unlink_file(entry.path)
                    removed += 1
                continue

            try:
                mtime = entry.stat(follow_symlinks=False).st_mtime
                if (now - mtime) > max_age_sec:
                    os.remove(entry.path)
                    removed += 1
            except OSError:
                continue
    except OSError:
        pass

    return removed


# ---------------------------------------------------------------------------
# Configuration, Command Building & Staging Helpers
# ---------------------------------------------------------------------------
def load_json(path: str) -> dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
        return data if isinstance(data, dict) else {}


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
    return None


def resolve_directories(
    cfg: dict[str, Any],
    job_id: str,
    job: dict[str, Any] | None = None,
) -> tuple[str, str, str]:
    """
    Resolve final output directory (honoring per-job downloadDir override with config.json
    fallback), parent staging root, and isolated per-job staging directory
    (<staging_dir>\\<job_id>\\), creating folders if missing.
    """
    job_override = (job or {}).get("downloadDir") or (job or {}).get("download_dir") or ""
    raw_dl_dir = job_override if isinstance(job_override, str) and job_override.strip() else (
        cfg.get("download_dir") or r"%USERPROFILE%\Downloads\Videos"
    )
    download_dir = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_dl_dir)))

    raw_staging_root = cfg.get("staging_dir") or r"%LOCALAPPDATA%\MyDvidExt\staging"
    staging_root = os.path.abspath(os.path.expandvars(os.path.expanduser(raw_staging_root)))
    job_staging_dir = os.path.join(staging_root, job_id)

    if os.path.normcase(job_staging_dir) == os.path.normcase(download_dir):
        raise ValueError("Invalid configuration: job staging folder must differ from download_dir.")
    if os.path.normcase(staging_root) == os.path.normcase(download_dir):
        raise ValueError("Invalid configuration: staging_dir root must differ from download_dir.")

    os.makedirs(download_dir, exist_ok=True)
    os.makedirs(job_staging_dir, exist_ok=True)
    return download_dir, staging_root, job_staging_dir


def is_temporary_artifact(filename: str) -> bool:
    if not filename:
        return True
    return bool(TEMP_ARTIFACT_RE.search(filename))


def build_format_selector_args(
    quality: str,
    mode: str = "extractor",
    stream_role: str = "",
) -> list[str]:
    """
    Build yt-dlp -f / -S / merge arguments.
    - Numeric height caps (e.g. '480p', '720p') enforce the cap across EVERY
      fallback branch (split bv*+ba AND muxed b) and pair with -S res:<H> so
      muxed HLS master playlists never fall through to uncapped /best.
    - Only 'best' / 'highest' (or locked single-resolution variants) use uncapped bv*+ba/b.
    """
    q = str(quality or "best").strip().lower() or "best"
    role = str(stream_role or "").strip().lower()
    height_match = HEIGHT_QUALITY_RE.match(q)

    if q == "mp3" or role == "audio":
        return [
            "-f",
            "ba[acodec^=mp3]/ba/b",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            "0",
        ]
    if q == "variant_locked" or (mode == "stream" and role == "variant"):
        return [
            "-f",
            "bv*+ba/b",
            "-S",
            "res,vcodec:h264,vcodec:vp9,acodec:aac",
            "--merge-output-format",
            "mp4",
            "--remux-video",
            "mp4",
        ]
    if height_match:
        height_cap = max(144, min(4320, int(height_match.group(1))))
        sort_expr = (
            f"res:{height_cap},vcodec:h264,vcodec:vp9,acodec:aac"
            if height_cap > 1080
            else f"res:{height_cap},vcodec:h264,acodec:aac"
        )
        return [
            "-f",
            "bv*+ba/b",
            "-S",
            sort_expr,
            "--merge-output-format",
            "mp4",
            "--remux-video",
            "mp4",
        ]
    return [
        "-f",
        "bv*+ba/b",
        "-S",
        "res,vcodec:h264,vcodec:vp9,acodec:aac",
        "--merge-output-format",
        "mp4",
        "--remux-video",
        "mp4",
    ]


def build_yt_dlp_command(
    job: dict[str, Any],
    cfg: dict[str, Any],
    job_dir: str,
    job_staging_dir: str,
    completed_list_path: str,
    download_dir: str = "",
) -> tuple[list[str], str]:
    quality = str((job or {}).get("quality") or "best").strip().lower() or "best"
    stream_role = str((job or {}).get("streamRole") or "").strip().lower()

    yt_dlp_exe = resolve_binary("yt-dlp", cfg)
    if not yt_dlp_exe:
        raise FileNotFoundError("yt-dlp executable was not found in PATH or config.json.")

    ffmpeg_exe = resolve_binary("ffmpeg", cfg)
    deno_exe = resolve_binary("deno", cfg)
    node_exe = resolve_binary("node", cfg)

    output_template = cfg.get("output_template") or "%(title).120B [%(id)s].%(ext)s"
    raw_job_threads = job.get("threads")
    if isinstance(raw_job_threads, int) and not isinstance(raw_job_threads, bool) and 1 <= raw_job_threads <= 16:
        concurrent_fragments = raw_job_threads
    else:
        concurrent_fragments = max(1, min(16, int(cfg.get("concurrent_fragments") or 8)))

    # Bound filename length so staging (.aac_remux.mp4 / .part-FragN) and deep download_dir
    # paths never exceed classic Windows MAX_PATH (260 chars).
    longest_parent = max(len(job_staging_dir or ""), len(download_dir or ""))
    safe_trim_len = max(48, min(180, 232 - longest_parent))

    cmd: list[str] = [
        yt_dlp_exe,
        "--no-playlist",
        "--socket-timeout",
        "10",
        "--continue",
        "-N",
        str(concurrent_fragments),
        "--retries",
        "10",
        "--fragment-retries",
        "10",
        "--retry-sleep",
        "fragment:exp=1:10",
        "--file-access-retries",
        "5",
        "--windows-filenames",
        "--trim-filenames",
        str(safe_trim_len),
        "--paths",
        job_staging_dir,
        "--output",
        output_template,
        "--progress",
        "--print-to-file",
        "after_move:filepath",
        completed_list_path.replace("%", "%%"),
    ]

    if quality != "mp3" and stream_role != "audio" and _CURRENT_SELECTED_META_PATH:
        cmd.extend([
            "--print-to-file",
            "before_dl:%(height)s|%(width)s|%(vcodec)s|%(acodec)s",
            _CURRENT_SELECTED_META_PATH.replace("%", "%%"),
        ])

    if ffmpeg_exe:
        cmd.extend(["--ffmpeg-location", os.path.dirname(ffmpeg_exe)])

    # JavaScript Runtime auto-selection for YouTube EJS challenges
    js_label = "deno (default)"
    if deno_exe:
        cmd.extend(["--js-runtimes", f"deno:{deno_exe}"])
    elif node_exe:
        cmd.extend(["--js-runtimes", f"node:{node_exe}"])
        js_label = "node (auto-enabled)"
    else:
        js_label = "none"

    # Quality & Container Selection
    cmd.extend(
        build_format_selector_args(
            quality=quality,
            mode=str(job.get("mode") or "extractor"),
            stream_role=stream_role,
        )
    )

    # Dynamic Request Headers
    referer = job.get("referer") or ""
    origin = job.get("origin") or ""
    user_agent = job.get("userAgent") or ""

    if referer:
        cmd.extend(["--referer", referer])
    if origin:
        cmd.extend(["--add-header", f"Origin:{origin}"])
    if user_agent:
        cmd.extend(["--user-agent", user_agent])

    # Ephemeral Netscape CookieJar
    cookie_path = os.path.join(job_dir, "cookies.txt")
    if job.get("hasCookies") and os.path.isfile(cookie_path):
        cmd.extend(["--cookies", cookie_path])

    # Strict '--' separator so targetUrl can never be parsed as a CLI flag
    cmd.extend(["--", job["targetUrl"]])
    return cmd, js_label


def collect_staged_output_files(job_staging_dir: str, completed_list_path: str) -> list[str]:
    """
    Collect completed media files inside <staging_dir>\\<job_id>\\, preserving
    yt-dlp's reported order and strictly excluding .part, .ytdl, and -Frag files.
    """
    ordered: list[str] = []
    seen: set[str] = set()

    if os.path.isfile(completed_list_path):
        with open(completed_list_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                candidate = line.strip()
                if not candidate or not os.path.isfile(candidate):
                    continue
                if is_temporary_artifact(os.path.basename(candidate)):
                    continue
                norm = os.path.normcase(os.path.abspath(candidate))
                if norm not in seen:
                    seen.add(norm)
                    ordered.append(candidate)

    if os.path.isdir(job_staging_dir):
        for entry in sorted(os.scandir(job_staging_dir), key=lambda e: e.name):
            if not entry.is_file() or is_temporary_artifact(entry.name):
                continue
            norm = os.path.normcase(os.path.abspath(entry.path))
            if norm not in seen:
                seen.add(norm)
                ordered.append(entry.path)

    return ordered


def ensure_mp4_audio_compatibility(staged_files: list[str], cfg: dict[str, Any]) -> None:
    """
    Inspect staged .mp4 files before final move; if a rare source had ONLY
    Opus/Vorbis/FLAC audio, perform a zero-reencode video stream copy (-c:v copy)
    while converting audio to AAC 192k inside the staging directory.
    """
    global _RUNTIME_QUALITY_SYNCED
    quality = str(_CURRENT_QUALITY_LABEL or "best").strip() or "best"
    ffmpeg_exe = resolve_binary("ffmpeg", cfg)
    if not ffmpeg_exe:
        return

    for mp4_path in staged_files:
        if _ABORT_EVENT.is_set():
            return
        if not mp4_path.lower().endswith(".mp4") or not os.path.isfile(mp4_path):
            continue

        _, _, info = run_managed_process(
            [ffmpeg_exe, "-hide_banner", "-i", mp4_path],
            capture_pipes=True,
        )
        if _ABORT_EVENT.is_set():
            return
        if not _RUNTIME_QUALITY_SYNCED and quality.lower() != "mp3":
            dim_m = re.search(r"Stream #\d+:\d+.*Video:.*?\b(\d{3,4})x(\d{3,4})\b", info, re.IGNORECASE)
            if dim_m:
                tier = _resolve_video_tier_from_dims(dim_m.group(2), dim_m.group(1))
                if tier > 0:
                    quality = f"{tier}p"
                    _RUNTIME_QUALITY_SYNCED = True
                    write_job_status(
                        str(_LIVE_STATE.get("status") or "merging"),
                        quality=quality,
                        min_interval_sec=0.0,
                    )
        audio_codecs = re.findall(r"Stream #\d+:\d+[^\r\n]*Audio:\s*([A-Za-z0-9_.-]+)", info, re.IGNORECASE)
        if not audio_codecs or all(c.lower() in ("aac", "mp3") for c in audio_codecs):
            continue

        write_job_status("merging", percent=max(float(_LIVE_STATE.get("percent") or 0.0), 99.0), speed="", eta="")
        print(f"\n{C_CYAN}[MyDvid]{C_RESET} " + L(
            "正在将非标准 MP4 音轨转换为 AAC（视频流原样复制）...",
            "Converting non-standard MP4 audio track to AAC (video stream copied untouched)..."
        ))
        temp_out = f"{mp4_path}.aac_remux.mp4"
        try:
            base_cmd = [
                ffmpeg_exe,
                "-y",
                "-hide_banner",
                "-loglevel",
                "warning",
                "-stats",
                "-i",
                mp4_path,
            ]
            remux_rc, _, _ = run_managed_process(
                [
                    *base_cmd,
                    "-map",
                    "0:v",
                    "-map",
                    "0:a?",
                    "-map",
                    "0:s?",
                    "-dn",
                    "-c:v",
                    "copy",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "192k",
                    "-c:s",
                    "mov_text",
                    "-movflags",
                    "+faststart",
                    temp_out,
                ],
                capture_pipes=False,
            )
            if remux_rc != 0 and not _ABORT_EVENT.is_set():
                _safe_unlink_file(temp_out)
                remux_rc, _, _ = run_managed_process(
                    [
                        *base_cmd,
                        "-map",
                        "0:v",
                        "-map",
                        "0:a?",
                        "-dn",
                        "-sn",
                        "-c:v",
                        "copy",
                        "-c:a",
                        "aac",
                        "-b:a",
                        "192k",
                        "-movflags",
                        "+faststart",
                        temp_out,
                    ],
                    capture_pipes=False,
                )
            if remux_rc == 0 and not _ABORT_EVENT.is_set() and os.path.isfile(temp_out):
                atomic_replace_with_retry(temp_out, mp4_path)
                print(f"{C_GREEN}[MyDvid]{C_RESET} " + L(
                    "音轨已成功转为 AAC。",
                    "Audio remuxed to AAC cleanly."
                ))
        finally:
            _safe_unlink_file(temp_out)


def move_single_file_collision_safe(src_path: str, dest_dir: str) -> str:
    """
    Atomically move src_path into dest_dir without overwriting any existing file.
    On collision, appends ' (1)', ' (2)', etc. before the file extension.
    Supports both instant same-volume NTFS rename and cross-volume fallback.
    """
    os.makedirs(dest_dir, exist_ok=True)
    base_name = os.path.basename(src_path)
    stem, ext = os.path.splitext(base_name)

    # Guard against MAX_PATH (260) overflow when dest_dir is deeply nested
    max_stem_chars = max(24, 246 - len(dest_dir) - len(ext) - 8)
    if len(stem) > max_stem_chars:
        stem = stem[:max_stem_chars].rstrip(" .") or "video"
        base_name = f"{stem}{ext}"

    for suffix_idx in range(0, 10000):
        candidate_name = base_name if suffix_idx == 0 else f"{stem} ({suffix_idx}){ext}"
        dest_path = os.path.join(dest_dir, candidate_name)

        if os.path.exists(dest_path):
            continue

        for attempt in range(5):
            try:
                os.rename(src_path, dest_path)
                return dest_path
            except FileExistsError:
                break
            except PermissionError:
                if os.path.exists(dest_path):
                    break
                if attempt < 4:
                    time.sleep(0.15)
                else:
                    raise
            except OSError as exc:
                is_cross_dev = getattr(exc, "winerror", None) == 17 or exc.errno == errno.EXDEV
                if not is_cross_dev:
                    raise
                try:
                    fd = os.open(dest_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                    os.close(fd)
                except FileExistsError:
                    break
                try:
                    shutil.copy2(src_path, dest_path)
                    os.unlink(src_path)
                    return dest_path
                except Exception:
                    try:
                        os.unlink(dest_path)
                    except OSError:
                        pass
                    raise

    raise RuntimeError(f"Could not find an available destination filename in {dest_dir} for {base_name}")


def move_staged_outputs_to_final(staged_files: list[str], download_dir: str) -> list[str]:
    moved_paths: list[str] = []
    for src in staged_files:
        if _ABORT_EVENT.is_set():
            break
        if not os.path.isfile(src) or is_temporary_artifact(os.path.basename(src)):
            continue
        final_path = move_single_file_collision_safe(src, download_dir)
        moved_paths.append(final_path)
    return moved_paths


def should_open_folder_on_finish(job: dict[str, Any], cfg: dict[str, Any]) -> bool:
    if "openFolderOnFinish" in job:
        return bool(job["openFolderOnFinish"])
    if "open_folder_on_finish" in job:
        return bool(job["open_folder_on_finish"])
    return bool(cfg.get("open_folder_on_finish", True))


def _reveal_file_via_win32_shell(clean_dest: str) -> bool:
    """
    Use the native Win32 Shell API (ole32 + shell32) to open Windows Explorer
    and highlight clean_dest directly by PIDL, bypassing explorer.exe CLI quoting
    bugs on paths containing spaces, commas, brackets, or Unicode characters.
    """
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
    com_initialized = hr_com in (0, 1)  # S_OK or S_FALSE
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


def _launch_explorer_detached(target_path: str, *, select_file: bool = False) -> bool:
    if sys.platform != "win32":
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


def reveal_downloaded_output(moved_files: list[str], download_dir: str) -> str | None:
    """
    Reveal the finished download in Windows Explorer and highlight the exact file
    using a detached explorer.exe /select process (or Win32 Shell API for comma paths),
    falling back cleanly to opening download_dir detached.
    NEVER launches or plays the downloaded media file itself.
    """
    if sys.platform != "win32":
        return None

    final_dest_path = next((p for p in moved_files if p and os.path.isfile(p)), None)
    if final_dest_path:
        clean_dest = os.path.normpath(os.path.abspath(final_dest_path))
        if clean_dest.startswith("\\\\?\\"):
            clean_dest = clean_dest[4:]
        if "," not in clean_dest and _launch_explorer_detached(clean_dest, select_file=True):
            return "select"
        try:
            if _reveal_file_via_win32_shell(clean_dest):
                return "select"
        except Exception:
            pass

    resolved_dir = os.path.normpath(os.path.abspath(download_dir)) if download_dir else ""
    if resolved_dir and os.path.isdir(resolved_dir):
        if _launch_explorer_detached(resolved_dir, select_file=False):
            return "folder"
        try:
            os.startfile(resolved_dir)
            return "folder"
        except Exception:
            pass

    return None


def print_banner(job: dict[str, Any], download_dir: str, js_label: str) -> None:
    parsed = urllib.parse.urlsplit(job.get("targetUrl", ""))
    host = parsed.hostname or "unknown"
    mode_str = L("流（HLS/DASH）", "STREAM (HLS/DASH)") if job.get("mode") == "stream" else L("页面提取", "PAGE EXTRACTOR")
    raw_qual = str(job.get("quality") or "best").strip().lower()
    if raw_qual == "best":
        qual_str = L("自动最佳（最高 4K MP4）", "Auto-Best (Up to 4K MP4)")
    elif raw_qual == "mp3" or job.get("streamRole") == "audio":
        qual_str = L("仅音频（MP3）", "Audio Only (MP3)")
    elif raw_qual == "variant_locked" or job.get("streamRole") == "variant":
        vres = job.get("variantResolution") or L("原始", "Native")
        qual_str = L(f"锁定变体（{vres} MP4）", f"Locked Variant ({vres} MP4)")
    else:
        qual_str = L(f"{raw_qual} 上限（MP4）", f"{raw_qual} Capped (MP4)")
    cookie_str = (
        L(f"已启用（{job.get('cookieCount', 0)} 个域名 Cookie）", f"Active ({job.get('cookieCount', 0)} scoped cookies)")
        if job.get("hasCookies")
        else L("关闭（智能自动 Cookie）", "Off (Smart Auto-Cookies)")
    )

    print(f"{C_BOLD}{C_CYAN}===================================================================={C_RESET}")
    print(f" {C_BOLD}" + L("MyDvid 本地下载器", "MyDvid Local Downloader") + f"{C_RESET}  {C_DIM}•  " + L("100% 本地 yt-dlp + FFmpeg 引擎", "100% Local yt-dlp + FFmpeg Engine") + f"{C_RESET}")
    print(f"{C_BOLD}{C_CYAN}===================================================================={C_RESET}")
    if job.get("titleHint"):
        print(f" {C_BOLD}{L('标题', 'Title')}   :{C_RESET} {job['titleHint'][:76]}")
    print(f" {C_BOLD}{L('来源', 'Source')}  :{C_RESET} {host}  [{mode_str}]")
    threads_num = job.get("threads", 8)
    print(f" {C_BOLD}{L('画质', 'Quality')} :{C_RESET} {qual_str}   |   {C_BOLD}{L('线程', 'Threads')}:{C_RESET} -N {threads_num}")
    print(f" {C_BOLD}{L('Cookie', 'Cookies')} :{C_RESET} {cookie_str}   |   {C_BOLD}JS Runtime:{C_RESET} {js_label}")
    print(f" {C_BOLD}{L('保存至', 'Save To')} :{C_RESET} {download_dir}  {C_DIM}{L('（暂存中）', '(staged)')}{C_RESET}")
    print(f"{C_CYAN}--------------------------------------------------------------------{C_RESET}\n", flush=True)
    sys.stdout.flush()


def print_failure_hints(job: dict[str, Any]) -> None:
    target = (job.get("targetUrl") or "").lower()
    print(f"\n{C_YELLOW}{L('故障排查提示：', 'Troubleshooting Hints:')}{C_RESET}")
    if ("youtube.com" in target or "youtu.be" in target) and not job.get("hasCookies"):
        print(L(
            "  • 遇到年龄限制、私密或会员专属 YouTube 视频？请重新打开插件弹窗，",
            "  • Age-restricted, Private, or Members-only YouTube video? Re-open the popup,"
        ))
        print(L(
            "    勾选 [Cookies] 选项，然后再次点击下载。",
            "    check the [Cookies] box, and click Download again."
        ))
    if job.get("mode") == "stream":
        print(L(
            "  • 收到 HTTP 403 Forbidden？HLS/DASH 签名令牌过期很快——请刷新",
            "  • Received HTTP 403 Forbidden? Signed HLS/DASH tokens expire quickly—refresh"
        ))
        print(L(
            "    课程/视频页面，播放 2 秒后点击最新的 MASTER 流。",
            "    the course/video tab, play for 2 seconds, and click the fresh MASTER stream."
        ))
        print(L(
            "  • 注意：Widevine / PlayReady / FairPlay DRM 加密的流无法解密。",
            "  • Note: Widevine / PlayReady / FairPlay DRM-encrypted streams cannot be decrypted."
        ))


def parse_cli_args(argv: list[str]) -> tuple[str, bool]:
    job_id = ""
    is_validate_only = False
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg == "--validate-only":
            is_validate_only = True
        elif arg == "--job-id" and i + 1 < len(argv):
            job_id = argv[i + 1].strip()
            i += 1
        elif arg.startswith("--job-id="):
            job_id = arg.split("=", 1)[1].strip()
        elif not arg.startswith("-") and not job_id:
            job_id = arg.strip()
        i += 1
    return job_id, is_validate_only


def main() -> int:
    global _CURRENT_JOB_ID, _CURRENT_JOB_DIR, _CURRENT_STAGING_DIR, _CURRENT_DOWNLOAD_DIR
    global _CURRENT_STATUS_PATH, _CURRENT_TITLE_HINT, _CURRENT_QUALITY_LABEL
    global _CURRENT_SELECTED_META_PATH, _RUNTIME_QUALITY_SYNCED, _FINAL_STATUS_WRITTEN
    global _PRESERVE_JOB_FOR_RESUME, _DOWNLOAD_PASS_COUNT, _PRIMARY_STREAM_COMPLETED, _SEEN_DOWNLOAD_DESTS

    init_windows_console()

    job_id, is_validate_only = parse_cli_args(sys.argv)
    if not job_id or not JOB_ID_RE.match(job_id):
        print(f"{C_RED}[MyDvid Error]{C_RESET} " + L("任务 ID 参数无效或缺失。", "Invalid or missing job ID argument."))
        if sys.stdin and sys.stdin.isatty():
            input(L("\n按 Enter 键关闭...", "\nPress Enter to close..."))
        return 2

    local_app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser(r"~\AppData\Local")
    jobs_root = os.path.join(local_app_data, "MyDvidExt", "jobs")
    live_jobs_dir = get_live_jobs_dir(local_app_data)
    job_dir = os.path.join(jobs_root, job_id)
    job_json_path = os.path.join(job_dir, "job.json")

    _FINAL_STATUS_WRITTEN = False
    _PRESERVE_JOB_FOR_RESUME = False
    _RUNTIME_QUALITY_SYNCED = False
    _DOWNLOAD_PASS_COUNT = 0
    _PRIMARY_STREAM_COMPLETED = False
    _SEEN_DOWNLOAD_DESTS.clear()
    _CURRENT_JOB_ID = job_id
    _CURRENT_JOB_DIR = job_dir
    _CURRENT_SELECTED_META_PATH = os.path.join(job_dir, "selected_format.txt")
    _CURRENT_STATUS_PATH = "" if is_validate_only else os.path.join(live_jobs_dir, f"{job_id}.json")
    register_lifecycle_handlers()

    exit_code = 1
    failure_reason = ""
    cfg: dict[str, Any] = {}
    job: dict[str, Any] = {}
    quality = "best"
    moved_files: list[str] = []

    try:
        if not os.path.isfile(job_json_path):
            failure_reason = L("未找到任务信息（已执行或已过期）。", "Job specification not found (already executed or expired).")
            write_job_status("failed", error=failure_reason, speed="", eta="")
            print(f"{C_RED}{L('[MyDvid 错误]', '[MyDvid Error]')}{C_RESET} {failure_reason}")
            if sys.stdin and sys.stdin.isatty():
                input(L("\n按 Enter 键关闭...", "\nPress Enter to close..."))
            return 2

        cfg = load_json(CONFIG_PATH) if os.path.isfile(CONFIG_PATH) else {}
        job = load_json(job_json_path)
        _CURRENT_TITLE_HINT = str(job.get("titleHint") or job.get("targetUrl") or "Video").strip()
        raw_q = str(job.get("quality") or "best").strip() or "best"
        vres = str(job.get("variantResolution") or "").strip()
        quality = vres if (raw_q.lower() == "variant_locked" and vres) else raw_q
        _CURRENT_QUALITY_LABEL = quality

        download_dir, staging_root, job_staging_dir = resolve_directories(cfg, job_id, job=job)
        _CURRENT_DOWNLOAD_DIR = download_dir
        _CURRENT_STAGING_DIR = job_staging_dir

        # Preserve prior progress/bytes if resuming an existing paused_offline / failed job
        resumed_pct = 0.0
        resumed_size = ""
        resumed_dl_bytes = 0
        resumed_total_bytes = 0
        if _CURRENT_STATUS_PATH and os.path.isfile(_CURRENT_STATUS_PATH):
            try:
                prev_state = load_json(_CURRENT_STATUS_PATH)
                resumed_pct = max(0.0, min(100.0, float(prev_state.get("percent") or 0.0)))
                resumed_size = str(prev_state.get("size") or "").strip()
                resumed_dl_bytes = max(0, int(prev_state.get("downloaded_bytes") or 0))
                resumed_total_bytes = max(0, int(prev_state.get("total_bytes") or 0))
                prev_tracked = prev_state.get("tracked_files")
                if isinstance(prev_tracked, list):
                    for tf in prev_tracked:
                        _add_tracked_file_locked(str(tf))
            except Exception:
                pass

        write_job_status(
            "starting",
            title=_CURRENT_TITLE_HINT,
            quality=_CURRENT_QUALITY_LABEL,
            percent=resumed_pct,
            speed="",
            eta="",
            size=resumed_size,
            downloaded_bytes=resumed_dl_bytes,
            total_bytes=resumed_total_bytes,
            download_dir=download_dir,
            output_dir=job_staging_dir,
        )

        # Startup tiered GC sweep: purge expired failed/paused_offline jobs first,
        # then sweep orphaned staging dirs (>15m) and stale job dirs (>24h).
        sweep_abandoned_status_files(
            live_jobs_dir,
            job_id,
            ABANDONED_FOLDER_MAX_AGE_SEC,
            staging_root=staging_root,
            jobs_root=jobs_root,
            download_dir=download_dir,
        )
        preserved_ids = get_preserved_job_ids(live_jobs_dir)
        sweep_abandoned_subdirs(
            staging_root,
            job_id,
            download_dir,
            ABANDONED_FOLDER_MAX_AGE_SEC,
            preserved_ids=preserved_ids,
            jobs_root=jobs_root,
            status_root=live_jobs_dir,
            is_staging_root=True,
        )
        sweep_abandoned_subdirs(
            jobs_root,
            job_id,
            download_dir,
            ABANDONED_FOLDER_MAX_AGE_SEC,
            preserved_ids=preserved_ids,
        )

        completed_list_path = os.path.join(job_dir, "completed_files.txt")

        cmd, js_label = build_yt_dlp_command(
            job, cfg, job_dir, job_staging_dir, completed_list_path, download_dir=download_dir
        )
        print_banner(job, download_dir, js_label)

        # Support non-interactive dry-run validation flag for automated test suite
        if is_validate_only:
            print("VALIDATION_OK")
            print(
                json.dumps(
                    {
                        "cmd": cmd,
                        "downloadDir": download_dir,
                        "stagingDir": job_staging_dir,
                        "openFolderOnFinish": should_open_folder_on_finish(job, cfg),
                        "jsRuntime": js_label,
                        "ctrlHandlerRegistered": _CONSOLE_CTRL_HANDLER_REF is not None,
                    }
                )
            )
            return 0

        if check_cancelled_on_disk():
            exit_code = 130
        else:
            exit_code, ytdlp_output, _ = run_managed_process(
                cmd,
                combine_output=True,
                on_output_line=parse_yt_dlp_progress_line,
            )
            sync_runtime_selected_quality()
            write_last_download_log(cmd, exit_code, ytdlp_output, job_id=job_id)

            if exit_code == 0 and not check_cancelled_on_disk():
                staged_files = collect_staged_output_files(job_staging_dir, completed_list_path)
                if job.get("quality") != "mp3" and job.get("streamRole") != "audio":
                    ensure_mp4_audio_compatibility(staged_files, cfg)
                if not check_cancelled_on_disk():
                    moved_files = move_staged_outputs_to_final(staged_files, download_dir)
                    if moved_files:
                        _PRESERVE_JOB_FOR_RESUME = False
                        primary_final = moved_files[0]
                        resolved_title = derive_completed_title(primary_final, _CURRENT_TITLE_HINT)
                        write_job_status(
                            "completed",
                            title=resolved_title,
                            percent=100.0,
                            speed="",
                            eta="",
                            final_path=primary_final,
                            download_dir=download_dir,
                        )
                    else:
                        exit_code = 1
                        _PRESERVE_JOB_FOR_RESUME = True
                        failure_reason = L("yt-dlp 已结束但未生成媒体文件。", "yt-dlp finished without producing a media file.")
                        write_job_status("failed", error=failure_reason, speed="", eta="", download_dir=download_dir)
            elif not check_cancelled_on_disk():
                _PRESERVE_JOB_FOR_RESUME = True
                dl_bytes = int(_LIVE_STATE.get("downloaded_bytes") or 0) or _sum_staging_bytes(job_staging_dir)
                if is_network_disconnect_error(ytdlp_output):
                    failure_reason = PAUSED_OFFLINE_MESSAGE
                    write_job_status(
                        "paused_offline",
                        error=PAUSED_OFFLINE_MESSAGE,
                        speed="",
                        eta="",
                        downloaded_bytes=dl_bytes,
                        download_dir=download_dir,
                    )
                else:
                    failure_reason = extract_yt_dlp_error(ytdlp_output, exit_code)
                    write_job_status(
                        "failed",
                        error=failure_reason,
                        speed="",
                        eta="",
                        downloaded_bytes=dl_bytes,
                        download_dir=download_dir,
                    )

    except KeyboardInterrupt:
        _PRESERVE_JOB_FOR_RESUME = False
        _ABORT_EVENT.set()
        failure_reason = L("用户已取消下载（Ctrl+C）。", "Download cancelled by user (Ctrl+C).")
        write_job_status("failed", error=failure_reason, speed="", eta="")
        print(f"\n\n{C_YELLOW}[MyDvid]{C_RESET} {failure_reason}")
        exit_code = 130
    except Exception as exc:
        if not _ABORT_EVENT.is_set() and not check_cancelled_on_disk():
            _PRESERVE_JOB_FOR_RESUME = True
        failure_reason = str(exc).strip() or L("runner.py 发生意外错误", "Unexpected error in runner.py")
        write_job_status("failed", error=failure_reason, speed="", eta="")
        print(f"\n{C_RED}{L('[MyDvid 致命错误]', '[MyDvid Fatal Error]')}{C_RESET} {exc}")
        exit_code = 1
    finally:
        if not is_validate_only and not _FINAL_STATUS_WRITTEN:
            if _ABORT_EVENT.is_set() or check_cancelled_on_disk():
                _PRESERVE_JOB_FOR_RESUME = False
            else:
                _PRESERVE_JOB_FOR_RESUME = True
            fallback_err = (
                L("下载已取消或中断。", "Download cancelled or interrupted.")
                if _ABORT_EVENT.is_set()
                else (failure_reason or L(f"下载退出，代码 {exit_code}。", f"Download exited with code {exit_code}."))
            )
            write_job_status("failed", error=fallback_err, speed="", eta="")
        # Ensure active child is terminated; cleanup_ephemeral_dirs() preserves staging/jobs when _PRESERVE_JOB_FOR_RESUME is True
        terminate_active_child()
        cleanup_ephemeral_dirs()

    if _ABORT_EVENT.is_set():
        print(f"\n{C_YELLOW}[MyDvid]{C_RESET} " + L("下载已中断，临时暂存文件已清理。", "Download interrupted; temporary staging files cleaned up."))
        return 130

    if exit_code == 0:
        for final_fp in moved_files:
            print(f"{C_GREEN}" + L("[已保存]", "[Saved]") + f"{C_RESET} {final_fp}")
        if should_open_folder_on_finish(job, cfg):
            reveal_downloaded_output(moved_files, _CURRENT_DOWNLOAD_DIR)
        wait_sec = max(0, int(cfg.get("auto_close_seconds_on_success", 3)))
        print(f"\n{C_BOLD}{C_GREEN}" + L("✓ 下载成功完成！", "✓ Download completed successfully!") + f"{C_RESET} " + L(f"{wait_sec} 秒后关闭窗口...", f"Closing window in {wait_sec}s..."))
        if wait_sec > 0 and sys.stdin and sys.stdin.isatty():
            time.sleep(wait_sec)
        return 0

    print(f"\n{C_BOLD}{C_RED}" + L(f"✗ 下载失败，退出代码 {exit_code}。", f"✗ Download exited with code {exit_code}.") + f"{C_RESET}")
    if job:
        print_failure_hints(job)
    if sys.stdin and sys.stdin.isatty():
        try:
            input(f"\n{C_BOLD}" + L("按 Enter 键关闭此窗口...", "Press Enter to close this window...") + f"{C_RESET}")
        except EOFError:
            pass
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
