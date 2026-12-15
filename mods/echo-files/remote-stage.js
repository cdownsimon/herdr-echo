// Bounded, revision-tracked local cache staging for remote SSH files (Option A M5).
// Stages remote text or binary files into an atomically created private 0700 directory
// under `${appHome()}/cache/echo-files/remote-stage-XXXXXX/` so native
// macOS backends (PDFKit, AVKit, Quick Look, WKWebView) can render them with
// scroll-preserving hot reload, WAL-safe SQLite snapshots, strict byte verification,
// and zero local-filesystem leakage.

import * as herdr from "herdr";
import { baseName } from "./files/model.js";
import { REMOTE_STAGE_DIR_RE, releasePreview } from "./files/viewer-reads.js";

const appHome = () => herdr.appHome?.() ?? "";
const exec = (...args) => herdr.exec(...args);
const writeTextFile = (...args) => herdr.writeTextFile(...args);

export { REMOTE_STAGE_DIR_RE };

const BINARY_TABLE_RE = /\.(?:xlsx|xls|ods|sqlite|sqlite3|db|db3|parquet)$/i;
const SQLITE_RE = /\.(?:sqlite|sqlite3|db|db3)$/i;
const PLIST_RE = /\.plist$/i;

// Before Python 3.10, realpath can silently return a partially resolved path.
export const STRICT_REALPATH_PY = `import os, stat, sys
def strict_realpath(p):
    if sys.version_info >= (3, 10):
        return os.path.realpath(p, strict=True)
    st = os.stat(p)
    r = os.path.realpath(p)
    ls = os.lstat(r)
    if stat.S_ISLNK(ls.st_mode) or not os.path.samestat(st, ls):
        sys.exit(1)
    return r
`;

// Resolve on the source machine for both the stat and the transfer.
const CONFINED_PATH = `resolved=$(python3 -c '${STRICT_REALPATH_PY}
p, r = map(strict_realpath, sys.argv[1:])
if r == "/" or not os.path.isdir(r) or not os.path.isfile(p) or not p.startswith(r + "/") or any(ord(c) < 32 for c in p): sys.exit(1)
print(p)' "$1" "$3") || exit 2
set -- "$resolved" "$2"
`;

// Portable subsecond-resolution stat fingerprint on Linux (GNU), macOS (BSD), or python3.
// Also probes SQLite `-wal` sidecar so committed WAL transactions invalidate the fingerprint.
// Prints "__MISSING__" and exits 2 if the file does not exist or is not a regular file.
const REMOTE_STAT_SCRIPT = [
  'P="$1"; case "$P" in -*) P="./$P" ;; esac',
  'test -f "$P" || { printf "__MISSING__\\n"; exit 2; }',
  'fp=""',
  'if command -v python3 >/dev/null 2>&1; then',
  '  fp=$(python3 -c \'import os,sys; p=sys.argv[1]; st=os.stat(p); parts=[f"{st.st_size}:{st.st_ino}:{st.st_mtime_ns}"]; wal=p+"-wal"; has_wal=os.path.isfile(wal); parts.append(f"wal:{os.stat(wal).st_size}:{os.stat(wal).st_mtime_ns}") if has_wal else None; print("|".join(x for x in parts if x))\' "$P" 2>/dev/null || true)',
  'fi',
  'if [ -z "$fp" ]; then',
  '  base=$(stat -c "%s:%i:%Y:%y" "$P" 2>/dev/null || stat -f "%z:%i:%Fm" "$P" 2>/dev/null || true)',
  '  test -n "$base" || exit 3',
  '  if [ -f "$P-wal" ]; then',
  '    w=$(stat -c "%s:%Y:%y" "$P-wal" 2>/dev/null || stat -f "%z:%Fm" "$P-wal" 2>/dev/null || echo "1")',
  '    fp="${base}|wal:${w}"',
  '  else',
  '    fp="$base"',
  '  fi',
  'fi',
  'printf "%s\\n" "$fp"',
].join("\n");

// Bounded remote binary transfer: reads at most (LIMIT + 1) bytes on the remote host
// and fails with exit code 27 if the file grew past the limit.
const REMOTE_B64_SCRIPT = [
  'P="$1"; case "$P" in -*) P="./$P" ;; esac',
  'test -f "$P" || exit 2',
  'LIMIT="$2"',
  'if command -v python3 >/dev/null 2>&1; then',
  '  python3 -c \'import base64,sys; p=sys.argv[1]; lim=int(sys.argv[2]); f=open(p,"rb"); d=f.read(lim+1); f.close(); sys.exit(27) if len(d)>lim else sys.stdout.write(f"{len(d)}\\n"+base64.b64encode(d).decode("ascii"))\' "$P" "$LIMIT"',
  'else',
  '  CAP=$((LIMIT + 1))',
  '  TMP_RAW=$(mktemp 2>/dev/null || true)',
  '  test -n "$TMP_RAW" || exit 4',
  '  trap \'rm -f "$TMP_RAW"\' EXIT',
  '  head -c "$CAP" "$P" > "$TMP_RAW" || exit 5',
  '  SZ=$(wc -c < "$TMP_RAW" | tr -d " ")',
  '  if [ "$SZ" -gt "$LIMIT" ]; then exit 27; fi',
  '  printf "%s\\n" "$SZ"',
  '  if command -v base64 >/dev/null 2>&1; then base64 < "$TMP_RAW" | tr -d "\\r\\n";',
  '  elif command -v openssl >/dev/null 2>&1; then openssl base64 -A < "$TMP_RAW";',
  '  else exit 6; fi',
  'fi',
].join("\n");

// Consistent read-only SQLite snapshot transfer using Python sqlite3.backup(),
// capturing committed WAL transactions atomically and enforcing the byte cap
// BEFORE and DURING backup (never falls back to an unsynchronized raw copy).
const REMOTE_SQLITE_SNAPSHOT_SCRIPT = [
  'P="$1"; case "$P" in -*) P="./$P" ;; esac',
  'test -f "$P" || exit 2',
  'LIMIT="$2"',
  'command -v python3 >/dev/null 2>&1 || exit 19',
  'python3 -c \'import base64,os,sqlite3,sys,tempfile,urllib.parse',
  'p, lim = sys.argv[1], int(sys.argv[2])',
  'uri = "file:" + urllib.parse.quote(p, safe="/") + "?mode=ro"',
  'fd, tmp = tempfile.mkstemp(prefix="herdr-sqlsnap-", suffix=".sqlite")',
  'os.close(fd)',
  'try:',
  '    src = sqlite3.connect(uri, uri=True, timeout=5.0)',
  '    dst = sqlite3.connect(tmp)',
  '    try:',
  '        ps = int(src.execute("PRAGMA page_size").fetchone()[0] or 4096)',
  '        pc = int(src.execute("PRAGMA page_count").fetchone()[0] or 0)',
  '        if pc * ps > lim: sys.exit(27)',
  '        def _guard(status, remaining, total):',
  '            if (total > 0 and total * ps > lim) or (os.path.exists(tmp) and os.path.getsize(tmp) > lim):',
  '                raise OverflowError("limit")',
  '        src.backup(dst, pages=128, progress=_guard)',
  '    except OverflowError:',
  '        sys.exit(27)',
  '    finally:',
  '        dst.close()',
  '        src.close()',
  '    sz = os.path.getsize(tmp)',
  '    if sz > lim: sys.exit(27)',
  '    with open(tmp, "rb") as fh: data = fh.read(lim + 1)',
  '    if len(data) > lim: sys.exit(27)',
  '    sys.stdout.write(f"{len(data)}\\n" + base64.b64encode(data).decode("ascii"))',
  'finally:',
  '    try: os.unlink(tmp)',
  '    except OSError: pass',
  '\' "$1" "$LIMIT"',
].join("\n");

// Strict base64 decoder enforcing byte cap, exact expected byte length (when > -1),
// full-buffer write loop, mode 0600 temp file, and atomic os.replace().
const LOCAL_DECODE_PY = [
  "import base64, os, sys",
  "src, dst, lim, expected = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])",
  "with open(src, 'r', encoding='ascii') as fh:",
  "    raw = fh.read().strip()",
  "data = base64.b64decode(raw, validate=True)",
  "if len(data) > lim:",
  "    raise ValueError(f'decoded size {len(data)} exceeds limit {lim}')",
  "if expected >= 0 and len(data) != expected:",
  "    raise ValueError(f'decoded size {len(data)} does not match expected {expected}')",
  "tmp = dst + '.tmp.' + str(os.getpid())",
  "fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)",
  "try:",
  "    view = memoryview(data)",
  "    off = 0",
  "    while off < len(view):",
  "        n = os.write(fd, view[off:])",
  "        if n <= 0: raise OSError('short write')",
  "        off += n",
  "    os.fsync(fd)",
  "finally:",
  "    os.close(fd)",
  "os.replace(tmp, dst)",
  "try: os.unlink(src)",
  "except OSError: pass",
].join("\n");

export function remoteStageLimitForKind(kind) {
  if (kind === "code" || kind === "markdown") return 4 * 1024 * 1024;
  if (kind === "tree") return 8 * 1024 * 1024;
  if (kind === "notebook" || kind === "table") return 16 * 1024 * 1024;
  return 24 * 1024 * 1024;
}

export function isBinaryRemoteKind(kind, filePath) {
  if (kind === "pdf" || kind === "image" || kind === "media" || kind === "quicklook" || kind === "archive") {
    return true;
  }
  if (kind === "table" && BINARY_TABLE_RE.test(filePath ?? "")) return true;
  if ((kind === "tree" || kind === "code") && PLIST_RE.test(filePath ?? "")) return true;
  return false;
}

export function isRemoteSqlitePath(filePath) {
  return SQLITE_RE.test(filePath ?? "");
}

export function sanitizeStageFilename(filePath) {
  const raw = baseName(String(filePath ?? "")) || "remote.bin";
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!cleaned) return "remote.bin";
  if (cleaned.length <= 80) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && cleaned.length - dot <= 16) {
    const ext = cleaned.slice(dot);
    return cleaned.slice(0, 80 - ext.length) + ext;
  }
  return cleaned.slice(0, 80);
}

export function parseRemoteStatOutput(stdout) {
  const line = String(stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line || line === "__MISSING__") return { missing: true, invalid: false, size: 0, hasWal: false, fingerprint: "" };
  const mainPart = line.split("|")[0] ?? "";
  const parts = mainPart.split(":");
  const rawSize = (parts[0] ?? "").trim();
  if (!/^\d+$/.test(rawSize)) {
    return { missing: false, invalid: true, size: -1, hasWal: false, fingerprint: "" };
  }
  const size = Number.parseInt(rawSize, 10);
  if (!Number.isSafeInteger(size) || size < 0) {
    return { missing: false, invalid: true, size: -1, hasWal: false, fingerprint: "" };
  }
  const hasWal = line.includes("|wal:");
  return { missing: false, invalid: false, size, hasWal, fingerprint: line };
}

export function parseRemoteB64Transfer(stdout, fallbackExpected) {
  const normalized = String(stdout ?? "").replace(/\r\n/g, "\n");
  const nl = normalized.indexOf("\n");
  if (nl > 0) {
    const head = normalized.slice(0, nl).trim();
    if (/^\d+$/.test(head)) {
      return { expectedBytes: Number.parseInt(head, 10), b64: normalized.slice(nl + 1).trim() };
    }
  }
  return { expectedBytes: fallbackExpected, b64: normalized.trim() };
}

export const remoteStageKey = (file, kind) => JSON.stringify([file.on, file.root ?? null, file.path, kind]);

export class RemoteStageController {
  constructor() {
    this.closed = false;
    this.gen = 0;
    this.opSeq = 0;
    this.busy = false;
    this.dirName = null;
    this.dirPath = null;
    this.dirPromise = null;
    this.fileKey = null;
    this.fingerprint = null;
    this.rev = 0;
    this.stagedPath = null;
    this.stagedKey = null;
    this.replacedPaths = [];
    this.error = null;
  }

  get version() {
    return this.stagedPath ? `${this.rev}:${this.fingerprint || ""}` : "";
  }

  // The dock writes asynchronously. Wait for the helper to consume the replacement.
  retirePrevious() {
    if (!this.replacedPaths.length) return;
    const paths = this.replacedPaths.splice(0);
    exec("/bin/rm", ["-f", "--", ...paths], { timeout: 5000 }).catch(() => {});
  }

  reset() {
    this.gen++;
    this.busy = false;
    this.fileKey = null;
    this.fingerprint = null;
    this.error = null;
    if (this.stagedPath) this.replacedPaths.push(this.stagedPath);
    this.stagedPath = this.stagedKey = null;
    this.retirePrevious();
  }

  async ensureStageDir() {
    if (this.dirPath && this.dirName) return this.dirPath;
    if (this.dirPromise) return this.dirPromise;
    this.dirPromise = (async () => {
      const cacheRoot = `${appHome()}/cache/echo-files`;
      const mkRoot = await exec("/bin/mkdir", ["-p", "-m", "700", cacheRoot], { timeout: 5000 });
      if (mkRoot?.code !== 0) throw new Error("Could not prepare local cache directory.");
      await exec("/bin/chmod", ["700", cacheRoot], { timeout: 5000 }).catch(() => {});
      const mk = await exec("/usr/bin/mktemp", ["-d", `${cacheRoot}/remote-stage-XXXXXX`], { timeout: 5000 });
      if (mk?.code !== 0) throw new Error("Could not create private staging directory.");
      const dir = String(mk.stdout ?? "").trim();
      const name = baseName(dir);
      if (dir !== `${cacheRoot}/${name}` || !REMOTE_STAGE_DIR_RE.test(name)) {
        throw new Error("Invalid private staging directory created.");
      }
      const ch = await exec("/bin/chmod", ["700", dir], { timeout: 5000 });
      if (ch?.code !== 0) {
        await releasePreview(name).catch(() => {});
        throw new Error("Could not enforce private 0700 staging directory permissions.");
      }
      if (this.closed) {
        await releasePreview(name).catch(() => {});
        return null;
      }
      this.dirName = name;
      this.dirPath = dir;
      return dir;
    })();
    try {
      return await this.dirPromise;
    } finally {
      this.dirPromise = null;
    }
  }

  async sync(file, kind, { poll = false, current = () => true, confined = false } = {}) {
    if (this.closed || !file?.path || !file?.on || !kind) return null;
    const key = remoteStageKey(file, kind);
    if (!current() || (this.busy && poll && this.fileKey === key)) return null;
    const myGen = ++this.gen;
    const root = confined ? file.root : "";
    if (confined && (!root || root === "/" || !file.path.startsWith(root + "/"))) {
      this.busy = false;
      this.error = "This linked file points outside the workspace root.";
      return { error: this.error, changed: true };
    }
    const opId = ++this.opSeq;
    if (this.fileKey !== key) {
      this.fileKey = key;
      this.fingerprint = null;
      this.error = null;
    }
    this.busy = true;
    this.error = null;
    const stale = () => this.closed || myGen !== this.gen || !current() || remoteStageKey(file, kind) !== key;
    const remoteArgs = (script, limit = "") => ["-c", confined ? CONFINED_PATH + script : script,
      "stage", file.path, ...(limit || confined ? [limit] : []), ...(confined ? [root] : [])];

    const ownedTemps = [];
    const cleanupOwned = () => {
      if (!ownedTemps.length) return;
      const targets = ownedTemps.splice(0, ownedTemps.length);
      exec("/bin/rm", ["-f", "--", ...targets], { timeout: 5000 }).catch(() => {});
    };

    try {
      // 1. Cheap remote stat fingerprint check (size:ino:subsec_mtime[|wal:...])
      const stRes = await exec("sh", remoteArgs(REMOTE_STAT_SCRIPT), {
        on: file.on,
        timeout: 10000,
      });
      if (stale()) return null;

      const parsedStat = parseRemoteStatOutput(stRes?.stdout);
      if (stRes?.code !== 0 || parsedStat.missing) {
        this.error = `This file is no longer available on ${file.on}.`;
        this.fingerprint = null;
        return { error: this.error, changed: true };
      }
      if (parsedStat.invalid) {
        this.error = `Could not verify remote file size on ${file.on}.`;
        this.fingerprint = null;
        return { error: this.error, changed: true };
      }

      const limit = remoteStageLimitForKind(kind);
      if (parsedStat.size > limit) {
        const limitMb = Math.round(limit / (1024 * 1024));
        this.error = `Remote file (${(parsedStat.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${limitMb} MiB native preview limit. Switch to GPUI or open locally.`;
        this.fingerprint = null;
        return { error: this.error, changed: true };
      }

      // Unchanged remote revision: zero bytes transferred
      if (this.stagedKey === key && this.stagedPath && this.fingerprint && parsedStat.fingerprint === this.fingerprint) {
        return {
          unchanged: true,
          localPath: this.stagedPath,
          stageDir: this.dirPath,
          version: this.version,
          size: parsedStat.size,
        };
      }

      const dir = await this.ensureStageDir();
      if (!dir || stale()) return null;

      const safeName = sanitizeStageFilename(file.path);
      const nextPath = `${dir}/op${opId}-${safeName}`;
      const isSqlite = kind === "table" && isRemoteSqlitePath(file.path);

      // Both binary and text transfers use bounded remote reads (LIMIT + 1), strict framed byte
      // counts, strict base64 decode, mode 0600 atomic write, and post-transfer revision verification.
      let transferRes;
      let snapshotMode = false;
      if (isSqlite) {
        transferRes = await exec("sh", remoteArgs(REMOTE_SQLITE_SNAPSHOT_SCRIPT, String(limit)), {
          on: file.on,
          timeout: 25000,
        });
        if (stale()) return null;
        if (transferRes?.code === 0) {
          snapshotMode = true;
        } else if (transferRes?.code === 27) {
          throw new Error(`Remote SQLite snapshot exceeds the ${Math.round(limit / (1024 * 1024))} MiB preview limit.`);
        } else {
          // Never fall back to an unsynchronized raw copy on SQLite backup failure.
          throw new Error(`Remote SQLite preview on ${file.on} requires python3 with sqlite3 for a consistent WAL-safe snapshot.`);
        }
      } else {
        transferRes = await exec("sh", remoteArgs(REMOTE_B64_SCRIPT, String(limit)), {
          on: file.on,
          timeout: 25000,
        });
        if (stale()) return null;
      }

      if (transferRes?.code === 27) {
        throw new Error(`Remote file grew past the ${Math.round(limit / (1024 * 1024))} MiB native preview limit.`);
      }
      if (transferRes?.code !== 0) {
        throw new Error(`Could not transfer remote file from ${file.on}.`);
      }

      const { expectedBytes, b64 } = parseRemoteB64Transfer(transferRes.stdout, parsedStat.size);
      if (!snapshotMode && expectedBytes !== parsedStat.size) {
        throw new Error("Remote file changed during transfer; will retry on next poll.");
      }
      if (expectedBytes > limit) {
        throw new Error(`Remote file exceeds the ${Math.round(limit / (1024 * 1024))} MiB native preview limit.`);
      }

      const b64Path = `${dir}/op${opId}.b64`;
      ownedTemps.push(b64Path, nextPath);
      await writeTextFile(b64Path, b64, null);
      if (stale()) {
        cleanupOwned();
        return null;
      }
      const dec = await exec(
        "/usr/bin/python3",
        ["-c", LOCAL_DECODE_PY, b64Path, nextPath, String(limit), String(expectedBytes)],
        { timeout: 15000 },
      );
      if (stale()) {
        cleanupOwned();
        return null;
      }
      if (dec?.code !== 0) {
        cleanupOwned();
        throw new Error("Transferred remote file failed integrity or size verification.");
      }

      // Compare remote source revision AFTER transfer before publishing (prevents torn reads under old revision).
      const postStRes = await exec("sh", remoteArgs(REMOTE_STAT_SCRIPT), {
        on: file.on,
        timeout: 10000,
      });
      if (stale()) {
        cleanupOwned();
        return null;
      }
      const postStat = parseRemoteStatOutput(postStRes?.stdout);
      if (postStRes?.code !== 0 || postStat.missing || postStat.invalid) {
        cleanupOwned();
        throw new Error(`Remote file on ${file.on} could not be verified after transfer.`);
      }
      if (!snapshotMode && postStat.fingerprint !== parsedStat.fingerprint) {
        cleanupOwned();
        throw new Error("Remote file changed during transfer; will retry on next poll.");
      }

      // b64Path is unlinked by LOCAL_DECODE_PY; keep nextPath since verification succeeded
      ownedTemps.length = 0;

      const prevPath = this.stagedPath;
      this.rev = opId;
      // For SQLite snapshots that changed concurrently after backup started, clear cached fingerprint
      // so the next poll refreshes cleanly while still displaying the transactionally consistent snapshot.
      this.fingerprint = postStat.fingerprint === parsedStat.fingerprint ? parsedStat.fingerprint : "";
      this.stagedPath = nextPath;
      this.stagedKey = key;
      this.error = null;
      if (prevPath && prevPath !== nextPath) this.replacedPaths.push(prevPath);
      return {
        changed: true,
        localPath: nextPath,
        stageDir: dir,
        version: this.version,
        size: expectedBytes,
      };
    } catch (err) {
      cleanupOwned();
      if (stale()) return null;
      this.error = String(err?.message ?? `Could not stage remote file from ${file.on}.`);
      // Keep the last private file until a replacement has been published or the viewer closes.
      this.fingerprint = null;
      return { error: this.error, changed: true };
    } finally {
      if (myGen === this.gen) this.busy = false;
    }
  }

  async close() {
    this.closed = true;
    this.gen++;
    this.busy = false;
    this.stagedPath = this.stagedKey = null;
    this.replacedPaths.length = 0;
    this.fingerprint = null;
    this.error = null;
    const inflight = this.dirPromise;
    const name = this.dirName;
    this.dirName = null;
    this.dirPath = null;
    if (inflight) {
      await inflight.catch(() => {});
    }
    const finalName = name || this.dirName;
    this.dirName = null;
    this.dirPath = null;
    if (finalName && REMOTE_STAGE_DIR_RE.test(finalName)) {
      await releasePreview(finalName).catch(() => {});
    }
  }
}
