// A local PDF shown one raster page at a time. The Python helper owns a
// private pdf-view-* directory per viewer (--new allocates, --close retires
// the whole directory at once); this class owns the requested page, the
// rendered asset and the session token. Hidden cleanup transfers to the Files worker.
import { ScrollHandle } from "gpui-base";
import { appHome } from "herdr";
import { stopScrollThumbs, visibleExec } from "../hig-ui.js";
import { releasePreview } from "./viewer-reads.js";
import { PdfViewport } from "../views/pdf-viewport.js";
import { PdfPages } from "../views/pdf-pages.js";

export const isPdf = (path) => /\.pdf$/i.test(path ?? "");

const HELPER = () => `${appHome()}/mods/echo-files/render_pdf.py`;
const SESSION = /^pdf-view-[A-Za-z0-9_-]{8,32}$/;
// The only shape the helper is allowed to return as an asset name: a page
// inside this viewer's own session directory.
const ASSET = /^cache\/echo-files\/(pdf-view-[A-Za-z0-9_-]{8,32})\/(pdf-[A-Za-z0-9_-]+\.png)$/;
const PYTHON_MISSING =
  "PDF previews need Python 3. Install it, then Retry - or open the file in its default app.";
const missingPython = (error) =>
  /cannot start python3|program not found|(?:ENOENT|No such file).*python3/i.test(String(error));
const MAX_CACHED = 10;

const makePdfSessionToken = () =>
  `pdf-view-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export class PdfPreview {
  constructor(file, cx) {
    this.file = file;
    this.page = 1; // The page being asked for.
    this.total = 0;
    this.shown = 0; // The page the asset actually contains.
    this.asset = null;
    this.assetSize = null;
    this.sizes = new Map(); // page -> { width, height }
    this.version = "";
    this.error = null;
    this.pending = null;
    this.closed = false;
    this.session = null;
    this.pendingSession = null;
    // In-memory page index for completed rasters of this
    // document, this session, this viewer. Nothing is written outside it.
    this.cache = new Map(); // page -> asset, insertion order is recency
    this.epoch = 0; // bumped on every invalidation; stale replies die with it
    this.direction = 1; // last navigation direction, for the one warm neighbor
    this.preloadTimer = null;
    this.warming = null; // {page, version, session, total, epoch} while a warm runs
    // The last raster stays on screen through a turn; a slow turn raises a
    // quiet toolbar hint after 300 ms, without showing an activity indicator or blank canvas.
    this.lastPresented = 0;
    this.hintTimer = null;
    this.waitingHint = false;
    // A raster whose PNG exists but whose native pixels are not proven yet:
    // {page, asset, epoch}. The view mounts an invisible probe for it and
    // only finishDecode's positive size moves it on screen — a Poppler file
    // that never decoded can never paint a blank frame over the old page.
    this.decode = null;
    this.copyingText = false;
    this.copiedPage = null;
    this.copyTimer = null;
    this.copyReceipt = null;
    this.textMode = false;
    this.textCache = new Map();
    this.loadingText = false;
    this.textError = null;
    this.textScroll = ScrollHandle.new();
    this.viewport = new PdfViewport(this, cx);
    this.pages = new PdfPages(this);
  }

  // Navigation is paused while the requested page is not yet on screen; the
  // periodic stat check leaves a displayed page fully usable.
  busy() {
    return !this.asset || this.shown !== this.page;
  }

  // The poll's entry point and the first render. pending is marked before
  // anything yields so a second call can't start a parallel job; the async
  // work runs on the task's own cx, never the event one.
  // The requested page is already rendering speculatively under the live
  // version: let that worker publish it rather than start a duplicate. A
  // displayed page still gets its stat check, and an unrelated warm never
  // suppresses the foreground.
  waitingForWarm() {
    const w = this.warming;
    return (
      w !== null &&
      w.epoch === this.epoch &&
      w.page === this.page &&
      w.version === this.version &&
      w.session === this.session &&
      this.shown !== this.page
    );
  }

  refresh(cx) {
    if (this.closed || this.pending || !this.file || this.file.on || this.error) return;
    if (this.waitingForWarm()) return;
    this.pending = true;
    cx.spawn(async (taskCx) => {
      try {
        await this.poll(taskCx);
      } catch {
        this.fail("The PDF renderer could not start.", taskCx);
      } finally {
        this.pending = null;
      }
    });
  }

  go(page, cx) {
    if (this.closed || this.error) return;
    const wanted = Math.floor(page);
    if (!Number.isFinite(wanted)) return;
    const target = this.total > 0 ? Math.min(this.total, Math.max(1, wanted)) : Math.max(1, wanted);
    if (target === this.page) return;
    const dir = Math.sign(target - this.page);
    if (dir) this.direction = dir;
    this.clearHint();
    if (this.preloadTimer) {
      this.preloadTimer.cancel();
      this.preloadTimer = null;
    }
    this.page = target;
    this.error = null;
    this.decode = null; // a staged candidate belonged to the old request
    if (this.textMode) {
      this.textError = null;
      this.loadPageText(cx, target);
    }
    // A hit stages synchronously; a miss keeps the current page on screen
    // until the replacement is ready — present() owns the hand-off.
    if (this.showCached(target, cx)) return;
    this.armHint(cx);
    cx.notify();
    if (!this.pending) this.refresh(cx); // a pending poll redirects on its own
  }

  retry(cx) {
    if (this.closed || !this.error) return;
    if (/preview is no longer available/i.test(this.error)) {
      this.session = null;
      this.pendingSession = makePdfSessionToken();
    }
    this.error = null;
    cx.notify();
    this.refresh(cx);
  }

  fail(message, cx) {
    if (this.closed) return;
    if (this.preloadTimer) {
      this.preloadTimer.cancel();
      this.preloadTimer = null;
    }
    // Nothing is trustworthy now: Retry must re-render, never answer
    // {same:true} against a page that is gone.
    this.clearCache();
    if (this.error !== message) {
      this.error = message;
      cx.notify();
    }
  }

  // Retire a session directory through the helper; fire and forget.
  retire(name) {
    if (typeof name === "string" && SESSION.test(name))
      releasePreview(name).catch(() => {});
  }

  // Only ever removes a page inside this viewer's own live session.
  release(relative) {
    const match = typeof relative === "string" && relative.match(ASSET);
    if (match && match[1] === this.session)
      return releasePreview(relative).catch(() => {});
    return Promise.resolve();
  }

  // The only way a raster reaches the screen: foreground publish, cache hit
  // and promoted warm all funnel through here — and every one of them
  // stages a decode candidate instead of swapping. The PNG is remembered at
  // once (it costs no render to revisit) but the probe in the view must
  // report a positive native size before finishDecode hands the page over;
  // until then the prior page, label and transform hold.
  present(page, asset, cx) {
    if (this.decode?.page === page && this.decode.asset === asset) return;
    this.remember(page, asset);
    if (this.shown === page && this.asset === asset) {
      // Re-visiting the asset already on screen needs no native round trip.
      this.decode = null;
      this.assetSize = this.sizes.get(page) ?? this.assetSize;
      this.clearHint();
      this.viewport.setContent(this.asset, { intrinsicSize: this.assetSize }, cx);
      cx.notify();
      this.planPreload(cx);
      return;
    }
    const stale = this.decode && this.decode.asset !== asset ? this.decode.asset : null;
    this.decode = { page, asset, epoch: this.epoch };
    // A superseded candidate that neither the cache nor the canvas still
    // owns is released; remembered rasters stay for later hits.
    if (stale && stale !== this.asset && !this.cachedAsset(stale)) this.release(stale);
    this.armHint(cx);
    cx.notify();
  }

  // The probe's report. Only a positive size for the live candidate under
  // the live request and epoch is a real publish; anything else is dropped
  // so a stale, redirected or invalidated raster can't flash.
  finishDecode(candidate, size, cx) {
    if (
      this.closed ||
      this.error ||
      this.decode !== candidate ||
      this.epoch !== candidate.epoch ||
      this.page !== candidate.page ||
      !(size?.width > 0 && size?.height > 0)
    )
      return;
    const prior = this.asset;
    const tracked = prior !== null && prior !== candidate.asset && this.cachedAsset(prior);
    this.decode = null;
    this.clearHint();
    this.asset = candidate.asset;
    this.shown = candidate.page;
    const dims = { width: size.width, height: size.height };
    this.sizes.set(candidate.page, dims);
    this.assetSize = dims;
    // A real turn refits; a same-page republish keeps the user's zoom. The
    // last presented page number survives invalidation so a version change
    // mid-turn still counts as a turn.
    if (this.lastPresented && this.lastPresented !== candidate.page) this.viewport.reset();
    this.lastPresented = candidate.page;
    if (prior && prior !== candidate.asset && !tracked) this.release(prior);
    this.pages.reveal();
    this.viewport.setContent(this.asset, { intrinsicSize: this.assetSize }, cx);
    cx.notify();
    this.planPreload(cx);
  }

  // The slow-turn hint lives in the toolbar, not the canvas.
  clearHint() {
    this.hintTimer?.cancel();
    this.hintTimer = null;
    this.waitingHint = false;
  }

  armHint(cx) {
    // One armed timer or an already-raised flag covers the whole wait —
    // staging a raster mid-turn never resets the 300 ms clock.
    if (!this.asset || this.shown === this.page || this.hintTimer || this.waitingHint) return;
    const target = this.page;
    this.hintTimer = cx.timer.after(300, (c) => {
      this.hintTimer = null;
      if (!this.closed && !this.error && this.asset && this.page === target && this.shown !== target) {
        this.waitingHint = true;
        c.notify();
      }
    });
  }

  // Drop every raster this viewer knows about, displayed included — anything
  // less leaves a stale page that a later stat could answer {same:true} for.
  // Bumping the epoch retires replies already in flight.
  clearCache(cx = null) {
    this.epoch++;
    this.clearHint();
    const retired = new Set(this.cache.values());
    if (this.asset) retired.add(this.asset);
    if (this.decode?.asset) retired.add(this.decode.asset);
    for (const asset of retired) this.release(asset);
    this.cache.clear();
    this.sizes.clear();
    this.textCache.clear();
    this.textError = null;
    this.asset = null;
    this.assetSize = null;
    this.shown = 0;
    this.decode = null;
    this.version = "";
    this.viewport?.setContent?.(null, null, cx);
  }

  // Cache a completed raster of the live version; recency is insertion order.
  remember(page, asset) {
    const old = this.cache.get(page);
    if (old === asset) {
      this.cache.delete(page);
      this.cache.set(page, asset);
      return;
    }
    // A raster still on screen or still being probed is not freed here;
    // the swap in finishDecode or a later invalidation retires it.
    if (old && old !== this.asset && old !== this.decode?.asset) this.release(old);
    this.cache.delete(page);
    this.cache.set(page, asset);
    while (this.cache.size > MAX_CACHED) {
      let evicted = false;
      for (const key of this.cache.keys()) {
        if (key !== this.shown && key !== this.decode?.page) {
          const gone = this.cache.get(key);
          this.cache.delete(key);
          this.release(gone);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  // Serve a remembered raster: synchronous, never a render.
  showCached(page, cx) {
    const asset = this.cache.get(page);
    if (!asset) return false;
    this.present(page, asset, cx); // remember() touches recency
    return true;
  }

  // After a page is visible, warm exactly one neighbor in the direction of
  // travel — deferred to the next event-loop turn so the visible page paints
  // first and same-tick navigation collapses into one speculative job.
  planPreload(cx) {
    if (this.preloadTimer) {
      this.preloadTimer.cancel();
      this.preloadTimer = null;
    }
    if (this.closed || this.error || !this.session || !this.version || !this.asset || this.shown !== this.page || this.warming) return;
    const target = this.page + this.direction;
    if (target < 1 || (this.total > 0 && target > this.total) || this.cache.has(target)) return;
    this.preloadTimer = cx.timer.after(0, (timerCx) => {
      this.preloadTimer = null;
      this.warm(target, timerCx);
    });
  }

  // The speculative read. Everything it observes is checked against the live
  // state before it can publish, cache, or delete anything.
  warm(target, cx) {
    if (this.closed || this.error || this.warming || !this.session || !this.asset || this.shown !== this.page) return;
    if (target !== this.page + this.direction || this.cache.has(target)) {
      this.planPreload(cx); // navigation moved on: evaluate the real neighbor
      return;
    }
    const token = { page: target, version: this.version, session: this.session, total: this.total, epoch: this.epoch };
    this.warming = token;
    cx.spawn(async (taskCx) => {
      let out = null;
      try {
        out = await this.readPage(target, token.version, token.total, 0, token.session);
      } catch {
        out = null;
      }
      if (this.warming === token) this.warming = null;
      if (this.closed || this.session !== token.session) return; // --close owns the files
      if (token.epoch !== this.epoch) {
        // Invalidated while it ran: the reply predates the live cache.
        if (out?.asset) this.release(out.asset);
        this.planPreload(taskCx);
        return;
      }
      if (!out || out.same) {
        // A speculative failure stays silent and is never retried in a loop;
        // a target the user is waiting on falls back to the foreground lane.
        if (this.page === target) this.refresh(taskCx);
        else if (this.page + this.direction !== target) this.planPreload(taskCx);
        return;
      }
      if (out.version !== this.version) {
        this.release(out.asset);
        if (token.version === this.version) {
          // The source changed under the warm: old rasters are unsafe.
          this.clearCache(taskCx);
          taskCx.notify(); // the displayed page is gone too
          this.refresh(taskCx);
        } else {
          // The token predates the current version: discard only, never
          // invalidate the newer cache — but re-arm the real neighbor.
          this.planPreload(taskCx);
        }
        return;
      }
      if (this.page === target) {
        // Promoted by navigation: publish it like a foreground result.
        this.total = out.total;
        this.present(target, out.asset, taskCx);
        return;
      }
      if (target === this.page + this.direction) this.remember(target, out.asset);
      else this.release(out.asset); // no longer requested, no longer a neighbor
      this.planPreload(taskCx); // re-evaluate the latest neighbor once
    });
  }

  cachedAsset(relative) {
    for (const asset of this.cache.values()) if (asset === relative) return true;
    return false;
  }

  async open(cx) {
    const hint = makePdfSessionToken();
    this.pendingSession = hint;
    let opened;
    try {
      opened = await visibleExec("python3", ["-B", HELPER(), "--new", hint], { timeout: 15000 });
    } catch (error) {
      if (this.pendingSession === hint) this.pendingSession = null;
      this.fail(missingPython(error) ? PYTHON_MISSING : "The PDF renderer could not start.", cx);
      return false;
    }
    if (this.pendingSession === hint) this.pendingSession = null;
    let payload = null;
    try {
      payload = JSON.parse(opened.stdout);
    } catch {
      payload = null;
    }
    const name = payload?.session ?? null;
    if (opened.code !== 0) {
      this.fail(opened.stderr?.trim() || "The PDF preview cache could not be opened.", cx);
      return false;
    }
    if (typeof name !== "string" || !SESSION.test(name)) {
      this.fail("The PDF renderer gave an unusable answer.", cx);
      return false;
    }
    if (this.closed || payload?.retired) {
      if (!payload?.retired) this.retire(name); // closed while the session was being allocated
      return false;
    }
    this.session = name;
    return true;
  }

  // One helper round trip: exec, decode, validate. Returns {same:true} or the
  // validated page data; everything else throws a short user-safe message.
  // A malformed payload inside our own session is released, foreign names are
  // never touched.
  async readPage(requested, version, total, shown, session) {
    let result;
    try {
      result = await visibleExec(
        "python3",
        ["-B", HELPER(), this.file.path, String(requested), version, String(total), String(shown), session],
        { timeout: 45000 },
      );
    } catch (error) {
      throw new Error(missingPython(error) ? PYTHON_MISSING : "The PDF renderer could not start.");
    }
    if (result.code !== 0) {
      const msg = result.stderr?.trim() || "This PDF can't be shown here.";
      if (!this.closed && /preview is no longer available/i.test(msg)) {
        this.session = null;
        this.pendingSession = makePdfSessionToken();
      }
      throw new Error(msg);
    }
    let out;
    try {
      out = JSON.parse(result.stdout);
    } catch {
      out = null;
    }
    if (out?.same === true) return { same: true };
    const rVersion =
      typeof out?.version === "string" && out.version.length > 0 && out.version.length <= 256
        ? out.version
        : null;
    const page = Number.isSafeInteger(out?.page) ? out.page : 0;
    const rTotal = Number.isSafeInteger(out?.total) ? out.total : 0;
    const match = typeof out?.asset === "string" && out.asset.match(ASSET);
    const asset = match && match[1] === session ? out.asset : null;
    if (!rVersion || rTotal <= 0 || page < 1 || page !== Math.min(requested, rTotal) || !asset) {
      if (asset) this.release(asset);
      throw new Error("The PDF renderer gave an unusable answer.");
    }
    return { page, total: rTotal, asset, version: rVersion };
  }

  async poll(cx) {
    if (!this.session && !(await this.open(cx))) return;
    while (!this.closed && !this.error) {
      // A promoted warm publishes the target itself — never run a second
      // render for it alongside.
      if (this.waitingForWarm()) return;
      const requested = this.page;
      const epoch = this.epoch;
      // A staged candidate's raster is already on disk: name it as "shown"
      // so a stat poll answers {same:true} instead of rendering it again.
      const knownShown = this.decode?.page === requested ? requested : this.shown;
      let out;
      try {
        out = await this.readPage(requested, this.version, this.total, knownShown, this.session);
      } catch (error) {
        if (this.closed || epoch !== this.epoch) continue;
        // A failed read for a superseded request must not error a page the
        // user has already moved to.
        if (requested !== this.page) {
          if (this.decode?.page === this.page) return; // the live request already has its raster
          if ((this.asset && this.shown === this.page) || this.cache.has(this.page)) return;
          continue;
        }
        this.fail(error.message, cx);
        return;
      }
      if (this.closed) return; // --close removed the whole session already
      if (epoch !== this.epoch) {
        // Invalidated while it ran: the reply predates the live cache.
        if (out?.asset) this.release(out.asset);
        continue;
      }
      if (out.same === true) {
        // Valid for the page on screen or the staged candidate: the raster
        // it answers for is already on disk, so a stat never re-renders it.
        // A request made during a stat check falls through. The version is
        // proven unchanged, so a cached target is served from memory.
        if (requested !== this.page) {
          if (this.decode?.page === this.page) return; // live request is staged
          if (this.asset && this.shown === this.page) return; // already displayed
          if (this.cache.has(this.page)) {
            this.showCached(this.page, cx);
            return;
          }
          continue;
        }
        if (this.asset && this.shown === this.page) return;
        if (this.decode?.page === this.page) return; // on disk, awaiting paint
        this.fail("The PDF renderer gave an unusable answer.", cx);
        return;
      }
      const moved = out.version !== this.version;
      if (moved) {
        // The file changed under us: every raster made for the old version
        // is unsafe, displayed included — shown resets to 0 so the next
        // helper read can never answer {same:true} for a stale page.
        this.clearCache(cx);
        this.version = out.version;
        this.total = out.total;
        cx.notify(); // the canvas just lost its page
      }
      if (this.page > out.total) this.page = out.total; // The helper clamped a shrunken document.
      if (out.page !== this.page) {
        // Rendered for a superseded request.
        if (moved) {
          this.release(out.asset); // discard and re-render at the live version
          continue;
        }
        if (this.cache.has(this.page)) {
          // Show the target first so eviction can never drop it, then keep
          // the superseded render as a free raster under the live version.
          this.showCached(this.page, cx);
          this.remember(out.page, out.asset);
          return;
        }
        this.remember(out.page, out.asset);
        continue;
      }
      // Adopt the metadata only with the page that is actually displayed.
      this.version = out.version;
      this.total = out.total;
      this.present(out.page, out.asset, cx);
      return;
    }
  }

  toggleTextMode(cx) {
    if (this.closed || this.error) return;
    this.textMode = !this.textMode;
    this.textError = null;
    if (this.textMode) {
      this.loadPageText(cx, this.shown > 0 ? this.shown : this.page);
    } else {
      this.viewport?.notifyCanvas?.(cx);
    }
    cx?.notify?.();
  }

  loadPageText(cx, targetPage = this.shown > 0 ? this.shown : this.page) {
    if (this.closed || !this.file || this.file.on || this.error) return Promise.resolve();
    const page = Math.max(1, Math.floor(targetPage || 1));
    if (this.textCache.has(page)) {
      this.loadingText = false;
      this.textError = null;
      cx?.notify?.();
      return Promise.resolve();
    }
    const expectedVersion = this.version || "";
    const epoch = this.epoch;
    this.loadingText = true;
    this.textError = null;
    cx?.notify?.();
    const run = async (taskCx) => {
      try {
        const args = ["-B", HELPER(), "--text", this.file.path, String(page)];
        if (expectedVersion) args.push(expectedVersion);
        const result = await visibleExec("python3", args, { timeout: 15000 });
        if (this.closed || epoch !== this.epoch) return;
        if (result.code !== 0) {
          this.textError = result.stderr?.trim() || "Could not extract text from this page.";
          return;
        }
        let out = null;
        try { out = JSON.parse(result.stdout); } catch {}
        if (expectedVersion && out?.version && out.version !== expectedVersion) {
          this.textError = "This PDF changed while it was being read.";
          return;
        }
        const text = typeof out?.text === "string" ? out.text.trim() : "";
        this.textCache.set(page, text);
        this.textError = null;
      } catch {
        if (!this.closed && epoch === this.epoch) {
          this.textError = "Could not extract text from this page.";
        }
      } finally {
        if (epoch === this.epoch) this.loadingText = false;
        if (!this.closed) taskCx?.notify?.();
      }
    };
    if (typeof cx?.spawn === "function") {
      let done;
      const promise = new Promise((r) => { done = r; });
      cx.spawn(async (taskCx) => {
        try { await run(taskCx); } finally { done(); }
      });
      return promise;
    }
    return run(cx);
  }

  copyPageText(cx) {
    if (this.closed || this.copyingText || !this.file || this.file.on || this.error) return Promise.resolve();
    const page = this.shown > 0 ? this.shown : this.page;
    if (this.textCache.has(page)) {
      const cached = this.textCache.get(page);
      if (!cached) {
        this.setCopyBadge("No text", cx);
      } else {
        cx.write_to_clipboard(cached);
        this.setCopyBadge("Copied", cx);
      }
      return Promise.resolve();
    }
    const expectedVersion = this.version || "";
    const epoch = this.epoch;
    this.copyingText = true;
    cx?.notify?.();
    const runCopy = async (taskCx) => {
      try {
        const args = ["-B", HELPER(), "--text", this.file.path, String(page)];
        if (expectedVersion) args.push(expectedVersion);
        const result = await visibleExec("python3", args, { timeout: 15000 });
        if (this.closed || epoch !== this.epoch) return;
        if (result.code !== 0) {
          this.setCopyBadge("Unavailable", taskCx);
          return;
        }
        let out = null;
        try { out = JSON.parse(result.stdout); } catch {}
        if (expectedVersion && out?.version && out.version !== expectedVersion) {
          this.setCopyBadge("Changed", taskCx);
          return;
        }
        const text = typeof out?.text === "string" ? out.text.trim() : "";
        this.textCache.set(page, text);
        if (!text) {
          this.setCopyBadge("No text", taskCx);
          return;
        }
        taskCx.write_to_clipboard(text);
        this.setCopyBadge("Copied", taskCx);
      } catch {
        if (!this.closed && epoch === this.epoch) this.setCopyBadge("Unavailable", taskCx);
      } finally {
        this.copyingText = false;
        if (!this.closed) taskCx?.notify?.();
      }
    };
    if (typeof cx?.spawn === "function") {
      let done;
      const promise = new Promise((r) => { done = r; });
      cx.spawn(async (taskCx) => {
        try { await runCopy(taskCx); } finally { done(); }
      });
      return promise;
    }
    return runCopy(cx);
  }

  setCopyBadge(label, cx) {
    this.copiedPage = label;
    const receipt = (this.copyReceipt = {});
    this.copyTimer?.cancel?.();
    this.copyTimer = cx?.timer?.after(1500, (nextCx) => {
      this.copyTimer = null;
      if (this.copyReceipt === receipt && !this.closed) {
        this.copiedPage = null;
        nextCx.notify();
      }
    }) ?? null;
    cx?.notify?.();
  }

  // Retire the owned session without waiting on a render in flight.
  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.clearHint();
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
    this.copyReceipt = null;
    this.copiedPage = null;
    if (this.preloadTimer) {
      this.preloadTimer.cancel();
      this.preloadTimer = null;
    }
    this.warming = null;
    this.decode = null; // a pending probe can never publish now
    stopScrollThumbs(this);
    this.textCache.clear();
    this.textScroll?.release?.();
    this.textScroll = null;
    this.pages.close();
    this.viewport.close();
    const session = this.session ?? this.pendingSession;
    this.session = null;
    this.pendingSession = null;
    this.cache.clear(); // the session teardown removes the files, not rm
    this.asset = null;
    if (session) return releasePreview(session).catch(() => {});
    return Promise.resolve();
  }
}
