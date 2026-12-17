"""Install only Echo-owned paths in a running Herdr home."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
SECTION = "layout:echo"
MANIFEST = ".echo-install.json"
VERSION = "1.0.0-beta.1"
ALLOWED = re.compile(r"(layouts/echo\.(json|svg)|themes/echo-[a-z0-9-]+\.json|mods/echo-[a-z0-9-]+)")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args):
    return subprocess.check_output(args, text=True, timeout=150)


def status():
    return json.loads(run("herdr-app", "status"))


def switch(name):
    run("herdr-app", "do", "layout.switch", "--name", name)
    for _ in range(15):
        time.sleep(.2)
        result = status()
        if result.get("layout") == name and result.get("errors") == []:
            return
    raise RuntimeError(f"Cannot activate {name}. Herdr reported {result.get('errors')}")


def close_notifications(home):
    # An expanded popup can survive a layout switch. Never close an unrelated overlay.
    for _ in range(10):
        overlays = status().get("overlays", [])
        if "echo-toast" not in overlays:
            return
        require(set(overlays) == {"echo-toast"}, "Close the open overlays before changing Echo")
        state = json.loads((home / "shared.json").read_bytes())
        stack = state.get("echo-toast.stack") or []
        # Herdr clears the session key on switch but keeps the expanded popup and its ID.
        session = state.get("echo-toast.session")
        for entry in stack:
            oid = entry.get("id")
            owned = entry.get("session") == session if session else entry.get("expandedPanel")
            if owned and isinstance(oid, str) and oid:
                run("herdr-app", "do", "overlay.close", "--id", oid)
        time.sleep(.1)
    require("echo-toast" not in status().get("overlays", []), "Close Echo notifications and retry")


def digest(path):
    result = hashlib.sha256()
    for p in [path, *sorted(path.rglob("*"))]:
        require(not p.is_symlink(), f"Refusing symlink {p}")
        if not p.is_dir():
            require(p.is_file(), f"Missing or unexpected file {p}")
            result.update(str(p.relative_to(path)).encode() + b"\0")
            result.update(bytes([bool(p.stat().st_mode & 0o111)]))
            result.update(hashlib.sha256(p.read_bytes()).digest())
    return result.hexdigest()


def payload():
    names = ["layouts/echo.json", "layouts/echo.svg"]
    names += sorted(str(p.relative_to(ROOT)) for pattern in ("themes/echo-*.json", "mods/echo-*")
                    for p in ROOT.glob(pattern))
    require(len(names) == 33 and all(ALLOWED.fullmatch(n) for n in names), "Incomplete Echo checkout")
    return names


def prepare(stage, names):
    tracked = None
    if (ROOT / ".git").exists():
        tracked = set(run("git", "-C", ROOT, "ls-files", "-z", "mods").split("\0"))

    def skip(folder, files):
        excluded = {"tests", "AGENTS.md", "README.md", "gpui-kit.d.ts", "herdr.d.ts",
                    "jsconfig.json", "__pycache__", ".DS_Store", "MacOS", "_CodeSignature"}
        for name in files:
            path = Path(folder) / name
            if name.startswith(".") or (tracked is not None and not path.is_dir()
                                       and str(path.relative_to(ROOT)) not in tracked):
                excluded.add(name)
        return excluded

    for name in names:
        src, dest = ROOT / name, stage / name
        require(not src.is_symlink(), f"Refusing symlink {src}")
        dest.parent.mkdir(exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dest, symlinks=True, ignore=skip)
            digest(dest)
        else:
            shutil.copyfile(src, dest)
    browser = stage / "mods/echo-browser"
    run("sh", browser / "native/build.sh")
    run("codesign", "--verify", "--strict", browser / "Browser.app")
    files = stage / "mods/echo-files"
    preview = files / "HerdrPreviewHost.app"
    run("sh", files / "native/HerdrPreviewHost/build.sh", preview)
    run("codesign", "--verify", "--strict", preview)
    for mod in sorted((stage / "mods").iterdir()):
        print(run("herdr-app", "check", mod).strip())


def encode(obj):
    return (json.dumps(obj, indent=2, ensure_ascii=False) + "\n").encode()


def merge_keys(raw, old, new):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "Duplicate shortcut or section in keys.json")
        return obj

    current = json.loads(raw, object_pairs_hook=unique)
    require(isinstance(current, dict), "Expected a JSON object in keys.json")
    if old is None:
        require(SECTION not in current, "layout:echo already exists in keys.json")
    else:
        require(current.get(SECTION) == old["bindings"], "Echo shortcuts changed. Save your changes and restore the installed bindings first.")
        del current[SECTION]
        if new is None and current == json.loads(old["original_keys"]):
            return old["original_keys"].encode()
    if new is not None:
        current[SECTION] = new
    return encode(current)


def apply(home, args):
    keys, manifest = home / "keys.json", home / MANIFEST
    for p in [keys, manifest, home / "backups", home / "mods", home / "layouts", home / "themes"]:
        require(not p.is_symlink(), f"Refusing symlink {p}")
    old = json.loads(manifest.read_bytes()) if manifest.exists() else None
    if args.update or args.uninstall:
        require(isinstance(old, dict) and old.get("format") == 1, "No managed Echo installation found")
    else:
        require(not manifest.exists(), "Echo is already installed. Use ./install.sh --update")
    owned = old["hashes"] if old else {}
    names = [] if args.uninstall else payload()
    targets = sorted(set(names) | set(owned))
    for name in targets:
        require(ALLOWED.fullmatch(name), f"Unexpected manifest path {name}")
        p = home / name
        if name in owned:
            require(digest(p) == owned[name], f"Locally changed {p}. Save your edits and restore the installed version first.")
        else:
            require(not p.exists() and not p.is_symlink(), f"Already exists at {p}")

    raw = keys.read_bytes()
    bindings = None if args.uninstall else json.loads((ROOT / "keys.json").read_bytes())[SECTION]
    updated = merge_keys(raw, old, bindings)
    current = status()
    active = current["layout"]
    require(active and (args.uninstall or not current["errors"]), "Resolve existing Herdr errors first")
    previous = old["previous"] if old else active
    require(previous != "echo", "Choose another layout before installing Echo")
    destination = previous if args.uninstall and active == "echo" else active
    if not args.update and not args.uninstall:
        destination = "echo"
    print(f"{len(targets)} Echo paths, keys.json [{SECTION}], layout {active} → {destination}", flush=True)
    if args.dry_run:
        print("Dry run only. No builds or writes.")
        return

    with tempfile.TemporaryDirectory(prefix=".echo-stage-", dir=home) as temp:
        stage = Path(temp)
        if names:
            prepare(stage, names)
            state = dict(format=1, version=VERSION, previous=previous, bindings=bindings,
                         original_keys=old["original_keys"] if old else raw.decode(),
                         hashes={n: digest(stage / n) for n in names})
            (stage / MANIFEST).write_bytes(encode(state))
        (stage / "keys.json").write_bytes(updated)
        require(status()["layout"] == active, "Layout changed during build. Retry.")
        (home / "backups").mkdir(exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix="echo-", dir=home / "backups"))
        print(f"Backup at {backup}", flush=True)
        moved, installed = [], []
        try:
            if active == "echo":
                switch(previous)
            if old:
                close_notifications(home)
            require(keys.read_bytes() == raw, "Shortcuts changed during build. Retry.")
            for name in [*targets, "keys.json", MANIFEST]:
                source, target, saved = stage / name, home / name, backup / name
                if name == "keys.json":
                    require(target.read_bytes() == raw, "Shortcuts changed during install")
                if name in owned:
                    require(digest(target) == owned[name], f"Changed during build at {target}")
                if name in owned or (name == MANIFEST and old):
                    saved.parent.mkdir(exist_ok=True)
                    target.rename(saved)
                    moved.append(name)
                elif name == "keys.json":
                    shutil.copy2(target, saved)
                    moved.append(name)
                else:
                    require(not target.exists() and not target.is_symlink(), f"Collision at {target}")
                if source.exists():
                    source.replace(target)
                    installed.append(name)
            if destination == "echo":
                switch(destination)
        except BaseException:
            for name in reversed(installed):
                if name != "keys.json":
                    (home / name).rename(stage / name)
            for name in reversed(moved):
                (backup / name).replace(home / name)
            switch(active)
            raise
    print("Echo removed" if args.uninstall else f"Echo {VERSION} ready")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--update", action="store_true")
    mode.add_argument("--uninstall", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    require(sys.platform == "darwin" and platform.machine() == "arm64", "Echo requires Apple Silicon macOS")
    tools = ["herdr-app"] if args.uninstall else ["herdr-app", "hc", "swiftc", "codesign", "git"]
    for tool in tools:
        require(shutil.which(tool), f"Missing command {tool}")
    home = Path(os.environ.get("HERDR_APP_HOME") or "~/.config/herdr-app").expanduser().resolve()
    require((home / "herdr-app.sock").is_socket() and (home / "keys.json").is_file(),
            f"Start Herdr first. Expected a running app in {home}")
    os.environ["HERDR_APP_HOME"] = str(home)
    os.umask(0o077)
    fd = os.open(home, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        apply(home, args)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Echo stopped. {error}")
