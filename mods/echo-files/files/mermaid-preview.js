// Mermaid fences in Markdown previews render through the local mmdr binary
// via render_mermaid.py — never the network, a browser or Mermaid.js. Each
// viewer owns one MermaidPreview: jobs run one at a time, results are keyed
// by the diagram's own source and theme so identical blocks share a PNG, and
// a reply that lands after the file switched, the fence changed or the
// viewer closed releases only its own asset.
import { appHome } from "herdr";
import { visibleExec } from "../hig-ui.js";
import { releasePreview } from "./viewer-reads.js";

const MERMAID_HELPER = () => `${appHome()}/mods/echo-files/render_mermaid.py`;
const MERMAID_ASSET = /^cache\/echo-files\/mermaid-[A-Za-z0-9_-]+\.png$/;
export const MAX_MERMAID = 16;

// Short race guard only — the real cache key is the source itself. The helper
// re-derives this from the file's own lines and refuses a block that moved or
// changed while its job sat in the queue.
const fingerprint = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
};

const keyOf = (block, theme) => `${block.source}\0${theme}`;

export class MermaidPreview {
  constructor() {
    this.closed = false;
    this.path = null; // the file these results/jobs belong to; null: nothing wanted
    this.blocks = null; // the parsed-blocks array last reconciled — an identity marker
    this.theme = null;
    this.epoch = 0;
    this.results = new Map(); // `${source}\0${theme}` -> {asset,width,height} | {error,startLine,endLine}
    this.queue = [];
    this.keep = new Map(); // the keys the current file/palette wants → newest block
    this.flying = null; // the job mid-render, so one source never renders twice at once
    this.working = null; // a Promise the pump resolves on drain, for close()
    this.releasing = new Set();
  }

  state(block, theme) {
    // Results are keyed by source and theme, so identical fences share one
    // outcome wherever each copy sits — a failure is never pending forever.
    return this.results.get(keyOf(block, theme)) ?? null;
  }

  // Reconcile once per changed input: file path, the parsed-blocks array and
  // the theme compare as references — an unchanged poll never builds a string
  // out of the text, let alone a subprocess.
  sync(file, blocks, light, cx) {
    if (this.closed || !file || file.on) return;
    const theme = light ? "modern" : "dark";
    if (file.path === this.path && blocks === this.blocks && theme === this.theme) return;
    // The file moved on: queued work and kept rasters for it are obsolete.
    if (file.path !== this.path) this.retire();
    this.path = file.path;
    this.blocks = blocks;
    this.theme = theme;
    const byKey = new Map(
      blocks
        .filter((block) => block.type === "mermaid")
        .slice(0, MAX_MERMAID)
        .map((block) => [keyOf(block, theme), block]),
    );
    this.keep = byKey;
    for (const [key, result] of this.results) {
      if (this.keep.has(key)) continue;
      this.results.delete(key);
      if (result.asset) this.release(result.asset);
    }
    // Queued jobs adopt the freshest coordinates for their source.
    this.queue = this.queue.filter((job) => byKey.has(job.k));
    for (const job of this.queue) job.block = byKey.get(job.k);
    for (const [k, block] of byKey) {
      const have = this.results.get(k);
      if (have?.asset) continue; // drawn already — identical diagrams share one raster
      // A failure at these exact lines was deterministic; a moved fence retries.
      if (have && have.startLine === block.startLine && have.endLine === block.endLine) continue;
      // It moved since that failure: the old-coordinate error is stale, so it
      // leaves before the retry is queued rather than showing mid-render.
      if (have) this.results.delete(k);
      const flying = this.flying?.k === k && this.flying.epoch === this.epoch;
      if (flying || this.queue.some((job) => job.k === k)) continue;
      this.queue.push({ k, file, block, theme, epoch: this.epoch });
    }
    if (this.queue.length && !this.working) this.pump(cx);
  }

  // cx.spawn returns a native Task, not a Promise: the sentinel installed
  // before spawning is what close() waits on, and the loop drains the queue
  // so jobs pushed mid-render are picked up without a second subprocess.
  pump(cx) {
    let done;
    this.working = new Promise((resolve) => (done = resolve));
    cx.spawn(async (c) => {
      try {
        while (!this.closed && this.queue.length) {
          const job = this.queue.shift();
          this.flying = job;
          let out;
          try {
            out = await visibleExec(
              "python3",
              ["-B", MERMAID_HELPER(), job.file.path, String(job.block.startLine), String(job.block.endLine), fingerprint(job.block.source), job.theme],
              { timeout: 20000 },
            );
          } catch {
            out = null;
          }
          this.flying = null;
          const result = this.decoded(out);
          if (this.closed || job.epoch !== this.epoch || !this.keep.has(job.k)) {
            // Late: the file or fence moved on, or the viewer is gone. Only
            // this job's own asset is released — never a glob, never another's.
            if (result.asset) this.release(result.asset);
            continue;
          }
          if (result.asset) {
            const prior = this.results.get(job.k);
            if (prior?.asset && prior.asset !== result.asset) this.release(prior.asset);
            this.results.set(job.k, { asset: result.asset, width: result.width, height: result.height });
          } else {
            // A stale-coordinate failure doesn't settle a moved fence: requeue
            // it once at the lines the newest parse gave it, and leave the
            // old-coordinate error unpublished while that retry is pending.
            const now = this.keep.get(job.k);
            if (now && (now.startLine !== job.block.startLine || now.endLine !== job.block.endLine)) {
              if (!this.queue.some((queued) => queued.k === job.k))
                this.queue.push({ k: job.k, file: job.file, block: now, theme: job.theme, epoch: this.epoch });
            } else {
              this.results.set(job.k, { error: this.message(out), startLine: job.block.startLine, endLine: job.block.endLine });
            }
          }
          c.notify();
        }
      } finally {
        this.working = null;
        done();
      }
    });
  }

  decoded(out) {
    if (out?.code !== 0) return {};
    try {
      const parsed = JSON.parse(out.stdout);
      const { asset, width, height } = parsed ?? {};
      if (MERMAID_ASSET.test(asset) && Number.isFinite(width) && Number.isFinite(height)
        && width > 0 && width <= 2048 && height > 0 && height <= 2048)
        return { asset, width, height };
    } catch {}
    return {};
  }

  // The helper's own lines are already user-safe; anything else says little.
  message(out) {
    const line = String(out?.stderr ?? "").trim().split("\n")[0] ?? "";
    return line || "This diagram could not be rendered.";
  }

  release(relative) {
    if (typeof relative !== "string" || !MERMAID_ASSET.test(relative)) return;
    this.track(releasePreview(relative).catch(() => {}));
  }

  track(promise) {
    const tracked = promise.finally(() => this.releasing.delete(tracked));
    this.releasing.add(tracked);
  }

  // The viewed file changed or stopped wanting diagrams: pending jobs die
  // with their epoch and every kept raster is released, while an in-flight
  // job cleans up its own reply. Every marker clears, so a file that comes
  // back unchanged is reconciled from scratch rather than seen as settled.
  retire() {
    this.epoch++;
    this.queue = [];
    this.keep = new Map();
    this.path = null;
    this.blocks = null;
    this.theme = null;
    for (const [key, result] of this.results) {
      this.results.delete(key);
      if (result.asset) this.release(result.asset);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.retire();
    if (this.working) await this.working.catch(() => {});
    while (this.releasing.size) await Promise.all([...this.releasing]);
  }
}
