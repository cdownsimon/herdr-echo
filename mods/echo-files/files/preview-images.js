// Image previews can only load files under Herdr's home, so every local image a
// viewer shows is copied into this mod's cache. Each viewer instance owns a
// PreviewImages: its copies carry a random session prefix — never a viewer id
// or a source name — and a fresh versioned name on every write, so a copy on
// screen is never replaced under the reader and no prop can aim elsewhere.
import { appHome } from "herdr";
import { visibleExec } from "../hig-ui.js";
import { releasePreview } from "./viewer-reads.js";
import { isImage } from "./model.js";

const DIR = "cache/echo-files";

// $1 source, $2 previous copy (or empty), $3 fresh candidate,
// optional $4 maxSide (inline Markdown preview cap), $5 previous source stamp.
// Standalone previews ($4 empty) compare exact bytes and copy verbatim.
// Inline Markdown previews ($4 set) report natural pixel dimensions so the
// viewer can reserve an aspect-ratio frame (preventing 0px layout collapses
// during decode or host texture eviction) and downscale oversized static
// rasters in the cache copy so huge screenshots don't thrash the GPU cache.
const COPY_IMAGE = `umask 077
src="$1"; prev="$2"; dst="$3"; max="$4"; pstamp="$5"
if [ -z "$max" ]; then
  if [ -n "$prev" ] && cmp -s -- "$src" "$prev"; then printf same; exit 0; fi
  mkdir -p -- "$(dirname -- "$dst")" && cp -- "$src" "$dst"
  exit $?
fi
[ -r "$src" ] || exit 1
stamp=$(stat -f '%Fm:%z:%i' -- "$src" 2>/dev/null || stat -c '%Y:%s:%i' -- "$src" 2>/dev/null || true)
if [ -n "$prev" ] && [ -f "$prev" ]; then
  if [ -n "$pstamp" ] && [ -n "$stamp" ] && [ "$stamp" = "$pstamp" ]; then printf same; exit 0; fi
  if [ -z "$pstamp" ] && cmp -s -- "$src" "$prev"; then printf same; exit 0; fi
fi
mkdir -p -- "$(dirname -- "$dst")" && cp -- "$src" "$dst" || exit 1
w=""; h=""; scaled=0
case "$dst" in
  *.png)
    hdr=$(dd if="$dst" bs=24 count=1 2>/dev/null | od -An -tu1 -v 2>/dev/null)
    set -- $hdr
    if [ "$#" -ge 24 ] && [ "$1" = 137 ] && [ "$2" = 80 ] && [ "$3" = 78 ] && [ "$4" = 71 ]; then
      w=$(( (\${17}*16777216) + (\${18}*65536) + (\${19}*256) + \${20} ))
      h=$(( (\${21}*16777216) + (\${22}*65536) + (\${23}*256) + \${24} ))
    fi
    ;;
  *.jpg|*.jpeg|*.bmp|*.gif|*.webp)
    if [ -x /usr/bin/sips ]; then
      info=$(/usr/bin/sips -g pixelWidth -g pixelHeight "$dst" 2>/dev/null || true)
      w=$(printf '%s\\n' "$info" | awk '/pixelWidth:/{print $2; exit}')
      h=$(printf '%s\\n' "$info" | awk '/pixelHeight:/{print $2; exit}')
    fi
    ;;
esac
case "$w:$h" in *[!0-9:]*|:|*:|*:) w=""; h="";; esac
case "$dst" in
  *.png|*.jpg|*.jpeg|*.bmp)
    if [ -x /usr/bin/sips ] && [ -n "$w" ] && [ -n "$h" ]; then
      if [ "$w" -gt "$max" ] || [ "$h" -gt "$max" ]; then
        if /usr/bin/sips -Z "$max" "$dst" >/dev/null 2>&1; then
          scaled=1
        else
          cp -f -- "$src" "$dst" || exit 1
        fi
      fi
    fi
    ;;
esac
if [ -n "$w" ] && [ -n "$h" ] && [ "$w" -gt 0 ] && [ "$h" -gt 0 ]; then
  printf 'meta:%s:%s:%s:%s' "$w" "$h" "$scaled" "$stamp"
elif [ -n "$stamp" ]; then
  printf 'meta:0:0:0:%s' "$stamp"
fi`;

function parseCopyMeta(stdout) {
  if (typeof stdout !== "string" || !stdout.startsWith("meta:")) return null;
  const parts = stdout.slice(5).split(":");
  if (parts.length < 4) return null;
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  const downscaled = parts[2] === "1";
  const stamp = parts.slice(3).join(":") || null;
  return {
    dims: Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null,
    downscaled,
    stamp,
  };
}

export class PreviewImages {
  constructor() {
    this.prefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.seq = 0;
    this.slots = new Map();
    this.releasing = new Set();
    this.closed = false;
  }

  // null until a copy finished, false when the source can't be read, else the
  // relative cache name to hand to image().
  state(path) {
    return this.slots.get(path)?.shown ?? null;
  }

  // Natural { width, height } pixel dimensions when known, else null.
  dimensions(path) {
    return this.slots.get(path)?.dims ?? null;
  }

  busy(path) {
    return Boolean(this.slots.get(path)?.task);
  }

  // One copy job per source path; resolves true when what state() reports changed.
  read(path, options = {}) {
    let slot = this.slots.get(path);
    if (slot?.task) return slot.task;
    if (this.closed || !isImage(path)) return Promise.resolve(false);
    if (!slot) {
      slot = { copy: null, shown: null, dims: null, downscaled: false, stamp: null, maxSide: 0, task: null };
      this.slots.set(path, slot);
    }
    const maxSide = Number.isFinite(options?.maxSide) && options.maxSide > 0 ? Math.round(options.maxSide) : 0;
    const ext = path.split(".").pop().toLowerCase();
    const candidate = `${DIR}/${this.prefix}-${++this.seq}.${ext}`;
    const previous = slot.copy;
    const prevStamp = maxSide > 0 && slot.downscaled && slot.maxSide === maxSide ? (slot.stamp ?? "") : "";
    const task = this.copy(path, slot, previous, candidate, maxSide, prevStamp);
    slot.task = task;
    task.finally(() => {
      if (slot.task === task) slot.task = null;
    });
    return task;
  }

  async copy(path, slot, previous, candidate, maxSide = 0, prevStamp = "") {
    const argv = ["-c", COPY_IMAGE, "copy-image", path, previous ? `${appHome()}/${previous}` : "", `${appHome()}/${candidate}`];
    if (maxSide > 0) argv.push(String(maxSide), prevStamp);
    const result = await visibleExec("sh", argv, {}).catch(() => null);
    if (this.slots.get(path) !== slot) {
      // The viewer moved on while the shell worked; the fresh file has no owner.
      if (result?.stdout !== "same") this.release(candidate);
      return false;
    }
    if (result?.code === 0 && result.stdout === "same") {
      const changed = slot.shown !== previous;
      slot.shown = previous;
      return changed;
    }
    if (result?.code === 0) {
      const meta = parseCopyMeta(result.stdout);
      slot.copy = candidate;
      slot.dims = meta?.dims ?? null;
      slot.downscaled = Boolean(meta?.downscaled);
      slot.stamp = meta?.stamp ?? null;
      slot.maxSide = maxSide;
      const changed = slot.shown !== candidate;
      slot.shown = candidate;
      if (previous) this.release(previous);
      return changed;
    }
    // A failed copy can leave a partial candidate; the shown copy stays for the
    // next byte compare but the view reports the file unavailable.
    this.release(candidate);
    const changed = slot.shown !== false;
    slot.shown = false;
    return changed;
  }

  // Deletions only ever name a file this class generated: no globs, no folders.
  release(relative) {
    if (typeof relative !== "string" || !relative.startsWith(`${DIR}/`)) return;
    this.track(releasePreview(relative).catch(() => {}));
  }

  track(promise) {
    const tracked = promise.finally(() => this.releasing.delete(tracked));
    this.releasing.add(tracked);
  }

  // Sources the viewer still needs; everything else loses its copy now, while a
  // running job's own cleanup stays tracked for close() to await.
  retain(paths) {
    const keep = new Set(paths);
    for (const [path, slot] of this.slots) {
      if (keep.has(path)) continue;
      this.slots.delete(path);
      if (slot.copy) this.release(slot.copy);
      if (slot.task) this.track(slot.task);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.retain([]);
    while (this.releasing.size) await Promise.all([...this.releasing]);
  }
}
