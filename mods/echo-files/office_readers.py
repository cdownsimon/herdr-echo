#!/usr/bin/env python3
"""Pure-Python Office document, spreadsheet, and presentation readers.

Requires only the Python 3.9+ standard library (plus macOS built-in
/usr/bin/textutil for legacy .doc/.rtf files). Zero third-party imports
and zero calls to LibreOffice (soffice) or pandoc.
"""
import datetime
import html.parser
import math
import os
import posixpath
import re
import secrets
import shutil
import signal
import struct
import subprocess
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
from xml.parsers import expat as _expat
import zipfile
from pathlib import Path

MAX_ROWS = 5000
MAX_DB_ROWS = 2000
MAX_COLS = 100
MAX_CELL_CHARS = 4096
MAX_OUTPUT_CHARS = 3 * 1024 * 1024
MAX_DOC_CHARS = 512 * 1024
MAX_EXPANDED_BYTES = 64 * 1024 * 1024
MAX_MEMBER_BYTES = 24 * 1024 * 1024
MAX_ZIP_MEMBERS = 10000
MAX_DOC_IMAGES = 40
MAX_SINGLE_IMAGE = 8 * 1024 * 1024
MAX_SLIDE_IMAGES = 20
JS_MAX_SAFE_INT = (1 << 53) - 1
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}
SAFE_LINK_SCHEMES = ("http://", "https://", "mailto:")

# Excel built-in date / datetime / time number format IDs
_EXCEL_DATE_IDS = {
    14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36,
    50, 51, 52, 53, 54, 55, 56, 57, 58,
}
_EXCEL_TIME_IDS = {18, 19, 20, 21, 32, 33}
_EXCEL_ELAPSED_IDS = {45: "elapsed_m", 46: "elapsed_h", 47: "elapsed_m"}
_EXCEL_DATETIME_IDS = {22}

_BIFF_ERRORS = {
    0x00: "#NULL!",
    0x07: "#DIV/0!",
    0x0F: "#VALUE!",
    0x17: "#REF!",
    0x1D: "#NAME?",
    0x24: "#NUM!",
    0x2A: "#N/A",
}

_BIFF_CODEPAGES = {
    367: "ascii",
    437: "cp437",
    850: "cp850",
    852: "cp852",
    866: "cp866",
    874: "cp874",
    932: "cp932",
    936: "gbk",
    949: "cp949",
    950: "big5",
    1200: "utf-16-le",
    1250: "cp1250",
    1251: "cp1251",
    1252: "cp1252",
    1253: "cp1253",
    1254: "cp1254",
    1255: "cp1255",
    1256: "cp1256",
    1257: "cp1257",
    1258: "cp1258",
    10000: "mac_roman",
    65001: "utf-8",
}

_MONO_FONT_RE = re.compile(
    r"(?:courier|consolas|menlo|monaco|sf\s*mono|fira\s*code|jetbrains\s*mono|"
    r"dejavu\s*sans\s*mono|liberation\s*mono|source\s*code\s*pro|andale\s*mono|"
    r"lucida\s*console|monospace)",
    re.I,
)

_CELL_REF_RE = re.compile(r"^([A-Za-z]+)([0-9]+)$")
_PPTX_SLIDE_NUM_RE = re.compile(r"slide(\d+)\.xml$", re.I)


class OfficeProblem(Exception):
    """User-safe Office reader error."""


class _UnsafeXmlError(OfficeProblem):
    """Reject unsafe XML even in optional document components."""


MAX_XML_DEPTH = 128


def _check_xml_depth(depth):
    if depth > MAX_XML_DEPTH:
        raise _UnsafeXmlError("Document XML exceeds the preview nesting limit.")


class _SafeXMLParser:
    """Expat-backed XMLParser compatible with Python 3.9 ET.fromstring and ET.iterparse."""

    def __init__(self, target=None, encoding=None):
        parser = _expat.ParserCreate(encoding, "}")
        if target is None:
            target = ET.TreeBuilder()
        self.parser = self._parser = parser
        self.target = self._target = target
        self._error = _expat.error
        self._names = {}
        self._depth = 0
        parser.DefaultHandlerExpand = self._default
        if hasattr(target, "start"):
            parser.StartElementHandler = self._start
        if hasattr(target, "end"):
            parser.EndElementHandler = self._end
        if hasattr(target, "start_ns"):
            parser.StartNamespaceDeclHandler = self._start_ns
        if hasattr(target, "end_ns"):
            parser.EndNamespaceDeclHandler = self._end_ns
        if hasattr(target, "data"):
            parser.CharacterDataHandler = target.data
        if hasattr(target, "comment"):
            parser.CommentHandler = target.comment
        if hasattr(target, "pi"):
            parser.ProcessingInstructionHandler = target.pi
        parser.buffer_text = 1
        parser.ordered_attributes = 1
        parser.specified_attributes = 1
        self.entity = {}

    def _setevents(self, events_queue, events_to_report):
        parser = self._parser
        append = events_queue.append
        for event_name in events_to_report:
            if event_name == "start":
                parser.ordered_attributes = 1
                parser.specified_attributes = 1

                def handler(tag, attrib_in, event=event_name, append=append, start=self._start):
                    append((event, start(tag, attrib_in)))

                parser.StartElementHandler = handler
            elif event_name == "end":

                def handler(tag, event=event_name, append=append, end=self._end):
                    append((event, end(tag)))

                parser.EndElementHandler = handler
            elif event_name == "start-ns":
                if hasattr(self.target, "start_ns"):

                    def handler(prefix, uri, event=event_name, append=append, start_ns=self._start_ns):
                        append((event, start_ns(prefix, uri)))

                else:

                    def handler(prefix, uri, event=event_name, append=append):
                        append((event, (prefix or "", uri or "")))

                parser.StartNamespaceDeclHandler = handler
            elif event_name == "end-ns":
                if hasattr(self.target, "end_ns"):

                    def handler(prefix, event=event_name, append=append, end_ns=self._end_ns):
                        append((event, end_ns(prefix)))

                else:

                    def handler(prefix, event=event_name, append=append):
                        append((event, None))

                parser.EndNamespaceDeclHandler = handler
            elif event_name == "comment":

                def handler(text, event=event_name, append=append, self=self):
                    append((event, self.target.comment(text)))

                parser.CommentHandler = handler
            elif event_name == "pi":

                def handler(pi_target, data, event=event_name, append=append, self=self):
                    append((event, self.target.pi(pi_target, data)))

                parser.ProcessingInstructionHandler = handler
            else:
                raise ValueError("unknown event {!r}".format(event_name))

    def _raiseerror(self, value):
        err = ET.ParseError(value)
        err.code = value.code
        err.position = value.lineno, value.offset
        raise err

    def _fixname(self, key):
        name = self._names.get(key)
        if name is None:
            name = ("{" + key) if "}" in key else key
            self._names[key] = name
        return name

    def _start_ns(self, prefix, uri):
        return self.target.start_ns(prefix or "", uri or "")

    def _end_ns(self, prefix):
        return self.target.end_ns(prefix or "")

    def _start(self, tag, attr_list):
        self._depth += 1
        _check_xml_depth(self._depth)
        fixname = self._fixname
        tag = fixname(tag)
        attrib = {}
        if attr_list:
            for i in range(0, len(attr_list), 2):
                attrib[fixname(attr_list[i])] = attr_list[i + 1]
        return self.target.start(tag, attrib)

    def _end(self, tag):
        self._depth -= 1
        return self.target.end(self._fixname(tag))

    def _default(self, text):
        if text[:1] == "&":
            err = _expat.error(
                "undefined entity {}: line {}, column {}".format(
                    text, self.parser.ErrorLineNumber, self.parser.ErrorColumnNumber
                )
            )
            err.code = 11
            err.lineno = self.parser.ErrorLineNumber
            err.offset = self.parser.ErrorColumnNumber
            raise err

    def feed(self, data):
        try:
            self.parser.Parse(data, False)
        except self._error as exc:
            self._raiseerror(exc)

    def close(self):
        try:
            self.parser.Parse(b"", True)
        except self._error as exc:
            self._raiseerror(exc)
        try:
            close_handler = self.target.close
        except AttributeError:
            return None
        else:
            return close_handler()
        finally:
            self.parser = self._parser = None
            self.target = self._target = None


def _safe_xml_parser():
    p = _SafeXMLParser()

    def _reject(*_args, **_kwargs):
        raise _UnsafeXmlError("This document uses XML entity declarations, which previews do not allow.")

    p.parser.EntityDeclHandler = _reject
    p.parser.StartDoctypeDeclHandler = _reject
    p.parser.UnparsedEntityDeclHandler = _reject
    p.parser.ExternalEntityRefHandler = _reject
    return p


def _xml_fromstring(raw):
    return ET.fromstring(raw, parser=_safe_xml_parser())


def _xml_iterparse(stream, events=("end",)):
    return ET.iterparse(stream, events=events, parser=_safe_xml_parser())


def _safe_int(text, default=None, max_digits=20):
    if text is None or isinstance(text, bool):
        return default
    if isinstance(text, int):
        return text
    s = str(text).strip()
    if not s:
        return default
    digits = s[1:] if s[0] in "+-" else s
    if not digits or len(digits) > max_digits or not (digits.isascii() and digits.isdigit()):
        return default
    return int(s)


def _local(tag):
    if not isinstance(tag, str):
        return ""
    idx = tag.rfind("}")
    return tag[idx + 1:] if idx >= 0 else tag


def _attr_local(elem, local_name, default=""):
    val = elem.attrib.get(local_name)
    if val is not None:
        return val
    suffix = "}" + local_name
    for k, v in elem.attrib.items():
        if k.endswith(suffix):
            return v
    return default


def _attr_rel_id(elem, local_name="id", default=""):
    """Read an OOXML relationship attribute (e.g. r:id, r:embed), avoiding unqualified id collisions."""
    suffix = "}" + local_name
    fallback = None
    for k, v in elem.attrib.items():
        if k.endswith(suffix):
            if "relationships" in k:
                return v
            if fallback is None:
                fallback = v
    if fallback is not None:
        return fallback
    val = elem.attrib.get(local_name)
    return val if val is not None else default


def _cell_value(value, max_cell_chars=MAX_CELL_CHARS):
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
            return "0x" + value.hex()
        return "<{} bytes>".format(len(value))
    s = str(value)
    if len(s) > max_cell_chars:
        return s[:max_cell_chars] + "…"
    return s


def _cap_doc_markdown(md, max_doc_chars=MAX_DOC_CHARS):
    text = (md or "").strip()
    if len(text) > max_doc_chars:
        return text[:max_doc_chars].rstrip() + "\n\n… *(document preview truncated)*"
    return text


def _safe_href(href):
    if not href:
        return ""
    cleaned = href.strip()
    lower = cleaned.lower()
    for scheme in SAFE_LINK_SCHEMES:
        if lower.startswith(scheme):
            return cleaned.replace(" ", "%20").replace("(", "%28").replace(")", "%29")
    return ""


def _build_zip_lookup(zf):
    exact = {}
    lower_map = {}
    for info in zf.infolist():
        name = info.filename
        exact[name] = info
        norm = posixpath.normpath(name.lstrip("/"))
        if norm not in exact:
            exact[norm] = info
        low = norm.lower()
        if low not in lower_map:
            lower_map[low] = info
    return exact, lower_map


def _find_zip_info(lookup, target):
    exact, lower_map = lookup
    if target in exact:
        return exact[target]
    norm = posixpath.normpath(target.lstrip("/"))
    if norm in exact:
        return exact[norm]
    return lower_map.get(norm.lower())


class _BoundedZipStream:
    """File-like wrapper enforcing actual decompressed byte budgets for ET.iterparse."""

    def __init__(self, raw_fh, budget, max_total, max_single):
        self._fh = raw_fh
        self._budget = budget
        self._max_total = max_total
        self._max_single = max_single
        self._read = 0

    def read(self, size=-1):
        chunk = self._fh.read(size if size and size > 0 else 65536)
        if not chunk:
            return chunk
        n = len(chunk)
        self._read += n
        if self._read > self._max_single:
            raise OfficeProblem("This document contains a member exceeding the preview size limit.")
        self._budget[0] += n
        if self._budget[0] > self._max_total:
            raise OfficeProblem("This document exceeds the 64 MiB expanded preview budget.")
        return chunk

    def close(self):
        self._fh.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()
        return False


def _read_zip_member(zf, info_or_name, budget, max_total=MAX_EXPANDED_BYTES, max_single=MAX_MEMBER_BYTES):
    if isinstance(info_or_name, zipfile.ZipInfo):
        info = info_or_name
    else:
        try:
            info = zf.getinfo(info_or_name)
        except KeyError:
            raise OfficeProblem("This document archive is missing required content.")
    if info.file_size > max_single:
        raise OfficeProblem("This document contains a member larger than the preview limit.")
    if budget[0] + info.file_size > max_total:
        raise OfficeProblem("This document exceeds the 64 MiB expanded preview budget.")
    chunks = []
    read_len = 0
    with zf.open(info, "r") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            read_len += len(chunk)
            if read_len > max_single:
                raise OfficeProblem("This document contains a member larger than the preview limit.")
            if budget[0] + read_len > max_total:
                raise OfficeProblem("This document exceeds the 64 MiB expanded preview budget.")
            chunks.append(chunk)
    budget[0] += read_len
    return b"".join(chunks)


def _preflight_zip_eocd(source_path, max_members=MAX_ZIP_MEMBERS, max_cd_bytes=32 * 1024 * 1024, problem_cls=OfficeProblem):
    """Inspect ZIP EOCD (and ZIP64 EOCD) before zipfile.ZipFile parses the central directory."""
    try:
        file_size = source_path.stat().st_size
    except OSError as exc:
        raise problem_cls("Could not open this document archive: {}".format(exc))
    if file_size < 22:
        raise problem_cls("Missing or corrupt ZIP end record.")
    read_len = min(file_size, 65536 + 128)
    tail_start = max(0, file_size - read_len)
    try:
        with source_path.open("rb") as fh:
            fh.seek(tail_start)
            tail = fh.read(read_len)
            search_end = len(tail)
            eocd_pos = None
            while True:
                cand = tail.rfind(b"PK\x05\x06", 0, search_end)
                if cand < 0:
                    break
                search_end = cand
                if cand + 22 <= len(tail):
                    comment_len = struct.unpack_from("<H", tail, cand + 20)[0]
                    if cand + 22 + comment_len == len(tail):
                        if eocd_pos is not None:
                            raise problem_cls("Ambiguous ZIP end record.")
                        eocd_pos = cand
            if eocd_pos is None:
                raise problem_cls("Missing or corrupt ZIP end record.")
            eocd_file_off = tail_start + eocd_pos
            disk, cd_disk, disk_entries, total_entries, cd_size, cd_off, _comment_len = struct.unpack_from(
                "<HHHHIIH", tail, eocd_pos + 4
            )
            std_cd_size = cd_size
            std_cd_off = cd_off
            has_locator = eocd_pos >= 20 and tail[eocd_pos - 20:eocd_pos - 16] == b"PK\x06\x07"
            has_sentinel = (
                disk == 0xFFFF
                or cd_disk == 0xFFFF
                or disk_entries == 0xFFFF
                or total_entries == 0xFFFF
                or cd_size == 0xFFFFFFFF
                or cd_off == 0xFFFFFFFF
            )
            has_stdlib_z64 = False
            if has_locator or has_sentinel:
                if not has_locator or file_size < 56:
                    raise problem_cls("Invalid or corrupt ZIP64 end record.")
                _, z64_off, _ = struct.unpack_from("<IQI", tail, eocd_pos - 16)
                if not (0 <= z64_off <= file_size - 56):
                    raise problem_cls("Invalid or corrupt ZIP64 end record.")
                fh.seek(z64_off)
                z64 = fh.read(56)
                if len(z64) < 56 or z64[:4] != b"PK\x06\x06":
                    raise problem_cls("Invalid or corrupt ZIP64 end record.")
                z64_entries = struct.unpack_from("<Q", z64, 32)[0]
                z64_cd_size = struct.unpack_from("<Q", z64, 40)[0]
                z64_cd_off = struct.unpack_from("<Q", z64, 48)[0]
                total_entries = z64_entries if total_entries == 0xFFFF else max(total_entries, z64_entries)
                cd_size = z64_cd_size if cd_size == 0xFFFFFFFF else max(cd_size, z64_cd_size)
                cd_off = z64_cd_off
                # Python zipfile._EndRecData64 unconditionally reads eocd_file_off - 76 instead of reloff.
                # Require agreement at eocd_file_off - 76 when present, and reject a spoofed locator
                # tucked into a CD comment whose reloff points to a decoy PK\x06\x06 elsewhere.
                if eocd_file_off >= 76:
                    stdlib_z64_off = eocd_file_off - 76
                    fh.seek(stdlib_z64_off)
                    z64_adj = fh.read(56)
                    if len(z64_adj) >= 56 and z64_adj[:4] == b"PK\x06\x06":
                        has_stdlib_z64 = True
                        if stdlib_z64_off != z64_off:
                            adj_entries = struct.unpack_from("<Q", z64_adj, 32)[0]
                            adj_cd_size = struct.unpack_from("<Q", z64_adj, 40)[0]
                            adj_cd_off = struct.unpack_from("<Q", z64_adj, 48)[0]
                            if adj_entries != z64_entries or adj_cd_size != z64_cd_size or adj_cd_off != z64_cd_off:
                                raise problem_cls("Ambiguous or corrupt ZIP64 end record.")
                if not has_stdlib_z64 and has_sentinel:
                    raise problem_cls("Invalid or corrupt ZIP64 end record.")
            if total_entries > max_members or cd_size > max_cd_bytes:
                raise problem_cls("This ZIP archive contains too many entries to preview safely.")
            # Guard against spoofed low total_entries hiding >max_members entries in a <=32 MiB CD
            # (zipfile._RealGetContents walks the full cd_size at concat-adjusted offset regardless of EOCD total_entries).
            scan_specs = []
            if cd_size > max_members * 46:
                for cand_off in (
                    cd_off,
                    eocd_file_off - cd_size,
                    eocd_file_off - cd_size - 76,
                ):
                    if 0 <= cand_off <= file_size - cd_size and (cand_off, cd_size) not in scan_specs:
                        scan_specs.append((cand_off, cd_size))
            if std_cd_size != 0xFFFFFFFF and std_cd_size > max_members * 46:
                if std_cd_size > max_cd_bytes:
                    raise problem_cls("This ZIP archive contains too many entries to preview safely.")
                for cand_off in (std_cd_off, eocd_file_off - std_cd_size):
                    if 0 <= cand_off <= file_size - std_cd_size and (cand_off, std_cd_size) not in scan_specs:
                        scan_specs.append((cand_off, std_cd_size))
            if cd_size > max_members * 46 or (std_cd_size != 0xFFFFFFFF and std_cd_size > max_members * 46):
                if not scan_specs:
                    raise problem_cls("Corrupt ZIP central directory offset.")
                found_valid_cd = False
                for scan_off, scan_size in scan_specs:
                    fh.seek(scan_off)
                    cd_buf = fh.read(scan_size)
                    if len(cd_buf) < scan_size:
                        raise problem_cls("Truncated ZIP central directory.")
                    if cd_buf[:4] != b"PK\x01\x02":
                        continue
                    found_valid_cd = True
                    actual_entries = 0
                    pos = 0
                    cd_len = len(cd_buf)
                    while pos + 46 <= cd_len:
                        if cd_buf[pos:pos + 4] != b"PK\x01\x02":
                            break
                        actual_entries += 1
                        if actual_entries > max_members:
                            raise problem_cls("This ZIP archive contains too many entries to preview safely.")
                        nlen, elen, clen = struct.unpack_from("<HHH", cd_buf, pos + 28)
                        step = 46 + nlen + elen + clen
                        if pos + step > cd_len:
                            break
                        pos += step
                if not found_valid_cd:
                    raise problem_cls("Corrupt ZIP central directory.")
    except problem_cls:
        raise
    except (OSError, struct.error) as exc:
        raise problem_cls("Could not open this document archive: {}".format(exc))


def preflight_office_zip(source, required_xml=None, max_members=MAX_ZIP_MEMBERS, max_xml_bytes=MAX_EXPANDED_BYTES):
    """Validate ZIP EOCD, member count, and expanded XML budgets before extracting/parsing."""
    source_path = Path(source)
    _preflight_zip_eocd(source_path, max_members=max_members)
    try:
        with zipfile.ZipFile(source_path, "r") as zf:
            infos = zf.infolist()
            if len(infos) > max_members:
                raise OfficeProblem("This document archive contains too many entries to preview safely.")
            xml_sum = 0
            found_req = required_xml is None
            req_norm = posixpath.normpath(required_xml.lstrip("/")).lower() if required_xml else None
            req_single_cap = min(MAX_MEMBER_BYTES, max_xml_bytes)
            for info in infos:
                norm_name = posixpath.normpath(info.filename.lstrip("/"))
                lower = norm_name.lower()
                if req_norm is not None and (info.filename == required_xml or lower == req_norm):
                    found_req = True
                    if info.file_size > req_single_cap:
                        raise OfficeProblem("This document body exceeds the preview size limit.")
                if lower.endswith((".xml", ".rels")):
                    if info.file_size > max_xml_bytes:
                        raise OfficeProblem("This document contains an XML member exceeding the 64 MiB preview budget.")
                    xml_sum += info.file_size
                    if xml_sum > max_xml_bytes:
                        raise OfficeProblem("This document exceeds the 64 MiB expanded preview budget.")
            if not found_req:
                raise OfficeProblem("This document has no readable body.")
    except zipfile.BadZipFile:
        raise OfficeProblem("This document archive is damaged or unreadable.")
    except OSError as exc:
        raise OfficeProblem("Could not open this document archive: {}".format(exc))


# ---------------------------------------------------------------------------
# Excel number format classification & serial date conversion (XLSX + XLS)
# ---------------------------------------------------------------------------

def _classify_excel_numfmt(num_fmt_id, custom_fmts):
    if num_fmt_id in _EXCEL_DATETIME_IDS:
        return "datetime"
    if num_fmt_id in _EXCEL_DATE_IDS:
        return "date"
    if num_fmt_id in _EXCEL_TIME_IDS:
        return "time"
    if num_fmt_id in _EXCEL_ELAPSED_IDS:
        return _EXCEL_ELAPSED_IDS[num_fmt_id]
    fmt = custom_fmts.get(num_fmt_id)
    if not fmt:
        return None
    # Use the first (positive/general) format section
    section = fmt.split(";")[0]
    # Remove quoted literals and backslash-escaped characters
    cleaned = []
    elapsed_kind = None
    i = 0
    n = len(section)
    in_quote = False
    while i < n:
        ch = section[i]
        if ch == '"':
            in_quote = not in_quote
            i += 1
        elif in_quote:
            i += 1
        elif ch == "\\" or ch == "_" or ch == "*":
            i += 2
        elif ch == "[":
            end = section.find("]", i + 1)
            if end < 0:
                break
            inner = section[i + 1:end].strip().lower()
            if inner in ("h", "hh"):
                elapsed_kind = "elapsed_h"
                cleaned.append("h")
            elif inner in ("m", "mm"):
                if elapsed_kind is None:
                    elapsed_kind = "elapsed_m"
                cleaned.append("h")
            elif inner in ("s", "ss"):
                if elapsed_kind is None:
                    elapsed_kind = "elapsed_s"
                cleaned.append("s")
            i = end + 1
        else:
            cleaned.append(ch)
            i += 1
    token_str = "".join(cleaned).lower()
    if not token_str or token_str == "general":
        return None
    # Strip scientific notation E+ / E- so they don't interfere
    token_str = re.sub(r"e[+-]0*", "", token_str)
    has_am_pm = bool(re.search(r"am/pm|a/p", token_str))
    token_no_ampm = re.sub(r"am/pm|a/p", "", token_str)
    has_date = bool(re.search(r"[yd]", token_no_ampm))
    has_time = has_am_pm or bool(re.search(r"[hs]", token_no_ampm))
    # Standalone 'm' without 'y'/'d'/'h'/'s' is month (e.g. "mmm" or "mm")
    if not has_date and not has_time and "m" in token_no_ampm:
        has_date = True
    if has_date and has_time:
        return "datetime"
    if has_date:
        return "date"
    if elapsed_kind is not None:
        return elapsed_kind
    if has_time:
        return "time"
    return None


def _excel_serial_to_str(serial, kind, date1904=False):
    if not isinstance(serial, (int, float)) or not math.isfinite(serial):
        return _cell_value(serial)
    if serial < 0:
        return _cell_value(serial)

    if kind in ("elapsed_h", "elapsed_m", "elapsed_s"):
        if serial > 1e9:
            return _cell_value(serial)
        total_elapsed = int(round(serial * 86400.0))
        if kind == "elapsed_h":
            eh, rem = divmod(total_elapsed, 3600)
            em, es = divmod(rem, 60)
            return "{:02d}:{:02d}:{:02d}".format(eh, em, es)
        if kind == "elapsed_m":
            em, es = divmod(total_elapsed, 60)
            return "{:02d}:{:02d}".format(em, es)
        return "{}s".format(total_elapsed)

    if kind == "time":
        frac = serial - math.floor(serial)
        total_secs = int(round(frac * 86400.0))
        if total_secs >= 86400:
            total_secs = 0
        hours, rem = divmod(total_secs, 3600)
        minutes, seconds = divmod(rem, 60)
        return "{:02d}:{:02d}:{:02d}".format(hours, minutes, seconds)

    # Guard wildly out-of-range date serials (e.g. > year 9999)
    if serial > 2958466:
        return _cell_value(serial)

    whole_days = int(math.floor(serial))
    frac = serial - whole_days
    total_secs = int(round(frac * 86400.0))
    if total_secs >= 86400:
        total_secs -= 86400
        whole_days += 1
    hours, rem = divmod(total_secs, 3600)
    minutes, seconds = divmod(rem, 60)

    if date1904:
        dt = datetime.date(1904, 1, 1) + datetime.timedelta(days=whole_days)
        date_str = dt.isoformat()
    else:
        if whole_days == 60:
            date_str = "1900-02-29"
        elif whole_days < 60:
            if whole_days == 0:
                return "{:02d}:{:02d}:{:02d}".format(hours, minutes, seconds)
            dt = datetime.date(1899, 12, 31) + datetime.timedelta(days=whole_days)
            date_str = dt.isoformat()
        else:
            dt = datetime.date(1899, 12, 30) + datetime.timedelta(days=whole_days)
            date_str = dt.isoformat()

    if kind == "datetime":
        return "{} {:02d}:{:02d}:{:02d}".format(date_str, hours, minutes, seconds)
    return date_str


def _parse_cell_ref(ref_str):
    if not ref_str:
        return None, None
    s = ref_str.strip()
    if len(s) > 10:
        return None, None
    m = _CELL_REF_RE.match(s)
    if not m:
        return None, None
    letters = m.group(1).upper()
    row_digits = m.group(2)
    if len(letters) > 3 or len(row_digits) > 7:
        return None, None
    row_num = _safe_int(row_digits, default=None, max_digits=7)
    if row_num is None or row_num <= 0:
        return None, None
    col = 0
    for ch in letters:
        col = col * 26 + (ord(ch) - 64)
    return col - 1, row_num - 1


def _normalize_ooxml_target(base_dir, target, lookup):
    clean = (target or "").strip().replace("\\", "/")
    if not clean:
        return None
    if clean.startswith("/"):
        cand = posixpath.normpath(clean.lstrip("/"))
        return _find_zip_info(lookup, cand)
    # Try relative to base_dir first
    rel_cand = posixpath.normpath(posixpath.join(base_dir, clean))
    info = _find_zip_info(lookup, rel_cand)
    if info is not None:
        return info
    # Also accept targets that already include base_dir (e.g. "xl/worksheets/sheet1.xml")
    direct_cand = posixpath.normpath(clean)
    return _find_zip_info(lookup, direct_cand)


# ---------------------------------------------------------------------------
# Pure-Python XLSX Reader
# ---------------------------------------------------------------------------

def _parse_xlsx_styles(zf, lookup, budget):
    info = _find_zip_info(lookup, "xl/styles.xml")
    if info is None:
        return []
    try:
        raw = _read_zip_member(zf, info, budget)
        root = _xml_fromstring(raw)
    except _UnsafeXmlError:
        raise
    except (OfficeProblem, ET.ParseError):
        return []
    custom_fmts = {}
    for elem in root.iter():
        if _local(elem.tag) == "numFmt":
            fid = _safe_int(elem.attrib.get("numFmtId", ""))
            if fid is None:
                continue
            code = elem.attrib.get("formatCode", "")
            custom_fmts[fid] = code
    xf_kinds = []
    cell_xfs = None
    for child in root:
        if _local(child.tag) == "cellXfs":
            cell_xfs = child
            break
    if cell_xfs is not None:
        for xf in cell_xfs:
            if _local(xf.tag) != "xf":
                continue
            fid = _safe_int(xf.attrib.get("numFmtId", "0"), 0)
            xf_kinds.append(_classify_excel_numfmt(fid, custom_fmts))
    return xf_kinds


def _stream_xlsx_shared_strings(zf, lookup, budget):
    info = _find_zip_info(lookup, "xl/sharedStrings.xml")
    if info is None:
        return []
    sst = []
    cur_parts = []
    in_si = False
    rph_depth = 0
    try:
        with zf.open(info, "r") as raw_fh:
            stream = _BoundedZipStream(raw_fh, budget, MAX_EXPANDED_BYTES, MAX_EXPANDED_BYTES)
            root_ref = None
            for event, elem in _xml_iterparse(stream, events=("start", "end")):
                if root_ref is None and event == "start":
                    root_ref = elem
                    continue
                lname = _local(elem.tag)
                if event == "start":
                    if lname == "si":
                        in_si = True
                        cur_parts = []
                        rph_depth = 0
                    elif lname == "rPh" and in_si:
                        rph_depth += 1
                else:
                    if lname == "rPh" and in_si and rph_depth > 0:
                        rph_depth -= 1
                    elif lname == "t" and in_si and rph_depth == 0:
                        if elem.text:
                            cur_parts.append(elem.text)
                    elif lname == "si":
                        sst.append("".join(cur_parts))
                        cur_parts = []
                        in_si = False
                        elem.clear()
                        if root_ref is not None and len(root_ref) > 256:
                            root_ref.clear()
    except ET.ParseError as exc:
        raise OfficeProblem("This spreadsheet has malformed shared strings: {}".format(exc))
    return sst


def _parse_xlsx_number(raw_text, style_kind, date1904, max_cell_chars):
    text = (raw_text or "").strip()
    if not text:
        return None
    if style_kind is not None:
        try:
            serial = float(text)
        except ValueError:
            return _cell_value(text, max_cell_chars)
        return _excel_serial_to_str(serial, style_kind, date1904)
    if "." not in text and "e" not in text and "E" not in text:
        digits = text[1:] if text[0] in "+-" else text
        if len(digits) > 18:
            if digits.isascii() and digits.isdigit():
                return _cell_value(text, max_cell_chars)
        elif digits and digits.isascii() and digits.isdigit():
            return _cell_value(int(text), max_cell_chars)
    try:
        fval = float(text)
    except ValueError:
        return _cell_value(text, max_cell_chars)
    if math.isfinite(fval) and fval.is_integer() and abs(fval) <= JS_MAX_SAFE_INT and "." not in text:
        return int(fval)
    return _cell_value(fval, max_cell_chars)


def _extract_inline_str(c_elem):
    parts = []
    for is_el in c_elem:
        if _local(is_el.tag) != "is":
            continue
        def _walk(node):
            lname = _local(node.tag)
            if lname == "rPh":
                return
            if lname == "t" and node.text:
                parts.append(node.text)
                return
            for ch in node:
                _walk(ch)
        _walk(is_el)
    return "".join(parts)


def read_xlsx(
    source,
    sheet_index=0,
    max_rows=MAX_ROWS,
    max_cols=MAX_COLS,
    max_cell_chars=MAX_CELL_CHARS,
    max_output_chars=MAX_OUTPUT_CHARS,
):
    """Read an .xlsx spreadsheet in pure Python using streaming XML parsing."""
    source_path = Path(source)
    preflight_office_zip(source_path, required_xml="xl/workbook.xml")
    budget = [0]
    try:
        zf = zipfile.ZipFile(source_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise OfficeProblem("This spreadsheet archive is damaged or unreadable: {}".format(exc))

    with zf:
        lookup = _build_zip_lookup(zf)
        wb_info = _find_zip_info(lookup, "xl/workbook.xml")
        if wb_info is None:
            raise OfficeProblem("This spreadsheet has no workbook definition.")
        try:
            wb_root = _xml_fromstring(_read_zip_member(zf, wb_info, budget))
        except ET.ParseError as exc:
            raise OfficeProblem("This spreadsheet workbook is malformed: {}".format(exc))

        date1904 = False
        sheet_entries = []
        for elem in wb_root.iter():
            lname = _local(elem.tag)
            if lname == "workbookPr":
                d1904 = (elem.attrib.get("date1904") or "").strip().lower()
                if d1904 in ("1", "true"):
                    date1904 = True
            elif lname == "sheet":
                name = elem.attrib.get("name") or "Sheet {}".format(len(sheet_entries) + 1)
                rid = _attr_rel_id(elem, "id", "")
                sheet_entries.append((name, rid))

        if not sheet_entries:
            return {
                "sheets": [],
                "activeSheet": 0,
                "columns": [],
                "columnTypes": [],
                "rows": [],
                "totalRows": 0,
                "truncated": False,
                "colsTruncated": False,
            }

        sheets = [s[0] for s in sheet_entries]
        idx = min(max(0, int(sheet_index)), len(sheets) - 1)

        rel_map = {}
        rels_info = _find_zip_info(lookup, "xl/_rels/workbook.xml.rels")
        if rels_info is not None:
            try:
                rels_root = _xml_fromstring(_read_zip_member(zf, rels_info, budget))
                for rel in rels_root:
                    rid = rel.attrib.get("Id")
                    target = rel.attrib.get("Target", "")
                    if rid and target:
                        rel_map[rid] = target
            except _UnsafeXmlError:
                raise
            except (OfficeProblem, ET.ParseError):
                pass

        sel_rid = sheet_entries[idx][1]
        ws_info = None
        if sel_rid and sel_rid in rel_map:
            ws_info = _normalize_ooxml_target("xl", rel_map[sel_rid], lookup)
        if ws_info is None:
            ws_info = _find_zip_info(lookup, "xl/worksheets/sheet{}.xml".format(idx + 1))
        if ws_info is None:
            return {
                "sheets": sheets,
                "activeSheet": idx,
                "columns": [],
                "columnTypes": [],
                "rows": [],
                "totalRows": 0,
                "truncated": False,
                "colsTruncated": False,
            }

        xf_kinds = _parse_xlsx_styles(zf, lookup, budget)
        sst = _stream_xlsx_shared_strings(zf, lookup, budget)

        all_rows = []
        total_rows = 0
        rows_truncated = False
        cols_truncated = False
        char_budget = 0

        try:
            with zf.open(ws_info, "r") as raw_fh:
                stream = _BoundedZipStream(raw_fh, budget, MAX_EXPANDED_BYTES, MAX_EXPANDED_BYTES)
                sheet_data_el = None
                for event, elem in _xml_iterparse(stream, events=("start", "end")):
                    lname = _local(elem.tag)
                    if event == "start":
                        if lname == "sheetData":
                            sheet_data_el = elem
                        continue
                    if lname != "row":
                        continue

                    if rows_truncated:
                        # Fast scan remaining rows for accurate totalRows & colsTruncated
                        has_any = False
                        seq_col = 0
                        for c_el in elem:
                            if _local(c_el.tag) != "c":
                                continue
                            col_idx, _ = _parse_cell_ref(c_el.attrib.get("r", ""))
                            if col_idx is None:
                                col_idx = seq_col
                            seq_col = col_idx + 1
                            ctype = c_el.attrib.get("t", "")
                            non_empty = False
                            for sub in c_el:
                                sl = _local(sub.tag)
                                if sl == "v" and sub.text is not None and sub.text != "":
                                    non_empty = True
                                    break
                                if sl == "is" and ctype == "inlineStr":
                                    if _extract_inline_str(c_el) != "":
                                        non_empty = True
                                        break
                            if non_empty:
                                has_any = True
                                if col_idx >= max_cols:
                                    cols_truncated = True
                        if has_any:
                            total_rows += 1
                        elem.clear()
                        if sheet_data_el is not None and len(sheet_data_el) > 128:
                            sheet_data_el.clear()
                        continue

                    row_map = {}
                    max_seen_col = -1
                    seq_col = 0
                    for c_el in elem:
                        if _local(c_el.tag) != "c":
                            continue
                        col_idx, _ = _parse_cell_ref(c_el.attrib.get("r", ""))
                        if col_idx is None:
                            col_idx = seq_col
                        seq_col = col_idx + 1

                        ctype = c_el.attrib.get("t", "")
                        val = None
                        if ctype == "inlineStr":
                            s_val = _extract_inline_str(c_el)
                            if s_val != "":
                                val = _cell_value(s_val, max_cell_chars)
                        else:
                            v_text = None
                            for sub in c_el:
                                if _local(sub.tag) == "v":
                                    v_text = sub.text
                                    break
                            if v_text is not None and v_text != "":
                                if ctype == "s":
                                    s_idx = _safe_int(v_text)
                                    if s_idx is not None:
                                        if 0 <= s_idx < len(sst):
                                            val = _cell_value(sst[s_idx], max_cell_chars)
                                    else:
                                        val = _cell_value(v_text, max_cell_chars)
                                elif ctype == "b":
                                    val = _cell_value(v_text.strip().lower() in ("1", "true"), max_cell_chars)
                                elif ctype in ("str", "e", "d"):
                                    val = _cell_value(v_text, max_cell_chars)
                                else:
                                    s_attr = c_el.attrib.get("s", "")
                                    style_kind = None
                                    if s_attr:
                                        xf_i = _safe_int(s_attr)
                                        if xf_i is not None and 0 <= xf_i < len(xf_kinds):
                                            style_kind = xf_kinds[xf_i]
                                    val = _parse_xlsx_number(v_text, style_kind, date1904, max_cell_chars)

                        if val is not None and val != "":
                            if col_idx >= max_cols:
                                cols_truncated = True
                            else:
                                row_map[col_idx] = val
                                if col_idx > max_seen_col:
                                    max_seen_col = col_idx

                    elem.clear()
                    if sheet_data_el is not None and len(sheet_data_el) > 128:
                        sheet_data_el.clear()

                    if max_seen_col < 0:
                        continue

                    vals = [row_map.get(ci) for ci in range(max_seen_col + 1)]
                    while vals and (vals[-1] is None or vals[-1] == ""):
                        vals.pop()
                    if not vals:
                        continue

                    total_rows += 1
                    if len(all_rows) <= max_rows:
                        row_chars = sum(len(str(v)) for v in vals if v is not None)
                        if all_rows and char_budget + row_chars > max_output_chars:
                            rows_truncated = True
                        else:
                            char_budget += row_chars
                            all_rows.append(vals)
                    else:
                        rows_truncated = True
        except ET.ParseError as exc:
            raise OfficeProblem("This worksheet XML is malformed: {}".format(exc))

    if not all_rows:
        return {
            "sheets": sheets,
            "activeSheet": idx,
            "columns": [],
            "columnTypes": [],
            "rows": [],
            "totalRows": 0,
            "truncated": cols_truncated,
            "colsTruncated": cols_truncated,
        }

    width = min(max_cols, max(1, max(len(r) for r in all_rows)))
    head = all_rows[0]
    columns = [
        str(head[i]).strip() if i < len(head) and head[i] not in (None, "") else "Col {}".format(i + 1)
        for i in range(width)
    ]
    body = [r + [None] * (width - len(r)) for r in all_rows[1:max_rows + 1]]
    data_total = max(len(body), total_rows - 1)
    return {
        "sheets": sheets,
        "activeSheet": idx,
        "columns": columns,
        "columnTypes": [""] * width,
        "rows": body,
        "totalRows": data_total,
        "truncated": rows_truncated or cols_truncated or data_total > len(body),
        "colsTruncated": cols_truncated,
    }


# ---------------------------------------------------------------------------
# Pure-Python MS-CFB (OLE2 Compound File Binary) Reader
# ---------------------------------------------------------------------------

_OLE2_MAGIC = b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"
_OLE2_MAXREGSECT = 0xFFFFFFFA
_OLE2_ENDOFCHAIN = 0xFFFFFFFE
_OLE2_FREESECT = 0xFFFFFFFF


def _ole2_read_sector(fh, sector_id, sector_size, file_size):
    offset = (sector_id + 1) * sector_size
    if offset < 0 or offset >= file_size:
        raise OfficeProblem("This Office compound file has an out-of-bounds sector reference.")
    fh.seek(offset)
    data = fh.read(sector_size)
    if len(data) < sector_size:
        data = data + b"\x00" * (sector_size - len(data))
    return data


def _ole2_read_fat_chain(fh, start_sector, fat, sector_size, file_size, max_bytes, target_size=None):
    chunks = []
    visited = set()
    sid = start_sector
    total = 0
    limit = min(max_bytes, target_size) if target_size is not None else max_bytes
    while sid <= _OLE2_MAXREGSECT:
        if sid in visited:
            raise OfficeProblem("This Office compound file contains a cyclic sector chain.")
        if sid >= len(fat):
            break
        visited.add(sid)
        sec = _ole2_read_sector(fh, sid, sector_size, file_size)
        chunks.append(sec)
        total += len(sec)
        if target_size is not None and total >= target_size:
            break
        if total > limit + sector_size:
            raise OfficeProblem("This Office stream exceeds the 64 MiB preview budget.")
        sid = fat[sid]
    out = b"".join(chunks)
    if target_size is not None:
        return out[:target_size]
    if len(out) > max_bytes:
        raise OfficeProblem("This Office stream exceeds the 64 MiB preview budget.")
    return out


def _ole2_read_minifat_chain(mini_stream, start_sector, minifat, mini_sector_size, target_size):
    chunks = []
    visited = set()
    sid = start_sector
    total = 0
    while sid <= _OLE2_MAXREGSECT:
        if sid in visited:
            raise OfficeProblem("This Office compound file contains a cyclic mini-sector chain.")
        if sid >= len(minifat):
            break
        visited.add(sid)
        off = sid * mini_sector_size
        if off >= len(mini_stream):
            break
        sec = mini_stream[off:off + mini_sector_size]
        chunks.append(sec)
        total += len(sec)
        if total >= target_size:
            break
        sid = minifat[sid]
    return b"".join(chunks)[:target_size]


def read_ole2_stream(source, stream_names, max_stream_bytes=MAX_EXPANDED_BYTES):
    """Extract the first matching named stream from an MS-CFB (OLE2) binary file."""
    if isinstance(stream_names, str):
        candidates = (stream_names,)
    else:
        candidates = tuple(stream_names)
    if not candidates:
        raise OfficeProblem("No OLE2 stream name requested.")

    source_path = Path(source)
    try:
        file_size = source_path.stat().st_size
    except OSError as exc:
        raise OfficeProblem("Could not open this Office file: {}".format(exc))
    if file_size < 512:
        raise OfficeProblem("This Office binary file is truncated or invalid.")

    try:
        with source_path.open("rb") as fh:
            hdr = fh.read(512)
            if len(hdr) < 512 or hdr[:8] != _OLE2_MAGIC:
                raise OfficeProblem("This file is not a valid legacy Office compound document.")
            _minor_ver, major_ver, byte_order, sector_shift, mini_sector_shift = struct.unpack_from("<HHHHH", hdr, 24)
            if byte_order != 0xFFFE:
                raise OfficeProblem("Unsupported OLE2 byte order.")
            if not (7 <= sector_shift <= 16) or not (4 <= mini_sector_shift <= sector_shift):
                raise OfficeProblem("Invalid OLE2 sector shift values.")
            sector_size = 1 << sector_shift
            mini_sector_size = 1 << mini_sector_shift

            (
                num_fat_sectors,
                first_dir_sector,
                _tx_sig,
                mini_stream_cutoff,
                first_minifat_sector,
                num_minifat_sectors,
                first_difat_sector,
                num_difat_sectors,
            ) = struct.unpack_from("<IIIIIIII", hdr, 44)

            max_possible_sectors = max(1, (file_size // sector_size) + 2)
            if num_fat_sectors > max_possible_sectors or num_difat_sectors > max_possible_sectors:
                raise OfficeProblem("This Office compound file has invalid FAT sector counts.")

            # Build DIFAT list: 109 entries in header + continuation sectors
            difat = [s for s in struct.unpack_from("<109I", hdr, 76) if s <= _OLE2_MAXREGSECT]
            cur_difat = first_difat_sector
            difat_visited = set()
            entries_per_difat = (sector_size // 4) - 1
            while cur_difat <= _OLE2_MAXREGSECT and len(difat_visited) < max(num_difat_sectors, 1) + 1:
                if cur_difat in difat_visited:
                    raise OfficeProblem("This Office compound file contains a cyclic DIFAT chain.")
                difat_visited.add(cur_difat)
                sec = _ole2_read_sector(fh, cur_difat, sector_size, file_size)
                vals = struct.unpack("<{}I".format(sector_size // 4), sec)
                for s in vals[:entries_per_difat]:
                    if s <= _OLE2_MAXREGSECT:
                        difat.append(s)
                cur_difat = vals[entries_per_difat]
                if len(difat) > max_possible_sectors:
                    raise OfficeProblem("This Office compound file has an oversized DIFAT table.")

            if num_fat_sectors > 0:
                difat = difat[:num_fat_sectors]
            if not difat:
                raise OfficeProblem("This Office compound file has an empty FAT.")

            # Read FAT sectors
            fat = []
            ints_per_sec = sector_size // 4
            fat_fmt = "<{}I".format(ints_per_sec)
            for fat_sid in difat:
                sec = _ole2_read_sector(fh, fat_sid, sector_size, file_size)
                fat.extend(struct.unpack(fat_fmt, sec))

            # Read Directory entries
            dir_bytes = _ole2_read_fat_chain(
                fh, first_dir_sector, fat, sector_size, file_size, min(16 * 1024 * 1024, max_stream_bytes)
            )
            entries = []
            for off in range(0, len(dir_bytes) - 127, 128):
                name_len = struct.unpack_from("<H", dir_bytes, off + 64)[0]
                obj_type = dir_bytes[off + 66]
                start_sec = struct.unpack_from("<I", dir_bytes, off + 116)[0]
                raw_size = struct.unpack_from("<Q", dir_bytes, off + 120)[0]
                if major_ver == 3:
                    raw_size &= 0xFFFFFFFF
                if obj_type == 0:
                    continue
                nbytes = max(0, min(64, name_len - 2)) if name_len >= 2 else 0
                name = dir_bytes[off:off + nbytes].decode("utf-16-le", errors="replace").rstrip("\x00")
                entries.append((name, obj_type, start_sec, raw_size))

            root_entry = None
            by_lower = {}
            for name, obj_type, start_sec, raw_size in entries:
                if obj_type == 5 and root_entry is None:
                    root_entry = (name, obj_type, start_sec, raw_size)
                elif obj_type == 2:
                    low = name.lower()
                    if low not in by_lower:
                        by_lower[low] = (name, obj_type, start_sec, raw_size)

            target = None
            for cand in candidates:
                hit = by_lower.get(cand.lower())
                if hit is not None:
                    target = hit
                    break
            if target is None:
                raise OfficeProblem("Required Office stream ({}) was not found.".format("/".join(candidates)))

            _tname, _ttype, t_start, t_size = target
            if t_size > max_stream_bytes:
                raise OfficeProblem("This Office stream exceeds the 64 MiB preview budget.")
            if t_size == 0:
                return b""

            if t_size < mini_stream_cutoff and root_entry is not None and first_minifat_sector <= _OLE2_MAXREGSECT:
                _, _, root_start, root_size = root_entry
                if root_size > max_stream_bytes:
                    raise OfficeProblem("This Office mini-stream exceeds the 64 MiB preview budget.")
                minifat_bytes = _ole2_read_fat_chain(
                    fh,
                    first_minifat_sector,
                    fat,
                    sector_size,
                    file_size,
                    min(16 * 1024 * 1024, max_stream_bytes),
                    target_size=(num_minifat_sectors * sector_size) if num_minifat_sectors else None,
                )
                minifat = struct.unpack("<{}I".format(len(minifat_bytes) // 4), minifat_bytes[: (len(minifat_bytes) // 4) * 4])
                mini_stream = _ole2_read_fat_chain(
                    fh, root_start, fat, sector_size, file_size, max_stream_bytes, target_size=root_size
                )
                return _ole2_read_minifat_chain(mini_stream, t_start, minifat, mini_sector_size, t_size)

            return _ole2_read_fat_chain(
                fh, t_start, fat, sector_size, file_size, max_stream_bytes, target_size=t_size
            )
    except OfficeProblem:
        raise
    except (OSError, struct.error) as exc:
        raise OfficeProblem("Failed to parse legacy Office compound file: {}".format(exc))


# ---------------------------------------------------------------------------
# Pure-Python BIFF8 (.xls) Reader
# ---------------------------------------------------------------------------

def _biff_iter_records(data, start=0):
    pos = start
    end = len(data)
    while pos + 4 <= end:
        rec_id, rec_len = struct.unpack_from("<HH", data, pos)
        pos += 4
        if pos + rec_len > end:
            payload = data[pos:end]
            yield rec_id, payload, pos - 4
            break
        payload = data[pos:pos + rec_len]
        yield rec_id, payload, pos - 4
        pos += rec_len


def _biff8_decode_short_str(data, offset, biff8, encoding):
    if offset >= len(data):
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    cch = data[offset]
    offset += 1
    if not biff8:
        if offset + cch > len(data):
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        raw = data[offset:offset + cch]
        return raw.decode(encoding, errors="replace"), offset + len(raw)
    if offset >= len(data):
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    flags = data[offset]
    offset += 1
    high_byte = bool(flags & 0x01)
    nbytes = cch * 2 if high_byte else cch
    if offset + nbytes > len(data):
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    raw = data[offset:offset + nbytes]
    if high_byte:
        return raw.decode("utf-16-le", errors="replace"), offset + len(raw)
    return raw.decode("latin-1"), offset + len(raw)


def _biff8_decode_unicode_str(chunks, start_pos=0, biff8=True, encoding="cp1252"):
    """Decode a BIFF8 16-bit-length Unicode string across optional CONTINUE chunks."""
    chunk_idx = 0
    pos = start_pos

    def _ensure_chunk():
        nonlocal chunk_idx, pos
        while chunk_idx < len(chunks) and pos >= len(chunks[chunk_idx]):
            chunk_idx += 1
            pos = 0
        return chunk_idx < len(chunks)

    def _read_exact(n):
        nonlocal chunk_idx, pos
        if not _ensure_chunk():
            return b""
        cur = chunks[chunk_idx]
        if pos + n <= len(cur):
            out = cur[pos:pos + n]
            pos += n
            return out
        buf = bytearray()
        rem = n
        while rem > 0 and _ensure_chunk():
            cur = chunks[chunk_idx]
            take = min(rem, len(cur) - pos)
            buf.extend(cur[pos:pos + take])
            pos += take
            rem -= take
        return bytes(buf)

    hdr = _read_exact(2)
    if len(hdr) < 2:
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    cch = struct.unpack("<H", hdr)[0]
    if not biff8:
        raw = _read_exact(cch)
        if len(raw) < cch:
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        return raw.decode(encoding, errors="replace")

    flg = _read_exact(1)
    if not flg:
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    flags = flg[0]
    high_byte = bool(flags & 0x01)
    has_ext = bool(flags & 0x04)
    has_rich = bool(flags & 0x08)

    c_run = 0
    cb_ext = 0
    if has_rich:
        b_run = _read_exact(2)
        if len(b_run) < 2:
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        c_run = struct.unpack("<H", b_run)[0]
    if has_ext:
        b_ext = _read_exact(4)
        if len(b_ext) < 4:
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        cb_ext = struct.unpack("<I", b_ext)[0]

    utf16_buf = bytearray()
    rem_chars = cch
    while rem_chars > 0:
        if chunk_idx >= len(chunks):
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        cur = chunks[chunk_idx]
        if pos >= len(cur):
            chunk_idx += 1
            pos = 0
            if chunk_idx >= len(chunks):
                raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
            cur = chunks[chunk_idx]
            if not cur:
                continue
            # Mid-string CONTINUE starts with 1-byte grbit encoding flag
            high_byte = bool(cur[0] & 0x01)
            pos = 1
            if pos >= len(cur):
                continue
        bpc = 2 if high_byte else 1
        avail_bytes = len(cur) - pos
        avail = avail_bytes // bpc
        if avail <= 0:
            raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
        take = min(rem_chars, avail)
        raw = cur[pos:pos + take * bpc]
        pos += take * bpc
        if high_byte:
            utf16_buf.extend(raw)
        else:
            utf16_buf.extend(raw.decode("latin-1").encode("utf-16-le"))
        rem_chars -= take

    # Skip rich-text formatting runs & Asian phonetic blocks (no grbit byte on CONTINUE)
    skip = c_run * 4 + cb_ext
    while skip > 0 and chunk_idx < len(chunks):
        cur = chunks[chunk_idx]
        if pos >= len(cur):
            chunk_idx += 1
            pos = 0
            continue
        take = min(skip, len(cur) - pos)
        pos += take
        skip -= take

    if len(utf16_buf) != cch * 2:
        raise OfficeProblem("This legacy Excel workbook contains a truncated string record.")
    return utf16_buf.decode("utf-16-le", errors="replace")


def _biff8_parse_sst(chunks):
    """Parse BIFF8 SST + CONTINUE chunks handling mid-string encoding flips, surrogate pairs, rich runs & phonetics."""
    if not chunks or len(chunks[0]) < 8:
        return []
    _cst_total, cst_unique = struct.unpack_from("<II", chunks[0], 0)
    if cst_unique > 5_000_000:
        raise OfficeProblem("This spreadsheet shared string table exceeds preview limits.")

    sst = []
    chunk_idx = 0
    pos = 8
    total_chars = 0

    def _advance_header():
        nonlocal chunk_idx, pos
        while chunk_idx < len(chunks) and pos >= len(chunks[chunk_idx]):
            chunk_idx += 1
            pos = 0
        return chunk_idx < len(chunks)

    def _read_hdr_bytes(n):
        nonlocal chunk_idx, pos
        if not _advance_header():
            return b""
        cur = chunks[chunk_idx]
        if pos + n <= len(cur):
            out = cur[pos:pos + n]
            pos += n
            return out
        buf = bytearray()
        rem = n
        while rem > 0 and _advance_header():
            cur = chunks[chunk_idx]
            take = min(rem, len(cur) - pos)
            buf.extend(cur[pos:pos + take])
            pos += take
            rem -= take
        return bytes(buf)

    for _ in range(cst_unique):
        hdr = _read_hdr_bytes(3)
        if not hdr:
            break
        if len(hdr) < 3:
            raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
        cch = struct.unpack_from("<H", hdr, 0)[0]
        flags = hdr[2]
        high_byte = bool(flags & 0x01)
        has_ext = bool(flags & 0x04)
        has_rich = bool(flags & 0x08)

        if total_chars + cch > MAX_EXPANDED_BYTES:
            raise OfficeProblem("This spreadsheet shared string table exceeds the 64 MiB preview budget.")

        c_run = 0
        cb_ext = 0
        if has_rich:
            b_run = _read_hdr_bytes(2)
            if len(b_run) < 2:
                raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
            c_run = struct.unpack("<H", b_run)[0]
        if has_ext:
            b_ext = _read_hdr_bytes(4)
            if len(b_ext) < 4:
                raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
            cb_ext = struct.unpack("<I", b_ext)[0]

        utf16_buf = bytearray()
        rem_chars = cch
        while rem_chars > 0:
            if chunk_idx >= len(chunks):
                raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
            cur = chunks[chunk_idx]
            if pos >= len(cur):
                chunk_idx += 1
                pos = 0
                if chunk_idx >= len(chunks):
                    raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
                cur = chunks[chunk_idx]
                if not cur:
                    continue
                # BIFF8 CONTINUE mid-string grbit byte flips UTF-16LE / Latin-1 encoding
                high_byte = bool(cur[0] & 0x01)
                pos = 1
                if pos >= len(cur):
                    continue
            bpc = 2 if high_byte else 1
            avail_bytes = len(cur) - pos
            avail = avail_bytes // bpc
            if avail <= 0:
                raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
            take = min(rem_chars, avail)
            raw = cur[pos:pos + take * bpc]
            pos += take * bpc
            if high_byte:
                utf16_buf.extend(raw)
            else:
                utf16_buf.extend(raw.decode("latin-1").encode("utf-16-le"))
            rem_chars -= take

        # Skip rich-text formatting runs (4 bytes each) & Asian phonetic extension bytes
        skip = c_run * 4 + cb_ext
        while skip > 0 and chunk_idx < len(chunks):
            cur = chunks[chunk_idx]
            if pos >= len(cur):
                chunk_idx += 1
                pos = 0
                continue
            take = min(skip, len(cur) - pos)
            pos += take
            skip -= take
        if skip > 0:
            raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")

        if len(utf16_buf) != cch * 2:
            raise OfficeProblem("This legacy Excel workbook contains a truncated shared string.")
        s = utf16_buf.decode("utf-16-le", errors="replace")
        total_chars += len(s)
        if total_chars > MAX_EXPANDED_BYTES:
            raise OfficeProblem("This spreadsheet shared string table exceeds the 64 MiB preview budget.")
        sst.append(s)

    return sst


def _biff_decode_rk(rk_u32):
    div100 = bool(rk_u32 & 0x01)
    is_int = bool(rk_u32 & 0x02)
    if is_int:
        signed_val = struct.unpack("<i", struct.pack("<I", rk_u32))[0] >> 2
        if div100:
            val = signed_val / 100.0
            if val.is_integer():
                return int(val)
            return val
        return signed_val
    hi = rk_u32 & 0xFFFFFFFC
    fval = struct.unpack("<d", struct.pack("<II", 0, hi))[0]
    if div100:
        fval = fval / 100.0
    if math.isfinite(fval) and fval.is_integer() and abs(fval) <= JS_MAX_SAFE_INT:
        return int(fval)
    return fval


def _biff_format_num(val, xf_idx, xf_kinds, date1904, max_cell_chars):
    style_kind = xf_kinds[xf_idx] if 0 <= xf_idx < len(xf_kinds) else None
    if style_kind is not None:
        return _excel_serial_to_str(val, style_kind, date1904)
    if isinstance(val, float) and math.isfinite(val) and val.is_integer() and abs(val) <= JS_MAX_SAFE_INT:
        return int(val)
    return _cell_value(val, max_cell_chars)


def read_xls(
    source,
    sheet_index=0,
    max_rows=MAX_ROWS,
    max_cols=MAX_COLS,
    max_cell_chars=MAX_CELL_CHARS,
    max_output_chars=MAX_OUTPUT_CHARS,
):
    """Read a legacy BIFF8/BIFF5 .xls spreadsheet in pure Python."""
    stream = read_ole2_stream(source, ("Workbook", "Book"), max_stream_bytes=MAX_EXPANDED_BYTES)
    if len(stream) < 8:
        raise OfficeProblem("This legacy Excel workbook is empty or damaged.")

    records = list(_biff_iter_records(stream, 0))
    if not records:
        raise OfficeProblem("This legacy Excel workbook has no readable records.")

    biff8 = True
    date1904 = False
    encoding = "cp1252"
    custom_fmts = {}
    xf_num_fmts = []
    boundsheets = []
    sst = []

    # Parse Workbook Globals substream (first BOF .. EOF)
    i = 0
    n_rec = len(records)
    while i < n_rec:
        rec_id, payload, _off = records[i]
        if rec_id == 0x0809:  # BOF
            if len(payload) >= 4:
                ver, _stype = struct.unpack_from("<HH", payload, 0)
                biff8 = (ver >= 0x0600)
        elif rec_id == 0x002F:  # FILEPASS
            raise OfficeProblem("Encrypted Excel workbooks cannot be previewed.")
        elif rec_id == 0x0022:  # DATEMODE
            if len(payload) >= 2:
                date1904 = struct.unpack_from("<H", payload, 0)[0] == 1
        elif rec_id == 0x0042:  # CODEPAGE
            if len(payload) >= 2:
                cp = struct.unpack_from("<H", payload, 0)[0]
                encoding = _BIFF_CODEPAGES.get(cp, "cp1252")
        elif rec_id == 0x041E:  # FORMAT
            if len(payload) >= 4:
                fmt_id = struct.unpack_from("<H", payload, 0)[0]
                fmt_chunks = [payload]
                j = i + 1
                while j < n_rec and records[j][0] == 0x003C:
                    fmt_chunks.append(records[j][1])
                    j += 1
                if biff8:
                    fmt_str = _biff8_decode_unicode_str(fmt_chunks, start_pos=2, biff8=True, encoding=encoding)
                else:
                    fmt_str, _ = _biff8_decode_short_str(payload, 2, False, encoding)
                custom_fmts[fmt_id] = fmt_str
                i = j - 1
        elif rec_id == 0x00E0:  # XF
            if len(payload) >= 4:
                num_fmt_id = struct.unpack_from("<H", payload, 2)[0]
                xf_num_fmts.append(num_fmt_id)
        elif rec_id == 0x0085:  # BOUNDSHEET
            if len(payload) >= 8:
                bof_off, _vis, sheet_type = struct.unpack_from("<IBB", payload, 0)
                name, _ = _biff8_decode_short_str(payload, 6, biff8, encoding)
                boundsheets.append((name or "Sheet {}".format(len(boundsheets) + 1), bof_off, sheet_type))
        elif rec_id == 0x00FC:  # SST
            sst_chunks = [payload]
            j = i + 1
            while j < n_rec and records[j][0] == 0x003C:  # CONTINUE
                sst_chunks.append(records[j][1])
                j += 1
            sst = _biff8_parse_sst(sst_chunks)
            i = j - 1
        elif rec_id == 0x000A:  # EOF (end of workbook globals)
            break
        i += 1

    worksheets = [b for b in boundsheets if b[2] == 0] or boundsheets
    if not worksheets:
        return {
            "sheets": [],
            "activeSheet": 0,
            "columns": [],
            "columnTypes": [],
            "rows": [],
            "totalRows": 0,
            "truncated": False,
            "colsTruncated": False,
        }

    xf_kinds = [_classify_excel_numfmt(fid, custom_fmts) for fid in xf_num_fmts]
    sheets = [w[0] for w in worksheets]
    idx = min(max(0, int(sheet_index)), len(sheets) - 1)
    ws_bof_off = worksheets[idx][1]

    # Parse selected worksheet substream starting at ws_bof_off
    ws_records = list(_biff_iter_records(stream, ws_bof_off))
    rows_by_idx = {}
    overflow_rows = set()
    cols_truncated = False
    max_kept_row = -1
    depth = 0
    pending_formula = None

    def _put_cell(r, c, val):
        nonlocal cols_truncated, max_kept_row
        if val is None or val == "":
            return
        if c >= max_cols:
            cols_truncated = True
            if r not in rows_by_idx:
                if len(rows_by_idx) > max_rows + 2:
                    overflow_rows.add(r)
            return
        if r in rows_by_idx:
            rows_by_idx[r][c] = val
            return
        if len(rows_by_idx) <= max_rows + 2 or r < max_kept_row:
            rows_by_idx[r] = {c: val}
            if r > max_kept_row:
                max_kept_row = r
        else:
            overflow_rows.add(r)

    wi = 0
    n_ws = len(ws_records)
    while wi < n_ws:
        rec_id, payload, _off = ws_records[wi]
        if rec_id == 0x0809:  # BOF
            depth += 1
            wi += 1
            continue
        if rec_id == 0x000A:  # EOF
            depth -= 1
            if depth <= 0:
                break
            wi += 1
            continue
        if depth > 1:
            wi += 1
            continue

        if rec_id == 0x00FD and len(payload) >= 10:  # LABELSST
            row, col, _xf, sst_idx = struct.unpack_from("<HHHI", payload, 0)
            if 0 <= sst_idx < len(sst):
                _put_cell(row, col, _cell_value(sst[sst_idx], max_cell_chars))
            pending_formula = None
        elif rec_id in (0x0204, 0x00D6) and len(payload) >= 8:  # LABEL / RSTRING
            row, col, _xf = struct.unpack_from("<HHH", payload, 0)
            str_chunks = [payload]
            j = wi + 1
            while j < n_ws and ws_records[j][0] == 0x003C:
                str_chunks.append(ws_records[j][1])
                j += 1
            text = _biff8_decode_unicode_str(str_chunks, start_pos=6, biff8=biff8, encoding=encoding)
            _put_cell(row, col, _cell_value(text, max_cell_chars))
            wi = j - 1
            pending_formula = None
        elif rec_id == 0x0203 and len(payload) >= 14:  # NUMBER
            row, col, xf, fval = struct.unpack_from("<HHHd", payload, 0)
            _put_cell(row, col, _biff_format_num(fval, xf, xf_kinds, date1904, max_cell_chars))
            pending_formula = None
        elif rec_id == 0x027E and len(payload) >= 10:  # RK
            row, col, xf, rk = struct.unpack_from("<HHHI", payload, 0)
            val = _biff_decode_rk(rk)
            _put_cell(row, col, _biff_format_num(val, xf, xf_kinds, date1904, max_cell_chars))
            pending_formula = None
        elif rec_id == 0x00BD and len(payload) >= 12:  # MULRK
            row, col_first = struct.unpack_from("<HH", payload, 0)
            col_last = struct.unpack_from("<H", payload, len(payload) - 2)[0]
            pos = 4
            for col in range(col_first, col_last + 1):
                if pos + 6 > len(payload) - 2:
                    break
                xf, rk = struct.unpack_from("<HI", payload, pos)
                pos += 6
                val = _biff_decode_rk(rk)
                _put_cell(row, col, _biff_format_num(val, xf, xf_kinds, date1904, max_cell_chars))
            pending_formula = None
        elif rec_id == 0x0205 and len(payload) >= 8:  # BOOLERR
            row, col, _xf, bval, is_err = struct.unpack_from("<HHHBB", payload, 0)
            if is_err:
                _put_cell(row, col, _BIFF_ERRORS.get(bval, "#ERR!"))
            else:
                _put_cell(row, col, _cell_value(bool(bval), max_cell_chars))
            pending_formula = None
        elif rec_id == 0x0006 and len(payload) >= 14:  # FORMULA
            row, col, xf = struct.unpack_from("<HHH", payload, 0)
            pending_formula = None
            if payload[12] == 0xFF and payload[13] == 0xFF:
                ftype = payload[6]
                if ftype == 0x00:
                    pending_formula = (row, col)
                elif ftype == 0x01:
                    _put_cell(row, col, _cell_value(bool(payload[8]), max_cell_chars))
                elif ftype == 0x02:
                    _put_cell(row, col, _BIFF_ERRORS.get(payload[8], "#ERR!"))
                elif ftype == 0x03:
                    pass
            else:
                fval = struct.unpack_from("<d", payload, 6)[0]
                _put_cell(row, col, _biff_format_num(fval, xf, xf_kinds, date1904, max_cell_chars))
        elif rec_id == 0x0207 and pending_formula is not None:  # STRING (cached formula string)
            str_chunks = [payload]
            j = wi + 1
            while j < n_ws and ws_records[j][0] == 0x003C:
                str_chunks.append(ws_records[j][1])
                j += 1
            text = _biff8_decode_unicode_str(str_chunks, start_pos=0, biff8=biff8, encoding=encoding)
            _put_cell(pending_formula[0], pending_formula[1], _cell_value(text, max_cell_chars))
            pending_formula = None
            wi = j - 1
        elif rec_id not in (0x04BC, 0x0221, 0x0236):  # keep pending across SHRFMLA/ARRAY/TABLE
            pending_formula = None
        wi += 1

    sorted_keys = sorted(rows_by_idx.keys())
    all_rows = []
    char_budget = 0
    rows_truncated = False
    for rkey in sorted_keys:
        rmap = rows_by_idx[rkey]
        if not rmap:
            continue
        rmax = max(rmap.keys())
        vals = [rmap.get(ci) for ci in range(rmax + 1)]
        while vals and (vals[-1] is None or vals[-1] == ""):
            vals.pop()
        if not vals:
            continue
        if len(all_rows) <= max_rows:
            row_chars = sum(len(str(v)) for v in vals if v is not None)
            if all_rows and char_budget + row_chars > max_output_chars:
                rows_truncated = True
                break
            char_budget += row_chars
            all_rows.append(vals)
        else:
            rows_truncated = True
            break

    total_nonempty = len(sorted_keys) + len(overflow_rows)
    if overflow_rows:
        rows_truncated = True

    if not all_rows:
        return {
            "sheets": sheets,
            "activeSheet": idx,
            "columns": [],
            "columnTypes": [],
            "rows": [],
            "totalRows": 0,
            "truncated": cols_truncated,
            "colsTruncated": cols_truncated,
        }

    width = min(max_cols, max(1, max(len(r) for r in all_rows)))
    head = all_rows[0]
    columns = [
        str(head[i]).strip() if i < len(head) and head[i] not in (None, "") else "Col {}".format(i + 1)
        for i in range(width)
    ]
    body = [r + [None] * (width - len(r)) for r in all_rows[1:max_rows + 1]]
    data_total = max(len(body), total_nonempty - 1)
    return {
        "sheets": sheets,
        "activeSheet": idx,
        "columns": columns,
        "columnTypes": [""] * width,
        "rows": body,
        "totalRows": data_total,
        "truncated": rows_truncated or cols_truncated or data_total > len(body),
        "colsTruncated": cols_truncated,
    }


# ---------------------------------------------------------------------------
# Inline Markdown formatting helpers (DOCX, ODT, HTML)
# ---------------------------------------------------------------------------

_MD_ESCAPE_RE = re.compile(r"([\\*_[\]<>`~])")
_MD_LEAD_HASH_RE = re.compile(r"^(\s*)(#{1,6})(?=\s|$)")
_MD_LEAD_LIST_RE = re.compile(r"^(\s*)([-+])(?=\s|-*$)")
_MD_LEAD_OLIST_RE = re.compile(r"^(\s*\d+)\.(\s)")


def _escape_md_text(text):
    if not text:
        return ""
    return _MD_ESCAPE_RE.sub(r"\\\1", text)


def _escape_md_para(text):
    if not text:
        return ""
    out = []
    for ln in text.split("\n"):
        ln = _MD_LEAD_HASH_RE.sub(r"\1\\\2", ln)
        ln = _MD_LEAD_LIST_RE.sub(r"\1\\\2", ln)
        ln = _MD_LEAD_OLIST_RE.sub(r"\1\\.\2", ln)
        out.append(ln)
    return "\n".join(out)


def _cleanup_files(paths):
    for p in paths:
        try:
            p.unlink()
        except OSError:
            pass
    paths.clear()


def _ensure_session_alive(sdir, is_retired_fn, created_files):
    if sdir is None:
        return
    if (is_retired_fn is not None and is_retired_fn()) or not sdir.is_dir():
        _cleanup_files(created_files)
        raise OfficeProblem("This preview session is no longer available.")


def _write_session_image(sdir, prefix, read_tok, img_idx, ext, raw_img, created_files, is_retired_fn):
    _ensure_session_alive(sdir, is_retired_fn, created_files)
    try:
        fd, tmp_name = tempfile.mkstemp(
            prefix="doc-{}-{}-".format(read_tok, img_idx),
            suffix=ext,
            dir=sdir,
        )
    except OSError:
        _cleanup_files(created_files)
        raise OfficeProblem("This preview session is no longer available.")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as out_fh:
            out_fh.write(raw_img)
    except OSError:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        _cleanup_files(created_files)
        raise OfficeProblem("This preview session is no longer available.")
    created_files.append(tmp_path)
    _ensure_session_alive(sdir, is_retired_fn, created_files)
    return "{}/{}".format(prefix, tmp_path.name) if prefix else tmp_path.name


def _wrap_md_run(text, bold=False, italic=False, strike=False, code=False):
    if not text:
        return ""
    if not (bold or italic or strike or code):
        return _escape_md_text(text)
    # Preserve outer whitespace outside emphasis markers so GFM parses cleanly
    lead_len = len(text) - len(text.lstrip(" \t"))
    trail_len = len(text) - len(text.rstrip(" \t"))
    if lead_len + trail_len >= len(text):
        return text
    lead = text[:lead_len]
    trail = text[len(text) - trail_len:] if trail_len else ""
    core = text[lead_len:len(text) - trail_len if trail_len else len(text)]
    if code:
        max_ticks = 0
        for m in re.finditer(r"`+", core):
            if len(m.group(0)) > max_ticks:
                max_ticks = len(m.group(0))
        ticks = "`" * (max_ticks + 1)
        pad = " " if core.startswith("`") or core.endswith("`") else ""
        res = "{}{}{}{}{}".format(ticks, pad, core, pad, ticks)
        return lead + res + trail
    res = _escape_md_text(core)
    if strike:
        res = "~~{}~~".format(res)
    if bold and italic:
        res = "***{}***".format(res)
    elif bold:
        res = "**{}**".format(res)
    elif italic:
        res = "*{}*".format(res)
    return lead + res + trail


def _merge_styled_runs(runs):
    """Merge adjacent (text, bold, italic, strike, code) runs with identical style."""
    merged = []
    for text, b, it, st, cd in runs:
        if not text:
            continue
        style = (bool(b), bool(it), bool(st), bool(cd))
        if merged and merged[-1][1] == style:
            merged[-1] = (merged[-1][0] + text, style)
        else:
            merged.append((text, style))
    out = []
    for text, (b, it, st, cd) in merged:
        out.append(_wrap_md_run(text, bold=b, italic=it, strike=st, code=cd))
    return "".join(out)


def _format_gfm_table(rows):
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    if width <= 0:
        return ""
    norm = [r + [""] * (width - len(r)) for r in rows]
    lines = [
        "| " + " | ".join(norm[0]) + " |",
        "| " + " | ".join(["---"] * width) + " |",
    ]
    for r in norm[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


def _escape_table_cell(text):
    cleaned = " ".join((text or "").replace("\r", " ").replace("\n", " ").split())
    return cleaned.replace("|", "\\|")


def _join_md_blocks(blocks):
    """Join block tuples (kind, text) keeping consecutive list items tight."""
_QUOTE_STYLE_TOKENS = ("quote", "quotat", "block text", "blocktext", "citation", "epigraph")
_CODE_STYLE_TOKENS = (
    "code", "preformat", "source", "verbatim", "macro", "listing",
    "console", "monospace", "teletype", "terminal",
)


def _normalize_style_token(name):
    return re.sub(r"[_\-\s]+", " ", (name or "").replace("_20_", " ")).strip().lower()


def _style_matches_tokens(norm_text, tokens):
    if not norm_text:
        return False
    compact = norm_text.replace(" ", "")
    for tok in tokens:
        if tok in norm_text or tok.replace(" ", "") in compact:
            return True
    return False


def _format_fenced_code_block(code_lines):
    # Strip leading/trailing completely empty lines inside a coalesced code block
    while code_lines and not code_lines[0].strip():
        code_lines.pop(0)
    while code_lines and not code_lines[-1].strip():
        code_lines.pop()
    if not code_lines:
        return ""
    body = "\n".join(code_lines)
    fence_len = 3
    for m in re.finditer(r"`{3,}", body):
        fence_len = max(fence_len, len(m.group(0)) + 1)
    fence = "`" * fence_len
    return "{}\n{}\n{}".format(fence, body, fence)


def _join_md_blocks(blocks):
    # First normalize/promote adjacent unnamed monospace paragraphs ("mono_para")
    # and coalesce consecutive "code" paragraphs into a single fenced code block.
    normalized = []
    i = 0
    n = len(blocks)
    while i < n:
        item = blocks[i]
        kind = item[0]
        if kind == "mono_para":
            j = i
            while j < n and blocks[j][0] in ("mono_para", "code", "code_blank"):
                j += 1
            non_blank_mono = sum(1 for k in range(i, j) if blocks[k][0] in ("mono_para", "code"))
            if non_blank_mono >= 2:
                for k in range(i, j):
                    if blocks[k][0] == "mono_para":
                        normalized.append(("code", blocks[k][1]))
                    else:
                        normalized.append(blocks[k])
            else:
                # Single isolated unnamed monospace paragraph -> keep inline prose rendering
                normalized.append(("para", item[2]))
            i = j
            continue
        normalized.append(item)
        i += 1

    merged = []
    code_buf = []

    def _flush_code():
        if code_buf:
            fenced = _format_fenced_code_block(list(code_buf))
            code_buf.clear()
            if fenced:
                merged.append(("code", fenced))

    for item in normalized:
        kind = item[0]
        text = item[1]
        if kind == "code":
            code_buf.append(text)
        elif kind == "code_blank":
            if code_buf:
                code_buf.append("")
        else:
            _flush_code()
            merged.append((kind, text))
    _flush_code()

    out = []
    prev_kind = None
    for kind, text in merged:
        if not text:
            continue
        if out:
            if kind == "list" and prev_kind == "list":
                out.append("\n")
            else:
                out.append("\n\n")
        out.append(text)
        prev_kind = kind
    return "".join(out)


# ---------------------------------------------------------------------------
# Pure-Python DOCX -> GFM Markdown Reader
# ---------------------------------------------------------------------------

_ORDERED_NUM_FMTS = {
    "decimal", "decimalzero", "lowerletter", "upperletter",
    "lowerroman", "upperroman", "ordinal", "cardinaltext", "ordinaltext",
}


def _w_flag_on(rpr, local_name):
    for ch in rpr:
        if _local(ch.tag) == local_name:
            val = _attr_local(ch, "val", "true").strip().lower()
            return val not in ("0", "false", "none")
    return False


def _parse_docx_numbering(zf, lookup, budget):
    info = _find_zip_info(lookup, "word/numbering.xml")
    if info is None:
        return {}
    try:
        root = _xml_fromstring(_read_zip_member(zf, info, budget))
    except _UnsafeXmlError:
        raise
    except (OfficeProblem, ET.ParseError):
        return {}
    abstract_map = {}
    for elem in root:
        if _local(elem.tag) == "abstractNum":
            aid = _attr_local(elem, "abstractNumId", "")
            lvls = {}
            for ch in elem:
                if _local(ch.tag) == "lvl":
                    ilvl = _attr_local(ch, "ilvl", "0")
                    nfmt = ""
                    for sub in ch:
                        if _local(sub.tag) == "numFmt":
                            nfmt = _attr_local(sub, "val", "").lower()
                    lvls[ilvl] = nfmt in _ORDERED_NUM_FMTS
            abstract_map[aid] = lvls
    num_map = {}
    for elem in root:
        if _local(elem.tag) == "num":
            nid = _attr_local(elem, "numId", "")
            aid = ""
            overrides = {}
            for ch in elem:
                cl = _local(ch.tag)
                if cl == "abstractNumId":
                    aid = _attr_local(ch, "val", "")
                elif cl == "lvlOverride":
                    ilvl = _attr_local(ch, "ilvl", "0")
                    for sub in ch.iter():
                        if _local(sub.tag) == "numFmt":
                            overrides[ilvl] = _attr_local(sub, "val", "").lower() in _ORDERED_NUM_FMTS
            base = dict(abstract_map.get(aid, {}))
            base.update(overrides)
            num_map[nid] = base
    return num_map


def _parse_docx_styles(zf, lookup, budget):
    info = _find_zip_info(lookup, "word/styles.xml")
    if info is None:
        return {}, {}
    try:
        root = _xml_fromstring(_read_zip_member(zf, info, budget))
    except _UnsafeXmlError:
        raise
    except (OfficeProblem, ET.ParseError):
        return {}, {}
    raw = {}
    for elem in root:
        if _local(elem.tag) == "style":
            sid = _attr_local(elem, "styleId", "")
            if not sid:
                continue
            name = ""
            based_on = ""
            is_mono = False
            for ch in elem:
                cl = _local(ch.tag)
                if cl == "name":
                    name = _attr_local(ch, "val", "")
                elif cl == "basedOn":
                    based_on = _attr_local(ch, "val", "")
                elif cl == "rPr":
                    for rch in ch:
                        if _local(rch.tag) == "rFonts":
                            for attr in ("ascii", "hAnsi", "cs"):
                                fname = _attr_local(rch, attr, "")
                                if fname and _MONO_FONT_RE.search(fname):
                                    is_mono = True
                                    break
            raw[sid] = {"name": name, "based_on": based_on, "is_mono": is_mono}

    names = {}
    meta = {}
    for sid, entry in raw.items():
        names[sid] = entry["name"] or sid
        is_quote = False
        is_code = False
        is_mono = False
        cur = sid
        seen = set()
        steps = 0
        while cur and cur not in seen and steps < 16:
            seen.add(cur)
            steps += 1
            st = raw.get(cur)
            candidates = [_normalize_style_token(cur)]
            if st:
                if st["name"]:
                    candidates.append(_normalize_style_token(st["name"]))
                if st["is_mono"]:
                    is_mono = True
            for cand in candidates:
                if _style_matches_tokens(cand, _QUOTE_STYLE_TOKENS):
                    is_quote = True
                if _style_matches_tokens(cand, _CODE_STYLE_TOKENS):
                    is_code = True
            cur = st["based_on"] if st else ""
        meta[sid] = {
            "name": entry["name"] or sid,
            "is_quote": is_quote,
            "is_code": is_code or is_mono,
            "is_mono": is_mono,
        }
    return names, meta


def read_docx(source, session_dir, asset_rel_prefix, max_doc_chars=MAX_DOC_CHARS, is_retired_fn=None):
    """Read a .docx document in pure Python and emit (gfm_markdown, assets_list)."""
    source_path = Path(source)
    preflight_office_zip(source_path, required_xml="word/document.xml")
    budget = [0]
    assets = []
    extracted_media = {}
    media_count = [0]
    created_files = []
    read_tok = secrets.token_hex(4)
    sdir = Path(session_dir) if session_dir is not None else None
    prefix = (asset_rel_prefix or "").rstrip("/")
    _ensure_session_alive(sdir, is_retired_fn, created_files)

    try:
        zf = zipfile.ZipFile(source_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise OfficeProblem("This Word document archive is damaged or unreadable: {}".format(exc))

    try:
        with zf:
            lookup = _build_zip_lookup(zf)
            rel_map = {}
            rels_info = _find_zip_info(lookup, "word/_rels/document.xml.rels")
            if rels_info is not None:
                try:
                    rels_root = _xml_fromstring(_read_zip_member(zf, rels_info, budget))
                    for rel in rels_root:
                        rid = rel.attrib.get("Id")
                        target = rel.attrib.get("Target", "")
                        tmode = rel.attrib.get("TargetMode", "")
                        rtype = rel.attrib.get("Type", "")
                        if rid and target:
                            rel_map[rid] = (target, tmode, rtype)
                except _UnsafeXmlError:
                    raise
                except (OfficeProblem, ET.ParseError):
                    pass

            num_map = _parse_docx_numbering(zf, lookup, budget)
            style_names, style_meta = _parse_docx_styles(zf, lookup, budget)

            def _extract_image_for_rid(rid):
                if not rid or rid not in rel_map or sdir is None:
                    return None
                target, tmode, _rtype = rel_map[rid]
                if tmode.lower() == "external":
                    return None
                info = _normalize_ooxml_target("word", target, lookup)
                if info is None:
                    return None
                key = info.filename
                if key in extracted_media:
                    return extracted_media[key]
                if media_count[0] >= MAX_DOC_IMAGES:
                    return None
                ext = Path(info.filename).suffix.lower()
                if ext not in IMAGE_EXTS:
                    return None
                try:
                    raw_img = _read_zip_member(zf, info, budget, max_single=MAX_SINGLE_IMAGE)
                except OfficeProblem:
                    return None
                media_count[0] += 1
                rel_asset = _write_session_image(
                    sdir, prefix, read_tok, media_count[0], ext, raw_img, created_files, is_retired_fn
                )
                assets.append(rel_asset)
                extracted_media[key] = rel_asset
                return rel_asset

            doc_info = _find_zip_info(lookup, "word/document.xml")
            if doc_info is None:
                raise OfficeProblem("This Word document has no readable body.")
            try:
                doc_root = _xml_fromstring(_read_zip_member(zf, doc_info, budget))
            except ET.ParseError as exc:
                raise OfficeProblem("This Word document XML is malformed: {}".format(exc))

            body = None
            for ch in doc_root:
                if _local(ch.tag) == "body":
                    body = ch
                    break
            if body is None:
                _ensure_session_alive(sdir, is_retired_fn, created_files)
                return "", assets

            def _run_style(r_elem):
                rpr = None
                for ch in r_elem:
                    if _local(ch.tag) == "rPr":
                        rpr = ch
                        break
                if rpr is None:
                    return False, False, False, False
                bold = _w_flag_on(rpr, "b")
                italic = _w_flag_on(rpr, "i")
                strike = _w_flag_on(rpr, "strike") or _w_flag_on(rpr, "dstrike")
                code = False
                for ch in rpr:
                    cl = _local(ch.tag)
                    if cl == "rFonts":
                        for attr in ("ascii", "hAnsi", "cs"):
                            fname = _attr_local(ch, attr, "")
                            if fname and _MONO_FONT_RE.search(fname):
                                code = True
                                break
                    elif cl == "rStyle":
                        rsv = _attr_local(ch, "val", "")
                        rm = style_meta.get(rsv)
                        if (rm and (rm["is_code"] or rm["is_mono"])) or _style_matches_tokens(_normalize_style_token(rsv), _CODE_STYLE_TOKENS):
                            code = True
                return bold, italic, strike, code

            def _paragraph_has_drawing(p_elem):
                for sub in p_elem.iter():
                    if _local(sub.tag) in ("drawing", "pict"):
                        return True
                return False

            def _paragraph_raw_code(p_elem):
                parts = []
                def _walk_r(r_elem):
                    for ch in r_elem:
                        cl = _local(ch.tag)
                        if cl == "t" and ch.text:
                            parts.append(ch.text)
                        elif cl == "tab":
                            parts.append("    ")
                        elif cl in ("br", "cr"):
                            parts.append("\n")
                for elem in p_elem:
                    el = _local(elem.tag)
                    if el == "r":
                        _walk_r(elem)
                    elif el in ("hyperlink", "ins", "smartTag", "sdt"):
                        for sub in elem.iter():
                            if _local(sub.tag) == "r":
                                _walk_r(sub)
                return "".join(parts).replace("\r\n", "\n").replace("\r", "\n")

            def _paragraph_mono_stats(p_elem):
                has_non_ws = False
                all_mono = True
                has_br = False
                def _inspect_r(r_elem):
                    nonlocal has_non_ws, all_mono, has_br
                    _b, _i, _s, is_code = _run_style(r_elem)
                    for ch in r_elem:
                        cl = _local(ch.tag)
                        if cl == "t" and ch.text:
                            if ch.text.strip():
                                has_non_ws = True
                                if not is_code:
                                    all_mono = False
                        elif cl in ("br", "cr"):
                            has_br = True
                for elem in p_elem:
                    el = _local(elem.tag)
                    if el == "r":
                        _inspect_r(elem)
                    elif el in ("hyperlink", "ins", "smartTag", "sdt"):
                        for sub in elem.iter():
                            if _local(sub.tag) == "r":
                                _inspect_r(sub)
                return has_non_ws and all_mono, has_br

            def _extract_run_segments(r_elem, segments, cur_runs):
                bold, italic, strike, code = _run_style(r_elem)
                for child in r_elem:
                    cl = _local(child.tag)
                    if cl == "t" and child.text:
                        cur_runs.append((child.text, bold, italic, strike, code))
                    elif cl == "tab":
                        cur_runs.append(("    ", False, False, False, False))
                    elif cl in ("br", "cr"):
                        cur_runs.append(("\n", False, False, False, False))
                    elif cl == "drawing":
                        alt = "Embedded image"
                        for sub in child.iter():
                            if _local(sub.tag) == "docPr":
                                descr = (sub.attrib.get("descr") or sub.attrib.get("title") or "").strip()
                                if descr:
                                    alt = _escape_md_text(descr.replace("]", "").replace("\n", " "))
                                    break
                        for sub in child.iter():
                            if _local(sub.tag) == "blip":
                                rid = _attr_rel_id(sub, "embed", "")
                                asset = _extract_image_for_rid(rid)
                                if asset:
                                    if cur_runs:
                                        segments.append(_merge_styled_runs(cur_runs))
                                        cur_runs.clear()
                                    segments.append("\n![{}]({})\n".format(alt, asset))
                    elif cl == "pict":
                        for sub in child.iter():
                            if _local(sub.tag) == "imagedata":
                                rid = _attr_rel_id(sub, "id", "")
                                asset = _extract_image_for_rid(rid)
                                if asset:
                                    if cur_runs:
                                        segments.append(_merge_styled_runs(cur_runs))
                                        cur_runs.clear()
                                    segments.append("\n![Embedded image]({})\n".format(asset))

            def _paragraph_text(p_elem):
                segments = []
                cur_runs = []
                for elem in p_elem:
                    el = _local(elem.tag)
                    if el == "r":
                        _extract_run_segments(elem, segments, cur_runs)
                    elif el == "hyperlink":
                        if cur_runs:
                            segments.append(_merge_styled_runs(cur_runs))
                            cur_runs.clear()
                        rid = _attr_rel_id(elem, "id", "")
                        href = ""
                        if rid and rid in rel_map:
                            href = _safe_href(rel_map[rid][0])
                        inner_runs = []
                        inner_segs = []
                        for hchild in elem:
                            if _local(hchild.tag) == "r":
                                _extract_run_segments(hchild, inner_segs, inner_runs)
                        if inner_runs:
                            inner_segs.append(_merge_styled_runs(inner_runs))
                        inner = "".join(inner_segs).strip()
                        if inner:
                            if href:
                                segments.append("[{}]({})".format(inner, href))
                            else:
                                segments.append(inner)
                    elif el in ("ins", "smartTag", "sdt"):
                        for sub in elem.iter():
                            if _local(sub.tag) == "r":
                                _extract_run_segments(sub, segments, cur_runs)
                if cur_runs:
                    segments.append(_merge_styled_runs(cur_runs))
                return "".join(segments).strip()

            blocks = []
            list_counters = {}

            for child in body:
                cl = _local(child.tag)
                if cl == "p":
                    ppr = None
                    for sub in child:
                        if _local(sub.tag) == "pPr":
                            ppr = sub
                            break
                    style_val = ""
                    outline_lvl = None
                    num_id = None
                    ilvl = 0
                    if ppr is not None:
                        for sub in ppr:
                            sl = _local(sub.tag)
                            if sl == "pStyle":
                                style_val = _attr_local(sub, "val", "")
                            elif sl == "outlineLvl":
                                outline_lvl = _safe_int(_attr_local(sub, "val", ""))
                            elif sl == "numPr":
                                for nsub in sub:
                                    nsl = _local(nsub.tag)
                                    if nsl == "numId":
                                        num_id = _attr_local(nsub, "val", "")
                                    elif nsl == "ilvl":
                                        ilvl = _safe_int(_attr_local(nsub, "val", "0"), 0)

                    resolved_style = style_names.get(style_val, style_val)
                    smeta = style_meta.get(style_val, {})
                    hm = re.match(r"heading\s*(\d)", resolved_style, re.I) or re.match(r"heading(\d)", style_val, re.I)
                    low_style = _normalize_style_token(resolved_style)
                    low_sid = _normalize_style_token(style_val)
                    is_quote_style = bool(
                        smeta.get("is_quote")
                        or _style_matches_tokens(low_style, _QUOTE_STYLE_TOKENS)
                        or _style_matches_tokens(low_sid, _QUOTE_STYLE_TOKENS)
                    )
                    is_code_style = bool(
                        smeta.get("is_code")
                        or _style_matches_tokens(low_style, _CODE_STYLE_TOKENS)
                        or _style_matches_tokens(low_sid, _CODE_STYLE_TOKENS)
                    )
                    has_drawing = _paragraph_has_drawing(child)

                    if is_code_style and not hm and not num_id and not is_quote_style and not has_drawing:
                        raw_code = _paragraph_raw_code(child)
                        if raw_code.strip():
                            blocks.append(("code", raw_code))
                        else:
                            blocks.append(("code_blank", ""))
                        continue

                    txt = _paragraph_text(child)
                    if not txt:
                        continue

                    if hm:
                        level = min(6, max(1, _safe_int(hm.group(1), 1)))
                        blocks.append(("heading", "{} {}".format("#" * level, txt)))
                    elif low_style == "title":
                        blocks.append(("heading", "# {}".format(txt)))
                    elif low_style == "subtitle":
                        blocks.append(("heading", "## {}".format(txt)))
                    elif outline_lvl is not None and 0 <= outline_lvl <= 5 and not num_id:
                        blocks.append(("heading", "{} {}".format("#" * (outline_lvl + 1), txt)))
                    elif is_quote_style:
                        q_lines = ["> " + ln for ln in txt.splitlines()]
                        blocks.append(("quote", "\n".join(q_lines)))
                    elif num_id is not None and num_id != "0":
                        indent = "  " * min(max(0, ilvl), 6)
                        is_ordered = num_map.get(num_id, {}).get(str(ilvl), False)
                        if is_ordered:
                            key = (num_id, ilvl)
                            count = list_counters.get(key, 0) + 1
                            list_counters[key] = count
                            # Reset deeper levels for this num_id
                            for k in list(list_counters.keys()):
                                if k[0] == num_id and k[1] > ilvl:
                                    del list_counters[k]
                            blocks.append(("list", "{}{}. {}".format(indent, count, txt)))
                        else:
                            blocks.append(("list", "{}- {}".format(indent, txt)))
                    else:
                        all_mono, has_br = (False, False) if has_drawing else _paragraph_mono_stats(child)
                        if all_mono and has_br:
                            blocks.append(("code", _paragraph_raw_code(child)))
                        elif all_mono:
                            blocks.append(("mono_para", _paragraph_raw_code(child), _escape_md_para(txt)))
                        else:
                            blocks.append(("para", _escape_md_para(txt)))
                elif cl == "tbl":
                    rows = []
                    for tr in child:
                        if _local(tr.tag) != "tr":
                            continue
                        cells = []
                        for tc in tr:
                            if _local(tc.tag) != "tc":
                                continue
                            cell_parts = []
                            for p in tc:
                                if _local(p.tag) == "p":
                                    pt = _paragraph_text(p)
                                    if pt:
                                        cell_parts.append(_escape_table_cell(pt))
                            cells.append(" ".join(cell_parts).strip())
                        if cells:
                            rows.append(cells)
                    if rows:
                        blocks.append(("table", _format_gfm_table(rows)))

            _ensure_session_alive(sdir, is_retired_fn, created_files)
            md = _cap_doc_markdown(_join_md_blocks(blocks), max_doc_chars)
            return md, assets
    except BaseException:
        _cleanup_files(created_files)
        raise


# ---------------------------------------------------------------------------
# Pure-Python ODT -> GFM Markdown Reader
# ---------------------------------------------------------------------------

def _collect_odf_raw_styles(root):
    """Collect raw ODF font faces, styles (with parent/display names), and list styles."""
    font_mono = {}
    raw_styles = {}
    list_styles = {}
    for elem in root.iter():
        lname = _local(elem.tag)
        if lname == "font-face":
            fname = _attr_local(elem, "name", "")
            if not fname:
                continue
            ff = _attr_local(elem, "font-family", "")
            fp = _attr_local(elem, "font-pitch", "").lower()
            font_mono[fname] = bool(fp == "fixed" or (ff and _MONO_FONT_RE.search(ff)) or _MONO_FONT_RE.search(fname))
        elif lname == "style":
            sname = _attr_local(elem, "name", "")
            if not sname:
                continue
            display_name = _attr_local(elem, "display-name", "")
            parent_name = _attr_local(elem, "parent-style-name", "")
            bold = False
            italic = False
            strike = False
            code = False
            font_ref = ""
            for ch in elem:
                if _local(ch.tag) == "text-properties":
                    fw = _attr_local(ch, "font-weight", "").lower()
                    fw_num = _safe_int(fw, 0, max_digits=6)
                    if fw == "bold" or fw_num >= 600:
                        bold = True
                    fs = _attr_local(ch, "font-style", "").lower()
                    if fs in ("italic", "oblique"):
                        italic = True
                    lt = _attr_local(ch, "text-line-through-style", "").lower()
                    if lt and lt != "none":
                        strike = True
                    ff = _attr_local(ch, "font-family", "")
                    fn = _attr_local(ch, "font-name", "")
                    fp = _attr_local(ch, "font-pitch", "").lower()
                    if fn:
                        font_ref = fn
                    if fp == "fixed" or (ff and _MONO_FONT_RE.search(ff)) or (fn and _MONO_FONT_RE.search(fn)):
                        code = True
            raw_styles[sname] = {
                "display_name": display_name,
                "parent": parent_name,
                "bold": bold,
                "italic": italic,
                "strike": strike,
                "code": code,
                "font_ref": font_ref,
            }
        elif lname == "list-style":
            sname = _attr_local(elem, "name", "")
            if not sname:
                continue
            lvls = {}
            for ch in elem:
                cl = _local(ch.tag)
                lvl = _attr_local(ch, "level", "1")
                if cl == "list-level-style-number":
                    lvls[lvl] = True
                elif cl == "list-level-style-bullet":
                    lvls[lvl] = False
            list_styles[sname] = lvls
    return font_mono, raw_styles, list_styles


def _resolve_odf_styles(font_mono, raw_styles):
    """Resolve ODF parent-style-name chains into text_styles and paragraph semantic meta."""
    text_styles = {}
    para_meta = {}
    for sname in raw_styles:
        bold = False
        italic = False
        strike = False
        code = False
        is_quote = False
        is_code_style = False
        cur = sname
        seen = set()
        steps = 0
        while cur and cur not in seen and steps < 16:
            seen.add(cur)
            steps += 1
            st = raw_styles.get(cur)
            candidates = [_normalize_style_token(cur)]
            if st:
                if st["display_name"]:
                    candidates.append(_normalize_style_token(st["display_name"]))
                bold = bold or st["bold"]
                italic = italic or st["italic"]
                strike = strike or st["strike"]
                if st["code"] or (st["font_ref"] and font_mono.get(st["font_ref"], False)):
                    code = True
            for cand in candidates:
                if _style_matches_tokens(cand, _QUOTE_STYLE_TOKENS):
                    is_quote = True
                if _style_matches_tokens(cand, _CODE_STYLE_TOKENS):
                    is_code_style = True
            cur = st["parent"] if st else ""
        text_styles[sname] = (bold, italic, strike, code or is_code_style)
        para_meta[sname] = {
            "is_quote": is_quote,
            "is_code": is_code_style or code,
            "is_mono": code,
        }
    return text_styles, para_meta


def _parse_odf_styles(root):
    """Extract resolved text style flags (bold, italic, strike, code) and list styles from ODF XML."""
    font_mono, raw_styles, list_styles = _collect_odf_raw_styles(root)
    text_styles, _para_meta = _resolve_odf_styles(font_mono, raw_styles)
    return text_styles, list_styles


def read_odt(source, session_dir, asset_rel_prefix, max_doc_chars=MAX_DOC_CHARS, is_retired_fn=None):
    """Read an OpenDocument .odt file in pure Python and emit (gfm_markdown, assets_list)."""
    source_path = Path(source)
    preflight_office_zip(source_path, required_xml="content.xml")
    budget = [0]
    assets = []
    extracted_media = {}
    media_count = [0]
    created_files = []
    read_tok = secrets.token_hex(4)
    sdir = Path(session_dir) if session_dir is not None else None
    prefix = (asset_rel_prefix or "").rstrip("/")
    _ensure_session_alive(sdir, is_retired_fn, created_files)

    try:
        zf = zipfile.ZipFile(source_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise OfficeProblem("This OpenDocument archive is damaged or unreadable: {}".format(exc))

    try:
        with zf:
            lookup = _build_zip_lookup(zf)
            content_info = _find_zip_info(lookup, "content.xml")
            if content_info is None:
                raise OfficeProblem("This OpenDocument file has no readable body.")
            try:
                root = _xml_fromstring(_read_zip_member(zf, content_info, budget))
            except ET.ParseError as exc:
                raise OfficeProblem("This OpenDocument XML is malformed: {}".format(exc))

            font_mono, raw_styles, list_styles = _collect_odf_raw_styles(root)
            styles_info = _find_zip_info(lookup, "styles.xml")
            if styles_info is not None:
                try:
                    sroot = _xml_fromstring(_read_zip_member(zf, styles_info, budget))
                    fm2, rs2, ls2 = _collect_odf_raw_styles(sroot)
                    fm2.update(font_mono)
                    rs2.update(raw_styles)
                    ls2.update(list_styles)
                    font_mono = fm2
                    raw_styles = rs2
                    list_styles = ls2
                except _UnsafeXmlError:
                    raise
                except (OfficeProblem, ET.ParseError):
                    pass
            text_styles, para_meta = _resolve_odf_styles(font_mono, raw_styles)

            def _extract_odf_image(href):
                if not href or sdir is None:
                    return None
                norm = posixpath.normpath(href.lstrip("/"))
                info = _find_zip_info(lookup, norm)
                if info is None:
                    return None
                key = info.filename
                if key in extracted_media:
                    return extracted_media[key]
                if media_count[0] >= MAX_DOC_IMAGES:
                    return None
                ext = Path(info.filename).suffix.lower()
                if ext not in IMAGE_EXTS:
                    return None
                try:
                    raw_img = _read_zip_member(zf, info, budget, max_single=MAX_SINGLE_IMAGE)
                except OfficeProblem:
                    return None
                media_count[0] += 1
                rel_asset = _write_session_image(
                    sdir, prefix, read_tok, media_count[0], ext, raw_img, created_files, is_retired_fn
                )
                assets.append(rel_asset)
                extracted_media[key] = rel_asset
                return rel_asset

            def _render_inline(node, inherited=(False, False, False, False)):
                sname = _attr_local(node, "style-name", "")
                own = text_styles.get(sname, (False, False, False, False))
                cur_style = (
                    inherited[0] or own[0],
                    inherited[1] or own[1],
                    inherited[2] or own[2],
                    inherited[3] or own[3],
                )
                segments = []
                runs = []

                def _flush():
                    if runs:
                        segments.append(_merge_styled_runs(runs))
                        runs.clear()

                if node.text:
                    runs.append((node.text, cur_style[0], cur_style[1], cur_style[2], cur_style[3]))

                for child in node:
                    cl = _local(child.tag)
                    if cl == "span":
                        _flush()
                        segments.append(_render_inline(child, cur_style))
                    elif cl == "s":
                        cnt = max(1, min(64, _safe_int(_attr_local(child, "c", "1"), 1)))
                        runs.append((" " * cnt, cur_style[0], cur_style[1], cur_style[2], cur_style[3]))
                    elif cl == "tab":
                        runs.append(("    ", False, False, False, False))
                    elif cl == "line-break":
                        runs.append(("\n", False, False, False, False))
                    elif cl == "a":
                        _flush()
                        href = _safe_href(_attr_local(child, "href", ""))
                        inner = _render_inline(child, cur_style).strip()
                        if inner:
                            segments.append("[{}]({})".format(inner, href) if href else inner)
                    elif cl == "frame":
                        for img in child.iter():
                            if _local(img.tag) == "image":
                                asset = _extract_odf_image(_attr_local(img, "href", ""))
                                if asset:
                                    _flush()
                                    segments.append("\n![Embedded image]({})\n".format(asset))
                    elif cl == "image":
                        asset = _extract_odf_image(_attr_local(child, "href", ""))
                        if asset:
                            _flush()
                            segments.append("\n![Embedded image]({})\n".format(asset))
                    else:
                        # Generic inline container (e.g. bookmark, note)
                        inner = _render_inline(child, cur_style)
                        if inner:
                            _flush()
                            segments.append(inner)
                    if child.tail:
                        runs.append((child.tail, cur_style[0], cur_style[1], cur_style[2], cur_style[3]))

                _flush()
                return "".join(segments)

            def _iter_table_rows(container):
                for ch in container:
                    cl = _local(ch.tag)
                    if cl == "table-row":
                        yield ch
                    elif cl in ("table-header-rows", "table-row-group", "table-rows"):
                        for sub in _iter_table_rows(ch):
                            yield sub

            def _render_table(tbl):
                rows = []
                for tr in _iter_table_rows(tbl):
                    cells = []
                    pending_empty = 0
                    for tc in tr:
                        cl = _local(tc.tag)
                        if cl not in ("table-cell", "covered-table-cell"):
                            continue
                        rep = max(1, _safe_int(_attr_local(tc, "number-columns-repeated", "1"), 1))
                        if cl == "covered-table-cell":
                            txt = ""
                        else:
                            parts = []
                            for p in tc:
                                pl = _local(p.tag)
                                if pl in ("p", "h"):
                                    pt = _render_inline(p).strip()
                                    if pt:
                                        parts.append(_escape_table_cell(pt))
                            txt = " ".join(parts).strip()
                        if txt == "":
                            pending_empty += rep
                        else:
                            if pending_empty > 0:
                                take = min(pending_empty, max(0, MAX_COLS - len(cells)))
                                cells.extend([""] * take)
                                pending_empty = 0
                            take = min(rep, max(0, MAX_COLS - len(cells)))
                            cells.extend([txt] * take)
                    if any(cells):
                        rows.append(cells)
                return _format_gfm_table(rows)

            blocks = []

            def _odf_has_image(node):
                for sub in node.iter():
                    if _local(sub.tag) in ("frame", "image"):
                        return True
                return False

            def _render_odf_raw_code(node):
                parts = []
                if node.text:
                    parts.append(node.text)
                for ch in node:
                    cl = _local(ch.tag)
                    if cl == "s":
                        cnt = max(1, min(64, _safe_int(_attr_local(ch, "c", "1"), 1)))
                        parts.append(" " * cnt)
                    elif cl == "tab":
                        parts.append("    ")
                    elif cl == "line-break":
                        parts.append("\n")
                    else:
                        parts.append(_render_odf_raw_code(ch))
                    if ch.tail:
                        parts.append(ch.tail)
                return "".join(parts).replace("\r\n", "\n").replace("\r", "\n")

            def _odf_mono_stats(node, inherited_code=False):
                sname = _attr_local(node, "style-name", "")
                own_code = text_styles.get(sname, (False, False, False, False))[3]
                cur_code = inherited_code or own_code
                has_non_ws = False
                all_mono = True
                has_br = False
                if node.text and node.text.strip():
                    has_non_ws = True
                    if not cur_code:
                        all_mono = False
                for ch in node:
                    cl = _local(ch.tag)
                    if cl == "line-break":
                        has_br = True
                    elif cl not in ("s", "tab"):
                        c_nw, c_am, c_br = _odf_mono_stats(ch, cur_code)
                        if c_nw:
                            has_non_ws = True
                            if not c_am:
                                all_mono = False
                        if c_br:
                            has_br = True
                    if ch.tail and ch.tail.strip():
                        has_non_ws = True
                        if not cur_code:
                            all_mono = False
                return has_non_ws, all_mono, has_br

            def _walk_body(container, list_depth=0, list_style_name="", depth=1):
                _check_xml_depth(depth)
                for child in container:
                    cl = _local(child.tag)
                    if cl == "h":
                        lvl = min(6, max(1, _safe_int(_attr_local(child, "outline-level", "1"), 1)))
                        txt = _render_inline(child).strip()
                        if txt:
                            blocks.append(("heading", "{} {}".format("#" * lvl, txt)))
                    elif cl == "p":
                        raw_sname = _attr_local(child, "style-name", "")
                        norm_sname = _normalize_style_token(raw_sname)
                        pmeta = para_meta.get(raw_sname, {})
                        is_quote = bool(pmeta.get("is_quote") or _style_matches_tokens(norm_sname, _QUOTE_STYLE_TOKENS))
                        is_code = bool(pmeta.get("is_code") or _style_matches_tokens(norm_sname, _CODE_STYLE_TOKENS))
                        has_img = _odf_has_image(child)
                        if is_code and not is_quote and not has_img:
                            raw_code = _render_odf_raw_code(child)
                            if raw_code.strip():
                                blocks.append(("code", raw_code))
                            else:
                                blocks.append(("code_blank", ""))
                            continue
                        if not is_quote and not has_img:
                            has_nw, all_mono, has_br = _odf_mono_stats(child, False)
                            if has_nw and all_mono:
                                raw_code = _render_odf_raw_code(child)
                                if has_br:
                                    blocks.append(("code", raw_code))
                                else:
                                    txt = _render_inline(child).strip()
                                    blocks.append(("mono_para", raw_code, _escape_md_para(txt)))
                                continue
                        txt = _render_inline(child).strip()
                        if txt:
                            if is_quote:
                                blocks.append(("quote", "\n".join("> " + ln for ln in txt.splitlines())))
                            else:
                                blocks.append(("para", _escape_md_para(txt)))
                    elif cl == "list":
                        sname = _attr_local(child, "style-name", "") or list_style_name
                        is_ordered = list_styles.get(sname, {}).get(str(list_depth + 1), False)
                        item_num = 0
                        indent = "  " * min(list_depth, 6)
                        for li in child:
                            if _local(li.tag) not in ("list-item", "list-header"):
                                continue
                            first_line_emitted = False
                            for sub in li:
                                sl = _local(sub.tag)
                                if sl in ("p", "h"):
                                    txt = _render_inline(sub).strip()
                                    if not txt:
                                        continue
                                    if not first_line_emitted:
                                        first_line_emitted = True
                                        if is_ordered and _local(li.tag) == "list-item":
                                            item_num += 1
                                            blocks.append(("list", "{}{}. {}".format(indent, item_num, txt)))
                                        else:
                                            blocks.append(("list", "{}- {}".format(indent, txt)))
                                    else:
                                        blocks.append(("list", "{}  {}".format(indent, txt)))
                                elif sl == "list":
                                    _walk_body((sub,), list_depth + 1, sname, depth + 1)
                    elif cl == "table":
                        tbl_md = _render_table(child)
                        if tbl_md:
                            blocks.append(("table", tbl_md))
                    elif cl in ("section", "text", "body"):
                        _walk_body(child, list_depth, list_style_name, depth + 1)

            body_text = None
            for elem in root.iter():
                if _local(elem.tag) == "text":
                    body_text = elem
                    break
            if body_text is not None:
                _walk_body(body_text)
            else:
                _walk_body(root)

            _ensure_session_alive(sdir, is_retired_fn, created_files)
            md = _cap_doc_markdown(_join_md_blocks(blocks), max_doc_chars)
            return md, assets
    except BaseException:
        _cleanup_files(created_files)
        raise


# ---------------------------------------------------------------------------
# macOS textutil + Pure-Python HTML -> GFM Markdown Reader (.doc / .rtf)
# ---------------------------------------------------------------------------

_CSS_RULE_RE = re.compile(r"([^{]+)\{([^}]*)\}", re.S)
_CSS_FONT_SIZE_RE = re.compile(r"(?:^|[\s:;])(?:font-size\s*:\s*|font\s*:[^;]*?\b)(\d+(?:\.\d+)?)\s*(px|pt)", re.I)


def _parse_css_props(decl_text):
    bold = False
    italic = False
    strike = False
    code = False
    size_px = None
    low = decl_text.lower()
    if re.search(r"font-weight\s*:\s*(?:bold|[6-9]\d\d)", low):
        bold = True
    if re.search(r"font-style\s*:\s*(?:italic|oblique)", low):
        italic = True
    if re.search(r"text-decoration\s*:[^;]*line-through", low):
        strike = True
    # Shorthand `font: italic bold 18.0px Helvetica`
    fm = re.search(r"(?:^|;)\s*font\s*:([^;]+)", decl_text, re.I)
    if fm:
        fval = fm.group(1)
        flow = fval.lower()
        if re.search(r"\bbold\b", flow):
            bold = True
        if re.search(r"\b(?:italic|oblique)\b", flow):
            italic = True
        if _MONO_FONT_RE.search(fval):
            code = True
    if re.search(r"font-family\s*:([^;]+)", decl_text, re.I):
        ff = re.search(r"font-family\s*:([^;]+)", decl_text, re.I).group(1)
        if _MONO_FONT_RE.search(ff):
            code = True
    sm = _CSS_FONT_SIZE_RE.search(decl_text)
    if sm:
        val = float(sm.group(1))
        unit = sm.group(2).lower()
        size_px = val * (4.0 / 3.0) if unit == "pt" else val
    return {
        "bold": bold,
        "italic": italic,
        "strike": strike,
        "code": code,
        "size": size_px,
    }


def _parse_style_block(css_text):
    rules = {}
    for sel_raw, decl in _CSS_RULE_RE.findall(css_text):
        props = _parse_css_props(decl)
        for sel in sel_raw.split(","):
            s = sel.strip().lower()
            if not s:
                continue
            rules[s] = props
            # Also register `.classname` alias for `p.p1` / `span.s1`
            if "." in s:
                cls_only = "." + s.split(".", 1)[1]
                if cls_only not in rules:
                    rules[cls_only] = props
    return rules


class _HtmlToGfmParser(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.css_rules = {}
        self._in_style = False
        self._style_buf = []
        self._skip_depth = 0
        self._in_pre = False
        self._pre_buf = []
        self.blocks = []  # list of (kind, text)
        self._cur_block_kind = None
        self._cur_block_size = None
        self._cur_block_level = 0
        self._cur_runs = []
        self._cur_segments = []
        self._style_stack = []  # stack of (tag, bold, italic, strike, code)
        self._link_stack = []   # stack of (href, saved_segments, saved_runs)
        self._list_stack = []   # stack of [ordered_bool, counter]
        self._in_blockquote = 0
        self._in_table = False
        self._table_rows = []
        self._cur_row = None
        self._in_cell = False
        self._p_sizes = []

    def _active_style(self):
        b = it = st = cd = False
        for _, sb, sit, sst, scd in self._style_stack:
            b = b or sb
            it = it or sit
            st = st or sst
            cd = cd or scd
        return b, it, st, cd

    def _lookup_css(self, tag, attrs_dict):
        merged = {"bold": False, "italic": False, "strike": False, "code": False, "size": None}
        cls_attr = attrs_dict.get("class", "")
        for cname in cls_attr.split():
            cl = cname.strip().lower()
            rule = self.css_rules.get("{}.{}".format(tag, cl)) or self.css_rules.get("." + cl)
            if rule:
                for k in ("bold", "italic", "strike", "code"):
                    if rule[k]:
                        merged[k] = True
                if rule["size"] is not None:
                    merged["size"] = rule["size"]
        inline_style = attrs_dict.get("style", "")
        if inline_style:
            ir = _parse_css_props(inline_style)
            for k in ("bold", "italic", "strike", "code"):
                if ir[k]:
                    merged[k] = True
            if ir["size"] is not None:
                merged["size"] = ir["size"]
        return merged

    def _flush_runs(self):
        if self._cur_runs:
            self._cur_segments.append(_merge_styled_runs(self._cur_runs))
            self._cur_runs.clear()

    def _finish_block(self):
        self._flush_runs()
        txt = "".join(self._cur_segments).strip()
        self._cur_segments.clear()
        kind = self._cur_block_kind
        size = self._cur_block_size
        level = self._cur_block_level
        self._cur_block_kind = None
        self._cur_block_size = None
        self._cur_block_level = 0
        if not txt:
            return
        if kind == "heading" and level:
            self.blocks.append(("heading", "{} {}".format("#" * level, txt)))
            return
        if kind == "li":
            indent = "  " * max(0, min(len(self._list_stack) - 1, 6))
            if self._list_stack and self._list_stack[-1][0]:
                self._list_stack[-1][1] += 1
                self.blocks.append(("list", "{}{}. {}".format(indent, self._list_stack[-1][1], txt)))
            else:
                self.blocks.append(("list", "{}- {}".format(indent, txt)))
            return
        if self._in_blockquote > 0:
            self.blocks.append(("quote", "\n".join("> " + ln for ln in txt.splitlines())))
            return
        # Defer CSS font-size heading promotion by storing metadata on paragraph
        self.blocks.append(("para", (txt, size)))

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        attrs_dict = dict(attrs)
        if t == "style":
            self._in_style = True
            self._style_buf = []
            return
        if t in ("head", "script", "title", "meta", "link", "noscript"):
            if t not in ("meta", "link"):
                self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return

        if t == "pre":
            self._finish_block()
            self._in_pre = True
            self._pre_buf = []
            return
        if self._in_pre:
            return

        css = self._lookup_css(t, attrs_dict)
        if t in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._finish_block()
            self._cur_block_kind = "heading"
            self._cur_block_level = int(t[1])
            return
        if t in ("p", "div"):
            if not self._in_cell:
                self._finish_block()
                self._cur_block_kind = "para"
                self._cur_block_size = css["size"]
                if css["size"] is not None:
                    self._p_sizes.append(css["size"])
            self._style_stack.append((t, css["bold"], css["italic"], css["strike"], css["code"]))
            return
        if t == "blockquote":
            self._finish_block()
            self._in_blockquote += 1
            return
        if t in ("ul", "ol"):
            self._finish_block()
            self._list_stack.append([t == "ol", 0])
            return
        if t == "li":
            self._finish_block()
            self._cur_block_kind = "li"
            self._style_stack.append((t, css["bold"], css["italic"], css["strike"], css["code"]))
            return
        if t == "table":
            self._finish_block()
            self._in_table = True
            self._table_rows = []
            return
        if t == "tr" and self._in_table:
            self._cur_row = []
            return
        if t in ("td", "th") and self._in_table:
            self._in_cell = True
            self._cur_runs.clear()
            self._cur_segments.clear()
            self._style_stack.append((t, css["bold"], css["italic"], css["strike"], css["code"]))
            return
        if t == "br":
            if self._in_cell:
                self._cur_runs.append((" ", False, False, False, False))
            else:
                self._cur_runs.append(("\n", False, False, False, False))
            return
        if t == "hr":
            self._finish_block()
            self.blocks.append(("hr", "---"))
            return
        if t == "a":
            self._flush_runs()
            href = _safe_href(attrs_dict.get("href", ""))
            self._link_stack.append((href, list(self._cur_segments), list(self._cur_runs)))
            self._cur_segments = []
            self._cur_runs = []
            return
        if t in ("b", "strong"):
            self._style_stack.append((t, True, css["italic"], css["strike"], css["code"]))
            return
        if t in ("i", "em"):
            self._style_stack.append((t, css["bold"], True, css["strike"], css["code"]))
            return
        if t in ("s", "del", "strike"):
            self._style_stack.append((t, css["bold"], css["italic"], True, css["code"]))
            return
        if t in ("code", "tt", "kbd"):
            self._style_stack.append((t, False, False, False, True))
            return
        if t == "span":
            self._style_stack.append((t, css["bold"], css["italic"], css["strike"], css["code"]))
            return

    def handle_endtag(self, tag):
        t = tag.lower()
        if t == "style":
            self._in_style = False
            self.css_rules.update(_parse_style_block("".join(self._style_buf)))
            self._style_buf = []
            return
        if t in ("head", "script", "title", "noscript"):
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth > 0:
            return
        if t == "pre":
            self._in_pre = False
            code_txt = "".join(self._pre_buf).strip("\n")
            self._pre_buf = []
            if code_txt:
                max_ticks = 0
                for m in re.finditer(r"`+", code_txt):
                    if len(m.group(0)) > max_ticks:
                        max_ticks = len(m.group(0))
                fence = "`" * max(3, max_ticks + 1)
                self.blocks.append(("code", "{}\n{}\n{}".format(fence, code_txt, fence)))
            return
        if self._in_pre:
            return

        if t in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._finish_block()
            return
        if t in ("p", "div"):
            self._pop_style(t)
            if not self._in_cell:
                self._finish_block()
            else:
                self._cur_runs.append((" ", False, False, False, False))
            return
        if t == "blockquote":
            self._finish_block()
            if self._in_blockquote > 0:
                self._in_blockquote -= 1
            return
        if t in ("ul", "ol"):
            self._finish_block()
            if self._list_stack:
                self._list_stack.pop()
            return
        if t == "li":
            self._pop_style(t)
            self._finish_block()
            return
        if t in ("td", "th") and self._in_table:
            self._pop_style(t)
            self._flush_runs()
            cell_txt = _escape_table_cell("".join(self._cur_segments))
            self._cur_segments.clear()
            if self._cur_row is not None:
                self._cur_row.append(cell_txt)
            self._in_cell = False
            return
        if t == "tr" and self._in_table:
            if self._cur_row is not None and any(self._cur_row):
                self._table_rows.append(self._cur_row)
            self._cur_row = None
            return
        if t == "table" and self._in_table:
            self._in_table = False
            if self._table_rows:
                self.blocks.append(("table", _format_gfm_table(self._table_rows)))
            self._table_rows = []
            return
        if t == "a" and self._link_stack:
            self._flush_runs()
            inner = "".join(self._cur_segments).strip()
            href, saved_segs, saved_runs = self._link_stack.pop()
            self._cur_segments = saved_segs
            self._cur_runs = saved_runs
            if inner:
                self._cur_segments.append("[{}]({})".format(inner, href) if href else inner)
            return
        if t in ("b", "strong", "i", "em", "s", "del", "strike", "code", "tt", "kbd", "span"):
            self._pop_style(t)

    def _pop_style(self, tag):
        for idx in range(len(self._style_stack) - 1, -1, -1):
            if self._style_stack[idx][0] == tag:
                self._style_stack.pop(idx)
                return

    def handle_data(self, data):
        if self._in_style:
            self._style_buf.append(data)
            return
        if self._skip_depth > 0:
            return
        if self._in_pre:
            self._pre_buf.append(data)
            return
        # Collapse HTML source newlines/tabs outside <pre>
        text = re.sub(r"[\r\n\t]+", " ", data)
        if not text:
            return
        b, it, st, cd = self._active_style()
        self._cur_runs.append((text, b, it, st, cd))

    def to_markdown(self):
        self._finish_block()
        # Determine baseline body font size (most common / median paragraph size)
        base_size = 12.0
        if self._p_sizes:
            sorted_sz = sorted(self._p_sizes)
            # Prefer smallest frequent size (body text is smaller than headings)
            counts = {}
            for s in sorted_sz:
                key = round(s, 1)
                counts[key] = counts.get(key, 0) + 1
            base_size = min(counts.keys(), key=lambda k: (-counts[k], k))
            if base_size <= 0:
                base_size = 12.0

        final_blocks = []
        for kind, val in self.blocks:
            if kind == "para":
                txt, sz = val
                # Promote clean single-line oversized paragraphs to Markdown headings
                if sz is not None and "\n" not in txt and len(txt) <= 140:
                    ratio = sz / base_size
                    if ratio >= 1.75:
                        plain = re.sub(r"^\*\*((?:\\.|[^*])+)\*\*$", r"\1", txt)
                        final_blocks.append(("heading", "# {}".format(plain)))
                        continue
                    if ratio >= 1.4:
                        plain = re.sub(r"^\*\*((?:\\.|[^*])+)\*\*$", r"\1", txt)
                        final_blocks.append(("heading", "## {}".format(plain)))
                        continue
                    if ratio >= 1.2:
                        plain = re.sub(r"^\*\*((?:\\.|[^*])+)\*\*$", r"\1", txt)
                        final_blocks.append(("heading", "### {}".format(plain)))
                        continue
                final_blocks.append(("para", _escape_md_para(txt)))
            else:
                final_blocks.append((kind, val))
        return _join_md_blocks(final_blocks)


def _find_textutil():
    if os.path.isfile("/usr/bin/textutil") and os.access("/usr/bin/textutil", os.X_OK):
        return "/usr/bin/textutil"
    return shutil.which("textutil")


def _run_textutil(cmd, timeout_secs):
    if timeout_secs <= 0:
        return None, None, True
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout, _stderr = proc.communicate(timeout=timeout_secs)
        return proc.returncode, stdout, False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.communicate(timeout=2.0)
        except Exception:
            try:
                proc.wait(timeout=1.0)
            except Exception:
                pass
        return None, None, True
    except BaseException:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
        raise


def read_doc_or_rtf(source, ext, max_doc_chars=MAX_DOC_CHARS):
    """Convert .doc or .rtf to clean GFM Markdown via macOS textutil + pure-Python HTML parser."""
    textutil = _find_textutil()
    if not textutil:
        raise OfficeProblem("Unable to extract text from .{} document (textutil not available).".format(ext))
    try:
        source_abs = str(Path(source).resolve())
    except OSError as exc:
        raise OfficeProblem("Unable to access .{} document: {}".format(ext, exc))
    if not source_abs or source_abs.startswith("-"):
        raise OfficeProblem("Unable to extract text from .{} document.".format(ext))

    overall_deadline = time.monotonic() + 12.0
    html_budget = min(8.0, max(0.1, overall_deadline - time.monotonic()))
    try:
        rc, out_bytes, _timed_out = _run_textutil(
            [textutil, "-convert", "html", "-stdout", source_abs],
            html_budget,
        )
        if rc == 0 and out_bytes:
            html_text = out_bytes.decode("utf-8", errors="replace")
            parser = _HtmlToGfmParser()
            parser.feed(html_text)
            parser.close()
            md = parser.to_markdown().strip()
            if md:
                return _cap_doc_markdown(md, max_doc_chars)
    except OSError:
        pass

    remaining = overall_deadline - time.monotonic()
    if remaining <= 0.05:
        raise OfficeProblem("Extracting text from .{} document timed out.".format(ext))
    txt_budget = min(4.0, remaining)
    try:
        rc, out_bytes, timed_out = _run_textutil(
            [textutil, "-convert", "txt", "-stdout", source_abs],
            txt_budget,
        )
        if timed_out:
            raise OfficeProblem("Extracting text from .{} document timed out.".format(ext))
        if rc == 0 and out_bytes is not None:
            txt = out_bytes.decode("utf-8", errors="replace")
            escaped = "\n".join(_escape_md_para(_escape_md_text(ln)) for ln in txt.splitlines())
            return _cap_doc_markdown(escaped, max_doc_chars)
    except OSError as exc:
        raise OfficeProblem("Unable to extract text from .{} document: {}".format(ext, exc))
    raise OfficeProblem("Unable to extract text from .{} document.".format(ext))


# ---------------------------------------------------------------------------
# Pure-Python Presentation Reader (.pptx / .odp / legacy OLE2 .ppt)
# ---------------------------------------------------------------------------

def _hex_to_rgb(hex_color):
    h = (hex_color or "").lstrip("#")
    if len(h) != 6:
        return (255, 255, 255)
    try:
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        return (255, 255, 255)


def _rgb_to_hex(r, g, b):
    return "#{:02X}{:02X}{:02X}".format(
        max(0, min(255, int(round(r)))),
        max(0, min(255, int(round(g)))),
        max(0, min(255, int(round(b)))),
    )


def _is_dark_hex(hex_color):
    r, g, b = _hex_to_rgb(hex_color)
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    return luma < 128.0


def _apply_ooxml_color_mods(hex_color, clr_elem):
    r, g, b = _hex_to_rgb(hex_color)
    for mod in clr_elem:
        ml = _local(mod.tag)
        mod_raw = _safe_int(mod.attrib.get("val", "0"))
        if mod_raw is None:
            continue
        val = mod_raw / 100000.0
        if ml == "tint":
            r = r + (255 - r) * (1.0 - val)
            g = g + (255 - g) * (1.0 - val)
            b = b + (255 - b) * (1.0 - val)
        elif ml == "shade":
            r *= val
            g *= val
            b *= val
        elif ml == "lumMod":
            r *= val
            g *= val
            b *= val
        elif ml == "lumOff":
            r += 255.0 * val
            g += 255.0 * val
            b += 255.0 * val
    return _rgb_to_hex(r, g, b)


def _resolve_ooxml_color(container, theme_colors):
    if container is None:
        return None
    for ch in container:
        cl = _local(ch.tag)
        if cl == "srgbClr":
            val = (ch.attrib.get("val") or "").strip()
            if len(val) == 6:
                return _apply_ooxml_color_mods("#" + val.upper(), ch)
        elif cl == "sysClr":
            val = (ch.attrib.get("lastClr") or "").strip()
            if len(val) == 6:
                return _apply_ooxml_color_mods("#" + val.upper(), ch)
        elif cl == "schemeClr":
            name = (ch.attrib.get("val") or "").strip()
            base = theme_colors.get(name)
            if base:
                return _apply_ooxml_color_mods(base, ch)
    return None


def _parse_pptx_theme(zf, lookup, budget):
    theme_colors = {
        "dk1": "#000000", "lt1": "#FFFFFF",
        "dk2": "#1F497D", "lt2": "#EEECE1",
        "accent1": "#4F81BD", "accent2": "#C0504D",
        "accent3": "#9BBB59", "accent4": "#8064A2",
        "accent5": "#4BACC6", "accent6": "#F79646",
        "hlink": "#0000FF", "folHlink": "#800080",
    }
    info = _find_zip_info(lookup, "ppt/theme/theme1.xml")
    if info is not None:
        try:
            root = _xml_fromstring(_read_zip_member(zf, info, budget))
            for elem in root.iter():
                if _local(elem.tag) == "clrScheme":
                    for ch in elem:
                        cname = _local(ch.tag)
                        resolved = _resolve_ooxml_color(ch, theme_colors)
                        if resolved:
                            theme_colors[cname] = resolved
                    break
        except _UnsafeXmlError:
            raise
        except (OfficeProblem, ET.ParseError):
            pass
    theme_colors["tx1"] = theme_colors["dk1"]
    theme_colors["bg1"] = theme_colors["lt1"]
    theme_colors["tx2"] = theme_colors["dk2"]
    theme_colors["bg2"] = theme_colors["lt2"]
    return theme_colors


def _pptx_slide_sort_key(name):
    m = _PPTX_SLIDE_NUM_RE.search(name)
    return _safe_int(m.group(1), 0) if m else 0


def _pptx_ordered_slides(zf, lookup, budget):
    pres_info = _find_zip_info(lookup, "ppt/presentation.xml")
    rels_info = _find_zip_info(lookup, "ppt/_rels/presentation.xml.rels")
    slide_cx = 12192000  # 16:9 default (960 pt)
    slide_cy = 6858000   # 540 pt
    ordered = []

    if pres_info is not None:
        try:
            pres_root = _xml_fromstring(_read_zip_member(zf, pres_info, budget))
            for elem in pres_root.iter():
                if _local(elem.tag) == "sldSz":
                    cx = _safe_int(elem.attrib.get("cx", "0"), 0)
                    cy = _safe_int(elem.attrib.get("cy", "0"), 0)
                    if cx > 0 and cy > 0:
                        slide_cx, slide_cy = cx, cy
                    break
            rel_map = {}
            if rels_info is not None:
                rels_root = _xml_fromstring(_read_zip_member(zf, rels_info, budget))
                for rel in rels_root:
                    rid = rel.attrib.get("Id")
                    target = rel.attrib.get("Target", "")
                    if rid and target:
                        rel_map[rid] = target
            seen = set()
            for sld_id in pres_root.iter():
                if _local(sld_id.tag) != "sldId":
                    continue
                rid = _attr_rel_id(sld_id, "id", "")
                target = rel_map.get(rid, "")
                if not target:
                    continue
                sinfo = _normalize_ooxml_target("ppt", target, lookup)
                if sinfo is not None and sinfo.filename not in seen:
                    seen.add(sinfo.filename)
                    ordered.append(sinfo)
        except _UnsafeXmlError:
            raise
        except (OfficeProblem, ET.ParseError):
            pass

    if not ordered:
        cands = [
            info for info in zf.infolist()
            if re.match(r"^ppt/slides/slide\d+\.xml$", posixpath.normpath(info.filename.lstrip("/")), re.I)
        ]
        cands.sort(key=lambda inf: _pptx_slide_sort_key(inf.filename))
        ordered = cands

    return ordered, slide_cx, slide_cy


def _pptx_extract_bg(root, theme_colors):
    for elem in root.iter():
        if _local(elem.tag) == "bg":
            for sub in elem:
                sl = _local(sub.tag)
                if sl == "bgPr":
                    for fch in sub:
                        fl = _local(fch.tag)
                        if fl == "solidFill":
                            c = _resolve_ooxml_color(fch, theme_colors)
                            if c:
                                return c
                        elif fl == "gradFill":
                            for gs in fch.iter():
                                if _local(gs.tag) == "gs":
                                    c = _resolve_ooxml_color(gs, theme_colors)
                                    if c:
                                        return c
                elif sl == "bgRef":
                    c = _resolve_ooxml_color(sub, theme_colors)
                    if c:
                        return c
    return None


def _map_pptx_geom(prst_name):
    pl = (prst_name or "").strip().lower()
    if pl in ("ellipse", "oval"):
        return "ellipse"
    if pl in ("roundrect", "sniproundrect"):
        return "roundRect"
    if pl in ("line", "straightconnector1"):
        return "line"
    return "rect"


def _pptx_extract_xfrm(elem):
    for ch in elem:
        cl = _local(ch.tag)
        if cl in ("spPr", "grpSpPr", "xfrm"):
            xfrm = ch if cl == "xfrm" else None
            if xfrm is None:
                for sub in ch:
                    if _local(sub.tag) == "xfrm":
                        xfrm = sub
                        break
            if xfrm is not None:
                off_x = off_y = ext_cx = ext_cy = None
                ch_off_x = ch_off_y = ch_ext_cx = ch_ext_cy = None
                rot_raw = _safe_int(xfrm.attrib.get("rot", "0"), 0)
                rot_deg = round(rot_raw / 60000.0, 4) if rot_raw else 0.0
                flip_h = (xfrm.attrib.get("flipH") or "").strip().lower() in ("1", "true")
                flip_v = (xfrm.attrib.get("flipV") or "").strip().lower() in ("1", "true")
                for xch in xfrm:
                    xl = _local(xch.tag)
                    if xl == "off":
                        ox = _safe_int(xch.attrib.get("x", "0"))
                        oy = _safe_int(xch.attrib.get("y", "0"))
                        if ox is not None and oy is not None:
                            off_x, off_y = ox, oy
                    elif xl == "ext":
                        ecx = _safe_int(xch.attrib.get("cx", "0"))
                        ecy = _safe_int(xch.attrib.get("cy", "0"))
                        if ecx is not None and ecy is not None:
                            ext_cx, ext_cy = ecx, ecy
                    elif xl == "chOff":
                        cox = _safe_int(xch.attrib.get("x", "0"))
                        coy = _safe_int(xch.attrib.get("y", "0"))
                        if cox is not None and coy is not None:
                            ch_off_x, ch_off_y = cox, coy
                    elif xl == "chExt":
                        cecx = _safe_int(xch.attrib.get("cx", "0"))
                        cecy = _safe_int(xch.attrib.get("cy", "0"))
                        if cecx is not None and cecy is not None:
                            ch_ext_cx, ch_ext_cy = cecx, cecy
                return (
                    off_x, off_y, ext_cx, ext_cy,
                    ch_off_x, ch_off_y, ch_ext_cx, ch_ext_cy,
                    rot_deg, flip_h, flip_v,
                )
    return None


def _map_emu_box(x, y, cx, cy, xform_stack, slide_cx, slide_cy):
    fx, fy, fw, fh = float(x), float(y), float(cx), float(cy)
    for gx, gy, gw, gh, chx, chy, chw, chh in reversed(xform_stack):
        sx = gw / chw if chw else 1.0
        sy = gh / chh if chh else 1.0
        fx = gx + (fx - chx) * sx
        fy = gy + (fy - chy) * sy
        fw *= sx
        fh *= sy
    nx = max(0.0, min(1.0, fx / float(slide_cx)))
    ny = max(0.0, min(1.0, fy / float(slide_cy)))
    nw = max(0.01, min(1.0 - nx, fw / float(slide_cx)))
    nh = max(0.01, min(1.0 - ny, fh / float(slide_cy)))
    return round(nx, 4), round(ny, 4), round(nw, 4), round(nh, 4)


def _slide_canvas_dims(w_pt, h_pt, target_long_edge=1600.0):
    w = float(w_pt) if w_pt and w_pt > 0 else 960.0
    h = float(h_pt) if h_pt and h_pt > 0 else 540.0
    scale = target_long_edge / max(w, h)
    return round(w * scale, 2), round(h * scale, 2), round(h, 2)


def _extract_chart_text(elem):
    parts = []
    for node in elem.iter():
        ln = _local(node.tag)
        if ln in ("t", "v") and node.text:
            parts.append(node.text)
    return " ".join(" ".join(parts).split()).strip()


def _extract_chart_pts(container, numeric=False, max_pts=24):
    """Extract ordered cache/literal points from c:strCache/c:numCache/c:strLit/c:numLit."""
    cache = None
    for ch in container.iter():
        if _local(ch.tag) in ("strCache", "numCache", "strLit", "numLit"):
            cache = ch
            break
    if cache is None:
        return []
    indexed = []
    seq_idx = 0
    for pt in cache:
        if _local(pt.tag) != "pt":
            continue
        idx = _safe_int(pt.attrib.get("idx", ""), seq_idx, max_digits=6)
        seq_idx += 1
        if idx < 0 or idx > 4096:
            continue
        v_txt = ""
        for sub in pt:
            if _local(sub.tag) == "v" and sub.text is not None:
                v_txt = sub.text.strip()
                break
        if numeric:
            try:
                fval = float(v_txt)
                val = fval if math.isfinite(fval) else None
            except ValueError:
                val = None
        else:
            val = v_txt
        indexed.append((idx, val))
    if not indexed:
        return []
    indexed.sort(key=lambda pair: pair[0])
    max_idx = min(indexed[-1][0], max_pts - 1)
    out = [None if numeric else "" for _ in range(max_idx + 1)]
    for idx, val in indexed:
        if 0 <= idx <= max_idx:
            out[idx] = val
    return out


def _parse_pptx_chart(zf, slide_dir, slide_rels, chart_rid, lookup, budget):
    result = {"title": "", "chartType": "unsupported", "categories": [], "series": []}
    if not chart_rid or chart_rid not in slide_rels:
        return result
    cinfo = _normalize_ooxml_target(slide_dir, slide_rels[chart_rid], lookup)
    if cinfo is None:
        return result
    try:
        croot = _xml_fromstring(_read_zip_member(zf, cinfo, budget))
    except _UnsafeXmlError:
        raise
    except (OfficeProblem, ET.ParseError):
        return result

    chart_elem = None
    for el in croot.iter():
        if _local(el.tag) == "chart":
            chart_elem = el
            break
    if chart_elem is None:
        return result

    for ch in chart_elem:
        if _local(ch.tag) == "title":
            result["title"] = _extract_chart_text(ch)
            break

    plot_area = None
    for ch in chart_elem:
        if _local(ch.tag) == "plotArea":
            plot_area = ch
            break
    if plot_area is None:
        return result

    plot_node = None
    chart_type = "unsupported"
    for ch in plot_area:
        ln = _local(ch.tag)
        if ln in ("barChart", "bar3DChart"):
            plot_node = ch
            bar_dir = "col"
            for sub in ch:
                if _local(sub.tag) == "barDir":
                    v = sub.attrib.get("val", "").strip().lower()
                    if v in ("bar", "col"):
                        bar_dir = v
                    break
            chart_type = bar_dir
            break
        elif ln in ("lineChart", "line3DChart", "areaChart", "area3DChart"):
            plot_node = ch
            chart_type = "line"
            break
        elif ln.endswith("Chart"):
            plot_node = ch
            chart_type = "unsupported"
            break

    result["chartType"] = chart_type
    if plot_node is None or chart_type == "unsupported":
        return result

    categories = []
    series_list = []
    for ch in plot_node:
        if _local(ch.tag) != "ser":
            continue
        if len(series_list) >= 4:
            break
        sname = ""
        cats = []
        vals = []
        for sub in ch:
            sl = _local(sub.tag)
            if sl == "tx":
                sname = _extract_chart_text(sub)
            elif sl == "cat":
                cats = _extract_chart_pts(sub, numeric=False, max_pts=24)
            elif sl == "val":
                vals = _extract_chart_pts(sub, numeric=True, max_pts=24)
        if cats and not categories:
            categories = cats
        if any(v is not None for v in vals):
            series_list.append({"name": sname, "values": vals})

    result["categories"] = categories
    result["series"] = series_list
    return result


def _read_pptx_presentation(source_path, include_visual=False, target_page=None):
    preflight_office_zip(source_path, required_xml=None)
    budget = [0]
    try:
        zf = zipfile.ZipFile(source_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise OfficeProblem("This presentation archive is damaged or unreadable: {}".format(exc))

    with zf:
        lookup = _build_zip_lookup(zf)
        theme_colors = _parse_pptx_theme(zf, lookup, budget)
        slide_infos, slide_cx, slide_cy = _pptx_ordered_slides(zf, lookup, budget)
        total = len(slide_infos)
        slide_w_px, slide_h_px, slide_pt_h = _slide_canvas_dims(slide_cx / 12700.0, slide_cy / 12700.0)

        single_target = None
        if include_visual and target_page is not None and total > 0:
            single_target = min(max(1, int(target_page)), total)

        # Optional master background fallback
        master_bg = None
        master_info = _find_zip_info(lookup, "ppt/slideMasters/slideMaster1.xml")
        if master_info is not None:
            try:
                mroot = _xml_fromstring(_read_zip_member(zf, master_info, budget))
                master_bg = _pptx_extract_bg(mroot, theme_colors)
            except _UnsafeXmlError:
                raise
            except (OfficeProblem, ET.ParseError):
                pass

        slides = []
        for idx, sinfo in enumerate(slide_infos, 1):
            if single_target is not None and idx != single_target:
                slides.append({
                    "number": idx,
                    "title": "Slide {}".format(idx),
                    "text": "",
                    "notes": "",
                })
                continue

            try:
                root = _xml_fromstring(_read_zip_member(zf, sinfo, budget))
            except _UnsafeXmlError:
                raise
            except (OfficeProblem, ET.ParseError):
                placeholder = {
                    "number": idx,
                    "title": "Slide {}".format(idx),
                    "text": "",
                    "notes": "",
                }
                if include_visual:
                    placeholder["visual"] = {
                        "width": slide_w_px,
                        "height": slide_h_px,
                        "ptHeight": slide_pt_h,
                        "bgColor": master_bg or "#FFFFFF",
                        "number": idx,
                        "total": total,
                        "title": placeholder["title"],
                        "text": "",
                        "shapes": [],
                    }
                slides.append(placeholder)
                continue

            slide_bg = _pptx_extract_bg(root, theme_colors) or master_bg or "#FFFFFF"
            default_text_color = "#F5F5F7" if _is_dark_hex(slide_bg) else "#1C1C1E"

            # Parse slide relationships (images + notesSlide)
            slide_dir = posixpath.dirname(sinfo.filename)
            slide_base = posixpath.basename(sinfo.filename)
            rels_path = posixpath.join(slide_dir, "_rels", slide_base + ".rels")
            slide_rels = {}
            rels_info = _find_zip_info(lookup, rels_path)
            if rels_info is not None:
                try:
                    rels_root = _xml_fromstring(_read_zip_member(zf, rels_info, budget))
                    for rel in rels_root:
                        rid = rel.attrib.get("Id")
                        target = rel.attrib.get("Target", "")
                        if rid and target:
                            slide_rels[rid] = target
                except _UnsafeXmlError:
                    raise
                except (OfficeProblem, ET.ParseError):
                    pass

            title = ""
            body_lines = []
            shapes = []
            slide_img_count = [0]
            img_budget = [0] if single_target is not None else budget
            fallback_y = [0.24]

            def _walk_sp_tree(tree_el, xform_stack, depth=1):
                _check_xml_depth(depth)
                nonlocal title
                for child in tree_el:
                    cl = _local(child.tag)
                    if cl == "grpSp":
                        xf = _pptx_extract_xfrm(child)
                        next_stack = list(xform_stack)
                        if xf is not None and xf[2] and xf[3]:
                            ox, oy, ecx, ecy, cox, coy, cecx, cecy = xf[:8]
                            next_stack.append((
                                float(ox or 0), float(oy or 0), float(ecx), float(ecy),
                                float(cox or 0), float(coy or 0),
                                float(cecx if cecx else ecx), float(cecy if cecy else ecy),
                            ))
                        _walk_sp_tree(child, next_stack, depth + 1)
                    elif cl == "sp":
                        ph_type = ""
                        for sub in child:
                            if _local(sub.tag) == "nvSpPr":
                                for ph in sub.iter():
                                    if _local(ph.tag) == "ph":
                                        ph_type = ph.attrib.get("type", "body")
                                        break
                                break
                        is_title = ph_type in ("title", "ctrTitle")
                        is_subtitle = ph_type == "subTitle"

                        xf = _pptx_extract_xfrm(child)
                        rot_deg = xf[8] if xf is not None else 0.0
                        flip_h = xf[9] if xf is not None else False
                        flip_v = xf[10] if xf is not None else False
                        if xf is not None and xf[0] is not None and (xf[2] or xf[3]):
                            nx, ny, nw, nh = _map_emu_box(xf[0], xf[1], xf[2] or 0, xf[3] or 0, xform_stack, slide_cx, slide_cy)
                        elif is_title:
                            nx, ny, nw, nh = 0.07, 0.06, 0.86, 0.16
                        elif is_subtitle:
                            nx, ny, nw, nh = 0.07, 0.24, 0.86, 0.12
                        else:
                            nx, ny, nw, nh = 0.07, min(0.75, fallback_y[0]), 0.86, 0.56
                            fallback_y[0] += 0.16

                        fill_color = None
                        stroke_color = None
                        has_no_fill = False
                        prst_name = ""
                        for sub in child:
                            if _local(sub.tag) == "spPr":
                                for fch in sub:
                                    fl = _local(fch.tag)
                                    if fl == "noFill":
                                        has_no_fill = True
                                    elif fl == "solidFill":
                                        fill_color = _resolve_ooxml_color(fch, theme_colors)
                                    elif fl == "ln":
                                        for lch in fch:
                                            if _local(lch.tag) == "solidFill":
                                                stroke_color = _resolve_ooxml_color(lch, theme_colors)
                                    elif fl == "prstGeom":
                                        prst_name = (fch.attrib.get("prst") or "").strip()
                            elif _local(sub.tag) == "style" and not fill_color and not has_no_fill:
                                for sch in sub:
                                    if _local(sch.tag) == "fillRef" and sch.attrib.get("idx", "0") != "0":
                                        fill_color = _resolve_ooxml_color(sch, theme_colors)

                        geom = _map_pptx_geom(prst_name)

                        tx_body = None
                        for sub in child:
                            if _local(sub.tag) == "txBody":
                                tx_body = sub
                                break

                        para_objs = []
                        plain_lines = []
                        shape_txt_default = ("#F5F5F7" if _is_dark_hex(fill_color) else "#1C1C1E") if fill_color else default_text_color
                        default_sz = 32.0 if is_title else (22.0 if is_subtitle else 16.0)

                        if tx_body is not None:
                            for para in tx_body:
                                if _local(para.tag) != "p":
                                    continue
                                p_text_parts = []
                                p_bold = is_title
                                p_italic = False
                                p_size = default_sz
                                p_color = shape_txt_default
                                p_bullet = False
                                p_level = 0
                                p_align = "left"
                                got_run_style = False

                                for pch in para:
                                    pl = _local(pch.tag)
                                    if pl == "pPr":
                                        p_level = _safe_int(pch.attrib.get("lvl", "0"), 0)
                                        algn = pch.attrib.get("algn", "")
                                        if algn == "ctr":
                                            p_align = "center"
                                        elif algn == "r":
                                            p_align = "right"
                                        bu_none = False
                                        for bch in pch:
                                            bl = _local(bch.tag)
                                            if bl == "buNone":
                                                bu_none = True
                                            elif bl in ("buChar", "buAutoNum", "buBlip"):
                                                p_bullet = True
                                            elif bl == "defRPr":
                                                sz_v = _safe_int(bch.attrib.get("sz"))
                                                if sz_v is not None and sz_v > 0:
                                                    p_size = sz_v / 100.0
                                        if bu_none:
                                            p_bullet = False
                                    elif pl == "r":
                                        r_txt = ""
                                        rpr = None
                                        for rch in pch:
                                            rl = _local(rch.tag)
                                            if rl == "rPr":
                                                rpr = rch
                                            elif rl == "t" and rch.text:
                                                r_txt += rch.text
                                        if r_txt:
                                            p_text_parts.append(r_txt)
                                            if rpr is not None and not got_run_style:
                                                got_run_style = True
                                                sz_v = _safe_int(rpr.attrib.get("sz"))
                                                if sz_v is not None and sz_v > 0:
                                                    p_size = sz_v / 100.0
                                                if "b" in rpr.attrib:
                                                    p_bold = rpr.attrib.get("b") in ("1", "true", "True")
                                                if "i" in rpr.attrib:
                                                    p_italic = rpr.attrib.get("i") in ("1", "true", "True")
                                                for rc in rpr:
                                                    if _local(rc.tag) == "solidFill":
                                                        c = _resolve_ooxml_color(rc, theme_colors)
                                                        if c:
                                                            p_color = c
                                    elif pl == "fld":
                                        for t_el in pch.iter():
                                            if _local(t_el.tag) == "t" and t_el.text:
                                                p_text_parts.append(t_el.text)
                                    elif pl == "br":
                                        p_text_parts.append("\n")

                                line = "".join(p_text_parts).strip()
                                if line:
                                    plain_lines.append(line)
                                    para_objs.append({
                                        "text": line,
                                        "fontSize": p_size,
                                        "color": p_color,
                                        "bold": p_bold,
                                        "italic": p_italic,
                                        "bullet": p_bullet,
                                        "level": p_level,
                                        "align": p_align,
                                    })

                        if plain_lines:
                            if (is_title or is_subtitle) and not title:
                                title = plain_lines[0]
                                if len(plain_lines) > 1:
                                    body_lines.extend(plain_lines[1:])
                            else:
                                body_lines.extend(plain_lines)

                        if include_visual and (para_objs or fill_color or stroke_color):
                            shapes.append({
                                "kind": "text" if para_objs else "rect",
                                "geom": geom,
                                "x": nx, "y": ny, "w": nw, "h": nh,
                                "rot": rot_deg,
                                "flipH": flip_h,
                                "flipV": flip_v,
                                "fillColor": fill_color,
                                "strokeColor": stroke_color,
                                "isTitle": is_title,
                                "paragraphs": para_objs,
                            })
                    elif cl == "cxnSp" and include_visual:
                        xf = _pptx_extract_xfrm(child)
                        if xf is not None and xf[0] is not None and (xf[2] or xf[3]):
                            nx, ny, nw, nh = _map_emu_box(xf[0], xf[1], xf[2] or 0, xf[3] or 0, xform_stack, slide_cx, slide_cy)
                            rot_deg, flip_h, flip_v = xf[8], xf[9], xf[10]
                            stroke_color = None
                            prst_name = "line"
                            for sub in child:
                                if _local(sub.tag) == "spPr":
                                    for fch in sub:
                                        fl = _local(fch.tag)
                                        if fl == "ln":
                                            for lch in fch:
                                                if _local(lch.tag) == "solidFill":
                                                    stroke_color = _resolve_ooxml_color(lch, theme_colors)
                                        elif fl == "prstGeom":
                                            prst_name = (fch.attrib.get("prst") or "line").strip()
                            shapes.append({
                                "kind": "rect",
                                "geom": _map_pptx_geom(prst_name),
                                "x": nx, "y": ny, "w": nw, "h": nh,
                                "rot": rot_deg,
                                "flipH": flip_h,
                                "flipV": flip_v,
                                "fillColor": None,
                                "strokeColor": stroke_color or default_text_color,
                                "isTitle": False,
                                "paragraphs": [],
                            })
                    elif cl == "pic" and include_visual:
                        if slide_img_count[0] >= MAX_SLIDE_IMAGES:
                            continue
                        xf = _pptx_extract_xfrm(child)
                        rot_deg = xf[8] if xf is not None else 0.0
                        flip_h = xf[9] if xf is not None else False
                        flip_v = xf[10] if xf is not None else False
                        if xf is not None and xf[0] is not None and xf[2]:
                            nx, ny, nw, nh = _map_emu_box(xf[0], xf[1], xf[2], xf[3], xform_stack, slide_cx, slide_cy)
                        else:
                            nx, ny, nw, nh = 0.1, 0.2, 0.8, 0.6
                        rid = ""
                        for sub in child.iter():
                            if _local(sub.tag) == "blip":
                                rid = _attr_rel_id(sub, "embed", "")
                                if rid:
                                    break
                        if rid and rid in slide_rels:
                            img_info = _normalize_ooxml_target(slide_dir, slide_rels[rid], lookup)
                            if img_info is not None:
                                ext = Path(img_info.filename).suffix.lower()
                                if ext in IMAGE_EXTS:
                                    try:
                                        img_bytes = _read_zip_member(zf, img_info, img_budget, max_single=MAX_SINGLE_IMAGE)
                                        slide_img_count[0] += 1
                                        shapes.append({
                                            "kind": "image",
                                            "x": nx, "y": ny, "w": nw, "h": nh,
                                            "rot": rot_deg,
                                            "flipH": flip_h,
                                            "flipV": flip_v,
                                            "bytes": img_bytes,
                                            "ext": ext,
                                        })
                                    except OfficeProblem:
                                        pass
                    elif cl == "graphicFrame":
                        xf = _pptx_extract_xfrm(child)
                        rot_deg = xf[8] if xf is not None else 0.0
                        flip_h = xf[9] if xf is not None else False
                        flip_v = xf[10] if xf is not None else False
                        if xf is not None and xf[0] is not None and xf[2]:
                            nx, ny, nw, nh = _map_emu_box(xf[0], xf[1], xf[2], xf[3], xform_stack, slide_cx, slide_cy)
                        else:
                            nx, ny, nw, nh = 0.08, 0.25, 0.84, 0.55
                        found_table = False
                        for tbl in child.iter():
                            if _local(tbl.tag) != "tbl":
                                continue
                            found_table = True
                            trows = []
                            for tr in tbl:
                                if _local(tr.tag) != "tr":
                                    continue
                                row_cells = []
                                for tc in tr:
                                    if _local(tc.tag) != "tc":
                                        continue
                                    cell_txt = " ".join(
                                        "".join(t.text or "" for t in tc.iter() if _local(t.tag) == "t").split()
                                    )
                                    row_cells.append(cell_txt)
                                if any(row_cells):
                                    trows.append(row_cells)
                                    body_lines.append(" | ".join(row_cells))
                            if include_visual and trows:
                                shapes.append({
                                    "kind": "table",
                                    "x": nx, "y": ny, "w": nw, "h": nh,
                                    "rot": rot_deg,
                                    "flipH": flip_h,
                                    "flipV": flip_v,
                                    "rows": trows,
                                    "headerFill": theme_colors.get("accent1"),
                                })
                        if not found_table:
                            chart_el = None
                            for el in child.iter():
                                if _local(el.tag) == "chart":
                                    chart_el = el
                                    break
                            if chart_el is not None:
                                chart_rid = _attr_rel_id(chart_el, "id", "")
                                chart_data = _parse_pptx_chart(zf, slide_dir, slide_rels, chart_rid, lookup, budget)
                                ctitle = chart_data.get("title", "")
                                cseries = chart_data.get("series", [])
                                ccats = chart_data.get("categories", [])
                                if ctitle or cseries:
                                    summary_parts = []
                                    for ser in cseries:
                                        vals = ser.get("values", [])
                                        pts = []
                                        for idx, val in enumerate(vals):
                                            if val is None:
                                                continue
                                            lbl = ccats[idx] if idx < len(ccats) and ccats[idx] else str(idx + 1)
                                            vtxt = str(int(val)) if float(val).is_integer() else "{:.2f}".format(val).rstrip("0").rstrip(".")
                                            pts.append("{} {}".format(lbl, vtxt))
                                        if pts:
                                            sname = ser.get("name", "")
                                            summary_parts.append(
                                                "{}: {}".format(sname, ", ".join(pts)) if sname else ", ".join(pts)
                                            )
                                    if ctitle and summary_parts:
                                        body_lines.append("{}: {}".format(ctitle, " | ".join(summary_parts)))
                                    elif ctitle:
                                        body_lines.append(ctitle)
                                    elif summary_parts:
                                        body_lines.append(" | ".join(summary_parts))
                                if include_visual:
                                    shapes.append({
                                        "kind": "chart",
                                        "x": nx, "y": ny, "w": nw, "h": nh,
                                        "rot": rot_deg,
                                        "flipH": flip_h,
                                        "flipV": flip_v,
                                        "title": ctitle,
                                        "chartType": chart_data.get("chartType", "unsupported"),
                                        "categories": ccats,
                                        "series": cseries,
                                    })

            sp_tree = None
            for elem in root.iter():
                if _local(elem.tag) == "spTree":
                    sp_tree = elem
                    break
            if sp_tree is not None:
                _walk_sp_tree(sp_tree, [])

            # Speaker notes from notesSlide*.xml
            notes = ""
            for target in slide_rels.values():
                if "notesslide" in target.lower():
                    ninfo = _normalize_ooxml_target(slide_dir, target, lookup)
                    if ninfo is not None:
                        try:
                            nroot = _xml_fromstring(_read_zip_member(zf, ninfo, budget))
                            nlines = []
                            for sp in nroot.iter():
                                if _local(sp.tag) != "sp":
                                    continue
                                is_sld_num = False
                                for ph in sp.iter():
                                    if _local(ph.tag) == "ph" and ph.attrib.get("type") in ("sldNum", "sldImg", "hdr", "ftr", "dt"):
                                        is_sld_num = True
                                        break
                                if is_sld_num:
                                    continue
                                for para in sp.iter():
                                    if _local(para.tag) == "p":
                                        nt = "".join(t.text or "" for t in para.iter() if _local(t.tag) == "t").strip()
                                        if nt and not nt.isdigit():
                                            nlines.append(nt)
                            notes = "\n".join(nlines)
                        except _UnsafeXmlError:
                            raise
                        except (OfficeProblem, ET.ParseError):
                            pass
                    break

            final_title = title or "Slide {}".format(idx)
            final_text = "\n".join(body_lines)
            slide_rec = {
                "number": idx,
                "title": final_title,
                "text": final_text,
                "notes": notes,
            }
            if include_visual:
                slide_rec["visual"] = {
                    "width": slide_w_px,
                    "height": slide_h_px,
                    "ptHeight": slide_pt_h,
                    "bgColor": slide_bg,
                    "number": idx,
                    "total": total,
                    "title": final_title,
                    "text": final_text,
                    "shapes": shapes,
                }
            slides.append(slide_rec)

    return {"format": "PPTX", "slides": slides}


def _parse_odf_length_pt(val_str):
    if not val_str:
        return None
    m = re.match(r"^\s*(-?\d+(?:\.\d+)?)\s*(cm|mm|in|pt|px)?\s*$", val_str, re.I)
    if not m:
        return None
    num = float(m.group(1))
    unit = (m.group(2) or "pt").lower()
    if unit == "cm":
        return num * 28.3464567
    if unit == "mm":
        return num * 2.83464567
    if unit == "in":
        return num * 72.0
    if unit == "px":
        return num * 0.75
    return num


def _read_odp_presentation(source_path, include_visual=False, target_page=None):
    preflight_office_zip(source_path, required_xml="content.xml")
    budget = [0]
    try:
        zf = zipfile.ZipFile(source_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise OfficeProblem("This OpenDocument presentation is damaged or unreadable: {}".format(exc))

    with zf:
        lookup = _build_zip_lookup(zf)
        page_w = 793.70  # 28 cm default (16:9-ish ODP)
        page_h = 446.46  # 15.75 cm
        bg_color = "#FFFFFF"

        styles_info = _find_zip_info(lookup, "styles.xml")
        if styles_info is not None:
            try:
                sroot = _xml_fromstring(_read_zip_member(zf, styles_info, budget))
                for elem in sroot.iter():
                    el = _local(elem.tag)
                    if el == "page-layout-properties":
                        pw = _parse_odf_length_pt(_attr_local(elem, "page-width", ""))
                        ph = _parse_odf_length_pt(_attr_local(elem, "page-height", ""))
                        if pw and ph and pw > 0 and ph > 0:
                            page_w, page_h = round(pw, 2), round(ph, 2)
                    elif el == "drawing-page-properties":
                        fc = _attr_local(elem, "fill-color", "")
                        if fc.startswith("#") and len(fc) == 7:
                            bg_color = fc.upper()
            except _UnsafeXmlError:
                raise
            except (OfficeProblem, ET.ParseError):
                pass

        content_info = _find_zip_info(lookup, "content.xml")
        if content_info is None:
            raise OfficeProblem("This OpenDocument presentation has no readable slides.")
        try:
            root = _xml_fromstring(_read_zip_member(zf, content_info, budget))
        except ET.ParseError as exc:
            raise OfficeProblem("This OpenDocument presentation XML is malformed: {}".format(exc))

        pages = [el for el in root.iter() if _local(el.tag) == "page"]
        total = len(pages)
        single_target = None
        if include_visual and target_page is not None and total > 0:
            single_target = min(max(1, int(target_page)), total)
        slides = []

        for idx, page in enumerate(pages, 1):
            if single_target is not None and idx != single_target:
                slides.append({
                    "number": idx,
                    "title": "Slide {}".format(idx),
                    "text": "",
                    "notes": "",
                })
                continue

            # Strictly separate <presentation:notes> subtree from body elements
            notes_el = None
            for ch in page:
                if _local(ch.tag) == "notes":
                    notes_el = ch
                    break
            note_lines = []
            if notes_el is not None:
                for p in notes_el.iter():
                    if _local(p.tag) == "p":
                        nt = "".join(p.itertext()).strip()
                        if nt:
                            note_lines.append(nt)

            title = ""
            body_lines = []
            shapes = []
            slide_imgs = 0
            img_budget = [0] if single_target is not None else budget
            fallback_y = 0.08
            default_txt_color = "#F5F5F7" if _is_dark_hex(bg_color) else "#1C1C1E"

            def _walk_odp_nodes(container, depth=1):
                _check_xml_depth(depth)
                nonlocal title, slide_imgs, fallback_y
                for ch in container:
                    cl = _local(ch.tag)
                    if cl == "notes":
                        continue
                    if cl == "g":
                        _walk_odp_nodes(ch, depth + 1)
                        continue
                    if cl != "frame":
                        continue
                    pclass = _attr_local(ch, "class", "").lower()
                    is_title = pclass in ("title", "subtitle")
                    fx = _parse_odf_length_pt(_attr_local(ch, "x", ""))
                    fy = _parse_odf_length_pt(_attr_local(ch, "y", ""))
                    fw = _parse_odf_length_pt(_attr_local(ch, "width", ""))
                    fh = _parse_odf_length_pt(_attr_local(ch, "height", ""))
                    if fx is not None and fy is not None and fw and fh:
                        nx = round(max(0.0, min(1.0, fx / page_w)), 4)
                        ny = round(max(0.0, min(1.0, fy / page_h)), 4)
                        nw = round(max(0.01, min(1.0 - nx, fw / page_w)), 4)
                        nh = round(max(0.01, min(1.0 - ny, fh / page_h)), 4)
                    else:
                        nx, ny, nw, nh = 0.07, min(0.75, fallback_y), 0.86, 0.22
                        fallback_y += 0.24

                    for fchild in ch:
                        fcl = _local(fchild.tag)
                        if fcl == "text-box":
                            para_objs = []
                            frame_lines = []
                            for p in fchild.iter():
                                if _local(p.tag) == "p":
                                    txt = "".join(p.itertext()).strip()
                                    if txt:
                                        frame_lines.append(txt)
                                        para_objs.append({
                                            "text": txt,
                                            "fontSize": 30.0 if (is_title or (not title and len(para_objs) == 0)) else 16.0,
                                            "color": default_txt_color,
                                            "bold": is_title or (not title and len(para_objs) == 0),
                                            "italic": False,
                                            "bullet": False,
                                            "level": 0,
                                            "align": "left",
                                        })
                            if frame_lines:
                                if is_title and not title:
                                    title = frame_lines[0]
                                    body_lines.extend(frame_lines[1:])
                                else:
                                    body_lines.extend(frame_lines)
                                if include_visual:
                                    shapes.append({
                                        "kind": "text",
                                        "x": nx, "y": ny, "w": nw, "h": nh,
                                        "fillColor": None,
                                        "strokeColor": None,
                                        "isTitle": is_title,
                                        "paragraphs": para_objs,
                                    })
                        elif fcl == "table":
                            trows = []
                            for tr in fchild.iter():
                                if _local(tr.tag) != "table-row":
                                    continue
                                rcells = []
                                for tc in tr:
                                    tcl = _local(tc.tag)
                                    if tcl not in ("table-cell", "covered-table-cell"):
                                        continue
                                    rep = max(1, min(MAX_COLS, _safe_int(_attr_local(tc, "number-columns-repeated", "1"), 1)))
                                    ct = "" if tcl == "covered-table-cell" else " ".join("".join(tc.itertext()).split())
                                    rcells.extend([ct] * min(rep, max(0, MAX_COLS - len(rcells))))
                                if any(rcells):
                                    trows.append(rcells)
                                    body_lines.append(" | ".join(rcells))
                            if include_visual and trows:
                                shapes.append({
                                    "kind": "table",
                                    "x": nx, "y": ny, "w": nw, "h": nh,
                                    "rows": trows,
                                    "headerFill": "#4F81BD",
                                })
                        elif fcl == "image" and include_visual and slide_imgs < MAX_SLIDE_IMAGES:
                            href = _attr_local(fchild, "href", "")
                            img_info = _find_zip_info(lookup, href) if href else None
                            if img_info is not None:
                                ext = Path(img_info.filename).suffix.lower()
                                if ext in IMAGE_EXTS:
                                    try:
                                        raw_img = _read_zip_member(zf, img_info, img_budget, max_single=MAX_SINGLE_IMAGE)
                                        slide_imgs += 1
                                        shapes.append({
                                            "kind": "image",
                                            "x": nx, "y": ny, "w": nw, "h": nh,
                                            "bytes": raw_img,
                                            "ext": ext,
                                        })
                                    except OfficeProblem:
                                        pass

            _walk_odp_nodes(page)

            if not title and body_lines:
                title = body_lines[0]
                body_lines = body_lines[1:]
            final_title = title or "Slide {}".format(idx)
            final_text = "\n".join(body_lines)
            slide_rec = {
                "number": idx,
                "title": final_title,
                "text": final_text,
                "notes": "\n".join(note_lines),
            }
            if include_visual:
                odp_w_px, odp_h_px, odp_pt_h = _slide_canvas_dims(page_w, page_h)
                slide_rec["visual"] = {
                    "width": odp_w_px,
                    "height": odp_h_px,
                    "ptHeight": odp_pt_h,
                    "bgColor": bg_color,
                    "number": idx,
                    "total": total,
                    "title": final_title,
                    "text": final_text,
                    "shapes": shapes,
                }
            slides.append(slide_rec)

    return {"format": "ODP", "slides": slides}


# Legacy OLE2 .ppt binary parser (MS-PPT)
_PPT_RT_DOCUMENT = 0x03E8
_PPT_RT_DOCUMENT_ATOM = 0x03E9
_PPT_RT_SLIDE = 0x03EE
_PPT_RT_SLIDE_ATOM = 0x03EF
_PPT_RT_NOTES = 0x03F0
_PPT_RT_NOTES_ATOM = 0x03F1
_PPT_RT_SLIDE_PERSIST_ATOM = 0x03F3
_PPT_RT_MAIN_MASTER = 0x03F8
_PPT_RT_TEXT_HEADER_ATOM = 0x0F9F
_PPT_RT_TEXT_CHARS_ATOM = 0x0FA0
_PPT_RT_TEXT_BYTES_ATOM = 0x0FA8
_PPT_RT_SLIDE_LIST_WITH_TEXT = 0x0FF0


def _ppt_clean_text(s):
    s = s.replace("\r\n", "\n").replace("\r", "\n").replace("\x0b", "\n")
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    return "\n".join(lines)


def _ppt_walk_records(buf, start, end, depth=0):
    if depth > 64:
        return
    pos = start
    while pos + 8 <= end:
        ver_inst, rec_type, rec_len = struct.unpack_from("<HHI", buf, pos)
        rec_ver = ver_inst & 0x000F
        rec_inst = (ver_inst >> 4) & 0x0FFF
        payload_start = pos + 8
        payload_end = min(end, payload_start + rec_len)
        yield rec_ver, rec_inst, rec_type, payload_start, payload_end
        pos = payload_end
        if pos <= payload_start - 8:
            break


def _ppt_extract_text_atoms(buf, start, end, depth=0):
    """Recursively collect (text_type, cleaned_text) from a PPT container."""
    out = []
    cur_type = 4  # Other
    for rec_ver, _rec_inst, rec_type, pstart, pend in _ppt_walk_records(buf, start, end, depth):
        if rec_type == _PPT_RT_TEXT_HEADER_ATOM and pend - pstart >= 4:
            cur_type = struct.unpack_from("<I", buf, pstart)[0]
        elif rec_type == _PPT_RT_TEXT_CHARS_ATOM:
            raw = buf[pstart:pend]
            txt = _ppt_clean_text(raw[: (len(raw) // 2) * 2].decode("utf-16-le", errors="replace"))
            if txt:
                out.append((cur_type, txt))
        elif rec_type == _PPT_RT_TEXT_BYTES_ATOM:
            txt = _ppt_clean_text(buf[pstart:pend].decode("cp1252", errors="replace"))
            if txt:
                out.append((cur_type, txt))
        elif rec_ver == 0xF and rec_type != _PPT_RT_MAIN_MASTER:
            out.extend(_ppt_extract_text_atoms(buf, pstart, pend, depth + 1))
    return out


def _read_ppt_presentation(source_path, include_visual=False, target_page=None):
    buf = read_ole2_stream(source_path, ("PowerPoint Document",), max_stream_bytes=MAX_EXPANDED_BYTES)
    if len(buf) < 8:
        raise OfficeProblem("This legacy PowerPoint presentation is empty or damaged.")

    slide_w = 720.0
    slide_h = 540.0

    # Ordered slides from SlideListWithText (instance 0) and notes (instance 2)
    slwt_slides = []      # list of [slide_id, [(text_type, txt), ...]]
    slwt_notes = []       # list of [slide_id, [txt, ...]]
    slide_containers = []  # list of (notes_id_ref, [(text_type, txt), ...])
    notes_containers = []  # list of (slide_id_ref, [txt, ...])

    def _scan_top(start, end, depth=0):
        nonlocal slide_w, slide_h
        for rec_ver, rec_inst, rec_type, pstart, pend in _ppt_walk_records(buf, start, end, depth):
            if rec_type == _PPT_RT_DOCUMENT and rec_ver == 0xF:
                _scan_top(pstart, pend, depth + 1)
            elif rec_type == _PPT_RT_DOCUMENT_ATOM and pend - pstart >= 8:
                sx, sy = struct.unpack_from("<ii", buf, pstart)
                if sx > 0 and sy > 0:
                    slide_w = round(sx / 8.0, 2)
                    slide_h = round(sy / 8.0, 2)
            elif rec_type == _PPT_RT_SLIDE_LIST_WITH_TEXT and rec_ver == 0xF:
                if rec_inst == 0:
                    cur_slide = None
                    cur_type = 4
                    for cv, _ci, ct, cp_s, cp_e in _ppt_walk_records(buf, pstart, pend, depth + 1):
                        if ct == _PPT_RT_SLIDE_PERSIST_ATOM and cp_e - cp_s >= 16:
                            _pref, _flags, _ntxt, slide_id = struct.unpack_from("<IIII", buf, cp_s)
                            cur_slide = [slide_id, []]
                            slwt_slides.append(cur_slide)
                            cur_type = 4
                        elif ct == _PPT_RT_TEXT_HEADER_ATOM and cp_e - cp_s >= 4:
                            cur_type = struct.unpack_from("<I", buf, cp_s)[0]
                        elif ct == _PPT_RT_TEXT_CHARS_ATOM and cur_slide is not None:
                            raw = buf[cp_s:cp_e]
                            txt = _ppt_clean_text(raw[: (len(raw) // 2) * 2].decode("utf-16-le", errors="replace"))
                            if txt:
                                cur_slide[1].append((cur_type, txt))
                        elif ct == _PPT_RT_TEXT_BYTES_ATOM and cur_slide is not None:
                            txt = _ppt_clean_text(buf[cp_s:cp_e].decode("cp1252", errors="replace"))
                            if txt:
                                cur_slide[1].append((cur_type, txt))
                elif rec_inst == 2:
                    cur_note = None
                    for cv, _ci, ct, cp_s, cp_e in _ppt_walk_records(buf, pstart, pend, depth + 1):
                        if ct == _PPT_RT_SLIDE_PERSIST_ATOM and cp_e - cp_s >= 16:
                            _pref, _flags, _ntxt, slide_id = struct.unpack_from("<IIII", buf, cp_s)
                            cur_note = [slide_id, []]
                            slwt_notes.append(cur_note)
                        elif ct == _PPT_RT_TEXT_CHARS_ATOM and cur_note is not None:
                            raw = buf[cp_s:cp_e]
                            txt = _ppt_clean_text(raw[: (len(raw) // 2) * 2].decode("utf-16-le", errors="replace"))
                            if txt:
                                cur_note[1].append(txt)
                        elif ct == _PPT_RT_TEXT_BYTES_ATOM and cur_note is not None:
                            txt = _ppt_clean_text(buf[cp_s:cp_e].decode("cp1252", errors="replace"))
                            if txt:
                                cur_note[1].append(txt)
            elif rec_type == _PPT_RT_SLIDE and rec_ver == 0xF:
                notes_ref = 0
                for _cv, _ci, ct, cp_s, cp_e in _ppt_walk_records(buf, pstart, pend, depth + 1):
                    if ct == _PPT_RT_SLIDE_ATOM and cp_e - cp_s >= 20:
                        # SlideAtom: geom(4) + rgPlaceholderTypes(8) + masterIdRef(4) + notesIdRef(4)
                        notes_ref = struct.unpack_from("<I", buf, cp_s + 16)[0]
                        break
                atoms = _ppt_extract_text_atoms(buf, pstart, pend, depth + 1)
                slide_containers.append((notes_ref, atoms))
            elif rec_type == _PPT_RT_NOTES and rec_ver == 0xF:
                s_ref = 0
                for _cv, _ci, ct, cp_s, cp_e in _ppt_walk_records(buf, pstart, pend, depth + 1):
                    if ct == _PPT_RT_NOTES_ATOM and cp_e - cp_s >= 4:
                        s_ref = struct.unpack_from("<I", buf, cp_s)[0]
                        break
                atoms = _ppt_extract_text_atoms(buf, pstart, pend, depth + 1)
                notes_containers.append((s_ref, [t for _, t in atoms]))

    _scan_top(0, len(buf), 0)

    # Map notes by slide_id when available
    notes_by_sid = {}
    for sid, nlist in slwt_notes:
        if sid and nlist:
            notes_by_sid[sid] = "\n".join(nlist)
    for sid, nlist in notes_containers:
        if sid and nlist:
            existing = notes_by_sid.get(sid, "")
            extra = "\n".join(t for t in nlist if t not in existing)
            if extra:
                notes_by_sid[sid] = (existing + "\n" + extra).strip() if existing else extra

    # Deduplicate slwt_slides by slide_id (latest wins on incremental saves)
    merged_slides = []
    if slwt_slides:
        by_sid = {}
        order = []
        for sid, atoms in slwt_slides:
            if sid not in by_sid:
                order.append(sid)
            by_sid[sid] = list(atoms)
        for i_s, sid in enumerate(order):
            atoms = by_sid[sid]
            # Merge any extra text from matching Slide container (by index if aligned)
            if i_s < len(slide_containers):
                seen_txts = {t for _, t in atoms}
                for tt, txt in slide_containers[i_s][1]:
                    if txt not in seen_txts:
                        atoms.append((tt, txt))
                        seen_txts.add(txt)
            note_txt = notes_by_sid.get(sid, "")
            if not note_txt and i_s < len(notes_containers) and notes_containers[i_s][0] == 0:
                note_txt = "\n".join(notes_containers[i_s][1])
            merged_slides.append((atoms, note_txt))
    elif slide_containers:
        for i_s, (_nref, atoms) in enumerate(slide_containers):
            note_txt = "\n".join(notes_containers[i_s][1]) if i_s < len(notes_containers) else ""
            merged_slides.append((atoms, note_txt))

    total = len(merged_slides)
    single_target = None
    if include_visual and target_page is not None and total > 0:
        single_target = min(max(1, int(target_page)), total)
    slides = []
    for idx, (atoms, note_txt) in enumerate(merged_slides, 1):
        if single_target is not None and idx != single_target:
            slides.append({
                "number": idx,
                "title": "Slide {}".format(idx),
                "text": "",
                "notes": "",
            })
            continue
        title = ""
        body_lines = []
        for ttype, txt in atoms:
            if ttype in (0, 6) and not title:
                parts = txt.splitlines()
                title = parts[0]
                if len(parts) > 1:
                    body_lines.extend(parts[1:])
            else:
                body_lines.append(txt)
        if not title and body_lines:
            first_parts = body_lines[0].splitlines()
            title = first_parts[0]
            rest = first_parts[1:] + body_lines[1:]
            body_lines = rest
        final_title = title or "Slide {}".format(idx)
        final_text = "\n".join(body_lines)
        slide_rec = {
            "number": idx,
            "title": final_title,
            "text": final_text,
            "notes": note_txt,
        }
        if include_visual:
            ppt_w_px, ppt_h_px, ppt_pt_h = _slide_canvas_dims(slide_w, slide_h)
            vis_shapes = []
            vis_shapes.append({
                "kind": "text",
                "x": 0.07, "y": 0.08, "w": 0.86, "h": 0.18,
                "fillColor": None, "strokeColor": None, "isTitle": True,
                "paragraphs": [{
                    "text": final_title,
                    "fontSize": 32.0,
                    "color": "#1C1C1E",
                    "bold": True,
                    "italic": False,
                    "bullet": False,
                    "level": 0,
                    "align": "left",
                }],
            })
            if body_lines:
                b_paras = []
                for ln in final_text.splitlines():
                    if ln.strip():
                        b_paras.append({
                            "text": ln.strip(),
                            "fontSize": 18.0,
                            "color": "#2C2C2E",
                            "bold": False,
                            "italic": False,
                            "bullet": len(body_lines) > 1,
                            "level": 0,
                            "align": "left",
                        })
                if b_paras:
                    vis_shapes.append({
                        "kind": "text",
                        "x": 0.07, "y": 0.28, "w": 0.86, "h": 0.62,
                        "fillColor": None, "strokeColor": None, "isTitle": False,
                        "paragraphs": b_paras,
                    })
            slide_rec["visual"] = {
                "width": ppt_w_px,
                "height": ppt_h_px,
                "ptHeight": ppt_pt_h,
                "bgColor": "#FFFFFF",
                "number": idx,
                "total": total,
                "title": final_title,
                "text": final_text,
                "footerNote": "Text layout preview (legacy .ppt)",
                "shapes": vis_shapes,
            }
        slides.append(slide_rec)

    return {"format": "PPT", "slides": slides}


def read_presentation(source, include_visual=False, target_page=None):
    """Read .pptx, .odp, or legacy OLE2 .ppt presentations in pure Python."""
    source_path = Path(source)
    ext = source_path.suffix.lower().lstrip(".")
    if ext == "pptx":
        return _read_pptx_presentation(source_path, include_visual=include_visual, target_page=target_page)
    if ext == "odp":
        return _read_odp_presentation(source_path, include_visual=include_visual, target_page=target_page)
    if ext == "ppt":
        return _read_ppt_presentation(source_path, include_visual=include_visual, target_page=target_page)
    raise OfficeProblem("Unsupported presentation format: .{}".format(ext))
