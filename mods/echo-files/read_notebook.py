import json
import os
import stat
import sys

MAX_INPUT = 32 * 1024 * 1024
MAX_OUTPUT = 6 * 1024 * 1024

DATABRICKS_NOTEBOOK_META = "application/vnd.databricks.v1+notebook"
DATABRICKS_CELL_META = "application/vnd.databricks.v1+cell"


def slim_cell(cell, position):
    if not isinstance(cell, dict):
        return cell
    slim = {
        "cell_type": cell.get("cell_type"),
        "source": cell.get("source"),
    }
    if "execution_count" in cell:
        slim["execution_count"] = cell["execution_count"]
    metadata = cell.get("metadata")
    if isinstance(metadata, dict):
        keep = {}
        databricks = metadata.get(DATABRICKS_CELL_META)
        if isinstance(databricks, dict):
            keep[DATABRICKS_CELL_META] = {
                key: databricks[key]
                for key in ("title", "showTitle", "language")
                if key in databricks
            }
        if isinstance(metadata.get("language"), str):
            keep["language"] = metadata["language"]
        if keep:
            slim["metadata"] = keep
    return slim


def slim_notebook(doc):
    if not isinstance(doc, dict):
        raise ValueError("Notebook root must be a JSON object")
    if doc.get("nbformat") != 4:
        raise ValueError("Expected nbformat 4, got {0!r}".format(doc.get("nbformat")))
    cells = doc.get("cells")
    if not isinstance(cells, list):
        raise ValueError("Notebook has no cells array")
    metadata = doc.get("metadata")
    keep_meta = {}
    if isinstance(metadata, dict):
        language_info = metadata.get("language_info")
        if isinstance(language_info, dict) and isinstance(language_info.get("name"), str):
            keep_meta["language_info"] = {"name": language_info["name"]}
        kernelspec = metadata.get("kernelspec")
        if isinstance(kernelspec, dict) and isinstance(kernelspec.get("language"), str):
            keep_meta["kernelspec"] = {"language": kernelspec["language"]}
        databricks = metadata.get(DATABRICKS_NOTEBOOK_META)
        if isinstance(databricks, dict):
            keep_meta[DATABRICKS_NOTEBOOK_META] = {
                key: databricks[key]
                for key in ("notebookName", "language")
                if key in databricks
            }
    slim = {
        "nbformat": 4,
        "metadata": keep_meta,
        "cells": [slim_cell(cell, i + 1) for i, cell in enumerate(cells)],
    }
    return slim


def read_notebook(path, source_preview=False):
    if os.path.splitext(path)[1].lower() not in (".py", ".ipynb"):
        raise ValueError("Choose a .py or .ipynb file")
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Choose a regular notebook file")
        if st.st_size > MAX_INPUT:
            raise ValueError("Notebook exceeds the 32 MiB file limit")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(MAX_INPUT + 1)
    finally:
        os.close(fd)
    if len(raw) > MAX_INPUT:
        raise ValueError("Notebook exceeds the 32 MiB file limit")
    text = raw.decode("utf-8-sig")
    if source_preview:
        return text[:400000] + ("\n… (file truncated)" if len(text) > 400000 else "")
    if path.lower().endswith(".ipynb"):
        text = json.dumps(
            slim_notebook(json.loads(text)),
            ensure_ascii=False,
            separators=(",", ":"),
        )
    if len(text.encode("utf-8")) > MAX_OUTPUT:
        raise ValueError("Notebook source exceeds the 6 MiB review limit")
    return text


def fingerprint(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"


def read_notebook_envelope(path, known_version=""):
    if os.path.splitext(path)[1].lower() not in (".py", ".ipynb"):
        raise ValueError("Choose a .py or .ipynb file")
    st = os.stat(path)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("Choose a regular notebook file")
    if st.st_size > MAX_INPUT:
        raise ValueError("Notebook exceeds the 32 MiB file limit")
    version = fingerprint(st)
    if known_version and version == known_version:
        return {"same": True, "version": version}
    return {"same": False, "version": version, "text": read_notebook(path, False)}


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        if len(args) == 1:
            sys.stdout.write(read_notebook(args[0], False))
        elif len(args) == 2 and args[1] == "--source":
            sys.stdout.write(read_notebook(args[0], True))
        elif len(args) in (2, 3) and args[1] == "--envelope":
            known = args[2] if len(args) == 3 else ""
            sys.stdout.write(json.dumps(read_notebook_envelope(args[0], known), ensure_ascii=False, separators=(",", ":")))
        else:
            raise ValueError("Expected a local notebook path, optionally with --source or --envelope")
    except (OSError, UnicodeError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
