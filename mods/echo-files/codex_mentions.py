"""Read recent visible Codex messages and changed filenames for one local picker."""
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from contextlib import closing


def database(folder, name):
    return sqlite3.connect((folder / name).as_uri() + "?mode=ro", uri=True, timeout=0.1)


def snippets(folder, cwd, title):
    # A project may have several live conversations. Never choose by recency.
    with closing(database(folder, "state_5.sqlite")) as db:
        matches = db.execute(
            "SELECT id FROM threads WHERE cwd=? AND name=? AND archived=0 LIMIT 2",
            (cwd, title),
        ).fetchall()
    if len(matches) != 1:
        return

    with closing(database(folder, "thread_history_1.sqlite")) as db:
        rows = db.execute("""
            SELECT item_type, item_json FROM thread_items
            WHERE thread_id=? AND item_type IN ('userMessage','agentMessage','fileChange')
              AND length(item_json) <= 524288
            ORDER BY rollout_ordinal DESC LIMIT 64
        """, matches[0])
        for kind, raw in rows:
            item = json.loads(raw)
            if kind == "fileChange":
                if item.get("status") == "completed":
                    for change in item["changes"]:
                        yield '"' + change["path"] + '"'
                continue
            if kind == "agentMessage":
                text = item["text"]
            else:
                text = "\n".join(c["text"] for c in item["content"] if c["type"] == "text")
            # Pass Markdown link destinations, including spaces, to the usual path parser.
            yield re.sub(r'\[[^\[\]\n]*\]\(([^()\n"]+)\)', r' "\1" ', text)


if __name__ == "__main__":
    folder = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").absolute()
    remaining = 128 * 1024
    parts = []
    try:
        for text in snippets(folder, *sys.argv[1:]):
            parts.append(text[-remaining:])
            remaining -= len(text) + 2
            if remaining <= 0:
                break
    except (sqlite3.Error, ValueError, KeyError, TypeError, AttributeError):
        sys.exit(1)
    sys.stdout.buffer.write("\n\n".join(reversed(parts)).encode("utf-8"))
