import importlib.util
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    "read_notebook", os.path.join(HERE, "..", "read_notebook.py")
)
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)


def write(path, data):
    mode = "wb" if isinstance(data, bytes) else "w"
    with open(path, mode) as stream:
        stream.write(data)
    return path


class ReadNotebookTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = lambda name: os.path.join(self.dir.name, name)

    def test_py_passthrough_exact_and_file_unchanged(self):
        source = "# Databricks notebook source\n# MAGIC %md\n# MAGIC # Título\n# COMMAND ----------\nx = 'a\\nb'\n"
        path = write(self.path("nb.py"), source)
        before = os.stat(path)
        self.assertEqual(reader.read_notebook(path), source)
        after = os.stat(path)
        self.assertEqual((before.st_mtime_ns, before.st_size), (after.st_mtime_ns, after.st_size))
        with open(path) as stream:
            self.assertEqual(stream.read(), source)

    def test_ipynb_slim_drops_large_outputs_and_keeps_source(self):
        doc = {
            "nbformat": 4,
            "nbformat_minor": 5,
            "metadata": {"language_info": {"name": "Python"}, "other": "drop"},
            "cells": [
                {
                    "cell_type": "code",
                    "source": ["print('x')\n", "print('y')"],
                    "execution_count": 7,
                    "outputs": [{"output_type": "stream", "text": "x" * (1024 * 1024 + 5)}],
                    "metadata": {"application/vnd.databricks.v1+cell": {"title": "T", "showTitle": True}, "junk": 1},
                },
                {"cell_type": "markdown", "source": "# héading ✨", "attachments": {"a": {}}},
            ],
        }
        path = write(self.path("nb.ipynb"), json.dumps(doc))
        out = json.loads(reader.read_notebook(path))
        self.assertEqual(out["nbformat"], 4)
        self.assertEqual(out["metadata"]["language_info"]["name"], "Python")
        self.assertNotIn("other", out["metadata"])
        self.assertEqual(len(out["cells"]), 2)
        cell = out["cells"][0]
        self.assertEqual(cell["source"], ["print('x')\n", "print('y')"])
        self.assertEqual(cell["execution_count"], 7)
        self.assertNotIn("outputs", cell)
        self.assertEqual(cell["metadata"]["application/vnd.databricks.v1+cell"]["title"], "T")
        self.assertNotIn("junk", cell["metadata"])
        self.assertNotIn("attachments", out["cells"][1])
        self.assertEqual(out["cells"][1]["source"], "# héading ✨")

    def test_ipynb_malformed_shapes_fail(self):
        for doc in ("[1, 2]", '"x"', "3", '{"nbformat":3,"cells":[]}',
                    '{"nbformat":4}', '{"nbformat":4,"cells":{}}', "{bad"):
            path = write(self.path("bad.ipynb"), doc)
            with self.assertRaises(ValueError, msg=doc):
                reader.read_notebook(path)

    def test_ipynb_bad_cell_values_pass_through_for_js(self):
        doc = {"nbformat": 4, "cells": ["oops", {"cell_type": "code", "source": 4}]}
        path = write(self.path("nb.ipynb"), json.dumps(doc))
        out = json.loads(reader.read_notebook(path))
        self.assertEqual(out["cells"][0], "oops")
        self.assertEqual(out["cells"][1]["source"], 4)

    def test_missing_file_and_wrong_suffix_fail(self):
        with self.assertRaises(OSError):
            reader.read_notebook(self.path("nope.ipynb"))
        path = write(self.path("nb.txt"), "x = 1")
        with self.assertRaises(ValueError):
            reader.read_notebook(path)

    def test_invalid_utf8_fails(self):
        path = write(self.path("nb.py"), b"\xff\xfe\x00bad")
        with self.assertRaises(UnicodeError):
            reader.read_notebook(path)

    def test_case_insensitive_suffix(self):
        path = write(self.path("NB.IPYNB"), json.dumps({"nbformat": 4, "cells": []}))
        self.assertEqual(json.loads(reader.read_notebook(path))["cells"], [])
        path = write(self.path("NB.PY"), "x = 1\n")
        self.assertEqual(reader.read_notebook(path), "x = 1\n")

    def test_input_bound(self):
        old = reader.MAX_INPUT
        reader.MAX_INPUT = 10
        try:
            path = write(self.path("nb.py"), "x" * 11)
            with self.assertRaisesRegex(ValueError, "32 MiB"):
                reader.read_notebook(path)
            path = write(self.path("nb.py"), "x" * 10)
            self.assertEqual(reader.read_notebook(path), "x" * 10)
        finally:
            reader.MAX_INPUT = old

    def test_output_bound(self):
        old = reader.MAX_OUTPUT
        reader.MAX_OUTPUT = 20
        try:
            doc = {"nbformat": 4, "cells": [{"cell_type": "code", "source": "x" * 40}]}
            path = write(self.path("nb.ipynb"), json.dumps(doc))
            with self.assertRaisesRegex(ValueError, "6 MiB"):
                reader.read_notebook(path)
        finally:
            reader.MAX_OUTPUT = old

    def test_source_preview_returns_raw_text_before_any_parsing(self):
        raw = '{"nbformat":4,"cells":[{"cell_type":"code","source":"x = 1","outputs":[{"output_type":"stream","text":"kept raw"}]}]}'
        path = write(self.path("nb.ipynb"), raw)
        self.assertEqual(reader.read_notebook(path, source_preview=True), raw)
        doc = {"nbformat": 4, "cells": [{"cell_type": "code", "source": "x",
               "outputs": [{"output_type": "stream", "text": "big"}]}]}
        padded = json.dumps(doc, indent=2)
        path = write(self.path("pretty.ipynb"), padded)
        self.assertEqual(reader.read_notebook(path, source_preview=True), padded)

    def test_source_preview_keeps_malformed_json_as_text(self):
        raw = '{"nbformat":4,"cells":[{bad'
        path = write(self.path("bad.ipynb"), raw)
        self.assertEqual(reader.read_notebook(path, source_preview=True), raw)
        with self.assertRaises(ValueError):
            reader.read_notebook(path)

    def test_source_preview_truncates_at_400000_chars(self):
        doc = {"nbformat": 4, "cells": [{"cell_type": "code", "source": "x" * 500000}]}
        raw = json.dumps(doc)
        path = write(self.path("big.ipynb"), raw)
        out = reader.read_notebook(path, source_preview=True)
        self.assertEqual(len(out), 400000 + len("\n… (file truncated)"))
        self.assertTrue(out.endswith("\n… (file truncated)"))
        self.assertEqual(out[:400000], raw[:400000])
        short = json.dumps({"nbformat": 4, "cells": []})
        path = write(self.path("small.ipynb"), short)
        self.assertEqual(reader.read_notebook(path, source_preview=True), short)

    def test_source_preview_still_bounded_and_suffix_checked(self):
        old = reader.MAX_INPUT
        reader.MAX_INPUT = 10
        try:
            path = write(self.path("nb.ipynb"), "x" * 11)
            with self.assertRaisesRegex(ValueError, "32 MiB"):
                reader.read_notebook(path, source_preview=True)
        finally:
            reader.MAX_INPUT = old
        path = write(self.path("nb.txt"), "x")
        with self.assertRaises(ValueError):
            reader.read_notebook(path, source_preview=True)
        with self.assertRaises(UnicodeError):
            reader.read_notebook(write(self.path("bad.ipynb"), b"\xff\xfe\x00bad"), source_preview=True)

    def test_cli_source_flag_and_argument_shape(self):
        import subprocess
        script = os.path.join(HERE, "..", "read_notebook.py")
        raw = '{"nbformat":4,"cells":[{"cell_type":"code","source":"x","outputs":[{"text":"kept"}]}]}'
        path = write(self.path("nb.ipynb"), raw)
        ok = subprocess.run(["python3", script, path, "--source"], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0)
        self.assertEqual(ok.stdout, raw)
        slim = subprocess.run(["python3", script, path], capture_output=True, text=True)
        self.assertNotIn("kept", slim.stdout)
        for args in ([path, "--bogus"], [path, "--source", "extra"], [path, path], []):
            bad = subprocess.run(["python3", script] + args, capture_output=True, text=True)
            self.assertEqual(bad.returncode, 1, args)

    def test_cli_writes_stdout_and_errors_to_stderr(self):
        import subprocess
        script = os.path.join(HERE, "..", "read_notebook.py")
        path = write(self.path("nb.py"), "x = 1\n")
        ok = subprocess.run(["python3", script, path], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0)
        self.assertEqual(ok.stdout, "x = 1\n")
        bad = subprocess.run(["python3", script, self.path("nope.ipynb")], capture_output=True, text=True)
        self.assertEqual(bad.returncode, 1)
        self.assertTrue(bad.stderr.strip())
        none = subprocess.run(["python3", script], capture_output=True, text=True)
        self.assertEqual(none.returncode, 1)

    def test_envelope_poll_short_circuits_unchanged_file(self):
        import subprocess
        script = os.path.join(HERE, "..", "read_notebook.py")
        raw = json.dumps({"nbformat": 4, "cells": [{"cell_type": "code", "source": "x = 1"}]})
        path = write(self.path("env.ipynb"), raw)
        first = subprocess.run(["python3", script, path, "--envelope"], capture_output=True, text=True)
        self.assertEqual(first.returncode, 0, first.stderr)
        p1 = json.loads(first.stdout)
        self.assertFalse(p1["same"])
        self.assertTrue(p1["version"])
        self.assertIn("x = 1", p1["text"])

        second = subprocess.run(["python3", script, path, "--envelope", p1["version"]], capture_output=True, text=True)
        self.assertEqual(second.returncode, 0, second.stderr)
        p2 = json.loads(second.stdout)
        self.assertTrue(p2["same"])
        self.assertEqual(p2["version"], p1["version"])
        self.assertNotIn("text", p2)

        write(path, json.dumps({"nbformat": 4, "cells": [{"cell_type": "code", "source": "x = 222"}]}))
        third = subprocess.run(["python3", script, path, "--envelope", p1["version"]], capture_output=True, text=True)
        self.assertEqual(third.returncode, 0, third.stderr)
        p3 = json.loads(third.stdout)
        self.assertFalse(p3["same"])
        self.assertIn("x = 222", p3["text"])


if __name__ == "__main__":
    unittest.main()
