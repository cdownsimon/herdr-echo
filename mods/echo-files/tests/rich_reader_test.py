import base64
import json
import os
import plistlib
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

MOD_DIR = Path(__file__).resolve().parents[1]
RICH_HELPER = MOD_DIR / "read_rich_file.py"
PDF_HELPER = MOD_DIR / "render_pdf.py"
OFFICE_READERS = MOD_DIR / "office_readers.py"
PARQUET_READER = MOD_DIR / "parquet_reader.py"
MACOS_DRAW = MOD_DIR / "macos_draw.py"
CACHE_DIR = MOD_DIR.parents[1] / "cache" / "echo-files"

# Minimal valid 1x1 red PNG
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def run_helper(helper, *args):
    proc = subprocess.run(
        [sys.executable, "-B", str(helper), *args],
        capture_output=True,
        text=True,
        timeout=30,
    )
    return proc


def make_docx(path: Path):
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
    doc_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>"""
    document_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Quarterly Report</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Revenue grew by 24 percent.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Sales</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>APAC</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>1200</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/_rels/document.xml.rels", doc_rels)
        zf.writestr("word/document.xml", document_xml)
        zf.writestr("word/media/image1.png", PNG_1X1)


def make_pptx(path: Path):
    slide1 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Architecture Overview</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp><p:txBody><a:p><a:r><a:t>Modular Liquid Glass UI</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>"""
    slide1_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>"""
    slide2 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Next Milestones</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp><p:txBody><a:p><a:r><a:t>Ship file preview enhancements</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>"""
    notes1 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
         xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>Emphasize zero-flicker rendering.</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("ppt/slides/slide1.xml", slide1)
        zf.writestr("ppt/slides/_rels/slide1.xml.rels", slide1_rels)
        zf.writestr("ppt/slides/slide2.xml", slide2)
        zf.writestr("ppt/notesSlides/notesSlide1.xml", notes1)


def make_xlsx(path: Path, sparse_gap=False):
    wb_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Revenue" sheetId="1" r:id="rId1"/>
    <sheet name="Expenses" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"""
    wb_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"""
    styles_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"""
    shared_strings = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">
  <si><t>Quarter</t></si>
  <si><t>Amount</t></si>
  <si><t>Date</t></si>
  <si><t>Q1</t></si>
  <si><t>Q2</t></si>
  <si><t>Item</t></si>
  <si><t>Hosting</t></si>
</sst>"""
    extra_row = '<row r="50000"><c r="A50000" t="inlineStr"><is><t>far</t></is></c></row>' if sparse_gap else ""
    sheet1 = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2"><v>100</v></c>
      <c r="C2" s="1"><v>45292</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>4</v></c>
      <c r="B3"><v>9007199254740993</v></c>
    </row>
    {extra_row}
  </sheetData>
</worksheet>"""
    sheet2 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>5</v></c>
      <c r="B1" t="inlineStr"><is><t>Cost</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>6</v></c>
      <c r="B2"><v>45</v></c>
    </row>
  </sheetData>
</worksheet>"""
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("xl/workbook.xml", wb_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", wb_rels)
        zf.writestr("xl/styles.xml", styles_xml)
        zf.writestr("xl/sharedStrings.xml", shared_strings)
        zf.writestr("xl/worksheets/sheet1.xml", sheet1)
        zf.writestr("xl/worksheets/sheet2.xml", sheet2)


def _make_ole2_single_stream(path: Path, stream_name: str, payload: bytes):
    """Build a minimal valid MS-CFB (OLE2) v3 container with one root stream."""
    import struct
    sec_size = 512
    # Pad payload to >= 4096 bytes so it lives in regular FAT sectors (not MiniFAT)
    stream_len = len(payload)
    padded_len = max(4096, ((stream_len + sec_size - 1) // sec_size) * sec_size)
    stream_data = payload + b"\x00" * (padded_len - stream_len)
    n_stream_secs = padded_len // sec_size

    # Sector layout: 0 = FAT, 1 = Directory, 2..(2+n_stream_secs-1) = stream data
    fat = [0xFFFFFFFF] * 128
    fat[0] = 0xFFFFFFFD  # FATSECT
    fat[1] = 0xFFFFFFFE  # ENDOFCHAIN (Directory)
    for i in range(n_stream_secs):
        sec_idx = 2 + i
        fat[sec_idx] = (sec_idx + 1) if (i + 1 < n_stream_secs) else 0xFFFFFFFE
    fat_sector = struct.pack("<128I", *fat)

    def dir_entry(name, obj_type, child_sid, start_sec, size):
        enc = name.encode("utf-16-le") + b"\x00\x00"
        name_buf = enc.ljust(64, b"\x00")[:64]
        return (
            name_buf
            + struct.pack("<HBB", len(enc), obj_type, 1)  # name_len, type, color=black
            + struct.pack("<iii", -1, -1, child_sid)
            + b"\x00" * 36  # CLSID + state + timestamps
            + struct.pack("<II", start_sec, size)
            + b"\x00" * 4
        )

    root_entry = dir_entry("Root Entry", 5, 1, 0xFFFFFFFE, 0)
    stm_entry = dir_entry(stream_name, 2, -1, 2, stream_len)
    dir_sector = (root_entry + stm_entry).ljust(sec_size, b"\x00")

    difat = [0] + [0xFFFFFFFF] * 108
    header = (
        b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"
        + b"\x00" * 16
        + struct.pack("<HHHHHH", 0x003E, 0x0003, 0xFFFE, 9, 6, 0)
        + b"\x00" * 10
        + struct.pack("<IIIIIIIII", 1, 1, 0, 4096, 0xFFFFFFFE, 0, 0xFFFFFFFE, 0, 0)[:36]
    )
    # Exact 76-byte OLE2 header prefix + 109*4 DIFAT = 512 bytes
    header = (
        b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"
        + b"\x00" * 16
        + struct.pack("<HHHHH", 0x003E, 0x0003, 0xFFFE, 9, 6)
        + b"\x00" * 10
        + struct.pack("<IIIIIIII", 1, 1, 0, 4096, 0xFFFFFFFE, 0, 0xFFFFFFFE, 0)
        + struct.pack("<109I", *difat)
    )
    assert len(header) == 512
    path.write_bytes(header + fat_sector + dir_sector + stream_data)


def make_xls(path: Path):
    import struct
    def rec(rec_id, body=b""):
        return struct.pack("<HH", rec_id, len(body)) + body

    def sst_str(s):
        b = s.encode("latin-1")
        return struct.pack("<HB", len(b), 0) + b

    strings = ["Region", "Revenue", "APAC", "EMEA"]
    sst_body = struct.pack("<II", len(strings), len(strings)) + b"".join(sst_str(s) for s in strings)

    # Build worksheet substream first so we know its offset
    def rk_int(val):
        return (val << 2) | 0x02

    ws_stream = b"".join([
        rec(0x0809, struct.pack("<HHHH", 0x0600, 0x0010, 0, 0)),  # BOF worksheet
        rec(0x00FD, struct.pack("<HHHI", 0, 0, 0, 0)),  # (0,0) = Region
        rec(0x00FD, struct.pack("<HHHI", 0, 1, 0, 1)),  # (0,1) = Revenue
        rec(0x00FD, struct.pack("<HHHI", 1, 0, 0, 2)),  # (1,0) = APAC
        rec(0x027E, struct.pack("<HHHI", 1, 1, 0, rk_int(1200))),  # (1,1) = 1200 (RK)
        rec(0x00FD, struct.pack("<HHHI", 2, 0, 0, 3)),  # (2,0) = EMEA
        rec(0x0203, struct.pack("<HHHd", 2, 1, 0, 845.5)),  # (2,1) = 845.5 (NUMBER)
        rec(0x000A),  # EOF
    ])

    sheet_name = b"Summary"
    bs_placeholder = rec(0x0085, struct.pack("<IBBBB", 0, 0, 0, len(sheet_name), 0) + sheet_name)
    wb_prefix = b"".join([
        rec(0x0809, struct.pack("<HHHH", 0x0600, 0x0005, 0, 0)),  # BOF globals
        rec(0x0042, struct.pack("<H", 1252)),  # CODEPAGE
    ])
    wb_suffix = b"".join([
        rec(0x00FC, sst_body),  # SST
        rec(0x000A),  # EOF
    ])
    ws_offset = len(wb_prefix) + len(bs_placeholder) + len(wb_suffix)
    bs_real = rec(0x0085, struct.pack("<IBBBB", ws_offset, 0, 0, len(sheet_name), 0) + sheet_name)
    _make_ole2_single_stream(path, "Workbook", wb_prefix + bs_real + wb_suffix + ws_stream)


def make_ppt(path: Path):
    import struct
    def atom(rec_type, data, ver_inst=0):
        return struct.pack("<HHI", ver_inst, rec_type, len(data)) + data

    def container(rec_type, children, inst=0):
        body = b"".join(children)
        return struct.pack("<HHI", (inst << 4) | 0x0F, rec_type, len(body)) + body

    slwt = container(
        0x0FF0,
        [
            atom(0x03F3, struct.pack("<IIIII", 1, 0, 0, 256, 0)),  # SlidePersistAtom
            atom(0x0FA0, "Legacy Deck Title".encode("utf-16-le")),  # TextCharsAtom
            atom(0x0FA8, b"Bullet point from OLE2 PPT"),  # TextBytesAtom
            atom(0x03F3, struct.pack("<IIIII", 2, 0, 0, 257, 0)),  # SlidePersistAtom #2
            atom(0x0FA0, "Second Legacy Slide".encode("utf-16-le")),
        ],
    )
    doc = container(0x03E8, [slwt])
    _make_ole2_single_stream(path, "PowerPoint Document", doc)


def make_minimal_parquet(path: Path):
    """Build a valid minimal Parquet v1 file using pure Python (UNCOMPRESSED, PLAIN)."""
    import struct

    def varint(n):
        out = bytearray()
        while True:
            b = n & 0x7F
            n >>= 7
            if n:
                out.append(b | 0x80)
            else:
                out.append(b)
                return bytes(out)

    def zigzag(n):
        return varint((n << 1) ^ (n >> 63))

    class ThriftWriter:
        def __init__(self):
            self.buf = bytearray()
            self.last = 0

        def _hdr(self, fid, ftype):
            delta = fid - self.last
            if 0 < delta <= 15:
                self.buf.append((delta << 4) | ftype)
            else:
                self.buf.append(ftype)
                self.buf.extend(zigzag(fid))
            self.last = fid

        def i32(self, fid, val):
            self._hdr(fid, 5)
            self.buf.extend(zigzag(val))

        def i64(self, fid, val):
            self._hdr(fid, 6)
            self.buf.extend(zigzag(val))

        def string(self, fid, s):
            b = s.encode("utf-8")
            self._hdr(fid, 8)
            self.buf.extend(varint(len(b)))
            self.buf.extend(b)

        def struct_field(self, fid, sub_bytes):
            self._hdr(fid, 12)
            self.buf.extend(sub_bytes)

        def list_field(self, fid, elem_type, items):
            self._hdr(fid, 9)
            n = len(items)
            if n < 15:
                self.buf.append((n << 4) | elem_type)
            else:
                self.buf.append(0xF0 | elem_type)
                self.buf.extend(varint(n))
            for item in items:
                self.buf.extend(item)

        def finish(self):
            self.buf.append(0)
            return bytes(self.buf)

    def page_header(payload_len, num_values):
        dph = ThriftWriter()
        dph.i32(1, num_values)
        dph.i32(2, 0)  # PLAIN
        dph.i32(3, 3)  # RLE def
        dph.i32(4, 3)  # RLE rep
        ph = ThriftWriter()
        ph.i32(1, 0)  # DATA_PAGE
        ph.i32(2, payload_len)
        ph.i32(3, payload_len)
        ph.struct_field(5, dph.finish())
        return ph.finish()

    # Column 1: service (BYTE_ARRAY, REQUIRED): ["api", "worker"]
    col1_vals = b"".join(struct.pack("<I", len(s)) + s for s in (b"api", b"worker"))
    col1_page = page_header(len(col1_vals), 2) + col1_vals

    # Column 2: latency_ms (DOUBLE, REQUIRED): [12.5, 48.2]
    col2_vals = struct.pack("<dd", 12.5, 48.2)
    col2_page = page_header(len(col2_vals), 2) + col2_vals

    buf = bytearray(b"PAR1")
    col1_off = len(buf)
    buf.extend(col1_page)
    col2_off = len(buf)
    buf.extend(col2_page)

    # Schema: root (num_children=2), service (BYTE_ARRAY=6, UTF8=0), latency_ms (DOUBLE=5)
    root_se = ThriftWriter()
    root_se.string(4, "schema")
    root_se.i32(5, 2)

    se1 = ThriftWriter()
    se1.i32(1, 6)  # BYTE_ARRAY
    se1.i32(3, 0)  # REQUIRED
    se1.string(4, "service")
    se1.i32(6, 0)  # UTF8 converted_type

    se2 = ThriftWriter()
    se2.i32(1, 5)  # DOUBLE
    se2.i32(3, 0)  # REQUIRED
    se2.string(4, "latency_ms")

    def col_chunk(ptype, name, off, size):
        cm = ThriftWriter()
        cm.i32(1, ptype)
        cm.list_field(2, 5, [zigzag(0)])  # PLAIN
        cm.list_field(3, 8, [varint(len(name)) + name.encode("utf-8")])
        cm.i32(4, 0)  # UNCOMPRESSED
        cm.i64(5, 2)  # num_values
        cm.i64(6, size)
        cm.i64(7, size)
        cm.i64(9, off)  # data_page_offset
        cc = ThriftWriter()
        cc.i64(2, off)
        cc.struct_field(3, cm.finish())
        return cc.finish()

    rg = ThriftWriter()
    rg.list_field(1, 12, [
        col_chunk(6, "service", col1_off, len(col1_page)),
        col_chunk(5, "latency_ms", col2_off, len(col2_page)),
    ])
    rg.i64(2, len(col1_page) + len(col2_page))
    rg.i64(3, 2)

    meta = ThriftWriter()
    meta.i32(1, 1)  # version
    meta.list_field(2, 12, [root_se.finish(), se1.finish(), se2.finish()])
    meta.i64(3, 2)  # num_rows
    meta.list_field(4, 12, [rg.finish()])
    footer = meta.finish()

    buf.extend(footer)
    buf.extend(struct.pack("<I", len(footer)))
    buf.extend(b"PAR1")
    path.write_bytes(bytes(buf))


def make_minimal_pdf(path: Path, text="Hello PDF World"):
    stream = f"BT /F1 18 Tf 50 700 Td ({text}) Tj ET".encode("ascii")
    objects = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
        f"4 0 obj << /Length {len(stream)} >> stream\n".encode("ascii") + stream + b"\nendstream endobj\n",
        b"5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    ]
    buf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(buf))
        buf.extend(obj)
    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.extend(
        f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    path.write_bytes(bytes(buf))


class RichReaderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="rich-test-"))
        self.fake_home = self.tmp / "herdr-home"
        mod_dir = self.fake_home / "mods" / "echo-files"
        mod_dir.mkdir(parents=True, exist_ok=True)
        self.rich_helper = mod_dir / "read_rich_file.py"
        self.pdf_helper = mod_dir / "render_pdf.py"
        shutil.copy2(RICH_HELPER, self.rich_helper)
        shutil.copy2(PDF_HELPER, self.pdf_helper)
        shutil.copy2(OFFICE_READERS, mod_dir / "office_readers.py")
        shutil.copy2(PARQUET_READER, mod_dir / "parquet_reader.py")
        shutil.copy2(MACOS_DRAW, mod_dir / "macos_draw.py")
        self.cache_dir = self.fake_home / "cache" / "echo-files"
        self.sessions = []

    def tearDown(self):
        for s in self.sessions:
            run_helper(self.rich_helper, "--close", s)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def new_session(self):
        proc = run_helper(self.rich_helper, "--new")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        name = json.loads(proc.stdout)["session"]
        self.sessions.append(name)
        return name

    def test_docx_reader_and_session_close(self):
        docx = self.tmp / "report.docx"
        make_docx(docx)
        session = self.new_session()
        proc = run_helper(self.rich_helper, "--doc", str(docx), session)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr.strip(), "")
        out = json.loads(proc.stdout)
        self.assertEqual(out["format"], "DOCX")
        self.assertIn("Quarterly Report", out["markdown"])
        self.assertIn("Revenue grew by 24 percent.", out["markdown"])
        self.assertIn("APAC", out["markdown"])
        self.assertNotIn("<figure>", out["markdown"])
        self.assertTrue(len(out["assets"]) >= 1)
        self.assertIn(f"]({out['assets'][0]})", out["markdown"])
        for rel in out["assets"]:
            self.assertTrue(rel.startswith(f"cache/echo-files/{session}/"))
            asset_file = self.fake_home / rel
            self.assertTrue(asset_file.is_file())
        close_proc = run_helper(self.rich_helper, "--close", session)
        self.assertEqual(close_proc.returncode, 0, close_proc.stderr)
        self.assertFalse((self.cache_dir / session).exists())
        self.sessions.remove(session)

    def test_pptx_meta_slides_notes_and_visual_render(self):
        pptx = self.tmp / "deck.pptx"
        make_pptx(pptx)
        proc = run_helper(self.rich_helper, "--pptx-meta", str(pptx))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(len(out["slides"]), 2)
        self.assertIn("Architecture Overview", out["slides"][0]["title"])
        self.assertIn("zero-flicker", out["slides"][0]["notes"])
        self.assertIn("Next Milestones", out["slides"][1]["title"])
        if sys.platform == "darwin":
            self.assertTrue(out["hasSoffice"], "macOS CoreGraphics visual slide renderer should be available without LibreOffice")
            session = self.new_session()
            rproc = run_helper(self.rich_helper, "--pptx-slide", str(pptx), "1", out["version"], session)
            self.assertEqual(rproc.returncode, 0, rproc.stderr)
            rout = json.loads(rproc.stdout)
            self.assertEqual(rout["page"], 1)
            self.assertEqual(rout["total"], 2)
            self.assertFalse(rout["clamped"])
            png_path = self.fake_home / rout["asset"]
            self.assertTrue(png_path.is_file())
            png_bytes = png_path.read_bytes()
            self.assertTrue(png_bytes.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertGreater(len(png_bytes), 500)

            # Out-of-range page clamps cleanly
            cproc = run_helper(self.rich_helper, "--pptx-slide", str(pptx), "99", out["version"], session)
            self.assertEqual(cproc.returncode, 0, cproc.stderr)
            cout = json.loads(cproc.stdout)
            self.assertEqual(cout["page"], 2)
            self.assertTrue(cout["clamped"])

    def test_legacy_ole2_xls_and_ppt_and_rtf(self):
        # Legacy .xls via pure-Python OLE2 + BIFF8
        xls = self.tmp / "legacy.xls"
        make_xls(xls)
        xproc = run_helper(self.rich_helper, "--sheet", str(xls), "0")
        self.assertEqual(xproc.returncode, 0, xproc.stderr)
        xout = json.loads(xproc.stdout)
        self.assertEqual(xout["format"], "XLS")
        self.assertEqual(xout["sheets"], ["Summary"])
        self.assertEqual(xout["columns"], ["Region", "Revenue"])
        self.assertEqual(xout["rows"][0], ["APAC", 1200])
        self.assertEqual(xout["rows"][1][0], "EMEA")
        self.assertAlmostEqual(xout["rows"][1][1], 845.5)

        # Legacy .ppt via pure-Python OLE2 + visual slide render
        ppt = self.tmp / "legacy.ppt"
        make_ppt(ppt)
        pproc = run_helper(self.rich_helper, "--pptx-meta", str(ppt))
        self.assertEqual(pproc.returncode, 0, pproc.stderr)
        pout = json.loads(pproc.stdout)
        self.assertEqual(pout["format"], "PPT")
        self.assertEqual(len(pout["slides"]), 2)
        self.assertIn("Legacy Deck Title", pout["slides"][0]["title"])
        self.assertIn("Bullet point", pout["slides"][0]["text"])
        if sys.platform == "darwin":
            session = self.new_session()
            rproc = run_helper(self.rich_helper, "--pptx-slide", str(ppt), "1", pout["version"], session)
            self.assertEqual(rproc.returncode, 0, rproc.stderr)
            rout = json.loads(rproc.stdout)
            png_path = self.fake_home / rout["asset"]
            self.assertTrue(png_path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))

        # .rtf via built-in /usr/bin/textutil -> clean Markdown (zero raw <span>)
        rtf = self.tmp / "formatted.rtf"
        rtf.write_text(r"{\rtf1\ansi {\b Bold Heading}\par Plain paragraph with {\i italics}.}", encoding="utf-8")
        session2 = self.new_session()
        dproc = run_helper(self.rich_helper, "--doc", str(rtf), session2)
        self.assertEqual(dproc.returncode, 0, dproc.stderr)
        dout = json.loads(dproc.stdout)
        self.assertEqual(dout["format"], "RTF")
        self.assertIn("Bold Heading", dout["markdown"])
        self.assertNotIn("<span", dout["markdown"].lower())

    def test_xlsx_multi_sheet_dates_and_bigint(self):
        xlsx = self.tmp / "budget.xlsx"
        make_xlsx(xlsx)

        proc0 = run_helper(self.rich_helper, "--sheet", str(xlsx), "0")
        self.assertEqual(proc0.returncode, 0, proc0.stderr)
        out0 = json.loads(proc0.stdout)
        self.assertEqual(out0["sheets"], ["Revenue", "Expenses"])
        self.assertEqual(out0["columns"], ["Quarter", "Amount", "Date"])
        self.assertEqual(len(out0["rows"]), 2)
        self.assertEqual(out0["rows"][0], ["Q1", 100, "2024-01-01"])
        self.assertEqual(out0["rows"][1][0], "Q2")
        self.assertEqual(out0["rows"][1][1], "9007199254740993")

        proc1 = run_helper(self.rich_helper, "--sheet", str(xlsx), "1")
        self.assertEqual(proc1.returncode, 0, proc1.stderr)
        out1 = json.loads(proc1.stdout)
        self.assertEqual(out1["activeSheet"], 1)
        self.assertEqual(out1["columns"], ["Item", "Cost"])
        self.assertEqual(out1["rows"][0], ["Hosting", 45])

    def test_sqlite_multi_table(self):
        db = self.tmp / "app.sqlite"
        conn = sqlite3.connect(db)
        conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, score REAL)")
        conn.execute("INSERT INTO users VALUES (1, 'Alice', 98.5), (2, 'Bob', 87.0)")
        conn.execute("CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT)")
        conn.execute("INSERT INTO events VALUES (10, 'deploy')")
        conn.commit()
        conn.close()

        proc = run_helper(RICH_HELPER, "--sqlite", str(db))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        names = [t["name"] for t in out["tables"]]
        self.assertEqual(names, ["events", "users"])
        self.assertEqual(out["activeTable"], "events")

        proc2 = run_helper(RICH_HELPER, "--sqlite", str(db), "users")
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        out2 = json.loads(proc2.stdout)
        self.assertEqual(out2["activeTable"], "users")
        self.assertEqual(out2["columns"], ["id", "name", "score"])
        self.assertEqual(out2["totalRows"], 2)

    def test_parquet_reader_self_contained_and_pyarrow_interop(self):
        pq_file = self.tmp / "metrics.parquet"
        make_minimal_parquet(pq_file)

        proc = run_helper(self.rich_helper, "--parquet", str(pq_file))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr.strip(), "")
        out = json.loads(proc.stdout)
        self.assertEqual(out["columns"], ["service", "latency_ms"])
        self.assertEqual(out["totalRows"], 2)
        self.assertEqual(out["rows"][0][0], "api")
        self.assertAlmostEqual(out["rows"][0][1], 12.5)
        self.assertEqual(out["rows"][1][0], "worker")
        self.assertAlmostEqual(out["rows"][1][1], 48.2)

        # Bonus interop check across real pyarrow codecs when pyarrow is installed
        try:
            import pyarrow as pa
            import pyarrow.parquet as pq
        except ImportError:
            return
        for codec in ("NONE", "SNAPPY", "GZIP", "ZSTD", "LZ4"):
            pa_file = self.tmp / f"interop_{codec.lower()}.parquet"
            table = pa.table({
                "service": ["api", None, "worker", "api"],
                "latency_ms": [12.5, 0.0, 48.2, 9.1],
                "big_id": [9007199254740993, 2, None, 4],
            })
            pq.write_table(table, pa_file, compression=codec)
            iproc = run_helper(self.rich_helper, "--parquet", str(pa_file))
            self.assertEqual(iproc.returncode, 0, f"{codec}: {iproc.stderr}")
            self.assertEqual(iproc.stderr.strip(), "")
            iout = json.loads(iproc.stdout)
            self.assertEqual(iout["columns"], ["service", "latency_ms", "big_id"])
            self.assertEqual(iout["totalRows"], 4)
            self.assertEqual(iout["rows"][0][0], "api")
            self.assertIsNone(iout["rows"][1][0])
            self.assertEqual(iout["rows"][0][2], "9007199254740993")

    def test_zip_and_tar_gz_archives(self):
        zpath = self.tmp / "bundle.zip"
        with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("src/index.js", "console.log('hi');\n" * 20)
            zf.writestr("README.md", "# Bundle\n")
        zproc = run_helper(RICH_HELPER, "--archive", str(zpath))
        self.assertEqual(zproc.returncode, 0, zproc.stderr)
        zout = json.loads(zproc.stdout)
        self.assertEqual(zout["format"], "ZIP")
        self.assertEqual(zout["fileCount"], 2)
        self.assertEqual(sorted(e["path"] for e in zout["entries"]), ["README.md", "src/index.js"])

        tpath = self.tmp / "bundle.tar.gz"
        sample_file = self.tmp / "note.txt"
        sample_file.write_text("hello tar\n", encoding="utf-8")
        with tarfile.open(tpath, "w:gz") as tf:
            tf.add(sample_file, arcname="docs/note.txt")
        tproc = run_helper(self.rich_helper, "--archive", str(tpath))
        self.assertEqual(tproc.returncode, 0, tproc.stderr)
        tout = json.loads(tproc.stdout)
        self.assertEqual(tout["format"], "TAR.GZ")
        self.assertEqual(tout["fileCount"], 1)
        self.assertEqual(tout["entries"][0]["path"], "docs/note.txt")

    def test_structured_binary_plist_and_unsupported_yaml_toml_in_python(self):
        bpl = self.tmp / "prefs.plist"
        with bpl.open("wb") as fh:
            plistlib.dump({"Theme": "glass-dark", "Zoom": 1.25}, fh, fmt=plistlib.FMT_BINARY)
        pproc = run_helper(self.rich_helper, "--structured", str(bpl))
        self.assertEqual(pproc.returncode, 0, pproc.stderr)
        pout = json.loads(pproc.stdout)
        self.assertEqual(pout["format"], "PLIST")
        self.assertEqual(pout["data"]["Theme"], "glass-dark")
        self.assertIn("<key>Theme</key>", pout["codeText"])

        # YAML and TOML are parsed natively in JS (yaml-toml.js), not in read_rich_file.py
        yml = self.tmp / "config.yaml"
        yml.write_text("server:\n  port: 8080\n", encoding="utf-8")
        yproc = run_helper(self.rich_helper, "--structured", str(yml))
        self.assertNotEqual(yproc.returncode, 0)
        self.assertIn("unsupported structured format", yproc.stderr.lower())

    def test_pdf_text_extraction(self):
        if sys.platform != "darwin" and not shutil.which("pdftotext") and not Path("/opt/homebrew/bin/pdftotext").is_file():
            self.skipTest("neither macOS PDFKit nor pdftotext available")
        pdf = self.tmp / "hello.pdf"
        make_minimal_pdf(pdf, "Hello Copy Page")
        proc = run_helper(self.pdf_helper, "--text", str(pdf), "1")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["page"], 1)
        self.assertIn("Hello Copy Page", out["text"])
        self.assertTrue(out.get("version"))

        # Revision mismatch must fail cleanly
        bad = run_helper(self.pdf_helper, "--text", str(pdf), "1", "stale-version")
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("changed", bad.stderr.lower())

        # Matching version succeeds
        ok_ver = run_helper(self.pdf_helper, "--text", str(pdf), "1", out["version"])
        self.assertEqual(ok_ver.returncode, 0, ok_ver.stderr)

    def test_early_close_tombstone_prevents_rich_and_pdf_leaks(self):
        token = "rich-view-early1234"
        c = run_helper(self.rich_helper, "--close", token)
        self.assertEqual(c.returncode, 0, c.stderr)
        n = run_helper(self.rich_helper, "--new", token)
        self.assertEqual(n.returncode, 0, n.stderr)
        out = json.loads(n.stdout)
        self.assertTrue(out.get("retired"))
        self.assertFalse((self.cache_dir / token).exists())

        # PDF early-close tombstone in isolated fake_home
        pdf_helper = self.fake_home / "mods" / "echo-files" / "render_pdf.py"
        shutil.copy2(PDF_HELPER, pdf_helper)
        ptok = "pdf-view-early1234"
        pc = run_helper(pdf_helper, "--close", ptok)
        self.assertEqual(pc.returncode, 0, pc.stderr)
        pn = run_helper(pdf_helper, "--new", ptok)
        self.assertEqual(pn.returncode, 0, pn.stderr)
        self.assertTrue(json.loads(pn.stdout).get("retired"))
        self.assertFalse((self.cache_dir / ptok).exists())

    def test_pptx_respects_presentation_xml_slide_order(self):
        pptx = self.tmp / "reordered.pptx"
        with zipfile.ZipFile(pptx, "w") as zf:
            zf.writestr(
                "ppt/presentation.xml",
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
                ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>'
                '</p:presentation>',
            )
            zf.writestr(
                "ppt/_rels/presentation.xml.rels",
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Target="slides/slide1.xml"/>'
                '<Relationship Id="rId2" Target="slides/slide2.xml"/>'
                '</Relationships>',
            )
            slide_tpl = (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
                ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                '<p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
                '<p:txBody><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
            )
            zf.writestr("ppt/slides/slide1.xml", slide_tpl.format(title="Second Visual"))
            zf.writestr("ppt/slides/slide2.xml", slide_tpl.format(title="First Visual"))
        proc = run_helper(self.rich_helper, "--pptx-meta", str(pptx))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual([s["title"] for s in out["slides"]], ["First Visual", "Second Visual"])

        # known_version short-circuit
        same = run_helper(self.rich_helper, "--pptx-meta", str(pptx), out["version"])
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertTrue(json.loads(same.stdout).get("same"))

    def test_sqlite_skips_unselected_view_counts_and_formats_blobs_without_transfer(self):
        db = self.tmp / "blobs.sqlite"
        conn = sqlite3.connect(db)
        conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, small BLOB, huge BLOB)")
        conn.execute("INSERT INTO items VALUES (1, ?, ?)", (b"\x00\xff", b"A" * (2 * 1024 * 1024)))
        # Broken view would fail if unselected views were counted up front
        conn.execute("CREATE VIEW z_broken_view AS SELECT * FROM nonexistent_table")
        conn.commit()
        conn.close()

        proc = run_helper(self.rich_helper, "--sqlite", str(db), "items")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["activeTable"], "items")
        self.assertEqual(out["rows"][0][1], "0x00ff")
        self.assertEqual(out["rows"][0][2], f"<{2 * 1024 * 1024} bytes>")
        view_entry = next(t for t in out["tables"] if t["name"] == "z_broken_view")
        self.assertIsNone(view_entry["rows"])

        # known_version short-circuit
        same = run_helper(self.rich_helper, "--sqlite", str(db), "items", out["version"])
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertTrue(json.loads(same.stdout).get("same"))

    def test_odt_expanded_member_budget_rejects_oversized_xml(self):
        odt = self.tmp / "bomb.odt"
        with zipfile.ZipFile(odt, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("content.xml", "A" * (25 * 1024 * 1024))
        session = self.new_session()
        proc = run_helper(self.rich_helper, "--doc", str(odt), session)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("limit", proc.stderr.lower())

    def test_live_empty_rich_session_survives_sweep_and_doc_known_version_short_circuits(self):
        import time
        rtf = self.tmp / "notes.rtf"
        rtf.write_text(r"{\rtf1\ansi Hello plain RTF}", encoding="utf-8")
        session = self.new_session()
        first = run_helper(self.rich_helper, "--doc", str(rtf), session)
        self.assertEqual(first.returncode, 0, first.stderr)
        ver = json.loads(first.stdout)["version"]
        # Age the empty session past 120s and open another session to trigger sweep_stale
        sdir = self.cache_dir / session
        old = time.time() - 300
        os.utime(sdir, (old, old))
        lease = sdir / "session.lease"
        if lease.is_file():
            os.utime(lease, (old, old))
        self.new_session()
        self.assertTrue(sdir.is_dir(), "live empty rich session must survive sweep_stale at 300s")
        same = run_helper(self.rich_helper, "--doc", str(rtf), session, ver)
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertTrue(json.loads(same.stdout).get("same"))

    def test_bplist_shared_ref_bomb_is_bounded(self):
        # Binary plist shared-reference DAG bomb (30 levels -> 2^30 expanded leaves)
        node = "x"
        for _ in range(30):
            node = [node, node]
        bomb_pl = self.tmp / "bomb.plist"
        with bomb_pl.open("wb") as fh:
            plistlib.dump(node, fh, fmt=plistlib.FMT_BINARY)
        pproc = run_helper(self.rich_helper, "--structured", str(bomb_pl))
        self.assertNotEqual(pproc.returncode, 0)
        self.assertIn("limit", pproc.stderr.lower())
        perr_json = json.loads(pproc.stdout)
        self.assertTrue(perr_json.get("version"))

    def test_xml_plist_omits_code_text_and_plist_nonfinite_numbers_emit_strict_json(self):
        xml_pl = self.tmp / "Info.plist"
        xml_pl.write_text(
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<!-- keep my comment -->\n'
            '<plist version="1.0"><dict><key>App</key><string>Herdr</string></dict></plist>\n',
            encoding="utf-8",
        )
        proc = run_helper(self.rich_helper, "--structured", str(xml_pl))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["data"]["App"], "Herdr")
        self.assertNotIn("codeText", out, "XML plist must not overwrite raw text with regenerated XML")

        num_pl = self.tmp / "nums.plist"
        with num_pl.open("wb") as fh:
            plistlib.dump(
                {
                    "big": 9007199254740993,
                    "inf_val": float("inf"),
                    "nan_val": float("nan"),
                    "user_dict": {"__herdr_num__": "account label", "__herdr_t__": "not-a-tag"},
                },
                fh,
                fmt=plistlib.FMT_BINARY,
            )
        nproc = run_helper(self.rich_helper, "--structured", str(num_pl))
        self.assertEqual(nproc.returncode, 0, nproc.stderr)
        nout = json.loads(nproc.stdout, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
        self.assertEqual(nout["data"]["big"], {"__herdr_t__": "num", "v": "9007199254740993"})
        self.assertEqual(nout["data"]["inf_val"], {"__herdr_t__": "num", "v": "Infinity"})
        self.assertEqual(nout["data"]["nan_val"], {"__herdr_t__": "num", "v": "NaN"})
        self.assertEqual(
            nout["data"]["user_dict"],
            {"__herdr_t__": "dict", "v": {"__herdr_num__": "account label", "__herdr_t__": "not-a-tag"}},
        )

    def test_xlsx_shared_strings_budget_and_sparse_gap_bounded(self):
        # Oversized xl/sharedStrings.xml must be rejected before loading into memory
        bad_xlsx = self.tmp / "sst_bomb.xlsx"
        with zipfile.ZipFile(bad_xlsx, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("xl/workbook.xml", "<workbook/>")
            zf.writestr("xl/sharedStrings.xml", "A" * (65 * 1024 * 1024))
        bad_proc = run_helper(self.rich_helper, "--sheet", str(bad_xlsx), "0")
        self.assertNotEqual(bad_proc.returncode, 0)
        self.assertIn("budget", bad_proc.stderr.lower())

        gap_xlsx = self.tmp / "gap.xlsx"
        make_xlsx(gap_xlsx, sparse_gap=True)
        proc = run_helper(self.rich_helper, "--sheet", str(gap_xlsx), "0")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["columns"], ["Quarter", "Amount", "Date"])
        self.assertEqual(out["rows"][0], ["Q1", 100, "2024-01-01"])

    def test_ods_preserves_columns_covered_cells_and_repeated_rows(self):
        ods = self.tmp / "grid.ods"
        content_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-content'
            ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
            ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
            ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
            '<office:body><office:spreadsheet>'
            '<table:table table:name="Sheet1">'
            '<table:table-header-rows>'
            '<table:table-row>'
            '<table:table-cell><text:p>Col1</text:p></table:table-cell>'
            '<table:table-cell table:number-columns-repeated="18"/>'
            '<table:table-cell><text:p>Col20</text:p></table:table-cell>'
            '</table:table-row>'
            '</table:table-header-rows>'
            '<table:table-row>'
            '<table:table-cell table:number-columns-spanned="2"><text:p>Merged</text:p></table:table-cell>'
            '<table:covered-table-cell/>'
            '<table:table-cell><text:p>AfterMerge</text:p></table:table-cell>'
            '</table:table-row>'
            '<table:table-row table:number-rows-repeated="200">'
            '<table:table-cell><text:p>RepRow</text:p></table:table-cell>'
            '<table:table-cell table:number-columns-repeated="18"/>'
            '<table:table-cell><text:p>At20</text:p></table:table-cell>'
            '</table:table-row>'
            '</table:table>'
            '</office:spreadsheet></office:body></office:document-content>'
        )
        with zipfile.ZipFile(ods, "w") as zf:
            zf.writestr("content.xml", content_xml)
        proc = run_helper(self.rich_helper, "--sheet", str(ods), "0")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(len(out["columns"]), 20)
        self.assertEqual(out["columns"][0], "Col1")
        self.assertEqual(out["columns"][19], "Col20")
        self.assertEqual(out["rows"][0][0], "Merged")
        self.assertEqual(out["rows"][0][2], "AfterMerge")
        self.assertEqual(out["rows"][1][19], "At20")
        self.assertEqual(out["totalRows"], 201)

    def test_odp_separates_speaker_notes_from_body(self):
        odp = self.tmp / "talk.odp"
        content_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-content'
            ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
            ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"'
            ' xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"'
            ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
            '<office:body><office:presentation>'
            '<draw:page draw:name="page1">'
            '<draw:frame><draw:text-box><text:p>Slide Title</text:p><text:p>Body bullet</text:p></draw:text-box></draw:frame>'
            '<presentation:notes><draw:frame><draw:text-box><text:p>Secret speaker note</text:p></draw:text-box></draw:frame></presentation:notes>'
            '</draw:page>'
            '</office:presentation></office:body></office:document-content>'
        )
        with zipfile.ZipFile(odp, "w") as zf:
            zf.writestr("content.xml", content_xml)
        proc = run_helper(self.rich_helper, "--pptx-meta", str(odp))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(len(out["slides"]), 1)
        self.assertEqual(out["slides"][0]["title"], "Slide Title")
        self.assertEqual(out["slides"][0]["text"], "Body bullet")
        self.assertEqual(out["slides"][0]["notes"], "Secret speaker note")
        if sys.platform == "darwin":
            session = self.new_session()
            rproc = run_helper(self.rich_helper, "--pptx-slide", str(odp), "1", out["version"], session)
            self.assertEqual(rproc.returncode, 0, rproc.stderr)
            rout = json.loads(rproc.stdout)
            png_path = self.fake_home / rout["asset"]
            self.assertTrue(png_path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))

    def test_sqlite_user_table_sqliteX_text_cap_bigint_and_no_wal_shm_creation(self):
        # Create WAL database, copy ONLY .sqlite + -wal (without -shm) into an isolated dir
        src_db = self.tmp / "wal_src.sqlite"
        conn = sqlite3.connect(src_db)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE sqliteX (id INTEGER, big INTEGER, body TEXT)")
        conn.execute("INSERT INTO sqliteX VALUES (1, 9007199254740993, ?)", ("Z" * (1024 * 1024),))
        conn.commit()
        # Keep connection open briefly while copying -wal before checkpoint closes it
        wal_dir = self.tmp / "wal_copy"
        wal_dir.mkdir()
        copied_db = wal_dir / "copied.sqlite"
        shutil.copy2(src_db, copied_db)
        src_wal = Path(f"{src_db}-wal")
        if src_wal.is_file():
            shutil.copy2(src_wal, wal_dir / "copied.sqlite-wal")
        conn.close()

        proc = run_helper(self.rich_helper, "--sqlite", str(copied_db), "sqliteX")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertIn("sqliteX", [t["name"] for t in out["tables"]])
        self.assertEqual(out["rows"][0][1], "9007199254740993")
        self.assertLessEqual(len(out["rows"][0][2]), 4100)
        self.assertTrue(out["rows"][0][2].endswith("…"))
        self.assertFalse((wal_dir / "copied.sqlite-shm").exists(), "read-only WAL preview must not create -shm in source folder")

    def test_compressed_tar_stream_budget_caps_decompression(self):
        import io
        tpath = self.tmp / "huge_zero.tar.gz"
        # Two members totaling > 64 MiB uncompressed zeros compress to ~70 KB
        with tarfile.open(tpath, "w:gz") as tf:
            chunk = b"\x00" * (35 * 1024 * 1024)
            for idx in range(3):
                ti = tarfile.TarInfo(name=f"zero_{idx}.bin")
                ti.size = len(chunk)
                tf.addfile(ti, io.BytesIO(chunk))
        proc = run_helper(self.rich_helper, "--archive", str(tpath))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertTrue(out["scanCapped"])
        self.assertTrue(out["truncated"])
        self.assertLess(out["entryCount"], 3)

    def test_r3_xml_entity_bomb_1m_digit_xlsx_and_clock_vs_elapsed_time(self):
        import time

        # 1. XML Billion Laughs inside .docx is rejected immediately (Kiro H1)
        ents = ['<!ENTITY lol0 "lol">'] + [
            f'<!ENTITY lol{i} "' + (f"&lol{i - 1};" * 10) + '">' for i in range(1, 7)
        ]
        bomb_xml = (
            '<?xml version="1.0"?><!DOCTYPE w:document [' + "".join(ents) + ']>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:body><w:p><w:r><w:t>&lol6;</w:t></w:r></w:p></w:body></w:document>'
        )
        bomb_docx = self.tmp / "lol.docx"
        with zipfile.ZipFile(bomb_docx, "w") as zf:
            zf.writestr("word/document.xml", bomb_xml)
        sess = self.new_session()
        bproc = run_helper(self.rich_helper, "--doc", str(bomb_docx), sess)
        self.assertNotEqual(bproc.returncode, 0)
        self.assertIn("entity", bproc.stderr.lower())

        # 2. 1,000,000-digit XLSX cell finishes in <2s without quadratic int() hang (Kiro M3)
        big_xlsx = self.tmp / "digits.xlsx"
        with zipfile.ZipFile(big_xlsx, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(
                "xl/workbook.xml",
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
            )
            zf.writestr(
                "xl/_rels/workbook.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            )
            zf.writestr(
                "xl/worksheets/sheet1.xml",
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                '<row r="1"><c r="A1" t="inlineStr"><is><t>Big</t></is></c></row>'
                '<row r="2"><c r="A2"><v>' + ("9" * 1_000_000) + '</v></c></row>'
                '</sheetData></worksheet>',
            )
        t0 = time.monotonic()
        dproc = run_helper(self.rich_helper, "--sheet", str(big_xlsx), "0")
        elapsed = time.monotonic() - t0
        self.assertEqual(dproc.returncode, 0, dproc.stderr)
        self.assertLess(elapsed, 3.0, f"1M-digit XLSX took too long: {elapsed:.2f}s")

        # 3. Wall-clock time (1.25 -> 06:00:00) vs elapsed [h]:mm (400.25 -> 9606:00:00) (Codex #19)
        time_xlsx = self.tmp / "times.xlsx"
        with zipfile.ZipFile(time_xlsx, "w") as zf:
            zf.writestr(
                "xl/workbook.xml",
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<sheets><sheet name="T" sheetId="1" r:id="rId1"/></sheets></workbook>',
            )
            zf.writestr(
                "xl/_rels/workbook.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            )
            zf.writestr(
                "xl/styles.xml",
                '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                '<numFmts count="2">'
                '<numFmt numFmtId="164" formatCode="hh:mm"/>'
                '<numFmt numFmtId="165" formatCode="[h]:mm"/>'
                '</numFmts>'
                '<cellXfs count="3">'
                '<xf numFmtId="0"/>'
                '<xf numFmtId="164" applyNumberFormat="1"/>'
                '<xf numFmtId="165" applyNumberFormat="1"/>'
                '</cellXfs></styleSheet>',
            )
            zf.writestr(
                "xl/worksheets/sheet1.xml",
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                '<row r="1"><c r="A1" t="inlineStr"><is><t>Clock</t></is></c><c r="B1" t="inlineStr"><is><t>Elapsed</t></is></c></row>'
                '<row r="2"><c r="A2" s="1"><v>1.25</v></c><c r="B2" s="2"><v>400.25</v></c></row>'
                '</sheetData></worksheet>',
            )
        tproc = run_helper(self.rich_helper, "--sheet", str(time_xlsx), "0")
        self.assertEqual(tproc.returncode, 0, tproc.stderr)
        tout = json.loads(tproc.stdout)
        self.assertEqual(tout["rows"][0][0], "06:00:00")
        self.assertEqual(tout["rows"][0][1], "9606:00:00")

    def test_r3_odt_nested_list_md_escaping_biff8_surrogate_and_terminal_retirement(self):
        import struct

        # 1. ODT nested list does not duplicate parent item and escapes Markdown metacharacters (Kiro L1, L2)
        odt = self.tmp / "nested.odt"
        content = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
            ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
            '<office:body><office:text><text:list>'
            '<text:list-item><text:p>Parent __init__ item</text:p>'
            '<text:list><text:list-item><text:p>Child [link](/etc/passwd)</text:p></text:list-item></text:list>'
            '</text:list-item>'
            '<text:list-item><text:p>Second parent</text:p></text:list-item>'
            '</text:list></office:text></office:body></office:document-content>'
        )
        with zipfile.ZipFile(odt, "w") as zf:
            zf.writestr("content.xml", content)
        sess = self.new_session()
        oproc = run_helper(self.rich_helper, "--doc", str(odt), sess)
        self.assertEqual(oproc.returncode, 0, oproc.stderr)
        md = json.loads(oproc.stdout)["markdown"]
        self.assertEqual(md.count("Parent"), 1, f"Parent duplicated in ODT nested list: {md!r}")
        self.assertIn("Child", md)
        self.assertIn("Second parent", md)
        self.assertNotIn("[link](/etc/passwd)", md)

        # 2. BIFF8 SST supplementary surrogate pair split across CONTINUE boundary (Codex #18)
        def rec(rec_id, body=b""):
            return struct.pack("<HH", rec_id, len(body)) + body

        rocket_u16 = "🚀".encode("utf-16-le")  # 4 bytes: 2 UTF-16LE code units
        sst_first = struct.pack("<II", 2, 2) + struct.pack("<HB", 1, 0) + b"H" + struct.pack("<HB", 2, 1) + rocket_u16[:2]
        cont_body = struct.pack("<B", 1) + rocket_u16[2:]
        ws_stream = b"".join([
            rec(0x0809, struct.pack("<HHHH", 0x0600, 0x0010, 0, 0)),
            rec(0x00FD, struct.pack("<HHHI", 0, 0, 0, 0)),
            rec(0x00FD, struct.pack("<HHHI", 1, 0, 0, 1)),
            rec(0x000A),
        ])
        sheet_name = b"Emoji"
        bs_ph = rec(0x0085, struct.pack("<IBBBB", 0, 0, 0, len(sheet_name), 0) + sheet_name)
        wb_pre = rec(0x0809, struct.pack("<HHHH", 0x0600, 0x0005, 0, 0))
        wb_suf = rec(0x00FC, sst_first) + rec(0x003C, cont_body) + rec(0x000A)
        ws_off = len(wb_pre) + len(bs_ph) + len(wb_suf)
        bs_real = rec(0x0085, struct.pack("<IBBBB", ws_off, 0, 0, len(sheet_name), 0) + sheet_name)
        xls = self.tmp / "surrogate.xls"
        _make_ole2_single_stream(xls, "Workbook", wb_pre + bs_real + wb_suf + ws_stream)
        xproc = run_helper(self.rich_helper, "--sheet", str(xls), "0")
        self.assertEqual(xproc.returncode, 0, xproc.stderr)
        xout = json.loads(xproc.stdout)
        self.assertEqual(xout["rows"][0][0], "🚀")

        # 3. Terminal retirement: new(tok) -> close(tok) -> new(tok) stays retired (Codex #21)
        tok = "rich-view-termret123"
        n1 = run_helper(self.rich_helper, "--new", tok)
        self.assertEqual(n1.returncode, 0, n1.stderr)
        self.assertFalse(json.loads(n1.stdout)["retired"])
        c1 = run_helper(self.rich_helper, "--close", tok)
        self.assertEqual(c1.returncode, 0, c1.stderr)
        n2 = run_helper(self.rich_helper, "--new", tok)
        self.assertEqual(n2.returncode, 0, n2.stderr)
        self.assertTrue(json.loads(n2.stdout)["retired"])
        self.assertFalse((self.cache_dir / tok).exists())

    def test_r3_pptx_single_slide_revision_and_parquet_bomb_and_sqlite_large_wal(self):
        import struct

        # 1. PPTX --pptx-slide rejects stale known_version (Codex #8) and lazy-loads macos_draw
        pptx = self.tmp / "rev.pptx"
        make_pptx(pptx)
        if sys.platform == "darwin":
            sess = self.new_session()
            bad = run_helper(self.rich_helper, "--pptx-slide", str(pptx), "1", "stale-ver", sess)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("changed", bad.stderr.lower())

        # 2. Parquet 100M num_values allocation bomb rejected fast without memory spike (Kiro H2 / Codex #3)
        def uvar(n):
            out = bytearray()
            while True:
                b = n & 0x7F
                n >>= 7
                if n:
                    out.append(b | 0x80)
                else:
                    out.append(b)
                    return bytes(out)

        def zz(n):
            return uvar((n << 1) ^ (n >> 63))

        class S:
            def __init__(self):
                self.b = bytearray()
                self.last = 0

            def f(self, fid, t, payload):
                d = fid - self.last
                self.b.append((d << 4) | t)
                self.b += payload
                self.last = fid
                return self

            def i32(self, fid, v):
                return self.f(fid, 5, zz(v))

            def i64(self, fid, v):
                return self.f(fid, 6, zz(v))

            def bin(self, fid, s):
                return self.f(fid, 8, uvar(len(s)) + s)

            def bool(self, fid, v):
                d = fid - self.last
                self.b.append((d << 4) | (1 if v else 2))
                self.last = fid
                return self

            def struct(self, fid, s):
                return self.f(fid, 12, s.end())

            def lst(self, fid, et, items):
                hdr = bytes([(len(items) << 4) | et])
                return self.f(fid, 9, hdr + b"".join(items))

            def end(self):
                return bytes(self.b) + b"\x00"

        nvals = 100_000_000
        page = (
            S()
            .i32(1, 3)
            .i32(2, 4)
            .i32(3, 4)
            .struct(8, S().i32(1, nvals).i32(2, 0).i32(3, nvals).i32(4, 0).i32(5, 0).i32(6, 0).bool(7, False))
            .end()
        )
        body = page + b"\x00\x00\x00\x00"
        cmeta = S().i32(1, 1).lst(2, 5, [zz(0)]).lst(3, 8, [uvar(1) + b"a"]).i32(4, 0).i64(5, nvals).i64(6, len(body)).i64(7, len(body)).i64(9, 4)
        chunk = S().i64(2, 4).struct(3, cmeta).end()
        rg = S().lst(1, 12, [chunk]).i64(2, len(body)).i64(3, nvals).end()
        root = S().bin(4, b"schema").i32(5, 1).end()
        leaf = S().i32(1, 1).i32(3, 0).bin(4, b"a").end()
        meta = S().i32(1, 1).lst(2, 12, [root, leaf]).i64(3, nvals).lst(4, 12, [rg]).end()
        bomb_pq = self.tmp / "bomb.parquet"
        bomb_pq.write_bytes(b"PAR1" + body + meta + struct.pack("<I", len(meta)) + b"PAR1")
        pq_proc = run_helper(self.rich_helper, "--parquet", str(bomb_pq))
        self.assertNotEqual(pq_proc.returncode, 0)

        # 3. SQLite WAL > 64 MiB without -shm returns explicit error instead of stale immutable data (Codex #5)
        wal_dir = self.tmp / "big_wal_dir"
        wal_dir.mkdir()
        big_db = wal_dir / "big.sqlite"
        conn = sqlite3.connect(big_db)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE t (id INTEGER)")
        conn.execute("INSERT INTO t VALUES (1)")
        conn.commit()
        conn.close()
        for sidecar in (Path(f"{big_db}-wal"), Path(f"{big_db}-shm")):
            if sidecar.exists():
                sidecar.unlink()
        # Checkpointed WAL-mode DB with no -wal and no -shm must open cleanly without creating -shm
        chk_proc = run_helper(self.rich_helper, "--sqlite", str(big_db), "t")
        self.assertEqual(chk_proc.returncode, 0, chk_proc.stderr)
        self.assertEqual(json.loads(chk_proc.stdout)["rows"], [[1]])
        self.assertFalse(Path(f"{big_db}-shm").exists())
        # Sparse 65 MiB -wal without -shm must fail explicitly rather than hide uncommitted WAL rows
        with open(f"{big_db}-wal", "wb") as wf:
            wf.truncate(65 * 1024 * 1024)
        wal_proc = run_helper(self.rich_helper, "--sqlite", str(big_db), "t")
        self.assertNotEqual(wal_proc.returncode, 0)
        self.assertIn("64 mib", wal_proc.stderr.lower())

    def test_r4_pptx_real_chart_vs_placeholder_and_docx_odt_code_quote_and_archive_time_basis(self):
        import struct
        import zlib

        def decode_png_rgb(path: Path):
            data = path.read_bytes()
            pos = 8
            w = h = 0
            idat = bytearray()
            while pos < len(data):
                ln = struct.unpack(">I", data[pos : pos + 4])[0]
                tag = data[pos + 4 : pos + 8]
                payload = data[pos + 8 : pos + 8 + ln]
                pos += 12 + ln
                if tag == b"IHDR":
                    w, h, _bd, ct = struct.unpack(">IIBB", payload[:10])
                    bpp = 4 if ct == 6 else 3
                elif tag == b"IDAT":
                    idat.extend(payload)
                elif tag == b"IEND":
                    break
            raw = zlib.decompress(bytes(idat))
            stride = w * bpp
            rows = []
            prev = bytearray(stride)
            idx = 0
            for _ in range(h):
                flt = raw[idx]
                idx += 1
                row = bytearray(raw[idx : idx + stride])
                idx += stride
                if flt == 1:
                    for i in range(bpp, stride):
                        row[i] = (row[i] + row[i - bpp]) & 0xFF
                elif flt == 2:
                    for i in range(stride):
                        row[i] = (row[i] + prev[i]) & 0xFF
                elif flt == 3:
                    for i in range(stride):
                        left = row[i - bpp] if i >= bpp else 0
                        row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
                elif flt == 4:
                    for i in range(stride):
                        a = row[i - bpp] if i >= bpp else 0
                        b = prev[i]
                        c = prev[i - bpp] if i >= bpp else 0
                        p = a + b - c
                        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                        pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                        row[i] = (row[i] + pr) & 0xFF
                rows.append(bytes(row))
                prev = row
            return w, h, bpp, rows

        # 1. H2: PPTX with real bar chart (Q1=18, Q2=29, Q3=35) renders Q3 tallest, NOT middle bar;
        #        unsupported pie chart renders honest placeholder without bar geometry.
        chart_pptx = self.tmp / "charts.pptx"
        bar_chart_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<c:chart>'
            '<c:title><c:tx><c:rich><a:p><a:r><a:t>Quarterly volumes</a:t></a:r></a:p></c:rich></c:tx></c:title>'
            '<c:plotArea><c:barChart><c:barDir val="col"/><c:ser>'
            '<c:tx><c:v>Units</c:v></c:tx>'
            '<c:cat><c:strRef><c:strCache>'
            '<c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt><c:pt idx="2"><c:v>Q3</c:v></c:pt>'
            '</c:strCache></c:strRef></c:cat>'
            '<c:val><c:numRef><c:numCache>'
            '<c:pt idx="0"><c:v>18</c:v></c:pt><c:pt idx="1"><c:v>29</c:v></c:pt><c:pt idx="2"><c:v>35</c:v></c:pt>'
            '</c:numCache></c:numRef></c:val>'
            '</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>'
        )
        pie_chart_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<c:chart>'
            '<c:title><c:tx><c:rich><a:p><a:r><a:t>Market share</a:t></a:r></a:p></c:rich></c:tx></c:title>'
            '<c:plotArea><c:pieChart><c:ser>'
            '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>60</c:v></c:pt><c:pt idx="1"><c:v>40</c:v></c:pt></c:numCache></c:numRef></c:val>'
            '</c:ser></c:pieChart></c:plotArea></c:chart></c:chartSpace>'
        )
        slide1_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
            ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
            ' xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">'
            '<p:cSld><p:spTree>'
            '<p:graphicFrame><p:xfrm><a:off x="914400" y="914400"/><a:ext cx="7315200" cy="4572000"/></p:xfrm>'
            '<a:graphic><a:graphicData><c:chart r:id="rId1"/></a:graphicData></a:graphic></p:graphicFrame>'
            '</p:spTree></p:cSld></p:sld>'
        )
        slide2_xml = slide1_xml.replace('r:id="rId1"', 'r:id="rId2"')
        pres_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
            ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<p:sldIdLst><p:sldId id="256" r:id="rIdS1"/><p:sldId id="257" r:id="rIdS2"/></p:sldIdLst>'
            '<p:sldSz cx="9144000" cy="6858000"/>'
            '</p:presentation>'
        )
        pres_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rIdS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
            '<Relationship Id="rIdS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
            '</Relationships>'
        )
        s1_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
            '</Relationships>'
        )
        s2_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart2.xml"/>'
            '</Relationships>'
        )
        with zipfile.ZipFile(chart_pptx, "w") as zf:
            zf.writestr("ppt/presentation.xml", pres_xml)
            zf.writestr("ppt/_rels/presentation.xml.rels", pres_rels)
            zf.writestr("ppt/slides/slide1.xml", slide1_xml)
            zf.writestr("ppt/slides/_rels/slide1.xml.rels", s1_rels)
            zf.writestr("ppt/slides/slide2.xml", slide2_xml)
            zf.writestr("ppt/slides/_rels/slide2.xml.rels", s2_rels)
            zf.writestr("ppt/charts/chart1.xml", bar_chart_xml)
            zf.writestr("ppt/charts/chart2.xml", pie_chart_xml)

        mproc = run_helper(self.rich_helper, "--pptx-meta", str(chart_pptx))
        self.assertEqual(mproc.returncode, 0, mproc.stderr)
        meta = json.loads(mproc.stdout)
        self.assertIn("Quarterly volumes", meta["slides"][0]["text"])
        self.assertIn("Q3 35", meta["slides"][0]["text"])
        self.assertIn("Market share", meta["slides"][1]["text"])

        if sys.platform == "darwin":
            sess = self.new_session()
            r1 = run_helper(self.rich_helper, "--pptx-slide", str(chart_pptx), "1", meta["version"], sess)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            p1 = self.fake_home / json.loads(r1.stdout)["asset"]
            w, h, bpp, rows = decode_png_rgb(p1)
            # Measure highest blue-bar pixel y (smaller y = taller bar) across the 3 bar columns inside x=[0.15..0.85]
            def highest_blue_y(x_lo, x_hi):
                best = h
                for y in range(int(h * 0.25), int(h * 0.78)):
                    row = rows[y]
                    for x in range(int(w * x_lo), int(w * x_hi), 2):
                        r, g, b = row[x * bpp : x * bpp + 3]
                        if b > 170 and b - r > 80:
                            return y
                return best

            y_q1 = highest_blue_y(0.18, 0.38)
            y_q2 = highest_blue_y(0.42, 0.58)
            y_q3 = highest_blue_y(0.64, 0.82)
            self.assertLess(y_q3, y_q2, f"Q3(35) must be taller than Q2(29): y_q1={y_q1}, y_q2={y_q2}, y_q3={y_q3}")
            self.assertLess(y_q2, y_q1, f"Q2(29) must be taller than Q1(18): y_q1={y_q1}, y_q2={y_q2}, y_q3={y_q3}")

            # Slide 2 (unsupported pieChart) must draw ZERO blue bar pixels
            r2 = run_helper(self.rich_helper, "--pptx-slide", str(chart_pptx), "2", meta["version"], sess)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            p2 = self.fake_home / json.loads(r2.stdout)["asset"]
            w2, h2, bpp2, rows2 = decode_png_rgb(p2)
            blue_px = 0
            for y in range(int(h2 * 0.20), int(h2 * 0.80), 2):
                row = rows2[y]
                for x in range(int(w2 * 0.15), int(w2 * 0.85), 2):
                    r, g, b = row[x * bpp2 : x * bpp2 + 3]
                    if b > 170 and b - r > 80:
                        blue_px += 1
            self.assertEqual(blue_px, 0, "unsupported pie chart must not draw invented bar geometry")

        # 2. M4: DOCX BlockText quote + Code paragraph styles & ODT Quotations + Preformatted/mono styles
        docx_styles = self.tmp / "typography.docx"
        w_styles = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:style w:type="paragraph" w:styleId="BlockText"><w:name w:val="Block Text"/></w:style>'
            '<w:style w:type="paragraph" w:styleId="SourceCode"><w:name w:val="Source Code"/>'
            '<w:rPr><w:rFonts w:ascii="Courier New"/></w:rPr></w:style>'
            '</w:styles>'
        )
        w_doc = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p><w:pPr><w:pStyle w:val="BlockText"/></w:pPr><w:r><w:t>Quoted block line.</w:t></w:r></w:p>'
            '<w:p><w:pPr><w:pStyle w:val="SourceCode"/></w:pPr><w:r><w:t>def greet():</w:t></w:r></w:p>'
            '<w:p><w:pPr><w:pStyle w:val="SourceCode"/></w:pPr><w:r><w:t>    return "hi"</w:t></w:r></w:p>'
            '</w:body></w:document>'
        )
        with zipfile.ZipFile(docx_styles, "w") as zf:
            zf.writestr("word/styles.xml", w_styles)
            zf.writestr("word/document.xml", w_doc)
        sess_doc = self.new_session()
        dproc = run_helper(self.rich_helper, "--doc", str(docx_styles), sess_doc)
        self.assertEqual(dproc.returncode, 0, dproc.stderr)
        dmd = json.loads(dproc.stdout)["markdown"]
        self.assertIn("> Quoted block line.", dmd)
        self.assertIn('```\ndef greet():\n    return "hi"\n```', dmd)

        odt_styles = self.tmp / "typography.odt"
        odf_styles_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
            ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
            ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"'
            ' xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">'
            '<office:font-face-declarations>'
            '<style:font-face style:name="MonoFace" svg:font-family="Liberation Mono" style:font-pitch="fixed"/>'
            '</office:font-face-declarations>'
            '<office:styles>'
            '<style:style style:name="Quotations" style:family="paragraph"/>'
            '<style:style style:name="Preformatted_20_Text" style:display-name="Preformatted Text" style:family="paragraph">'
            '<style:text-properties style:font-name="MonoFace"/>'
            '</style:style>'
            '</office:styles></office:document-styles>'
        )
        odf_content_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
            ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
            ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">'
            '<office:automatic-styles>'
            '<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Quotations"/>'
            '<style:style style:name="P2" style:family="paragraph" style:parent-style-name="Preformatted_20_Text"/>'
            '<style:style style:name="T1" style:family="text"><style:text-properties style:font-name="MonoFace"/></style:style>'
            '</office:automatic-styles>'
            '<office:body><office:text>'
            '<text:p text:style-name="P1">ODF quotation paragraph.</text:p>'
            '<text:p text:style-name="P2"><text:span text:style-name="T1">let x</text:span><text:s/>= 1;</text:p>'
            '<text:p text:style-name="P2"><text:s text:c="4"/>return x;</text:p>'
            '</office:text></office:body></office:document-content>'
        )
        with zipfile.ZipFile(odt_styles, "w") as zf:
            zf.writestr("styles.xml", odf_styles_xml)
            zf.writestr("content.xml", odf_content_xml)
        oproc = run_helper(self.rich_helper, "--doc", str(odt_styles), sess_doc)
        self.assertEqual(oproc.returncode, 0, oproc.stderr)
        omd = json.loads(oproc.stdout)["markdown"]
        self.assertIn("> ODF quotation paragraph.", omd)
        self.assertIn("```\nlet x = 1;\n    return x;\n```", omd)
        self.assertNotIn("`let x`", omd, "code block spans must not be fragmented with inline backticks")

        # 3. L4: Archive timeBasis distinguishes ZIP unspecified wall time vs TAR UTC instants
        zpath = self.tmp / "tb.zip"
        with zipfile.ZipFile(zpath, "w") as zf:
            zi = zipfile.ZipInfo("a.txt", date_time=(2026, 12, 8, 0, 0, 0))
            zf.writestr(zi, "hello")
        zout = json.loads(run_helper(self.rich_helper, "--archive", str(zpath)).stdout)
        self.assertEqual(zout["timeBasis"], "local-unspecified")
        self.assertEqual(zout["entries"][0]["modified"], "2026-12-08 00:00")

        tpath = self.tmp / "tb.tar.gz"
        with tarfile.open(tpath, "w:gz") as tf:
            ti = tarfile.TarInfo("a.txt")
            ti.size = 5
            ti.mtime = 1796659200  # 2026-12-07 16:00:00 UTC
            import io
            tf.addfile(ti, io.BytesIO(b"hello"))
        tout = json.loads(run_helper(self.rich_helper, "--archive", str(tpath)).stdout)
        self.assertEqual(tout["timeBasis"], "UTC")
        self.assertTrue(tout["entries"][0]["modified"].endswith(" UTC"))

    def test_open_apps_suffix_discovery_and_noise_filtering(self):
        noise_names = {"whatsapp", "wechat", "telegram", "discord", "slack", "microsoft outlook", "warp", "terminal", "herdr"}
        for name, expected_ext in [
            ("doc.pdf", "pdf"),
            ("report.docx", "docx"),
            ("deck.pptx", "pptx"),
            ("sheet.xlsx", "xlsx"),
            ("clip.mp4", "mp4"),
            ("bundle.tar.gz", "tar.gz"),
            ("notes.md", "md"),
            ("store.sqlite", "sqlite"),
        ]:
            target = self.tmp / name
            target.write_bytes(b"sample")
            proc = run_helper(self.rich_helper, "--open-apps", str(target))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["ext"], expected_ext)
            self.assertIsInstance(payload["apps"], list)
            seen = set()
            for app in payload["apps"]:
                self.assertIn("name", app)
                self.assertIn("bundle", app)
                self.assertNotIn(app["bundle"], seen, f"duplicate bundle for {name}")
                seen.add(app["bundle"])
                self.assertNotIn(app["name"].lower(), noise_names, f"noise app leaked for {name}: {app}")
                self.assertNotIn("\u200e", app["name"], "bidi control characters must be stripped")
            if sys.platform == "darwin" and expected_ext in ("pdf", "tar.gz"):
                self.assertGreater(len(payload["apps"]), 0, f"expected at least one macOS app for {name}")

        # Non-existent path still succeeds cleanly by extension lookup without crashing
        missing = self.tmp / "missing.pdf"
        proc_missing = run_helper(self.rich_helper, "--open-apps", str(missing))
        self.assertEqual(proc_missing.returncode, 0, proc_missing.stderr)
        missing_payload = json.loads(proc_missing.stdout)
        self.assertEqual(missing_payload["ext"], "pdf")
        self.assertIsInstance(missing_payload["apps"], list)

        # Batch startup warmer returns all key suffix families + __code__ with zero noise apps
        import time
        t0 = time.perf_counter()
        proc_warm = run_helper(self.rich_helper, "--warm-open-apps")
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertEqual(proc_warm.returncode, 0, proc_warm.stderr)
        self.assertLess(elapsed_ms, 3000.0, f"--warm-open-apps took too long: {elapsed_ms:.1f}ms")
        warm = json.loads(proc_warm.stdout)
        for required_key in (
            "pdf", "docx", "pptx", "xlsx", "csv", "mp4", "webm", "mp3",
            "png", "svg", "zip", "tar.gz", "sqlite", "md", "ipynb", "__code__",
        ):
            self.assertIn(required_key, warm, f"missing warm key: {required_key}")
            self.assertIsInstance(warm[required_key]["apps"], list)
            for app in warm[required_key]["apps"]:
                self.assertNotIn(app["name"].lower(), noise_names, f"noise app in warm[{required_key}]: {app}")

    def test_office_and_parquet_readers_are_lazy_loaded(self):
        probe_script = (
            "import importlib.util, sys; "
            "spec = importlib.util.spec_from_file_location('rr', sys.argv[1]); "
            "mod = importlib.util.module_from_spec(spec); "
            "spec.loader.exec_module(mod); "
            "print('office_readers' in sys.modules, 'parquet_reader' in sys.modules)"
        )
        proc = subprocess.run(
            [sys.executable, "-c", probe_script, str(self.rich_helper)],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(
            proc.stdout.strip(),
            "False False",
            "importing read_rich_file.py must not eagerly load office_readers or parquet_reader",
        )

    def test_prepare_doc_assets_reports_dims_and_caps_oversized_png(self):
        import importlib.util
        import struct
        import zlib
        spec = importlib.util.spec_from_file_location("rr_assets", str(self.rich_helper))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        def make_png(path, w, h):
            def chunk(tag, data):
                return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
            raw = b"".join(b"\x00" + (b"\x40\x80\xc0" * w) for _ in range(h))
            ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
            path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

        sess = self.tmp / "rich-view-dims"
        sess.mkdir()
        small = sess / "small.png"
        big = sess / "big.png"
        make_png(small, 300, 150)
        make_png(big, 2800, 1400)
        rel_small = f"cache/echo-files/{sess.name}/small.png"
        rel_big = f"cache/echo-files/{sess.name}/big.png"
        dims = mod._prepare_doc_assets(sess, [rel_small, rel_big])
        self.assertEqual(dims[rel_small], {"width": 300, "height": 150})
        if os.path.exists("/usr/bin/sips"):
            self.assertEqual(dims[rel_big], {"width": 2400, "height": 1200})
        else:
            self.assertEqual(dims[rel_big], {"width": 2800, "height": 1400})


if __name__ == "__main__":
    unittest.main()
