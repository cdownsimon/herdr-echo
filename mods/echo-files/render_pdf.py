#!/usr/bin/env python3
"""Render one page of a local PDF to a PNG in a private viewer session.

Usage:
    python3 -B render_pdf.py --new
        -> {"session": "pdf-view-XXXXXXXX"} (a private directory under the
           preview cache, owned by one PDF viewer)
    python3 -B render_pdf.py --close <session>
        -> {"closed": true} (retires the whole session immediately: the
           directory is renamed, its pdf-*.png pages unlinked, then removed —
           a worker still mid-render writes only to an unlinked inode and can
           never recreate the directory)
    python3 -B render_pdf.py --text <absolute-source> <page>
        -> {"page": page, "text": "..."} (extracts page text via CoreGraphics
           on macOS, or pdftotext fallback)
    python3 -B render_pdf.py <absolute-source> <page> <known-version-or-empty>
        <known-page-count-or-0> <shown-page-or-0> <session>
        -> {"same": true} or {"version", "page", "total", "asset"}

Any other outcome is a nonzero exit with a short human-readable line on
stderr; native framework and Poppler diagnostics never reach the caller.
"""
import contextlib
import fcntl
import json
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

_MACOS_DRAW_UNLOADED = object()
_macos_draw_mod = _MACOS_DRAW_UNLOADED


def _get_macos_draw():
    global _macos_draw_mod
    if "macos_draw" in globals():
        return globals()["macos_draw"]
    if _macos_draw_mod is not _MACOS_DRAW_UNLOADED:
        return _macos_draw_mod
    if sys.platform != "darwin":
        _macos_draw_mod = None
        return None
    mod = None
    try:
        import macos_draw as _md
        mod = _md
    except Exception:
        try:
            import importlib.util as _importlib_util

            _macos_draw_path = Path(__file__).resolve().with_name("macos_draw.py")
            if _macos_draw_path.is_file():
                _spec = _importlib_util.spec_from_file_location("macos_draw", str(_macos_draw_path))
                if _spec is not None and _spec.loader is not None:
                    _mod = _importlib_util.module_from_spec(_spec)
                    _spec.loader.exec_module(_mod)
                    mod = _mod
        except Exception:
            mod = None
    _macos_draw_mod = mod
    return mod


def __getattr__(name):
    if name == "macos_draw":
        return _get_macos_draw()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

CACHE = Path(__file__).resolve().parents[2] / "cache" / "echo-files"
MAX_BYTES = 128 * 1024 * 1024
MAX_PIXELS = 2048
INFO_TIMEOUT = 8
RENDER_TIMEOUT = 15
TEXT_TIMEOUT = 12
MAX_TEXT_CHARS = 262144
STALE_AGE_SEC = 120.0
STALE_MARKER_SEC = 300.0
ABANDONED_SESSION_SEC = 86400.0
POPPLER_DIRS = ("/opt/homebrew/bin", "/usr/local/bin")
PAGES = re.compile(r"^Pages:\s*(\d+)", re.M)
SESSION = re.compile(r"pdf-view-[A-Za-z0-9_-]{8,32}")
PAGE_FILE = re.compile(r"pdf-[A-Za-z0-9_-]+\.png")

POPPLER_MISSING = (
    "PDF previews require macOS CoreGraphics or Poppler (pdfinfo and pdftocairo). "
    "Retry - or open the file in its default app."
    if sys.platform == "darwin"
    else "PDF previews need Poppler (pdfinfo and pdftocairo). Install poppler, "
    "then Retry - or open the file in its default app."
)
PASSWORD = "This PDF needs a password. Open it in its default app to unlock it."
SESSION_GONE = "This PDF preview is no longer available."
NATIVE_TIMEOUT_MSG = "Rendering this PDF timed out."


class PdfProblem(Exception):
    """A fixed, user-safe failure line."""


class _NativeTimeout(Exception):
    """Raised by SIGALRM when a native CoreGraphics PDF call exceeds timeout."""


@contextlib.contextmanager
def _native_timeout(seconds=RENDER_TIMEOUT):
    if not hasattr(signal, "SIGALRM") or threading.current_thread() is not threading.main_thread():
        yield
        return
    secs = max(1, int(seconds))
    start = time.monotonic()

    def _on_alarm(_signum, _frame):
        raise _NativeTimeout()

    prev_handler = signal.signal(signal.SIGALRM, _on_alarm)
    prev_remaining = signal.alarm(secs)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, prev_handler)
        if prev_remaining > 0:
            elapsed = int(time.monotonic() - start)
            signal.alarm(max(1, prev_remaining - elapsed))


def tool(name):
    found = shutil.which(name)
    if found:
        return found
    for directory in POPPLER_DIRS:
        candidate = Path(directory) / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def fingerprint(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"


def safe_error(stderr, fallback):
    text = stderr.decode("utf-8", "replace").lower()
    if "password" in text:
        return PASSWORD
    if "damaged" in text or "syntax error" in text or "invalid" in text:
        return "This PDF is damaged or unreadable."
    return fallback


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


def sweep_stale(cache):
    if not cache.is_dir():
        return
    now = time.time()
    for entry in list(cache.iterdir()):
        try:
            st = entry.lstat()
            name = entry.name
            if name.startswith("pdf-view-") and name.endswith(".closed") and entry.is_dir():
                if now - st.st_mtime < STALE_AGE_SEC:
                    continue
                for child in list(entry.iterdir()):
                    if child.is_file() and PAGE_FILE.fullmatch(child.name):
                        child.unlink()
                entry.rmdir()
            elif name.startswith(".stage-pdf-") and name.endswith(".png") and entry.is_file():
                if now - st.st_mtime < STALE_AGE_SEC:
                    continue
                entry.unlink()
            elif name.startswith(".pdf-view-") and (name.endswith(".retired") or name.endswith(".lock")):
                if not entry.is_file() or now - st.st_mtime < STALE_MARKER_SEC:
                    continue
                base = name[1:].rsplit(".", 1)[0]
                if name.endswith(".lock") and (cache / f".{base}.retired").exists():
                    continue
                if not (cache / base).exists() and not (cache / f"{base}.closed").exists():
                    entry.unlink()
            elif SESSION.fullmatch(name) and entry.is_dir():
                if now - st.st_mtime < ABANDONED_SESSION_SEC:
                    continue
                for child in list(entry.iterdir()):
                    if child.is_file() and PAGE_FILE.fullmatch(child.name):
                        child.unlink()
                entry.rmdir()
        except OSError:
            pass


def new_session(cache, preferred=None):
    """A privately allocated directory; a crash can only strand it empty."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    sweep_stale(cache)
    if preferred is not None:
        if not SESSION.fullmatch(preferred):
            raise PdfProblem(SESSION_GONE)
        with session_lock(cache, preferred):
            tombstone = cache / f".{preferred}.retired"
            if tombstone.exists():
                return {"session": preferred, "retired": True}
            target = cache / preferred
            target.mkdir(mode=0o700, exist_ok=True)
            return {"session": preferred}
    created = Path(tempfile.mkdtemp(prefix="pdf-view-", dir=cache))
    return {"session": created.name}


def close_session(cache, name):
    """Retire a session: write tombstone, rename dir, then remove only pdf-*.png."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with session_lock(cache, name):
        tombstone = cache / f".{name}.retired"
        try:
            tombstone.write_text(str(time.time()), encoding="utf-8")
        except OSError:
            pass
        target = cache / name
        if target.is_dir():
            try:
                retired = target.rename(cache / f"{name}.closed")
            except FileNotFoundError:
                retired = None
            if retired is not None:
                for entry in list(retired.iterdir()):
                    try:
                        if entry.is_file() and PAGE_FILE.fullmatch(entry.name):
                            entry.unlink()
                    except OSError:
                        pass
                try:
                    retired.rmdir()
                except OSError:
                    pass
    sweep_stale(cache)


def _macos_native():
    if sys.platform != "darwin":
        return False
    md = _get_macos_draw()
    return md is not None and bool(getattr(md, "AVAILABLE", False))


def _native_page_count(source):
    try:
        with _native_timeout(RENDER_TIMEOUT):
            return _get_macos_draw().pdf_page_count(source)
    except _NativeTimeout:
        raise PdfProblem(NATIVE_TIMEOUT_MSG)
    except PermissionError:
        raise PdfProblem(PASSWORD)
    except ValueError as exc:
        if "password" in str(exc).lower():
            raise PdfProblem(PASSWORD)
        raise PdfProblem("This PDF is damaged or unreadable.")
    except Exception:
        raise PdfProblem("This PDF can't be previewed here.")


def page_count(pdfinfo, source):
    try:
        proc = subprocess.run(
            [pdfinfo, str(source)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=INFO_TIMEOUT,
            env={**os.environ, "LC_ALL": "C"},
        )
    except subprocess.TimeoutExpired:
        raise PdfProblem("Reading this PDF took too long.")
    except OSError:
        raise PdfProblem(POPPLER_MISSING)
    if proc.returncode != 0:
        raise PdfProblem(safe_error(proc.stderr, "This PDF can't be previewed here."))
    match = PAGES.search(proc.stdout.decode("utf-8", "replace"))
    return int(match.group(1)) if match else 0


def render(source, page, known_version, known_total, shown_page, session_dir, pdfinfo=None, pdftocairo=None):
    """session_dir must already exist, allocated by --new; never created here."""
    try:
        st = source.stat()
    except OSError:
        raise PdfProblem("This PDF is no longer available.")
    if not stat.S_ISREG(st.st_mode):
        raise PdfProblem("This file can't be previewed here.")
    if st.st_size > MAX_BYTES:
        raise PdfProblem("This PDF exceeds the 128 MiB preview limit.")
    if (
        not SESSION.fullmatch(session_dir.name)
        or not session_dir.is_dir()
        or (session_dir.parent / f".{session_dir.name}.retired").exists()
    ):
        raise PdfProblem(SESSION_GONE)
    try:
        os.utime(session_dir, None)
    except OSError:
        pass
    version = fingerprint(st)
    if version == known_version and known_total > 0 and page == shown_page:
        return {"same": True}

    native = _macos_native()
    use_native_full = native and pdfinfo is None and pdftocairo is None

    # A known fingerprint carries its page count, so turning a page of an
    # unchanged document never re-reads the page count.
    if use_native_full:
        total = known_total if version == known_version and known_total > 0 else _native_page_count(source)
        use_native_render = True
    else:
        resolved_info = pdfinfo or tool("pdfinfo")
        resolved_cairo = pdftocairo or tool("pdftocairo")
        if resolved_info is None and not native:
            raise PdfProblem(POPPLER_MISSING)
        if resolved_cairo is None and not native:
            raise PdfProblem(POPPLER_MISSING)
        if version == known_version and known_total > 0:
            total = known_total
        elif resolved_info is not None:
            total = page_count(resolved_info, source)
        elif native:
            total = _native_page_count(source)
        else:
            raise PdfProblem(POPPLER_MISSING)
        use_native_render = resolved_cairo is None and native
        pdftocairo = resolved_cairo

    if total <= 0:
        raise PdfProblem("This PDF can't be previewed here.")
    page = min(max(page, 1), total)

    cache_root = session_dir.parent
    tmp = None
    try:
        cache_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix=".stage-pdf-", suffix=".png", dir=cache_root)
        tmp = Path(name)
        if use_native_render:
            os.close(fd)
            try:
                with _native_timeout(RENDER_TIMEOUT):
                    _get_macos_draw().render_pdf_page_to_png(source, page, tmp, max_pixels=MAX_PIXELS)
            except _NativeTimeout:
                raise PdfProblem(NATIVE_TIMEOUT_MSG)
            except PermissionError:
                raise PdfProblem(PASSWORD)
            except ValueError as exc:
                if "password" in str(exc).lower():
                    raise PdfProblem(PASSWORD)
                raise PdfProblem("This PDF is damaged or unreadable.")
            except Exception:
                raise PdfProblem("This PDF page could not be rendered.")
        else:
            with os.fdopen(fd, "wb") as out:
                try:
                    proc = subprocess.run(
                        [
                            pdftocairo, "-png", "-singlefile",
                            "-f", str(page), "-l", str(page),
                            "-scale-to", str(MAX_PIXELS),
                            str(source), "-",
                        ],
                        stdout=out,
                        stderr=subprocess.PIPE,
                        timeout=RENDER_TIMEOUT,
                    )
                except subprocess.TimeoutExpired:
                    raise PdfProblem("Rendering this PDF page took too long.")
                except OSError:
                    raise PdfProblem(POPPLER_MISSING)
            if proc.returncode != 0:
                raise PdfProblem(safe_error(proc.stderr, "This PDF page could not be rendered."))
        if tmp.stat().st_size == 0:
            raise PdfProblem("This PDF page could not be rendered.")
        # Only publish a page rendered from the fingerprint the caller saw.
        try:
            again = source.stat()
        except OSError:
            raise PdfProblem("This PDF is no longer available.")
        if fingerprint(again) != version:
            raise PdfProblem("This PDF changed while it was being read.")
        # Publish into session_dir atomically under session_lock so ImageIO never
        # writes temp files inside session_dir concurrently with close_session.
        with session_lock(cache_root, session_dir.name):
            if (cache_root / f".{session_dir.name}.retired").exists() or not session_dir.is_dir():
                raise PdfProblem(SESSION_GONE)
            final_name = f"pdf-{secrets.token_hex(6)}.png"
            final_path = session_dir / final_name
            os.replace(tmp, final_path)
            tmp = None
        return {
            "version": version,
            "page": page,
            "total": total,
            "asset": f"cache/echo-files/{session_dir.name}/{final_name}",
        }
    except BaseException:
        if tmp is not None:
            try:
                tmp.unlink()
            except OSError:
                pass
        raise


def extract_text(source, page, expected_version="", pdftotext=None):
    try:
        st = source.stat()
    except OSError:
        raise PdfProblem("This PDF is no longer available.")
    if not stat.S_ISREG(st.st_mode):
        raise PdfProblem("This file can't be previewed here.")
    if st.st_size > MAX_BYTES:
        raise PdfProblem("This PDF exceeds the 128 MiB preview limit.")
    version = fingerprint(st)
    if expected_version and version != expected_version:
        raise PdfProblem("This PDF changed while it was being read.")
    if _macos_native() and pdftotext is None:
        try:
            with _native_timeout(RENDER_TIMEOUT):
                raw_text = _get_macos_draw().extract_pdf_page_text(source, page)
        except _NativeTimeout:
            raise PdfProblem(NATIVE_TIMEOUT_MSG)
        except PermissionError:
            raise PdfProblem(PASSWORD)
        except ValueError as exc:
            if "password" in str(exc).lower():
                raise PdfProblem(PASSWORD)
            raise PdfProblem("This PDF is damaged or unreadable.")
        except Exception:
            raise PdfProblem("This PDF page text could not be extracted.")
        try:
            again = source.stat()
        except OSError:
            raise PdfProblem("This PDF is no longer available.")
        if fingerprint(again) != version:
            raise PdfProblem("This PDF changed while it was being read.")
        text = raw_text.strip()
        if len(text) > MAX_TEXT_CHARS:
            text = text[:MAX_TEXT_CHARS]
        return {"page": page, "version": version, "text": text}
    pdftotext = pdftotext or tool("pdftotext")
    if pdftotext is None:
        raise PdfProblem(POPPLER_MISSING)
    try:
        proc = subprocess.run(
            [pdftotext, "-f", str(page), "-l", str(page), "-layout", "-nopgbrk", str(source), "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TEXT_TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        raise PdfProblem("Reading text from this PDF took too long.")
    except OSError:
        raise PdfProblem(POPPLER_MISSING)
    if proc.returncode != 0:
        raise PdfProblem(safe_error(proc.stderr, "This PDF page text could not be extracted."))
    try:
        again = source.stat()
    except OSError:
        raise PdfProblem("This PDF is no longer available.")
    if fingerprint(again) != version:
        raise PdfProblem("This PDF changed while it was being read.")
    text = proc.stdout.decode("utf-8", "replace").strip()
    if len(text) > MAX_TEXT_CHARS:
        text = text[:MAX_TEXT_CHARS]
    return {"page": page, "version": version, "text": text}


def main(argv):
    args = argv[1:]
    if len(args) in (1, 2) and args[0] == "--new":
        preferred = args[1] if len(args) == 2 else None
        if preferred is not None and not SESSION.fullmatch(preferred):
            print(SESSION_GONE, file=sys.stderr)
            return 1
        try:
            print(json.dumps(new_session(CACHE, preferred)))
            return 0
        except Exception:
            print("The PDF preview cache could not be opened.", file=sys.stderr)
            return 1
    if len(args) == 2 and args[0] == "--close":
        if not SESSION.fullmatch(args[1]):
            print(SESSION_GONE, file=sys.stderr)
            return 1
        try:
            close_session(CACHE, args[1])
        except Exception:
            print("This PDF preview could not be closed.", file=sys.stderr)
            return 1
        print(json.dumps({"closed": True}))
        return 0
    if len(args) in (3, 4) and args[0] == "--text":
        source = Path(args[1])
        expected_version = args[3] if len(args) == 4 else ""
        try:
            page = int(args[2])
        except ValueError:
            page = 0
        if page <= 0 or not source.is_absolute():
            print("This PDF can't be previewed here.", file=sys.stderr)
            return 1
        try:
            result = extract_text(source, page, expected_version=expected_version)
        except PdfProblem as problem:
            print(problem, file=sys.stderr)
            return 1
        except Exception:
            print("This PDF page text could not be extracted.", file=sys.stderr)
            return 1
        print(json.dumps(result))
        return 0
    if len(args) != 6:
        print("render_pdf.py: expected --new, --close <session>, or 6 render arguments", file=sys.stderr)
        return 1
    source = Path(args[0])
    try:
        page = int(args[1])
        known_total = int(args[3])
        shown = int(args[4])
    except ValueError:
        page = known_total = shown = 0
    session = args[5]
    if page <= 0 or not source.is_absolute() or not SESSION.fullmatch(session):
        print("This PDF can't be previewed here.", file=sys.stderr)
        return 1
    try:
        result = render(source, page, args[2], known_total, shown, CACHE / session)
    except PdfProblem as problem:
        print(problem, file=sys.stderr)
        return 1
    except Exception:
        print("This PDF can't be previewed here.", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
