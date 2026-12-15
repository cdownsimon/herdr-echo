#!/usr/bin/env python3
"""Pure-Python Apache Parquet reader (Python 3.9+ standard library only).

Supports Thrift Compact Protocol metadata, DataPageV1/V2, DictionaryPage,
PLAIN, RLE/PLAIN_DICTIONARY, RLE, BIT_PACKED, DELTA_BINARY_PACKED,
DELTA_LENGTH_BYTE_ARRAY, DELTA_BYTE_ARRAY, BYTE_STREAM_SPLIT encodings,
and UNCOMPRESSED, SNAPPY, GZIP, LZ4/LZ4_RAW (macOS libcompression.dylib +
pure-Python fallback), and pure-Python RFC 8878 ZSTD decompression.
"""
import ctypes
import datetime
import json
import math
import struct
import time
import uuid
import zlib
from pathlib import Path

MAX_DB_ROWS = 2000
MAX_COLS = 100
MAX_CELL_CHARS = 4096
MAX_OUTPUT_CHARS = 3 * 1024 * 1024
MAX_FOOTER_BYTES = 32 * 1024 * 1024
MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024
MAX_PAGE_VALUES = 2_000_000
MAX_DICT_ENTRIES_TOTAL = 524_288
MAX_DELTA_MINIBLOCKS_TOTAL = 262_144
MAX_THRIFT_ITEMS = 500_000
MAX_ZSTD_SEQUENCES = 1_000_000
MAX_ZSTD_BLOCKS = 262_144
MAX_DECOMP_OPS = 2_000_000
MAX_BSS_TYPE_LENGTH = 65_536
PARQUET_DEADLINE_SECS = 4.0
MAX_SCHEMA_DEPTH = 64
JS_MAX_SAFE_INT = (1 << 53) - 1

# Parquet Physical Types
PT_BOOLEAN = 0
PT_INT32 = 1
PT_INT64 = 2
PT_INT96 = 3
PT_FLOAT = 4
PT_DOUBLE = 5
PT_BYTE_ARRAY = 6
PT_FIXED_LEN_BYTE_ARRAY = 7

# Parquet Compression Codecs
CODEC_UNCOMPRESSED = 0
CODEC_SNAPPY = 1
CODEC_GZIP = 2
CODEC_LZO = 3
CODEC_BROTLI = 4
CODEC_LZ4 = 5
CODEC_ZSTD = 6
CODEC_LZ4_RAW = 7

# Parquet Encodings
ENC_PLAIN = 0
ENC_PLAIN_DICTIONARY = 2
ENC_RLE = 3
ENC_BIT_PACKED = 4
ENC_DELTA_BINARY_PACKED = 5
ENC_DELTA_LENGTH_BYTE_ARRAY = 6
ENC_DELTA_BYTE_ARRAY = 7
ENC_RLE_DICTIONARY = 8
ENC_BYTE_STREAM_SPLIT = 9

# Parquet Page Types
PAGE_DATA = 0
PAGE_INDEX = 1
PAGE_DICTIONARY = 2
PAGE_DATA_V2 = 3

# Parquet ConvertedType enum
CT_UTF8 = 0
CT_ENUM = 4
CT_DECIMAL = 5
CT_DATE = 6
CT_TIME_MILLIS = 7
CT_TIME_MICROS = 8
CT_TIMESTAMP_MILLIS = 9
CT_TIMESTAMP_MICROS = 10
CT_UINT_8 = 11
CT_UINT_16 = 12
CT_UINT_32 = 13
CT_UINT_64 = 14
CT_INT_8 = 15
CT_INT_16 = 16
CT_INT_32 = 17
CT_INT_64 = 18
CT_JSON = 19
CT_BSON = 20

_UNIX_EPOCH_DATE = datetime.date(1970, 1, 1)
_UNIX_EPOCH_UTC = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
_UNIX_EPOCH_NAIVE = datetime.datetime(1970, 1, 1)


class ParquetProblem(Exception):
    """User-safe Parquet reader error."""


# ---------------------------------------------------------------------------
# Thrift Compact Protocol Decoder
# ---------------------------------------------------------------------------

class _ThriftCompactReader:
    def __init__(self, data, pos=0, deadline=None, item_budget=None):
        self.data = data
        self.pos = pos
        self.end = len(data)
        self.deadline = deadline
        self.item_budget = [MAX_THRIFT_ITEMS] if item_budget is None else item_budget
        self._items = 0

    def _consume_items(self, count=1):
        self.item_budget[0] -= count
        if self.item_budget[0] < 0:
            raise ParquetProblem("Parquet Thrift metadata exceeds the preview item budget.")
        prev = self._items
        self._items = prev + count
        if self.deadline is not None and (prev >> 12) != (self._items >> 12) and time.monotonic() > self.deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")

    def read_byte(self):
        if self.pos >= self.end:
            raise ParquetProblem("Unexpected end of Parquet Thrift metadata.")
        b = self.data[self.pos]
        self.pos += 1
        return b

    def read_bytes(self, n):
        if n < 0 or self.pos + n > self.end:
            raise ParquetProblem("Unexpected end of Parquet Thrift metadata.")
        out = self.data[self.pos:self.pos + n]
        self.pos += n
        return out

    def read_uvarint(self):
        result = 0
        shift = 0
        while True:
            b = self.read_byte()
            result |= (b & 0x7F) << shift
            if not (b & 0x80):
                return result
            shift += 7
            if shift > 70:
                raise ParquetProblem("Malformed Thrift varint.")

    def read_zigzag(self):
        u = self.read_uvarint()
        return (u >> 1) ^ -(u & 1)

    def read_binary(self):
        n = self.read_uvarint()
        return self.read_bytes(n)

    def read_string(self):
        return self.read_binary().decode("utf-8", errors="replace")

    def read_double(self):
        return struct.unpack("<d", self.read_bytes(8))[0]

    def read_struct(self, depth=0):
        if depth > 32:
            raise ParquetProblem("Parquet Thrift metadata exceeds nesting depth.")
        fields = {}
        last_fid = 0
        while True:
            b = self.read_byte()
            if b == 0:
                break
            self._consume_items(1)
            delta = (b >> 4) & 0x0F
            ftype = b & 0x0F
            if delta != 0:
                fid = last_fid + delta
            else:
                fid = self.read_zigzag()
            last_fid = fid
            fields[fid] = self._read_field_value(ftype, depth)
        return fields

    def _read_field_value(self, ftype, depth):
        if depth > 32:
            raise ParquetProblem("Parquet Thrift metadata exceeds nesting depth.")
        if ftype == 1:
            return True
        if ftype == 2:
            return False
        if ftype == 3:
            b = self.read_byte()
            return b - 256 if b >= 128 else b
        if ftype in (4, 5, 6):
            return self.read_zigzag()
        if ftype == 7:
            return self.read_double()
        if ftype == 8:
            return self.read_binary()
        if ftype in (9, 10):
            if depth + 1 > 32:
                raise ParquetProblem("Parquet Thrift metadata exceeds nesting depth.")
            hdr = self.read_byte()
            size = (hdr >> 4) & 0x0F
            etype = hdr & 0x0F
            if size == 15:
                size = self.read_uvarint()
            if size > MAX_THRIFT_ITEMS or size > self.end - self.pos:
                raise ParquetProblem("Parquet metadata list exceeds safe bounds.")
            self._consume_items(size)
            out_list = []
            for idx in range(size):
                if (idx & 0xFFF) == 0 and self.deadline is not None and time.monotonic() > self.deadline:
                    raise ParquetProblem("Parquet preview exceeded time budget.")
                out_list.append(self._read_collection_elem(etype, depth + 1))
            return out_list
        if ftype == 11:
            if depth + 1 > 32:
                raise ParquetProblem("Parquet Thrift metadata exceeds nesting depth.")
            size = self.read_uvarint()
            if size == 0:
                return {}
            kv_types = self.read_byte()
            if size > MAX_THRIFT_ITEMS or size * 2 > self.end - self.pos:
                raise ParquetProblem("Parquet metadata map exceeds safe bounds.")
            self._consume_items(size)
            ktype = (kv_types >> 4) & 0x0F
            vtype = kv_types & 0x0F
            out = {}
            for idx in range(size):
                if (idx & 0xFFF) == 0 and self.deadline is not None and time.monotonic() > self.deadline:
                    raise ParquetProblem("Parquet preview exceeded time budget.")
                k = self._read_collection_elem(ktype, depth + 1)
                v = self._read_collection_elem(vtype, depth + 1)
                try:
                    out[k] = v
                except TypeError:
                    raise ParquetProblem("Invalid Parquet Thrift map key.")
            return out
        if ftype == 12:
            return self.read_struct(depth + 1)
        if ftype == 13:
            return self.read_bytes(16)
        raise ParquetProblem("Unknown Thrift Compact wire type: {}".format(ftype))

    def _read_collection_elem(self, etype, depth):
        if depth > 32:
            raise ParquetProblem("Parquet Thrift metadata exceeds nesting depth.")
        if etype in (1, 2):
            return self.read_byte() != 0
        return self._read_field_value(etype, depth)


# ---------------------------------------------------------------------------
# Compression Codecs: SNAPPY, GZIP, LZ4_RAW / LZ4, RFC 8878 ZSTD
# ---------------------------------------------------------------------------

def _decompress_snappy(src, max_out, deadline=None):
    pos = 0
    n = len(src)
    # Varint uncompressed length
    expected = 0
    shift = 0
    while True:
        if pos >= n:
            raise ParquetProblem("Truncated Snappy block header.")
        b = src[pos]
        pos += 1
        expected |= (b & 0x7F) << shift
        if not (b & 0x80):
            break
        shift += 7
        if shift > 35:
            raise ParquetProblem("Invalid Snappy length varint.")
    if expected > max_out:
        raise ParquetProblem("Decompressed Snappy page exceeds the 64 MiB preview budget.")

    out = bytearray()
    ops = 0
    while pos < n:
        ops += 1
        if ops > MAX_DECOMP_OPS:
            raise ParquetProblem("Snappy decompression exceeds the preview operation budget.")
        if (ops & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        tag = src[pos]
        pos += 1
        ttype = tag & 0x03
        if ttype == 0:
            code = tag >> 2
            if code < 60:
                length = code + 1
            else:
                extra = code - 59
                if pos + extra > n:
                    raise ParquetProblem("Truncated Snappy literal length.")
                length = int.from_bytes(src[pos:pos + extra], "little") + 1
                pos += extra
            if pos + length > n or len(out) + length > expected:
                raise ParquetProblem("Corrupt Snappy literal bounds.")
            out.extend(src[pos:pos + length])
            pos += length
        else:
            if ttype == 1:
                if pos >= n:
                    raise ParquetProblem("Truncated Snappy copy-1.")
                length = ((tag >> 2) & 0x07) + 4
                offset = ((tag & 0xE0) << 3) | src[pos]
                pos += 1
            elif ttype == 2:
                if pos + 2 > n:
                    raise ParquetProblem("Truncated Snappy copy-2.")
                length = (tag >> 2) + 1
                offset = src[pos] | (src[pos + 1] << 8)
                pos += 2
            else:
                if pos + 4 > n:
                    raise ParquetProblem("Truncated Snappy copy-4.")
                length = (tag >> 2) + 1
                offset = int.from_bytes(src[pos:pos + 4], "little")
                pos += 4
            if offset <= 0 or offset > len(out) or len(out) + length > expected:
                raise ParquetProblem("Corrupt Snappy back-reference.")
            start = len(out) - offset
            if offset >= length:
                out.extend(out[start:start + length])
            else:
                pat = bytes(out[start:])
                reps, rem = divmod(length, offset)
                out.extend(pat * reps)
                if rem:
                    out.extend(pat[:rem])

    if len(out) != expected:
        raise ParquetProblem("Snappy decompressed length mismatch.")
    return bytes(out)


def _decompress_gzip(src, expected_size, max_out, deadline=None):
    if expected_size < 0 or expected_size > max_out:
        raise ParquetProblem("Decompressed GZIP page exceeds the 64 MiB preview budget.")
    if not src:
        if expected_size == 0:
            return b""
        raise ParquetProblem("Truncated GZIP stream.")
    out = bytearray()
    remaining = src
    try:
        while remaining:
            if deadline is not None and time.monotonic() > deadline:
                raise ParquetProblem("Parquet preview exceeded time budget.")
            dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
            room = max_out - len(out)
            chunk = dec.decompress(remaining, room + 1)
            if len(chunk) > room or dec.unconsumed_tail:
                raise ParquetProblem("Decompressed GZIP page exceeds the 64 MiB preview budget.")
            out.extend(chunk)
            tail = dec.flush()
            if len(out) + len(tail) > max_out:
                raise ParquetProblem("Decompressed GZIP page exceeds the 64 MiB preview budget.")
            out.extend(tail)
            if not dec.eof:
                raise ParquetProblem("Truncated GZIP stream.")
            nxt = dec.unused_data
            if len(nxt) >= len(remaining):
                raise ParquetProblem("Corrupt GZIP stream.")
            remaining = nxt
    except zlib.error as exc:
        raise ParquetProblem("GZIP decompression failed: {}".format(exc))
    if len(out) != expected_size:
        raise ParquetProblem("GZIP decompressed length mismatch.")
    return bytes(out)


_LIBCOMPRESSION = None
_LIBCOMPRESSION_TRIED = False
_COMPRESSION_LZ4_RAW = 0x101


def _get_libcompression():
    global _LIBCOMPRESSION, _LIBCOMPRESSION_TRIED
    if _LIBCOMPRESSION_TRIED:
        return _LIBCOMPRESSION
    _LIBCOMPRESSION_TRIED = True
    try:
        lib = ctypes.CDLL("/usr/lib/libcompression.dylib")
        fn = lib.compression_decode_buffer
        fn.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t,
            ctypes.c_void_p, ctypes.c_size_t,
            ctypes.c_void_p, ctypes.c_int,
        ]
        fn.restype = ctypes.c_size_t
        _LIBCOMPRESSION = fn
    except (OSError, AttributeError):
        _LIBCOMPRESSION = None
    return _LIBCOMPRESSION


def _decompress_lz4_raw_py(src, expected_size, max_out, exact=True, deadline=None):
    if expected_size < 0 or expected_size > max_out:
        raise ParquetProblem("Decompressed LZ4 page exceeds the 64 MiB preview budget.")
    limit = min(expected_size, max_out)
    out = bytearray()
    pos = 0
    n = len(src)
    ops = 0
    while pos < n:
        ops += 1
        if ops > MAX_DECOMP_OPS:
            raise ParquetProblem("LZ4 decompression exceeds the preview operation budget.")
        if (ops & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        token = src[pos]
        pos += 1
        lit_len = token >> 4
        if lit_len == 15:
            while True:
                if pos >= n:
                    raise ParquetProblem("Truncated LZ4 literal length.")
                b = src[pos]
                pos += 1
                lit_len += b
                if b != 255:
                    break
        if pos + lit_len > n:
            raise ParquetProblem("Corrupt LZ4 literal bounds.")
        if len(out) + lit_len > limit:
            raise ParquetProblem("LZ4 decompressed length exceeds expected bounds.")
        if lit_len:
            out.extend(src[pos:pos + lit_len])
            pos += lit_len
        if pos >= n:
            if (token & 0x0F) != 0:
                raise ParquetProblem("Truncated LZ4 match.")
            break
        if pos + 2 > n:
            raise ParquetProblem("Truncated LZ4 match offset.")
        offset = src[pos] | (src[pos + 1] << 8)
        pos += 2
        if offset <= 0 or offset > len(out):
            raise ParquetProblem("Invalid LZ4 match offset.")
        match_len = (token & 0x0F) + 4
        if (token & 0x0F) == 15:
            while True:
                if pos >= n:
                    raise ParquetProblem("Truncated LZ4 match length.")
                b = src[pos]
                pos += 1
                match_len += b
                if b != 255:
                    break
        if len(out) + match_len > limit:
            raise ParquetProblem("LZ4 decompressed length exceeds expected bounds.")
        start = len(out) - offset
        if offset >= match_len:
            out.extend(out[start:start + match_len])
        else:
            pat = bytes(out[start:])
            reps, rem = divmod(match_len, offset)
            out.extend(pat * reps)
            if rem:
                out.extend(pat[:rem])
    if exact and len(out) != expected_size:
        raise ParquetProblem("LZ4 decompressed length mismatch.")
    return bytes(out)


def _decompress_lz4_raw(src, expected_size, max_out, exact=True, deadline=None):
    if expected_size < 0 or expected_size > max_out:
        raise ParquetProblem("Decompressed LZ4 page exceeds the 64 MiB preview budget.")
    if expected_size == 0 and not src:
        return b""
    decode_fn = _get_libcompression()
    if decode_fn is not None and src and expected_size > 0:
        # Allocate expected_size + 1 so Apple libcompression output truncation
        # (returning dst_size) is unambiguously distinguishable from exact fit.
        buf_sz = expected_size + 1
        dst = ctypes.create_string_buffer(buf_sz)
        written = decode_fn(dst, buf_sz, src, len(src), None, _COMPRESSION_LZ4_RAW)
        if exact:
            if written == expected_size:
                return memoryview(dst)[:written].tobytes()
            if written == buf_sz or (written > 0 and written != expected_size):
                raise ParquetProblem("LZ4 decompressed length mismatch.")
        else:
            if 0 < written <= expected_size:
                return memoryview(dst)[:written].tobytes()
            if written == buf_sz:
                raise ParquetProblem("LZ4 decompressed length mismatch.")
    return _decompress_lz4_raw_py(src, expected_size, max_out, exact=exact, deadline=deadline)


def _decompress_lz4_hadoop(src, expected_size, max_out, deadline=None):
    """Decompress Hadoop-framed LZ4 (codec 5), falling back to raw LZ4 if unframed."""
    if expected_size < 0 or expected_size > max_out:
        raise ParquetProblem("Decompressed LZ4 page exceeds the 64 MiB preview budget.")
    n = len(src)
    if n >= 8:
        try:
            out = bytearray()
            pos = 0
            valid = True
            while pos < n:
                if deadline is not None and time.monotonic() > deadline:
                    raise ParquetProblem("Parquet preview exceeded time budget.")
                if pos + 4 > n:
                    valid = False
                    break
                chunk_uncomp = struct.unpack_from(">I", src, pos)[0]
                pos += 4
                if chunk_uncomp > max_out or len(out) + chunk_uncomp > expected_size:
                    valid = False
                    break
                produced = 0
                while produced < chunk_uncomp:
                    if deadline is not None and time.monotonic() > deadline:
                        raise ParquetProblem("Parquet preview exceeded time budget.")
                    if pos + 4 > n:
                        valid = False
                        break
                    sub_comp = struct.unpack_from(">I", src, pos)[0]
                    pos += 4
                    if sub_comp == 0 or pos + sub_comp > n:
                        valid = False
                        break
                    block = _decompress_lz4_raw(
                        src[pos:pos + sub_comp],
                        chunk_uncomp - produced,
                        max_out - len(out),
                        exact=False,
                        deadline=deadline,
                    )
                    if not block:
                        valid = False
                        break
                    pos += sub_comp
                    out.extend(block)
                    produced += len(block)
                if not valid or produced != chunk_uncomp:
                    valid = False
                    break
            if valid and pos == n and len(out) == expected_size:
                return bytes(out)
        except ParquetProblem as exc:
            if "budget" in str(exc):
                raise
    return _decompress_lz4_raw(src, expected_size, max_out, exact=True, deadline=deadline)


# ---------------------------------------------------------------------------
# Pure-Python RFC 8878 Zstandard (ZSTD) Frame Decompressor
# ---------------------------------------------------------------------------

_ZSTD_MAGIC = 0xFD2FB528

_ZSTD_LL_BASE = (
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512,
    1024, 2048, 4096, 8192, 16384, 32768, 65536,
)
_ZSTD_LL_BITS = (
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9,
    10, 11, 12, 13, 14, 15, 16,
)
_ZSTD_ML_BASE = (
    3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
    19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
    35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515,
    1027, 2051, 4099, 8195, 16387, 32771, 65539,
)
_ZSTD_ML_BITS = (
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9,
    10, 11, 12, 13, 14, 15, 16,
)

_ZSTD_DEFAULT_LL_DIST = (
    4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
    2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
    -1, -1, -1, -1,
)
_ZSTD_DEFAULT_ML_DIST = (
    1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    -1, -1, -1, -1, -1, -1, -1,
)
_ZSTD_DEFAULT_OF_DIST = (
    1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1,
    -1, -1, -1, -1, -1,
)


def _zstd_build_fse_table(probs, acc_log):
    table_size = 1 << acc_log
    mask = table_size - 1
    step = (table_size >> 1) + (table_size >> 3) + 3
    high = table_size
    syms = [0] * table_size
    sym_next = [0] * len(probs)

    for s, p in enumerate(probs):
        if p == -1:
            high -= 1
            syms[high] = s
            sym_next[s] = 1
        elif p > 0:
            sym_next[s] = p

    pos = 0
    for s, p in enumerate(probs):
        if p <= 0:
            continue
        for _ in range(p):
            syms[pos] = s
            pos = (pos + step) & mask
            while pos >= high:
                pos = (pos + step) & mask

    if pos != 0:
        raise ParquetProblem("Corrupt ZSTD FSE distribution table.")

    table = [None] * table_size
    for i in range(table_size):
        s = syms[i]
        ns = sym_next[s]
        sym_next[s] = ns + 1
        nb = acc_log - (ns.bit_length() - 1)
        base = (ns << nb) - table_size
        table[i] = (s, nb, base)
    return table, acc_log


_ZSTD_PREDEF_LL = _zstd_build_fse_table(_ZSTD_DEFAULT_LL_DIST, 6)
_ZSTD_PREDEF_ML = _zstd_build_fse_table(_ZSTD_DEFAULT_ML_DIST, 6)
_ZSTD_PREDEF_OF = _zstd_build_fse_table(_ZSTD_DEFAULT_OF_DIST, 5)


def _zstd_read_fse_table(data, start_pos, max_sym, max_log):
    """Parse an FSE NCount distribution header from LSB-first bitstream; return (table, acc_log, next_pos)."""
    pos = start_pos
    n = len(data)
    bit_buf = 0
    bit_cnt = 0

    def _refill():
        nonlocal pos, bit_buf, bit_cnt
        while bit_cnt <= 24 and pos < n:
            bit_buf |= data[pos] << bit_cnt
            pos += 1
            bit_cnt += 8

    def _peek(k):
        if bit_cnt < k:
            _refill()
        return bit_buf & ((1 << k) - 1)

    def _consume(k):
        nonlocal bit_buf, bit_cnt
        if bit_cnt < k:
            _refill()
        if bit_cnt < k:
            raise ParquetProblem("Truncated ZSTD FSE distribution header.")
        bit_buf >>= k
        bit_cnt -= k

    _refill()
    acc_log = _peek(4) + 5
    _consume(4)
    if acc_log > max_log:
        raise ParquetProblem("ZSTD FSE accuracy log exceeds limit.")

    remaining = (1 << acc_log) + 1
    threshold = 1 << acc_log
    nb_bits = acc_log + 1
    probs = [0] * (max_sym + 1)
    sym = 0
    prev_zero = False

    while remaining > 1 and sym <= max_sym:
        if prev_zero:
            while True:
                rep = _peek(2)
                _consume(2)
                sym += rep
                if rep < 3:
                    break
            if sym > max_sym:
                break
            prev_zero = False

        max_val = (2 * threshold) - 1 - remaining
        small_bits = nb_bits - 1
        val = _peek(small_bits)
        if val < max_val:
            _consume(small_bits)
        else:
            val = _peek(nb_bits)
            _consume(nb_bits)
            if val >= threshold:
                val -= max_val

        prob = val - 1
        if prob == -1:
            remaining -= 1
        elif prob == 0:
            prev_zero = True
        else:
            remaining -= prob

        if remaining < 1:
            raise ParquetProblem("Invalid ZSTD FSE probability sum.")
        while remaining < threshold:
            nb_bits -= 1
            threshold >>= 1

        probs[sym] = prob
        sym += 1

    if remaining != 1:
        raise ParquetProblem("Incomplete ZSTD FSE distribution table.")

    # Align to byte boundary (rewind unread whole bytes from bit_buf)
    bytes_unused = bit_cnt // 8
    next_pos = pos - bytes_unused
    table, log = _zstd_build_fse_table(probs[:sym], acc_log)
    return table, log, next_pos


class _ZstdBackwardBitReader:
    """Fast O(N) backward MSB-first bitstream reader for RFC 8878 Huffman & FSE streams."""

    def __init__(self, data):
        if not data:
            raise ParquetProblem("Empty ZSTD backward bitstream.")
        last = data[-1]
        if last == 0:
            raise ParquetProblem("Invalid ZSTD backward bitstream sentinel.")
        self._data = data
        sentinel = last.bit_length() - 1
        self._buf = last & ((1 << sentinel) - 1)
        self._bits = sentinel
        self._pos = len(data) - 1

    @property
    def bits_remaining(self):
        return (self._pos << 3) + self._bits

    def _refill(self, need):
        data = self._data
        pos = self._pos
        buf = self._buf
        bits = self._bits
        while bits < need and pos > 0:
            pos -= 1
            buf = (buf << 8) | data[pos]
            bits += 8
        self._pos = pos
        self._buf = buf
        self._bits = bits

    def read_bits(self, n):
        if n == 0:
            return 0
        if self._bits < n:
            self._refill(n)
        if self._bits < n:
            raise ParquetProblem("Unexpected end of ZSTD bitstream.")
        shift = self._bits - n
        val = self._buf >> shift
        self._buf &= (1 << shift) - 1
        self._bits = shift
        return val

    def peek_padded(self, n):
        if self._bits < n and self._pos > 0:
            self._refill(n)
        if self._bits >= n:
            return self._buf >> (self._bits - n)
        return self._buf << (n - self._bits)

    def consume(self, n):
        if n == 0:
            return
        if self._bits < n:
            self._refill(n)
        if self._bits < n:
            raise ParquetProblem("Unexpected end of ZSTD Huffman stream.")
        self._bits -= n
        self._buf &= (1 << self._bits) - 1


def _zstd_read_huffman_table(data, start_pos):
    """Parse ZSTD Huffman Tree Description -> (flat_table, max_bits, bytes_consumed)."""
    if start_pos >= len(data):
        raise ParquetProblem("Truncated ZSTD Huffman header.")
    hb = data[start_pos]
    pos = start_pos + 1
    weights = []
    if hb >= 128:
        num_weights = hb - 127
        nbytes = (num_weights + 1) // 2
        if pos + nbytes > len(data):
            raise ParquetProblem("Truncated direct ZSTD Huffman weights.")
        for i in range(nbytes):
            b = data[pos + i]
            weights.append(b >> 4)
            if len(weights) < num_weights:
                weights.append(b & 0x0F)
        pos += nbytes
    else:
        comp_len = hb
        if pos + comp_len > len(data):
            raise ParquetProblem("Truncated FSE-compressed ZSTD Huffman weights.")
        end_fse = pos + comp_len
        fse_table, acc_log, stream_start = _zstd_read_fse_table(data, pos, 12, 6)
        if stream_start >= end_fse:
            raise ParquetProblem("Empty ZSTD Huffman weights FSE stream.")
        br = _ZstdBackwardBitReader(data[stream_start:end_fse])
        s1 = br.read_bits(acc_log)
        s2 = br.read_bits(acc_log)
        while True:
            sym1, nb1, base1 = fse_table[s1]
            weights.append(sym1)
            if br.bits_remaining < nb1:
                weights.append(fse_table[s2][0])
                break
            s1 = base1 + br.read_bits(nb1)
            sym2, nb2, base2 = fse_table[s2]
            weights.append(sym2)
            if br.bits_remaining < nb2:
                weights.append(fse_table[s1][0])
                break
            s2 = base2 + br.read_bits(nb2)
            if len(weights) > 256:
                raise ParquetProblem("Too many ZSTD Huffman symbols.")
        pos = end_fse

    if len(weights) > 255:
        raise ParquetProblem("Invalid ZSTD Huffman weight count.")
    total = 0
    for w in weights:
        if w > 11:
            raise ParquetProblem("ZSTD Huffman weight exceeds max bits (11).")
        if w > 0:
            total += 1 << (w - 1)
    if total == 0:
        raise ParquetProblem("Empty ZSTD Huffman weight distribution.")

    max_bits = total.bit_length()
    if max_bits > 11:
        raise ParquetProblem("ZSTD Huffman table exceeds 11-bit maximum.")
    pow2 = 1 << max_bits
    rem = pow2 - total
    if rem <= 0 or (rem & (rem - 1)) != 0:
        raise ParquetProblem("Corrupt ZSTD Huffman tree Kraft sum.")
    last_w = rem.bit_length()
    weights.append(last_w)

    rank_count = [0] * (max_bits + 1)
    for w in weights:
        if w > 0:
            rank_count[w] += 1

    rank_start = [0] * (max_bits + 1)
    idx = 0
    for w in range(1, max_bits + 1):
        rank_start[w] = idx
        idx += rank_count[w] << (w - 1)

    table = [None] * pow2
    for sym, w in enumerate(weights):
        if w == 0:
            continue
        nb = max_bits + 1 - w
        span = 1 << (w - 1)
        st = rank_start[w]
        entry = (sym, nb)
        for k in range(st, st + span):
            table[k] = entry
        rank_start[w] = st + span

    return table, max_bits, pos - start_pos


def _zstd_decode_huffman_stream(stream_bytes, table, max_bits, expected_len, deadline=None, op_budget=None):
    if op_budget is not None:
        op_budget[0] -= expected_len
        if op_budget[0] < 0:
            raise ParquetProblem("ZSTD Huffman literals exceed the preview budget.")
    br = _ZstdBackwardBitReader(stream_bytes)
    out = bytearray(expected_len)
    for i in range(expected_len):
        if (i & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        sym, nb = table[br.peek_padded(max_bits)]
        br.consume(nb)
        out[i] = sym
    return out


_XXH64_PRIME1 = 0x9E3779B185EBCA87
_XXH64_PRIME2 = 0xC2B2AE3D27D4EB4F
_XXH64_PRIME3 = 0x165667B19E3779F9
_XXH64_PRIME4 = 0x85EBCA77C2B2AE63
_XXH64_PRIME5 = 0x27D4EB2F165667C5
_XXH64_MASK = 0xFFFFFFFFFFFFFFFF


def _xxh64(data, seed=0, deadline=None):
    """Pure-Python 64-bit xxHash64 (used for RFC 8878 ZSTD content checksums)."""
    p1 = _XXH64_PRIME1
    p2 = _XXH64_PRIME2
    p3 = _XXH64_PRIME3
    p4 = _XXH64_PRIME4
    p5 = _XXH64_PRIME5
    mask = _XXH64_MASK
    n = len(data)
    pos = 0
    unpack_from = struct.unpack_from

    if n >= 32:
        v1 = (seed + p1 + p2) & mask
        v2 = (seed + p2) & mask
        v3 = seed & mask
        v4 = (seed - p1) & mask
        limit = n - 32
        iters = 0
        while pos <= limit:
            if (iters & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
                raise ParquetProblem("Parquet preview exceeded time budget.")
            iters += 1
            k1, k2, k3, k4 = unpack_from("<4Q", data, pos)
            v1 = (v1 + k1 * p2) & mask
            v1 = ((((v1 << 31) | (v1 >> 33)) & mask) * p1) & mask
            v2 = (v2 + k2 * p2) & mask
            v2 = ((((v2 << 31) | (v2 >> 33)) & mask) * p1) & mask
            v3 = (v3 + k3 * p2) & mask
            v3 = ((((v3 << 31) | (v3 >> 33)) & mask) * p1) & mask
            v4 = (v4 + k4 * p2) & mask
            v4 = ((((v4 << 31) | (v4 >> 33)) & mask) * p1) & mask
            pos += 32

        h64 = (
            (((v1 << 1) | (v1 >> 63)) & mask)
            + (((v2 << 7) | (v2 >> 57)) & mask)
            + (((v3 << 12) | (v3 >> 52)) & mask)
            + (((v4 << 18) | (v4 >> 46)) & mask)
        ) & mask
        for v in (v1, v2, v3, v4):
            val = (v * p2) & mask
            val = ((((val << 31) | (val >> 33)) & mask) * p1) & mask
            h64 ^= val
            h64 = (h64 * p1 + p4) & mask
    else:
        h64 = (seed + p5) & mask

    h64 = (h64 + n) & mask

    while pos + 8 <= n:
        k1 = (unpack_from("<Q", data, pos)[0] * p2) & mask
        k1 = ((((k1 << 31) | (k1 >> 33)) & mask) * p1) & mask
        h64 ^= k1
        h64 = ((((h64 << 27) | (h64 >> 37)) & mask) * p1 + p4) & mask
        pos += 8

    if pos + 4 <= n:
        k1 = unpack_from("<I", data, pos)[0]
        h64 ^= (k1 * p1) & mask
        h64 = ((((h64 << 23) | (h64 >> 41)) & mask) * p2 + p3) & mask
        pos += 4

    while pos < n:
        h64 ^= (data[pos] * p5) & mask
        h64 = ((((h64 << 11) | (h64 >> 53)) & mask) * p1) & mask
        pos += 1

    h64 ^= h64 >> 33
    h64 = (h64 * p2) & mask
    h64 ^= h64 >> 29
    h64 = (h64 * p3) & mask
    h64 ^= h64 >> 32
    return h64


def _zstd_decode_literals(block, pos, prev_huff, max_out, deadline=None, op_budget=None):
    if pos >= len(block):
        raise ParquetProblem("Truncated ZSTD literals section.")
    b0 = block[pos]
    lit_type = b0 & 3
    size_fmt = (b0 >> 2) & 3

    if lit_type in (0, 1):  # Raw or RLE
        if size_fmt in (0, 2):
            regen_size = b0 >> 3
            pos += 1
        elif size_fmt == 1:
            if pos + 2 > len(block):
                raise ParquetProblem("Truncated ZSTD raw/RLE literals header.")
            regen_size = (block[pos] | (block[pos + 1] << 8)) >> 4
            pos += 2
        else:
            if pos + 3 > len(block):
                raise ParquetProblem("Truncated ZSTD raw/RLE literals header.")
            regen_size = (block[pos] | (block[pos + 1] << 8) | (block[pos + 2] << 16)) >> 4
            pos += 3
        if regen_size > max_out:
            raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
        if lit_type == 0:
            if pos + regen_size > len(block):
                raise ParquetProblem("Truncated ZSTD raw literals payload.")
            return block[pos:pos + regen_size], pos + regen_size, prev_huff
        if pos >= len(block):
            raise ParquetProblem("Truncated ZSTD RLE literal byte.")
        return bytes([block[pos]]) * regen_size, pos + 1, prev_huff

    # Huffman Compressed (2) or Treeless (3)
    if size_fmt in (0, 1):
        if pos + 3 > len(block):
            raise ParquetProblem("Truncated ZSTD Huffman literals header.")
        h3 = block[pos] | (block[pos + 1] << 8) | (block[pos + 2] << 16)
        regen_size = (h3 >> 4) & 0x3FF
        comp_size = (h3 >> 14) & 0x3FF
        num_streams = 1 if size_fmt == 0 else 4
        pos += 3
    elif size_fmt == 2:
        if pos + 4 > len(block):
            raise ParquetProblem("Truncated ZSTD Huffman literals header.")
        h4 = struct.unpack_from("<I", block, pos)[0]
        regen_size = (h4 >> 4) & 0x3FFF
        comp_size = (h4 >> 18) & 0x3FFF
        num_streams = 4
        pos += 4
    else:
        if pos + 5 > len(block):
            raise ParquetProblem("Truncated ZSTD Huffman literals header.")
        h5 = block[pos] | (block[pos + 1] << 8) | (block[pos + 2] << 16) | (block[pos + 3] << 24) | (block[pos + 4] << 32)
        regen_size = (h5 >> 4) & 0x3FFFF
        comp_size = (h5 >> 22) & 0x3FFFF
        num_streams = 4
        pos += 5

    if regen_size > max_out:
        raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
    if pos + comp_size > len(block):
        raise ParquetProblem("Truncated ZSTD Huffman literals payload.")
    end_lit = pos + comp_size

    if lit_type == 2:
        h_table, h_bits, tree_bytes = _zstd_read_huffman_table(block, pos)
        pos += tree_bytes
        cur_huff = (h_table, h_bits)
    else:
        if prev_huff is None:
            raise ParquetProblem("ZSTD treeless literals block with no prior Huffman table.")
        h_table, h_bits = prev_huff
        cur_huff = prev_huff

    if num_streams == 1:
        lits = bytes(_zstd_decode_huffman_stream(block[pos:end_lit], h_table, h_bits, regen_size, deadline=deadline, op_budget=op_budget))
        return lits, end_lit, cur_huff

    if pos + 6 > end_lit:
        raise ParquetProblem("Truncated ZSTD 4-stream Huffman jump table.")
    s1, s2, s3 = struct.unpack_from("<HHH", block, pos)
    pos += 6
    s4 = (end_lit - pos) - s1 - s2 - s3
    if s4 <= 0 or s1 == 0 or s2 == 0 or s3 == 0:
        raise ParquetProblem("Invalid ZSTD 4-stream Huffman sizes.")

    chunk_regen = (regen_size + 3) // 4
    last_regen = regen_size - 3 * chunk_regen
    if last_regen < 0:
        raise ParquetProblem("Invalid ZSTD 4-stream regenerated size.")

    out = bytearray()
    for slen, rlen in ((s1, chunk_regen), (s2, chunk_regen), (s3, chunk_regen), (s4, last_regen)):
        out.extend(_zstd_decode_huffman_stream(block[pos:pos + slen], h_table, h_bits, rlen, deadline=deadline, op_budget=op_budget))
        pos += slen
    return bytes(out), end_lit, cur_huff


def _decompress_zstd(src, max_out, deadline=None, zstd_seq_budget=None, zstd_block_budget=None):
    """Pure-Python RFC 8878 Zstandard frame decompressor."""
    pos = 0
    n = len(src)
    out = bytearray()
    seq_budget = [MAX_ZSTD_SEQUENCES] if zstd_seq_budget is None else zstd_seq_budget
    blk_budget = [MAX_ZSTD_BLOCKS] if zstd_block_budget is None else zstd_block_budget
    huff_budget = [MAX_DECOMP_OPS]
    frames = 0

    while pos < n:
        frames += 1
        blk_budget[0] -= 1
        if blk_budget[0] < 0:
            raise ParquetProblem("ZSTD block count exceeds the preview budget.")
        if (frames & 0xFFF) == 1 and deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        if pos + 4 > n:
            raise ParquetProblem("Truncated ZSTD frame magic.")
        magic = struct.unpack_from("<I", src, pos)[0]
        pos += 4

        # Skippable frame
        if 0x184D2A50 <= magic <= 0x184D2A5F:
            if pos + 4 > n:
                raise ParquetProblem("Truncated ZSTD skippable frame.")
            skip_len = struct.unpack_from("<I", src, pos)[0]
            pos += 4 + skip_len
            if pos > n:
                raise ParquetProblem("ZSTD skippable frame out of bounds.")
            continue

        if magic != _ZSTD_MAGIC:
            raise ParquetProblem("Invalid ZSTD frame magic: 0x{:08x}".format(magic))
        if pos >= n:
            raise ParquetProblem("Truncated ZSTD frame header descriptor.")

        fhd = src[pos]
        pos += 1
        fcs_flag = (fhd >> 6) & 3
        single_seg = bool((fhd >> 5) & 1)
        if (fhd >> 3) & 1:
            raise ParquetProblem("Invalid ZSTD reserved header bit.")
        has_checksum = bool((fhd >> 2) & 1)
        dict_id_flag = fhd & 3

        if not single_seg:
            if pos >= n:
                raise ParquetProblem("Truncated ZSTD window descriptor.")
            pos += 1

        dict_bytes = (0, 1, 2, 4)[dict_id_flag]
        if pos + dict_bytes > n:
            raise ParquetProblem("Truncated ZSTD dictionary ID.")
        if dict_bytes:
            did = int.from_bytes(src[pos:pos + dict_bytes], "little")
            pos += dict_bytes
            if did != 0:
                raise ParquetProblem("ZSTD frames requiring external dictionaries are not supported.")

        expected_fcs = None
        if fcs_flag == 0:
            if single_seg:
                if pos >= n:
                    raise ParquetProblem("Truncated ZSTD FCS.")
                expected_fcs = src[pos]
                pos += 1
        elif fcs_flag == 1:
            if pos + 2 > n:
                raise ParquetProblem("Truncated ZSTD FCS.")
            expected_fcs = struct.unpack_from("<H", src, pos)[0] + 256
            pos += 2
        elif fcs_flag == 2:
            if pos + 4 > n:
                raise ParquetProblem("Truncated ZSTD FCS.")
            expected_fcs = struct.unpack_from("<I", src, pos)[0]
            pos += 4
        else:
            if pos + 8 > n:
                raise ParquetProblem("Truncated ZSTD FCS.")
            expected_fcs = struct.unpack_from("<Q", src, pos)[0]
            pos += 8

        if expected_fcs is not None and len(out) + expected_fcs > max_out:
            raise ParquetProblem("Decompressed ZSTD frame exceeds the 64 MiB preview budget.")

        frame_start_out = len(out)
        prev_huff = None
        prev_ll = None
        prev_of = None
        prev_ml = None
        rep_offsets = [1, 4, 8]

        blocks_in_frame = 0
        while True:
            blocks_in_frame += 1
            blk_budget[0] -= 1
            if blk_budget[0] < 0:
                raise ParquetProblem("ZSTD block count exceeds the preview budget.")
            if (blocks_in_frame & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
                raise ParquetProblem("Parquet preview exceeded time budget.")
            if pos + 3 > n:
                raise ParquetProblem("Truncated ZSTD block header.")
            bh = src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16)
            pos += 3
            last_block = bool(bh & 1)
            block_type = (bh >> 1) & 3
            block_size = bh >> 3

            if block_type == 0:  # Raw block
                if pos + block_size > n:
                    raise ParquetProblem("Truncated ZSTD raw block.")
                if len(out) + block_size > max_out:
                    raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
                out.extend(src[pos:pos + block_size])
                pos += block_size
            elif block_type == 1:  # RLE block
                if pos >= n:
                    raise ParquetProblem("Truncated ZSTD RLE block.")
                if len(out) + block_size > max_out:
                    raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
                out.extend(bytes([src[pos]]) * block_size)
                pos += 1
            elif block_type == 2:  # Compressed block
                if deadline is not None and time.monotonic() > deadline:
                    raise ParquetProblem("Parquet preview exceeded time budget.")
                if pos + block_size > n:
                    raise ParquetProblem("Truncated ZSTD compressed block.")
                blk = src[pos:pos + block_size]
                pos += block_size

                literals, bpos, prev_huff = _zstd_decode_literals(
                    blk, 0, prev_huff, max_out - len(out), deadline=deadline, op_budget=huff_budget,
                )
                if bpos >= len(blk):
                    raise ParquetProblem("Truncated ZSTD sequences section.")

                nb0 = blk[bpos]
                bpos += 1
                if nb0 == 0:
                    num_seq = 0
                elif nb0 < 128:
                    num_seq = nb0
                elif nb0 < 255:
                    if bpos >= len(blk):
                        raise ParquetProblem("Truncated ZSTD sequence count.")
                    num_seq = ((nb0 - 128) << 8) + blk[bpos]
                    bpos += 1
                else:
                    if bpos + 2 > len(blk):
                        raise ParquetProblem("Truncated ZSTD sequence count.")
                    num_seq = struct.unpack_from("<H", blk, bpos)[0] + 0x7F00
                    bpos += 2

                if num_seq == 0:
                    if len(out) + len(literals) > max_out:
                        raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
                    out.extend(literals)
                else:
                    if bpos >= len(blk):
                        raise ParquetProblem("Truncated ZSTD compression modes byte.")
                    modes = blk[bpos]
                    bpos += 1
                    if modes & 3:
                        raise ParquetProblem("Invalid ZSTD sequence compression modes.")
                    ll_mode = (modes >> 6) & 3
                    of_mode = (modes >> 4) & 3
                    ml_mode = (modes >> 2) & 3

                    def _load_seq_table(mode, predef, prev_tbl, max_sym, max_log):
                        nonlocal bpos
                        if mode == 0:
                            return predef
                        if mode == 1:
                            if bpos >= len(blk):
                                raise ParquetProblem("Truncated ZSTD RLE sequence symbol.")
                            sym = blk[bpos]
                            bpos += 1
                            if sym > max_sym:
                                raise ParquetProblem("Invalid Zstd RLE symbol.")
                            return [(sym, 0, 0)], 0
                        if mode == 2:
                            tbl, log, next_p = _zstd_read_fse_table(blk, bpos, max_sym, max_log)
                            bpos = next_p
                            return tbl, log
                        if prev_tbl is None:
                            raise ParquetProblem("ZSTD Repeat_Mode with no previous sequence table.")
                        return prev_tbl

                    ll_tbl, ll_log = _load_seq_table(ll_mode, _ZSTD_PREDEF_LL, prev_ll, 35, 9)
                    of_tbl, of_log = _load_seq_table(of_mode, _ZSTD_PREDEF_OF, prev_of, 31, 8)
                    ml_tbl, ml_log = _load_seq_table(ml_mode, _ZSTD_PREDEF_ML, prev_ml, 52, 9)
                    prev_ll = (ll_tbl, ll_log)
                    prev_of = (of_tbl, of_log)
                    prev_ml = (ml_tbl, ml_log)

                    br = _ZstdBackwardBitReader(blk[bpos:])
                    ll_state = br.read_bits(ll_log)
                    of_state = br.read_bits(of_log)
                    ml_state = br.read_bits(ml_log)

                    lit_pos = 0
                    lit_len_total = len(literals)
                    r0, r1, r2 = rep_offsets
                    seq_budget[0] -= num_seq
                    if seq_budget[0] < 0:
                        raise ParquetProblem("ZSTD sequence count exceeds the preview budget.")

                    for seq_i in range(num_seq):
                        if (seq_i & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
                            raise ParquetProblem("Parquet preview exceeded time budget.")
                        ll_code, ll_nb, ll_base = ll_tbl[ll_state]
                        of_code, of_nb, of_base = of_tbl[of_state]
                        ml_code, ml_nb, ml_base = ml_tbl[ml_state]

                        # RFC 8878 3.1.1.3.2.1.1 exact bit order: Offset, Match Length, Literal Length
                        of_val = (1 << of_code) + br.read_bits(of_code)
                        ml_val = _ZSTD_ML_BASE[ml_code] + br.read_bits(_ZSTD_ML_BITS[ml_code])
                        ll_val = _ZSTD_LL_BASE[ll_code] + br.read_bits(_ZSTD_LL_BITS[ll_code])

                        # State update order: LL, ML, OF (skipped on last sequence)
                        if seq_i < num_seq - 1:
                            ll_state = ll_base + br.read_bits(ll_nb)
                            ml_state = ml_base + br.read_bits(ml_nb)
                            of_state = of_base + br.read_bits(of_nb)

                        if lit_pos + ll_val > lit_len_total:
                            raise ParquetProblem("ZSTD sequence literal length out of bounds.")
                        if len(out) + ll_val + ml_val > max_out:
                            raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")

                        if ll_val:
                            out.extend(literals[lit_pos:lit_pos + ll_val])
                            lit_pos += ll_val

                        if of_val > 3:
                            offset = of_val - 3
                            r2, r1, r0 = r1, r0, offset
                        else:
                            rep_idx = (of_val - 1) if ll_val > 0 else of_val
                            if rep_idx == 0:
                                offset = r0
                            elif rep_idx == 1:
                                offset = r1
                                r1, r0 = r0, offset
                            elif rep_idx == 2:
                                offset = r2
                                r2, r1, r0 = r1, r0, offset
                            else:
                                offset = r0 - 1
                                r2, r1, r0 = r1, r0, offset

                        if offset <= 0 or offset > len(out):
                            raise ParquetProblem("Invalid ZSTD match offset.")
                        start = len(out) - offset
                        if offset >= ml_val:
                            out.extend(out[start:start + ml_val])
                        else:
                            pat = bytes(out[start:])
                            reps, rem = divmod(ml_val, offset)
                            out.extend(pat * reps)
                            if rem:
                                out.extend(pat[:rem])

                    rep_offsets = [r0, r1, r2]
                    if lit_pos < lit_len_total:
                        rem_lits = lit_len_total - lit_pos
                        if len(out) + rem_lits > max_out:
                            raise ParquetProblem("Decompressed ZSTD page exceeds the 64 MiB preview budget.")
                        out.extend(literals[lit_pos:])
            else:
                raise ParquetProblem("Reserved ZSTD block type 3 encountered.")

            if last_block:
                break

        if has_checksum:
            if pos + 4 > n:
                raise ParquetProblem("Truncated ZSTD content checksum.")
            expected_checksum = struct.unpack_from("<I", src, pos)[0]
            pos += 4
            actual_checksum = _xxh64(memoryview(out)[frame_start_out:], 0, deadline=deadline) & 0xFFFFFFFF
            if actual_checksum != expected_checksum:
                raise ParquetProblem("Corrupt Zstd frame checksum.")

        if expected_fcs is not None and (len(out) - frame_start_out) != expected_fcs:
            raise ParquetProblem("ZSTD frame decompressed size mismatch.")

    return bytes(out)


def _decompress_page(codec, data, expected_uncomp, budget_remaining, deadline=None, zstd_seq_budget=None, zstd_block_budget=None):
    if not isinstance(expected_uncomp, int) or expected_uncomp < 0 or expected_uncomp > budget_remaining:
        raise ParquetProblem("Decompressed Parquet page exceeds the 64 MiB preview budget.")
    if codec == CODEC_UNCOMPRESSED:
        if len(data) != expected_uncomp:
            raise ParquetProblem("Uncompressed Parquet page size mismatch.")
        return data
    if codec not in (CODEC_SNAPPY, CODEC_GZIP, CODEC_LZ4_RAW, CODEC_LZ4, CODEC_ZSTD):
        codec_names = {CODEC_LZO: "LZO", CODEC_BROTLI: "BROTLI"}
        cname = codec_names.get(codec, str(codec))
        raise ParquetProblem("Unsupported Parquet compression codec: {}.".format(cname))
    if expected_uncomp == 0 and not data:
        return b""
    if codec == CODEC_SNAPPY:
        out = _decompress_snappy(data, budget_remaining, deadline=deadline)
    elif codec == CODEC_GZIP:
        return _decompress_gzip(data, expected_uncomp, budget_remaining, deadline=deadline)
    elif codec == CODEC_LZ4_RAW:
        return _decompress_lz4_raw(data, expected_uncomp, budget_remaining, exact=True, deadline=deadline)
    elif codec == CODEC_LZ4:
        return _decompress_lz4_hadoop(data, expected_uncomp, budget_remaining, deadline=deadline)
    else:  # CODEC_ZSTD
        out = _decompress_zstd(
            data, budget_remaining, deadline=deadline,
            zstd_seq_budget=zstd_seq_budget, zstd_block_budget=zstd_block_budget,
        )
    if len(out) != expected_uncomp:
        raise ParquetProblem("Decompressed Parquet page size mismatch.")
    return out


# ---------------------------------------------------------------------------
# Parquet Value & Level Encodings
# ---------------------------------------------------------------------------

def _read_uvarint(buf, pos, end=None):
    res = 0
    shift = 0
    n = len(buf) if end is None else end
    while True:
        if pos >= n:
            raise ParquetProblem("Truncated Parquet varint.")
        b = buf[pos]
        pos += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            return res, pos
        shift += 7
        if shift > 70:
            raise ParquetProblem("Malformed Parquet varint.")


def _read_zigzag(buf, pos, end=None):
    u, pos = _read_uvarint(buf, pos, end)
    return ((u >> 1) ^ -(u & 1)), pos


def _unpack_lsb_bits(buf, pos, count, bit_width):
    """Unpack `count` unsigned LSB-first integers of `bit_width` bits."""
    if count < 0 or count > MAX_PAGE_VALUES:
        raise ParquetProblem("Parquet bit-packed value count exceeds safe bounds.")
    if bit_width == 0:
        return [0] * count, pos
    nbytes = (count * bit_width + 7) // 8
    if pos + nbytes > len(buf):
        raise ParquetProblem("Truncated Parquet bit-packed run.")
    out = []
    mask = (1 << bit_width) - 1
    bit_buf = 0
    bits = 0
    p = pos
    end = pos + nbytes
    for _ in range(count):
        while bits < bit_width and p < end:
            bit_buf |= buf[p] << bits
            p += 1
            bits += 8
        out.append(bit_buf & mask)
        bit_buf >>= bit_width
        bits -= bit_width
    return out, end


_HAS_BIT_COUNT = hasattr(int, "bit_count")
_BYTE_POPCOUNT = tuple(bin(i).count("1") for i in range(256))


def _popcount_bytes(data):
    """Count set bits in a bytes-like slice at C speed on Python 3.9+ (no int.bit_count required)."""
    if not data:
        return 0
    val = int.from_bytes(data, "little")
    return val.bit_count() if _HAS_BIT_COUNT else bin(val).count("1")


def _count_bits_lsb(buf, pos, take, want_val):
    """Count occurrences of want_val (0 or 1) in `take` LSB-first 1-bit values starting at buf[pos]."""
    if take <= 0:
        return 0
    full_bytes = take >> 3
    rem_bits = take & 7
    ones = _popcount_bytes(buf[pos:pos + full_bytes]) if full_bytes else 0
    if rem_bits:
        ones += _BYTE_POPCOUNT[buf[pos + full_bytes] & ((1 << rem_bits) - 1)]
    return ones if want_val == 1 else (take - ones)


def _count_bits_msb(buf, pos, take, want_val):
    """Count occurrences of want_val (0 or 1) in `take` MSB-first 1-bit values starting at buf[pos]."""
    if take <= 0:
        return 0
    full_bytes = take >> 3
    rem_bits = take & 7
    ones = _popcount_bytes(buf[pos:pos + full_bytes]) if full_bytes else 0
    if rem_bits:
        ones += _BYTE_POPCOUNT[buf[pos + full_bytes] >> (8 - rem_bits)]
    return ones if want_val == 1 else (take - ones)


MAX_RLE_RUNS_TOTAL = 262144


def _decode_rle_hybrid_bounded(
    buf, pos, end, bit_width, count, collect_limit=None, count_eq=None, stop_after_zeros=None, bitpack_budget=None,
    rle_run_budget=None,
):
    """Decode Parquet Hybrid RLE / Bit-Packed integers within buf[pos:end].

    Validates that the stream encodes all `count` values without silent zero-padding,
    materializes at most `collect_limit` values (stopping early if `stop_after_zeros`
    zero values have been collected), and optionally counts occurrences of `count_eq`.
    """
    if count < 0 or count > MAX_PAGE_VALUES:
        raise ParquetProblem("Parquet RLE value count exceeds safe bounds.")
    if bit_width < 0 or bit_width > 32:
        raise ParquetProblem("Invalid Parquet RLE bit width.")
    if count == 0:
        return [], pos, 0
    limit = count if collect_limit is None else min(count, max(0, collect_limit))
    if bit_width == 0:
        if stop_after_zeros is not None:
            limit = min(limit, max(0, stop_after_zeros))
        eq_cnt = count if count_eq == 0 else 0
        return [0] * limit, pos, eq_cnt
    out = []
    decoded = 0
    eq_cnt = 0
    zeros_seen = 0
    local_runs = 0
    stopped_on_zeros = stop_after_zeros is not None and stop_after_zeros <= 0
    byte_w = (bit_width + 7) // 8
    mask = (1 << bit_width) - 1
    while decoded < count and pos < end:
        local_runs += 1
        if local_runs > MAX_RLE_RUNS_TOTAL:
            raise ParquetProblem("Parquet RLE stream exceeds the preview run budget.")
        if rle_run_budget is not None:
            rle_run_budget[0] -= 1
            if rle_run_budget[0] < 0:
                raise ParquetProblem("Parquet RLE stream exceeds the preview run budget.")
        header, pos = _read_uvarint(buf, pos, end)
        if (header & 1) == 0:
            run_len = header >> 1
            if run_len <= 0:
                raise ParquetProblem("Invalid zero-length Parquet RLE run.")
            if pos + byte_w > end:
                raise ParquetProblem("Truncated Parquet RLE run.")
            val = int.from_bytes(buf[pos:pos + byte_w], "little")
            pos += byte_w
            take = min(run_len, count - decoded)
            if not stopped_on_zeros and len(out) < limit:
                if stop_after_zeros is not None and val == 0:
                    add = min(take, limit - len(out), stop_after_zeros - zeros_seen)
                    if add > 0:
                        out.extend([0] * add)
                        zeros_seen += add
                    if zeros_seen >= stop_after_zeros:
                        stopped_on_zeros = True
                else:
                    add = min(take, limit - len(out))
                    out.extend([val] * add)
            if count_eq is not None and val == count_eq:
                eq_cnt += take
            decoded += take
        else:
            num_groups = header >> 1
            if num_groups <= 0:
                raise ParquetProblem("Invalid zero-length Parquet bit-packed run.")
            nvals = num_groups * 8
            nbytes = num_groups * bit_width
            if pos + nbytes > end:
                raise ParquetProblem("Truncated Parquet bit-packed run.")
            take = min(nvals, count - decoded)
            need_out = 0 if stopped_on_zeros else max(0, limit - len(out))
            if bit_width == 1 and count_eq in (0, 1) and stop_after_zeros is None:
                if need_out > 0:
                    vals, _ = _unpack_lsb_bits(buf, pos, min(take, need_out), 1)
                    out.extend(vals)
                eq_cnt += _count_bits_lsb(buf, pos, take, count_eq)
            elif count_eq is None:
                if need_out > 0:
                    unpack_n = min(take, need_out)
                    p_b = pos
                    p_end = pos + nbytes
                    bit_buf = 0
                    bits = 0
                    for _ in range(unpack_n):
                        while bits < bit_width and p_b < p_end:
                            bit_buf |= buf[p_b] << bits
                            p_b += 1
                            bits += 8
                        v = bit_buf & mask
                        bit_buf >>= bit_width
                        bits -= bit_width
                        out.append(v)
                        if stop_after_zeros is not None and v == 0:
                            zeros_seen += 1
                            if zeros_seen >= stop_after_zeros:
                                stopped_on_zeros = True
                                break
            elif need_out >= take and stop_after_zeros is None:
                vals, _ = _unpack_lsb_bits(buf, pos, take, bit_width)
                out.extend(vals)
                eq_cnt += sum(1 for v in vals if v == count_eq)
            else:
                if bitpack_budget is not None:
                    bitpack_budget[0] -= take
                    if bitpack_budget[0] < 0:
                        raise ParquetProblem("Parquet bit-packed levels exceed the preview budget.")
                p_b = pos
                p_end = pos + nbytes
                bit_buf = 0
                bits = 0
                for idx_v in range(take):
                    while bits < bit_width and p_b < p_end:
                        bit_buf |= buf[p_b] << bits
                        p_b += 1
                        bits += 8
                    v = bit_buf & mask
                    bit_buf >>= bit_width
                    bits -= bit_width
                    if not stopped_on_zeros and idx_v < need_out:
                        out.append(v)
                        if stop_after_zeros is not None and v == 0:
                            zeros_seen += 1
                            if zeros_seen >= stop_after_zeros:
                                stopped_on_zeros = True
                    if v == count_eq:
                        eq_cnt += 1
            pos += nbytes
            decoded += take
    if decoded < count:
        raise ParquetProblem("Truncated Parquet RLE stream.")
    return out, pos, eq_cnt


def _decode_rle_hybrid(buf, pos, end, bit_width, count):
    """Decode Parquet Hybrid RLE / Bit-Packed integers within buf[pos:end]."""
    out, pos, _ = _decode_rle_hybrid_bounded(buf, pos, end, bit_width, count)
    return out, pos


def _decode_bit_packed_deprecated(
    buf, pos, count, bit_width, collect_limit=None, count_eq=None, stop_after_zeros=None, bitpack_budget=None,
):
    """Decode deprecated Parquet v1 MSB-first BIT_PACKED levels."""
    if count < 0 or count > MAX_PAGE_VALUES:
        raise ParquetProblem("Parquet BIT_PACKED value count exceeds safe bounds.")
    if bit_width < 0 or bit_width > 32:
        raise ParquetProblem("Invalid Parquet BIT_PACKED bit width.")
    if count == 0:
        return [], pos, 0
    limit = count if collect_limit is None else min(count, max(0, collect_limit))
    if bit_width == 0:
        if stop_after_zeros is not None:
            limit = min(limit, max(0, stop_after_zeros))
        eq_cnt = count if count_eq == 0 else 0
        return [0] * limit, pos, eq_cnt
    nbytes = (count * bit_width + 7) // 8
    if pos + nbytes > len(buf):
        raise ParquetProblem("Truncated Parquet BIT_PACKED levels.")
    out = []
    eq_cnt = 0
    zeros_seen = 0
    stopped_on_zeros = stop_after_zeros is not None and stop_after_zeros <= 0
    mask = (1 << bit_width) - 1
    bit_buf = 0
    bits = 0
    p = pos
    end = pos + nbytes
    if bit_width == 1 and count_eq in (0, 1) and stop_after_zeros is None:
        for _ in range(limit):
            while bits < 1 and p < end:
                bit_buf = (bit_buf << 8) | buf[p]
                p += 1
                bits += 8
            shift = bits - 1
            out.append((bit_buf >> shift) & 1)
            bit_buf &= (1 << shift) - 1
            bits = shift
        return out, end, _count_bits_msb(buf, pos, count, count_eq)
    if count_eq is None:
        if not stopped_on_zeros:
            for _ in range(limit):
                while bits < bit_width and p < end:
                    bit_buf = (bit_buf << 8) | buf[p]
                    p += 1
                    bits += 8
                shift = bits - bit_width
                v = (bit_buf >> shift) & mask
                bit_buf &= (1 << shift) - 1
                bits = shift
                out.append(v)
                if stop_after_zeros is not None and v == 0:
                    zeros_seen += 1
                    if zeros_seen >= stop_after_zeros:
                        break
        return out, end, 0
    if bitpack_budget is not None:
        bitpack_budget[0] -= count
        if bitpack_budget[0] < 0:
            raise ParquetProblem("Parquet bit-packed levels exceed the preview budget.")
    for i in range(count):
        while bits < bit_width and p < end:
            bit_buf = (bit_buf << 8) | buf[p]
            p += 1
            bits += 8
        shift = bits - bit_width
        v = (bit_buf >> shift) & mask
        bit_buf &= (1 << shift) - 1
        bits = shift
        if not stopped_on_zeros and i < limit:
            out.append(v)
            if stop_after_zeros is not None and v == 0:
                zeros_seen += 1
                if zeros_seen >= stop_after_zeros:
                    stopped_on_zeros = True
        if v == count_eq:
            eq_cnt += 1
    return out, end, eq_cnt


def _decode_levels_v1(
    buf, pos, encoding, max_level, num_values,
    collect_limit=None, count_eq=None, stop_after_zeros=None, bitpack_budget=None, rle_run_budget=None,
):
    if max_level <= 0:
        eq_cnt = num_values if count_eq == 0 else 0
        return None, pos, eq_cnt
    bit_width = max_level.bit_length()
    if encoding == ENC_RLE:
        if pos + 4 > len(buf):
            raise ParquetProblem("Truncated Parquet level length prefix.")
        byte_len = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
        if pos + byte_len > len(buf):
            raise ParquetProblem("Parquet level byte length out of bounds.")
        vals, _, eq_cnt = _decode_rle_hybrid_bounded(
            buf, pos, pos + byte_len, bit_width, num_values,
            collect_limit=collect_limit, count_eq=count_eq,
            stop_after_zeros=stop_after_zeros, bitpack_budget=bitpack_budget,
            rle_run_budget=rle_run_budget,
        )
        return vals, pos + byte_len, eq_cnt
    if encoding == ENC_BIT_PACKED:
        return _decode_bit_packed_deprecated(
            buf, pos, num_values, bit_width,
            collect_limit=collect_limit, count_eq=count_eq,
            stop_after_zeros=stop_after_zeros, bitpack_budget=bitpack_budget,
        )
    raise ParquetProblem("Unsupported Parquet level encoding: {}".format(encoding))


def _decode_plain(buf, pos, ptype, count, type_length=0, total_count=None, byte_budget=MAX_DECOMPRESSED_BYTES):
    if total_count is None:
        total_count = count
    if count < 0 or total_count < count or total_count > MAX_PAGE_VALUES:
        raise ParquetProblem("Parquet PLAIN value count exceeds safe bounds.")
    if total_count == 0:
        return [], pos
    n = len(buf)
    if ptype == PT_BOOLEAN:
        total_bytes = (total_count + 7) // 8
        if pos + total_bytes > n:
            raise ParquetProblem("Truncated PLAIN boolean values.")
        if count == 0:
            return [], pos
        out = [bool((buf[pos + (i >> 3)] >> (i & 7)) & 1) for i in range(count)]
        return out, pos + (count + 7) // 8
    if ptype == PT_INT32:
        if pos + total_count * 4 > n:
            raise ParquetProblem("Truncated PLAIN INT32 values.")
        if count == 0:
            return [], pos
        need = count * 4
        return list(struct.unpack_from("<{}i".format(count), buf, pos)), pos + need
    if ptype == PT_INT64:
        if pos + total_count * 8 > n:
            raise ParquetProblem("Truncated PLAIN INT64 values.")
        if count == 0:
            return [], pos
        need = count * 8
        return list(struct.unpack_from("<{}q".format(count), buf, pos)), pos + need
    if ptype == PT_FLOAT:
        if pos + total_count * 4 > n:
            raise ParquetProblem("Truncated PLAIN FLOAT values.")
        if count == 0:
            return [], pos
        need = count * 4
        return list(struct.unpack_from("<{}f".format(count), buf, pos)), pos + need
    if ptype == PT_DOUBLE:
        if pos + total_count * 8 > n:
            raise ParquetProblem("Truncated PLAIN DOUBLE values.")
        if count == 0:
            return [], pos
        need = count * 8
        return list(struct.unpack_from("<{}d".format(count), buf, pos)), pos + need
    if ptype == PT_INT96:
        if pos + total_count * 12 > n:
            raise ParquetProblem("Truncated PLAIN INT96 values.")
        if count == 0:
            return [], pos
        out = []
        p = pos
        for _ in range(count):
            nanos, julian = struct.unpack_from("<Qi", buf, p)
            out.append((nanos, julian))
            p += 12
        return out, pos + count * 12
    if ptype == PT_BYTE_ARRAY:
        if pos + total_count * 4 > n:
            raise ParquetProblem("Truncated PLAIN BYTE_ARRAY values.")
        if count == 0:
            return [], pos
        out = []
        p = pos
        for _ in range(count):
            if p + 4 > n:
                raise ParquetProblem("Truncated PLAIN BYTE_ARRAY length.")
            blen = struct.unpack_from("<I", buf, p)[0]
            p += 4
            if p + blen > n:
                raise ParquetProblem("Truncated PLAIN BYTE_ARRAY payload.")
            byte_budget -= blen
            if byte_budget < 0:
                raise ParquetProblem("Parquet decoded byte budget exceeded")
            out.append(buf[p:p + blen])
            p += blen
        return out, p
    if ptype == PT_FIXED_LEN_BYTE_ARRAY:
        if type_length <= 0:
            raise ParquetProblem("Missing type_length for FIXED_LEN_BYTE_ARRAY.")
        if pos + total_count * type_length > n:
            raise ParquetProblem("Truncated PLAIN FIXED_LEN_BYTE_ARRAY values.")
        if count == 0:
            return [], pos
        if count * type_length > byte_budget:
            raise ParquetProblem("Parquet decoded byte budget exceeded")
        out = [buf[pos + i * type_length:pos + (i + 1) * type_length] for i in range(count)]
        return out, pos + count * type_length
    raise ParquetProblem("Unsupported Parquet physical type: {}".format(ptype))


def _decode_delta_binary_packed(
    buf, pos, is_int64=False, max_values=None, expected_count=None,
    miniblock_budget=None, need_end_pos=True,
):
    block_size, pos = _read_uvarint(buf, pos)
    miniblocks, pos = _read_uvarint(buf, pos)
    total_count, pos = _read_uvarint(buf, pos)
    first_val, pos = _read_zigzag(buf, pos)
    if (
        block_size <= 0
        or block_size > 65536
        or (block_size % 128) != 0
        or miniblocks <= 0
        or (block_size % miniblocks) != 0
    ):
        raise ParquetProblem("Invalid DELTA_BINARY_PACKED header.")
    vals_per_mini = block_size // miniblocks
    if (vals_per_mini % 32) != 0:
        raise ParquetProblem("Invalid DELTA_BINARY_PACKED miniblock size.")
    if total_count < 0 or total_count > MAX_PAGE_VALUES:
        raise ParquetProblem("DELTA_BINARY_PACKED value count exceeds safe bounds.")
    if expected_count is not None and total_count != expected_count:
        raise ParquetProblem("Mismatched DELTA_BINARY_PACKED value count.")
    take = total_count if max_values is None else min(total_count, max(0, max_values))
    if total_count == 0:
        return [], pos
    out = [first_val] if take else []
    cur = first_val
    wrap_mask = 0xFFFFFFFFFFFFFFFF if is_int64 else 0xFFFFFFFF
    sign_bit = 0x8000000000000000 if is_int64 else 0x80000000
    n = len(buf)

    # Skip unrequested miniblocks only when caller needs the end offset for a following stream,
    # and enforce a shared cumulative miniblock budget across the entire file.
    remaining = total_count - 1
    local_minis = 0
    while remaining:
        if not need_end_pos and len(out) >= take:
            break
        min_delta, pos = _read_zigzag(buf, pos)
        if pos + miniblocks > n:
            raise ParquetProblem("Truncated DELTA_BINARY_PACKED bit widths.")
        bit_widths = buf[pos:pos + miniblocks]
        pos += miniblocks
        for bw in bit_widths:
            if not remaining:
                break
            local_minis += 1
            if local_minis > MAX_DELTA_MINIBLOCKS_TOTAL:
                raise ParquetProblem("Parquet delta stream exceeds the preview miniblock budget.")
            if miniblock_budget is not None:
                miniblock_budget[0] -= 1
                if miniblock_budget[0] < 0:
                    raise ParquetProblem("Parquet delta stream exceeds the preview miniblock budget.")
            if bw > 64:
                raise ParquetProblem("Invalid DELTA_BINARY_PACKED bit width.")
            mini_bytes = (vals_per_mini * bw + 7) // 8
            if pos + mini_bytes > n:
                raise ParquetProblem("Truncated DELTA_BINARY_PACKED miniblock.")
            size = min(remaining, vals_per_mini)
            wanted = min(size, take - len(out))
            if wanted:
                deltas, _ = _unpack_lsb_bits(buf, pos, wanted, bw)
                for u in deltas:
                    cur = (cur + min_delta + u) & wrap_mask
                    if cur & sign_bit:
                        cur -= wrap_mask + 1
                    out.append(cur)
            pos += mini_bytes
            remaining -= size
            if not need_end_pos and len(out) >= take:
                break
    return out, pos


def _decode_delta_length_byte_array(buf, pos, max_values=None, byte_budget=MAX_DECOMPRESSED_BYTES,
                                    expected_count=None, prefixes=None, miniblock_budget=None):
    lengths, pos = _decode_delta_binary_packed(
        buf, pos, max_values=max_values, expected_count=expected_count,
        miniblock_budget=miniblock_budget, need_end_pos=True,
    )
    if prefixes is not None and len(prefixes) != len(lengths):
        raise ParquetProblem("Mismatched DELTA_BYTE_ARRAY prefix/suffix counts.")
    out = []
    prev = b""
    for i, blen in enumerate(lengths):
        if blen < 0 or pos + blen > len(buf):
            raise ParquetProblem("Truncated DELTA_LENGTH_BYTE_ARRAY payload.")
        plen = prefixes[i] if prefixes is not None else 0
        if plen < 0 or plen > len(prev):
            raise ParquetProblem("Invalid DELTA_BYTE_ARRAY prefix length.")
        # Charge the expanded value before either copying the prefix or slicing the suffix.
        byte_budget -= plen + blen
        if byte_budget < 0:
            raise ParquetProblem("Parquet decoded byte budget exceeded")
        prev = prev[:plen] + buf[pos:pos + blen]
        out.append(prev)
        pos += blen
    return out, pos


def _decode_delta_byte_array(
    buf, pos, max_values=None, byte_budget=MAX_DECOMPRESSED_BYTES, expected_count=None, miniblock_budget=None,
):
    prefixes, pos = _decode_delta_binary_packed(
        buf, pos, max_values=max_values, expected_count=expected_count,
        miniblock_budget=miniblock_budget, need_end_pos=True,
    )
    return _decode_delta_length_byte_array(
        buf, pos, max_values, byte_budget, expected_count, prefixes, miniblock_budget=miniblock_budget,
    )


def _decode_byte_stream_split(buf, pos, ptype, total_count, type_length=0, take_count=None, deadline=None):
    """Decode Parquet BYTE_STREAM_SPLIT (encoding 9) by transposing k byte streams into PLAIN."""
    if total_count < 0 or total_count > MAX_PAGE_VALUES:
        raise ParquetProblem("BYTE_STREAM_SPLIT value count exceeds safe bounds.")
    take = total_count if take_count is None else min(total_count, max(0, take_count))
    if total_count == 0:
        return []
    if ptype in (PT_FLOAT, PT_INT32):
        k = 4
    elif ptype in (PT_DOUBLE, PT_INT64):
        k = 8
    elif ptype == PT_FIXED_LEN_BYTE_ARRAY:
        if type_length <= 0:
            raise ParquetProblem("Missing type_length for FIXED_LEN_BYTE_ARRAY.")
        if type_length > MAX_BSS_TYPE_LENGTH:
            raise ParquetProblem("Parquet BYTE_STREAM_SPLIT type_length exceeds safe bounds.")
        k = type_length
    else:
        raise ParquetProblem("Unsupported Parquet physical type {} for BYTE_STREAM_SPLIT.".format(ptype))
    need = total_count * k
    if pos + need > len(buf):
        raise ParquetProblem("Truncated BYTE_STREAM_SPLIT values.")
    if take == 0:
        return []
    if take == 1 and total_count == 1:
        plain_bytes = buf[pos:pos + k]
    else:
        plain = bytearray(take * k)
        mv = memoryview(buf)
        for j in range(k):
            if (j & 0xFFF) == 0 and deadline is not None and time.monotonic() > deadline:
                raise ParquetProblem("Parquet preview exceeded time budget.")
            s_off = pos + j * total_count
            plain[j::k] = mv[s_off:s_off + take]
        plain_bytes = bytes(plain)
    vals, _ = _decode_plain(plain_bytes, 0, ptype, take, type_length)
    return vals


def _decode_values(
    buf, pos, encoding, ptype, count, type_length, dictionary,
    is_v2=False, max_decode=None, decoded_budget=None, rle_run_budget=None, delta_miniblock_budget=None,
    deadline=None,
):
    if count < 0 or count > MAX_PAGE_VALUES:
        raise ParquetProblem("Parquet value count exceeds safe bounds.")
    take = count if max_decode is None else min(count, max(0, max_decode))
    if count == 0:
        return []
    if encoding in (ENC_PLAIN, ENC_DELTA_LENGTH_BYTE_ARRAY, ENC_DELTA_BYTE_ARRAY):
        limit = MAX_DECOMPRESSED_BYTES if decoded_budget is None else decoded_budget[0]
        if encoding == ENC_PLAIN:
            vals, _ = _decode_plain(buf, pos, ptype, take, type_length, total_count=count, byte_budget=limit)
        else:
            decoder = _decode_delta_byte_array if encoding == ENC_DELTA_BYTE_ARRAY else _decode_delta_length_byte_array
            vals, _ = decoder(
                buf, pos, max_values=take, byte_budget=limit, expected_count=count,
                miniblock_budget=delta_miniblock_budget,
            )
        if decoded_budget is not None and (encoding != ENC_PLAIN or ptype in (PT_BYTE_ARRAY, PT_FIXED_LEN_BYTE_ARRAY)):
            decoded_budget[0] -= sum(map(len, vals))
        return vals
    if encoding in (ENC_RLE_DICTIONARY, ENC_PLAIN_DICTIONARY):
        if dictionary is None:
            raise ParquetProblem("Dictionary-encoded Parquet page missing dictionary.")
        if pos >= len(buf):
            raise ParquetProblem("Truncated dictionary page bit width.")
        bw = buf[pos]
        pos += 1
        indices, _, _ = _decode_rle_hybrid_bounded(
            buf, pos, len(buf), bw, count, collect_limit=take, rle_run_budget=rle_run_budget,
        )
        dlen = len(dictionary)
        out = []
        for idx in indices:
            if idx < 0 or idx >= dlen:
                raise ParquetProblem("Parquet dictionary index out of bounds.")
            out.append(dictionary[idx])
        return out
    if encoding == ENC_RLE and ptype == PT_BOOLEAN:
        if pos + 4 > len(buf):
            raise ParquetProblem("Truncated RLE boolean length.")
        blen = struct.unpack_from("<I", buf, pos)[0]
        pos += 4
        if pos + blen > len(buf):
            raise ParquetProblem("Truncated RLE boolean payload.")
        raw_ints, _, _ = _decode_rle_hybrid_bounded(
            buf, pos, pos + blen, 1, count, collect_limit=take, rle_run_budget=rle_run_budget,
        )
        return [bool(v) for v in raw_ints]
    if encoding == ENC_DELTA_BINARY_PACKED:
        vals, _ = _decode_delta_binary_packed(
            buf, pos, is_int64=(ptype == PT_INT64), max_values=take, expected_count=count,
            miniblock_budget=delta_miniblock_budget, need_end_pos=False,
        )
        return vals
    if encoding == ENC_BYTE_STREAM_SPLIT:
        if decoded_budget is not None and ptype == PT_FIXED_LEN_BYTE_ARRAY and type_length > 0:
            need_bytes = take * type_length
            if need_bytes > decoded_budget[0]:
                raise ParquetProblem("Parquet decoded byte budget exceeded")
            decoded_budget[0] -= need_bytes
        return _decode_byte_stream_split(buf, pos, ptype, count, type_length, take_count=take, deadline=deadline)
    raise ParquetProblem("Unsupported Parquet value encoding: {}.".format(encoding))


# ---------------------------------------------------------------------------
# Schema Extraction & Value Formatting
# ---------------------------------------------------------------------------

class _LeafColumn:
    def __init__(self, path, display_name, elem, max_def, max_rep, ancestors=()):
        self.path = path
        self.display_name = display_name
        self.ptype = elem.get(1)
        self.type_length = elem.get(2, 0) or 0
        self.converted_type = elem.get(6)
        self.scale = elem.get(7)
        self.precision = elem.get(8)
        self.logical_type = elem.get(10) or {}
        self.max_def = max_def
        self.max_rep = max_rep
        self.ancestors = tuple(ancestors)
        self.rep_boundaries = tuple(
            (d - 1, d) for (_, d, is_rep, _) in self.ancestors if is_rep
        )
        self.first_rep_def = self.rep_boundaries[0][1] if self.rep_boundaries else 0
        if 5 in self.logical_type or self.converted_type == CT_DECIMAL:
            _get_decimal_params(self)
        self.type_label = _describe_column_type(self)


def _validate_decimal_params(scale, precision):
    if not isinstance(scale, int) or isinstance(scale, bool) or scale < 0 or scale > 76:
        raise ParquetProblem("Unsupported Parquet DECIMAL scale/precision.")
    if precision is not None:
        if (
            not isinstance(precision, int)
            or isinstance(precision, bool)
            or precision < 1
            or precision > 76
            or scale > precision
        ):
            raise ParquetProblem("Unsupported Parquet DECIMAL scale/precision.")
    return scale, precision


def _get_decimal_params(col):
    lt = col.logical_type
    if 5 in lt:
        dec = lt[5]
        if not isinstance(dec, dict):
            raise ParquetProblem("Unsupported Parquet DECIMAL scale/precision.")
        scale = dec.get(1, col.scale)
        precision = dec.get(2, col.precision)
    else:
        scale = col.scale
        precision = col.precision
    if scale is None:
        scale = 0
    return _validate_decimal_params(scale, precision)


def _time_unit_name(unit_struct):
    if not isinstance(unit_struct, dict):
        return "us"
    if 1 in unit_struct:
        return "ms"
    if 2 in unit_struct:
        return "us"
    if 3 in unit_struct:
        return "ns"
    return "us"


def _describe_column_type(col):
    label = _describe_scalar_type(col)
    for _ in range(col.max_rep):
        label = "list<{}>".format(label)
    return label


def _describe_scalar_type(col):
    lt = col.logical_type
    ct = col.converted_type
    if 1 in lt or ct == CT_UTF8:
        return "string"
    if 4 in lt or ct == CT_ENUM:
        return "enum"
    if 12 in lt or ct == CT_JSON:
        return "json"
    if 13 in lt or ct == CT_BSON:
        return "bson"
    if 14 in lt:
        return "uuid"
    if 15 in lt:
        return "float16"
    if 6 in lt or ct == CT_DATE:
        return "date"
    if 5 in lt:
        dec = lt[5] if isinstance(lt[5], dict) else {}
        return "decimal({}, {})".format(dec.get(2, col.precision or 0), dec.get(1, col.scale or 0))
    if ct == CT_DECIMAL:
        return "decimal({}, {})".format(col.precision or 0, col.scale or 0)
    if 8 in lt:
        ts = lt[8]
        unit = _time_unit_name(ts.get(2))
        utc = ts.get(1, False)
        return "timestamp[{}, utc]".format(unit) if utc else "timestamp[{}]".format(unit)
    if ct == CT_TIMESTAMP_MILLIS:
        return "timestamp[ms]"
    if ct == CT_TIMESTAMP_MICROS:
        return "timestamp[us]"
    if 7 in lt:
        tm = lt[7]
        return "time[{}]".format(_time_unit_name(tm.get(2)))
    if ct == CT_TIME_MILLIS:
        return "time[ms]"
    if ct == CT_TIME_MICROS:
        return "time[us]"
    if 10 in lt:
        it = lt[10]
        bw = it.get(1, 32)
        signed = it.get(2, True)
        return "{}{}".format("int" if signed else "uint", bw)
    if ct == CT_UINT_8:
        return "uint8"
    if ct == CT_UINT_16:
        return "uint16"
    if ct == CT_UINT_32:
        return "uint32"
    if ct == CT_UINT_64:
        return "uint64"
    if ct == CT_INT_8:
        return "int8"
    if ct == CT_INT_16:
        return "int16"
    if ct == CT_INT_32:
        return "int32"
    if ct == CT_INT_64:
        return "int64"
    if 11 in lt:
        return "null"

    pt_names = {
        PT_BOOLEAN: "bool",
        PT_INT32: "int32",
        PT_INT64: "int64",
        PT_INT96: "timestamp[int96]",
        PT_FLOAT: "float",
        PT_DOUBLE: "double",
        PT_BYTE_ARRAY: "binary",
        PT_FIXED_LEN_BYTE_ARRAY: "fixed_binary[{}]".format(col.type_length),
    }
    return pt_names.get(col.ptype, "unknown")


def _walk_schema(schema_list):
    if not schema_list:
        return []
    leaves = []
    idx = [1]  # Skip root message element at index 0
    total = len(schema_list)

    def _visit(parent_children, path, max_def, max_rep, ancestors, depth):
        if depth > MAX_SCHEMA_DEPTH:
            raise ParquetProblem("Parquet schema exceeds maximum nesting depth.")
        if not isinstance(parent_children, int) or parent_children < 0 or parent_children > total:
            raise ParquetProblem("Invalid Parquet schema child count.")
        for _ in range(parent_children):
            if idx[0] >= total:
                break
            elem = schema_list[idx[0]]
            idx[0] += 1
            if not isinstance(elem, dict):
                raise ParquetProblem("Malformed Parquet schema element.")
            raw_name = elem.get(4, b"")
            name = raw_name.decode("utf-8", errors="replace") if isinstance(raw_name, bytes) else str(raw_name)
            rep = elem.get(3, 0)  # 0=REQUIRED, 1=OPTIONAL, 2=REPEATED
            is_rep = (rep == 2)
            is_opt = (rep == 1)
            c_def = max_def + (1 if rep in (1, 2) else 0)
            c_rep = max_rep + (1 if is_rep else 0)
            cur_ancestors = ancestors + ((c_rep, c_def, is_rep, is_opt),)
            num_ch = elem.get(5)
            cur_path = path + [name]
            if num_ch is not None and num_ch > 0:
                _visit(num_ch, cur_path, c_def, c_rep, cur_ancestors, depth + 1)
            elif elem.get(1) is not None:
                leaves.append(_LeafColumn(tuple(cur_path), ".".join(cur_path), elem, c_def, c_rep, cur_ancestors))

    root_elem = schema_list[0]
    if not isinstance(root_elem, dict):
        raise ParquetProblem("Malformed Parquet schema root.")
    root_children = root_elem.get(5, 0) or 0
    _visit(root_children, [], 0, 0, (), 0)
    return leaves


def _format_timestamp(raw_int, unit, utc):
    base = _UNIX_EPOCH_UTC if utc else _UNIX_EPOCH_NAIVE
    try:
        if unit == "ms":
            dt = base + datetime.timedelta(milliseconds=raw_int)
            s = dt.isoformat()
        elif unit == "us":
            dt = base + datetime.timedelta(microseconds=raw_int)
            s = dt.isoformat()
        else:  # ns
            secs, nanos = divmod(raw_int, 1_000_000_000)
            dt = base + datetime.timedelta(seconds=secs)
            if nanos:
                base_str = dt.strftime("%Y-%m-%dT%H:%M:%S")
                frac = "{:09d}".format(nanos).rstrip("0")
                s = "{}.{}{}".format(base_str, frac, "+00:00" if utc else "")
            else:
                s = dt.isoformat()
        return s.replace("+00:00", "Z") if utc else s
    except (OverflowError, OSError, ValueError):
        return str(raw_int)


def _format_time(raw_int, unit):
    if unit == "ms":
        total_ms = raw_int
        secs, ms = divmod(total_ms, 1000)
        h, rem = divmod(secs, 3600)
        m, s = divmod(rem, 60)
        if ms:
            return "{:02d}:{:02d}:{:02d}.{:03d}".format(h, m, s, ms)
        return "{:02d}:{:02d}:{:02d}".format(h, m, s)
    if unit == "us":
        secs, us = divmod(raw_int, 1_000_000)
        h, rem = divmod(secs, 3600)
        m, s = divmod(rem, 60)
        if us:
            return "{:02d}:{:02d}:{:02d}.{:06d}".format(h, m, s, us)
        return "{:02d}:{:02d}:{:02d}".format(h, m, s)
    secs, ns = divmod(raw_int, 1_000_000_000)
    h, rem = divmod(secs, 3600)
    m, s = divmod(rem, 60)
    if ns:
        return "{:02d}:{:02d}:{:02d}.{}".format(h, m, s, "{:09d}".format(ns).rstrip("0"))
    return "{:02d}:{:02d}:{:02d}".format(h, m, s)


def _format_decimal(raw_val, scale, precision=None, max_cell_chars=MAX_CELL_CHARS):
    scale, precision = _validate_decimal_params(scale, precision)
    if isinstance(raw_val, (bytes, bytearray)):
        if len(raw_val) > 128:
            raise ParquetProblem("Parquet DECIMAL byte payload exceeds safe bounds.")
        unscaled = int.from_bytes(raw_val, byteorder="big", signed=True)
    else:
        unscaled = int(raw_val)
    sign = "-" if unscaled < 0 else ""
    digits = str(abs(unscaled))
    if scale == 0:
        s = sign + digits
    elif len(digits) <= scale:
        s = "{}0.{}{}".format(sign, "0" * (scale - len(digits)), digits)
    else:
        s = "{}{}.{}".format(sign, digits[:-scale], digits[-scale:])
    return _truncate_cell(s, max_cell_chars)


def _truncate_cell(s, max_cell_chars):
    if len(s) > max_cell_chars:
        return s[:max_cell_chars] + "…"
    return s


def _format_scalar(val, col, max_cell_chars):
    if val is None:
        return None
    lt = col.logical_type
    ct = col.converted_type
    pt = col.ptype

    # Booleans -> "true"/"false" matching read_rich_file.py
    if pt == PT_BOOLEAN:
        return "true" if val else "false"

    # Floats / Doubles (strict JSON: never raw NaN / Infinity)
    if pt in (PT_FLOAT, PT_DOUBLE):
        if math.isnan(val):
            return "NaN"
        if math.isinf(val):
            return "Infinity" if val > 0 else "-Infinity"
        return val

    # FLOAT16
    if 15 in lt and isinstance(val, bytes) and len(val) == 2:
        fval = struct.unpack("<e", val)[0]
        if math.isnan(fval):
            return "NaN"
        if math.isinf(fval):
            return "Infinity" if fval > 0 else "-Infinity"
        return fval

    # DECIMAL (INT32, INT64, BYTE_ARRAY, FIXED_LEN_BYTE_ARRAY)
    if 5 in lt or ct == CT_DECIMAL:
        scale, precision = _get_decimal_params(col)
        return _format_decimal(val, scale, precision=precision, max_cell_chars=max_cell_chars)

    # DATE
    if 6 in lt or ct == CT_DATE:
        try:
            return (_UNIX_EPOCH_DATE + datetime.timedelta(days=int(val))).isoformat()
        except (OverflowError, ValueError):
            return str(val)

    # TIMESTAMP
    if 8 in lt:
        ts = lt[8]
        return _format_timestamp(int(val), _time_unit_name(ts.get(2)), bool(ts.get(1, False)))
    if ct == CT_TIMESTAMP_MILLIS:
        return _format_timestamp(int(val), "ms", True)
    if ct == CT_TIMESTAMP_MICROS:
        return _format_timestamp(int(val), "us", True)

    # TIME
    if 7 in lt:
        tm = lt[7]
        return _format_time(int(val), _time_unit_name(tm.get(2)))
    if ct == CT_TIME_MILLIS:
        return _format_time(int(val), "ms")
    if ct == CT_TIME_MICROS:
        return _format_time(int(val), "us")

    # INT96 (Spark / Impala / Hive timestamp)
    if pt == PT_INT96:
        nanos, julian = val
        try:
            days = julian - 2440588
            secs, rem_ns = divmod(nanos, 1_000_000_000)
            dt = _UNIX_EPOCH_UTC + datetime.timedelta(days=days, seconds=secs)
            if rem_ns:
                base = dt.strftime("%Y-%m-%dT%H:%M:%S")
                return "{}.{}Z".format(base, "{:09d}".format(rem_ns).rstrip("0"))
            return dt.isoformat().replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return "{}:{}".format(julian, nanos)

    # UUID
    if 14 in lt and isinstance(val, bytes) and len(val) == 16:
        return str(uuid.UUID(bytes=val))

    # Unsigned integer logical/converted types
    is_unsigned = False
    if 10 in lt and not lt[10].get(2, True):
        is_unsigned = True
    elif ct in (CT_UINT_8, CT_UINT_16, CT_UINT_32, CT_UINT_64):
        is_unsigned = True

    if pt in (PT_INT32, PT_INT64):
        ival = int(val)
        if is_unsigned and ival < 0:
            ival &= 0xFFFFFFFFFFFFFFFF if pt == PT_INT64 else 0xFFFFFFFF
        if abs(ival) > JS_MAX_SAFE_INT:
            return str(ival)
        return ival

    # Strings / UTF8 / JSON / ENUM
    if isinstance(val, bytes):
        if (1 in lt) or (4 in lt) or (12 in lt) or ct in (CT_UTF8, CT_ENUM, CT_JSON):
            max_raw = max_cell_chars * 4 + 16
            if len(val) > max_raw:
                sample = val[:max_raw]
                trim = 0
                while trim < 3 and sample and (sample[-1] & 0xC0) == 0x80:
                    sample = sample[:-1]
                    trim += 1
                if sample and (sample[-1] & 0x80) != 0 and (sample[-1] & 0xC0) != 0x80:
                    lead = sample[-1]
                    need = 2 if (lead & 0xE0) == 0xC0 else 3 if (lead & 0xF0) == 0xE0 else 4 if (lead & 0xF8) == 0xF0 else 1
                    if trim + 1 < need:
                        sample = sample[:-1]
                text = sample.decode("utf-8", errors="replace")
                return text[:max_cell_chars] + "…"
            return _truncate_cell(val.decode("utf-8", errors="replace"), max_cell_chars)
        if len(val) <= 24:
            return "0x" + val.hex()
        return "<{} bytes>".format(len(val))

    return _truncate_cell(str(val), max_cell_chars)


# ---------------------------------------------------------------------------
# Column Chunk & Main Reader
# ---------------------------------------------------------------------------

def _read_page_header(fh, file_size, deadline=None, thrift_budget=None):
    start = fh.tell()
    if start >= file_size:
        raise ParquetProblem("Unexpected end of Parquet file while reading page header.")
    # Page headers are compact; read bounded probe (expand if needed for large statistics)
    probe_size = min(4096, file_size - start)
    buf = fh.read(probe_size)
    while True:
        if deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        snap = None if thrift_budget is None else thrift_budget[0]
        try:
            reader = _ThriftCompactReader(buf, 0, deadline=deadline, item_budget=thrift_budget)
            hdr = reader.read_struct()
            fh.seek(start + reader.pos)
            return hdr
        except ParquetProblem as exc:
            if "Unexpected end" not in str(exc) or probe_size >= min(1024 * 1024, file_size - start):
                raise
            if thrift_budget is not None:
                thrift_budget[0] = snap
            probe_size = min(probe_size * 4, 1024 * 1024, file_size - start)
            fh.seek(start)
            buf = fh.read(probe_size)


def _find_repeated_page_slice(rep_levels, has_open_row, rows_needed):
    """Find prefix length of a repeated page needed to complete `rows_needed` rows."""
    open_r = has_open_row
    completed = 0
    for idx_r, r_lvl in enumerate(rep_levels):
        if r_lvl == 0:
            if open_r:
                completed += 1
                if completed >= rows_needed:
                    return idx_r, True
            open_r = True
    return len(rep_levels), False


MAX_REPEATED_VALUES_TOTAL = 262144
MAX_BITPACK_SCAN_TOTAL = 2000000


def _read_column_chunk(
    fh,
    file_size,
    col,
    chunk_meta,
    rows_wanted,
    budget,
    max_cell_chars,
    max_output_chars=None,
    base_chars=0,
    row_char_acc=None,
    has_prior_rows=False,
    decoded_budget=None,
    rep_budget=None,
    bitpack_budget=None,
    rle_run_budget=None,
    dict_entry_budget=None,
    delta_miniblock_budget=None,
    deadline=None,
    thrift_budget=None,
    zstd_seq_budget=None,
    zstd_block_budget=None,
):
    """Read up to `rows_wanted` formatted row values for one LeafColumn in one RowGroup."""
    codec = chunk_meta.get(4, CODEC_UNCOMPRESSED)
    total_vals_in_chunk = chunk_meta.get(5, 0) or 0
    data_page_off = chunk_meta.get(9, 0) or 0
    dict_page_off = chunk_meta.get(11)

    if not isinstance(total_vals_in_chunk, int) or total_vals_in_chunk < 0:
        raise ParquetProblem("Invalid Parquet column chunk value count.")
    if rows_wanted <= 0 or total_vals_in_chunk == 0:
        return [], False

    dictionary = None

    def _consume_budget(nbytes):
        budget[0] += nbytes
        if budget[0] > MAX_DECOMPRESSED_BYTES:
            raise ParquetProblem("Decompressed Parquet pages exceed the 64 MiB preview budget.")

    def _validate_comp_size(comp_sz):
        if (
            not isinstance(comp_sz, int)
            or comp_sz < 0
            or comp_sz > MAX_DECOMPRESSED_BYTES
            or fh.tell() + comp_sz > file_size
        ):
            raise ParquetProblem("Parquet page size exceeds safe bounds.")

    def _charge_dict_entries(n_entries):
        if n_entries > MAX_DICT_ENTRIES_TOTAL:
            raise ParquetProblem("Parquet dictionary entries exceed the preview budget.")
        if dict_entry_budget is not None:
            dict_entry_budget[0] -= n_entries
            if dict_entry_budget[0] < 0:
                raise ParquetProblem("Parquet dictionary entries exceed the preview budget.")

    # Read standalone Dictionary page first if present at a separate offset
    if dict_page_off is not None and dict_page_off > 0 and dict_page_off != data_page_off:
        if deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        if not isinstance(dict_page_off, int) or dict_page_off < 4 or dict_page_off >= file_size:
            raise ParquetProblem("Parquet dictionary page offset out of bounds.")
        fh.seek(dict_page_off)
        dhdr = _read_page_header(fh, file_size, deadline=deadline, thrift_budget=thrift_budget)
        if dhdr.get(1) == PAGE_DICTIONARY:
            uncomp_sz = dhdr.get(2, 0)
            comp_sz = dhdr.get(3, 0)
            _validate_comp_size(comp_sz)
            dinfo = dhdr.get(7) or {}
            d_nvals = dinfo.get(1, 0)
            if not isinstance(d_nvals, int) or d_nvals < 0 or d_nvals > MAX_PAGE_VALUES:
                raise ParquetProblem("Parquet dictionary value count exceeds safe bounds.")
            _charge_dict_entries(d_nvals)
            raw = fh.read(comp_sz)
            if len(raw) < comp_sz:
                raise ParquetProblem("Truncated Parquet dictionary page.")
            rem = MAX_DECOMPRESSED_BYTES - budget[0]
            payload = _decompress_page(codec, raw, uncomp_sz, rem, deadline=deadline, zstd_seq_budget=zstd_seq_budget, zstd_block_budget=zstd_block_budget)
            _consume_budget(len(payload))
            d_limit = MAX_DECOMPRESSED_BYTES if decoded_budget is None else decoded_budget[0]
            dictionary, _ = _decode_plain(payload, 0, col.ptype, d_nvals, col.type_length, byte_budget=d_limit)
            if decoded_budget is not None:
                if col.ptype in (PT_BYTE_ARRAY, PT_FIXED_LEN_BYTE_ARRAY):
                    decoded_budget[0] -= sum(map(len, dictionary))
                else:
                    decoded_budget[0] -= d_nvals * 8
                    if decoded_budget[0] < 0:
                        raise ParquetProblem("Parquet decoded byte budget exceeded")

    if not isinstance(data_page_off, int) or data_page_off < 4 or data_page_off >= file_size:
        raise ParquetProblem("Parquet data page offset out of bounds.")
    fh.seek(data_page_off)
    out_rows = []
    has_open_row = False
    cur_rep_row = None
    rep_stack = []
    rep_depth = 0
    cur_rep_json_len = 0
    cur_rep_truncated = False
    vals_seen = 0
    running_chars = base_chars
    col_budget_hit = False
    col_rep_remaining = max(4096, rows_wanted * 16)

    def _emit_row(cell):
        nonlocal running_chars, col_budget_hit
        ri = len(out_rows)
        if cell is None:
            cell_chars = 0
        elif isinstance(cell, str):
            cell_chars = len(cell)
        else:
            cell_chars = len(str(cell))
        prior_row_chars = row_char_acc[ri] if row_char_acc is not None else 0
        new_total = running_chars + prior_row_chars + cell_chars
        if (has_prior_rows or ri > 0) and max_output_chars is not None and new_total > max_output_chars:
            col_budget_hit = True
            return False
        running_chars = new_total
        if row_char_acc is not None:
            row_char_acc[ri] = prior_row_chars + cell_chars
        out_rows.append(cell)
        return True

    while vals_seen < total_vals_in_chunk and len(out_rows) < rows_wanted and not col_budget_hit:
        if deadline is not None and time.monotonic() > deadline:
            raise ParquetProblem("Parquet preview exceeded time budget.")
        phdr = _read_page_header(fh, file_size, deadline=deadline, thrift_budget=thrift_budget)
        page_type = phdr.get(1)
        uncomp_sz = phdr.get(2, 0)
        comp_sz = phdr.get(3, 0)
        _validate_comp_size(comp_sz)
        raw = fh.read(comp_sz)
        if len(raw) < comp_sz:
            raise ParquetProblem("Truncated Parquet page payload.")

        if page_type == PAGE_INDEX:
            continue

        if page_type == PAGE_DICTIONARY:
            dinfo = phdr.get(7) or {}
            d_nvals = dinfo.get(1, 0)
            if not isinstance(d_nvals, int) or d_nvals < 0 or d_nvals > MAX_PAGE_VALUES:
                raise ParquetProblem("Parquet dictionary value count exceeds safe bounds.")
            _charge_dict_entries(d_nvals)
            rem = MAX_DECOMPRESSED_BYTES - budget[0]
            payload = _decompress_page(codec, raw, uncomp_sz, rem, deadline=deadline, zstd_seq_budget=zstd_seq_budget, zstd_block_budget=zstd_block_budget)
            _consume_budget(len(payload))
            d_limit = MAX_DECOMPRESSED_BYTES if decoded_budget is None else decoded_budget[0]
            dictionary, _ = _decode_plain(payload, 0, col.ptype, d_nvals, col.type_length, byte_budget=d_limit)
            if decoded_budget is not None:
                if col.ptype in (PT_BYTE_ARRAY, PT_FIXED_LEN_BYTE_ARRAY):
                    decoded_budget[0] -= sum(map(len, dictionary))
                else:
                    decoded_budget[0] -= d_nvals * 8
                    if decoded_budget[0] < 0:
                        raise ParquetProblem("Parquet decoded byte budget exceeded")
            continue

        remaining_in_chunk = total_vals_in_chunk - vals_seen
        max_allowed_vals = min(remaining_in_chunk, MAX_PAGE_VALUES)

        if page_type == PAGE_DATA:
            dph = phdr.get(5) or {}
            num_values = dph.get(1, 0)
            encoding = dph.get(2, ENC_PLAIN)
            def_enc = dph.get(3, ENC_RLE)
            rep_enc = dph.get(4, ENC_RLE)
            if not isinstance(num_values, int) or num_values < 0 or num_values > max_allowed_vals:
                raise ParquetProblem("Parquet page value count exceeds safe bounds.")

            rem = MAX_DECOMPRESSED_BYTES - budget[0]
            payload = _decompress_page(codec, raw, uncomp_sz, rem, deadline=deadline, zstd_seq_budget=zstd_seq_budget, zstd_block_budget=zstd_block_budget)
            _consume_budget(len(payload))

            pos = 0
            if col.max_rep == 0:
                rows_needed = rows_wanted - len(out_rows)
                take_n = min(num_values, rows_needed)
                rep_levels = None
                def_levels, pos, num_non_null = _decode_levels_v1(
                    payload, pos, def_enc, col.max_def, num_values,
                    collect_limit=take_n, count_eq=col.max_def, bitpack_budget=bitpack_budget,
                    rle_run_budget=rle_run_budget,
                )
                if col.max_def == 0:
                    num_non_null = num_values
                    needed_non_null = take_n
                else:
                    needed_non_null = sum(1 for d in def_levels if d == col.max_def)
                page_take = take_n
                close_after_slice = False
            else:
                if rep_budget is not None and rep_budget[0] <= 0:
                    raise ParquetProblem("Parquet repeated values exceed the preview budget.")
                if col_rep_remaining <= 0:
                    col_budget_hit = True
                    break
                rows_needed = rows_wanted - len(out_rows)
                zeros_target = rows_needed if has_open_row else (rows_needed + 1)
                page_level_cap = min(num_values, col_rep_remaining)
                if rep_budget is not None:
                    page_level_cap = min(page_level_cap, rep_budget[0])
                rep_levels, pos, _ = _decode_levels_v1(
                    payload, pos, rep_enc, col.max_rep, num_values,
                    collect_limit=page_level_cap, stop_after_zeros=zeros_target,
                    rle_run_budget=rle_run_budget,
                )
                def_levels, pos, num_non_null = _decode_levels_v1(
                    payload, pos, def_enc, col.max_def, num_values,
                    collect_limit=len(rep_levels), count_eq=col.max_def, bitpack_budget=bitpack_budget,
                    rle_run_budget=rle_run_budget,
                )
                if col.max_def == 0:
                    num_non_null = num_values
                page_take, close_after_slice = _find_repeated_page_slice(
                    rep_levels, has_open_row, rows_needed,
                )
                col_rep_remaining -= len(rep_levels)
                if rep_budget is not None:
                    rep_budget[0] -= len(rep_levels)
                rep_page_capped = (not close_after_slice) and (
                    len(rep_levels) < num_values
                    or (col_rep_remaining <= 0 and vals_seen + num_values < total_vals_in_chunk)
                )
                if rep_page_capped:
                    col_budget_hit = True
                if def_levels is None:
                    needed_non_null = page_take
                else:
                    needed_non_null = sum(1 for i in range(page_take) if def_levels[i] == col.max_def)

            decoded = _decode_values(
                payload, pos, encoding, col.ptype, num_non_null,
                col.type_length, dictionary, is_v2=False, max_decode=needed_non_null,
                decoded_budget=decoded_budget, rle_run_budget=rle_run_budget,
                delta_miniblock_budget=delta_miniblock_budget, deadline=deadline,
            )

        elif page_type == PAGE_DATA_V2:
            dph2 = phdr.get(8) or {}
            num_values = dph2.get(1, 0)
            num_nulls = dph2.get(2, 0)
            encoding = dph2.get(4, ENC_PLAIN)
            def_len = dph2.get(5, 0)
            rep_len = dph2.get(6, 0)
            is_compressed = dph2.get(7, True)

            if not isinstance(num_values, int) or num_values < 0 or num_values > max_allowed_vals:
                raise ParquetProblem("Parquet page value count exceeds safe bounds.")
            if not isinstance(num_nulls, int) or num_nulls < 0 or num_nulls > num_values:
                raise ParquetProblem("Invalid DataPageV2 null count.")
            if (
                not isinstance(rep_len, int) or rep_len < 0
                or not isinstance(def_len, int) or def_len < 0
                or rep_len + def_len > len(raw)
                or not isinstance(uncomp_sz, int) or uncomp_sz < rep_len + def_len
                or uncomp_sz > MAX_DECOMPRESSED_BYTES
            ):
                raise ParquetProblem("Corrupt DataPageV2 level lengths.")

            rep_slice = raw[:rep_len]
            def_slice = raw[rep_len:rep_len + def_len]
            val_raw = raw[rep_len + def_len:]
            val_uncomp_sz = uncomp_sz - rep_len - def_len

            if budget[0] + rep_len + def_len + val_uncomp_sz > MAX_DECOMPRESSED_BYTES:
                raise ParquetProblem("Decompressed Parquet pages exceed the 64 MiB preview budget.")
            rem = MAX_DECOMPRESSED_BYTES - budget[0] - rep_len - def_len
            if is_compressed and codec != CODEC_UNCOMPRESSED:
                val_buf = _decompress_page(codec, val_raw, val_uncomp_sz, rem, deadline=deadline, zstd_seq_budget=zstd_seq_budget, zstd_block_budget=zstd_block_budget)
            else:
                if len(val_raw) != val_uncomp_sz:
                    raise ParquetProblem("DataPageV2 value payload length mismatch.")
                if len(val_raw) > rem:
                    raise ParquetProblem("Parquet page exceeds the 64 MiB preview budget.")
                val_buf = val_raw
            if len(val_buf) != val_uncomp_sz:
                raise ParquetProblem("DataPageV2 decompressed value payload length mismatch.")
            _consume_budget(len(val_buf) + rep_len + def_len)

            if col.max_rep == 0:
                rows_needed = rows_wanted - len(out_rows)
                take_n = min(num_values, rows_needed)
                rep_levels = None
                if col.max_def > 0:
                    def_levels, _, num_non_null = _decode_rle_hybrid_bounded(
                        def_slice, 0, len(def_slice), col.max_def.bit_length(), num_values,
                        collect_limit=take_n, count_eq=col.max_def, bitpack_budget=bitpack_budget,
                        rle_run_budget=rle_run_budget,
                    )
                    needed_non_null = sum(1 for d in def_levels if d == col.max_def)
                else:
                    def_levels = None
                    num_non_null = num_values
                    needed_non_null = take_n
                page_take = take_n
                close_after_slice = False
            else:
                if rep_budget is not None and rep_budget[0] <= 0:
                    raise ParquetProblem("Parquet repeated values exceed the preview budget.")
                if col_rep_remaining <= 0:
                    col_budget_hit = True
                    break
                rows_needed = rows_wanted - len(out_rows)
                zeros_target = rows_needed if has_open_row else (rows_needed + 1)
                page_level_cap = min(num_values, col_rep_remaining)
                if rep_budget is not None:
                    page_level_cap = min(page_level_cap, rep_budget[0])
                rep_levels, _, _ = _decode_rle_hybrid_bounded(
                    rep_slice, 0, len(rep_slice), col.max_rep.bit_length(), num_values,
                    collect_limit=page_level_cap, stop_after_zeros=zeros_target,
                    rle_run_budget=rle_run_budget,
                )
                if col.max_def > 0:
                    def_levels, _, num_non_null = _decode_rle_hybrid_bounded(
                        def_slice, 0, len(def_slice), col.max_def.bit_length(), num_values,
                        collect_limit=len(rep_levels), count_eq=col.max_def, bitpack_budget=bitpack_budget,
                        rle_run_budget=rle_run_budget,
                    )
                else:
                    def_levels = None
                    num_non_null = num_values
                page_take, close_after_slice = _find_repeated_page_slice(
                    rep_levels, has_open_row, rows_needed,
                )
                col_rep_remaining -= len(rep_levels)
                if rep_budget is not None:
                    rep_budget[0] -= len(rep_levels)
                rep_page_capped = (not close_after_slice) and (
                    len(rep_levels) < num_values
                    or (col_rep_remaining <= 0 and vals_seen + num_values < total_vals_in_chunk)
                )
                if rep_page_capped:
                    col_budget_hit = True
                if def_levels is None:
                    needed_non_null = page_take
                else:
                    needed_non_null = sum(1 for i in range(page_take) if def_levels[i] == col.max_def)

            decoded = _decode_values(
                val_buf, 0, encoding, col.ptype, num_non_null,
                col.type_length, dictionary, is_v2=True, max_decode=needed_non_null,
                decoded_budget=decoded_budget, rle_run_budget=rle_run_budget,
                delta_miniblock_budget=delta_miniblock_budget, deadline=deadline,
            )
        else:
            raise ParquetProblem("Unknown Parquet page type: {}.".format(page_type))

        vals_seen += num_values

        # Assemble row values
        val_iter = iter(decoded)
        if col.max_rep == 0:
            if def_levels is None:
                for raw_v in decoded:
                    if len(out_rows) >= rows_wanted:
                        break
                    if not _emit_row(_format_scalar(raw_v, col, max_cell_chars)):
                        break
            else:
                max_def = col.max_def
                for d in def_levels:
                    if len(out_rows) >= rows_wanted:
                        break
                    if d < 0 or d > max_def:
                        raise ParquetProblem("Invalid Parquet definition level.")
                    if d == max_def:
                        try:
                            raw_v = next(val_iter)
                        except StopIteration:
                            raise ParquetProblem("Truncated Parquet values stream.")
                        cell = _format_scalar(raw_v, col, max_cell_chars)
                    else:
                        cell = None
                    if not _emit_row(cell):
                        break
        else:
            rep_bounds = col.rep_boundaries
            max_rep = col.max_rep
            max_def = col.max_def
            json_cap = max_cell_chars + 1

            def _descend_rep(start_k, d_lvl):
                nonlocal rep_depth, cur_rep_json_len, cur_rep_truncated
                for k in range(start_k, max_rep):
                    if cur_rep_truncated or cur_rep_json_len > json_cap:
                        cur_rep_truncated = True
                        if k < max_rep - 1:
                            next_present, next_rep = rep_bounds[k + 1]
                            if d_lvl < next_present:
                                break
                            rep_depth = k + 2
                            if d_lvl < next_rep:
                                break
                        else:
                            if d_lvl == max_def:
                                try:
                                    next(val_iter)
                                except StopIteration:
                                    raise ParquetProblem("Truncated Parquet values stream.")
                        continue

                    parent = rep_stack[k]
                    if k < max_rep - 1:
                        next_present, next_rep = rep_bounds[k + 1]
                        if d_lvl < next_present:
                            if parent:
                                cur_rep_json_len += 2
                            parent.append(None)
                            cur_rep_json_len += 4
                            break
                        if parent:
                            cur_rep_json_len += 2
                        child = []
                        parent.append(child)
                        cur_rep_json_len += 1
                        rep_stack.append(child)
                        rep_depth = k + 2
                        if d_lvl < next_rep:
                            break
                    else:
                        if d_lvl == max_def:
                            try:
                                raw_v = next(val_iter)
                            except StopIteration:
                                raise ParquetProblem("Truncated Parquet values stream.")
                            fv = _format_scalar(raw_v, col, max_cell_chars)
                            if parent:
                                cur_rep_json_len += 2
                            parent.append(fv)
                            if fv is None:
                                cur_rep_json_len += 4
                            elif isinstance(fv, str):
                                cur_rep_json_len += len(fv) + 2
                            else:
                                cur_rep_json_len += len(str(fv))
                        else:
                            if parent:
                                cur_rep_json_len += 2
                            parent.append(None)
                            cur_rep_json_len += 4

            for idx_p in range(page_take):
                r_lvl = rep_levels[idx_p]
                d_lvl = 0 if def_levels is None else def_levels[idx_p]
                if r_lvl < 0 or r_lvl > max_rep or d_lvl < 0 or d_lvl > max_def:
                    raise ParquetProblem("Invalid Parquet repetition/definition level.")
                if r_lvl == 0:
                    if has_open_row:
                        if not _emit_row(_format_repeated_cell(cur_rep_row, max_cell_chars, force_ellipsis=cur_rep_truncated)):
                            has_open_row = False
                            cur_rep_row = None
                            rep_stack = []
                            rep_depth = 0
                            break
                        if len(out_rows) >= rows_wanted:
                            has_open_row = False
                            cur_rep_row = None
                            rep_stack = []
                            rep_depth = 0
                            break
                    has_open_row = True
                    cur_rep_truncated = False
                    cur_rep_json_len = 0
                    first_present, first_rep = rep_bounds[0]
                    if d_lvl < first_present:
                        cur_rep_row = None
                        rep_stack = []
                        rep_depth = 0
                    else:
                        cur_rep_row = []
                        rep_stack = [cur_rep_row]
                        rep_depth = 1
                        cur_rep_json_len = 1
                        if d_lvl >= first_rep:
                            _descend_rep(0, d_lvl)
                else:
                    if not has_open_row or r_lvl > rep_depth:
                        raise ParquetProblem("Invalid Parquet repetition level sequence.")
                    if d_lvl < rep_bounds[r_lvl - 1][1]:
                        raise ParquetProblem("Inconsistent Parquet repetition and definition levels.")
                    if not cur_rep_truncated:
                        del rep_stack[r_lvl:]
                        rep_depth = r_lvl
                        _descend_rep(r_lvl - 1, d_lvl)
                    else:
                        if d_lvl == max_def:
                            try:
                                next(val_iter)
                            except StopIteration:
                                raise ParquetProblem("Truncated Parquet values stream.")
                        rep_depth = max_rep

            if close_after_slice and has_open_row and not col_budget_hit and len(out_rows) < rows_wanted:
                _emit_row(_format_repeated_cell(cur_rep_row, max_cell_chars, force_ellipsis=cur_rep_truncated))
                has_open_row = False
                cur_rep_row = None
                rep_stack = []
                rep_depth = 0

    if col.max_rep > 0 and has_open_row and len(out_rows) < rows_wanted and (not col_budget_hit or not out_rows):
        _emit_row(_format_repeated_cell(cur_rep_row, max_cell_chars, force_ellipsis=(cur_rep_truncated or col_budget_hit)))

    return out_rows, col_budget_hit


def _format_repeated_cell(items, max_cell_chars, force_ellipsis=False):
    if items is None:
        return None
    s = json.dumps(items, ensure_ascii=False, allow_nan=False)
    if force_ellipsis and len(s) <= max_cell_chars:
        return s[:max(0, max_cell_chars - 1)] + "…"
    return _truncate_cell(s, max_cell_chars)


def read_parquet(
    source,
    max_rows=MAX_DB_ROWS,
    max_cols=MAX_COLS,
    max_cell_chars=MAX_CELL_CHARS,
    max_output_chars=MAX_OUTPUT_CHARS,
):
    """Read an Apache Parquet file in pure Python."""
    source_path = Path(source)
    try:
        file_size = source_path.stat().st_size
    except OSError as exc:
        raise ParquetProblem("Could not open Parquet file: {}".format(exc))
    if file_size < 12:
        raise ParquetProblem("This file is too small to be a valid Parquet file.")

    try:
        fh = source_path.open("rb")
    except OSError as exc:
        raise ParquetProblem("Could not open Parquet file: {}".format(exc))

    with fh:
        head = fh.read(4)
        if head != b"PAR1":
            raise ParquetProblem("Invalid Parquet file magic header.")
        fh.seek(file_size - 8)
        tail = fh.read(8)
        if len(tail) < 8 or tail[4:8] != b"PAR1":
            raise ParquetProblem("Invalid Parquet file magic footer.")
        footer_len = struct.unpack_from("<I", tail, 0)[0]
        if footer_len == 0 or footer_len > MAX_FOOTER_BYTES:
            raise ParquetProblem("Parquet footer metadata exceeds the 32 MiB preview limit.")
        if 4 + footer_len + 8 > file_size:
            raise ParquetProblem("Corrupt Parquet footer length.")

        fh.seek(file_size - 8 - footer_len)
        footer_bytes = fh.read(footer_len)
        if len(footer_bytes) < footer_len:
            raise ParquetProblem("Truncated Parquet footer metadata.")

        deadline = time.monotonic() + PARQUET_DEADLINE_SECS
        thrift_budget = [MAX_THRIFT_ITEMS]
        zstd_seq_budget = [MAX_ZSTD_SEQUENCES]
        zstd_block_budget = [MAX_ZSTD_BLOCKS]
        meta = _ThriftCompactReader(footer_bytes, 0, deadline=deadline, item_budget=thrift_budget).read_struct()
        schema_elems = meta.get(2) or []
        total_rows = int(meta.get(3, 0) or 0)
        row_groups = meta.get(4) or []

        all_leaves = _walk_schema(schema_elems)
        cols_truncated = len(all_leaves) > max_cols
        selected_cols = all_leaves[:max_cols]
        columns = [c.display_name for c in selected_cols]
        column_types = [c.type_label for c in selected_cols]

        if not selected_cols or not row_groups or max_rows <= 0:
            return {
                "rowGroups": len(row_groups),
                "columns": columns,
                "columnTypes": column_types,
                "rows": [],
                "totalRows": total_rows,
                "truncated": total_rows > 0 or cols_truncated,
                "colsTruncated": cols_truncated,
            }

        rows = []
        char_budget = 0
        budget_hit = False
        decomp_budget = [0]
        decoded_budget = [MAX_DECOMPRESSED_BYTES]
        rep_budget = [MAX_REPEATED_VALUES_TOTAL]
        bitpack_budget = [MAX_BITPACK_SCAN_TOTAL]
        rle_run_budget = [MAX_RLE_RUNS_TOTAL]
        dict_entry_budget = [MAX_DICT_ENTRIES_TOTAL]
        delta_miniblock_budget = [MAX_DELTA_MINIBLOCKS_TOTAL]

        for rg_i, rg in enumerate(row_groups):
            if (rg_i & 0xFF) == 0 and time.monotonic() > deadline:
                raise ParquetProblem("Parquet preview exceeded time budget.")
            if len(rows) >= max_rows or budget_hit:
                break
            rg_num_rows = int(rg.get(3, 0) or 0)
            if rg_num_rows <= 0:
                continue
            rg_chunks = rg.get(1) or []

            # Map column path tuple -> ColumnMetaData for this row group
            chunk_by_path = {}
            for ch in rg_chunks:
                cmeta = ch.get(3)
                if not isinstance(cmeta, dict):
                    continue
                raw_path = cmeta.get(3) or []
                tpath = tuple(
                    p.decode("utf-8", errors="replace") if isinstance(p, bytes) else str(p)
                    for p in raw_path
                )
                chunk_by_path[tpath] = cmeta

            take_rows = min(rg_num_rows, max_rows - len(rows))
            effective_take = take_rows
            row_char_acc = [0] * take_rows
            col_data = []
            for col in selected_cols:
                if effective_take <= 0:
                    break
                cmeta = chunk_by_path.get(col.path)
                if cmeta is None:
                    col_data.append([None] * effective_take)
                else:
                    vals, col_hit = _read_column_chunk(
                        fh,
                        file_size,
                        col,
                        cmeta,
                        effective_take,
                        decomp_budget,
                        max_cell_chars,
                        max_output_chars=max_output_chars,
                        base_chars=char_budget,
                        row_char_acc=row_char_acc,
                        has_prior_rows=bool(rows),
                        decoded_budget=decoded_budget,
                        rep_budget=rep_budget,
                        bitpack_budget=bitpack_budget,
                        rle_run_budget=rle_run_budget,
                        dict_entry_budget=dict_entry_budget,
                        delta_miniblock_budget=delta_miniblock_budget,
                        deadline=deadline,
                        thrift_budget=thrift_budget,
                        zstd_seq_budget=zstd_seq_budget,
                        zstd_block_budget=zstd_block_budget,
                    )
                    if col_hit:
                        budget_hit = True
                        effective_take = len(vals)
                        for prev_col in col_data:
                            del prev_col[effective_take:]
                        col_data.append(vals)
                        if effective_take <= 0:
                            break
                    else:
                        if len(vals) < effective_take:
                            vals.extend([None] * (effective_take - len(vals)))
                        col_data.append(vals)

            for ri in range(effective_take):
                row = [col_data[ci][ri] for ci in range(len(selected_cols))]
                row_chars = sum(len(str(v)) for v in row if v is not None)
                if rows and char_budget + row_chars > max_output_chars:
                    budget_hit = True
                    break
                char_budget += row_chars
                rows.append(row)

        return {
            "rowGroups": len(row_groups),
            "columns": columns,
            "columnTypes": column_types,
            "rows": rows,
            "totalRows": total_rows,
            "truncated": total_rows > len(rows) or budget_hit or cols_truncated,
            "colsTruncated": cols_truncated,
        }
