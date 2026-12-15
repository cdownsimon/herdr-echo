#!/usr/bin/env python3
"""Read local Office documents, spreadsheets, SQLite, Parquet, archives, and plists.

100% self-contained on stock macOS (/usr/bin/python3 3.9+ stdlib + built-in
CoreGraphics/CoreText + /usr/bin/textutil). Never imports pandas, openpyxl,
PyYAML, or pyarrow, and never launches LibreOffice (soffice) or Pandoc.
All cache assets live strictly inside private rich-view-* session directories under
cache/echo-files/.
"""
import bz2
import contextlib
import ctypes
import datetime
import fcntl
import gzip
import json
import lzma
import math
import os
import plistlib
import re
import secrets
import sqlite3
import stat
import struct
import sys
import tarfile
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
import zlib
from contextlib import ExitStack
from pathlib import Path

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

_office_readers_mod = None
_parquet_reader_mod = None


def _office_readers():
    global _office_readers_mod
    if _office_readers_mod is None:
        import office_readers as _or
        _office_readers_mod = _or
    return _office_readers_mod


def _parquet_reader():
    global _parquet_reader_mod
    if _parquet_reader_mod is None:
        import parquet_reader as _pr
        _parquet_reader_mod = _pr
    return _parquet_reader_mod


def __getattr__(name):
    if name == "office_readers":
        return _office_readers()
    if name == "parquet_reader":
        return _parquet_reader()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _load_macos_draw():
    if sys.platform != "darwin":
        return None
    try:
        import macos_draw as _md
        return _md if _md.AVAILABLE else None
    except Exception:
        return None

CACHE = Path(__file__).resolve().parents[2] / "cache" / "echo-files"
SESSION = re.compile(r"rich-view-[A-Za-z0-9_-]{8,32}")
SAFE_ASSET = re.compile(r"[A-Za-z0-9_.-]+\.(?:png|jpg|jpeg|gif|webp|bmp|svg|version|lease)")
MAX_BYTES = 256 * 1024 * 1024
MAX_STRUCTURED_BYTES = 1 * 1024 * 1024
MAX_EXPANDED_BYTES = 64 * 1024 * 1024
MAX_MEMBER_BYTES = 24 * 1024 * 1024
MAX_OUTPUT_CHARS = 3 * 1024 * 1024
MAX_DOC_CHARS = 512 * 1024
MAX_CELL_CHARS = 4096
MAX_TREE_NODES = 50000
MAX_TREE_DEPTH = 128
MAX_ZIP_ENTRIES = 200000
MAX_ZIP_CD_BYTES = 32 * 1024 * 1024
MAX_TAR_SCAN = 25000
TAR_DEADLINE_SECS = 4.0
MAX_ROWS = 5000
MAX_DB_ROWS = 2000
MAX_COLS = 100
MAX_ARCHIVE_ENTRIES = 5000
MAX_PIXELS = 1920
STALE_SESSION_AGE = 120.0
STALE_MARKER_AGE = 300.0
ABANDONED_SESSION_AGE = 86400.0
SQLITE_DEADLINE_SECS = 6.0
JS_MAX_SAFE_INT = 9007199254740991
_LAST_VERSION = [""]


class RichProblem(Exception):
    """User-safe error line."""


def fingerprint(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"


def check_source(source):
    try:
        st = source.stat()
    except OSError:
        raise RichProblem("This file is no longer available.")
    if not stat.S_ISREG(st.st_mode):
        raise RichProblem("This file can't be previewed here.")
    if st.st_size > MAX_BYTES:
        raise RichProblem("This file exceeds the 256 MiB preview limit.")
    _LAST_VERSION[0] = fingerprint(st)
    return st


def retired_marker(cache, name):
    return cache / f".{name}.retired"


@contextlib.contextmanager
def session_lock(cache, name):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = cache / f".{name}.lock"
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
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


def sweep_stale(cache, now=None):
    if not cache.is_dir():
        return
    now_ts = time.time() if now is None else now
    for entry in list(cache.iterdir()):
        name = entry.name
        try:
            st = entry.lstat()
        except OSError:
            continue
        if name.startswith("rich-view-") and name.endswith(".closed") and entry.is_dir():
            if now_ts - st.st_mtime < STALE_SESSION_AGE:
                continue
            for child in list(entry.iterdir()):
                try:
                    if child.is_file() and SAFE_ASSET.fullmatch(child.name):
                        child.unlink()
                except OSError:
                    pass
            try:
                entry.rmdir()
            except OSError:
                pass
        elif name.startswith(".stage-slide-") and name.endswith(".png") and entry.is_file():
            if now_ts - st.st_mtime < STALE_SESSION_AGE:
                continue
            try:
                entry.unlink()
            except OSError:
                pass
        elif name.startswith(".rich-view-") and (name.endswith(".retired") or name.endswith(".lock")):
            if not entry.is_file() or now_ts - st.st_mtime < STALE_MARKER_AGE:
                continue
            base = name[1:].rsplit(".", 1)[0]
            if name.endswith(".lock") and (cache / f".{base}.retired").exists():
                continue
            if not (cache / base).exists() and not (cache / f"{base}.closed").exists():
                try:
                    entry.unlink()
                except OSError:
                    pass
        elif SESSION.fullmatch(name) and entry.is_dir():
            if now_ts - _session_lease_mtime(entry, st.st_mtime) < ABANDONED_SESSION_AGE:
                continue
            for child in list(entry.iterdir()):
                try:
                    if child.is_file() and SAFE_ASSET.fullmatch(child.name):
                        child.unlink()
                except OSError:
                    pass
            try:
                entry.rmdir()
            except OSError:
                pass


def check_session(session_name):
    if not SESSION.fullmatch(session_name):
        raise RichProblem("This preview session is no longer available.")
    if retired_marker(CACHE, session_name).exists():
        raise RichProblem("This preview session is no longer available.")
    session_dir = CACHE / session_name
    if not session_dir.is_dir():
        raise RichProblem("This preview session is no longer available.")
    try:
        (session_dir / "session.lease").touch(exist_ok=True)
    except OSError:
        pass
    return session_dir


def new_session(cache, preferred=None):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    sweep_stale(cache)
    if preferred is not None:
        if not SESSION.fullmatch(preferred):
            raise RichProblem("Invalid session.")
        name = preferred
        with session_lock(cache, name):
            tombstone = retired_marker(cache, name)
            if tombstone.exists():
                return {"session": name, "retired": True}
            target = cache / name
            target.mkdir(mode=0o700, exist_ok=True)
            try:
                (target / "session.lease").touch(exist_ok=True)
            except OSError:
                pass
            return {"session": name, "retired": False}
    name = f"rich-view-{secrets.token_hex(8)}"
    with session_lock(cache, name):
        target = cache / name
        target.mkdir(mode=0o700, exist_ok=True)
        try:
            (target / "session.lease").touch(exist_ok=True)
        except OSError:
            pass
    return {"session": name, "retired": False}


def close_session(cache, name):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with session_lock(cache, name):
        tombstone = retired_marker(cache, name)
        try:
            tombstone.write_text(str(time.time()), encoding="utf-8")
        except OSError:
            pass
        target = cache / name
        if target.is_dir():
            try:
                retired = target.rename(cache / f"{name}.closed")
            except OSError:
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


def _read_zip_bytes(zf, member_name, budget, max_single=MAX_MEMBER_BYTES):
    try:
        info = zf.getinfo(member_name)
    except KeyError:
        raise RichProblem("This document archive is missing required content.")
    if info.file_size > max_single:
        raise RichProblem("This document contains a member larger than the preview limit.")
    if budget[0] + info.file_size > MAX_EXPANDED_BYTES:
        raise RichProblem("This document exceeds the 64 MiB expanded preview budget.")
    chunks = []
    read_len = 0
    with zf.open(info, "r") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            read_len += len(chunk)
            if read_len > max_single or budget[0] + read_len > MAX_EXPANDED_BYTES:
                raise RichProblem("This document exceeds the 64 MiB expanded preview budget.")
            chunks.append(chunk)
    budget[0] += read_len
    return b"".join(chunks)


def json_safe(root_value):
    nodes = [0]
    chars = [0]
    ancestors = set()

    def _charge(n_chars=4):
        nodes[0] += 1
        chars[0] += n_chars
        if nodes[0] > MAX_TREE_NODES:
            raise RichProblem("This document expands past the 50,000-node preview limit.")
        if chars[0] > MAX_OUTPUT_CHARS:
            raise RichProblem("This document exceeds the structured preview output budget.")

    def _walk(value, depth):
        if depth > MAX_TREE_DEPTH:
            raise RichProblem("This document exceeds the maximum preview nesting depth.")
        if value is None or isinstance(value, bool):
            _charge(5)
            return value
        if isinstance(value, int):
            if abs(value) > JS_MAX_SAFE_INT:
                s = str(value)
                _charge(len(s) + 28)
                return {"__herdr_t__": "num", "v": s}
            _charge(12)
            return value
        if isinstance(value, float):
            if math.isnan(value):
                _charge(32)
                return {"__herdr_t__": "num", "v": "NaN"}
            if math.isinf(value):
                tok = "Infinity" if value > 0 else "-Infinity"
                _charge(len(tok) + 28)
                return {"__herdr_t__": "num", "v": tok}
            _charge(16)
            return value
        if isinstance(value, str):
            _charge(len(value) + 4)
            return value
        if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
            iso = value.isoformat()
            _charge(len(iso) + 4)
            return iso
        if isinstance(value, bytes):
            label = f"<{len(value)} bytes: {value.hex()}>" if len(value) <= 32 else f"<{len(value)} bytes>"
            _charge(len(label) + 4)
            return label
        if isinstance(value, (list, tuple, set)):
            oid = id(value)
            if oid in ancestors:
                raise RichProblem("This document contains cyclic references.")
            _charge(4)
            ancestors.add(oid)
            try:
                return [_walk(v, depth + 1) for v in value]
            finally:
                ancestors.discard(oid)
        if isinstance(value, dict):
            oid = id(value)
            if oid in ancestors:
                raise RichProblem("This document contains cyclic references.")
            _charge(4)
            ancestors.add(oid)
            try:
                out = {}
                for k, v in value.items():
                    sk = str(k)
                    chars[0] += len(sk) + 4
                    if chars[0] > MAX_OUTPUT_CHARS:
                        raise RichProblem("This document exceeds the structured preview output budget.")
                    out[sk] = _walk(v, depth + 1)
                if "__herdr_t__" in out:
                    _charge(26)
                    return {"__herdr_t__": "dict", "v": out}
                return out
            finally:
                ancestors.discard(oid)
        s = str(value)
        _charge(len(s) + 4)
        return s

    return _walk(root_value, 0)


def cell_value(value):
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if abs(value) > JS_MAX_SAFE_INT:
            return str(value)
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return "NaN"
        if math.isinf(value):
            return "Infinity" if value > 0 else "-Infinity"
        return value
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, bytes):
        if len(value) <= 24:
            return f"0x{value.hex()}"
        return f"<{len(value)} bytes>"
    s = str(value)
    if len(s) > MAX_CELL_CHARS:
        return s[:MAX_CELL_CHARS] + "…"
    return s


def read_structured(source, known_version=""):
    st = check_source(source)
    ext = source.suffix.lower().lstrip(".")
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    if st.st_size > MAX_STRUCTURED_BYTES:
        raise RichProblem("This structured file exceeds the 1 MiB preview limit. Switch to Code to inspect the raw source.")
    if ext == "plist":
        with source.open("rb") as fh:
            head = fh.read(8)
            fh.seek(0)
            is_binary = head.startswith(b"bplist00")
            data = plistlib.load(fh)
        safe_data = json_safe(data)
        out = {
            "format": "PLIST",
            "version": version,
            "data": safe_data,
            "isBinary": is_binary,
        }
        if is_binary:
            xml_bytes = plistlib.dumps(data, fmt=plistlib.FMT_XML, sort_keys=False)
            if len(xml_bytes) <= MAX_OUTPUT_CHARS:
                out["codeText"] = xml_bytes.decode("utf-8", errors="replace")
                out["language"] = "xml"
        return out
    raise RichProblem(f"Unsupported structured format: .{ext}")


def _cap_doc_markdown(md):
    text = (md or "").strip()
    if len(text) > MAX_DOC_CHARS:
        return text[:MAX_DOC_CHARS].rstrip() + "\n\n… *(document preview truncated)*"
    return text


DOC_IMAGE_MAX_SIDE = 2400
_SCALABLE_RASTER_EXTS = {".png", ".jpg", ".jpeg", ".bmp"}


def _read_image_dims(path):
    try:
        with open(path, "rb") as fh:
            head = fh.read(32)
    except OSError:
        return None
    if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
        w, h = struct.unpack(">II", head[16:24])
        if w > 0 and h > 0:
            return (w, h)
    if len(head) >= 10 and head[:6] in (b"GIF87a", b"GIF89a"):
        w, h = struct.unpack("<HH", head[6:10])
        if w > 0 and h > 0:
            return (w, h)
    if os.path.exists("/usr/bin/sips"):
        import subprocess
        try:
            res = subprocess.run(
                ["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)],
                capture_output=True, text=True, timeout=5, check=False,
            )
            if res.returncode == 0:
                w = h = 0
                for line in res.stdout.splitlines():
                    if "pixelWidth:" in line:
                        w = int(line.split("pixelWidth:", 1)[1].strip())
                    elif "pixelHeight:" in line:
                        h = int(line.split("pixelHeight:", 1)[1].strip())
                if w > 0 and h > 0:
                    return (w, h)
        except Exception:
            pass
    return None


def _prepare_doc_assets(session_dir, assets):
    dims = {}
    if not assets:
        return dims
    for rel in assets:
        name = Path(rel).name
        if not name:
            continue
        p = session_dir / name
        if not p.is_file():
            continue
        size = _read_image_dims(p)
        if not size:
            continue
        w, h = size
        if p.suffix.lower() in _SCALABLE_RASTER_EXTS and max(w, h) > DOC_IMAGE_MAX_SIDE and os.path.exists("/usr/bin/sips"):
            import subprocess
            try:
                res = subprocess.run(
                    ["/usr/bin/sips", "-Z", str(DOC_IMAGE_MAX_SIDE), str(p)],
                    capture_output=True, text=True, timeout=10, check=False,
                )
                if res.returncode == 0:
                    scaled = _read_image_dims(p)
                    if scaled:
                        w, h = scaled
            except Exception:
                pass
        dims[rel] = {"width": w, "height": h}
    return dims


def read_doc(source, session_dir, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    ext = source.suffix.lower().lstrip(".")
    asset_prefix = f"cache/echo-files/{session_dir.name}"
    is_retired = lambda: retired_marker(CACHE, session_dir.name).exists()
    or_mod = _office_readers()
    try:
        if ext == "docx":
            md, assets = or_mod.read_docx(
                source, session_dir, asset_prefix, max_doc_chars=MAX_DOC_CHARS, is_retired_fn=is_retired
            )
            asset_dims = _prepare_doc_assets(session_dir, assets)
            return {"version": version, "format": "DOCX", "markdown": _cap_doc_markdown(md), "assets": assets, "assetDims": asset_dims}
        if ext == "odt":
            md, assets = or_mod.read_odt(
                source, session_dir, asset_prefix, max_doc_chars=MAX_DOC_CHARS, is_retired_fn=is_retired
            )
            asset_dims = _prepare_doc_assets(session_dir, assets)
            return {"version": version, "format": "ODT", "markdown": _cap_doc_markdown(md), "assets": assets, "assetDims": asset_dims}
        if ext in ("doc", "rtf"):
            md = or_mod.read_doc_or_rtf(source, ext, max_doc_chars=MAX_DOC_CHARS)
            return {"version": version, "format": ext.upper(), "markdown": _cap_doc_markdown(md), "assets": [], "assetDims": {}}
    except or_mod.OfficeProblem as err:
        raise RichProblem(str(err))
    raise RichProblem(f"Unsupported document format: .{ext}")


def read_pptx_meta(source, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    or_mod = _office_readers()
    try:
        pres = or_mod.read_presentation(source, include_visual=False)
    except or_mod.OfficeProblem as err:
        raise RichProblem(str(err))
    has_visual = _load_macos_draw() is not None
    slides = [
        {
            "number": s["number"],
            "title": s["title"],
            "text": s["text"],
            "notes": s["notes"],
        }
        for s in pres.get("slides", [])
    ]
    return {"version": version, "format": pres.get("format", "PPTX"), "slides": slides, "hasSoffice": has_visual}


def render_pptx_slide(source, page, known_version, session_dir):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version != known_version:
        raise RichProblem("This presentation changed on disk.")
    md = _load_macos_draw()
    if md is None:
        raise RichProblem("Visual slide rendering requires macOS CoreGraphics/CoreText.")
    or_mod = _office_readers()
    try:
        pres = or_mod.read_presentation(source, include_visual=True, target_page=page)
    except or_mod.OfficeProblem as err:
        raise RichProblem(str(err))
    slides = pres.get("slides", [])
    total = len(slides)
    if total <= 0:
        raise RichProblem("This presentation has no renderable slides.")
    requested_page = page
    page = min(max(page, 1), total)
    if retired_marker(CACHE, session_dir.name).exists() or not session_dir.is_dir():
        raise RichProblem("This preview session is no longer available.")
    CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".stage-slide-p{page}-", suffix=".png", dir=CACHE)
    os.close(fd)
    tmp = Path(name)
    try:
        slide = slides[page - 1]
        visual = slide.get("visual") or {
            "width": 1600,
            "height": 900,
            "bgColor": "#FFFFFF",
            "number": page,
            "total": total,
            "title": slide.get("title", ""),
            "text": slide.get("text", ""),
            "shapes": [],
        }
        md.render_slide_to_png(visual, tmp, max_pixels=MAX_PIXELS)
        if not tmp.is_file() or tmp.stat().st_size == 0:
            raise RichProblem("This slide could not be rendered.")
        try:
            post_st = source.stat()
        except OSError:
            raise RichProblem("This presentation changed on disk.")
        if fingerprint(post_st) != version:
            raise RichProblem("This presentation changed on disk.")
        with session_lock(CACHE, session_dir.name):
            if retired_marker(CACHE, session_dir.name).exists() or not session_dir.is_dir():
                raise RichProblem("This preview session is no longer available.")
            final_name = f"slide-p{page}-{secrets.token_hex(6)}.png"
            final_path = session_dir / final_name
            os.replace(tmp, final_path)
            tmp = None
        return {
            "version": version,
            "page": page,
            "total": total,
            "clamped": page != requested_page,
            "asset": f"cache/echo-files/{session_dir.name}/{final_name}",
        }
    except RichProblem:
        if tmp is not None:
            try:
                tmp.unlink()
            except OSError:
                pass
        raise
    except BaseException as err:
        if tmp is not None:
            try:
                tmp.unlink()
            except OSError:
                pass
        raise RichProblem(f"This slide could not be rendered: {err}")


def _ods_iter_rows(container, TABLE, depth=1):
    _office_readers()._check_xml_depth(depth)
    row_containers = {f"{TABLE}table-header-rows", f"{TABLE}table-row-group", f"{TABLE}table-rows"}
    for child in container:
        if child.tag == f"{TABLE}table-row":
            yield child
        elif child.tag in row_containers:
            yield from _ods_iter_rows(child, TABLE, depth + 1)


def _read_ods(source, sheet_index):
    or_mod = _office_readers()
    or_mod.preflight_office_zip(source, required_xml="content.xml")
    TABLE = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
    budget = [0]
    with zipfile.ZipFile(source, "r") as zf:
        try:
            root = or_mod._xml_fromstring(_read_zip_bytes(zf, "content.xml", budget))
        except ET.ParseError as exc:
            raise RichProblem(f"This spreadsheet XML is malformed: {exc}")
    tables = list(root.iter(f"{TABLE}table"))
    sheets = [t.attrib.get(f"{TABLE}name", f"Sheet {i + 1}") for i, t in enumerate(tables)]
    if not tables:
        return {"sheets": [], "activeSheet": 0, "columns": [], "columnTypes": [], "rows": [], "totalRows": 0, "truncated": False, "colsTruncated": False}
    idx = min(max(0, sheet_index), len(tables) - 1)
    tbl = tables[idx]
    all_rows = []
    total_rows = 0
    pending_blank_rows = 0
    cols_truncated = False
    char_budget = 0
    budget_hit = False
    cell_tags = {f"{TABLE}table-cell", f"{TABLE}covered-table-cell"}

    for tr in _ods_iter_rows(tbl, TABLE):
        row_rep = max(1, or_mod._safe_int(tr.attrib.get(f"{TABLE}number-rows-repeated", "1"), 1))
        vals = []
        logical_col = 0
        pending_blanks = 0
        for tc in tr:
            if tc.tag not in cell_tags:
                continue
            rep = max(1, or_mod._safe_int(tc.attrib.get(f"{TABLE}number-columns-repeated", "1"), 1))
            if tc.tag == f"{TABLE}covered-table-cell":
                txt = ""
            else:
                txt = " ".join("".join(tc.itertext()).split())
                if len(txt) > MAX_CELL_CHARS:
                    txt = txt[:MAX_CELL_CHARS] + "…"
            if txt == "":
                pending_blanks += rep
                logical_col += rep
                continue
            # Flush any preceding interior blanks before writing this non-empty cell
            if pending_blanks > 0:
                if len(vals) < MAX_COLS:
                    take = min(pending_blanks, MAX_COLS - len(vals))
                    vals.extend([""] * take)
                pending_blanks = 0
            if logical_col >= MAX_COLS:
                cols_truncated = True
            else:
                take = min(rep, MAX_COLS - len(vals))
                if take < rep:
                    cols_truncated = True
                vals.extend([txt] * take)
            logical_col += rep
        if not vals:
            if all_rows:
                pending_blank_rows += row_rep
            continue
        if pending_blank_rows > 0:
            total_rows += pending_blank_rows
            if len(all_rows) <= MAX_ROWS:
                take_blanks = min(pending_blank_rows, (MAX_ROWS + 1) - len(all_rows))
                for _ in range(take_blanks):
                    all_rows.append([])
            pending_blank_rows = 0
        total_rows += row_rep
        if len(all_rows) <= MAX_ROWS and not budget_hit:
            row_chars = sum(len(s) for s in vals)
            take_rows = min(row_rep, (MAX_ROWS + 1) - len(all_rows))
            for _ in range(take_rows):
                if all_rows and char_budget + row_chars > MAX_OUTPUT_CHARS:
                    budget_hit = True
                    break
                char_budget += row_chars
                all_rows.append(list(vals))

    if not all_rows:
        return {"sheets": sheets, "activeSheet": idx, "columns": [], "columnTypes": [], "rows": [], "totalRows": 0, "truncated": False, "colsTruncated": cols_truncated}
    width = min(MAX_COLS, max(1, max(len(r) for r in all_rows)))
    head = all_rows[0]
    columns = [head[i] if i < len(head) and head[i] else f"Col {i + 1}" for i in range(width)]
    body = [r + [""] * (width - len(r)) for r in all_rows[1:MAX_ROWS + 1]]
    data_total = max(0, total_rows - 1)
    return {
        "sheets": sheets,
        "activeSheet": idx,
        "columns": columns,
        "columnTypes": [""] * width,
        "rows": body,
        "totalRows": data_total,
        "truncated": data_total > len(body) or cols_truncated or budget_hit,
        "colsTruncated": cols_truncated,
    }


def read_sheet(source, sheet_index, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    ext = source.suffix.lower().lstrip(".")
    or_mod = _office_readers()
    try:
        if ext == "xlsx":
            data = or_mod.read_xlsx(
                source,
                sheet_index,
                max_rows=MAX_ROWS,
                max_cols=MAX_COLS,
                max_cell_chars=MAX_CELL_CHARS,
                max_output_chars=MAX_OUTPUT_CHARS,
            )
            return {"version": version, "format": "XLSX", **data}
        if ext == "ods":
            data = _read_ods(source, sheet_index)
            return {"version": version, "format": "ODS", **data}
        if ext == "xls":
            data = or_mod.read_xls(
                source,
                sheet_index,
                max_rows=MAX_ROWS,
                max_cols=MAX_COLS,
                max_cell_chars=MAX_CELL_CHARS,
                max_output_chars=MAX_OUTPUT_CHARS,
            )
            return {"version": version, "format": "XLS", **data}
    except or_mod.OfficeProblem as err:
        raise RichProblem(str(err))
    raise RichProblem(f"Unsupported spreadsheet format: .{ext}")


def _sqlite_wal_stat(path):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise RichProblem("SQLite WAL must be a regular file, not a link or device.")
    return st


def _sqlite_version(st, wal_st):
    parts = [fingerprint(st)]
    if wal_st is not None:
        parts.append(fingerprint(wal_st))
    # The shared memory index is mutable even during read-only SQLite queries.
    version = "|".join(parts)
    _LAST_VERSION[0] = version
    return version


def _open_sqlite_file(path, expected):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RichProblem("SQLite preview requires a regular file.")
        if fingerprint(st) != fingerprint(expected):
            raise OSError("SQLite file changed before opening")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _copy_sqlite_file(src, dest, size):
    # Bound each read by the approved size, even if a writer grows the file.
    with dest.open("wb") as out:
        remaining = size
        while remaining:
            chunk = src.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise OSError("SQLite file shortened during snapshot")
            out.write(chunk)
            remaining -= len(chunk)
        if src.read(1):
            raise OSError("SQLite file grew during snapshot")


def _sqlite_target(source, known_version, cleanup):
    wal_path = Path(f"{source}-wal")
    for attempt in range(3):
        if attempt:
            cleanup.close()  # discard the previous private snapshot before retrying
        try:
            st = check_source(source)
            with _open_sqlite_file(source, st) as db:
                wal_st = _sqlite_wal_stat(wal_path)
                version = _sqlite_version(st, wal_st)
                if known_version and version == known_version:
                    return None, version, False
                hdr = db.read(20)
                wal_mode = (len(hdr) == 20 and hdr[:16] == b"SQLite format 3\0"
                            and (hdr[18] == 2 or hdr[19] == 2))
                if wal_st is None and not wal_mode:
                    return source, version, False
                if st.st_size + (wal_st.st_size if wal_st else 0) > MAX_EXPANDED_BYTES:
                    if wal_st is not None:
                        raise RichProblem("This WAL-mode SQLite database exceeds the 64 MiB read-only snapshot limit.")
                    # A checkpointed database without a WAL can be read without creating sidecars.
                    return source, version, True
                snap_dir = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="sqlite-snap-")))
                target = snap_dir / "preview.sqlite"
                db.seek(0)
                _copy_sqlite_file(db, target, st.st_size)
                if wal_st is not None:
                    with _open_sqlite_file(wal_path, wal_st) as wal:
                        _copy_sqlite_file(wal, snap_dir / "preview.sqlite-wal", wal_st.st_size)
                if _sqlite_version(os.lstat(source), _sqlite_wal_stat(wal_path)) == version:
                    return target, version, wal_st is None
        except OSError as exc:
            if attempt == 2:
                raise RichProblem("This SQLite database is unavailable or changed during preview.") from exc
    raise RichProblem("This SQLite database is changing too quickly to snapshot safely.")


def read_sqlite(source, table_name=None, known_version=""):
    with ExitStack() as cleanup:
        target, version, immutable = _sqlite_target(source, known_version, cleanup)
        if target is None:
            return {"same": True, "version": version}
        uri = f"file:{urllib.parse.quote(str(target))}?mode=ro" + ("&immutable=1" if immutable else "")
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=5)
        except sqlite3.Error as err:
            raise RichProblem(f"SQLite read failed: {err}") from err
        cleanup.callback(conn.close)
        result = _query_sqlite(conn, table_name, version)
        if target == source and _sqlite_wal_stat(f"{source}-wal") is not None:
            raise RichProblem("This SQLite database changed during preview.")
        return result


def _query_sqlite(conn, table_name, version):
    try:
        deadline = time.monotonic() + SQLITE_DEADLINE_SECS
        conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10000)
        cur = conn.cursor()
        cur.execute("PRAGMA query_only = ON")
        try:
            cur.execute("PRAGMA trusted_schema = OFF")
        except sqlite3.Error:
            pass
        cur.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*' ORDER BY type, name")
        objects = cur.fetchall()
        tables = [{"name": name, "type": kind, "rows": None} for name, kind in objects]
        if not tables:
            return {"version": version, "format": "SQLITE", "tables": [], "activeTable": "", "columns": [], "columnTypes": [], "rows": [], "totalRows": 0, "truncated": False}
        names = [t["name"] for t in tables]
        active = table_name if table_name in names else names[0]
        quoted = active.replace('"', '""')
        cur.execute(f'PRAGMA table_info("{quoted}")')
        info = cur.fetchall()
        cols_truncated = len(info) > MAX_COLS
        columns = [col[1] for col in info][:MAX_COLS]
        column_types = [col[2] or "" for col in info][:MAX_COLS]
        if columns:
            projections = []
            for col in columns:
                qc = col.replace('"', '""')
                projections.append(
                    f'CASE WHEN typeof("{qc}") = \'blob\' '
                    f'THEN CASE WHEN length("{qc}") <= 24 THEN \'0x\' || lower(hex("{qc}")) '
                    f'ELSE \'<\' || length("{qc}") || \' bytes>\' END '
                    f'WHEN typeof("{qc}") = \'text\' AND length("{qc}") > {MAX_CELL_CHARS} '
                    f'THEN substr("{qc}", 1, {MAX_CELL_CHARS}) || \'…\' '
                    f'ELSE "{qc}" END'
                )
            sql = f'SELECT {", ".join(projections)} FROM "{quoted}" LIMIT {MAX_DB_ROWS + 1}'
        else:
            sql = f'SELECT * FROM "{quoted}" LIMIT {MAX_DB_ROWS + 1}'
        cur.execute(sql)
        raw_rows = cur.fetchall()
        has_more = len(raw_rows) > MAX_DB_ROWS
        if has_more:
            raw_rows = raw_rows[:MAX_DB_ROWS]
        if not columns and cur.description:
            cols_truncated = len(cur.description) > MAX_COLS
            columns = [d[0] for d in cur.description][:MAX_COLS]
            column_types = [""] * len(columns)
        rows = []
        char_budget = 0
        budget_hit = False
        for r in raw_rows:
            conv = [cell_value(v) for v in r[:MAX_COLS]]
            row_chars = sum(len(str(v)) for v in conv if v is not None)
            if rows and char_budget + row_chars > MAX_OUTPUT_CHARS:
                budget_hit = True
                break
            char_budget += row_chars
            rows.append(conv)
        if not has_more and not budget_hit:
            total_rows = len(rows)
        else:
            try:
                cur.execute(f'SELECT COUNT(*) FROM (SELECT 1 FROM "{quoted}" LIMIT 10001)')
                total_rows = int(cur.fetchone()[0])
            except sqlite3.Error:
                total_rows = len(rows) + 1
        for entry in tables:
            if entry["name"] == active:
                entry["rows"] = total_rows
                break
        return {
            "version": version,
            "format": "SQLITE",
            "tables": tables,
            "activeTable": active,
            "columns": columns,
            "columnTypes": column_types,
            "rows": rows,
            "totalRows": total_rows,
            "truncated": has_more or budget_hit or cols_truncated or total_rows > len(rows),
            "colsTruncated": cols_truncated,
        }
    except sqlite3.OperationalError as err:
        if "interrupted" in str(err).lower():
            raise RichProblem("Reading this SQLite object took too long.")
        raise RichProblem(f"SQLite read failed: {err}")
    except sqlite3.Error as err:
        raise RichProblem(f"SQLite read failed: {err}")


def read_parquet(source, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    pr_mod = _parquet_reader()
    try:
        data = pr_mod.read_parquet(
            source,
            max_rows=MAX_DB_ROWS,
            max_cols=MAX_COLS,
            max_cell_chars=MAX_CELL_CHARS,
            max_output_chars=MAX_OUTPUT_CHARS,
        )
        return {"version": version, "format": "PARQUET", **data}
    except pr_mod.ParquetProblem as err:
        raise RichProblem(str(err))
    except Exception as err:
        raise RichProblem(f"Parquet read failed: {err}")


def _preflight_zip_archive(source, st):
    _office_readers()._preflight_zip_eocd(
        source, max_members=MAX_ZIP_ENTRIES, max_cd_bytes=MAX_ZIP_CD_BYTES, problem_cls=RichProblem
    )


class _TarBudgetExceeded(Exception):
    """Sentinel raised when compressed TAR decompression exceeds byte or time budget."""


class _BoundedTarStream:
    """Bounded streaming wrapper enforcing decompressed byte and deadline limits for TAR."""

    def __init__(self, fh, max_bytes, deadline):
        self._fh = fh
        self._max_bytes = max_bytes
        self._deadline = deadline
        self._read = 0
        self._only_padding = True

    def read(self, size=-1):
        if time.monotonic() > self._deadline:
            raise _TarBudgetExceeded()
        if size is None or size < 0 or size > 65536:
            size = 65536
        remaining = self._max_bytes - self._read
        if remaining <= 0:
            raise _TarBudgetExceeded()
        chunk = self._fh.read(min(size, remaining + 1))
        if not chunk:
            return chunk
        if self._only_padding and chunk.strip(b"\0"):
            self._only_padding = False
        self._read += len(chunk)
        if self._read > self._max_bytes or time.monotonic() > self._deadline:
            raise _TarBudgetExceeded()
        return chunk

    def verify_empty_archive(self):
        # Finish the compressed stream to check its trailer and both TAR end blocks.
        while self.read(65536):
            pass
        if self._read < 1024 or not self._only_padding:
            raise RichProblem("Invalid empty TAR archive.")

    def close(self):
        self._fh.close()


def read_archive(source, known_version=""):
    st = check_source(source)
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    lower = source.name.lower()
    entries = []
    file_count = 0
    dir_count = 0
    total_size = 0
    compressed_size = st.st_size
    fmt = "ARCHIVE"
    time_basis = "unspecified"
    scan_capped = False

    if lower.endswith(".zip"):
        fmt = "ZIP"
        time_basis = "local-unspecified"
        _preflight_zip_archive(source, st)
        comp_sum = 0
        with zipfile.ZipFile(source, "r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise RichProblem("This ZIP archive contains too many entries to preview safely.")
            for info in infos:
                is_dir = info.is_dir() or info.filename.endswith("/")
                if is_dir:
                    dir_count += 1
                else:
                    file_count += 1
                    total_size += info.file_size
                    comp_sum += info.compress_size
                if len(entries) < MAX_ARCHIVE_ENTRIES:
                    dt = info.date_time
                    modified = f"{dt[0]:04d}-{dt[1]:02d}-{dt[2]:02d} {dt[3]:02d}:{dt[4]:02d}"
                    entries.append({
                        "path": info.filename,
                        "dir": is_dir,
                        "size": info.file_size,
                        "compressed": info.compress_size,
                        "modified": modified,
                    })
            compressed_size = comp_sum or st.st_size
            entry_count = len(infos)
    else:
        is_compressed = lower.endswith((".tar.gz", ".tgz", ".tar.bz2", ".tar.xz"))
        fmt = "TAR.GZ" if lower.endswith((".tar.gz", ".tgz")) else "TAR.BZ2" if lower.endswith(".tar.bz2") else "TAR.XZ" if lower.endswith(".tar.xz") else "TAR"
        time_basis = "UTC"
        entry_count = 0
        streamed_payload = 0
        deadline = time.monotonic() + TAR_DEADLINE_SECS
        raw_fh = None
        dec_fh = None
        tf = None
        try:
            raw_fh = source.open("rb")
            magic = raw_fh.read(6)
            raw_fh.seek(0)
            if magic.startswith(b"\x1f\x8b"):
                is_compressed = True
                dec_fh = gzip.GzipFile(fileobj=raw_fh, mode="rb")
                bounded = _BoundedTarStream(dec_fh, MAX_EXPANDED_BYTES, deadline)
                tf = tarfile.open(fileobj=bounded, mode="r|")
            elif magic.startswith(b"BZh"):
                is_compressed = True
                dec_fh = bz2.BZ2File(raw_fh, mode="rb")
                bounded = _BoundedTarStream(dec_fh, MAX_EXPANDED_BYTES, deadline)
                tf = tarfile.open(fileobj=bounded, mode="r|")
            elif magic.startswith(b"\xfd7zXZ\x00"):
                is_compressed = True
                dec_fh = lzma.LZMAFile(raw_fh, mode="rb")
                bounded = _BoundedTarStream(dec_fh, MAX_EXPANDED_BYTES, deadline)
                tf = tarfile.open(fileobj=bounded, mode="r|")
            elif is_compressed:
                bounded = _BoundedTarStream(raw_fh, MAX_EXPANDED_BYTES, deadline)
                tf = tarfile.open(fileobj=bounded, mode="r|*")
            else:
                raw_fh.close()
                raw_fh = None
                tf = tarfile.open(source, "r:")

            # tarfile already consumed the first header during open. On an
            # empty stream another next() would try to seek back to byte 0.
            if is_compressed and tf.firstmember is None:
                bounded.verify_empty_archive()
            members = tf if tf.firstmember is not None else ()
            for m in members:
                entry_count += 1
                is_dir = m.isdir()
                if is_dir:
                    dir_count += 1
                else:
                    file_count += 1
                    total_size += m.size
                    streamed_payload += max(0, m.size)
                if len(entries) < MAX_ARCHIVE_ENTRIES:
                    try:
                        modified = datetime.datetime.fromtimestamp(m.mtime, tz=datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
                    except (OverflowError, OSError, ValueError):
                        modified = ""
                    entries.append({
                        "path": m.name + ("/" if is_dir and not m.name.endswith("/") else ""),
                        "dir": is_dir,
                        "size": m.size,
                        "compressed": 0,
                        "modified": modified,
                    })
                if entry_count >= MAX_TAR_SCAN or time.monotonic() > deadline or (is_compressed and streamed_payload > MAX_EXPANDED_BYTES):
                    scan_capped = True
                    break
            # For an uncapped compressed TAR stream, drain to EOF within budget so truncated
            # or corrupted gzip/bzip2/XZ trailers are detected instead of silently ignored.
            if is_compressed and not scan_capped and entry_count > 0:
                while bounded.read(65536):
                    pass
        except _TarBudgetExceeded:
            scan_capped = True
        except (tarfile.TarError, OSError, EOFError, zlib.error, lzma.LZMAError) as exc:
            raise RichProblem("This TAR archive is damaged or unreadable.") from exc
        finally:
            if tf is not None:
                try:
                    tf.close()
                except Exception:
                    pass
            if dec_fh is not None:
                try:
                    dec_fh.close()
                except Exception:
                    pass
            if raw_fh is not None:
                try:
                    raw_fh.close()
                except Exception:
                    pass

    return {
        "version": version,
        "format": fmt,
        "timeBasis": time_basis,
        "entryCount": entry_count,
        "fileCount": file_count,
        "dirCount": dir_count,
        "totalSize": total_size,
        "compressedSize": compressed_size,
        "truncated": scan_capped or entry_count > len(entries),
        "scanCapped": scan_capped,
        "entries": entries,
    }


_BIDI_RE = re.compile(r"[\u200e\u200f\u202a-\u202e\ufeff\x00-\x1f]")
_NOISE_BUNDLE_RE = re.compile(
    r"(?:^|\.)(?:herdr|whatsapp|wechat|xinwechat|telegram|discord|slack|signal|mobilesms|"
    r"outlook|apple\.mail|apple\.terminal|iterm2|warp|ghostty|alacritty|kitty|cmux|wave|"
    r"pythonlauncher|printcenter|automator|shortcuts|colorsync|evernote|latexit)(?:\.|$|-)",
    re.IGNORECASE,
)
_NOISE_NAME_RE = re.compile(
    r"^(?:herdr|whatsapp|wechat|telegram|discord|slack|signal|messages|mail|"
    r"microsoft outlook|terminal|iterm2?|warp|ghostty|alacritty|kitty|cmux|wave|"
    r"python launcher|print center|automator|shortcuts|colorsync utility|evernote|latexit)$",
    re.IGNORECASE,
)

_CURATED_SUFFIX_APPS = {
    "pdf": ["Preview.app", "Adobe Acrobat Reader.app", "Skim.app", "PDF Expert.app", "Goodnotes.app"],
    "doc": ["Microsoft Word.app", "Pages.app", "LibreOffice.app", "TextEdit.app"],
    "slides": ["Microsoft PowerPoint.app", "Keynote.app", "LibreOffice.app"],
    "sheet": ["Microsoft Excel.app", "Numbers.app", "LibreOffice.app"],
    "delimited": ["Numbers.app", "Microsoft Excel.app", "LibreOffice.app"],
    "image": ["Preview.app", "Adobe Photoshop CC 2018.app", "Adobe Illustrator CC 2018.app"],
    "video": ["QuickTime Player.app", "IINA.app", "VLC.app", "Elmedia Video Player.app"],
    "video_alt": ["IINA.app", "VLC.app", "Elmedia Video Player.app", "Google Chrome.app", "Google Chrome Canary.app", "Firefox.app", "Safari.app"],
    "audio": ["Music.app", "QuickTime Player.app", "IINA.app", "VLC.app", "Elmedia Video Player.app"],
    "audio_alt": ["IINA.app", "VLC.app", "Elmedia Video Player.app"],
    "archive": ["Archive Utility.app", "The Unarchiver.app", "Keka.app", "BetterZip.app"],
    "data": ["TablePlus.app", "DB Browser for SQLite.app", "DBeaver.app", "DataGrip.app"],
    "markdown": ["Obsidian.app", "Typora.app", "iA Writer.app", "Kiro.app", "Antigravity.app", "Visual Studio Code.app", "Sublime Text.app"],
    "plist": ["Xcode.app", "Visual Studio Code.app", "Sublime Text.app"],
    "code": ["Kiro.app", "Antigravity.app", "Visual Studio Code.app", "Sublime Text.app", "Xcode.app"],
}


def _clean_app_name(raw, bundle_id):
    name = _BIDI_RE.sub("", str(raw or "")).strip()
    if bundle_id == "com.microsoft.VSCode" and name in ("Code", "Visual Studio Code", ""):
        return "VS Code"
    if bundle_id == "com.apple.archiveutility" and not name:
        return "Archive Utility"
    return name


def _is_noise_app(name, bundle_id, ext):
    if bundle_id and _NOISE_BUNDLE_RE.search(bundle_id):
        return True
    if name and _NOISE_NAME_RE.match(name):
        return True
    if ext not in ("epub", "pdf") and (bundle_id == "com.apple.iBooksX" or name.lower() == "books"):
        return True
    return False


def _extract_ext(source: Path):
    lower = source.name.lower()
    for compound in ("tar.gz", "tar.bz2", "tar.xz"):
        if lower.endswith("." + compound):
            return compound, compound.split(".")[-1]
    ext = source.suffix.lstrip(".").lower()
    return ext, ext


def _curated_group_for(ext):
    if ext == "pdf":
        return "pdf"
    if ext in ("docx", "doc", "odt", "rtf", "pages"):
        return "doc"
    if ext in ("pptx", "ppt", "odp", "key"):
        return "slides"
    if ext in ("xlsx", "xls", "ods", "numbers"):
        return "sheet"
    if ext in ("csv", "tsv", "tab"):
        return "delimited"
    if ext in ("png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "icns", "heic", "tiff", "tif"):
        return "image"
    if ext in ("webm", "mkv", "avi"):
        return "video_alt"
    if ext in ("mp4", "mov", "m4v"):
        return "video"
    if ext in ("ogg", "flac"):
        return "audio_alt"
    if ext in ("mp3", "m4a", "wav", "aac"):
        return "audio"
    if ext in ("zip", "tar", "tgz", "tar.gz", "tar.bz2", "tar.xz", "7z", "rar", "gz", "bz2", "xz"):
        return "archive"
    if ext in ("sqlite", "sqlite3", "db", "parquet"):
        return "data"
    if ext in ("md", "markdown"):
        return "markdown"
    if ext == "plist":
        return "plist"
    return "code"


def _read_app_bundle_plist(app_path: Path):
    plist_path = app_path / "Contents" / "Info.plist"
    if not plist_path.is_file():
        return None
    try:
        info = plistlib.loads(plist_path.read_bytes())
    except Exception:
        return None
    bid = info.get("CFBundleIdentifier")
    if not isinstance(bid, str) or not bid.strip():
        return None
    raw_name = info.get("CFBundleDisplayName") or info.get("CFBundleName") or app_path.stem
    name = _clean_app_name(raw_name, bid) or app_path.stem
    return {"name": name, "bundle": bid.strip()}


_WARM_SUFFIXES = (
    # Documents & Office
    "pdf", "docx", "doc", "odt", "rtf", "pages",
    "pptx", "ppt", "odp", "key",
    "xlsx", "xls", "ods", "numbers",
    "csv", "tsv", "tab",
    # Media & Images
    "mp4", "mov", "m4v", "webm", "mkv", "avi",
    "mp3", "m4a", "wav", "aac", "flac", "ogg",
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "icns", "heic", "tiff", "tif",
    # Archives & Data
    "zip", "tar", "tgz", "tar.gz", "tar.bz2", "tar.xz", "7z", "rar", "gz", "bz2", "xz",
    "sqlite", "sqlite3", "db", "parquet",
    # Hybrid, Docs & Code
    "plist", "html", "htm", "md", "markdown", "ipynb",
)


class _OpenAppsResolver:
    def __init__(self):
        self.cf = None
        self.cs = None
        self.k_utf8 = 0x08000100
        self.k_roles_all = 0xFFFFFFFF
        self.tag_cls = None
        self.key_display = None
        self.key_name = None
        self.bundle_cache = {}
        self.plist_cache = {}
        self.tag_cache = {}
        self.search_dirs = [
            Path("/Applications"),
            Path.home() / "Applications",
            Path("/System/Applications"),
            Path("/System/Library/CoreServices/Applications"),
        ]
        if sys.platform != "darwin":
            return
        try:
            cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
            cs = ctypes.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")

            cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
            cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
            cf.CFURLCopyFileSystemPath.argtypes = [ctypes.c_void_p, ctypes.c_long]
            cf.CFURLCopyFileSystemPath.restype = ctypes.c_void_p
            cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
            cf.CFStringCreateWithCString.restype = ctypes.c_void_p
            cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
            cf.CFStringGetCString.restype = ctypes.c_bool
            cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
            cf.CFArrayGetCount.restype = ctypes.c_long
            cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
            cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
            cf.CFBundleCreate.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            cf.CFBundleCreate.restype = ctypes.c_void_p
            cf.CFBundleGetIdentifier.argtypes = [ctypes.c_void_p]
            cf.CFBundleGetIdentifier.restype = ctypes.c_void_p
            cf.CFBundleGetValueForInfoDictionaryKey.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            cf.CFBundleGetValueForInfoDictionaryKey.restype = ctypes.c_void_p
            cf.CFRelease.argtypes = [ctypes.c_void_p]

            cs.LSCopyDefaultApplicationURLForURL.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
            cs.LSCopyDefaultApplicationURLForURL.restype = ctypes.c_void_p
            cs.LSCopyApplicationURLsForURL.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            cs.LSCopyApplicationURLsForURL.restype = ctypes.c_void_p
            cs.UTTypeCreatePreferredIdentifierForTag.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
            cs.UTTypeCreatePreferredIdentifierForTag.restype = ctypes.c_void_p
            cs.LSCopyDefaultRoleHandlerForContentType.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            cs.LSCopyDefaultRoleHandlerForContentType.restype = ctypes.c_void_p
            cs.LSCopyAllRoleHandlersForContentType.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            cs.LSCopyAllRoleHandlersForContentType.restype = ctypes.c_void_p
            cs.LSCopyApplicationURLsForBundleIdentifier.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            cs.LSCopyApplicationURLsForBundleIdentifier.restype = ctypes.c_void_p

            self.cf = cf
            self.cs = cs
            self.tag_cls = self._mkstr("public.filename-extension")
            self.key_display = self._mkstr("CFBundleDisplayName")
            self.key_name = self._mkstr("CFBundleName")
        except Exception:
            self.cf = None
            self.cs = None

    def close(self):
        if not self.cf:
            return
        for ref in (self.tag_cls, self.key_display, self.key_name):
            if ref:
                try:
                    self.cf.CFRelease(ref)
                except Exception:
                    pass
        self.tag_cls = None
        self.key_display = None
        self.key_name = None

    def _mkstr(self, val):
        return self.cf.CFStringCreateWithCString(None, val.encode("utf-8"), self.k_utf8)

    def _tostr(self, ptr):
        if not ptr:
            return None
        buf = ctypes.create_string_buffer(2048)
        if self.cf.CFStringGetCString(ptr, buf, 2048, self.k_utf8):
            return buf.value.decode("utf-8", "replace")
        return None

    def _app_from_url(self, app_url):
        if not app_url:
            return None
        cf = self.cf
        p_cf = cf.CFURLCopyFileSystemPath(app_url, 0)
        app_path = self._tostr(p_cf)
        if p_cf:
            cf.CFRelease(p_cf)
        bundle = cf.CFBundleCreate(None, app_url)
        bid = None
        raw_name = None
        if bundle:
            bid = self._tostr(cf.CFBundleGetIdentifier(bundle))
            for k in (self.key_display, self.key_name):
                val = cf.CFBundleGetValueForInfoDictionaryKey(bundle, k)
                s = self._tostr(val)
                if s:
                    raw_name = s
                    break
            cf.CFRelease(bundle)
        if not bid:
            return None
        fallback_name = Path(app_path).stem if app_path else bid
        name = _clean_app_name(raw_name or fallback_name, bid) or fallback_name
        return {"name": name, "bundle": bid}

    def _app_from_bundle_id(self, bid):
        if not bid:
            return None
        if bid in self.bundle_cache:
            return self.bundle_cache[bid]
        cf = self.cf
        cs = self.cs
        s = self._mkstr(bid)
        arr = cs.LSCopyApplicationURLsForBundleIdentifier(s, None)
        cf.CFRelease(s)
        info = None
        if arr:
            try:
                if cf.CFArrayGetCount(arr) > 0:
                    info = self._app_from_url(cf.CFArrayGetValueAtIndex(arr, 0))
            finally:
                cf.CFRelease(arr)
        self.bundle_cache[bid] = info
        return info

    def _curated_apps(self, group, ext):
        out = []
        for app_bundle_name in _CURATED_SUFFIX_APPS.get(group, ()):
            if app_bundle_name in self.plist_cache:
                info = self.plist_cache[app_bundle_name]
            else:
                info = None
                for base_dir in self.search_dirs:
                    cand_path = base_dir / app_bundle_name
                    if cand_path.is_dir():
                        info = _read_app_bundle_plist(cand_path)
                        break
                self.plist_cache[app_bundle_name] = info
            if info and not _is_noise_app(info["name"], info["bundle"], ext):
                out.append(info)
        return out

    def _finalize(self, ext, default_app, candidates):
        seen = set()
        ordered = []
        if default_app:
            seen.add(default_app["bundle"])
            ordered.append(default_app)
        for app in candidates:
            bid = app["bundle"]
            if bid in seen:
                continue
            seen.add(bid)
            ordered.append(app)
            if len(ordered) >= 12:
                break
        if default_app is None and ordered:
            default_app = ordered[0]
        return {"ext": ext, "defaultApp": default_app, "apps": ordered}

    def resolve_ext(self, ext, tag_ext=None, group_override=None):
        if tag_ext is None:
            tag_ext = ext.split(".")[-1] if "." in ext else ext
        group = group_override or _curated_group_for(ext)
        allow_books = ext in ("epub", "pdf")
        cache_key = (tag_ext, group, allow_books)
        if cache_key in self.tag_cache:
            cached = self.tag_cache[cache_key]
            return {"ext": ext, "defaultApp": cached["defaultApp"], "apps": list(cached["apps"])}

        default_app = None
        candidates = []
        if sys.platform == "darwin":
            if self.cf and self.cs and tag_ext:
                try:
                    ext_cf = self._mkstr(tag_ext)
                    uti = self.cs.UTTypeCreatePreferredIdentifierForTag(self.tag_cls, ext_cf, None)
                    self.cf.CFRelease(ext_cf)
                    if uti:
                        try:
                            def_bid_cf = self.cs.LSCopyDefaultRoleHandlerForContentType(uti, self.k_roles_all)
                            if def_bid_cf:
                                try:
                                    info = self._app_from_bundle_id(self._tostr(def_bid_cf))
                                    if info and not _is_noise_app(info["name"], info["bundle"], ext):
                                        default_app = info
                                        candidates.append(info)
                                finally:
                                    self.cf.CFRelease(def_bid_cf)
                            arr = self.cs.LSCopyAllRoleHandlersForContentType(uti, self.k_roles_all)
                            if arr:
                                try:
                                    count = min(self.cf.CFArrayGetCount(arr), 24)
                                    for i in range(count):
                                        info = self._app_from_bundle_id(self._tostr(self.cf.CFArrayGetValueAtIndex(arr, i)))
                                        if info and not _is_noise_app(info["name"], info["bundle"], ext):
                                            candidates.append(info)
                                finally:
                                    self.cf.CFRelease(arr)
                        finally:
                            self.cf.CFRelease(uti)
                except Exception:
                    pass
            candidates.extend(self._curated_apps(group, ext))

        result = self._finalize(ext, default_app, candidates)
        self.tag_cache[cache_key] = result
        return {"ext": ext, "defaultApp": result["defaultApp"], "apps": list(result["apps"])}

    def resolve_path(self, source: Path):
        ext, tag_ext = _extract_ext(source)
        default_app = None
        candidates = []

        if sys.platform == "darwin" and self.cf and self.cs and source.exists():
            try:
                raw_path = os.fsencode(str(source))
                file_url = self.cf.CFURLCreateFromFileSystemRepresentation(None, raw_path, len(raw_path), False)
                if file_url:
                    try:
                        def_url = self.cs.LSCopyDefaultApplicationURLForURL(file_url, self.k_roles_all, None)
                        if def_url:
                            try:
                                info = self._app_from_url(def_url)
                                if info and not _is_noise_app(info["name"], info["bundle"], ext):
                                    default_app = info
                                    candidates.append(info)
                            finally:
                                self.cf.CFRelease(def_url)
                        arr = self.cs.LSCopyApplicationURLsForURL(file_url, self.k_roles_all)
                        if arr:
                            try:
                                count = min(self.cf.CFArrayGetCount(arr), 24)
                                for i in range(count):
                                    info = self._app_from_url(self.cf.CFArrayGetValueAtIndex(arr, i))
                                    if info and not _is_noise_app(info["name"], info["bundle"], ext):
                                        candidates.append(info)
                            finally:
                                self.cf.CFRelease(arr)
                    finally:
                        self.cf.CFRelease(file_url)
            except Exception:
                pass

        if default_app is None or not candidates:
            by_ext = self.resolve_ext(ext, tag_ext)
            if default_app is None:
                default_app = by_ext["defaultApp"]
            candidates.extend(by_ext["apps"])
        elif sys.platform == "darwin":
            candidates.extend(self._curated_apps(_curated_group_for(ext), ext))

        return self._finalize(ext, default_app, candidates)


def resolve_open_apps(source: Path):
    resolver = _OpenAppsResolver()
    try:
        return resolver.resolve_path(source)
    finally:
        resolver.close()


def warm_open_apps():
    resolver = _OpenAppsResolver()
    try:
        out = {}
        for ext in _WARM_SUFFIXES:
            out[ext] = resolver.resolve_ext(ext)
        out["__code__"] = resolver.resolve_ext("__code__", tag_ext="txt", group_override="code")
        return out
    finally:
        resolver.close()


def _emit_json(payload):
    print(json.dumps(payload, allow_nan=False))


def main(argv):
    args = argv[1:]
    try:
        if len(args) in (1, 2) and args[0] == "--new":
            preferred = args[1] if len(args) == 2 else None
            _emit_json(new_session(CACHE, preferred))
            return 0
        if len(args) == 2 and args[0] == "--close":
            if not SESSION.fullmatch(args[1]):
                raise RichProblem("Invalid session.")
            close_session(CACHE, args[1])
            _emit_json({"closed": True})
            return 0
        if len(args) in (2, 3) and args[0] == "--structured":
            known = args[2] if len(args) == 3 else ""
            _emit_json(read_structured(Path(args[1]), known))
            return 0
        if len(args) in (3, 4) and args[0] == "--doc":
            source = Path(args[1])
            known = args[3] if len(args) == 4 else ""
            st = check_source(source)
            ver = fingerprint(st)
            if known and ver == known:
                _emit_json({"same": True, "version": ver})
                return 0
            sdir = check_session(args[2])
            _emit_json(read_doc(source, sdir, known))
            return 0
        if len(args) in (2, 3) and args[0] == "--pptx-meta":
            known = args[2] if len(args) == 3 else ""
            _emit_json(read_pptx_meta(Path(args[1]), known))
            return 0
        if len(args) == 5 and args[0] == "--pptx-slide":
            sdir = check_session(args[4])
            _emit_json(render_pptx_slide(Path(args[1]), int(args[2]), args[3], sdir))
            return 0
        if len(args) in (2, 3, 4) and args[0] == "--sheet":
            idx = int(args[2]) if len(args) >= 3 else 0
            known = args[3] if len(args) == 4 else ""
            _emit_json(read_sheet(Path(args[1]), idx, known))
            return 0
        if len(args) in (2, 3, 4) and args[0] == "--sqlite":
            tbl = args[2] if len(args) >= 3 and args[2] else None
            known = args[3] if len(args) == 4 else ""
            _emit_json(read_sqlite(Path(args[1]), tbl, known))
            return 0
        if len(args) in (2, 3) and args[0] == "--parquet":
            known = args[2] if len(args) == 3 else ""
            _emit_json(read_parquet(Path(args[1]), known))
            return 0
        if len(args) == 1 and args[0] == "--warm-open-apps":
            _emit_json(warm_open_apps())
            return 0
        if len(args) == 2 and args[0] == "--open-apps":
            _emit_json(resolve_open_apps(Path(args[1])))
            return 0
        if len(args) in (2, 3) and args[0] == "--archive":
            known = args[2] if len(args) == 3 else ""
            _emit_json(read_archive(Path(args[1]), known))
            return 0
        print("read_rich_file.py: invalid arguments", file=sys.stderr)
        return 1
    except RichProblem as problem:
        if _LAST_VERSION[0]:
            print(json.dumps({"error": str(problem), "version": _LAST_VERSION[0]}))
        print(problem, file=sys.stderr)
        return 1
    except Exception as exc:
        if _LAST_VERSION[0]:
            print(json.dumps({"error": f"Preview error: {exc}", "version": _LAST_VERSION[0]}))
        print(f"Preview error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
