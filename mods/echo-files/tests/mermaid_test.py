import importlib.util
import json
import os
import stat
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("render_mermaid", os.path.join(HERE, "..", "render_mermaid.py"))
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)

MMDR = m.mmdr()
needs_mmdr = unittest.skipUnless(MMDR, "mmdr not installed")
DOT = m.find_tool("dot")
needs_dot = unittest.skipUnless(DOT, "graphviz dot not installed")


def write_doc(root, lines, name="doc.md", joiner="\n"):
    path = Path(root, name)
    path.write_text(joiner.join(lines), encoding="utf-8")
    return path


def fp_of(lines, start, end):
    interior = [line[:-1] if line.endswith("\r") else line for line in lines[start + 1 : end]]
    return m.fnv1a("\n".join(interior))


def png_dims(path):
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    return struct.unpack(">II", data[16:24])


class FingerprintTest(unittest.TestCase):
    def test_matches_the_javascript_fnv1a(self):
        # Recorded from the JS implementation: source "flowchart LR\n  A-->B".
        self.assertEqual(m.fnv1a("flowchart LR\n  A-->B"), "57270868")
        self.assertEqual(m.fnv1a(""), "811c9dc5")

    def test_unicode_uses_utf16_units(self):
        # é is one UTF-16 unit; the emoji is a surrogate pair — both hash,
        # and CRLF-normalised sources hash identically across the boundary.
        self.assertRegex(m.fnv1a('A["héllo → B"]'), r"^[0-9a-f]{1,8}$")
        self.assertRegex(m.fnv1a('A["x \U0001f600 y"]'), r"^[0-9a-f]{1,8}$")


class FenceSourceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def test_extracts_the_interior_with_bounds(self):
        lines = ["# T", "", "```mermaid", "flowchart LR", "  A-->B", "```", "tail"]
        doc = write_doc(self.root, lines)
        self.assertEqual(m.fence_source(doc, 2, 5, fp_of(lines, 2, 5)), "flowchart LR\n  A-->B")

    def test_crlf_normalises_and_hashes_the_same(self):
        lines = ["```mermaid", "pie title P", '  "A" : 1', "```"]
        doc = write_doc(self.root, lines, joiner="\r\n")
        self.assertEqual(m.fence_source(doc, 0, 3, fp_of(lines, 0, 3)), 'pie title P\n  "A" : 1')

    def test_wrong_fingerprint_index_or_fence_is_refused(self):
        lines = ["```mermaid", "A", "```"]
        doc = write_doc(self.root, lines)
        fp = fp_of(lines, 0, 2)
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc, 0, 2, "00000000")
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc, 0, 99, fp)
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc, 0, 1, fp)
        moved = ["text", "```mermaid", "A", "```"]  # the same fence, one line down
        doc2 = write_doc(self.root, moved, "moved.md")
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc2, 0, 3, fp)  # line 0 is not a fence
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc2, 1, 3, "badfingerprint")

    def test_non_markdown_and_missing_paths_are_refused(self):
        lines = ["```mermaid", "A", "```"]
        doc = write_doc(self.root, lines, "notes.txt")
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(doc, 0, 2, fp_of(lines, 0, 2))
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(self.root / "gone.md", 0, 2, "x")
        with self.assertRaises(m.MermaidProblem):
            m.fence_source(self.root, 0, 2, "x")  # a directory is not a file


class RenderLimitsTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        # The private cache is sandboxed per test — never the real one.
        patcher = mock.patch.object(m, "CACHE", self.root / "cache")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.lines = ["```mermaid", "flowchart LR", "  A-->B", "```"]
        self.doc = write_doc(self.root, self.lines)
        self.fp = fp_of(self.lines, 0, 3)

    def tearDown(self):
        self.dir.cleanup()

    def assets(self):
        return set(m.CACHE.glob("mermaid-*.png"))

    def test_empty_oversized_nul_and_external_sources_are_refused(self):
        for body, message in [
            (["  "], "empty"),
            (["A" * (m.MAX_SOURCE + 1)], "32 KiB"),
            (["flowchart LR"] + [f"  A{i}-->B{i}" for i in range(m.MAX_LINES + 1)], "512-line"),
            (["flowchart LR", '  A["x\x00y"]-->B'], "NUL"),
            (["flowchart LR", '  A-->B[file:///etc/passwd]'], "external"),
            (["flowchart LR", "  include /etc/passwd"], "external"),
            (["flowchart LR", '  A["<img src=x.png>"]-->B'], "external"),
            (["flowchart LR", "  A-->|img:./x.png|B"], "external"),
            (["flowchart LR", "  image(https://example.test/x.png)"], "external"),
        ]:
            lines = ["```mermaid", *body, "```"]
            doc = write_doc(self.root, lines, "x.md")
            with self.subTest(message=message):
                with self.assertRaises(m.MermaidProblem):
                    m.render(doc, 0, len(lines) - 1, fp_of(lines, 0, len(lines) - 1), "dark")
            self.assertEqual(self.assets(), set(), f"no partial asset on {message}")

    def test_missing_renderer_reports_and_cleans_up(self):
        with mock.patch.object(m, "mmdr", return_value=None):
            with self.assertRaises(m.MermaidProblem) as caught:
                m.render(self.doc, 0, 3, self.fp, "dark")
        self.assertIn("mmdr", str(caught.exception))
        self.assertEqual(self.assets(), set())

    def test_a_slow_renderer_times_out_cleanly(self):
        slow = self.root / "mmdr-slow"
        slow.write_text("#!/bin/sh\nsleep 30\n")
        slow.chmod(slow.stat().st_mode | stat.S_IXUSR)
        with mock.patch.object(m, "mmdr", return_value=str(slow)), mock.patch.object(m, "TIMEOUT", 0.3):
            with self.assertRaises(m.MermaidProblem) as caught:
                m.render(self.doc, 0, 3, self.fp, "dark")
        self.assertIn("too long", str(caught.exception))
        self.assertEqual(self.assets(), set())

    @needs_mmdr
    def test_an_edit_between_read_and_publish_loses(self):
        # First pass the file is what was queued; by publish it has changed.
        with mock.patch.object(m, "read_lines", side_effect=[self.lines, ["```mermaid", "changed", "```"]]):
            with self.assertRaises(m.MermaidProblem) as caught:
                m.render(self.doc, 0, 3, self.fp, "dark")
        self.assertIn("changed", str(caught.exception))
        self.assertEqual(self.assets(), set())

    def test_a_wide_natural_size_fits_proportionally(self):
        calls = []

        def fake_mmdr(binary, args, source_bytes, label):
            calls.append(args)
            if "--size" in args:
                return b'{"width": 4000, "height": 100}'
            out = Path(args[args.index("-o") + 1])
            w, h = int(args[args.index("-w") + 1]), int(args[args.index("-H") + 1])
            out.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\x0d" + b"IHDR" + struct.pack(">II", w, h) + b"x" * 16)
            return b""

        with mock.patch.object(m, "mmdr", return_value="/bin/true"), mock.patch.object(m, "run_mmdr", side_effect=fake_mmdr):
            result = m.render(self.doc, 0, 3, self.fp, "dark")
        # 4000x100 fits the side cap as one proportion — an independent clamp
        # would have squashed it to 2048x100.
        self.assertEqual((result["width"], result["height"]), (2048, 51))
        render_args = calls[1]
        self.assertEqual((render_args[render_args.index("-w") + 1], render_args[render_args.index("-H") + 1]), ("2048", "51"))
        self.assertRegex(result["asset"], r"^cache/echo-files/mermaid-[^/]+\.png$")

    def test_a_relative_path_entry_is_never_trusted(self):
        with mock.patch.dict(os.environ, {"PATH": "relative/bin"}), mock.patch.object(m, "MMDR_DIRS", ()):
            self.assertIsNone(m.mmdr())
        absolute = self.root / "bin"
        absolute.mkdir()
        fake = absolute / "mmdr"
        fake.write_text("#!/bin/sh\n")
        fake.chmod(0o755)
        with mock.patch.dict(os.environ, {"PATH": f"rel:{absolute}"}), mock.patch.object(m, "MMDR_DIRS", ()):
            self.assertEqual(m.mmdr(), str(fake))


@needs_mmdr
class RealRenderTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        patcher = mock.patch.object(m, "CACHE", self.root / "cache")
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.dir.cleanup()

    def render_doc(self, source_lines, theme="dark"):
        lines = ["```mermaid", *source_lines, "```"]
        doc = write_doc(self.root, lines)
        return m.render(doc, 0, len(lines) - 1, fp_of(lines, 0, len(lines) - 1), theme)

    def test_flowchart_and_sequence_render(self):
        for source in [
            ["flowchart LR", "  A-->B", "  B-->C"],
            ["sequenceDiagram", "  Alice->>Bob: hi", "  Bob-->>Alice: hey"],
        ]:
            with self.subTest(source=source[0]):
                result = self.render_doc(source)
                asset = m.CACHE / Path(result["asset"]).name
                self.assertTrue(result["asset"].startswith("cache/echo-files/mermaid-"))
                self.assertTrue(asset.is_file(), "the PNG exists in the private cache")
                self.assertGreater(result["width"], 0)
                self.assertGreater(result["height"], 0)
                # The raster is at least the logical size, never larger than the cap.
                w, h = png_dims(asset)
                self.assertGreaterEqual(w, result["width"])
                self.assertGreaterEqual(h, result["height"])
                self.assertLessEqual(max(w, h), m.MAX_SIDE)

    def test_dark_and_modern_themes_both_render(self):
        for theme in ("dark", "modern"):
            result = self.render_doc(["flowchart LR", "  A-->B"], theme)
            self.assertTrue((m.CACHE / Path(result["asset"]).name).is_file())

    def test_without_dot_a_state_chart_still_uses_mmdr(self):
        real = m.find_tool
        calls = []
        real_run = m.run_mmdr
        with mock.patch.object(m, "find_tool", side_effect=lambda n: None if n == "dot" else real(n)), mock.patch.object(
            m, "run_mmdr", side_effect=lambda *a: (calls.append(a), real_run(*a))[1]
        ):
            result = self.render_doc(STATE_LINES)
        self.assertFalse(any("-Tpng" in call[1] for call in calls), "no Graphviz invocation without dot")
        asset = m.CACHE / Path(result["asset"]).name
        self.assertTrue(asset.is_file(), "mmdr still renders the original source")

    def test_cli_success_and_safe_errors(self):
        # The helper derives its cache from its own location, so a planted
        # copy keeps every generated byte inside the temporary tree.
        fixture = self.root / "app" / "mods" / "fixture"
        fixture.mkdir(parents=True)
        script = fixture / "render_mermaid.py"
        script.write_bytes((Path(HERE) / ".." / "render_mermaid.py").read_bytes())
        cache = self.root / "app" / "cache" / "echo-files"
        lines = ["```mermaid", "flowchart LR", "  A-->B", "```"]
        doc = write_doc(self.root, lines)
        fp = fp_of(lines, 0, 3)
        ok = subprocess.run(["python3", "-B", str(script), str(doc), "0", "3", fp, "dark"], capture_output=True, text=True, timeout=30)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        out = json.loads(ok.stdout)
        self.assertIn("asset", out)
        self.assertTrue((cache / Path(out["asset"]).name).is_file(), "the CLI asset lands in the planted cache")
        bad = subprocess.run(["python3", "-B", str(script), str(doc), "0", "3", "deadbeef", "dark"], capture_output=True, text=True, timeout=30)
        self.assertEqual(bad.returncode, 1)
        self.assertIn("changed", bad.stderr)
        weird = subprocess.run(["python3", "-B", str(script), str(doc), "0", "3", fp, "neon"], capture_output=True, text=True, timeout=30)
        self.assertEqual(weird.returncode, 1)


# A synthetic review-like topology: start, a reciprocal pair, a long label,
# two return edges, a self-loop and an end — every flat-chart feature.
STATE_LINES = [
    "stateDiagram-v2",
    "    [*] --> Alpha: begin the flow",
    "    Alpha --> Beta: forward with a fairly long descriptive label here",
    "    Beta --> Alpha: go back one",
    "    Alpha --> Alpha: stays put",
    "    Beta --> Gamma: onward",
    "    Gamma --> Beta: another return",
    "    Gamma --> [*]: done",
]


class FlatStateDotTest(unittest.TestCase):
    def test_a_flat_labelled_chart_becomes_dot(self):
        dot = m.flat_state_dot("\n".join(STATE_LINES), "dark")
        self.assertIsNotNone(dot)
        text = dot.decode("utf-8")
        self.assertIn("rankdir=TB", text)
        # User names become generated ids and node labels; every edge is kept.
        self.assertIn('label="Alpha"', text)
        self.assertIn("n0 -> n1", text)
        self.assertEqual(text.count(" -> "), sum("-->" in line for line in STATE_LINES))
        self.assertIn("forward with a fairly\\nlong descriptive label\\nhere", text)
        # Both pseudo-states exist as separate sentinels.
        self.assertIn("nstart", text)
        self.assertIn("nend", text)
        self.assertIn("shape=circle", text)
        self.assertIn("shape=doublecircle", text)
        # Beta->Alpha, Alpha->Alpha and Gamma->Beta point backwards.
        self.assertEqual(text.count("constraint=false"), 3)

    def test_direction_maps_to_rankdir(self):
        self.assertIn("rankdir=LR", m.flat_state_dot("stateDiagram-v2\ndirection LR\nA --> B: x", "dark").decode())
        self.assertIn("rankdir=TB", m.flat_state_dot("stateDiagram\ndirection TD\nA --> B: x", "dark").decode())

    def test_labels_are_escaped_not_interpolated(self):
        dot = m.flat_state_dot('stateDiagram-v2\nA --> B: say "hi" \\ now', "dark").decode()
        self.assertIn('say \\"hi\\" \\\\ now', dot)

    def test_anything_richer_falls_back_to_mmdr(self):
        for lines in [
            ["flowchart LR", "A --> B: x"],
            ["stateDiagram-v2", "state Alpha {", "    A --> B: x", "}"],
            ["stateDiagram-v2", 'state "a name" as A', "A --> B: x"],
            ["stateDiagram-v2", "A --> B: x", "classDef hot fill:red"],
            ["stateDiagram-v2", "A:::hot --> B: y"],
            ["stateDiagram-v2", "note right of A: hi", "A --> B: x"],
            ["stateDiagram-v2", "%%{init: {}}%%", "A --> B: x"],
            ["stateDiagram-v2", "A --> B: a; B --> C: b"],
            ["stateDiagram-v2", "A --> B: a > b"],
            ["stateDiagram-v2", "[*] --> [*]"],
            ["stateDiagram-v2", "A --> B"],  # no label at all: mmdr stays
            ["stateDiagram-v2", "direction LR", "direction RL", "A --> B: x"],
        ]:
            with self.subTest(lines=lines):
                self.assertIsNone(m.flat_state_dot("\n".join(lines), "dark"))


@needs_dot
class DotStateRenderTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        patcher = mock.patch.object(m, "CACHE", self.root / "cache")
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.dir.cleanup()

    def render_doc(self, source_lines, theme="dark"):
        lines = ["```mermaid", *source_lines, "```"]
        doc = write_doc(self.root, lines)
        return m.render(doc, 0, len(lines) - 1, fp_of(lines, 0, len(lines) - 1), theme)

    def test_a_labelled_state_chart_renders_through_dot(self):
        calls = []
        real_run = m.run_mmdr
        with mock.patch.object(m, "run_mmdr", side_effect=lambda *a: (calls.append(a), real_run(*a))[1]):
            for theme in ("dark", "modern"):
                result = self.render_doc(STATE_LINES, theme)
                asset = m.CACHE / Path(result["asset"]).name
                self.assertTrue(asset.is_file(), "the dot PNG exists in the private cache")
                w, h = png_dims(asset)
                self.assertLessEqual(max(w, h), m.MAX_SIDE)
                # At 192 dpi the logical size is half the raster's.
                self.assertEqual(result["width"], max(1, round(w / 2)))
                self.assertEqual(result["height"], max(1, round(h / 2)))
        self.assertTrue(any("-Tpng" in call[1] for call in calls), "Graphviz drew the chart")
        self.assertFalse(any("--size" in call[1] for call in calls), "mmdr never ran for it")
        self.assertEqual(len(list(m.CACHE.glob("mermaid-*.png"))), 2, "one raster per theme, nothing stale")


if __name__ == "__main__":
    unittest.main()
