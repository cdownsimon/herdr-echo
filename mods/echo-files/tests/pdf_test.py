import contextlib
import hashlib
import importlib.util
import io
import json
import os
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zlib
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
RENDER_PDF_PATH = os.path.join(HERE, "..", "render_pdf.py")
MACOS_DRAW_PATH = os.path.join(HERE, "..", "macos_draw.py")
SPEC = importlib.util.spec_from_file_location("render_pdf", RENDER_PDF_PATH)
pdf = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pdf)

HAS_NATIVE_MACOS = sys.platform == "darwin" and bool(
    getattr(pdf, "macos_draw", None) and getattr(pdf.macos_draw, "AVAILABLE", False)
)
POPPLER = HAS_NATIVE_MACOS or bool(pdf.tool("pdfinfo") and pdf.tool("pdftocairo"))
needs_poppler = unittest.skipUnless(POPPLER, "pdfinfo/pdftocairo or macOS CoreGraphics not available")
needs_macos_draw = unittest.skipUnless(HAS_NATIVE_MACOS, "macOS CoreGraphics not available")


def make_pdf(path, colors=((1, 0, 0), (0, 0, 1))):
    """A minimal valid PDF: one filled-colour page per colour, correct xref."""
    objects = []
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(len(colors)))
    objects.append("<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(colors)} >>")
    for i, (r, g, b) in enumerate(colors):
        content = f"{r} {g} {b} rg\n0 0 200 200 re f\n"
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] "
            f"/Contents {4 + 2 * i} 0 R /Resources << >> >>"
        )
        objects.append(f"<< /Length {len(content)} >>\nstream\n{content}endstream")
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode()
    Path(path).write_bytes(bytes(out))
    return str(path)


def png_size(path):
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    return struct.unpack(">II", data[16:24])


def make_1x1_png(r, g, b, a=255):
    """Build a valid 1x1 RGBA PNG using stdlib zlib + struct."""
    def chunk(ctype, payload):
        body = ctype + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)
    raw = bytes([0, r, g, b, a])
    idat = zlib.compress(raw)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def png_decode_rgb_rows(path):
    """Decode an 8-bit non-interlaced RGB/RGBA PNG to (width, height, bpp, rows)."""
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos = 8
    width = height = bit_depth = color_type = 0
    idat_parts = []
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        payload = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", payload)
            assert bit_depth == 8 and interlace == 0, "unexpected PNG format"
        elif ctype == b"IDAT":
            idat_parts.append(payload)
        elif ctype == b"IEND":
            break
    bpp = {2: 3, 6: 4}[color_type]
    raw = zlib.decompress(b"".join(idat_parts))
    stride = width * bpp
    rows = []
    prev = bytearray(stride)
    offset = 0
    for _ in range(height):
        ftype = raw[offset]
        offset += 1
        scan = bytearray(raw[offset : offset + stride])
        offset += stride
        if ftype == 1:
            for i in range(bpp, stride):
                scan[i] = (scan[i] + scan[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                scan[i] = (scan[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = scan[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                scan[i] = (scan[i] + pr) & 0xFF
        rows.append(bytes(scan))
        prev = scan
    return width, height, bpp, rows


def _assemble_pdf(objects, trailer_extra=""):
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        if isinstance(body, bytes):
            out += f"{number} 0 obj\n".encode("latin-1") + body + b"\nendobj\n"
        else:
            out += f"{number} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R{trailer_extra} >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode()
    return bytes(out)


def make_encrypted_pdf(path, user_password="secret"):
    """Build a minimal standard R=2 encrypted PDF requiring a user password."""
    padding = bytes([
        0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41,
        0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
        0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80,
        0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
    ])

    def rc4(key, data):
        s = list(range(256))
        j = 0
        for i in range(256):
            j = (j + s[i] + key[i % len(key)]) & 0xFF
            s[i], s[j] = s[j], s[i]
        i = j = 0
        res = bytearray()
        for b in data:
            i = (i + 1) & 0xFF
            j = (j + s[i]) & 0xFF
            s[i], s[j] = s[j], s[i]
            res.append(b ^ s[(s[i] + s[j]) & 0xFF])
        return bytes(res)

    file_id = b"0123456789abcdef"
    owner_pad = (b"owner" + padding)[:32]
    owner_key = hashlib.md5(owner_pad).digest()[:5]
    user_pad = (user_password.encode("latin-1") + padding)[:32]
    o_val = rc4(owner_key, user_pad)
    p_val = -44
    enc_key = hashlib.md5(
        user_pad + o_val + p_val.to_bytes(4, "little", signed=True) + file_id
    ).digest()[:5]
    u_val = rc4(enc_key, padding)
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
        f"<< /Filter /Standard /V 1 /R 2 /P {p_val} /O <{o_val.hex()}> /U <{u_val.hex()}> >>",
    ]
    data = _assemble_pdf(
        objects,
        trailer_extra=f" /Encrypt 4 0 R /ID [<{file_id.hex()}> <{file_id.hex()}>]",
    )
    Path(path).write_bytes(data)
    return str(path)


def make_flat_gray_png(w, h, gray=64):
    """Build a valid w x h 8-bit grayscale PNG without allocating a full uncompressed buffer."""
    def chunk(ctype, payload):
        body = ctype + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)
    comp = zlib.compressobj(level=6)
    row = b"\x00" + bytes([gray]) * w
    batch = min(50, h)
    block = row * batch
    idat_parts = []
    full_batches, rem = divmod(h, batch)
    for _ in range(full_batches):
        idat_parts.append(comp.compress(block))
    if rem:
        idat_parts.append(comp.compress(row * rem))
    idat_parts.append(comp.flush())
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", b"".join(idat_parts)) + chunk(b"IEND", b"")


def make_text_pdf(path, pages=("Hello Native CoreGraphics", "Page Two Text"), mediabox=(0, 0, 300, 200), rotate=0):
    """Build a minimal valid PDF with Helvetica text and optional /Rotate."""
    objects = []
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(len(pages)))
    font_obj_num = 3 + 2 * len(pages)
    objects.append("<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>")
    mx0, my0, mx1, my1 = mediabox
    rot_entry = f" /Rotate {int(rotate)}" if rotate else ""
    for i, text in enumerate(pages):
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        content = (
            f"0.1 0.3 0.7 rg\n0 0 {mx1 - mx0} {my1 - my0} re f\n"
            f"1 1 1 rg\nBT /F1 18 Tf 20 80 Td ({escaped}) Tj ET\n"
        )
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [{mx0} {my0} {mx1} {my1}]{rot_entry} "
            f"/Contents {4 + 2 * i} 0 R /Resources << /Font << /F1 {font_obj_num} 0 R >> >> >>"
        )
        objects.append(f"<< /Length {len(content)} >>\nstream\n{content}endstream")
    objects.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode()
    Path(path).write_bytes(bytes(out))
    return str(path)


class RenderPdfTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = lambda name: Path(self.dir.name) / name
        self.root = self.path("cache")
        # self.cache is a real private session directory, as --new allocates.
        self.cache = self.root / pdf.new_session(self.root)["session"]

    def problem(self, fn):
        with self.assertRaises(pdf.PdfProblem) as raised:
            fn()
        return str(raised.exception)

    @needs_poppler
    def test_page_one_renders_a_bounded_png(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        result = pdf.render(source, 1, "", 0, 0, self.cache)
        self.assertEqual(result["page"], 1)
        self.assertEqual(result["total"], 2)
        self.assertTrue(result["version"])
        self.assertTrue(result["asset"].startswith(f"cache/echo-files/{self.cache.name}/pdf-"))
        asset = self.cache / Path(result["asset"]).name
        width, height = png_size(asset)
        self.assertLessEqual(max(width, height), pdf.MAX_PIXELS)
        self.assertEqual(oct(stat.S_IMODE(self.cache.stat().st_mode)), "0o700")

    @needs_poppler
    def test_pages_are_distinct_and_the_requested_one_comes_back(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        one = pdf.render(source, 1, "", 0, 0, self.cache)
        two = pdf.render(source, 2, one["version"], one["total"], 1, self.cache)
        self.assertEqual(two["page"], 2)
        first = self.cache / Path(one["asset"]).name
        second = self.cache / Path(two["asset"]).name
        self.assertNotEqual(first, second)
        self.assertNotEqual(first.read_bytes(), second.read_bytes())

    @needs_poppler
    def test_unchanged_same_page_short_circuits_without_poppler(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        result = pdf.render(source, 1, "", 0, 0, self.cache)
        before = sorted(self.cache.iterdir())
        # A bogus pdfinfo path proves the stat check skipped Poppler entirely.
        again = pdf.render(
            source, 1, result["version"], result["total"], 1, self.cache,
            pdfinfo="/nonexistent/pdfinfo", pdftocairo="/nonexistent/pdftocairo",
        )
        self.assertEqual(again, {"same": True})
        self.assertEqual(sorted(self.cache.iterdir()), before)

    @needs_poppler
    def test_navigation_reuses_the_known_page_count(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        one = pdf.render(source, 1, "", 0, 0, self.cache)
        two = pdf.render(
            source, 2, one["version"], one["total"], 1, self.cache,
            pdfinfo="/nonexistent/pdfinfo",  # would fail if asked again
        )
        self.assertEqual(two["page"], 2)

    @needs_poppler
    def test_page_requests_clamp_to_the_document(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        result = pdf.render(source, 9, "", 0, 0, self.cache)
        self.assertEqual(result["page"], 2)
        self.assertEqual(result["total"], 2)

    def test_missing_and_nonregular_and_oversized_sources_fail_clean(self):
        self.assertIn("no longer available", self.problem(
            lambda: pdf.render(self.path("gone.pdf"), 1, "", 0, 0, self.cache)))
        folder = self.path("dir.pdf")
        folder.mkdir()
        self.assertIn("can't be previewed", self.problem(
            lambda: pdf.render(folder, 1, "", 0, 0, self.cache)))
        big = self.path("big.pdf")
        with open(big, "wb") as stream:
            stream.truncate(pdf.MAX_BYTES + 1)
        self.assertIn("exceeds the 128 MiB preview limit", self.problem(
            lambda: pdf.render(big, 1, "", 0, 0, self.cache)))

    def test_unreadable_pdf_reports_damage_without_poppler_text(self):
        bad = self.path("bad.pdf")
        bad.write_bytes(b"this is not a pdf at all")
        problem = self.problem(lambda: pdf.render(bad, 1, "", 0, 0, self.cache))
        self.assertTrue(problem)
        self.assertNotIn("Error:", problem)

    def test_dead_or_foreign_sessions_are_refused(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        dead = self.root / "pdf-view-deadbeef"  # valid shape, never created
        self.assertIn("no longer available", self.problem(
            lambda: pdf.render(source, 1, "", 0, 0, dead)))
        bogus = self.path("not-a-session")
        bogus.mkdir()
        self.assertIn("no longer available", self.problem(
            lambda: pdf.render(source, 1, "", 0, 0, bogus)))

    def test_password_and_missing_tool_messages_are_safe(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        locked = self.path("pdfinfo")
        locked.write_text("#!/bin/sh\necho 'Command Line Error: Incorrect password' >&2\nexit 99\n")
        locked.chmod(0o755)
        problem = self.problem(lambda: pdf.render(source, 1, "", 0, 0, self.cache, pdfinfo=str(locked)))
        self.assertIn("password", problem)
        missing = self.problem(lambda: pdf.render(
            source, 1, "", 0, 0, self.cache,
            pdfinfo="/nonexistent/pdfinfo", pdftocairo="/nonexistent/pdftocairo"))
        self.assertIn("Poppler", missing)
        # Nothing was written for any failure.
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_failed_render_removes_its_own_page(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        broke = self.path("pdftocairo")
        broke.write_text("#!/bin/sh\nexit 1\n")
        broke.chmod(0o755)
        self.problem(lambda: pdf.render(source, 1, "", 0, 0, self.cache, pdftocairo=str(broke)))
        self.assertEqual(list(self.cache.iterdir()), [])

    @needs_poppler
    def test_close_retires_the_whole_session_and_old_tokens_stay_dead(self):
        source = Path(make_pdf(self.path("doc.pdf")))
        result = pdf.render(source, 1, "", 0, 0, self.cache)
        other = self.root / pdf.new_session(self.root)["session"]
        pdf.close_session(self.root, self.cache.name)
        self.assertFalse(self.cache.exists(), "the session directory is gone")
        self.assertTrue(other.exists(), "another viewer's session is untouched")
        # A closed token fails and nothing is recreated.
        self.assertIn("no longer available", self.problem(
            lambda: pdf.render(source, 1, "", 0, 0, self.cache)))
        self.assertFalse(self.cache.exists())
        live_entries = {p for p in self.root.iterdir() if not p.name.startswith(".")}
        self.assertEqual(live_entries, {other})
        self.assertTrue((self.root / f".{self.cache.name}.retired").is_file())
        # Closing an already-gone session is a no-op and keeps it retired.
        pdf.close_session(self.root, self.cache.name)
        self.assertTrue(other.exists())
        self.assertIn("version", result)

    def test_terminal_session_retirement_and_lock_safety(self):
        tok = "pdf-view-retired01"
        created = pdf.new_session(self.root, tok)
        self.assertEqual(created, {"session": tok})
        self.assertTrue((self.root / tok).is_dir())
        lock_file = self.root / f".{tok}.lock"
        self.assertTrue(lock_file.is_file())
        lock_ino = lock_file.stat().st_ino

        pdf.close_session(self.root, tok)
        self.assertFalse((self.root / tok).exists())
        tombstone = self.root / f".{tok}.retired"
        self.assertTrue(tombstone.is_file())
        # Lock file must NOT be unlinked while holding flock (same inode preserved)
        self.assertTrue(lock_file.is_file())
        self.assertEqual(lock_file.stat().st_ino, lock_ino)

        # Re-requesting the same token stays retired and NEVER recreates the directory
        first_retry = pdf.new_session(self.root, tok)
        self.assertEqual(first_retry, {"session": tok, "retired": True})
        self.assertFalse((self.root / tok).exists())
        self.assertTrue(tombstone.is_file(), "tombstone must remain intact after retired check")

        second_retry = pdf.new_session(self.root, tok)
        self.assertEqual(second_retry, {"session": tok, "retired": True})
        self.assertFalse((self.root / tok).exists())

        # Aging the markers past STALE_MARKER_SEC lets sweep_stale clean them up
        old = time.time() - pdf.STALE_MARKER_SEC - 60.0
        os.utime(tombstone, (old, old))
        os.utime(lock_file, (old, old))
        pdf.sweep_stale(self.root)
        pdf.sweep_stale(self.root)
        self.assertFalse(tombstone.exists())
        self.assertFalse(lock_file.exists())

    @needs_poppler
    def test_cli_contract_new_render_close(self):
        source = make_pdf(self.path("doc.pdf"))
        keep = pdf.CACHE
        pdf.CACHE = self.root
        self.addCleanup(setattr, pdf, "CACHE", keep)
        code, stdout = self._cli(["render_pdf.py", "--new"])
        self.assertEqual(code, 0)
        session = json.loads(stdout)["session"]
        self.assertTrue((self.root / session).is_dir())
        code, stdout = self._cli(["render_pdf.py", source, "1", "", "0", "0", session])
        self.assertEqual(code, 0)
        out = json.loads(stdout)
        self.assertEqual(out["page"], 1)
        self.assertIn(f"/{session}/", f"/{out['asset']}")
        code, stdout = self._cli(["render_pdf.py", source, "1", out["version"], str(out["total"]), "1", session])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {"same": True})
        code, stdout = self._cli(["render_pdf.py", "--close", session])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {"closed": True})
        self.assertFalse((self.root / session).exists())
        code, stdout = self._cli(["render_pdf.py", source, "1", "", "0", "0", session])
        self.assertEqual(code, 1)
        self.assertFalse((self.root / session).exists(), "a dead session is never recreated")
        code, _ = self._cli(["render_pdf.py", "--close", "not a session"])
        self.assertEqual(code, 1)
        code, _ = self._cli(["render_pdf.py", source])
        self.assertEqual(code, 1)

    @needs_macos_draw
    def test_macos_native_render_and_text_without_poppler_on_path(self):
        source = Path(make_text_pdf(
            self.path("native.pdf"),
            pages=("Hello Native CoreGraphics", "Second Page PDFKit Text"),
        ))
        old_dirs = pdf.POPPLER_DIRS
        old_path = os.environ.get("PATH", "")
        pdf.POPPLER_DIRS = ()
        os.environ["PATH"] = "/usr/bin:/bin"
        self.addCleanup(setattr, pdf, "POPPLER_DIRS", old_dirs)
        self.addCleanup(os.environ.__setitem__, "PATH", old_path)

        self.assertIsNone(pdf.tool("pdfinfo"))
        self.assertIsNone(pdf.tool("pdftocairo"))
        self.assertIsNone(pdf.tool("pdftotext"))

        rendered = pdf.render(source, 1, "", 0, 0, self.cache)
        self.assertEqual(rendered["page"], 1)
        self.assertEqual(rendered["total"], 2)
        asset = self.cache / Path(rendered["asset"]).name
        width, height = png_size(asset)
        # 300x200 scaled up to max 4.0x (within max_pixels=2048) -> 1200x800
        self.assertEqual((width, height), (1200, 800))

        text1 = pdf.extract_text(source, 1, expected_version=rendered["version"])
        self.assertEqual(text1["page"], 1)
        self.assertIn("Hello Native CoreGraphics", text1["text"])

        text2 = pdf.extract_text(source, 2, expected_version=rendered["version"])
        self.assertEqual(text2["page"], 2)
        self.assertIn("Second Page PDFKit Text", text2["text"])

        # Subprocess CLI verification with clean PATH="/usr/bin:/bin"
        env = {"PATH": "/usr/bin:/bin", "HOME": os.environ.get("HOME", "/tmp")}
        proc = subprocess.run(
            [sys.executable, "-B", RENDER_PDF_PATH, "--text", str(source), "1"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))
        self.assertEqual(proc.stderr, b"")
        cli_out = json.loads(proc.stdout.decode("utf-8"))
        self.assertIn("Hello Native CoreGraphics", cli_out["text"])

        # Corrupt PDF via CLI must not leak CoreGraphics diagnostic text to stderr
        bad = self.path("corrupt.pdf")
        bad.write_bytes(b"not a pdf")
        bad_proc = subprocess.run(
            [sys.executable, "-B", RENDER_PDF_PATH, "--text", str(bad), "1"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=15,
        )
        self.assertEqual(bad_proc.returncode, 1)
        err_text = bad_proc.stderr.decode("utf-8", "replace")
        self.assertIn("damaged", err_text.lower())
        self.assertNotIn("CG_PDF_VERBOSE", err_text)

    @needs_macos_draw
    def test_rotated_pdf_page_renders_with_swapped_dimensions(self):
        # MediaBox is landscape 300x150, /Rotate 90 makes display portrait 150x300 -> 4x capped -> 600x1200.
        source = Path(make_text_pdf(
            self.path("rotated.pdf"),
            pages=("Rotated Page",),
            mediabox=(0, 0, 300, 150),
            rotate=90,
        ))
        result = pdf.render(source, 1, "", 0, 0, self.cache)
        self.assertEqual(result["total"], 1)
        asset = self.cache / Path(result["asset"]).name
        width, height, bpp, rows = png_decode_rgb_rows(asset)
        self.assertLess(width, height, "expected portrait dimensions after /Rotate 90")
        self.assertEqual((width, height), (600, 1200))
        # Verify the blue fill reaches near the top-left corner (full scale, not shrunk to 1x center)
        r, g, b = rows[10][10 * bpp : 10 * bpp + 3]
        self.assertLess(r, 80)
        self.assertGreater(b, 120)

    @needs_macos_draw
    def test_us_letter_scales_to_max_pixels_and_tiny_pages_cap_at_4x(self):
        letter = Path(make_text_pdf(
            self.path("letter.pdf"),
            pages=("US Letter Scaling",),
            mediabox=(0, 0, 612, 792),
        ))
        out_letter = self.path("letter.png")
        lw, lh = pdf.macos_draw.render_pdf_page_to_png(letter, 1, out_letter, max_pixels=2048)
        self.assertEqual(lh, 2048)
        self.assertIn(lw, (1582, 1583))
        self.assertLessEqual(max(lw, lh), 2048)

        tiny = Path(make_text_pdf(
            self.path("tiny.pdf"),
            pages=("Tiny",),
            mediabox=(0, 0, 72, 72),
        ))
        out_tiny = self.path("tiny.png")
        tw, th = pdf.macos_draw.render_pdf_page_to_png(tiny, 1, out_tiny, max_pixels=2048)
        self.assertEqual((tw, th), (288, 288))

    @needs_macos_draw
    def test_zero_appkit_pdfkit_hitoolbox_loaded_in_fresh_process(self):
        sample_pdf = make_text_pdf(
            self.path("dyld_check.pdf"),
            pages=("Dyld Purity Check",),
        )
        out_pdf_png = str(self.path("dyld_pdf.png"))
        out_slide_png = str(self.path("dyld_slide.png"))
        probe_code = """
import ctypes, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("macos_draw", sys.argv[1])
md = importlib.util.module_from_spec(spec)
spec.loader.exec_module(md)

count = md.pdf_page_count(sys.argv[2])
dims = md.render_pdf_page_to_png(sys.argv[2], 1, sys.argv[3], max_pixels=512)
text = md.extract_pdf_page_text(sys.argv[2], 1)
slide_dims = md.render_slide_to_png(
    {"width": 640, "height": 360, "title": "Purity", "text": ["Zero AppKit"], "footerNote": "Pure CG"},
    sys.argv[4],
    max_pixels=640,
)

objc = ctypes.CDLL("/usr/lib/libobjc.A.dylib")
objc.objc_getClass.argtypes = [ctypes.c_char_p]
objc.objc_getClass.restype = ctypes.c_void_p
ns_app = objc.objc_getClass(b"NSApplication")

libc = ctypes.CDLL(None)
libc._dyld_image_count.restype = ctypes.c_uint32
libc._dyld_get_image_name.argtypes = [ctypes.c_uint32]
libc._dyld_get_image_name.restype = ctypes.c_char_p
forbidden = []
for i in range(libc._dyld_image_count()):
    name = (libc._dyld_get_image_name(i) or b"").decode("utf-8", "replace")
    for bad in ("AppKit", "PDFKit", "HIToolbox", "UIFoundation"):
        if bad in name:
            forbidden.append(name)

print(json.dumps({
    "count": count,
    "dims": list(dims),
    "text": text,
    "slide_dims": list(slide_dims),
    "ns_app": ns_app,
    "forbidden": forbidden,
}))
"""
        env = {"PATH": "/usr/bin:/bin", "HOME": os.environ.get("HOME", "/tmp")}
        py_bin = "/usr/bin/python3" if os.path.isfile("/usr/bin/python3") else sys.executable
        proc = subprocess.run(
            [py_bin, "-B", "-c", probe_code, MACOS_DRAW_PATH, sample_pdf, out_pdf_png, out_slide_png],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))
        data = json.loads(proc.stdout.decode("utf-8"))
        self.assertEqual(data["count"], 1)
        self.assertIn("Dyld Purity Check", data["text"])
        self.assertEqual(data["slide_dims"], [640, 360])
        self.assertIsNone(data["ns_app"], f"NSApplication was loaded: {data['ns_app']}")
        self.assertEqual(data["forbidden"], [], f"Forbidden frameworks loaded: {data['forbidden']}")

    @needs_macos_draw
    def test_pure_cg_extract_text_tj_tounicode_differences_form_xobject_errors(self):
        # 1) Plain Type1 Tj + TJ kerning array + Differences encoding + ToUnicode bfchar/bfrange + Form XObject
        cmap_stream = (
            "/CIDInit /ProcSet findresource begin\n"
            "12 dict begin\n"
            "begincmap\n"
            "/CMapName /Test-ToUnicode def\n"
            "1 begincodespacerange\n"
            "<0000> <FFFF>\n"
            "endcodespacerange\n"
            "3 beginbfchar\n"
            "<0001> <4E2D>\n"
            "<0002> <6587>\n"
            "<0003> <D83DDE80>\n"
            "endbfchar\n"
            "2 beginbfrange\n"
            "<0010> <0012> <0041>\n"
            "<0020> <0021> [<00660069> <2014>]\n"
            "endbfrange\n"
            "endcmap\n"
            "end end\n"
        )
        form_content = "BT /F1 14 Tf 10 20 Td (Inside Form XObject) Tj ET\n"
        page_content = (
            "BT\n"
            "/F1 12 Tf\n"
            "14 TL\n"
            "40 200 Td\n"
            "(Plain Type1 Line) Tj\n"
            "T*\n"
            "[(Ker) 20 (ned) -220 (Wo) 15 (rds)] TJ\n"
            "T*\n"
            "/F2 12 Tf\n"
            "<000100020003> Tj\n"
            "0 -14 Td\n"
            "<00100011001200200021> Tj\n"
            "T*\n"
            "/F3 12 Tf\n"
            "(A\\200B\\201C) Tj\n"
            "ET\n"
            "q 1 0 0 1 0 -40 cm /Fm1 Do Q\n"
        )
        objects = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] "
                "/Contents 4 0 R "
                "/Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 8 0 R >> "
                "/XObject << /Fm1 9 0 R >> >> >>"
            ),
            f"<< /Length {len(page_content)} >>\nstream\n{page_content}endstream",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 7 0 R >>",
            f"<< /Length {len(cmap_stream)} >>\nstream\n{cmap_stream}endstream",
            (
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica "
                "/Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding "
                "/Differences [128 /fi /emdash] >> >>"
            ),
            (
                f"<< /Type /XObject /Subtype /Form /BBox [0 0 200 50] "
                f"/Resources << /Font << /F1 5 0 R >> >> "
                f"/Length {len(form_content)} >>\nstream\n{form_content}endstream"
            ),
        ]
        rich_pdf = self.path("rich_text.pdf")
        rich_pdf.write_bytes(_assemble_pdf(objects))
        extracted = pdf.macos_draw.extract_pdf_page_text(rich_pdf, 1)
        self.assertIn("Plain Type1 Line", extracted)
        self.assertIn("Kerned Words", extracted)
        self.assertIn("\u4e2d\u6587\U0001f680", extracted)
        self.assertIn("ABCfi\u2014", extracted)
        self.assertIn("AfiB\u2014C", extracted)
        self.assertIn("Inside Form XObject", extracted)

        # 2) Cyclic Form XObject must terminate safely without hanging
        cycle_form = "BT /F1 12 Tf 10 10 Td (Cycle Safe) Tj ET /FmCycle Do\n"
        cycle_page = "/FmCycle Do\n"
        cycle_objs = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] "
                "/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /FmCycle 6 0 R >> >> >>"
            ),
            f"<< /Length {len(cycle_page)} >>\nstream\n{cycle_page}endstream",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
            (
                f"<< /Type /XObject /Subtype /Form /BBox [0 0 200 200] "
                f"/Resources << /Font << /F1 5 0 R >> /XObject << /FmCycle 6 0 R >> >> "
                f"/Length {len(cycle_form)} >>\nstream\n{cycle_form}endstream"
            ),
        ]
        cycle_pdf = self.path("cycle.pdf")
        cycle_pdf.write_bytes(_assemble_pdf(cycle_objs))
        self.assertIn("Cycle Safe", pdf.macos_draw.extract_pdf_page_text(cycle_pdf, 1))

        # 3) Damaged PDF -> ValueError("damaged")
        damaged = self.path("damaged_cg.pdf")
        damaged.write_bytes(b"definitely not a pdf")
        with self.assertRaises(ValueError) as bad_ctx:
            pdf.macos_draw.extract_pdf_page_text(damaged, 1)
        self.assertIn("damaged", str(bad_ctx.exception).lower())

        # 4) Encrypted PDF -> PermissionError("password") and render_pdf maps to PASSWORD
        enc_pdf = Path(make_encrypted_pdf(self.path("encrypted.pdf")))
        with self.assertRaises(PermissionError) as enc_ctx:
            pdf.macos_draw.extract_pdf_page_text(enc_pdf, 1)
        self.assertIn("password", str(enc_ctx.exception).lower())
        self.assertIn("password", self.problem(lambda: pdf.extract_text(enc_pdf, 1)).lower())

    @needs_macos_draw
    def test_native_timeout_guard_raises_and_restores_alarm(self):
        if not hasattr(signal, "SIGALRM"):
            self.skipTest("SIGALRM unavailable")
        prev_handler = signal.getsignal(signal.SIGALRM)
        with self.assertRaises(pdf._NativeTimeout):
            with pdf._native_timeout(1):
                time.sleep(2.5)
        self.assertEqual(signal.getsignal(signal.SIGALRM), prev_handler)
        self.assertEqual(signal.alarm(0), 0)

    @needs_macos_draw
    def test_render_slide_to_png_positioned_shapes_and_top_down_y(self):
        red_png = make_1x1_png(220, 30, 30, 255)
        slide_spec = {
            "width": 1200,
            "height": 675,
            "bgColor": "#FFFFFF",
            "number": 2,
            "total": 8,
            "shapes": [
                {
                    "kind": "rect",
                    "x": 0.04,
                    "y": 0.05,
                    "w": 0.65,
                    "h": 0.16,
                    "fillColor": "#1E293B",
                    "cornerRadius": 10,
                    "paragraphs": [
                        {"text": "Quarterly Architecture Review", "fontSize": 26, "bold": True, "color": "#FFFFFF"}
                    ],
                },
                {
                    "kind": "image",
                    "x": 0.74,
                    "y": 0.06,
                    "w": 0.22,
                    "h": 0.22,
                    "bytes": red_png,
                },
                {
                    "kind": "text",
                    "x": 0.05,
                    "y": 0.26,
                    "w": 0.88,
                    "h": 0.24,
                    "paragraphs": [
                        {"text": "Zero external dependencies on macOS", "fontSize": 18, "bullet": True},
                        {"text": "CoreGraphics + CoreText + ImageIO", "fontSize": 18, "italic": True, "bullet": True},
                    ],
                },
                {
                    "kind": "table",
                    "x": 0.05,
                    "y": 0.54,
                    "w": 0.90,
                    "h": 0.34,
                    "rows": [
                        ["Component", "Backend", "Status"],
                        ["PDF Preview", "CoreGraphics", "Native"],
                        ["Slide Deck", "CoreText", "Native"],
                    ],
                },
            ],
        }
        out_png = self.path("slide_shapes.png")
        dims = pdf.macos_draw.render_slide_to_png(slide_spec, out_png, max_pixels=1200)
        self.assertEqual(dims, (1200, 675))
        width, height, bpp, rows = png_decode_rgb_rows(out_png)
        self.assertEqual((width, height), (1200, 675))

        # Verify non-white pixels in the top half (confirming right-side-up top-down Y)
        top_non_white = 0
        for row in rows[: height // 2]:
            for x in range(0, width, 4):
                px = row[x * bpp : x * bpp + 3]
                if px[0] < 245 or px[1] < 245 or px[2] < 245:
                    top_non_white += 1
        self.assertGreater(top_non_white, 500, "expected rich content in top half of slide")

        # Verify the embedded red 1x1 PNG rendered in the TOP-RIGHT region (x=0.74..0.96, y=0.06..0.28)
        sample_y = int(height * 0.17)
        sample_x = int(width * 0.85)
        ir, ig, ib = rows[sample_y][sample_x * bpp : sample_x * bpp + 3]
        self.assertGreater(ir, 180, f"expected red image pixel in top-right, got {(ir, ig, ib)}")
        self.assertLess(ig, 80)
        self.assertLess(ib, 80)

    @needs_macos_draw
    def test_render_slide_to_png_fallback_layout(self):
        slide_spec = {
            "title": "Legacy Presentation Overview",
            "text": [
                "First takeaway bullet point",
                "Second takeaway with clean wrapping",
            ],
            "tableRows": [
                ["Metric", "Value"],
                ["Startup", "< 5ms"],
            ],
            "number": 1,
            "total": 4,
        }
        out_png = self.path("slide_fallback.png")
        dims = pdf.macos_draw.render_slide_to_png(slide_spec, out_png, max_pixels=1280)
        self.assertEqual(dims, (1280, 720))
        width, height, bpp, rows = png_decode_rgb_rows(out_png)
        self.assertEqual((width, height), (1280, 720))

        # Top header band (top 20% of image) must be dark non-white (confirming right-side-up Y)
        top_non_white = 0
        for row in rows[: height // 4]:
            for x in range(0, width, 8):
                px = row[x * bpp : x * bpp + 3]
                if px[0] < 100 and px[1] < 100 and px[2] < 120:
                    top_non_white += 1
        self.assertGreater(top_non_white, 1000, "expected dark header band in top quarter")

    @needs_macos_draw
    def test_slide_image_bomb_cap_keeps_rss_low(self):
        bomb_png = make_flat_gray_png(10000, 10000, gray=64)
        bomb_path = str(self.path("bomb_10k.png"))
        Path(bomb_path).write_bytes(bomb_png)
        out_slide = str(self.path("slide_bomb_out.png"))
        probe = """
import importlib.util, json, resource, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("macos_draw", sys.argv[1])
md = importlib.util.module_from_spec(spec)
spec.loader.exec_module(md)
bomb_bytes = Path(sys.argv[2]).read_bytes()
slide_spec = {
    "width": 1200,
    "height": 675,
    "bgColor": "#FFFFFF",
    "shapes": [
        {"kind": "image", "x": 0.1, "y": 0.1, "w": 0.4, "h": 0.4, "bytes": bomb_bytes},
        {"kind": "rect", "x": 0.55, "y": 0.1, "w": 0.35, "h": 0.25, "fillColor": "#1E293B"},
    ],
}
dims = md.render_slide_to_png(slide_spec, sys.argv[3], max_pixels=1200)
rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024.0 * 1024.0)
print(json.dumps({"dims": list(dims), "rss_mb": rss_mb}))
"""
        env = {"PATH": "/usr/bin:/bin", "HOME": os.environ.get("HOME", "/tmp")}
        proc = subprocess.run(
            [sys.executable, "-B", "-c", probe, MACOS_DRAW_PATH, bomb_path, out_slide],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))
        data = json.loads(proc.stdout.decode("utf-8"))
        self.assertEqual(data["dims"], [1200, 675])
        self.assertLess(data["rss_mb"], 80.0, f"RSS exceeded 80 MB on 10k x 10k PNG bomb: {data['rss_mb']:.1f} MB")
        # Confirm bomb image was refused (its target region remains clean white)
        width, height, bpp, rows = png_decode_rgb_rows(out_slide)
        cx, cy = int(width * 0.3), int(height * 0.3)
        px = rows[cy][cx * bpp : cx * bpp + 3]
        self.assertGreater(px[0], 245)
        self.assertGreater(px[1], 245)
        self.assertGreater(px[2], 245)

    @needs_macos_draw
    def test_slide_rotated_ellipse_geometries_and_footer_note(self):
        # Wide horizontal ellipse (w=0.40, h=0.14) rotated 90 deg becomes tall vertical ellipse
        slide_spec = {
            "width": 1000,
            "height": 600,
            "bgColor": "#FFFFFF",
            "footerNote": "Reconstructed legacy slide text layout",
            "shapes": [
                {
                    "kind": "rect",
                    "geom": "ellipse",
                    "x": 0.15,
                    "y": 0.38,
                    "w": 0.30,
                    "h": 0.10,
                    "rot": 90.0,
                    "fillColor": "#DC2626",
                },
                {
                    "kind": "rect",
                    "geom": "roundRect",
                    "x": 0.55,
                    "y": 0.12,
                    "w": 0.36,
                    "h": 0.18,
                    "fillColor": "#1E40AF",
                    "paragraphs": [{"text": "Rounded", "color": "#FFFFFF"}],
                },
                {
                    "kind": "rect",
                    "geom": "line",
                    "x": 0.55,
                    "y": 0.36,
                    "w": 0.36,
                    "h": 0.0,
                    "strokeColor": "#111827",
                    "strokeWidth": 4,
                },
                {
                    "kind": "rect",
                    "geom": "chart",
                    "x": 0.55,
                    "y": 0.44,
                    "w": 0.36,
                    "h": 0.36,
                    "label": "Revenue Chart",
                },
            ],
        }
        out_png = self.path("slide_geom.png")
        dims = pdf.macos_draw.render_slide_to_png(slide_spec, out_png, max_pixels=1000)
        self.assertEqual(dims, (1000, 600))
        width, height, bpp, rows = png_decode_rgb_rows(out_png)

        # Rotated ellipse center is at (x=0.30*1000=300, y=0.43*600=258).
        # Original semi-axes: rx=150, ry=30. After 90 deg rotation: vertical half-height=150, horizontal half-width=30.
        # Point 100px above center (300, 158) MUST be red (inside rotated ellipse);
        # point 100px right of center (400, 258) MUST be white (outside rotated ellipse)!
        r_in, g_in, b_in = rows[158][300 * bpp : 300 * bpp + 3]
        self.assertGreater(r_in, 180, f"expected red pixel inside rotated ellipse, got {(r_in, g_in, b_in)}")
        self.assertLess(g_in, 80)
        r_out, g_out, b_out = rows[258][400 * bpp : 400 * bpp + 3]
        self.assertGreater(r_out, 240, f"expected white pixel outside rotated ellipse, got {(r_out, g_out, b_out)}")
        self.assertGreater(g_out, 240)
        self.assertGreater(b_out, 240)

        # Verify footerNote rendered dark/muted ink in bottom-left margin (y in bottom 8%, x in left 50%)
        footer_non_white = 0
        for row in rows[int(height * 0.92) :]:
            for x in range(int(width * 0.03), int(width * 0.50)):
                px = row[x * bpp : x * bpp + 3]
                if px[0] < 235 or px[1] < 235 or px[2] < 235:
                    footer_non_white += 1
        self.assertGreater(footer_non_white, 40, "expected visible footerNote text in bottom-left margin")

    def _cli(self, argv):
        stream = io.StringIO()
        with contextlib.redirect_stdout(stream):
            code = pdf.main(argv)
        return code, stream.getvalue().strip()

    def test_macos_draw_is_lazy_loaded_for_session_and_same_polls(self):
        probe_script = (
            "import importlib.util, sys; "
            "spec = importlib.util.spec_from_file_location('rp', sys.argv[1]); "
            "mod = importlib.util.module_from_spec(spec); "
            "spec.loader.exec_module(mod); "
            "print('macos_draw' in sys.modules)"
        )
        proc = subprocess.run(
            [sys.executable, "-c", probe_script, RENDER_PDF_PATH],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(proc.stdout.strip(), "False", "importing render_pdf.py must not eagerly load macos_draw")


if __name__ == "__main__":
    unittest.main()
