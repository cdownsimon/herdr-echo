"""Headless regression tests for bounded previews of untrusted files."""
import io
import os
import sqlite3
import struct
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MOD))
try:
    import office_readers as office
    import parquet_reader as parquet
    import read_notebook as nb_reader
    import read_rich_file as rich
finally:
    sys.path.pop(0)


def varint(n):
    out = bytearray()
    while n > 127:
        out.append(128 | (n & 127))
        n >>= 7
    out.append(n)
    return bytes(out)


def delta_run(first, rest, count):
    """DELTA_BINARY_PACKED with one change followed by a constant run."""
    block = 128
    result = bytearray(varint(block) + b"\x04" + varint(count) + varint(first * 2))
    for i in range(1, count, block):
        delta = rest - first if i == 1 else 0
        minimum = min(0, delta)
        width = abs(delta).bit_length()
        result.extend(varint(-2 * minimum - 1 if minimum < 0 else 0))
        result.extend([width, width, width, width])
        if width:
            packed = delta - minimum
            for j in range(1, block):
                packed |= (-minimum) << (j * width)
            result.extend(packed.to_bytes(width * 16, "little"))
    return bytes(result)


class ParquetLimitTests(unittest.TestCase):
    def test_delta_prefix_expansion_and_row_limit(self):
        count, base = 5000, 50000
        page = (delta_run(0, base, count) + delta_run(base, 1, count)
                + b"a" * base + b"x" * (count - 1))
        self.assertLess(len(page), 56000)
        args = (page, 0, parquet.ENC_DELTA_BYTE_ARRAY, parquet.PT_BYTE_ARRAY, count, 0, None)
        self.assertEqual(parquet._decode_values(*args, max_decode=0), [])
        self.assertEqual(parquet._decode_values(*args, max_decode=2), [b"a" * base, b"a" * base + b"x"])
        with self.assertRaisesRegex(parquet.ParquetProblem, "decoded byte budget exceeded"):
            parquet._decode_values(*args, max_decode=2000)

    def test_byte_budget_across_pages_and_encodings(self):
        for encoding, page in [
            (parquet.ENC_PLAIN, struct.pack("<I", 4096) + b"a" * 4096),
            (parquet.ENC_DELTA_LENGTH_BYTE_ARRAY, delta_run(4096, 0, 1) + b"a" * 4096),
            (parquet.ENC_DELTA_BYTE_ARRAY, delta_run(0, 0, 1) + delta_run(4096, 0, 1) + b"a" * 4096),
        ]:
            with self.subTest(encoding=encoding):
                args = (page, 0, encoding, parquet.PT_BYTE_ARRAY, 1, 0, None)
                remaining = [8191]
                self.assertEqual(parquet._decode_values(*args, decoded_budget=remaining), [b"a" * 4096])
                with self.assertRaisesRegex(parquet.ParquetProblem, "decoded byte budget exceeded"):
                    parquet._decode_values(*args, decoded_budget=remaining)

    def test_invalid_prefix_and_mismatched_counts(self):
        for page in [delta_run(1, 0, 1) + delta_run(0, 0, 1),
                     delta_run(0, 0, 1) + delta_run(0, 0, 2)]:
            with self.assertRaises(parquet.ParquetProblem):
                parquet._decode_values(page, 0, parquet.ENC_DELTA_BYTE_ARRAY, parquet.PT_BYTE_ARRAY, 1, 0, None)


class BackendFileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)

    def test_notebook_nonregular_inputs_fail_without_blocking(self):
        pipe = self.base / "pipe.ipynb"
        os.mkfifo(pipe)
        device = self.base / "device.py"
        device.symlink_to("/dev/zero")
        for path in (pipe, device):
            for args in ([], ["--source"], ["--envelope"]):
                with self.subTest(path=path, args=args):
                    proc = subprocess.run([sys.executable, "-B", str(MOD / "read_notebook.py"), str(path), *args],
                                          timeout=5, capture_output=True, text=True)
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertIn("regular notebook", proc.stderr)

    def test_sqlite_live_wal_does_not_touch_shm(self):
        db = self.base / "live.db"
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE t (value INTEGER)")
        conn.execute("INSERT INTO t VALUES (7)")
        conn.commit()
        shm = self.base / "live.db-shm"
        os.utime(shm, (1000000, 1000000))
        before = shm.stat().st_mtime_ns
        result = rich.read_sqlite(db)
        self.assertEqual(result["rows"], [[7]])
        self.assertEqual(shm.stat().st_mtime_ns, before)
        os.utime(shm, (2000000, 2000000))
        self.assertTrue(rich.read_sqlite(db, known_version=result["version"])["same"])
        conn.execute("INSERT INTO t VALUES (8)")
        conn.commit()
        self.assertEqual(rich.read_sqlite(db, known_version=result["version"])["rows"], [[7], [8]])

    def test_sqlite_rejects_links_and_nonregular_sidecars(self):
        db = self.base / "test.db"
        db.touch()
        wal = self.base / "test.db-wal"
        for target in (db, self.base / "missing"):
            wal.symlink_to(target)
            with self.assertRaisesRegex(rich.RichProblem, "WAL"):
                rich.read_sqlite(db)
            wal.unlink()
        os.mkfifo(wal)
        with self.assertRaisesRegex(rich.RichProblem, "WAL"):
            rich.read_sqlite(db)
        wal.unlink()
        db.unlink()
        os.mkfifo(db)
        with self.assertRaises(rich.RichProblem):
            rich.read_sqlite(db)

    def test_snapshot_rechecks_descriptor_and_bounds_growth(self):
        file = self.base / "data"
        file.write_bytes(b"abcd")
        alias = self.base / "alias"
        alias.symlink_to(file)
        with self.assertRaises(OSError):
            rich._open_sqlite_file(alias, file.stat())
        target = self.base / "copy"
        with self.assertRaises(OSError):
            rich._copy_sqlite_file(io.BytesIO(b"abcde"), target, 4)
        self.assertEqual(target.read_bytes(), b"abcd")

    def test_compressed_empty_tar_and_invalid_streams(self):
        for fmt in ("gz", "bz2", "xz"):
            with self.subTest(fmt=fmt):
                path = self.base / ("empty.tar." + fmt)
                with tarfile.open(path, "w:" + fmt):
                    pass
                result = rich.read_archive(path)
                self.assertEqual(result["entryCount"], 0)
                self.assertEqual(result["entries"], [])
                self.assertFalse(result["truncated"])
                for bad in (path.read_bytes()[:-6], b"", b"corrupt"):
                    path.write_bytes(bad)
                    with self.assertRaises(rich.RichProblem):
                        rich.read_archive(path)

    def test_zip_comment_cannot_hide_real_directory_size(self):
        path = self.base / "test.zip"
        def record(size, comment):
            return struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, size, 0, len(comment)) + comment
        for suffix in (b"", b"trailing bytes"):
            path.write_bytes(record(rich.MAX_ZIP_CD_BYTES + 1, record(10, b"") + suffix))
            with self.assertRaises(rich.RichProblem):
                rich._preflight_zip_archive(path, path.stat())
        path.write_bytes(record(10, b"") + b"x")
        with self.assertRaises(rich.RichProblem):
            rich._preflight_zip_archive(path, path.stat())
        with zipfile.ZipFile(path, "w") as archive:
            archive.comment = b"ordinary comment"
        self.assertEqual(rich.read_archive(path)["entryCount"], 0)

    def test_xml_depth_limit_in_both_parser_modes(self):
        def xml(depth):
            return b"<x>" * depth + b"</x>" * depth
        office._xml_fromstring(xml(office.MAX_XML_DEPTH))
        office._xml_fromstring(b"<r>" + b"<x/>" * 500 + b"</r>")
        with self.assertRaisesRegex(office.OfficeProblem, "nesting"):
            office._xml_fromstring(xml(2000))
        with self.assertRaisesRegex(office.OfficeProblem, "nesting"):
            list(office._xml_iterparse(io.BytesIO(xml(office.MAX_XML_DEPTH + 1)), events=("start", "end")))

    def test_nested_office_archives_and_independent_walker_guards(self):
        for ext, tag, parent, reader in [
            ("odt", "section", "text", lambda p: office.read_odt(p, None, "")),
            ("odp", "g", "page", office.read_presentation),
            ("pptx", "grpSp", "spTree", office.read_presentation),
            ("ods", "table-row-group", "table", lambda p: rich._read_ods(p, 0)),
        ]:
            with self.subTest(ext=ext):
                path = self.base / ("deep." + ext)
                ns = ' xmlns="urn:oasis:names:tc:opendocument:xmlns:table:1.0"' if ext == "ods" else ""
                xml = (f"<root{ns}><{parent}>" + f"<{tag}>" * 1500 + f"</{tag}>" * 1500
                       + f"</{parent}></root>")
                with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    zf.writestr("ppt/slides/slide1.xml" if ext == "pptx" else "content.xml", xml)
                with self.assertRaisesRegex(office.OfficeProblem, "nesting"):
                    reader(path)
                # Verify recursion is bounded even when handed an already parsed tree.
                with patch.object(office, "_xml_fromstring", side_effect=office.ET.fromstring):
                    with self.assertRaisesRegex(office.OfficeProblem, "nesting"):
                        reader(path)

    def test_sec2_parquet_dict_utf8_prefix_and_delta_int_bounds(self):
        # SEC-2 bypass #1: 30 MiB multibyte UTF-8 dict entry formatted 2000x stays fast (<0.5s)
        import time
        huge_utf8 = ("é".encode("utf-8")) * (15 * 1024 * 1024)  # 30 MiB multibyte UTF-8
        col = parquet._LeafColumn(["s"], "s", {1: parquet.PT_BYTE_ARRAY, 6: parquet.CT_UTF8}, 0, 0)
        t0 = time.monotonic()
        for _ in range(2000):
            s = parquet._format_scalar(huge_utf8, col, max_cell_chars=4096)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.5, f"30 MiB UTF-8 dict formatting took {elapsed:.2f}s")
        self.assertEqual(len(s), 4097)
        self.assertTrue(s.endswith("…"))
        self.assertNotIn("\ufffd", s)

        # SEC-2 bypass #2: DELTA_BINARY_PACKED with 200,000 INT64 values only allocates max_decode values
        page = delta_run(10, 11, 200000)
        vals = parquet._decode_values(
            page, 0, parquet.ENC_DELTA_BINARY_PACKED, parquet.PT_INT64, 200000, 0, None, max_decode=5
        )
        self.assertEqual(vals, [10, 11, 11, 11, 11])

        # BYTE_STREAM_SPLIT fixed-len byte array enforces decoded_budget
        bss = b"\x00" * 64
        with self.assertRaisesRegex(parquet.ParquetProblem, "decoded byte budget exceeded"):
            parquet._decode_values(
                bss, 0, parquet.ENC_BYTE_STREAM_SPLIT, parquet.PT_FIXED_LEN_BYTE_ARRAY,
                4, 16, None, max_decode=4, decoded_budget=[32]
            )

    def test_sec10_zip64_nonsentinel_eocd_and_office_preflight(self):
        # ZIP64 archive with non-sentinel standard EOCD (entries=1, cd_size=10) + real 33.6 MiB ZIP64 CD size
        path = self.base / "z64_oversized.zip"
        z64_eocd = struct.pack(
            "<4sQHHIIQQQQ",
            b"PK\x06\x06", 44, 45, 45, 0, 0,
            100, 100, 35 * 1024 * 1024, 0,
        )
        z64_locator = struct.pack("<4sIQI", b"PK\x06\x07", 0, 0, 1)
        std_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, 10, 0, 0)
        path.write_bytes(z64_eocd + z64_locator + std_eocd)
        with self.assertRaises(rich.RichProblem):
            rich._preflight_zip_archive(path, path.stat())
        with self.assertRaises(office.OfficeProblem):
            office._preflight_zip_eocd(path)

        # Ambiguous EOCD comment rejected by office_readers._preflight_zip_eocd too
        ambig = self.base / "ambig.docx"
        inner = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, 10, 0, 0)
        ambig.write_bytes(struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, 10, 0, len(inner)) + inner)
        with self.assertRaisesRegex(office.OfficeProblem, "Ambiguous"):
            office._preflight_zip_eocd(ambig)

    def test_r7_notebook_preserves_missing_fields_as_null_for_js_rejection(self):
        import json as _json
        p = self.base / "missing.ipynb"
        p.write_text('{"nbformat":4,"cells":[{},{"cell_type":"code"}]}', encoding="utf-8")
        slim = _json.loads(nb_reader.read_notebook(str(p)))
        # read_notebook intentionally passes cell-level defects through to JS notebook.js/notebook-code.js
        # with explicit null for missing fields (never synthesizing valid empty strings or code types).
        self.assertIsNone(slim["cells"][0]["cell_type"])
        self.assertIsNone(slim["cells"][0]["source"])
        self.assertIsNone(slim["cells"][1]["source"])
        for valid in (
            '{"nbformat":4,"cells":[]}',
            '{"nbformat":4,"cells":[{"cell_type":"code","source":""}]}',
            '{"nbformat":4,"cells":[{"cell_type":"markdown","source":[]}]}',
        ):
            p = self.base / "ok.ipynb"
            p.write_text(valid, encoding="utf-8")
            self.assertTrue(nb_reader.read_notebook(str(p)))

    def test_r9_nonempty_compressed_tar_detects_trailer_damage(self):
        for fmt in ("gz", "bz2", "xz"):
            with self.subTest(fmt=fmt):
                path = self.base / f"three.tar.{fmt}"
                with tarfile.open(path, f"w:{fmt}") as tf:
                    for idx in range(3):
                        data = f"hello {idx}\n".encode("utf-8")
                        info = tarfile.TarInfo(f"f{idx}.txt")
                        info.size = len(data)
                        tf.addfile(info, io.BytesIO(data))
                good = path.read_bytes()
                res = rich.read_archive(path)
                self.assertEqual(res["entryCount"], 3)
                self.assertFalse(res["truncated"])
                # Remove last 5 compressed bytes -> must fail cleanly
                path.write_bytes(good[:-5])
                with self.assertRaises(rich.RichProblem):
                    rich.read_archive(path)
                # Flip a bit in the trailer (7th byte from end) -> must fail cleanly
                corrupted = bytearray(good)
                corrupted[-7] ^= 0x40
                path.write_bytes(bytes(corrupted))
                with self.assertRaises(rich.RichProblem):
                    rich.read_archive(path)

    def test_sec10_zip64_reloff_vs_eocd76_and_spoofed_entry_count(self):
        # 1. Decoy PK\x06\x06 at offset 0 (reloff=0, small) + real oversized PK\x06\x06 at eocd - 76
        path = self.base / "z64_diff.zip"
        decoy_z64 = struct.pack("<4sQHHIIQQQQ", b"PK\x06\x06", 44, 45, 45, 0, 0, 1, 1, 100, 0)
        real_z64 = struct.pack("<4sQHHIIQQQQ", b"PK\x06\x06", 44, 45, 45, 0, 0, 1100, 1100, 35 * 1024 * 1024, 0)
        z64_locator = struct.pack("<4sIQI", b"PK\x06\x07", 0, 0, 1)  # reloff=0 points to decoy!
        std_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, 10, 0, 0)
        path.write_bytes(decoy_z64 + real_z64 + z64_locator + std_eocd)
        with self.assertRaises(rich.RichProblem):
            rich._preflight_zip_archive(path, path.stat())
        with self.assertRaises(office.OfficeProblem):
            office._preflight_zip_eocd(path)

        # 2. Non-ZIP64 spoofed total_entries=1 hiding 50,005 CD entries (> office.MAX_ZIP_MEMBERS)
        spoof = self.base / "spoof_entries.docx"
        cd_entry = struct.pack("<4sHHHHHHIIIHHHHHII", b"PK\x01\x02", 20, 20, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0) + b"a"
        cd_count = office.MAX_ZIP_MEMBERS + 5
        cd_bytes = cd_entry * cd_count
        spoof_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, len(cd_bytes), 0, 0)
        spoof.write_bytes(cd_bytes + spoof_eocd)
        with self.assertRaisesRegex(office.OfficeProblem, "too many entries"):
            office._preflight_zip_eocd(spoof)

        # 3. Prepended prefix shifting real CD to eocd - cd_size while EOCD cd_off=0 points to zeros
        spoof_concat = self.base / "spoof_concat.docx"
        spoof_concat.write_bytes(b"\x00" * 64 + cd_bytes + spoof_eocd)
        with self.assertRaisesRegex(office.OfficeProblem, "too many entries"):
            office._preflight_zip_eocd(spoof_concat)

        # 4. SEC-10 Round-3: PK\x06\x07 locator tucked in last CD entry's 20-byte comment + decoy PK\x06\x06 at offset 0
        decoy_z64_0 = struct.pack("<4sQHHIIQQQQ", b"PK\x06\x06", 44, 45, 45, 0, 0, 1, 1, 100, 0)
        fake_loc_comment = struct.pack("<4sIQI", b"PK\x06\x07", 0, 0, 1)
        last_cd_entry = (
            struct.pack("<4sHHHHHHIIIHHHHHII", b"PK\x01\x02", 20, 20, 0, 0, 0, 0, 0, 0, 0, 1, 0, 20, 0, 0, 0, 0)
            + b"z" + fake_loc_comment
        )
        tucked_cd = (cd_entry * cd_count) + last_cd_entry
        tucked_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, len(tucked_cd), len(decoy_z64_0), 0)
        tucked_zip = self.base / "locator_in_comment.zip"
        tucked_zip.write_bytes(decoy_z64_0 + tucked_cd + tucked_eocd)
        with self.assertRaisesRegex(office.OfficeProblem, "too many entries"):
            office._preflight_zip_eocd(tucked_zip)
        # Also test against rich.MAX_ZIP_ENTRIES (200,000) with >200,000 CD entries
        rich_tucked_cd = (cd_entry * (rich.MAX_ZIP_ENTRIES + 5)) + last_cd_entry
        rich_tucked_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, len(rich_tucked_cd), len(decoy_z64_0), 0)
        rich_tucked_zip = self.base / "locator_in_comment_rich.zip"
        rich_tucked_zip.write_bytes(decoy_z64_0 + rich_tucked_cd + rich_tucked_eocd)
        with self.assertRaisesRegex(rich.RichProblem, "too many entries"):
            rich._preflight_zip_archive(rich_tucked_zip, rich_tucked_zip.stat())

        # 5. NEW-7: Valid small ZIP64 archive using 0xFFFF/0xFFFFFFFF sentinels must be accepted
        valid_z64 = self.base / "valid_z64_sentinel.zip"
        payload = b"hello"
        lfh = struct.pack("<4sHHHHHIIIHH", b"PK\x03\x04", 45, 0, 0, 0, 0, 0, len(payload), len(payload), 5, 0) + b"a.txt" + payload
        one_cd = struct.pack("<4sHHHHHHIIIHHHHHII", b"PK\x01\x02", 45, 45, 0, 0, 0, 0, 0, len(payload), len(payload), 5, 0, 0, 0, 0, 0, 0) + b"a.txt"
        z64_off = len(lfh) + len(one_cd)
        z64_rec = struct.pack("<4sQHHIIQQQQ", b"PK\x06\x06", 44, 45, 45, 0, 0, 1, 1, len(one_cd), len(lfh))
        z64_loc = struct.pack("<4sIQI", b"PK\x06\x07", 0, z64_off, 1)
        sent_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        valid_z64.write_bytes(lfh + one_cd + z64_rec + z64_loc + sent_eocd)
        office._preflight_zip_eocd(valid_z64)  # must not raise

    def test_sec2_bitpacked_levels_and_g2_g3_repeated_rows(self):
        import time
        # 1. SEC-2: 2M 1-bit bit-packed def_levels in both ENC_RLE bit-packed run and ENC_BIT_PACKED run in C speed
        n_vals = 2_000_000
        num_groups = n_vals // 8
        bp_run = varint((num_groups << 1) | 1) + (b"\xff" * (n_vals // 8))
        t0 = time.monotonic()
        out_rle, _, eq_rle = parquet._decode_rle_hybrid_bounded(bp_run, 0, len(bp_run), 1, n_vals, collect_limit=10, count_eq=1)
        out_dep, _, eq_dep = parquet._decode_bit_packed_deprecated(b"\xff" * (n_vals // 8), 0, n_vals, 1, collect_limit=10, count_eq=1)
        elapsed_bp = time.monotonic() - t0
        self.assertEqual(len(out_rle), 10)
        self.assertEqual(eq_rle, n_vals)
        self.assertEqual(len(out_dep), 10)
        self.assertEqual(eq_dep, n_vals)
        self.assertLess(elapsed_bp, 0.25, f"2M 1-bit bit-packed count took {elapsed_bp:.3f}s")

        # 1b. SEC-2 Round-4: Zero-length RLE/bit-packed runs rejected immediately; cumulative RLE run budget enforced
        with self.assertRaisesRegex(parquet.ParquetProblem, "zero-length"):
            parquet._decode_rle_hybrid_bounded(b"\x01" * 100, 0, 100, 1, 10)
        with self.assertRaisesRegex(parquet.ParquetProblem, "zero-length"):
            parquet._decode_rle_hybrid_bounded(b"\x00\x00" * 100, 0, 200, 1, 10)
        many_tiny_runs = b"\x02\x00" * (parquet.MAX_RLE_RUNS_TOTAL + 5)
        t_rle = time.monotonic()
        with self.assertRaisesRegex(parquet.ParquetProblem, "run budget"):
            parquet._decode_rle_hybrid_bounded(many_tiny_runs, 0, len(many_tiny_runs), 1, parquet.MAX_RLE_RUNS_TOTAL + 5)
        self.assertLess(time.monotonic() - t_rle, 0.5, "cumulative RLE run budget rejects tiny-run DoS quickly")

        # 2. G2 & G3: Repeated column with 5,000 and 24,000 1-element rows returns exact requested rows & low rep_budget
        def build_rep_v2_page(row_count):
            rep_rle = varint(row_count << 1) + b"\x00"
            def_rle = varint(row_count << 1) + b"\x01"
            val_buf = delta_run(1, 1, row_count)
            def t_zigzag(n):
                return varint((n << 1) ^ (n >> 63))
            def t_i32(prev, fid, val):
                return bytes([((fid - prev) << 4) | 5]) + t_zigzag(val)
            dph2 = bytearray()
            dph2 += t_i32(0, 1, row_count) + t_i32(1, 2, 0) + t_i32(2, 3, row_count)
            dph2 += t_i32(3, 4, parquet.ENC_DELTA_BINARY_PACKED)
            dph2 += t_i32(4, 5, len(def_rle)) + t_i32(5, 6, len(rep_rle))
            dph2 += bytes([((7 - 6) << 4) | 2]) + b"\x00"
            payload = rep_rle + def_rle + val_buf
            hdr = bytearray()
            hdr += t_i32(0, 1, parquet.PAGE_DATA_V2) + t_i32(1, 2, len(payload)) + t_i32(2, 3, len(payload))
            hdr += bytes([((8 - 3) << 4) | 12]) + dph2 + b"\x00"
            return b"PAR1" + bytes(hdr) + payload

        col = parquet._LeafColumn(["arr"], "arr", {1: parquet.PT_INT64}, max_def=1, max_rep=1, ancestors=[(1, 1, True, False)])
        raw_5k = build_rep_v2_page(5000)
        vals_100, hit_100 = parquet._read_column_chunk(
            io.BytesIO(raw_5k), len(raw_5k), col, {4: parquet.CODEC_UNCOMPRESSED, 5: 5000, 9: 4},
            rows_wanted=100, budget=[0], max_cell_chars=4096, rep_budget=[parquet.MAX_REPEATED_VALUES_TOTAL],
        )
        self.assertEqual((len(vals_100), hit_100), (100, False), "G2: 5000-row repeated page returns all 100 requested rows")
        vals_1, hit_1 = parquet._read_column_chunk(
            io.BytesIO(raw_5k), len(raw_5k), col, {4: parquet.CODEC_UNCOMPRESSED, 5: 5000, 9: 4},
            rows_wanted=1, budget=[0], max_cell_chars=4096, rep_budget=[parquet.MAX_REPEATED_VALUES_TOTAL],
        )
        self.assertEqual((vals_1, hit_1), (["[1]"], False), "G2: 1-row request returns complete '[1]' without ellipsis")

        # G3: 7 repeated columns × 24,000 rows requesting 2,000 rows uses ~14,007 total rep_budget and succeeds
        raw_24k = build_rep_v2_page(24000)
        shared_rep = [parquet.MAX_REPEATED_VALUES_TOTAL]
        for _ in range(7):
            vals_2k, hit_2k = parquet._read_column_chunk(
                io.BytesIO(raw_24k), len(raw_24k), col, {4: parquet.CODEC_UNCOMPRESSED, 5: 24000, 9: 4},
                rows_wanted=2000, budget=[0], max_cell_chars=4096, rep_budget=shared_rep,
            )
            self.assertEqual((len(vals_2k), hit_2k), (2000, False))
        self.assertGreater(shared_rep[0], parquet.MAX_REPEATED_VALUES_TOTAL - 15000, "G3: 7x24k cols charge only ~2001 levels each")

    def test_sec2_repeated_column_budget_bounds_memory_and_time(self):
        # Construct an RLE-encoded DataPageV2 with 1,000,000 repeated elements belonging to 1 row
        import time
        def encode_rle_const(val, count, bit_width=1):
            # RLE run header: (count << 1) varint + val byte
            return varint(count << 1) + bytes([val])
        n_vals = 1_000_000
        # rep_levels: one 0 (start row 0) + 999,999 ones (same row)
        rep_rle = encode_rle_const(0, 1) + encode_rle_const(1, n_vals - 1)
        # def_levels: 1,000,000 ones (all present)
        def_rle = encode_rle_const(1, n_vals)
        # values: DELTA_BINARY_PACKED of 1,000,000 zeros
        val_buf = delta_run(0, 0, n_vals)
        # Build DataPageV2 Thrift header (type=3, uncomp_sz, comp_sz, dph2={1:n_vals,2:0,3:1,4:DELTA,5:def_len,6:rep_len,7:False})
        def t_varint(n):
            return varint(n)
        def t_zigzag(n):
            return varint((n << 1) ^ (n >> 63))
        def t_i32(prev, fid, val):
            return bytes([((fid - prev) << 4) | 5]) + t_zigzag(val)
        dph2 = bytearray()
        dph2 += t_i32(0, 1, n_vals)
        dph2 += t_i32(1, 2, 0)
        dph2 += t_i32(2, 3, 1)
        dph2 += t_i32(3, 4, parquet.ENC_DELTA_BINARY_PACKED)
        dph2 += t_i32(4, 5, len(def_rle))
        dph2 += t_i32(5, 6, len(rep_rle))
        dph2 += bytes([((7 - 6) << 4) | 2])  # bool False
        dph2 += b"\x00"
        page_payload = rep_rle + def_rle + val_buf
        hdr = bytearray()
        hdr += t_i32(0, 1, parquet.PAGE_DATA_V2)
        hdr += t_i32(1, 2, len(page_payload))
        hdr += t_i32(2, 3, len(page_payload))
        hdr += bytes([((8 - 3) << 4) | 12]) + dph2
        hdr += b"\x00"
        stream = io.BytesIO(b"PAR1" + bytes(hdr) + page_payload)
        col = parquet._LeafColumn(["arr"], "arr", {1: parquet.PT_INT64}, max_def=1, max_rep=1, ancestors=[(1, 1, True, False)])
        cmeta = {4: parquet.CODEC_UNCOMPRESSED, 5: n_vals, 9: 4}
        t0 = time.monotonic()
        rep_budget = [parquet.MAX_REPEATED_VALUES_TOTAL]
        vals, hit = parquet._read_column_chunk(
            stream, len(stream.getvalue()), col, cmeta, rows_wanted=1,
            budget=[0], max_cell_chars=4096, rep_budget=rep_budget,
        )
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.5, f"1M repeated column decode took {elapsed:.2f}s")
        self.assertTrue(hit, "capped repeated page marks truncated")
        self.assertEqual(len(vals), 1)
        self.assertTrue(vals[0].endswith("…"))
        self.assertGreater(rep_budget[0], parquet.MAX_REPEATED_VALUES_TOTAL - 10000)

    def test_sec2_dictionary_and_delta_miniblock_budgets(self):
        import time

        def t_zigzag(n):
            return varint((n << 1) ^ (n >> 63))

        def t_i32(prev, fid, val):
            return bytes([((fid - prev) << 4) | 5]) + t_zigzag(val)

        # 1. PT_BOOLEAN PAGE_DICTIONARY exceeding MAX_DICT_ENTRIES_TOTAL is rejected immediately before decode
        d_nvals = 2_000_000
        dict_payload = b"\x00" * ((d_nvals + 7) // 8)
        dph = t_i32(0, 1, d_nvals) + t_i32(1, 2, parquet.ENC_PLAIN) + b"\x00"
        hdr = (
            t_i32(0, 1, parquet.PAGE_DICTIONARY)
            + t_i32(1, 2, len(dict_payload))
            + t_i32(2, 3, len(dict_payload))
            + bytes([((7 - 3) << 4) | 12]) + dph
            + b"\x00"
        )
        raw_stream = b"PAR1" + hdr + dict_payload
        col = parquet._LeafColumn(["flag"], "flag", {1: parquet.PT_BOOLEAN}, max_def=0, max_rep=0, ancestors=[])
        cmeta = {4: parquet.CODEC_UNCOMPRESSED, 5: 1, 9: 4}
        t0 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem):
            parquet._read_column_chunk(
                io.BytesIO(raw_stream), len(raw_stream), col, cmeta, rows_wanted=1,
                budget=[0], max_cell_chars=4096,
                decoded_budget=[parquet.MAX_DECOMPRESSED_BYTES],
                dict_entry_budget=[parquet.MAX_DICT_ENTRIES_TOTAL],
            )
        self.assertLess(time.monotonic() - t0, 0.2, "SEC-2: oversized PT_BOOLEAN dictionary rejects immediately")

        # 2. Cumulative dict_entry_budget across columns caps scalar dictionaries cleanly
        small_nvals = 300_000
        small_payload = b"\x00" * ((small_nvals + 7) // 8)
        small_dph = t_i32(0, 1, small_nvals) + t_i32(1, 2, parquet.ENC_PLAIN) + b"\x00"
        small_hdr = (
            t_i32(0, 1, parquet.PAGE_DICTIONARY)
            + t_i32(1, 2, len(small_payload))
            + t_i32(2, 3, len(small_payload))
            + bytes([((7 - 3) << 4) | 12]) + small_dph
            + b"\x00"
        )
        # Empty data page follows small dict so column 1 fails on budget on column 2
        shared_dict_budget = [parquet.MAX_DICT_ENTRIES_TOTAL]
        shared_dict_budget[0] -= small_nvals
        with self.assertRaises(parquet.ParquetProblem):
            parquet._read_column_chunk(
                io.BytesIO(b"PAR1" + small_hdr + small_payload),
                len(b"PAR1" + small_hdr + small_payload),
                col, cmeta, rows_wanted=1, budget=[0], max_cell_chars=4096,
                decoded_budget=[parquet.MAX_DECOMPRESSED_BYTES],
                dict_entry_budget=shared_dict_budget,
            )

        # 3. Shared delta_miniblock_budget blocks high-miniblock DELTA_BYTE_ARRAY streams promptly
        # Build a valid DELTA_BINARY_PACKED stream with block_size=128, miniblocks=4 (32 values per miniblock)
        def delta_zeros_mini32(n_vals):
            out = bytearray()
            out += varint(128) + varint(4) + varint(n_vals) + varint(0)
            rem = n_vals - 1
            while rem > 0:
                out += varint(0) + (b"\x00" * 4)
                rem -= min(rem, 128)
            return bytes(out)

        stream_4k = delta_zeros_mini32(4097)  # 128 active miniblocks
        # Exhausted budget rejects immediately
        t1 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as ctx:
            parquet._decode_delta_byte_array(
                stream_4k + stream_4k, 0, max_values=5, expected_count=4097, miniblock_budget=[100]
            )
        self.assertIn("miniblock budget", str(ctx.exception))
        self.assertLess(time.monotonic() - t1, 0.2)
        # Sufficient budget succeeds cleanly
        vals, _ = parquet._decode_delta_byte_array(
            stream_4k + stream_4k, 0, max_values=3, expected_count=4097, miniblock_budget=[500]
        )
        self.assertEqual(vals, [b"", b"", b""])

    def test_sec2_thrift_zstd_and_bss_limits(self):
        import struct
        import time

        # 1. Thrift cumulative item budget rejects multi-list oversized footers immediately
        # Build a struct containing 2 lists of 300,000 i8 bytes (600,000 > MAX_THRIFT_ITEMS=500,000)
        list_payload = bytes([0xF3]) + varint(300_000) + (b"\x00" * 300_000)
        thrift_blob = bytes([0x19]) + list_payload + bytes([0x19]) + list_payload + b"\x00"
        t0 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as ctx:
            parquet._ThriftCompactReader(thrift_blob, 0, deadline=time.monotonic() + 4.0).read_struct()
        self.assertIn("item budget", str(ctx.exception))
        self.assertLess(time.monotonic() - t0, 0.5)

        # 2. ZSTD cumulative sequence budget blocks RLE-sequence amplification bombs immediately
        # Seed output with 4 literal bytes ("AAAA") in block 0 so rep1=4 is valid, then 18 blocks of 65,280 RLE sequences (> MAX_ZSTD_SEQUENCES=1,000,000)
        seed_blk = b"AAAA"
        seed_bh = (len(seed_blk) << 3) | (0 << 1) | 0  # Raw block, non-last
        blk_body = bytes([
            (0 << 3) | 0,             # 0 raw literals
            255, 0x00, 0x80,          # num_seq = 0x8000 + 0x7F00 = 65,280
            (1 << 6) | (1 << 4) | (1 << 2),  # RLE LL, RLE OF, RLE ML
            0, 0, 0,                  # ll_code=0, of_code=0 (rep1=4), ml_code=0 (ml=3)
            0x01,                     # 1-byte sentinel bitstream
        ])
        blocks = bytearray([seed_bh & 0xFF, (seed_bh >> 8) & 0xFF, (seed_bh >> 16) & 0xFF]) + seed_blk
        for idx in range(18):
            last = 1 if idx == 17 else 0
            bh = (len(blk_body) << 3) | (2 << 1) | last
            blocks += bytes([bh & 0xFF, (bh >> 8) & 0xFF, (bh >> 16) & 0xFF]) + blk_body
        zstd_frame = struct.pack("<I", 0xFD2FB528) + bytes([0x00, 0x00]) + bytes(blocks)
        t1 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as zctx:
            parquet._decompress_zstd(zstd_frame, parquet.MAX_DECOMPRESSED_BYTES, deadline=time.monotonic() + 4.0)
        self.assertIn("budget", str(zctx.exception))
        self.assertLess(time.monotonic() - t1, 2.0)

        # 3. BYTE_STREAM_SPLIT rejects huge FIXED_LEN_BYTE_ARRAY type_length and fast-paths take==1
        t2 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as bctx:
            parquet._decode_byte_stream_split(
                b"\x00" * (128 * 1024), 0, parquet.PT_FIXED_LEN_BYTE_ARRAY,
                total_count=1, type_length=128 * 1024, take_count=1,
            )
        self.assertIn("type_length", str(bctx.exception))
        self.assertLess(time.monotonic() - t2, 0.1)
        small_vals = parquet._decode_byte_stream_split(
            b"0123456789abcdef", 0, parquet.PT_FIXED_LEN_BYTE_ARRAY,
            total_count=1, type_length=16, take_count=1,
        )
        self.assertEqual(small_vals, [b"0123456789abcdef"])

        # 4. R7-SEC-2a: ZSTD zero-byte Raw and RLE block floods are bounded by MAX_ZSTD_BLOCKS + deadline
        n_empty = parquet.MAX_ZSTD_BLOCKS + 10
        raw_flood = struct.pack("<I", 0xFD2FB528) + bytes([0x00, 0x00]) + (b"\x00\x00\x00" * n_empty) + b"\x01\x00\x00"
        t3 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as rctx:
            parquet._decompress_zstd(raw_flood, parquet.MAX_DECOMPRESSED_BYTES, deadline=time.monotonic() + 4.0)
        self.assertIn("budget", str(rctx.exception))
        self.assertLess(time.monotonic() - t3, 1.0)

        rle_flood = struct.pack("<I", 0xFD2FB528) + bytes([0x00, 0x00]) + (b"\x02\x00\x00\x00" * n_empty) + b"\x01\x00\x00"
        t4 = time.monotonic()
        with self.assertRaises(parquet.ParquetProblem) as ectx:
            parquet._decompress_zstd(rle_flood, parquet.MAX_DECOMPRESSED_BYTES, deadline=time.monotonic() + 4.0)
        self.assertIn("budget", str(ectx.exception))
        self.assertLess(time.monotonic() - t4, 1.0)
