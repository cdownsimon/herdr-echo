#!/usr/bin/env python3
"""Probe and render local video and audio files for Liquid Glass Files previews.

On macOS, AVFoundation + CoreMedia + CoreGraphics + ImageIO + stdlib wave +
/usr/bin/afplay serve as the primary self-contained engine (no AppKit / Dock
icon flash, zero third-party Python dependencies). ffmpeg/ffprobe are used only
as an optional fallback for non-Apple codecs (.webm, .mkv, .ogg, .avi) or
restricted sandboxes where VideoToolbox XPC decoding is unavailable.

All temporary assets live inside private media-view-* session directories under
cache/echo-files/. Playback audio uses macOS afplay serialized
with a per-session flock and launch token so pause, seek, tab hide, and close
never orphan an afplay process or leak a cache directory.
"""
import array
import concurrent.futures
import contextlib
import ctypes
import fcntl
import json
import math
import os
import platform
import re
import secrets
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import warnings
import wave
import zlib
from pathlib import Path

with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    try:
        import audioop as _audioop
    except ImportError:
        _audioop = None

CACHE = Path(__file__).resolve().parents[2] / "cache" / "echo-files"
SESSION = re.compile(r"media-view-[A-Za-z0-9_-]{8,32}")
SAFE_ASSET = re.compile(r"(?:[A-Za-z0-9_.-]+\.(?:png|jpg|jpeg|webp|wav|pid|lease|gen|clip|tmp))")
TOOL_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    str(Path.home() / ".local/bin"),
    str(Path.home() / ".local/share/homebrew-shell-compat/bin"),
)
MAX_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB (stream-probed, never loaded into RAM)
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi", ".ogv", ".flv", ".wmv", ".ts", ".m2ts"}
AUDIO_EXTS = {".mp3", ".m4a", ".wav", ".flac", ".ogg", ".oga", ".opus", ".aac", ".aiff", ".aif", ".caf"}
AFPLAY_DIRECT_EXTS = {".mp3", ".m4a", ".wav", ".aac", ".aiff", ".aif", ".caf", ".mp4", ".mov", ".m4v"}
FFMPEG_FALLBACK_EXTS = frozenset({
    ".webm", ".mkv", ".avi", ".ogg", ".ogv", ".oga", ".opus", ".flac", ".flv", ".wmv", ".ts", ".m2ts",
})
MAX_BATCH_FILES = 160
STALE_AGE_SEC = 120.0
STALE_MARKER_SEC = 300.0
ABANDONED_SESSION_SEC = 86400.0
_LAST_VERSION = [""]


class MediaProblem(Exception):
    """User-safe error message."""


def tool(name):
    if os.environ.get("HERDR_MEDIA_NO_FFMPEG") == "1" and name in ("ffmpeg", "ffprobe"):
        return None
    found = shutil.which(name)
    if found:
        return found
    for directory in TOOL_DIRS:
        candidate = Path(directory) / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _ffmpeg_allowed_for(source):
    if os.environ.get("HERDR_MEDIA_NO_FFMPEG") == "1":
        return False
    return Path(source).suffix.lower() in FFMPEG_FALLBACK_EXTS


def find_ffmpeg(source=None):
    if source is not None and not _ffmpeg_allowed_for(source):
        return None
    return tool("ffmpeg")


def find_ffprobe(source=None):
    if source is not None and not _ffmpeg_allowed_for(source):
        return None
    return tool("ffprobe")


def fingerprint(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"


@contextlib.contextmanager
def session_lock(cache, name):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = cache / f".{name}.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _session_lease_mtime(entry, fallback_mtime):
    lease = entry / "session.lease"
    try:
        return lease.lstat().st_mtime
    except OSError:
        return fallback_mtime


def sweep_stale(cache):
    if not cache.is_dir():
        return
    now = time.time()
    for entry in list(cache.iterdir()):
        try:
            st = entry.lstat()
            name = entry.name
            if name.startswith("media-view-") and name.endswith(".closed") and entry.is_dir():
                if now - st.st_mtime < STALE_AGE_SEC:
                    continue
                for child in list(entry.iterdir()):
                    if child.is_file() and SAFE_ASSET.fullmatch(child.name):
                        child.unlink()
                entry.rmdir()
            elif name.startswith(".media-view-") and (name.endswith(".retired") or name.endswith(".lock")):
                if not entry.is_file() or now - st.st_mtime < STALE_MARKER_SEC:
                    continue
                base = name[1:].rsplit(".", 1)[0]
                if name.endswith(".lock") and (cache / f".{base}.retired").exists():
                    continue
                if not (cache / base).exists() and not (cache / f"{base}.closed").exists():
                    entry.unlink()
            elif SESSION.fullmatch(name) and entry.is_dir():
                if now - _session_lease_mtime(entry, st.st_mtime) < ABANDONED_SESSION_SEC:
                    continue
                stop_audio_in_dir(entry)
                for child in list(entry.iterdir()):
                    if child.is_file() and SAFE_ASSET.fullmatch(child.name):
                        child.unlink()
                entry.rmdir()
        except OSError:
            pass


def check_source(source):
    try:
        st = source.stat()
    except OSError:
        raise MediaProblem("This media file is no longer available.")
    if not stat.S_ISREG(st.st_mode):
        raise MediaProblem("This file can't be previewed here.")
    if st.st_size > MAX_BYTES:
        raise MediaProblem("This media file exceeds the 4 GiB preview limit.")
    _LAST_VERSION[0] = fingerprint(st)
    return st


def check_session(session_name):
    if not SESSION.fullmatch(session_name):
        raise MediaProblem("This media preview session is no longer available.")
    if (CACHE / f".{session_name}.retired").exists():
        raise MediaProblem("This media preview session is no longer available.")
    session_dir = CACHE / session_name
    if not session_dir.is_dir():
        raise MediaProblem("This media preview session is no longer available.")
    try:
        (session_dir / "session.lease").touch(exist_ok=True)
    except OSError:
        pass
    return session_dir


def rel_asset(session_name, filename):
    return f"cache/echo-files/{session_name}/{filename}"


def new_session(cache, preferred=None):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    sweep_stale(cache)
    if preferred is not None:
        if not SESSION.fullmatch(preferred):
            raise MediaProblem("Invalid media session name.")
        with session_lock(cache, preferred):
            tombstone = cache / f".{preferred}.retired"
            if tombstone.exists():
                # Terminal retirement: keep tombstone intact and never unlink .lock while holding flock.
                return {"session": preferred, "retired": True}
            target = cache / preferred
            target.mkdir(mode=0o700, exist_ok=True)
            try:
                (target / "session.lease").touch(exist_ok=True)
            except OSError:
                pass
            return {"session": preferred}
    created = Path(tempfile.mkdtemp(prefix="media-view-", dir=cache))
    try:
        (created / "session.lease").touch(exist_ok=True)
    except OSError:
        pass
    return {"session": created.name}


def _parse_gen_num(token):
    if not token:
        return 0
    s = str(token)
    if s.startswith("gen:"):
        try:
            return int(s[4:])
        except ValueError:
            return 0
    m = re.fullmatch(r"t?(\d+)", s)
    return int(m.group(1)) if m else 0


def _read_audio_gen(session_dir):
    gen_file = session_dir / "audio.gen"
    try:
        return int(gen_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return 0


def _write_audio_gen(session_dir, gen_num):
    tmp = session_dir / f"audio.gen.{os.getpid()}.{secrets.token_hex(2)}.tmp"
    try:
        tmp.write_text(f"{int(gen_num)}\n", encoding="utf-8")
        os.replace(str(tmp), str(session_dir / "audio.gen"))
    except OSError:
        try:
            if tmp.is_file():
                tmp.unlink()
        except OSError:
            pass


def _read_pid_record(session_dir):
    pid_file = session_dir / "afplay.pid"
    if not pid_file.is_file():
        return (0, "", 0, "")
    try:
        lines = pid_file.read_text(encoding="utf-8").splitlines()
        pid = int(lines[0].strip()) if lines else 0
        token = lines[1].strip() if len(lines) > 1 else ""
        gen_num = int(lines[2].strip()) if len(lines) > 2 else _parse_gen_num(token)
        clip_name = lines[3].strip() if len(lines) > 3 else ""
        return (pid, token, gen_num, clip_name)
    except (OSError, ValueError):
        return (0, "", 0, "")


def _unlink_safe_clip(session_dir, clip_name):
    if not clip_name or "/" in clip_name or "\\" in clip_name or ".." in clip_name:
        return
    if not SAFE_ASSET.fullmatch(clip_name):
        return
    p = session_dir / clip_name
    if p.is_file():
        try:
            p.unlink()
        except OSError:
            pass


def _kill_afplay(pid):
    if pid <= 1:
        return
    try:
        ps = subprocess.run(
            ["ps", "-p", str(pid), "-o", "comm="],
            capture_output=True,
            text=True,
            timeout=2,
        )
        comm = (ps.stdout or "").strip()
        if "afplay" in comm:
            os.kill(pid, signal.SIGTERM)
    except (OSError, subprocess.SubprocessError):
        pass


def stop_audio_in_dir(session_dir, expected_token=""):
    pid, token, pid_gen, clip_name = _read_pid_record(session_dir)
    cur_gen = _read_audio_gen(session_dir)
    if expected_token and str(expected_token).startswith("gen:"):
        req_gen = _parse_gen_num(expected_token)
        if req_gen > cur_gen:
            _write_audio_gen(session_dir, req_gen)
        if (pid_gen > 0 and req_gen > 0 and pid_gen > req_gen) or (
            pid_gen == 0 and req_gen > 0 and cur_gen > req_gen
        ):
            return False
    elif expected_token:
        if token and token != expected_token:
            return False
    else:
        _write_audio_gen(session_dir, cur_gen + 1)
    _kill_afplay(pid)
    for name in ("afplay.pid", "afplay.pid.tmp"):
        p = session_dir / name
        if p.is_file():
            try:
                p.unlink()
            except OSError:
                pass
    _unlink_safe_clip(session_dir, clip_name)
    return True


def close_session(cache, name):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with session_lock(cache, name):
        tombstone = cache / f".{name}.retired"
        # Always write terminal retirement tombstone whether the session dir existed or not.
        # Never unlink .lock while holding flock; sweep_stale cleans stale markers/locks.
        try:
            tombstone.write_text(str(time.time()), encoding="utf-8")
        except OSError:
            pass
        target = cache / name
        if target.is_dir():
            stop_audio_in_dir(target)
            try:
                retired = target.rename(cache / f"{name}.closed")
            except FileNotFoundError:
                retired = None
            if retired is not None:
                for entry in list(retired.iterdir()):
                    try:
                        if entry.is_file() and SAFE_ASSET.fullmatch(entry.name):
                            entry.unlink()
                    except OSError:
                        pass
                try:
                    retired.rmdir()
                except OSError:
                    pass
    sweep_stale(cache)


def parse_fps(rate_str):
    if not rate_str or rate_str == "0/0":
        return 0.0
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        try:
            n, d = float(num), float(den)
            return round(n / d, 3) if d > 0 else 0.0
        except ValueError:
            return 0.0
    try:
        return round(float(rate_str), 3)
    except ValueError:
        return 0.0


# ---------------------------------------------------------------------------
# Pure-Python RGBA PNG waveform writer & stdlib WAV utilities (zero PIL/ffmpeg)
# ---------------------------------------------------------------------------

def _png_chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def _downsample_peaks(peaks, target=120):
    if not peaks:
        return []
    n = len(peaks)
    if n <= target:
        return [round(max(0.0, min(1.0, float(p))), 4) for p in peaks]
    out = []
    for i in range(target):
        s = int(i * n / target)
        e = max(s + 1, int((i + 1) * n / target))
        best = max(float(p) for p in peaks[s:e])
        out.append(round(max(0.0, min(1.0, best)), 4))
    return out


def _render_peaks_waveform_png(peaks, out_path, width=960, height=180):
    if not peaks:
        return False
    try:
        mid = height // 2
        bars = len(peaks)
        rows = [bytearray(width * 4) for _ in range(mid)]
        # Subtle center baseline so quiet passages remain anchored; high-contrast blue ink (#2563EB)
        # retains >4.5:1 contrast on light and contrast-light canvases as well as dark canvases.
        rows[0][:] = bytes((37, 99, 235, 96)) * width

        bar_slot = width / float(bars)
        bar_px = max(2, int(bar_slot) - 2)
        bar_solid = bytes((37, 99, 235, 242)) * bar_px
        radius = min(2.0, bar_px * 0.5)
        half_w = bar_px * 0.5
        dx_offsets = [k + 0.5 - half_w for k in range(bar_px)]

        for i, p in enumerate(peaks):
            clamped = max(0.0, min(1.0, float(p)))
            hf = max(2.0, math.sqrt(clamped) * (height * 0.44))
            x0 = int(i * bar_slot) + 1
            if x0 + bar_px > width:
                x0 = max(0, width - bar_px)
            off = x0 * 4
            solid_top = max(0, int(hf - radius))
            span = bar_px * 4
            for dy in range(min(mid, solid_top)):
                rows[dy][off : off + span] = bar_solid
            cap_end = min(mid, int(math.ceil(hf + 1.0)))
            for dy in range(solid_top, cap_end):
                cy = (dy + 0.5) - (hf - radius)
                cy_clamped = cy if cy > 0.0 else 0.0
                for k, dx in enumerate(dx_offsets):
                    dist = math.hypot(dx, cy_clamped)
                    cov = max(0.0, min(1.0, radius + 0.5 - dist))
                    alpha = int(round(242 * cov))
                    if alpha > 0:
                        po = off + k * 4
                        if alpha > rows[dy][po + 3]:
                            rows[dy][po] = 37
                            rows[dy][po + 1] = 99
                            rows[dy][po + 2] = 235
                            rows[dy][po + 3] = alpha

        raw_parts = []
        for y in range(mid - 1, -1, -1):
            raw_parts.append(b"\x00")
            raw_parts.append(bytes(rows[y]))
        for y in range(mid):
            raw_parts.append(b"\x00")
            raw_parts.append(bytes(rows[y]))
        comp = zlib.compress(b"".join(raw_parts), 6)
        ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
        png_bytes = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", comp) + _png_chunk(b"IEND", b"")
        tmp_path = out_path.with_name(f"{out_path.stem}-{secrets.token_hex(2)}.tmp")
        try:
            tmp_path.write_bytes(png_bytes)
            if tmp_path.is_file() and tmp_path.stat().st_size > 0:
                os.replace(str(tmp_path), str(out_path))
                return out_path.is_file() and out_path.stat().st_size > 0
        finally:
            try:
                if tmp_path.is_file():
                    tmp_path.unlink()
            except OSError:
                pass
        return False
    except Exception:
        try:
            if out_path.is_file():
                out_path.unlink()
        except OSError:
            pass
        return False


def _pcm16le_peaks(pcm_bytes, bars=160):
    n_samples = len(pcm_bytes) // 2
    if n_samples <= 0:
        return []
    mv = memoryview(pcm_bytes)
    peaks = []
    use_audioop = _audioop is not None and sys.byteorder == "little"
    for i in range(bars):
        s0 = (i * n_samples) // bars
        s1 = max(s0 + 1, ((i + 1) * n_samples) // bars)
        seg = mv[s0 * 2 : s1 * 2]
        if not seg:
            peaks.append(0.0)
            continue
        if use_audioop:
            peak = _audioop.max(seg, 2)
        else:
            arr = array.array("h")
            arr.frombytes(seg)
            if sys.byteorder != "little":
                arr.byteswap()
            peak = max(abs(min(arr)), abs(max(arr))) if arr else 0
        peaks.append(min(1.0, peak / 32768.0))
    return peaks


def render_wav_waveform_fallback(source, out_path, peaks_out=None):
    if source.suffix.lower() != ".wav":
        return False
    try:
        with wave.open(str(source), "rb") as wf:
            n_frames = wf.getnframes()
            sampwidth = wf.getsampwidth()
            n_channels = wf.getnchannels()
            if n_frames <= 0 or sampwidth not in (1, 2, 3, 4) or n_channels <= 0:
                return False
            bars = 160
            step = max(1, n_frames // bars)
            peaks = []
            max_val = float(128 if sampwidth == 1 else (1 << (8 * sampwidth - 1)))
            use_audioop_16 = sampwidth == 2 and _audioop is not None and sys.byteorder == "little"
            for i in range(bars):
                wf.setpos(min(n_frames - 1, i * step))
                chunk = wf.readframes(min(step, 1024))
                if not chunk:
                    peaks.append(0.0)
                    continue
                if use_audioop_16:
                    peak = _audioop.max(chunk, 2)
                elif sampwidth == 1:
                    peak = 0
                    for b in chunk:
                        av = abs(b - 128)
                        if av > peak:
                            peak = av
                else:
                    peak = 0
                    stride = sampwidth * n_channels
                    for off in range(0, len(chunk) - sampwidth + 1, stride):
                        v = int.from_bytes(chunk[off : off + sampwidth], "little", signed=True)
                        av = abs(v)
                        if av > peak:
                            peak = av
                peaks.append(min(1.0, peak / max_val))
        ok = _render_peaks_waveform_png(peaks, out_path)
        if ok and isinstance(peaks_out, list):
            peaks_out[:] = _downsample_peaks(peaks, 120)
        return ok
    except Exception:
        return False


def slice_wav_stdlib(source, start_sec, duration_sec, out_wav):
    if source.suffix.lower() != ".wav":
        return False
    try:
        with wave.open(str(source), "rb") as wf:
            n_frames = wf.getnframes()
            rate = wf.getframerate()
            n_channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            if n_frames <= 0 or rate <= 0 or n_channels <= 0 or sampwidth <= 0:
                return False
            start = max(0.0, float(start_sec))
            start_frame = int(round(start * rate))
            if start_frame >= n_frames:
                return False
            raw_dur = float(duration_sec)
            eff_dur = 30.0 if raw_dur <= 0.0 else min(30.0, raw_dur)
            want_frames = min(n_frames - start_frame, max(1, int(round(eff_dur * rate))))
            wf.setpos(start_frame)
            written = 0
            with wave.open(str(out_wav), "wb") as out:
                out.setnchannels(n_channels)
                out.setsampwidth(sampwidth)
                out.setframerate(rate)
                remaining = want_frames
                while remaining > 0:
                    take = min(remaining, 32768)
                    data = wf.readframes(take)
                    if not data:
                        break
                    out.writeframesraw(data)
                    got = len(data) // (n_channels * sampwidth)
                    if got <= 0:
                        break
                    written += got
                    remaining -= got
        if written > 0 and out_wav.is_file() and out_wav.stat().st_size > 44:
            return True
    except Exception:
        pass
    try:
        if out_wav.is_file():
            out_wav.unlink()
    except OSError:
        pass
    return False


# ---------------------------------------------------------------------------
# macOS AVFoundation / CoreMedia / CoreGraphics / ImageIO self-contained engine
# (Strictly avoids AppKit / NSApplication -> zero Dock icon flash)
# ---------------------------------------------------------------------------

class _CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class _CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]


class _CGRect(ctypes.Structure):
    _fields_ = [("origin", _CGPoint), ("size", _CGSize)]


class _CGAffineTransform(ctypes.Structure):
    _fields_ = [
        ("a", ctypes.c_double),
        ("b", ctypes.c_double),
        ("c", ctypes.c_double),
        ("d", ctypes.c_double),
        ("tx", ctypes.c_double),
        ("ty", ctypes.c_double),
    ]


class _CMTime(ctypes.Structure):
    _fields_ = [
        ("value", ctypes.c_int64),
        ("timescale", ctypes.c_int32),
        ("flags", ctypes.c_uint32),
        ("epoch", ctypes.c_int64),
    ]


class _CMTimeRange(ctypes.Structure):
    _fields_ = [("start", _CMTime), ("duration", _CMTime)]


class _AudioStreamBasicDescription(ctypes.Structure):
    _fields_ = [
        ("mSampleRate", ctypes.c_double),
        ("mFormatID", ctypes.c_uint32),
        ("mFormatFlags", ctypes.c_uint32),
        ("mBytesPerPacket", ctypes.c_uint32),
        ("mFramesPerPacket", ctypes.c_uint32),
        ("mBytesPerFrame", ctypes.c_uint32),
        ("mChannelsPerFrame", ctypes.c_uint32),
        ("mBitsPerChannel", ctypes.c_uint32),
        ("mReserved", ctypes.c_uint32),
    ]


_CMTIME_ZERO = _CMTime(0, 1, 1, 0)
_CF_STRING_ENCODING_UTF8 = 0x08000100
_CF_NUMBER_SINT32_TYPE = 3
_CF_NUMBER_FLOAT64_TYPE = 6
_AV_FORMAT_LINEAR_PCM = 1819304813  # 'lpcm'
_CV_PIXEL_FORMAT_32BGRA = 0x42475241  # 'BGRA'
_CV_PIXEL_BUFFER_LOCK_READONLY = 1
_CG_BITMAP_BGRA = 0x2006  # kCGImageAlphaNoneSkipFirst (6) | kCGBitmapByteOrder32Little (0x2000)

_VIDEO_FOURCC_MAP = {
    "avc1": "H264",
    "avc3": "H264",
    "h264": "H264",
    "hvc1": "HEVC",
    "hev1": "HEVC",
    "hevc": "HEVC",
    "apch": "PRORES",
    "apcn": "PRORES",
    "apcs": "PRORES",
    "apco": "PRORES",
    "ap4h": "PRORES",
    "ap4x": "PRORES",
    "mp4v": "MPEG4",
    "m4v ": "MPEG4",
    "vp08": "VP8",
    "vp09": "VP9",
    "av01": "AV1",
    "jpeg": "MJPEG",
    "mjpa": "MJPEG",
    "mjpb": "MJPEG",
    "dmb1": "MJPEG",
    "png ": "PNG",
    "raw ": "RAW",
    "2vuy": "RAW",
    "v210": "RAW",
}

_AUDIO_FOURCC_MAP = {
    "aac ": "AAC",
    "aach": "AAC",
    "aacp": "AAC",
    "aacl": "AAC",
    "aacg": "AAC",
    "aace": "AAC",
    "aacf": "AAC",
    "mp4a": "AAC",
    ".mp3": "MP3",
    ".mp2": "MP3",
    ".mp1": "MP3",
    "lpcm": "PCM",
    "twos": "PCM",
    "sowt": "PCM",
    "raw ": "PCM",
    "in24": "PCM",
    "in32": "PCM",
    "fl32": "PCM",
    "fl64": "PCM",
    "ulaw": "PCM",
    "alaw": "PCM",
    "flac": "FLAC",
    "alac": "ALAC",
    "opus": "OPUS",
    "ac-3": "AC3",
    "ec-3": "EAC3",
}


def _decode_fourcc(code, table, strip_dot=False):
    if not code:
        return ""
    raw = struct.pack(">I", code & 0xFFFFFFFF).decode("ascii", "replace")
    lower = raw.lower()
    if lower in table:
        return table[lower]
    cleaned = raw.strip()
    if strip_dot:
        cleaned = cleaned.lstrip(".")
    if cleaned and all(32 <= ord(ch) < 127 for ch in cleaned):
        return cleaned.upper()
    return ""


class _AVFRuntime:
    def __init__(self):
        self.objc = ctypes.CDLL("/usr/lib/libobjc.A.dylib")
        self.cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self.fn = ctypes.CDLL("/System/Library/Frameworks/Foundation.framework/Foundation")
        self.cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        self.cm = ctypes.CDLL("/System/Library/Frameworks/CoreMedia.framework/CoreMedia")
        self.cv = ctypes.CDLL("/System/Library/Frameworks/CoreVideo.framework/CoreVideo")
        self.avf = ctypes.CDLL("/System/Library/Frameworks/AVFoundation.framework/AVFoundation")
        self.imageio = ctypes.CDLL("/System/Library/Frameworks/ImageIO.framework/ImageIO")

        self.is_x86_64 = platform.machine() == "x86_64"
        self._msg_addr = ctypes.cast(self.objc.objc_msgSend, ctypes.c_void_p).value
        self._stret_addr = (
            ctypes.cast(self.objc.objc_msgSend_stret, ctypes.c_void_p).value
            if self.is_x86_64
            else 0
        )
        self._sel_cache = {}
        self._cls_cache = {}
        self._fn_cache = {}

        self.objc.objc_getClass.restype = ctypes.c_void_p
        self.objc.objc_getClass.argtypes = [ctypes.c_char_p]
        self.objc.sel_registerName.restype = ctypes.c_void_p
        self.objc.sel_registerName.argtypes = [ctypes.c_char_p]
        self.objc.objc_autoreleasePoolPush.restype = ctypes.c_void_p
        self.objc.objc_autoreleasePoolPush.argtypes = []
        self.objc.objc_autoreleasePoolPop.restype = None
        self.objc.objc_autoreleasePoolPop.argtypes = [ctypes.c_void_p]

        self.cf.CFRelease.restype = None
        self.cf.CFRelease.argtypes = [ctypes.c_void_p]
        self.cf.CFStringCreateWithCString.restype = ctypes.c_void_p
        self.cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
        self.cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
        self.cf.CFURLCreateFromFileSystemRepresentation.argtypes = [
            ctypes.c_void_p,
            ctypes.c_char_p,
            ctypes.c_long,
            ctypes.c_bool,
        ]
        self.cf.CFNumberCreate.restype = ctypes.c_void_p
        self.cf.CFNumberCreate.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p]
        self.cf.CFDictionaryCreate.restype = ctypes.c_void_p
        self.cf.CFDictionaryCreate.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.c_long,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        self.cb_key = ctypes.addressof(ctypes.c_byte.in_dll(self.cf, "kCFTypeDictionaryKeyCallBacks"))
        self.cb_val = ctypes.addressof(ctypes.c_byte.in_dll(self.cf, "kCFTypeDictionaryValueCallBacks"))

        self.cm.CMTimeMakeWithSeconds.restype = _CMTime
        self.cm.CMTimeMakeWithSeconds.argtypes = [ctypes.c_double, ctypes.c_int32]
        self.cm.CMTimeGetSeconds.restype = ctypes.c_double
        self.cm.CMTimeGetSeconds.argtypes = [_CMTime]
        self.cm.CMTimeRangeMake.restype = _CMTimeRange
        self.cm.CMTimeRangeMake.argtypes = [_CMTime, _CMTime]
        self.cm.CMFormatDescriptionGetMediaSubType.restype = ctypes.c_uint32
        self.cm.CMFormatDescriptionGetMediaSubType.argtypes = [ctypes.c_void_p]
        self.cm.CMAudioFormatDescriptionGetStreamBasicDescription.restype = ctypes.POINTER(
            _AudioStreamBasicDescription
        )
        self.cm.CMAudioFormatDescriptionGetStreamBasicDescription.argtypes = [ctypes.c_void_p]
        self.cm.CMSampleBufferGetDataBuffer.restype = ctypes.c_void_p
        self.cm.CMSampleBufferGetDataBuffer.argtypes = [ctypes.c_void_p]
        self.cm.CMSampleBufferGetImageBuffer.restype = ctypes.c_void_p
        self.cm.CMSampleBufferGetImageBuffer.argtypes = [ctypes.c_void_p]
        self.cm.CMSampleBufferGetPresentationTimeStamp.restype = _CMTime
        self.cm.CMSampleBufferGetPresentationTimeStamp.argtypes = [ctypes.c_void_p]
        self.cm.CMBlockBufferGetDataLength.restype = ctypes.c_size_t
        self.cm.CMBlockBufferGetDataLength.argtypes = [ctypes.c_void_p]
        self.cm.CMBlockBufferCopyDataBytes.restype = ctypes.c_int32
        self.cm.CMBlockBufferCopyDataBytes.argtypes = [
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_void_p,
        ]

        self.cv.CVPixelBufferLockBaseAddress.restype = ctypes.c_int32
        self.cv.CVPixelBufferLockBaseAddress.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        self.cv.CVPixelBufferUnlockBaseAddress.restype = ctypes.c_int32
        self.cv.CVPixelBufferUnlockBaseAddress.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        self.cv.CVPixelBufferGetWidth.restype = ctypes.c_size_t
        self.cv.CVPixelBufferGetWidth.argtypes = [ctypes.c_void_p]
        self.cv.CVPixelBufferGetHeight.restype = ctypes.c_size_t
        self.cv.CVPixelBufferGetHeight.argtypes = [ctypes.c_void_p]
        self.cv.CVPixelBufferGetBytesPerRow.restype = ctypes.c_size_t
        self.cv.CVPixelBufferGetBytesPerRow.argtypes = [ctypes.c_void_p]
        self.cv.CVPixelBufferGetBaseAddress.restype = ctypes.c_void_p
        self.cv.CVPixelBufferGetBaseAddress.argtypes = [ctypes.c_void_p]
        self.k_cv_pixel_format = ctypes.c_void_p.in_dll(
            self.cv, "kCVPixelBufferPixelFormatTypeKey"
        ).value

        self.cg.CGColorSpaceCreateDeviceRGB.restype = ctypes.c_void_p
        self.cg.CGColorSpaceCreateDeviceRGB.argtypes = []
        self.cg.CGColorSpaceRelease.restype = None
        self.cg.CGColorSpaceRelease.argtypes = [ctypes.c_void_p]
        self.cg.CGDataProviderCreateWithData.restype = ctypes.c_void_p
        self.cg.CGDataProviderCreateWithData.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.c_void_p,
        ]
        self.cg.CGDataProviderRelease.restype = None
        self.cg.CGDataProviderRelease.argtypes = [ctypes.c_void_p]
        self.cg.CGImageCreate.restype = ctypes.c_void_p
        self.cg.CGImageCreate.argtypes = [
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_bool,
            ctypes.c_int,
        ]
        self.cg.CGBitmapContextCreate.restype = ctypes.c_void_p
        self.cg.CGBitmapContextCreate.argtypes = [
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_size_t,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        self.cg.CGContextSetInterpolationQuality.restype = None
        self.cg.CGContextSetInterpolationQuality.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.cg.CGContextDrawImage.restype = None
        self.cg.CGContextDrawImage.argtypes = [ctypes.c_void_p, _CGRect, ctypes.c_void_p]
        self.cg.CGBitmapContextCreateImage.restype = ctypes.c_void_p
        self.cg.CGBitmapContextCreateImage.argtypes = [ctypes.c_void_p]
        self.cg.CGContextRelease.restype = None
        self.cg.CGContextRelease.argtypes = [ctypes.c_void_p]
        self.cg.CGImageRelease.restype = None
        self.cg.CGImageRelease.argtypes = [ctypes.c_void_p]

        self.imageio.CGImageDestinationCreateWithURL.restype = ctypes.c_void_p
        self.imageio.CGImageDestinationCreateWithURL.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.c_void_p,
        ]
        self.imageio.CGImageDestinationAddImage.restype = None
        self.imageio.CGImageDestinationAddImage.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        self.imageio.CGImageDestinationFinalize.restype = ctypes.c_bool
        self.imageio.CGImageDestinationFinalize.argtypes = [ctypes.c_void_p]
        self.k_lossy_quality = ctypes.c_void_p.in_dll(
            self.imageio, "kCGImageDestinationLossyCompressionQuality"
        ).value

    @contextlib.contextmanager
    def autorelease_pool(self):
        pool = self.objc.objc_autoreleasePoolPush()
        try:
            yield
        finally:
            if pool:
                self.objc.objc_autoreleasePoolPop(pool)

    def cf_release(self, ptr):
        if ptr:
            self.cf.CFRelease(ptr)

    def cls(self, name):
        c = self._cls_cache.get(name)
        if c is None:
            c = self.objc.objc_getClass(name.encode("ascii"))
            self._cls_cache[name] = c
        return c

    def sel(self, name):
        s = self._sel_cache.get(name)
        if s is None:
            s = self.objc.sel_registerName(name.encode("ascii"))
            self._sel_cache[name] = s
        return s

    def msg(self, obj, sel_name, restype=ctypes.c_void_p, argtypes=(), args=()):
        if not obj:
            if restype is None or restype in (ctypes.c_void_p, ctypes.c_char_p):
                return None
            if isinstance(restype, type) and issubclass(restype, ctypes.Structure):
                return restype()
            if restype is ctypes.c_bool:
                return False
            if restype in (ctypes.c_float, ctypes.c_double):
                return 0.0
            return 0
        sel_ptr = self.sel(sel_name)
        arg_tuple = tuple(argtypes)
        use_stret = (
            self.is_x86_64
            and isinstance(restype, type)
            and issubclass(restype, ctypes.Structure)
            and ctypes.sizeof(restype) > 16
        )
        key = (use_stret, restype, arg_tuple)
        fn = self._fn_cache.get(key)
        if fn is None:
            if use_stret:
                fn = ctypes.CFUNCTYPE(
                    None,
                    ctypes.POINTER(restype),
                    ctypes.c_void_p,
                    ctypes.c_void_p,
                    *arg_tuple
                )(self._stret_addr)
            else:
                fn = ctypes.CFUNCTYPE(
                    restype,
                    ctypes.c_void_p,
                    ctypes.c_void_p,
                    *arg_tuple
                )(self._msg_addr)
            self._fn_cache[key] = fn
        if use_stret:
            out = restype()
            fn(ctypes.byref(out), obj, sel_ptr, *args)
            return out
        return fn(obj, sel_ptr, *args)

    def nsstr(self, text):
        return self.msg(
            self.cls("NSString"),
            "stringWithUTF8String:",
            ctypes.c_void_p,
            (ctypes.c_char_p,),
            (str(text).encode("utf-8"),),
        )

    def to_str(self, ns_obj):
        if not ns_obj:
            return ""
        raw = self.msg(ns_obj, "UTF8String", ctypes.c_char_p)
        return raw.decode("utf-8", "replace") if raw else ""

    def load_asset(self, source):
        url = self.msg(
            self.cls("NSURL"),
            "fileURLWithPath:",
            ctypes.c_void_p,
            (ctypes.c_void_p,),
            (self.nsstr(str(source)),),
        )
        if not url:
            return None
        return self.msg(
            self.cls("AVURLAsset"),
            "URLAssetWithURL:options:",
            ctypes.c_void_p,
            (ctypes.c_void_p, ctypes.c_void_p),
            (url, None),
        )

    def json_dict(self, mapping):
        payload = json.dumps(mapping).encode("utf-8")
        nsdata = self.msg(
            self.cls("NSData"),
            "dataWithBytes:length:",
            ctypes.c_void_p,
            (ctypes.c_char_p, ctypes.c_ulong),
            (payload, len(payload)),
        )
        if not nsdata:
            return None
        err = ctypes.c_void_p(0)
        return self.msg(
            self.cls("NSJSONSerialization"),
            "JSONObjectWithData:options:error:",
            ctypes.c_void_p,
            (ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_void_p)),
            (nsdata, 0, ctypes.byref(err)),
        )

    def write_cgimage_jpg(self, cgimg, out_path, quality=0.82):
        if not cgimg:
            return False
        tmp_path = out_path.with_name(f"{out_path.stem}-{secrets.token_hex(2)}.tmp")
        out_url = None
        uti = None
        dest = None
        q_num = None
        opts = None
        try:
            bpath = os.fsencode(str(tmp_path))
            out_url = self.cf.CFURLCreateFromFileSystemRepresentation(None, bpath, len(bpath), False)
            uti = self.cf.CFStringCreateWithCString(None, b"public.jpeg", _CF_STRING_ENCODING_UTF8)
            if not out_url or not uti:
                return False
            dest = self.imageio.CGImageDestinationCreateWithURL(out_url, uti, 1, None)
            if not dest:
                return False
            q_val = ctypes.c_double(max(0.1, min(1.0, float(quality))))
            q_num = self.cf.CFNumberCreate(None, _CF_NUMBER_FLOAT64_TYPE, ctypes.byref(q_val))
            if q_num and self.k_lossy_quality:
                k_arr = (ctypes.c_void_p * 1)(self.k_lossy_quality)
                v_arr = (ctypes.c_void_p * 1)(q_num)
                opts = self.cf.CFDictionaryCreate(None, k_arr, v_arr, 1, self.cb_key, self.cb_val)
            self.imageio.CGImageDestinationAddImage(dest, cgimg, opts)
            ok = bool(self.imageio.CGImageDestinationFinalize(dest))
        except Exception:
            ok = False
        finally:
            for ptr in (opts, q_num, dest, uti, out_url):
                self.cf_release(ptr)
        if ok and tmp_path.is_file() and tmp_path.stat().st_size > 0:
            try:
                os.replace(str(tmp_path), str(out_path))
                return out_path.is_file() and out_path.stat().st_size > 0
            except OSError:
                pass
        try:
            if tmp_path.is_file():
                tmp_path.unlink()
        except OSError:
            pass
        return False


_AVF_INSTANCE = [None]
_AVF_TRIED = [False]
_AVF_LOCK = threading.Lock()


def _get_avf():
    if sys.platform != "darwin":
        return None
    if _AVF_TRIED[0]:
        return _AVF_INSTANCE[0]
    with _AVF_LOCK:
        if not _AVF_TRIED[0]:
            _AVF_TRIED[0] = True
            try:
                _AVF_INSTANCE[0] = _AVFRuntime()
            except Exception:
                _AVF_INSTANCE[0] = None
    return _AVF_INSTANCE[0]


def _avf_safe_seconds(rt, cmtime):
    sec = float(rt.cm.CMTimeGetSeconds(cmtime))
    if math.isnan(sec) or math.isinf(sec) or sec < 0.0:
        return 0.0
    return sec


def _avf_make_image_generator(rt, asset, max_width, exact=True, tolerance_sec=None):
    gen = rt.msg(
        rt.cls("AVAssetImageGenerator"),
        "assetImageGeneratorWithAsset:",
        ctypes.c_void_p,
        (ctypes.c_void_p,),
        (asset,),
    )
    if not gen:
        return None
    mw = max(16.0, float(max_width))
    rt.msg(gen, "setAppliesPreferredTrackTransform:", None, (ctypes.c_bool,), (True,))
    rt.msg(gen, "setMaximumSize:", None, (_CGSize,), (_CGSize(mw, mw),))
    if tolerance_sec is not None:
        tol = rt.cm.CMTimeMakeWithSeconds(max(0.0, float(tolerance_sec)), 600)
    else:
        tol = _CMTIME_ZERO if exact else rt.cm.CMTimeMakeWithSeconds(0.5, 600)
    rt.msg(gen, "setRequestedTimeToleranceBefore:", None, (_CMTime,), (tol,))
    rt.msg(gen, "setRequestedTimeToleranceAfter:", None, (_CMTime,), (tol,))
    return gen


def _avf_copy_frame_jpg(rt, gen, timestamp_sec, out_path, quality=0.82, retry_zero=True):
    ts = max(0.0, float(timestamp_sec))
    actual = _CMTime()
    err = ctypes.c_void_p(0)
    t_cm = rt.cm.CMTimeMakeWithSeconds(ts, 600)
    cgimg = rt.msg(
        gen,
        "copyCGImageAtTime:actualTime:error:",
        ctypes.c_void_p,
        (_CMTime, ctypes.POINTER(_CMTime), ctypes.POINTER(ctypes.c_void_p)),
        (t_cm, ctypes.byref(actual), ctypes.byref(err)),
    )
    if not cgimg and retry_zero and ts > 0.0:
        err = ctypes.c_void_p(0)
        cgimg = rt.msg(
            gen,
            "copyCGImageAtTime:actualTime:error:",
            ctypes.c_void_p,
            (_CMTime, ctypes.POINTER(_CMTime), ctypes.POINTER(ctypes.c_void_p)),
            (_CMTIME_ZERO, ctypes.byref(actual), ctypes.byref(err)),
        )
    if not cgimg:
        return False
    try:
        return rt.write_cgimage_jpg(cgimg, out_path, quality=quality)
    finally:
        rt.cf_release(cgimg)


def avf_probe_asset(source):
    rt = _get_avf()
    if rt is None:
        return None
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return None
            playable = rt.msg(asset, "isPlayable", ctypes.c_bool)
            if not playable:
                return None

            duration = _avf_safe_seconds(rt, rt.msg(asset, "duration", _CMTime))
            vtracks = rt.msg(asset, "tracksWithMediaType:", ctypes.c_void_p, (ctypes.c_void_p,), (rt.nsstr("vide"),))
            atracks = rt.msg(asset, "tracksWithMediaType:", ctypes.c_void_p, (ctypes.c_void_p,), (rt.nsstr("soun"),))
            vcount = rt.msg(vtracks, "count", ctypes.c_ulong) if vtracks else 0
            acount = rt.msg(atracks, "count", ctypes.c_ulong) if atracks else 0
            if vcount == 0 and acount == 0:
                return None

            width = 0
            height = 0
            fps = 0.0
            video_codec = ""
            total_rate = 0.0
            has_video = False

            if vcount > 0:
                chosen_vt = None
                for i in range(vcount):
                    vt = rt.msg(vtracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
                    if not vt:
                        continue
                    nsz = rt.msg(vt, "naturalSize", _CGSize)
                    if nsz.width > 0 and nsz.height > 0:
                        if chosen_vt is None:
                            chosen_vt = vt
                        if rt.msg(vt, "isEnabled", ctypes.c_bool):
                            chosen_vt = vt
                            break
                if chosen_vt is None:
                    chosen_vt = rt.msg(vtracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (0,))
                if chosen_vt:
                    nsz = rt.msg(chosen_vt, "naturalSize", _CGSize)
                    xf = rt.msg(chosen_vt, "preferredTransform", _CGAffineTransform)
                    rw = abs(xf.a * nsz.width + xf.c * nsz.height)
                    rh = abs(xf.b * nsz.width + xf.d * nsz.height)
                    if rw > 0 and rh > 0:
                        width = int(round(rw))
                        height = int(round(rh))
                    else:
                        width = int(round(abs(nsz.width)))
                        height = int(round(abs(nsz.height)))
                    raw_fps = float(rt.msg(chosen_vt, "nominalFrameRate", ctypes.c_float))
                    if not math.isnan(raw_fps) and not math.isinf(raw_fps) and raw_fps > 0.0:
                        fps = round(raw_fps, 3)
                    vrate = float(rt.msg(chosen_vt, "estimatedDataRate", ctypes.c_float))
                    if not math.isnan(vrate) and not math.isinf(vrate) and vrate > 0.0:
                        total_rate += vrate
                    fdescs = rt.msg(chosen_vt, "formatDescriptions", ctypes.c_void_p)
                    if fdescs and rt.msg(fdescs, "count", ctypes.c_ulong) > 0:
                        fd = rt.msg(fdescs, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (0,))
                        if fd:
                            fourcc = rt.cm.CMFormatDescriptionGetMediaSubType(fd)
                            video_codec = _decode_fourcc(fourcc, _VIDEO_FOURCC_MAP)
                    has_video = width > 0 and height > 0

            audio_codec = ""
            sample_rate = 0
            channels = 0
            has_audio = False

            if acount > 0:
                chosen_at = None
                for i in range(acount):
                    at = rt.msg(atracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
                    if not at:
                        continue
                    if chosen_at is None:
                        chosen_at = at
                    if rt.msg(at, "isEnabled", ctypes.c_bool):
                        chosen_at = at
                        break
                if chosen_at:
                    has_audio = True
                    arate = float(rt.msg(chosen_at, "estimatedDataRate", ctypes.c_float))
                    if not math.isnan(arate) and not math.isinf(arate) and arate > 0.0:
                        total_rate += arate
                    fdescs = rt.msg(chosen_at, "formatDescriptions", ctypes.c_void_p)
                    if fdescs and rt.msg(fdescs, "count", ctypes.c_ulong) > 0:
                        fd = rt.msg(fdescs, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (0,))
                        if fd:
                            fourcc = rt.cm.CMFormatDescriptionGetMediaSubType(fd)
                            audio_codec = _decode_fourcc(fourcc, _AUDIO_FOURCC_MAP, strip_dot=True)
                            asbd_ptr = rt.cm.CMAudioFormatDescriptionGetStreamBasicDescription(fd)
                            if asbd_ptr:
                                asbd = asbd_ptr.contents
                                if not math.isnan(asbd.mSampleRate) and asbd.mSampleRate > 0:
                                    sample_rate = int(round(asbd.mSampleRate))
                                if asbd.mChannelsPerFrame > 0:
                                    channels = int(asbd.mChannelsPerFrame)

            if not has_video and not has_audio:
                return None

            title = ""
            artist = ""
            album = ""
            cmeta = rt.msg(asset, "commonMetadata", ctypes.c_void_p)
            mcount = rt.msg(cmeta, "count", ctypes.c_ulong) if cmeta else 0
            for i in range(mcount):
                item = rt.msg(cmeta, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
                if not item:
                    continue
                ck = rt.to_str(rt.msg(item, "commonKey", ctypes.c_void_p))
                if ck not in ("title", "artist", "creator", "author", "albumName"):
                    continue
                sv = rt.to_str(rt.msg(item, "stringValue", ctypes.c_void_p)).strip()
                if not sv:
                    continue
                if ck == "title" and not title:
                    title = sv
                elif ck == "artist" and not artist:
                    artist = sv
                elif ck in ("creator", "author") and not artist:
                    artist = sv
                elif ck == "albumName" and not album:
                    album = sv

            return {
                "duration": duration,
                "width": width,
                "height": height,
                "fps": fps,
                "videoCodec": video_codec,
                "audioCodec": audio_codec,
                "sampleRate": sample_rate,
                "channels": channels,
                "bitrate": int(round(total_rate)) if total_rate > 0.0 else 0,
                "hasVideo": has_video,
                "hasAudio": has_audio,
                "title": title,
                "artist": artist,
                "album": album,
            }
    except Exception:
        return None


def avf_extract_jpg(source, timestamp_sec, out_path, max_width=1280, quality=0.82, exact=True, retry_zero=True):
    rt = _get_avf()
    if rt is None:
        return False
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return False
            gen = _avf_make_image_generator(rt, asset, max_width=max_width, exact=exact)
            if not gen:
                return False
            return _avf_copy_frame_jpg(
                rt,
                gen,
                timestamp_sec,
                out_path,
                quality=quality,
                retry_zero=retry_zero,
            )
    except Exception:
        return False


def avf_extract_poster_and_thumbs(
    source,
    poster_time,
    poster_path,
    thumb_times,
    session_dir,
    session_name,
    deadline_sec=6.0,
    thumb_prefix="thumb",
):
    rt = _get_avf()
    if rt is None:
        return (False, [])
    deadline = time.monotonic() + max(1.0, float(deadline_sec))
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return (False, [])
            gen = _avf_make_image_generator(rt, asset, max_width=1280, exact=True)
            if not gen:
                return (False, [])
            poster_ok = _avf_copy_frame_jpg(
                rt,
                gen,
                poster_time,
                poster_path,
                quality=0.82,
                retry_zero=True,
            )
            if not poster_ok:
                return (False, [])

            thumbs = []
            if thumb_times:
                rt.msg(gen, "setMaximumSize:", None, (_CGSize,), (_CGSize(180.0, 180.0),))
                if len(thumb_times) >= 6:
                    tol = rt.cm.CMTimeMakeWithSeconds(0.5, 600)
                    rt.msg(gen, "setRequestedTimeToleranceBefore:", None, (_CMTime,), (tol,))
                    rt.msg(gen, "setRequestedTimeToleranceAfter:", None, (_CMTime,), (tol,))
                for idx, ts in enumerate(thumb_times):
                    if time.monotonic() >= deadline:
                        break
                    fname = f"{thumb_prefix}-{idx}.jpg"
                    out = session_dir / fname
                    ok = _avf_copy_frame_jpg(rt, gen, ts, out, quality=0.72, retry_zero=False)
                    if ok:
                        thumbs.append({"time": ts, "asset": rel_asset(session_name, fname)})
            return (True, thumbs)
    except Exception:
        return (False, [])


def _cleanup_batch_tag(session_dir, tag):
    for partial in list(session_dir.glob(f"b-{tag}-*.jpg")):
        try:
            partial.unlink()
        except OSError:
            pass


def _is_identity_rotation(xf):
    return (
        abs(xf.a - 1.0) < 1e-3
        and abs(xf.b) < 1e-3
        and abs(xf.c) < 1e-3
        and abs(xf.d - 1.0) < 1e-3
    )


def _avf_render_batch_reader(rt, asset, start, dur, rate, session_dir, tag, deadline, max_pixels=960):
    vtracks = rt.msg(asset, "tracksWithMediaType:", ctypes.c_void_p, (ctypes.c_void_p,), (rt.nsstr("vide"),))
    vcount = rt.msg(vtracks, "count", ctypes.c_ulong) if vtracks else 0
    if vcount == 0:
        return None
    track = None
    for i in range(vcount):
        cand = rt.msg(vtracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
        if not cand:
            continue
        nsz = rt.msg(cand, "naturalSize", _CGSize)
        if nsz.width > 0 and nsz.height > 0:
            if track is None:
                track = cand
            if rt.msg(cand, "isEnabled", ctypes.c_bool):
                track = cand
                break
    if not track:
        return None
    xf = rt.msg(track, "preferredTransform", _CGAffineTransform)
    if not _is_identity_rotation(xf):
        return None

    err = ctypes.c_void_p(0)
    reader = rt.msg(
        rt.cls("AVAssetReader"),
        "assetReaderWithAsset:error:",
        ctypes.c_void_p,
        (ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)),
        (asset, ctypes.byref(err)),
    )
    if not reader:
        return None

    fmt_num = None
    settings = None
    colorspace = None
    scale_ctx = None
    scale_dims = (0, 0)
    frames = []
    session_name = session_dir.name
    step = 1.0 / rate
    end_t = start + dur
    max_frames = min(90, max(1, int(math.floor(dur * rate + 1e-6))))
    next_target = start

    try:
        fmt_val = ctypes.c_int32(_CV_PIXEL_FORMAT_32BGRA)
        fmt_num = rt.cf.CFNumberCreate(None, _CF_NUMBER_SINT32_TYPE, ctypes.byref(fmt_val))
        if not fmt_num or not rt.k_cv_pixel_format:
            return None
        k_arr = (ctypes.c_void_p * 1)(rt.k_cv_pixel_format)
        v_arr = (ctypes.c_void_p * 1)(fmt_num)
        settings = rt.cf.CFDictionaryCreate(None, k_arr, v_arr, 1, rt.cb_key, rt.cb_val)
        if not settings:
            return None

        output = rt.msg(
            rt.cls("AVAssetReaderTrackOutput"),
            "assetReaderTrackOutputWithTrack:outputSettings:",
            ctypes.c_void_p,
            (ctypes.c_void_p, ctypes.c_void_p),
            (track, settings),
        )
        if not output:
            return None
        rt.msg(output, "setAlwaysCopiesSampleData:", None, (ctypes.c_bool,), (False,))

        tr = rt.cm.CMTimeRangeMake(
            rt.cm.CMTimeMakeWithSeconds(start, 600),
            rt.cm.CMTimeMakeWithSeconds(dur, 600),
        )
        rt.msg(reader, "setTimeRange:", None, (_CMTimeRange,), (tr,))
        if not rt.msg(reader, "canAddOutput:", ctypes.c_bool, (ctypes.c_void_p,), (output,)):
            return None
        rt.msg(reader, "addOutput:", None, (ctypes.c_void_p,), (output,))
        if not rt.msg(reader, "startReading", ctypes.c_bool):
            return None

        colorspace = rt.cg.CGColorSpaceCreateDeviceRGB()
        if not colorspace:
            return None

        while len(frames) < max_frames and time.monotonic() < deadline:
            sbuf = rt.msg(output, "copyNextSampleBuffer", ctypes.c_void_p)
            if not sbuf:
                break
            try:
                pts = rt.cm.CMSampleBufferGetPresentationTimeStamp(sbuf)
                if not (pts.flags & 1):
                    continue
                t = float(rt.cm.CMTimeGetSeconds(pts))
                if math.isnan(t) or math.isinf(t):
                    continue
                if t > end_t + 0.05:
                    break
                if t < next_target - 1e-4:
                    continue
                pb = rt.cm.CMSampleBufferGetImageBuffer(sbuf)
                if not pb:
                    continue
                if rt.cv.CVPixelBufferLockBaseAddress(pb, _CV_PIXEL_BUFFER_LOCK_READONLY) != 0:
                    continue
                try:
                    w = int(rt.cv.CVPixelBufferGetWidth(pb))
                    h = int(rt.cv.CVPixelBufferGetHeight(pb))
                    bpr = int(rt.cv.CVPixelBufferGetBytesPerRow(pb))
                    base = rt.cv.CVPixelBufferGetBaseAddress(pb)
                    if w <= 0 or h <= 0 or bpr < w * 4 or not base:
                        continue
                    provider = rt.cg.CGDataProviderCreateWithData(None, base, bpr * h, None)
                    src_img = (
                        rt.cg.CGImageCreate(
                            w, h, 8, 32, bpr, colorspace, _CG_BITMAP_BGRA, provider, None, True, 0
                        )
                        if provider
                        else None
                    )
                    try:
                        if not src_img:
                            continue
                        fname = f"b-{tag}-{len(frames) + 1:04d}.jpg"
                        out_path = session_dir / fname
                        ok = False
                        if w > max_pixels or h > max_pixels:
                            scale = min(max_pixels / float(w), max_pixels / float(h))
                            dw = max(2, int(round(w * scale)))
                            dh = max(2, int(round(h * scale)))
                            if (dw, dh) != scale_dims:
                                if scale_ctx:
                                    rt.cg.CGContextRelease(scale_ctx)
                                    scale_ctx = None
                                scale_ctx = rt.cg.CGBitmapContextCreate(
                                    None, dw, dh, 8, 0, colorspace, _CG_BITMAP_BGRA
                                )
                                if scale_ctx:
                                    rt.cg.CGContextSetInterpolationQuality(scale_ctx, 2)
                                    scale_dims = (dw, dh)
                                else:
                                    scale_dims = (0, 0)
                                    continue
                            rt.cg.CGContextDrawImage(
                                scale_ctx,
                                _CGRect(_CGPoint(0.0, 0.0), _CGSize(float(dw), float(dh))),
                                src_img,
                            )
                            out_img = rt.cg.CGBitmapContextCreateImage(scale_ctx)
                            try:
                                if out_img:
                                    ok = rt.write_cgimage_jpg(out_img, out_path, quality=0.72)
                            finally:
                                if out_img:
                                    rt.cg.CGImageRelease(out_img)
                        else:
                            ok = rt.write_cgimage_jpg(src_img, out_path, quality=0.72)
                        if ok:
                            frames.append({
                                "time": round(t, 4),
                                "asset": rel_asset(session_name, fname),
                            })
                            while next_target <= t + 1e-4:
                                next_target += step
                    finally:
                        if src_img:
                            rt.cg.CGImageRelease(src_img)
                        if provider:
                            rt.cg.CGDataProviderRelease(provider)
                finally:
                    rt.cv.CVPixelBufferUnlockBaseAddress(pb, _CV_PIXEL_BUFFER_LOCK_READONLY)
            finally:
                rt.cf_release(sbuf)
    finally:
        if scale_ctx:
            rt.cg.CGContextRelease(scale_ctx)
        if colorspace:
            rt.cg.CGColorSpaceRelease(colorspace)
        if rt.msg(reader, "status", ctypes.c_long) == 1:
            rt.msg(reader, "cancelReading", None)
        rt.cf_release(settings)
        rt.cf_release(fmt_num)

    if not frames:
        _cleanup_batch_tag(session_dir, tag)
        return None
    return frames


def avf_render_batch(source, start_sec, duration_sec, fps, session_dir, tag):
    rt = _get_avf()
    if rt is None:
        return None
    start = max(0.0, float(start_sec))
    dur = max(0.25, min(6.0, float(duration_sec)))
    rate = max(1.0, min(15.0, float(fps)))
    n_frames = min(90, max(1, int(math.floor(dur * rate + 1e-6))))
    deadline = time.monotonic() + 12.0
    session_name = session_dir.name
    frames = []
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return None
            reader_frames = _avf_render_batch_reader(
                rt, asset, start, dur, rate, session_dir, tag, deadline, max_pixels=960
            )
            if reader_frames:
                return reader_frames

            # Fallback for non-identity track rotation or if AVAssetReader failed to start:
            # use AVAssetImageGenerator with half-frame tolerance instead of zero tolerance.
            asset_dur = _avf_safe_seconds(rt, rt.msg(asset, "duration", _CMTime))
            half_frame_tol = 0.5 / max(rate, 1.0)
            gen = _avf_make_image_generator(
                rt, asset, max_width=960, exact=False, tolerance_sec=half_frame_tol
            )
            if not gen:
                return None
            consecutive_failures = 0
            for i in range(n_frames):
                if time.monotonic() >= deadline:
                    if not frames:
                        _cleanup_batch_tag(session_dir, tag)
                        return None
                    break
                ts = start + i / rate
                if asset_dur > 0.0 and i > 0 and ts > asset_dur + 0.02:
                    break
                fname = f"b-{tag}-{i + 1:04d}.jpg"
                out_path = session_dir / fname
                ok = _avf_copy_frame_jpg(rt, gen, ts, out_path, quality=0.72, retry_zero=False)
                if ok:
                    consecutive_failures = 0
                    frames.append({
                        "time": round(ts, 4),
                        "asset": rel_asset(session_name, fname),
                    })
                else:
                    if i == 0:
                        _cleanup_batch_tag(session_dir, tag)
                        return None
                    if asset_dur > 0.0 and ts >= asset_dur - 0.05:
                        break
                    consecutive_failures += 1
                    if consecutive_failures >= 2:
                        _cleanup_batch_tag(session_dir, tag)
                        return None
    except Exception:
        _cleanup_batch_tag(session_dir, tag)
        return None

    if not frames:
        _cleanup_batch_tag(session_dir, tag)
        return None
    return frames


def avf_decode_pcm_to_wav(source, start_sec, duration_sec, out_wav):
    rt = _get_avf()
    if rt is None:
        return False
    start = max(0.0, float(start_sec))
    raw_dur = float(duration_sec)
    deadline = time.monotonic() + 10.0
    reader = None
    total_bytes = 0
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return False
            atracks = rt.msg(asset, "tracksWithMediaType:", ctypes.c_void_p, (ctypes.c_void_p,), (rt.nsstr("soun"),))
            acount = rt.msg(atracks, "count", ctypes.c_ulong) if atracks else 0
            if acount == 0:
                return False
            asset_dur = _avf_safe_seconds(rt, rt.msg(asset, "duration", _CMTime))
            if asset_dur > 0.0 and start >= asset_dur:
                return False

            if raw_dur <= 0.0:
                eff_dur = min(30.0, max(0.1, asset_dur - start)) if asset_dur > start else 30.0
            else:
                eff_dur = max(0.1, min(30.0, raw_dur))
            max_pcm_bytes = min(6 * 1024 * 1024, int(math.ceil((eff_dur + 0.5) * 44100 * 2 * 2)))
            max_pcm_bytes -= max_pcm_bytes % 4

            track = rt.msg(atracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (0,))
            for i in range(acount):
                cand = rt.msg(atracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
                if cand and rt.msg(cand, "isEnabled", ctypes.c_bool):
                    track = cand
                    break
            if not track:
                return False

            err = ctypes.c_void_p(0)
            reader = rt.msg(
                rt.cls("AVAssetReader"),
                "assetReaderWithAsset:error:",
                ctypes.c_void_p,
                (ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)),
                (asset, ctypes.byref(err)),
            )
            if not reader:
                return False

            settings = rt.json_dict({
                "AVFormatIDKey": _AV_FORMAT_LINEAR_PCM,
                "AVSampleRateKey": 44100,
                "AVNumberOfChannelsKey": 2,
                "AVLinearPCMBitDepthKey": 16,
                "AVLinearPCMIsBigEndianKey": False,
                "AVLinearPCMIsFloatKey": False,
                "AVLinearPCMIsNonInterleaved": False,
            })
            if not settings:
                return False

            output = rt.msg(
                rt.cls("AVAssetReaderTrackOutput"),
                "assetReaderTrackOutputWithTrack:outputSettings:",
                ctypes.c_void_p,
                (ctypes.c_void_p, ctypes.c_void_p),
                (track, settings),
            )
            if not output:
                return False
            rt.msg(output, "setAlwaysCopiesSampleData:", None, (ctypes.c_bool,), (False,))

            tr = rt.cm.CMTimeRangeMake(
                rt.cm.CMTimeMakeWithSeconds(start, 600),
                rt.cm.CMTimeMakeWithSeconds(eff_dur, 600),
            )
            rt.msg(reader, "setTimeRange:", None, (_CMTimeRange,), (tr,))
            if not rt.msg(reader, "canAddOutput:", ctypes.c_bool, (ctypes.c_void_p,), (output,)):
                return False
            rt.msg(reader, "addOutput:", None, (ctypes.c_void_p,), (output,))
            if not rt.msg(reader, "startReading", ctypes.c_bool):
                return False

            try:
                with wave.open(str(out_wav), "wb") as wf:
                    wf.setnchannels(2)
                    wf.setsampwidth(2)
                    wf.setframerate(44100)
                    while total_bytes < max_pcm_bytes and time.monotonic() < deadline:
                        sbuf = rt.msg(output, "copyNextSampleBuffer", ctypes.c_void_p)
                        if not sbuf:
                            break
                        try:
                            bbuf = rt.cm.CMSampleBufferGetDataBuffer(sbuf)
                            if bbuf:
                                blen = rt.cm.CMBlockBufferGetDataLength(bbuf)
                                if blen > 0:
                                    to_copy = min(blen, max_pcm_bytes - total_bytes)
                                    to_copy -= to_copy % 4
                                    if to_copy > 0:
                                        buf = ctypes.create_string_buffer(to_copy)
                                        rc = rt.cm.CMBlockBufferCopyDataBytes(bbuf, 0, to_copy, buf)
                                        if rc == 0:
                                            wf.writeframesraw(buf.raw)
                                            total_bytes += to_copy
                        finally:
                            rt.cf_release(sbuf)
            finally:
                if rt.msg(reader, "status", ctypes.c_long) == 1:
                    rt.msg(reader, "cancelReading", None)

        if total_bytes > 0 and out_wav.is_file() and out_wav.stat().st_size > 44:
            return True
    except Exception:
        pass
    try:
        if out_wav.is_file():
            out_wav.unlink()
    except OSError:
        pass
    return False


def avf_render_waveform(source, out_png, peaks_out=None):
    rt = _get_avf()
    if rt is None:
        return False
    max_pcm_bytes = 16 * 1024 * 1024
    deadline = time.monotonic() + 5.0
    pcm = bytearray()
    try:
        with rt.autorelease_pool():
            asset = rt.load_asset(source)
            if not asset:
                return False
            atracks = rt.msg(asset, "tracksWithMediaType:", ctypes.c_void_p, (ctypes.c_void_p,), (rt.nsstr("soun"),))
            acount = rt.msg(atracks, "count", ctypes.c_ulong) if atracks else 0
            if acount == 0:
                return False

            track = rt.msg(atracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (0,))
            for i in range(acount):
                cand = rt.msg(atracks, "objectAtIndex:", ctypes.c_void_p, (ctypes.c_ulong,), (i,))
                if cand and rt.msg(cand, "isEnabled", ctypes.c_bool):
                    track = cand
                    break
            if not track:
                return False

            err = ctypes.c_void_p(0)
            reader = rt.msg(
                rt.cls("AVAssetReader"),
                "assetReaderWithAsset:error:",
                ctypes.c_void_p,
                (ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)),
                (asset, ctypes.byref(err)),
            )
            if not reader:
                return False

            settings = rt.json_dict({
                "AVFormatIDKey": _AV_FORMAT_LINEAR_PCM,
                "AVSampleRateKey": 8000,
                "AVNumberOfChannelsKey": 1,
                "AVLinearPCMBitDepthKey": 16,
                "AVLinearPCMIsBigEndianKey": False,
                "AVLinearPCMIsFloatKey": False,
                "AVLinearPCMIsNonInterleaved": False,
            })
            if not settings:
                return False

            output = rt.msg(
                rt.cls("AVAssetReaderTrackOutput"),
                "assetReaderTrackOutputWithTrack:outputSettings:",
                ctypes.c_void_p,
                (ctypes.c_void_p, ctypes.c_void_p),
                (track, settings),
            )
            if not output:
                return False
            rt.msg(output, "setAlwaysCopiesSampleData:", None, (ctypes.c_bool,), (False,))
            if not rt.msg(reader, "canAddOutput:", ctypes.c_bool, (ctypes.c_void_p,), (output,)):
                return False
            rt.msg(reader, "addOutput:", None, (ctypes.c_void_p,), (output,))
            if not rt.msg(reader, "startReading", ctypes.c_bool):
                return False

            try:
                while len(pcm) < max_pcm_bytes and time.monotonic() < deadline:
                    sbuf = rt.msg(output, "copyNextSampleBuffer", ctypes.c_void_p)
                    if not sbuf:
                        break
                    try:
                        bbuf = rt.cm.CMSampleBufferGetDataBuffer(sbuf)
                        if bbuf:
                            blen = rt.cm.CMBlockBufferGetDataLength(bbuf)
                            if blen > 0:
                                to_copy = min(blen, max_pcm_bytes - len(pcm))
                                to_copy -= to_copy % 2
                                if to_copy > 0:
                                    buf = ctypes.create_string_buffer(to_copy)
                                    rc = rt.cm.CMBlockBufferCopyDataBytes(bbuf, 0, to_copy, buf)
                                    if rc == 0:
                                        pcm.extend(buf.raw)
                    finally:
                        rt.cf_release(sbuf)
            finally:
                if rt.msg(reader, "status", ctypes.c_long) == 1:
                    rt.msg(reader, "cancelReading", None)

        if len(pcm) < 2:
            return False
        peaks = _pcm16le_peaks(pcm, bars=160)
        ok = _render_peaks_waveform_png(peaks, out_png)
        if ok and isinstance(peaks_out, list):
            peaks_out[:] = _downsample_peaks(peaks, 120)
        return ok
    except Exception:
        return False


def _probe_wav_stdlib(source, st, meta):
    try:
        with wave.open(str(source), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            meta["channels"] = channels
            meta["sampleRate"] = rate
            meta["audioCodec"] = "PCM"
            meta["hasAudio"] = True
            if rate > 0:
                meta["duration"] = frames / float(rate)
                if meta["bitrate"] <= 0 and channels > 0 and sampwidth > 0:
                    meta["bitrate"] = int(rate * channels * sampwidth * 8)
                elif meta["bitrate"] <= 0 and meta["duration"] > 0 and st.st_size > 0:
                    meta["bitrate"] = int((st.st_size * 8) / meta["duration"])
                meta["_recognized"] = True
    except (OSError, wave.Error):
        pass


def probe_metadata(source, st):
    ext = source.suffix.lower()
    is_audio_ext = ext in AUDIO_EXTS
    meta = {
        "kind": "audio" if is_audio_ext else "video",
        "format": ext.lstrip(".").upper() or "MEDIA",
        "size": st.st_size,
        "version": fingerprint(st),
        "duration": 0.0,
        "width": 0,
        "height": 0,
        "fps": 0.0,
        "videoCodec": "",
        "audioCodec": "",
        "sampleRate": 0,
        "channels": 0,
        "bitrate": 0,
        "hasAudio": False,
        "title": "",
        "artist": "",
        "album": "",
        "_recognized": False,
        "_avf_has_audio": False,
    }

    # Primary on macOS: self-contained AVFoundation asset probe.
    avf_info = avf_probe_asset(source)
    if avf_info:
        meta["duration"] = avf_info["duration"]
        meta["bitrate"] = avf_info["bitrate"]
        meta["title"] = avf_info["title"]
        meta["artist"] = avf_info["artist"]
        meta["album"] = avf_info["album"]

        if avf_info["hasVideo"] and not is_audio_ext:
            meta["kind"] = "video"
            meta["width"] = avf_info["width"]
            meta["height"] = avf_info["height"]
            meta["videoCodec"] = avf_info["videoCodec"]
            meta["fps"] = avf_info["fps"]
            if meta["width"] > 0 and meta["height"] > 0:
                meta["_recognized"] = True
        elif avf_info["hasAudio"]:
            meta["kind"] = "audio"

        meta["hasAudio"] = bool(avf_info["hasAudio"])
        meta["_avf_has_audio"] = bool(avf_info["hasAudio"])
        if avf_info["hasAudio"]:
            meta["audioCodec"] = avf_info["audioCodec"]
            meta["sampleRate"] = avf_info["sampleRate"]
            meta["channels"] = avf_info["channels"]
            if meta["sampleRate"] > 0 or meta["duration"] > 0:
                meta["_recognized"] = True

        if meta["bitrate"] <= 0 and meta["duration"] > 0 and st.st_size > 0:
            meta["bitrate"] = int((st.st_size * 8) / meta["duration"])

        if meta["_recognized"]:
            return meta

    # Stdlib WAV probe (zero external tools, works on any platform/sandbox).
    if ext == ".wav":
        _probe_wav_stdlib(source, st, meta)
        if meta["_recognized"]:
            return meta

    # Optional fallback: ffprobe ONLY for explicitly allowlisted non-Apple containers/codecs.
    ffprobe = find_ffprobe(source)
    if ffprobe:
        try:
            proc = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "quiet",
                    "-print_format",
                    "json",
                    "-show_format",
                    "-show_streams",
                    str(source),
                ],
                capture_output=True,
                text=True,
                timeout=8,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                info = json.loads(proc.stdout)
                fmt = info.get("format") or {}
                streams = info.get("streams") or []
                if fmt.get("duration"):
                    try:
                        meta["duration"] = max(0.0, float(fmt["duration"]))
                    except (TypeError, ValueError):
                        pass
                if fmt.get("bit_rate"):
                    try:
                        meta["bitrate"] = int(fmt["bit_rate"])
                    except (TypeError, ValueError):
                        pass
                tags = fmt.get("tags") or {}
                lower_tags = {str(k).lower(): str(v) for k, v in tags.items() if v is not None}
                meta["title"] = lower_tags.get("title", "")
                meta["artist"] = lower_tags.get("artist", "") or lower_tags.get("album_artist", "")
                meta["album"] = lower_tags.get("album", "")

                video_stream = None
                audio_stream = None
                for s in streams:
                    ctype = s.get("codec_type")
                    disp = s.get("disposition") or {}
                    if ctype == "video" and not disp.get("attached_pic") and video_stream is None:
                        video_stream = s
                    elif ctype == "audio" and audio_stream is None:
                        audio_stream = s

                if video_stream and not is_audio_ext:
                    meta["kind"] = "video"
                    meta["width"] = int(video_stream.get("width") or 0)
                    meta["height"] = int(video_stream.get("height") or 0)
                    meta["videoCodec"] = str(video_stream.get("codec_name") or "").upper()
                    fps = parse_fps(video_stream.get("avg_frame_rate")) or parse_fps(video_stream.get("r_frame_rate"))
                    meta["fps"] = fps
                    if meta["duration"] <= 0 and video_stream.get("duration"):
                        try:
                            meta["duration"] = max(0.0, float(video_stream["duration"]))
                        except (TypeError, ValueError):
                            pass
                    if meta["width"] > 0 and meta["height"] > 0:
                        meta["_recognized"] = True
                elif audio_stream:
                    meta["kind"] = "audio"

                meta["hasAudio"] = audio_stream is not None
                if audio_stream:
                    meta["audioCodec"] = str(audio_stream.get("codec_name") or "").upper()
                    try:
                        meta["sampleRate"] = int(audio_stream.get("sample_rate") or 0)
                    except (TypeError, ValueError):
                        pass
                    try:
                        meta["channels"] = int(audio_stream.get("channels") or 0)
                    except (TypeError, ValueError):
                        pass
                    if meta["duration"] <= 0 and audio_stream.get("duration"):
                        try:
                            meta["duration"] = max(0.0, float(audio_stream["duration"]))
                        except (TypeError, ValueError):
                            pass
                    if meta["sampleRate"] > 0 or meta["duration"] > 0:
                        meta["_recognized"] = True
                return meta
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            pass

    return meta


def _run_ffmpeg_tracked(cmd, timeout, active_procs=None, active_lock=None):
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if active_procs is not None and active_lock is not None:
        with active_lock:
            active_procs.add(proc)
    try:
        rc = proc.wait(timeout=timeout)
        return rc
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=1)
        except Exception:
            pass
        return -1
    finally:
        if active_procs is not None and active_lock is not None:
            with active_lock:
                active_procs.discard(proc)


def render_single_jpg(ffmpeg, source, sec, out_path, max_width=1280, quality=3, timeout=5, active_procs=None, active_lock=None, retry_zero=True):
    tmp_path = out_path.with_name(f"{out_path.stem}-{secrets.token_hex(2)}-tmp{out_path.suffix}")
    cmd = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{max(0.0, sec):.3f}",
        "-i",
        str(source),
        "-frames:v",
        "1",
        "-vf",
        f"scale='min({max_width},iw)':-2",
        "-q:v",
        str(quality),
        str(tmp_path),
    ]
    try:
        rc = _run_ffmpeg_tracked(cmd, timeout, active_procs, active_lock)
        if rc == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
            os.replace(str(tmp_path), str(out_path))
            return out_path.is_file() and out_path.stat().st_size > 0
        if retry_zero and sec > 0.05:
            cmd[7] = "0.000"
            rc2 = _run_ffmpeg_tracked(cmd, min(4, timeout), active_procs, active_lock)
            if rc2 == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
                os.replace(str(tmp_path), str(out_path))
                return out_path.is_file() and out_path.stat().st_size > 0
        return False
    except OSError:
        return False
    finally:
        try:
            if tmp_path.is_file():
                tmp_path.unlink()
        except OSError:
            pass


def probe_media(source, session_name, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    # Validate session & refresh session.lease heartbeat BEFORE short-circuiting on known_version.
    session_dir = check_session(session_name)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    meta = probe_metadata(source, st)
    recognized = bool(meta.pop("_recognized", False))
    avf_has_audio = bool(meta.pop("_avf_has_audio", False))
    ext = source.suffix.lower()
    ffmpeg = find_ffmpeg(source)
    afplay = tool("afplay")
    meta["hasFfmpeg"] = bool(ffmpeg)
    meta["hasAfplay"] = bool(afplay)

    if not recognized:
        if ext in FFMPEG_FALLBACK_EXTS and not ffmpeg and not find_ffprobe(source):
            raise MediaProblem(f"Previewing {ext} files requires optional ffmpeg (not installed).")
        raise MediaProblem("This media file could not be decoded or contains no playable streams.")

    tok = secrets.token_hex(4)

    if meta["kind"] == "video":
        poster_name = f"poster-{tok}.jpg"
        poster_path = session_dir / poster_name
        poster_ok = False
        avf_poster_ok = False
        duration = meta["duration"]
        poster_time = min(max(0.0, duration * 0.1), max(0.0, duration - 0.1)) if duration > 0.5 else 0.0

        thumb_times = []
        if duration > 0.0:
            thumb_count = 8 if duration >= 4.0 else max(2, min(6, int(math.ceil(duration * 2))))
            thumb_times = [
                round((duration * i) / float(max(1, thumb_count - 1)) * 0.96, 3)
                for i in range(thumb_count)
            ]

        thumbs = []
        avf_poster_ok, avf_thumbs = avf_extract_poster_and_thumbs(
            source,
            poster_time,
            poster_path,
            thumb_times,
            session_dir,
            session_name,
            deadline_sec=6.0,
            thumb_prefix=f"thumb-{tok}",
        )
        if avf_poster_ok:
            poster_ok = True
            thumbs = avf_thumbs

        ffmpeg_poster_ok = False
        if not poster_ok and ffmpeg:
            ffmpeg_poster_ok = render_single_jpg(ffmpeg, source, poster_time, poster_path, max_width=1280, quality=3, timeout=5)
            poster_ok = ffmpeg_poster_ok
        if not poster_ok:
            qlmanage = tool("qlmanage")
            if qlmanage:
                try:
                    subprocess.run(
                        [qlmanage, "-t", "-s", "960", "-o", str(session_dir), str(source)],
                        capture_output=True,
                        text=True,
                        timeout=5,
                    )
                    ql_out = session_dir / f"{source.name}.png"
                    if ql_out.is_file() and ql_out.stat().st_size > 0:
                        poster_name = f"poster-{tok}.png"
                        os.replace(str(ql_out), str(session_dir / poster_name))
                        poster_ok = True
                except (OSError, subprocess.SubprocessError):
                    pass

        if not poster_ok and not meta["hasAudio"]:
            if ext in FFMPEG_FALLBACK_EXTS and not ffmpeg:
                raise MediaProblem(f"Previewing {ext} files requires optional ffmpeg (not installed).")
            raise MediaProblem("This video file could not be decoded.")

        meta["poster"] = rel_asset(session_name, poster_name) if poster_ok else None
        has_video = bool(meta["width"] > 0 and meta["height"] > 0)
        avf_video_ok = bool(avf_poster_ok)
        avf_audio_ok = bool(avf_has_audio)
        meta["canPlayVideo"] = bool(
            has_video and (avf_video_ok or (ext in FFMPEG_FALLBACK_EXTS and bool(ffmpeg) and ffmpeg_poster_ok))
        )
        meta["canPlayAudio"] = bool(
            meta["hasAudio"] and (avf_audio_ok or (ext == ".wav") or (ext in FFMPEG_FALLBACK_EXTS and bool(ffmpeg)))
        )

        if not avf_poster_ok and ffmpeg and poster_ok and thumb_times:
            active_procs = set()
            active_lock = threading.Lock()
            cancel_event = threading.Event()

            def make_thumb(idx_t):
                if cancel_event.is_set():
                    return (idx_t[0], None)
                idx, ts = idx_t
                fname = f"thumb-{tok}-{idx}.jpg"
                out = session_dir / fname
                ok = render_single_jpg(
                    ffmpeg,
                    source,
                    ts,
                    out,
                    max_width=180,
                    quality=5,
                    timeout=4,
                    active_procs=active_procs,
                    active_lock=active_lock,
                    retry_zero=False,
                )
                if ok:
                    return (idx, {"time": ts, "asset": rel_asset(session_name, fname)})
                return (idx, None)

            pool = concurrent.futures.ThreadPoolExecutor(max_workers=4)
            results = []
            try:
                futures = [pool.submit(make_thumb, item) for item in enumerate(thumb_times)]
                done, not_done = concurrent.futures.wait(futures, timeout=6.0)
                if not_done:
                    cancel_event.set()
                    for fut in not_done:
                        fut.cancel()
                    with active_lock:
                        procs = list(active_procs)
                    for p in procs:
                        try:
                            p.kill()
                        except OSError:
                            pass
                for fut in done:
                    try:
                        results.append(fut.result())
                    except Exception:
                        pass
            finally:
                pool.shutdown(wait=False, cancel_futures=True)
            for _idx, item in sorted(results, key=lambda pair: pair[0]):
                if item:
                    thumbs.append(item)
        meta["thumbs"] = thumbs
    else:
        wave_name = f"waveform-{tok}.png"
        wave_path = session_dir / wave_name
        is_wav = ext == ".wav"
        wave_ok = False
        avf_wave_ok = False
        wave_peaks = []
        if is_wav:
            wave_ok = render_wav_waveform_fallback(source, wave_path, peaks_out=wave_peaks)
            if not wave_ok:
                avf_wave_ok = avf_render_waveform(source, wave_path, peaks_out=wave_peaks)
                wave_ok = avf_wave_ok
        else:
            avf_wave_ok = avf_render_waveform(source, wave_path, peaks_out=wave_peaks)
            wave_ok = avf_wave_ok
        if not wave_ok and ffmpeg:
            tmp_wave = session_dir / f"waveform-{tok}-tmp.png"
            try:
                proc = subprocess.run(
                    [
                        ffmpeg,
                        "-nostdin",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-y",
                        "-i",
                        str(source),
                        "-filter_complex",
                        "aformat=channel_layouts=mono,showwavespic=s=960x180:colors=#2563eb:scale=sqrt",
                        "-frames:v",
                        "1",
                        str(tmp_wave),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if proc.returncode == 0 and tmp_wave.is_file() and tmp_wave.stat().st_size > 0:
                    os.replace(str(tmp_wave), str(wave_path))
                    wave_ok = wave_path.is_file() and wave_path.stat().st_size > 0
            except (OSError, subprocess.SubprocessError):
                wave_ok = False
            finally:
                try:
                    if tmp_wave.is_file():
                        tmp_wave.unlink()
                except OSError:
                    pass
        meta["waveform"] = rel_asset(session_name, wave_name) if wave_ok else None
        meta["waveformPeaks"] = wave_peaks if wave_peaks else None
        avf_audio_ok = bool(avf_wave_ok or avf_has_audio)
        meta["canPlayVideo"] = False
        meta["canPlayAudio"] = bool(
            meta["hasAudio"] and (avf_audio_ok or is_wav or (ext in FFMPEG_FALLBACK_EXTS and bool(ffmpeg)))
        )

    return meta


def render_frame(source, sec, session_name, expected_version=""):
    st_before = check_source(source)
    version = fingerprint(st_before)
    if expected_version and version != expected_version:
        raise MediaProblem("This media file changed on disk.")
    session_dir = check_session(session_name)
    try:
        t = max(0.0, float(sec))
    except ValueError:
        t = 0.0
    tag = secrets.token_hex(3)
    fname = f"frame-{int(t * 1000)}-{tag}.jpg"
    out = session_dir / fname
    stage = session_dir / f"frame-{int(t * 1000)}-{tag}-stage.jpg"
    ext = source.suffix.lower()

    ok = avf_extract_jpg(source, t, stage, max_width=1280, quality=0.82, exact=True)
    if not ok:
        ffmpeg = find_ffmpeg(source)
        if ffmpeg:
            ok = render_single_jpg(ffmpeg, source, t, stage, max_width=1280, quality=3, timeout=10)
    if not ok:
        try:
            if stage.is_file():
                stage.unlink()
        except OSError:
            pass
        if ext in FFMPEG_FALLBACK_EXTS and not find_ffmpeg(source):
            raise MediaProblem(f"Previewing {ext} files requires optional ffmpeg (not installed).")
        raise MediaProblem("Could not extract frame at this timestamp.")

    try:
        st_after = check_source(source)
        version_after = fingerprint(st_after)
    except MediaProblem:
        try:
            if stage.is_file():
                stage.unlink()
        except OSError:
            pass
        raise
    if version_after != version or (expected_version and version_after != expected_version):
        try:
            if stage.is_file():
                stage.unlink()
        except OSError:
            pass
        raise MediaProblem("This media file changed on disk.")

    os.replace(str(stage), str(out))

    old_frames = sorted(
        (p for p in session_dir.iterdir() if p.is_file() and p.name.startswith("frame-") and p != out),
        key=lambda p: p.stat().st_mtime_ns,
    )
    for stale in old_frames[:-11]:
        try:
            stale.unlink()
        except OSError:
            pass
    return {"time": t, "asset": rel_asset(session_name, fname), "version": version_after}


def render_batch(source, start_sec, duration_sec, fps, session_name, expected_version=""):
    st_before = check_source(source)
    version = fingerprint(st_before)
    if expected_version and version != expected_version:
        raise MediaProblem("This media file changed on disk.")
    session_dir = check_session(session_name)
    start = max(0.0, float(start_sec))
    dur = max(0.25, min(6.0, float(duration_sec)))
    rate = max(1.0, min(15.0, float(fps)))
    tag = secrets.token_hex(3)
    ext = source.suffix.lower()

    frames = avf_render_batch(source, start, dur, rate, session_dir, tag)
    if frames is None:
        ffmpeg = find_ffmpeg(source)
        if not ffmpeg:
            if ext in FFMPEG_FALLBACK_EXTS:
                raise MediaProblem(f"Previewing {ext} files requires optional ffmpeg (not installed).")
            raise MediaProblem("Could not decode playback frames.")
        pattern = str(session_dir / f"b-{tag}-%04d.jpg")
        try:
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    f"{start:.3f}",
                    "-t",
                    f"{dur:.3f}",
                    "-i",
                    str(source),
                    "-vf",
                    f"fps={rate:.2f},scale='min(960,iw)':-2",
                    "-q:v",
                    "5",
                    pattern,
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            _cleanup_batch_tag(session_dir, tag)
            raise MediaProblem("Video frame decoding timed out.")
        if proc.returncode != 0:
            _cleanup_batch_tag(session_dir, tag)
            raise MediaProblem("Could not decode playback frames.")
        produced = sorted(session_dir.glob(f"b-{tag}-*.jpg"))
        frames = []
        for idx, p in enumerate(produced):
            frames.append({
                "time": round(start + idx / rate, 4),
                "asset": rel_asset(session_name, p.name),
            })

    try:
        st_after = check_source(source)
        version_after = fingerprint(st_after)
    except MediaProblem:
        _cleanup_batch_tag(session_dir, tag)
        raise
    if version_after != version or (expected_version and version_after != expected_version):
        _cleanup_batch_tag(session_dir, tag)
        raise MediaProblem("This media file changed on disk.")

    all_batch = sorted(
        (p for p in session_dir.iterdir() if p.is_file() and p.name.startswith("b-")),
        key=lambda p: p.stat().st_mtime_ns,
    )
    if len(all_batch) > MAX_BATCH_FILES:
        for stale in all_batch[: len(all_batch) - MAX_BATCH_FILES]:
            try:
                stale.unlink()
            except OSError:
                pass
    return {"start": start, "fps": rate, "frames": frames, "version": version_after}


def play_audio(source, start_sec, duration_sec, rate, session_name, token=""):
    check_source(source)
    session_dir = check_session(session_name)
    afplay = tool("afplay")
    if not afplay:
        return {"playing": False, "reason": "afplay unavailable"}
    start = max(0.0, float(start_sec))
    raw_dur = float(duration_sec)
    dur = 0.0 if raw_dur <= 0.0 else max(0.5, min(30.0, raw_dur))
    speed = max(0.5, min(4.0, float(rate)))
    safe_token = re.sub(r"[^A-Za-z0-9_-]", "", str(token or ""))[:24] or secrets.token_hex(4)
    gen_num = _parse_gen_num(safe_token)

    # Claim audio.gen under session_lock BEFORE decoding so concurrent generations never race or
    # allow an older decode to publish after a newer generation begins.
    with session_lock(CACHE, session_name):
        if (CACHE / f".{session_name}.retired").exists() or not session_dir.is_dir():
            return {"playing": False, "retired": True}
        cur_gen = _read_audio_gen(session_dir)
        if gen_num > 0:
            if gen_num < cur_gen:
                return {"playing": False, "stale": True, "superseded": True, "gen": cur_gen}
            claimed_gen = gen_num
            _write_audio_gen(session_dir, claimed_gen)
        else:
            claimed_gen = cur_gen + 1
            _write_audio_gen(session_dir, claimed_gen)

    play_target = None
    clip_path = None
    ext = source.suffix.lower()

    if start <= 0.05 and dur <= 0.0 and ext in AFPLAY_DIRECT_EXTS:
        play_target = str(source)
    else:
        nonce = secrets.token_hex(3)
        clip_path = session_dir / f"clip-{claimed_gen}-{safe_token}-{nonce}.wav"
        if ext == ".wav" and slice_wav_stdlib(source, start, dur, clip_path):
            play_target = str(clip_path)
        elif avf_decode_pcm_to_wav(source, start, dur, clip_path):
            play_target = str(clip_path)
        else:
            ffmpeg = find_ffmpeg(source)
            if ffmpeg:
                cmd = [
                    ffmpeg,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    f"{start:.3f}",
                ]
                if dur > 0:
                    cmd.extend(["-t", f"{dur:.3f}"])
                cmd.extend(["-i", str(source), "-vn", "-ac", "2", "-ar", "44100", "-f", "wav", str(clip_path)])
                try:
                    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
                except subprocess.TimeoutExpired:
                    if clip_path.is_file():
                        clip_path.unlink(missing_ok=True)
                    return {"playing": False, "hasAudio": False}
                if proc.returncode == 0 and clip_path.is_file() and clip_path.stat().st_size > 44:
                    play_target = str(clip_path)
                else:
                    if clip_path.is_file():
                        clip_path.unlink(missing_ok=True)
        if play_target is None:
            if clip_path and clip_path.is_file():
                clip_path.unlink(missing_ok=True)
            clip_path = None
            if (CACHE / f".{session_name}.retired").exists() or not session_dir.is_dir():
                return {"playing": False, "retired": True}
            if ext != ".wav" and _get_avf() is None and not find_ffmpeg(source) and start <= 0.05 and ext in AFPLAY_DIRECT_EXTS:
                play_target = str(source)
            else:
                if ext in FFMPEG_FALLBACK_EXTS and not find_ffmpeg(source):
                    return {
                        "playing": False,
                        "hasAudio": False,
                        "reason": f"Previewing {ext} files requires optional ffmpeg (not installed).",
                    }
                return {"playing": False, "hasAudio": False}

    # Re-acquire session_lock at publication: verify session is live, not retired, and audio.gen
    # still matches claimed_gen. Unlink ONLY our own temp clip if superseded, or ONLY the prior
    # published clip recorded in afplay.pid (never glob-deleting other generations' .wav clips).
    with session_lock(CACHE, session_name):
        if (CACHE / f".{session_name}.retired").exists() or not session_dir.is_dir():
            if clip_path and clip_path.is_file():
                clip_path.unlink(missing_ok=True)
            return {"playing": False, "retired": True}
        cur_gen = _read_audio_gen(session_dir)
        if cur_gen != claimed_gen:
            if clip_path and clip_path.is_file():
                clip_path.unlink(missing_ok=True)
            return {"playing": False, "stale": True, "superseded": True, "gen": cur_gen}
        old_pid, _, _, old_clip = _read_pid_record(session_dir)
        _kill_afplay(old_pid)
        clip_name = clip_path.name if clip_path else ""
        if old_clip and old_clip != clip_name:
            _unlink_safe_clip(session_dir, old_clip)
        if clip_path and not clip_path.is_file():
            return {"playing": False}
        proc = subprocess.Popen(
            [afplay, "-r", f"{speed:.2f}", play_target],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            if (CACHE / f".{session_name}.retired").exists() or not session_dir.is_dir():
                raise OSError("session retired")
            cur_gen_after = _read_audio_gen(session_dir)
            if cur_gen_after != claimed_gen:
                try:
                    os.kill(proc.pid, signal.SIGTERM)
                except OSError:
                    pass
                if clip_path and clip_path.is_file():
                    clip_path.unlink(missing_ok=True)
                return {"playing": False, "stale": True, "superseded": True, "gen": cur_gen_after}
            pid_tmp = session_dir / "afplay.pid.tmp"
            pid_file = session_dir / "afplay.pid"
            pid_tmp.write_text(f"{proc.pid}\n{safe_token}\n{claimed_gen}\n{clip_name}\n", encoding="utf-8")
            pid_tmp.replace(pid_file)
        except OSError:
            try:
                os.kill(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            if clip_path and clip_path.is_file():
                clip_path.unlink(missing_ok=True)
            return {"playing": False, "retired": True}
        return {
            "playing": True,
            "pid": proc.pid,
            "token": safe_token,
            "gen": claimed_gen,
            "chunkDuration": dur,
            "clip": clip_name,
        }


def main():
    argv = sys.argv[1:]
    if not argv:
        raise MediaProblem("Missing media helper command.")
    cmd = argv[0]
    if cmd == "--new" and len(argv) in (1, 2):
        preferred = argv[1] if len(argv) == 2 else None
        print(json.dumps(new_session(CACHE, preferred)))
        return
    if cmd == "--close" and len(argv) == 2:
        if not SESSION.fullmatch(argv[1]):
            raise MediaProblem("Invalid media session.")
        close_session(CACHE, argv[1])
        print(json.dumps({"closed": True}))
        return
    if cmd == "--stop-audio" and len(argv) in (2, 3):
        session_name = argv[1]
        if not SESSION.fullmatch(session_name):
            raise MediaProblem("Invalid media session.")
        token = argv[2] if len(argv) == 3 else ""
        result = {"stopped": True}
        with session_lock(CACHE, session_name):
            target = CACHE / session_name
            if target.is_dir():
                stopped = stop_audio_in_dir(target, expected_token=token)
                result = {"stopped": True} if stopped else {"stopped": False, "skipped": True}
        print(json.dumps(result))
        return
    if cmd == "--probe" and len(argv) in (3, 4):
        known = argv[3] if len(argv) == 4 else ""
        print(json.dumps(probe_media(Path(argv[1]), argv[2], known)))
        return
    if cmd == "--frame" and len(argv) in (4, 5):
        expected_version = argv[4] if len(argv) == 5 else ""
        print(json.dumps(render_frame(Path(argv[1]), argv[2], argv[3], expected_version)))
        return
    if cmd == "--batch" and len(argv) in (6, 7):
        expected_version = argv[6] if len(argv) == 7 else ""
        print(json.dumps(render_batch(Path(argv[1]), argv[2], argv[3], argv[4], argv[5], expected_version)))
        return
    if cmd == "--play-audio" and len(argv) in (6, 7):
        token = argv[6] if len(argv) == 7 else ""
        print(json.dumps(play_audio(Path(argv[1]), argv[2], argv[3], argv[4], argv[5], token)))
        return
    raise MediaProblem("Invalid media helper invocation.")


if __name__ == "__main__":
    try:
        main()
    except MediaProblem as exc:
        if _LAST_VERSION[0]:
            print(json.dumps({"error": str(exc), "version": _LAST_VERSION[0]}))
        print(str(exc), file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        if _LAST_VERSION[0]:
            print(json.dumps({"error": f"Media preview failed: {exc}", "version": _LAST_VERSION[0]}))
        print(f"Media preview failed: {exc}", file=sys.stderr)
        sys.exit(1)
