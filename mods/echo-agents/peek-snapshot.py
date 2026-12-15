#!/usr/bin/env python3
"""Read-only herdr-core snapshot & prewarm helper for Echo Peek Sheet.

Modes:
  observe <terminal> <cols> <rows> [idle_ms] [max_ms]
    Attaches with observe=true (never resizes or sends input), parses the initial
    24-bit ANSI/truecolor paint using the terminal's actual cols x rows from
    AttachResult, slices to the bottom visible viewport rows, and prints JSON
    with column-anchored runs [[col, spanCols, text, fg, bg, flags], ...].

  prewarm <terminal> <cols> <rows> [hold_ms]
    Attaches with observe=false at exact Peek cell dimensions so detached headless
    sub-agents (default 200x120) immediately resize and finish SIGWINCH redraw
    invisibly before live mount, then holds attachment for hold_ms so core never
    resets back to 200x120 before the live Peek popup attaches.
"""
import json, os, re, select, socket, struct, subprocess, sys, time, unicodedata

FRAME_HDR = struct.Struct("<IBI")  # channel: u32 LE, kind: u8, length: u32 LE
PLAIN_ASCII_RE = re.compile(r"[\x20-\x7e]+")
BLANK_CELL = (" ", None, None, 0)
MAX_RUN_COLS = 12
_WIDTH_CACHE = {}


def pack_frame(channel: int, kind: int, payload: bytes) -> bytes:
    return FRAME_HDR.pack(channel, kind, len(payload)) + payload


def color_256(n: int):
    if 0 <= n < 16:
        return n
    if 16 <= n <= 231:
        idx = n - 16
        r, g, b = idx // 36, (idx // 6) % 6, idx % 6
        lut = (0, 95, 135, 175, 215, 255)
        return f"#{lut[r]:02x}{lut[g]:02x}{lut[b]:02x}"
    if 232 <= n <= 255:
        v = 8 + (n - 232) * 10
        return f"#{v:02x}{v:02x}{v:02x}"
    return None


def char_width(ch: str) -> int:
    if not ch:
        return 0
    o = ord(ch)
    if o < 0x7F:
        return 1 if o >= 0x20 else 0
    w = _WIDTH_CACHE.get(ch)
    if w is not None:
        return w
    cat = unicodedata.category(ch)
    if cat in ("Mn", "Me", "Cf"):
        w = 0
    else:
        w = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    _WIDTH_CACHE[ch] = w
    return w


class AnsiScreen:
    """Fast VT100/truecolor cell-grid parser for Peek motion snapshots."""

    def __init__(self, cols: int, rows: int):
        self.cols = max(1, cols)
        self.rows = max(1, rows)
        self.r = 0
        self.c = 0
        self.saved = (0, 0)
        self.scroll_top = 0
        self.scroll_bot = self.rows - 1
        self.fg = None
        self.bg = None
        self.bold = False
        self.dim = False
        self.inverse = False
        self.wrap_pending = False
        self.grid = self._blank_grid()

    def _blank_row(self):
        return [BLANK_CELL] * self.cols

    def _blank_grid(self):
        return [[BLANK_CELL] * self.cols for _ in range(self.rows)]

    def _reset_attr(self):
        self.fg = None
        self.bg = None
        self.bold = False
        self.dim = False
        self.inverse = False

    def _cur_style(self):
        fg, bg = self.fg, self.bg
        if self.inverse:
            fg, bg = bg, fg
        flags = (1 if self.bold else 0) | (2 if self.dim else 0) | (4 if self.inverse else 0)
        return fg, bg, flags

    def _scroll_up(self, n: int = 1):
        top, bot = self.scroll_top, self.scroll_bot
        n = min(n, bot - top + 1)
        for _ in range(n):
            del self.grid[top]
            self.grid.insert(bot, self._blank_row())

    def _scroll_down(self, n: int = 1):
        top, bot = self.scroll_top, self.scroll_bot
        n = min(n, bot - top + 1)
        for _ in range(n):
            del self.grid[bot]
            self.grid.insert(top, self._blank_row())

    def _newline(self):
        self.wrap_pending = False
        if self.r == self.scroll_bot:
            self._scroll_up(1)
        elif self.r < self.rows - 1:
            self.r += 1

    def _put_ascii_chunk(self, chunk: str):
        fg, bg, flags = self._cur_style()
        cols = self.cols
        grid = self.grid
        row = grid[self.r]
        c = self.c
        wrap = self.wrap_pending
        for ch in chunk:
            if wrap:
                c = 0
                self.c = 0
                self._newline()
                row = grid[self.r]
                wrap = False
            row[c] = (ch, fg, bg, flags)
            c += 1
            if c >= cols:
                c = cols - 1
                wrap = True
        self.c = c
        self.wrap_pending = wrap

    def _put_char(self, ch: str):
        w = char_width(ch)
        if w == 0:
            return
        if self.wrap_pending:
            self.c = 0
            self._newline()
        if w == 2 and self.c == self.cols - 1:
            self.grid[self.r][self.c] = BLANK_CELL
            self.c = 0
            self._newline()
        fg, bg, flags = self._cur_style()
        self.grid[self.r][self.c] = (ch, fg, bg, flags)
        if w == 2 and self.c + 1 < self.cols:
            self.grid[self.r][self.c + 1] = ("", fg, bg, flags)
        self.c += w
        if self.c >= self.cols:
            self.c = self.cols - 1
            self.wrap_pending = True

    def _apply_sgr(self, params_str: str):
        if not params_str:
            self._reset_attr()
            return
        raw_parts = params_str.split(";")
        nums = []
        for part in raw_parts:
            if ":" in part:
                sub = [int(x) if x.isdigit() else 0 for x in part.split(":")]
                if sub and sub[0] in (38, 48):
                    if len(sub) >= 3 and sub[1] == 5:
                        nums.extend([sub[0], 5, sub[2]])
                    elif len(sub) >= 6 and sub[1] == 2:
                        nums.extend([sub[0], 2, sub[3], sub[4], sub[5]])
                    elif len(sub) >= 5 and sub[1] == 2:
                        nums.extend([sub[0], 2, sub[2], sub[3], sub[4]])
                elif sub:
                    nums.append(sub[0])
            else:
                nums.append(int(part) if part.isdigit() else 0)
        i = 0
        n = len(nums)
        while i < n:
            code = nums[i]
            if code == 0:
                self._reset_attr()
            elif code == 1:
                self.bold = True
            elif code == 2:
                self.dim = True
            elif code == 7:
                self.inverse = True
            elif code == 22:
                self.bold = False
                self.dim = False
            elif code == 27:
                self.inverse = False
            elif 30 <= code <= 37:
                self.fg = code - 30
            elif code == 39:
                self.fg = None
            elif 40 <= code <= 47:
                self.bg = code - 40
            elif code == 49:
                self.bg = None
            elif 90 <= code <= 97:
                self.fg = code - 90 + 8
            elif 100 <= code <= 107:
                self.bg = code - 100 + 8
            elif code in (38, 48):
                is_fg = code == 38
                if i + 2 < n and nums[i + 1] == 5:
                    col = color_256(nums[i + 2])
                    if is_fg:
                        self.fg = col
                    else:
                        self.bg = col
                    i += 2
                elif i + 4 < n and nums[i + 1] == 2:
                    r, g, b = nums[i + 2] & 255, nums[i + 3] & 255, nums[i + 4] & 255
                    col = f"#{r:02x}{g:02x}{b:02x}"
                    if is_fg:
                        self.fg = col
                    else:
                        self.bg = col
                    i += 4
            i += 1

    def _apply_csi(self, body: str, final: str):
        if body.startswith("?") or body.startswith(">") or body.startswith("="):
            if body.startswith("?") and final in ("h", "l"):
                modes = body[1:].split(";")
                if any(m in ("1049", "1047", "47") for m in modes):
                    self.grid = self._blank_grid()
                    self.r = 0
                    self.c = 0
                    self.wrap_pending = False
            return
        if body.startswith("!"):
            if final == "p":
                self._reset_attr()
                self.scroll_top = 0
                self.scroll_bot = self.rows - 1
            return
        if final == "m":
            self._apply_sgr(body)
            return
        parts = [int(p) if p.isdigit() else 0 for p in body.split(";")] if body else []
        p1 = parts[0] if parts else 0
        p2 = parts[1] if len(parts) > 1 else 0
        if final in ("H", "f"):
            self.r = max(0, min(self.rows - 1, (p1 or 1) - 1))
            self.c = max(0, min(self.cols - 1, (p2 or 1) - 1))
            self.wrap_pending = False
        elif final == "A":
            self.r = max(0, self.r - (p1 or 1))
            self.wrap_pending = False
        elif final in ("B", "e"):
            self.r = min(self.rows - 1, self.r + (p1 or 1))
            self.wrap_pending = False
        elif final in ("C", "a"):
            self.c = min(self.cols - 1, self.c + (p1 or 1))
            self.wrap_pending = False
        elif final == "D":
            self.c = max(0, self.c - (p1 or 1))
            self.wrap_pending = False
        elif final == "E":
            self.r = min(self.rows - 1, self.r + (p1 or 1))
            self.c = 0
            self.wrap_pending = False
        elif final == "F":
            self.r = max(0, self.r - (p1 or 1))
            self.c = 0
            self.wrap_pending = False
        elif final in ("G", "`"):
            self.c = max(0, min(self.cols - 1, (p1 or 1) - 1))
            self.wrap_pending = False
        elif final == "d":
            self.r = max(0, min(self.rows - 1, (p1 or 1) - 1))
            self.wrap_pending = False
        elif final == "J":
            if p1 in (2, 3):
                self.grid = self._blank_grid()
            elif p1 == 0:
                row = self.grid[self.r]
                row[self.c :] = [BLANK_CELL] * (self.cols - self.c)
                for r in range(self.r + 1, self.rows):
                    self.grid[r] = self._blank_row()
            elif p1 == 1:
                for r in range(0, self.r):
                    self.grid[r] = self._blank_row()
                row = self.grid[self.r]
                row[: self.c + 1] = [BLANK_CELL] * (self.c + 1)
        elif final == "K":
            row = self.grid[self.r]
            if p1 == 0:
                row[self.c :] = [BLANK_CELL] * (self.cols - self.c)
            elif p1 == 1:
                row[: self.c + 1] = [BLANK_CELL] * (self.c + 1)
            elif p1 == 2:
                self.grid[self.r] = self._blank_row()
        elif final == "X":
            cnt = min(p1 or 1, self.cols - self.c)
            self.grid[self.r][self.c : self.c + cnt] = [BLANK_CELL] * cnt
        elif final == "L":
            cnt = min(p1 or 1, self.scroll_bot - self.r + 1)
            for _ in range(cnt):
                del self.grid[self.scroll_bot]
                self.grid.insert(self.r, self._blank_row())
        elif final == "M":
            cnt = min(p1 or 1, self.scroll_bot - self.r + 1)
            for _ in range(cnt):
                del self.grid[self.r]
                self.grid.insert(self.scroll_bot, self._blank_row())
        elif final == "S":
            self._scroll_up(p1 or 1)
        elif final == "T":
            self._scroll_down(p1 or 1)
        elif final == "r":
            top = (p1 or 1) - 1
            bot = (p2 or self.rows) - 1
            if 0 <= top < bot < self.rows:
                self.scroll_top, self.scroll_bot = top, bot
            else:
                self.scroll_top, self.scroll_bot = 0, self.rows - 1
            self.r, self.c = 0, 0
            self.wrap_pending = False
        elif final == "s":
            self.saved = (self.r, self.c)
        elif final == "u":
            self.r, self.c = self.saved
            self.wrap_pending = False

    def feed(self, text: str):
        i = 0
        n = len(text)
        ascii_match = PLAIN_ASCII_RE.match
        while i < n:
            m = ascii_match(text, i)
            if m is not None:
                self._put_ascii_chunk(m.group(0))
                i = m.end()
                continue
            ch = text[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    break
                nxt = text[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n and not ("@" <= text[j] <= "~"):
                        j += 1
                    if j < n:
                        self._apply_csi(text[i + 2 : j], text[j])
                        i = j + 1
                    else:
                        break
                elif nxt == "]":
                    j = i + 2
                    while j < n:
                        if text[j] == "\x07":
                            j += 1
                            break
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            j += 2
                            break
                        j += 1
                    i = j
                elif nxt in ("P", "_", "^", "X"):
                    j = i + 2
                    while j < n:
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            j += 2
                            break
                        j += 1
                    i = j
                elif nxt == "7":
                    self.saved = (self.r, self.c)
                    i += 2
                elif nxt == "8":
                    self.r, self.c = self.saved
                    self.wrap_pending = False
                    i += 2
                elif nxt == "M":
                    if self.r == self.scroll_top:
                        self._scroll_down(1)
                    elif self.r > 0:
                        self.r -= 1
                    i += 2
                elif nxt == "D":
                    self._newline()
                    i += 2
                elif nxt == "E":
                    self.c = 0
                    self._newline()
                    i += 2
                elif nxt == "c":
                    self._reset_attr()
                    self.grid = self._blank_grid()
                    self.r = self.c = 0
                    i += 2
                elif nxt in ("(", ")", "*", "+"):
                    i += 3
                else:
                    i += 2
            elif ch == "\r":
                self.c = 0
                self.wrap_pending = False
                i += 1
            elif ch in ("\n", "\x0b", "\x0c"):
                self._newline()
                i += 1
            elif ch == "\b":
                if self.c > 0:
                    self.c -= 1
                self.wrap_pending = False
                i += 1
            elif ch == "\t":
                nxt_tab = ((self.c // 8) + 1) * 8
                self.c = min(self.cols - 1, nxt_tab)
                self.wrap_pending = False
                i += 1
            elif ord(ch) < 0x20 or ch == "\x7f":
                i += 1
            else:
                self._put_char(ch)
                i += 1

    def to_runs(self, max_cols: int | None = None):
        """Emit column-anchored runs: [col, spanCols, text, fg, bg, flags].

        Anchoring every <=12-column chunk, multi-space gap, wide glyph (CJK/emoji),
        and symbol-to-ASCII transition keeps every column locked to Ghostty's exact
        cell grid (<0.5px max drift across 135 columns).
        """
        out = []
        limit = self.cols if max_cols is None else min(self.cols, max_cols)
        for row in self.grid:
            end = limit
            while end > 0:
                ch, fg, bg, flags = row[end - 1]
                if ch == " " and bg is None and (flags & 4) == 0:
                    end -= 1
                else:
                    break
            runs = []
            col = 0
            while col < end:
                ch, fg, bg, flags = row[col]
                if ch == "":
                    col += 1
                    continue
                has_bg = (bg is not None) or ((flags & 4) != 0)
                if not has_bg and ch == " ":
                    col += 1
                    continue
                # Isolated wide char (2 cells, e.g. CJK/emoji) gets its own cell-anchored run.
                is_wide = (col + 1 < self.cols) and (row[col + 1][0] == "")
                if is_wide:
                    runs.append([col, 2, ch, fg, bg, flags])
                    col += 2
                    continue
                style = (fg, bg, flags)
                start_col = col
                chars = []
                span = 0
                prev_non_ascii = ord(ch) > 0x7E
                while col < end and span < MAX_RUN_COLS:
                    c_ch, c_fg, c_bg, c_flags = row[col]
                    if c_ch == "":
                        col += 1
                        continue
                    if (c_fg, c_bg, c_flags) != style:
                        break
                    c_wide = (col + 1 < self.cols) and (row[col + 1][0] == "")
                    if c_wide:
                        break
                    # Break on >=2 consecutive plain spaces so right-aligned columns re-anchor cleanly.
                    if not has_bg and c_ch == " ":
                        if col + 1 >= end or (row[col + 1][0] == " " and row[col + 1][2] is None and (row[col + 1][3] & 4) == 0):
                            break
                    cur_non_ascii = ord(c_ch) > 0x7E
                    # Re-anchor right after symbols/glyphs (e.g. •, ←, ✓, ⏺) before ASCII text,
                    # while keeping repeated box-drawing rules (────) grouped into 12-col chunks.
                    if chars and prev_non_ascii and not cur_non_ascii:
                        break
                    if chars and not prev_non_ascii and cur_non_ascii:
                        break
                    chars.append(c_ch)
                    span += 1
                    col += 1
                    prev_non_ascii = cur_non_ascii
                if chars:
                    text = "".join(chars)
                    if not has_bg:
                        trimmed = text.rstrip(" ")
                        if trimmed:
                            runs.append([start_col, len(trimmed), trimmed, fg, bg, flags])
                    else:
                        runs.append([start_col, span, text, fg, bg, flags])
            out.append(runs)
        return out


class FramedConn:
    """Direct Unix socket connection to herdr-core with hc connect subprocess fallback."""

    def __init__(self, addr: str, cols: int, rows: int, observe: bool):
        self.sock = None
        self.proc = None
        self.buf = bytearray()
        if not self._try_unix_socket(addr, cols, rows, observe):
            self._open_hc_subprocess(addr, cols, rows, observe)

    def _try_unix_socket(self, addr: str, cols: int, rows: int, observe: bool) -> bool:
        sock_path = os.environ.get("HC_SOCKET") or os.path.expanduser("~/.local/state/herdr-core/default/default.sock")
        if not sock_path or not os.path.exists(sock_path):
            return False
        s = None
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(0.4)
            s.connect(sock_path)
            hello = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"framed": True, "generation": 1}}) + "\n"
            s.sendall(hello.encode())
            hbuf = bytearray()
            while b"\n" not in hbuf:
                chunk = s.recv(4096)
                if not chunk:
                    raise RuntimeError("socket closed before hello")
                hbuf.extend(chunk)
            nl = hbuf.index(b"\n")
            self.buf.extend(hbuf[nl + 1 :])
            req = json.dumps({
                "jsonrpc": "2.0", "id": 2, "method": "terminal.attach",
                "params": {"terminal": addr, "cols": cols, "rows": rows, "observe": observe},
            }).encode()
            s.sendall(pack_frame(0, 0, req))
            s.setblocking(False)
            self.sock = s
            return True
        except Exception:
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass
            self.buf.clear()
            return False

    def _open_hc_subprocess(self, addr: str, cols: int, rows: int, observe: bool):
        env = os.environ.copy()
        for k in ("HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SESSION"):
            env.pop(k, None)
        proc = subprocess.Popen(
            ["hc", "connect"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env,
        )
        hello = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"framed": True, "generation": 1}}) + "\n"
        proc.stdin.write(hello.encode())
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            proc.terminate()
            raise RuntimeError("hc connect closed before hello")
        req = json.dumps({
            "jsonrpc": "2.0", "id": 2, "method": "terminal.attach",
            "params": {"terminal": addr, "cols": cols, "rows": rows, "observe": observe},
        }).encode()
        proc.stdin.write(pack_frame(0, 0, req))
        proc.stdin.flush()
        self.proc = proc

    def fileno(self) -> int:
        return self.sock.fileno() if self.sock is not None else self.proc.stdout.fileno()

    def read_some(self) -> bytes:
        if self.sock is not None:
            try:
                return self.sock.recv(65536)
            except BlockingIOError:
                return b""
        return os.read(self.proc.stdout.fileno(), 65536)

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None
        if self.proc is not None:
            try:
                self.proc.stdin.close()
            except Exception:
                pass
            self.proc.terminate()
            try:
                self.proc.wait(timeout=0.5)
            except Exception:
                self.proc.kill()
            self.proc = None


def run_observe(addr: str, cols: int, rows: int, idle_ms: int, max_ms: int):
    t0 = time.monotonic()
    conn = FramedConn(addr, cols, rows, observe=True)
    fd = conn.fileno()
    buf = conn.buf
    stream_ch = None
    actual_cols = cols
    actual_rows = rows
    data_chunks = []
    last_data_at = None
    deadline = t0 + max_ms / 1000.0

    def drain_buf():
        nonlocal stream_ch, actual_cols, actual_rows, last_data_at
        while len(buf) >= FRAME_HDR.size:
            ch, kind, length = FRAME_HDR.unpack_from(buf, 0)
            if len(buf) < FRAME_HDR.size + length:
                break
            payload = bytes(buf[FRAME_HDR.size : FRAME_HDR.size + length])
            del buf[: FRAME_HDR.size + length]
            if ch == 0 and kind == 0:
                try:
                    msg = json.loads(payload.decode("utf-8", errors="replace"))
                    if msg.get("id") == 2 and "result" in msg:
                        res = msg["result"]
                        stream_ch = res.get("channel")
                        term = res.get("terminal") or {}
                        if isinstance(term.get("cols"), int) and term["cols"] > 0:
                            actual_cols = term["cols"]
                        if isinstance(term.get("rows"), int) and term["rows"] > 0:
                            actual_rows = term["rows"]
                except Exception:
                    pass
            elif stream_ch is not None and ch == stream_ch and kind == 0:
                data_chunks.append(payload)
                last_data_at = time.monotonic()

    try:
        drain_buf()
        while True:
            now = time.monotonic()
            if now >= deadline:
                break
            if last_data_at is not None and (now - last_data_at) * 1000.0 >= idle_ms:
                break
            wait = min(0.004, deadline - now)
            r, _, _ = select.select([fd], [], [], max(0.001, wait))
            if r:
                chunk = conn.read_some()
                if not chunk:
                    break
                buf.extend(chunk)
                drain_buf()
    finally:
        conn.close()

    raw = b"".join(data_chunks).decode("utf-8", errors="replace")
    scr = AnsiScreen(actual_cols, actual_rows)
    scr.feed(raw)
    all_runs = scr.to_runs(max_cols=cols)
    if len(all_runs) > rows:
        last_nonempty = -1
        for idx in range(len(all_runs) - 1, -1, -1):
            if all_runs[idx]:
                last_nonempty = idx
                break
        if last_nonempty >= 0:
            start = max(0, last_nonempty - rows + 1)
            all_runs = all_runs[start : start + rows]
        else:
            all_runs = all_runs[-rows:]
    elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
    sys.stdout.write(json.dumps({
        "ok": True,
        "ms": elapsed_ms,
        "actualCols": actual_cols,
        "actualRows": actual_rows,
        "cols": cols,
        "rows": all_runs,
        "bytes": len(raw),
    }))


def run_prewarm(addr: str, cols: int, rows: int, hold_ms: int):
    t0 = time.monotonic()
    conn = FramedConn(addr, cols, rows, observe=False)
    fd = conn.fileno()
    deadline = t0 + hold_ms / 1000.0
    try:
        while time.monotonic() < deadline:
            rem = deadline - time.monotonic()
            r, _, _ = select.select([fd], [], [], min(0.025, max(0.001, rem)))
            if r:
                chunk = conn.read_some()
                if not chunk:
                    break
    finally:
        conn.close()
    sys.stdout.write(json.dumps({"ok": True, "ms": round((time.monotonic() - t0) * 1000.0, 1)}))


def main():
    if len(sys.argv) < 5:
        sys.stderr.write("usage: peek-snapshot.py <observe|prewarm> <addr> <cols> <rows> [arg1] [arg2]\n")
        sys.exit(2)
    mode = sys.argv[1]
    addr = sys.argv[2]
    cols = int(sys.argv[3])
    rows = int(sys.argv[4])
    if mode == "observe":
        idle_ms = int(sys.argv[5]) if len(sys.argv) > 5 else 4
        max_ms = int(sys.argv[6]) if len(sys.argv) > 6 else 55
        run_observe(addr, cols, rows, idle_ms, max_ms)
    elif mode == "prewarm":
        hold_ms = int(sys.argv[5]) if len(sys.argv) > 5 else 480
        run_prewarm(addr, cols, rows, hold_ms)
    else:
        sys.exit(2)


if __name__ == "__main__":
    main()
