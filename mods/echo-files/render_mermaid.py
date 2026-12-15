#!/usr/bin/env python3
"""Render one local Mermaid fence to a PNG with the mmdr binary.

Usage:
    python3 -B render_mermaid.py <absolute-local-md-path> <startLine> <endLine>
        <fingerprint> <theme>
        -> {"asset", "width", "height"} — width/height are the diagram's
           logical display size in px; the PNG itself is a denser raster
           (up to 2x, each side bounded) for sharpness on retina screens.

The fence lines are re-read from the file here and their own fingerprint is
recomputed, so a document edited while this job was queued cannot present a
different diagram under the earlier block's index. Any other outcome is a
nonzero exit with a short human-readable line on stderr; the renderer's own
output never reaches the caller.
"""
import json
import math
import os
import re
import stat
import struct
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

CACHE = Path(__file__).resolve().parents[2] / "cache" / "echo-files"
MAX_DOC = 4 * 1024 * 1024
MAX_SOURCE = 32 * 1024
MAX_LINES = 512
MAX_SIDE = 2048
TIMEOUT = 6
# Trusted lookup only — never a directory derived from the document or cwd.
MMDR_DIRS = (os.path.expanduser("~/.local/bin"), "/opt/homebrew/bin", "/usr/local/bin")
THEMES = {"dark", "modern"}
OPEN_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
CLOSE_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})\s*$")
# mmdr renders locally with no callbacks, so the only concern left is a
# construct that could reach another file or resource: includes/imports,
# file:// references, and externally sourced images are refused before the
# source ever leaves this process.
EXTERNAL = re.compile(
    r"^\s*(?:include|import)\b"  # include/import directives
    r"|file://"  # local file references
    r"|<img\b|<image\b"  # embedded HTML/SVG images
    r"|\bimg\s*:"  # mermaid img: shapes
    r"|\bimage\s*[:(]",  # image()/image: resource references
    re.I | re.M,
)


class MermaidProblem(Exception):
    """A fixed, user-safe failure line."""


def find_tool(name):
    """The known directories first, then absolute PATH entries only — a
    relative or empty PATH entry would resolve against the process cwd,
    which the document can influence."""
    for directory in MMDR_DIRS:
        candidate = Path(directory) / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry or not os.path.isabs(entry):
            continue
        candidate = Path(entry) / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def mmdr():
    return find_tool("mmdr")


def fnv1a(text):
    """FNV-1a over UTF-16 code units, matching the JavaScript caller."""
    h = 2166136261
    data = text.encode("utf-16-le", "surrogatepass")
    for i in range(0, len(data), 2):
        h = ((h ^ (data[i] | (data[i + 1] << 8))) * 16777619) & 0xFFFFFFFF
    return format(h, "x")


def read_lines(source):
    """A bounded read of a regular local file — a FIFO or device is refused
    rather than allowed to block the worker."""
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NONBLOCK)
    except OSError:
        raise MermaidProblem("This file can't be read.")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise MermaidProblem("This file can't be previewed here.")
        if st.st_size > MAX_DOC:
            raise MermaidProblem("This file exceeds the 4 MiB preview limit.")
        chunks = []
        left = st.st_size
        while left > 0:
            chunk = os.read(fd, min(left, 1 << 20))
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
    finally:
        os.close(fd)
    try:
        return b"".join(chunks).decode("utf-8").split("\n")
    except UnicodeDecodeError:
        raise MermaidProblem("This file isn't valid UTF-8 text.")


def fence_source(path, start, end, expected_fingerprint):
    """The exact interior the caller saw, proven by its fingerprint."""
    if path.suffix.lower() not in (".md", ".markdown"):
        raise MermaidProblem("Only local Markdown files can hold diagram previews.")
    lines = read_lines(path)
    if not (0 <= start < end < len(lines)):
        raise MermaidProblem("This file changed while the diagram was queued.")
    opening = OPEN_FENCE.match(lines[start])
    closing = CLOSE_FENCE.match(lines[end])
    if not opening or not closing:
        raise MermaidProblem("This file changed while the diagram was queued.")
    info = opening.group(2).strip().split()
    if not info or info[0].lower() != "mermaid":
        raise MermaidProblem("This file changed while the diagram was queued.")
    marker, closer = opening.group(1), closing.group(1)
    if closer[0] != marker[0] or len(closer) < len(marker):
        raise MermaidProblem("This file changed while the diagram was queued.")
    interior = [line[:-1] if line.endswith("\r") else line for line in lines[start + 1 : end]]
    source = "\n".join(interior)
    if fnv1a(source) != expected_fingerprint:
        raise MermaidProblem("This file changed while the diagram was queued.")
    return source


def run_mmdr(binary, args, source_bytes, label):
    try:
        proc = subprocess.run(
            [binary, *args],
            input=source_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=TIMEOUT,
            cwd=CACHE,
            env={**os.environ, "LC_ALL": "C"},
        )
    except subprocess.TimeoutExpired:
        raise MermaidProblem(f"Rendering this diagram took too long.")
    except OSError:
        raise MermaidProblem(MMDR_MISSING)
    if proc.returncode != 0:
        raise MermaidProblem(f"This diagram {label}.")
    return proc.stdout


# --- Graphviz branch: flat, labelled state-transition charts only ---------
#
# mmdr crowds the edge captions of a labelled state chart onto the nodes.
# A local `dot` (Graphviz) lays the same chart out with room reserved for
# real labels — but only when the whole source is provably a flat list of
# plain transitions. Anything richer (aliases, nested states, notes,
# styling, other diagram types) falls through to mmdr unchanged, so dot
# stays an optional extra, never a requirement.
STATE_EDGE = re.compile(
    r"([A-Za-z_][A-Za-z0-9_]*|\[\*\])\s*-->\s*([A-Za-z_][A-Za-z0-9_]*|\[\*\])(?:\s*:\s*(.+))?"
)
STATE_DIRECTION = re.compile(r"direction\s+(TB|TD|BT|LR|RL)")
# Markup, directives, statement separators, style constructs or comments
# inside a label all decline: mmdr is the better renderer for them.
STATE_LABEL_BAD = re.compile(r"%%|:::|[;<>]")
MAX_DOT_STATES = 128
MAX_DOT_EDGES = 256
DOT_THEMES = {
    "dark": {
        "bg": "#27292d", "fill": "#31353b", "border": "#8b9bae", "text": "#f2f2f7",
        "edge": "#bac5d4", "edge_text": "#e1e8f0", "start": "#dae4ef",
    },
    "modern": {
        "bg": "#f8fafc", "fill": "#ffffff", "border": "#65768a", "text": "#202a36",
        "edge": "#526477", "edge_text": "#263442", "start": "#425467",
    },
}


def dot_quote(text):
    """A JSON string is a safe DOT double-quoted string: backslashes, quotes
    and control characters are escaped, and a real newline becomes the `\\n`
    DOT line-break escape."""
    return json.dumps(text, ensure_ascii=False)


def flat_state_dot(source, theme):
    """DOT bytes for a flat, labelled state-transition chart, else None.

    Accepted: one `stateDiagram[-v2]` header, at most one `direction` line,
    and only `A --> B` or `A --> B: label` transitions (`[*]` allowed as a
    start source or a finish target), with at least one real label. User
    state names become generated node ids; the `[*]` pseudo-states are kept
    distinct and always constrain their edges forward.
    """
    body = []
    for raw in source.split("\n"):
        line = raw.strip()
        if not line:
            continue
        if line.startswith("%%"):
            if line.startswith("%%{"):
                return None  # directives are richer than this branch
            continue  # a whole-line ordinary comment is skipped
        body.append(line)
    if not body or body[0] not in ("stateDiagram", "stateDiagram-v2"):
        return None
    rankdir, seen_direction = "TB", False
    edges = []
    for line in body[1:]:
        direction = STATE_DIRECTION.fullmatch(line)
        if direction:
            if seen_direction:
                return None
            seen_direction = True
            rankdir = {"TD": "TB"}.get(direction.group(1), direction.group(1))
            continue
        edge = STATE_EDGE.fullmatch(line)
        if not edge:
            return None
        src, dst, label = edge.group(1), edge.group(2), edge.group(3)
        if src == "[*]" and dst == "[*]":
            return None
        if label is not None:
            label = label.strip()
            if not label or STATE_LABEL_BAD.search(label):
                return None
        edges.append((src, dst, label))
    if not edges or len(edges) > MAX_DOT_EDGES:
        return None
    if not any(label for _, _, label in edges):
        return None  # unlabelled charts keep mmdr's denser layout

    # Node ids follow first appearance in the source, so an edge whose target
    # was first seen before (or at) its source points backwards in rank and is
    # kept but freed from rank constraints — Graphviz still draws it.
    order, emitted, count = {}, {}, 0

    def place(key):
        nonlocal count
        if key not in order:
            order[key] = len(order)
            if key.startswith("*"):
                emitted[key] = f"n{key[1:]}"  # *start -> nstart, *end -> nend
            else:
                emitted[key] = f"n{count}"
                count += 1
        return order[key]

    parsed = []
    for src, dst, label in edges:
        s = "*start" if src == "[*]" else src
        d = "*end" if dst == "[*]" else dst
        place(s)
        place(d)
        parsed.append((s, d, label))
    if len(order) > MAX_DOT_STATES:
        return None

    def forward(s, d):
        return s == "*start" or d == "*end" or order[d] > order[s]

    p = DOT_THEMES[theme]
    out = [
        "digraph {",
        f'graph [rankdir={rankdir}, nodesep=0.48, ranksep=0.58, pad=0.16, bgcolor="{p["bg"]}", dpi=192, size="10.5,10.5"];',
        f'node [shape=box, style="rounded,filled", fillcolor="{p["fill"]}", color="{p["border"]}", fontcolor="{p["text"]}", fontname="Helvetica Neue", fontsize=13, margin="0.16,0.09"];',
        f'edge [color="{p["edge"]}", fontcolor="{p["edge_text"]}", arrowsize=0.7, fontname="Helvetica Neue", fontsize=11];',
    ]
    # Declarations sort by state name — a deterministic order that keeps the
    # layout's arcs clear of label space; edges keep their source order.
    for key in sorted(k for k in order if not k.startswith("*")):
        out.append(f"{emitted[key]} [label={dot_quote(key)}];")
    if "*start" in order:
        out.append(f'{emitted["*start"]} [shape=circle,width=0.12,height=0.12,fixedsize=true,fillcolor="{p["start"]}",label=""];')
    if "*end" in order:
        out.append(f'{emitted["*end"]} [shape=doublecircle,width=0.12,height=0.12,fixedsize=true,fillcolor="{p["start"]}",label=""];')
    for s, d, label in parsed:
        attrs = "" if forward(s, d) else "constraint=false, "
        if label:
            attrs += f"label={dot_quote(textwrap.fill(label, width=23, break_long_words=False, break_on_hyphens=False))}"
        edge_line = f"{emitted[s]} -> {emitted[d]}"
        out.append(f"{edge_line} [{attrs.rstrip(', ')}];" if attrs else f"{edge_line};")
    out.append("}")
    return "\n".join(out).encode("utf-8")


def png_dimensions(tmp):
    """A real, bounded PNG's pixel size, or None — the one check both
    renderers run before anything reaches the caller."""
    with tmp.open("rb") as f:
        head = f.read(24)
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        return None
    png_w, png_h = struct.unpack(">II", head[16:24])
    if not (0 < png_w <= MAX_SIDE and 0 < png_h <= MAX_SIDE):
        return None
    return png_w, png_h


def unchanged(path, start, end, expected_fingerprint, source):
    """The file's own lines again: a late edit loses even to a finished PNG."""
    if fence_source(path, start, end, expected_fingerprint) != source:
        raise MermaidProblem("This file changed while the diagram was rendered.")


def render_dot(binary, dot_bytes, path, start, end, expected_fingerprint, source):
    """A best-effort Graphviz raster — None sends the caller back to mmdr,
    while a late edit fails exactly like the mmdr path. At 192 dpi against
    96 CSS px the logical size is half the raster's."""
    CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="mermaid-", suffix=".png", dir=CACHE)
    os.close(fd)
    tmp = Path(name)
    ok = False
    try:
        try:
            run_mmdr(binary, ["-Tpng", "-o", str(tmp)], dot_bytes, "could not be laid out")
        except MermaidProblem:
            return None  # dot is optional: its failure is mmdr's job
        dims = png_dimensions(tmp)
        if dims is None:
            return None
        unchanged(path, start, end, expected_fingerprint, source)
        ok = True
        return {
            "asset": f"cache/echo-files/{tmp.name}",
            "width": max(1, round(dims[0] / 2)),
            "height": max(1, round(dims[1] / 2)),
        }
    except MermaidProblem:
        raise
    except Exception:
        return None
    finally:
        if not ok:
            try:
                tmp.unlink()
            except OSError:
                pass


def render(path, start, end, expected_fingerprint, theme):
    source = fence_source(path, start, end, expected_fingerprint)
    source_bytes = source.encode("utf-8")
    if not source.strip():
        raise MermaidProblem("This diagram is empty.")
    if len(source_bytes) > MAX_SOURCE:
        raise MermaidProblem("This diagram exceeds the 32 KiB preview limit.")
    if source.count("\n") + 1 > MAX_LINES:
        raise MermaidProblem("This diagram exceeds the 512-line preview limit.")
    if "\x00" in source:
        raise MermaidProblem("This diagram can't be previewed here.")
    if EXTERNAL.search(source):
        raise MermaidProblem("This diagram references an external resource, which isn't previewed.")

    # A flat labelled state chart gets Graphviz's roomier layout when a local
    # `dot` exists; every other source, or a missing/failing dot, uses mmdr.
    dot = flat_state_dot(source, theme)
    if dot is not None:
        tool = find_tool("dot")
        if tool is not None:
            result = render_dot(tool, dot, path, start, end, expected_fingerprint, source)
            if result is not None:
                return result

    binary = mmdr()
    if binary is None:
        raise MermaidProblem(MMDR_MISSING)
    CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)

    out = run_mmdr(binary, ["-i", "-", "--size", "-t", theme], source_bytes, "can't be measured")
    try:
        natural = json.loads(out.decode("utf-8", "replace"))
        width, height = float(natural["width"]), float(natural["height"])
    except (ValueError, TypeError, KeyError):
        raise MermaidProblem("This diagram could not be measured.")
    if not (math.isfinite(width) and math.isfinite(height) and 0 < width and 0 < height):
        raise MermaidProblem("This diagram could not be measured.")
    # One proportional fit: independent side clamps would squash the ratio.
    fit = min(1.0, MAX_SIDE / max(width, height))
    width, height = max(1, round(width * fit)), max(1, round(height * fit))

    # Render up to 2x the logical size for a sharp raster, each side capped.
    scale = min(2.0, MAX_SIDE / max(width, height))
    raster_w, raster_h = max(1, round(width * scale)), max(1, round(height * scale))

    fd, name = tempfile.mkstemp(prefix="mermaid-", suffix=".png", dir=CACHE)
    os.close(fd)  # mmdr writes the named file itself
    tmp = Path(name)
    try:
        run_mmdr(
            binary,
            ["-i", "-", "-e", "png", "-o", str(tmp), "-w", str(raster_w), "-H", str(raster_h), "-t", theme],
            source_bytes,
            "could not be rendered",
        )
        # A real, bounded PNG before anything reaches the caller.
        if png_dimensions(tmp) is None:
            raise MermaidProblem("This diagram could not be rendered.")
        unchanged(path, start, end, expected_fingerprint, source)
        return {
            "asset": f"cache/echo-files/{tmp.name}",
            "width": width,
            "height": height,
        }
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


MMDR_MISSING = (
    "Diagram previews need the mmdr renderer (mermaid-rs-renderer 0.3.1). "
    "Install it under ~/.local/bin, then reopen the file."
)


def main(argv):
    args = argv[1:]
    if len(args) != 5:
        print("render_mermaid.py: expected <md-path> <startLine> <endLine> <fingerprint> <theme>", file=sys.stderr)
        return 1
    try:
        start, end = int(args[1]), int(args[2])
    except ValueError:
        print("This diagram reference is invalid.", file=sys.stderr)
        return 1
    if args[4] not in THEMES:
        print("This diagram theme is unsupported.", file=sys.stderr)
        return 1
    try:
        print(json.dumps(render(Path(args[0]), start, end, args[3], args[4])))
        return 0
    except MermaidProblem as problem:
        print(str(problem), file=sys.stderr)
        return 1
    except Exception:
        print("This diagram could not be rendered.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
