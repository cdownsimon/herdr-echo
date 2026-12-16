import { View, div, image } from "gpui-kit";
import * as herdr from "herdr";
import { appHome, checking, exec, layout, nextCommand, panes, props, readTextFile, run, settings, spaces, shared, setShared, window as appWindow, writeTextFile } from "herdr";
import { chromeInsets, dockState, geometryKeys, leadingCorner, paneOrder, paneRadius, splitState, toastHoles } from "./dock.js";
import { PagesView, emptyPages, newPage, showHere } from "./inspector.js";
import { isDark, palette } from "./hig-ui.js";
import { FOCUS, KEYBOARD, OPEN_REQUEST, PAGES, POINTER_ENTER, REPORT, adoptOpened, ensureActive, holdsKeyboard, keptSpaces, localOpenRequest, mergeReport, openUrl, pageFields, pruneSpaces, standinInfo } from "./pages.js";

const NAME = "echo-browser";
const TAB_SIZE = NAME + ".tab-size";
const MEASURED = NAME + ".pane-bounds";
const INSPECTOR_WIDTH = NAME + ".inspector-width";
const CORNER = NAME + ".tab-corner";
const ERROR = NAME + ".error";
const TAB_CAPTURE = "echo-tabs.drag";
const TOAST_STACK = "echo-toast.stack", TOAST_SESSION = "echo-toast.session";
/** How long the controller waits after it starts before dropping pages of spaces that are gone. */
const PRUNE_AFTER_MS = 15_000;
const VISIBLE_CHECK_MS = 2_000;
const PUBLISH_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 5_000;
const EXEC_TIMEOUT_MS = 10_000;
const STANDIN_UNDERLAY_MS = 700; // Swift keeps the replaced PNG for one second.

const activeTab = allSpaces => allSpaces.find(s => s.active)?.tabs?.find(t => t.active);
const selectedBrowser = local => local.find(p => p.mod === NAME && p.focused) ?? local.find(p => p.mod === NAME);
const sameDimension = (a, b) => a === b || (a != null && b != null && Math.abs(a - b) <= 4);
const CLAIMED_PANES = new Map();

/** The shown tab's Browser pane and the panes beside it. */
function browserPane(host, zoom, fullscreen, allSpaces = spaces(), allPanes = panes()) {
  const root = layout();
  const tab = activeTab(allSpaces);
  const local = tab ? allPanes.filter(p => p.tab === tab.id) : [];
  const page = selectedBrowser(local);
  const zoomed = local.find(p => p.zoomed);
  const split = local.length > 1 && !zoomed;
  const first = page === local[0];
  const order = paneOrder(local);
  const inspectorWidth = shared(INSPECTOR_WIDTH);
  const { key, cornerKey, frameKey, dockKey } = geometryKeys(root, { host, zoom, fullscreen, inspectorWidth, order });
  const size = shared(TAB_SIZE);
  // Keep a full pane sized across inspector samples, and a leading split across sidebar moves.
  const sizeKey = !split ? dockKey : first ? frameKey : key;
  const view = { host, zoom, inspectorWidth, order, key, cornerKey, pane: page?.pane, tab: tab?.id,
    first, last: page === local.at(-1), sizeKey,
    size: size?.pane === page?.pane && size?.key === sizeKey ? size : null };
  return { root, view, page, local, zoomed, split };
}

/** Where the helper should draw the page now, or null while no Browser pane is on screen. */
function placement({ root, view, page, local, zoomed, split }, remember = false) {
  const { host, size, zoom, tab, inspectorWidth, first, cornerKey } = view;
  const corner = shared(CORNER);
  const state = !page || (zoomed && zoomed !== page) ? null
    : split ? splitState(root, view, shared(MEASURED), corner)
      : dockState(root, host, size, zoom, tab, inspectorWidth, corner?.key === cornerKey ? corner : null);
  if (remember) {
    const learned = state && (local.length === 1 || (split && first)) ? leadingCorner(state, zoom, cornerKey, root) : null;
    if (learned && (corner?.key !== cornerKey || Math.abs(corner.x - learned.x) > 0.01 ||
      Math.abs(corner.y - learned.y) > 0.01)) setShared(CORNER, learned);
    else if (corner && corner.key !== cornerKey) setShared(CORNER, null);
  }
  return state;
}

export default class Browser extends View {
  init(given, cx) {
    const p = props() ?? given ?? {};
    if (p.role === "inspector") {
      this.pages = new PagesView();
      this.pages.init();
      return;
    }
    this.controller = p.controller === true;
    // The window can still be missing while a fresh launch loads the layout, so the platform is checked per tick.
    if (!this.controller || checking()) {
      if (!this.controller && !checking()) this.resolvePane(panes(), activeTab(spaces())?.id);
      return;
    }

    this.handoff = false;
    if (shared(ERROR) != null) setShared(ERROR, null);
    if (shared(KEYBOARD) != null) setShared(KEYBOARD, null);
    if (shared(REPORT) != null) setShared(REPORT, null);
    this.seq = 0;
    this.publishGen = 0;
    this.publishPhase = null;
    this.readGen = 0;
    this.appliedReadGen = 0;
    this.bornAt = Date.now();
    this.controllerCx = cx;
    this.ensureTick(cx);
    // The helper says when its page gains or loses the keyboard, so Herdr's look follows at once.
    // Handed back to Herdr, the flag stays until Herdr reports its own window active (see update).
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        cx.notify();
        if (this.closed) break;
        const w = appWindow();
        if (w?.platform !== "macos") continue;
        if (command === "dock-flush") {
          this.ensureTick(cx);
          this.update();
          continue;
        }
        if (command === "pointer-enter") {
          setShared(POINTER_ENTER, (shared(POINTER_ENTER) ?? 0) + 1);
          continue;
        }
        if (!["keyboard-on", "keyboard-off", "keyboard-to-herdr"].includes(command)) continue;
        this.ensureTick(cx);
        this.keyboardAt = Date.now();
        this.handoff = command === "keyboard-to-herdr" && w.active !== true;
        if (this.handoff) continue;
        const value = command === "keyboard-on" || null;
        if ((shared(KEYBOARD) ?? null) !== value) setShared(KEYBOARD, value);
      }
    });
  }

  ensureTick(cx) {
    if (this.closed || this.tick || !cx?.timer?.every) return;
    this.tick = cx.timer.every(200, () => this.update());
  }

  isPublishPending(now = Date.now()) {
    return Boolean(this.busy && now - (this.busySince ?? 0) < PUBLISH_TIMEOUT_MS);
  }

  scheduleFlush(cx) {
    if (this.isPublishPending()) {
      this.pendingFlush = true;
      return;
    }
    if (this.flushScheduled || this.closed) return;
    this.flushScheduled = true;
    cx.spawn(async () => {
      // QuickJS can enter spawn inline. Leave render before writing shared state.
      await Promise.resolve();
      try { this.update(); }
      finally { this.flushScheduled = false; }
    });
  }

  hasActiveBrowserWork(allPanes, openRequest = shared(OPEN_REQUEST), keyboard = shared(KEYBOARD)) {
    return Boolean(this.isPublishPending() || openRequest != null || keyboard === true
      || allPanes.some(p => p.mod === NAME));
  }

  canPruneLocalSpaces(w = appWindow()) {
    if (!w || w.platform !== "macos") return false;
    const list = typeof herdr.machines === "function" ? herdr.machines() : null;
    if (!Array.isArray(list) || !list.length) return false;
    return list.find(m => m?.name == null)?.layout === "ready";
  }

  pruneSavedSpaces(allSpaces = spaces(), w = appWindow()) {
    if (this.closed || Date.now() - this.bornAt < PRUNE_AFTER_MS) return;
    if (!this.canPruneLocalSpaces(w)) return;
    const store = shared(PAGES) ?? null;
    if (!store?.spaces) return;
    const next = pruneSpaces(store, new Set(allSpaces.map(s => s.id)));
    if (next !== store) setShared(PAGES, next);
  }

  scheduleSavedPrune(cx, store, { defer = false, allSpaces = null, win = appWindow() } = {}) {
    if (this.closed || this.pruneTimer || !store?.spaces || !Object.keys(store.spaces).length) return;
    const spaceList = allSpaces ?? spaces();
    if (pruneSpaces(store, new Set(spaceList.map(s => s.id))) === store) return;
    const remaining = PRUNE_AFTER_MS - (Date.now() - this.bornAt);
    if (remaining <= 0) {
      if (!this.canPruneLocalSpaces(win)) return;
      if (defer) (cx ?? this.controllerCx)?.spawn?.(async () => this.pruneSavedSpaces());
      else this.pruneSavedSpaces(spaceList, win);
      return;
    }
    const timer = (cx ?? this.controllerCx)?.timer;
    if (!timer?.after) return;
    this.pruneTimer = timer.after(remaining, () => {
      this.pruneTimer = null;
      this.pruneSavedSpaces();
    });
  }

  // GPUI can report the new pane order one frame before the replacement body's size.
  deferResize({ page, zoomed, split, view }, space, store) {
    const last = this.lastPublishedSlot, timer = this.controllerCx?.timer;
    if (!last || !timer?.after || this.resizeGraceExpired || view.size !== null) return false;
    if (!page || (zoomed && zoomed !== page) || (split && !view.first && !view.last)) return false;
    if (!space || last.space !== space.id || last.tab !== view.tab || last.pane !== page.pane) return false;
    if (!(store?.spaces?.[space.id]?.pages?.length > 0)) return false;
    if (!this.resizeGrace) {
      this.resizeGraceExpired = false;
      this.resizeGrace = timer.after(50, () => {
        this.resizeGrace = null;
        this.resizeGraceExpired = true;
        this.update();
      });
    }
    return true;
  }

  cancelResizeGrace() {
    this.resizeGrace?.cancel();
    this.resizeGrace = null;
    this.resizeGraceExpired = false;
  }

  update() {
    if (this.closed) return;
    const now = Date.now();
    if (this.busy) {
      if (this.isPublishPending(now)) {
        this.pendingFlush = true;
        return;
      }
      // An overdue PID check hasn't changed the slot. Retry without killing the WebView.
      this.publishGen = (this.publishGen ?? 0) + 1;
      this.busy = false;
      this.pendingFlush = false;
      if (this.publishPhase !== "probe") this.retire();
      this.publishPhase = null;
    }
    const w = appWindow();
    if (!w) return;
    if (w.platform !== "macos") {
      this.handoff = false;
      this.cancelResizeGrace();
      this.lastPublishedSlot = null;
      this.tick?.cancel();
      this.tick = null;
      this.pruneTimer?.cancel();
      this.pruneTimer = null;
      if (shared(KEYBOARD) != null) setShared(KEYBOARD, null);
      return;
    }
    const allPanes = panes();
    const openRequest = shared(OPEN_REQUEST);
    let store = shared(PAGES) ?? null;
    const keyboard = shared(KEYBOARD);
    if (!this.hasActiveBrowserWork(allPanes, openRequest, keyboard)) {
      this.tick?.cancel();
      this.tick = null;
      // Without a Browser pane there is neither a visible slot nor a space to keep live.
      this.retire();
      this.scheduleSavedPrune(this.controllerCx, store);
      return;
    }
    this.openRequestedPage();
    this.readPages();
    store = shared(PAGES) ?? null;
    let state = null;
    const allSpaces = spaces();
    const space = allSpaces.find(s => s.active);
    const cfg = settings();
    const zoom = cfg?.zoom ?? 1;
    if (w.visible && shared("layout") === "echo") {
      const body = browserPane(window.bounds(), zoom, w.fullscreen, allSpaces, allPanes);
      state = placement(body, true);
      if (state) {
        state.pane = body.page?.pane ?? null;
        state.tabCapture = Boolean(shared(TAB_CAPTURE)?.token);
        const colors = palette();
        state.dark = isDark(colors, cfg);
        state.surface = colors.surface;
        state.zoom = zoom;
        state.chrome = chromeInsets(body.root, zoom, body.view.inspectorWidth);
        // Notifications stay visible through the page instead of hiding it.
        state.holes = toastHoles(shared(TOAST_STACK), shared(TOAST_SESSION), window.viewport_size(), zoom);
      } else if (this.deferResize(body, space, store)) return;
    }
    this.cancelResizeGrace();
    if (Date.now() - this.bornAt >= PRUNE_AFTER_MS && this.canPruneLocalSpaces(w)) {
      const next = pruneSpaces(store, new Set(allSpaces.map(s => s.id)));
      if (next !== store) setShared(PAGES, store = next);
    }
    if (state && space) {
      const next = ensureActive(store, space.id);
      if (next !== store) setShared(PAGES, store = next);
      // A null slot hides the native panel, including its address bar.
      if (!store.spaces[space.id].pages.length) state = null;
    }
    const shown = state ? space?.id ?? null : null;
    const hiding = !state && this.lastPublishedSlot != null;
    if (!state) this.lastPublishedSlot = null;
    if (keyboard === true) {
      // A close click can hide the panel before keyboard-to-herdr reaches the controller.
      if (hiding && w.visible && w.active === false && !this.handoff) {
        this.handoff = true;
        this.keyboardAt = Date.now();
      }
      if (!holdsKeyboard({ held: true, shown: Boolean(state), alive: this.started === true,
        reported: this.reportKey === true, sinceCommand: Date.now() - (this.keyboardAt ?? 0),
        handoff: this.handoff === true, visible: w.visible === true,
        handedBack: this.handoff === true && w.active === true })) {
        this.handoff = false;
        setShared(KEYBOARD, null);
      }
    }
    if (!state && !this.dir) return;
    const pages = pageFields(store, keptSpaces(allSpaces, allPanes, NAME, shown), shown);
    const list = JSON.stringify(pages);
    if (list !== this.list) {
      this.list = list;
      this.seq++;
    }
    if (!hiding && Date.now() < (this.retryAt ?? 0)) return;
    const body = { slot: state, space: shown, ...pages, seq: this.seq, focus: shared(FOCUS) ?? null,
      pageFocus: pages.active && this.pageFocus?.id === pages.active ? this.pageFocus.seq : null };
    const payload = JSON.stringify(body);
    // Rewritten at least every 10 s while hidden: a helper whose controller went quiet for two minutes quits.
    const writeNow = Date.now();
    if (payload === this.previous && writeNow - this.written < (state ? VISIBLE_CHECK_MS : 10_000)
      && !(state && writeNow >= this.checkAt)) return;
    if (state) this.lastPublishedSlot = { ...state, space: shown };
    const gen = (this.publishGen = (this.publishGen ?? 0) + 1);
    this.busy = true;
    this.busySince = writeNow;
    this.publish(body, payload, gen).catch(error => {
      if (gen !== this.publishGen) return;
      if (!this.closed) setShared(ERROR, String(error.message ?? error));
      this.retryAt = Date.now() + 5000;
    }).finally(() => {
      if (gen !== this.publishGen) return;
      this.busy = false;
      this.publishPhase = null;
      if (this.closed) this.retire();
      else if (this.pendingFlush) {
        this.pendingFlush = false;
        this.update();
      }
    });
  }

  openRequestedPage() {
    const request = shared(OPEN_REQUEST);
    if (request == null) return;
    const space = localOpenRequest(request, spaces());
    if (space && !space.active) {
      run("space.select", { id: space.id });
      return;
    }
    if (space) {
      const store = openUrl(shared(PAGES) ?? null, space.id, request.url);
      this.pageFocus = { id: store.spaces[space.id].active, seq: request.seq };
      if (shared(FOCUS) != null) setShared(FOCUS, null);
      setShared(PAGES, store);
      run("echo-chrome.open-browser-tab");
    }
    setShared(OPEN_REQUEST, null);
  }

  /** Takes in the helper's pages.json: URLs and titles into the store, live and loading for the
   *  inspector, and links that asked for a new window as pages beside their opener. */
  readPages() {
    const dir = this.dir;
    const now = Date.now();
    if (!dir || (this.reading && now - (this.readingSince ?? 0) < READ_TIMEOUT_MS)) return;
    const gen = (this.readGen = (this.readGen ?? 0) + 1);
    this.reading = true;
    this.readingSince = now;
    readTextFile(dir + "/pages.json").then(text => {
      if (this.closed || this.dir !== dir || !text || gen <= (this.appliedReadGen ?? 0)) return;
      // Even an unchanged report supersedes older reads still in flight.
      if (text === this.pagesText) {
        this.appliedReadGen = gen;
        return;
      }
      const report = JSON.parse(text);
      this.appliedReadGen = gen;
      this.pagesText = text;
      setShared(REPORT, report);
      this.reportKey = report.key === true;
      if (report.run !== this.run) {
        this.run = report.run;
        this.taken = 0;
      }
      const store = shared(PAGES) ?? null;
      const adopted = adoptOpened(mergeReport(store, report), report, this.taken);
      this.taken = adopted.taken;
      if (adopted.store !== store) setShared(PAGES, adopted.store);
    }).catch(() => {}).finally(() => { if (gen === this.readGen && this.dir === dir) this.reading = false; });
  }

  async publish(body, payload, gen) {
    const stale = () => gen !== this.publishGen;
    const slot = body.slot;
    if (!this.dir) {
      this.publishPhase = "setup";
      const result = await exec("/usr/bin/mktemp", ["-d", "-t", "herdr-browser"], { timeout: EXEC_TIMEOUT_MS });
      if (stale()) return;
      if (result.code !== 0) throw Error("Could not create the browser session.");
      this.dir = result.stdout.trim();
    }
    const dir = this.dir;
    if (slot && this.started && Date.now() >= this.checkAt) {
      this.publishPhase = "probe";
      const pid = await readTextFile(dir + "/pid");
      if (stale()) return;
      const alive = pid && /^[1-9][0-9]*$/.test(pid)
        && (await exec("/bin/kill", ["-0", pid], { timeout: EXEC_TIMEOUT_MS })).code === 0;
      if (stale()) return;
      this.started = Boolean(alive);
      this.checkAt = Date.now() + VISIBLE_CHECK_MS;
    }
    const next = JSON.stringify({ ...body, time: Date.now() });
    this.publishPhase = "write";
    await writeTextFile(dir + "/slot.json", next, this.last ?? null);
    if (stale()) return;
    this.last = next;
    if (slot && !this.started && !this.closed) {
      const bundle = appHome() + "/mods/" + NAME + "/Browser.app";
      this.publishPhase = "launch";
      const r = await exec("/usr/bin/open", ["-n", "-g", "-a", bundle, "--args", dir, appHome()], { timeout: EXEC_TIMEOUT_MS });
      if (stale()) return;
      if (r.code !== 0) throw Error("Could not launch the bundled Browser.app. " + r.stderr.trim());
      this.started = true;
      this.checkAt = Date.now() + 3_000;
      if (shared(ERROR) != null) setShared(ERROR, null);
    }
    // A hidden slot cannot take focus. A newer request may also have arrived during the write.
    if (slot && this.started) {
      this.publishedFocus = body.focus;
      if (body.pageFocus != null) this.publishedPageFocus = { id: body.active, seq: body.pageFocus };
    }
    this.previous = payload;
    this.written = Date.now();
  }

  async retire() {
    this.handoff = false;
    this.appliedReadGen = 0;
    this.cancelResizeGrace();
    this.lastPublishedSlot = null;
    const dir = this.dir;
    if (!dir) return;
    if (this.publishedFocus != null && shared(FOCUS) === this.publishedFocus) setShared(FOCUS, null);
    const page = this.publishedPageFocus;
    if (page && this.pageFocus?.id === page.id && this.pageFocus.seq === page.seq) this.pageFocus = null;
    this.publishedFocus = this.publishedPageFocus = null;
    this.dir = this.list = this.previous = this.last = this.pagesText = null;
    this.started = this.reading = this.reportKey = false;
    this.retryAt = 0;
    if (shared(REPORT) != null) setShared(REPORT, null);
    // Removing the private slot also stops a helper that was launching as this layout closed.
    await exec("/bin/rm", ["-f", dir + "/slot.json", dir + "/pid", dir + "/pages.json"]).catch(() => {});
    await exec("/bin/rmdir", [dir]).catch(() => {});
  }

  close() {
    this.closed = true;
    this.handoff = false;
    this._standinShown = null;
    this.clearUnderlay();
    this.cancelResizeGrace();
    CLAIMED_PANES.delete(this);
    if (this.pages) return this.pages.close();
    if (this.controller && shared(KEYBOARD) != null) setShared(KEYBOARD, null);
    this.tick?.cancel();
    this.tick = null;
    this.pruneTimer?.cancel();
    this.pruneTimer = null;
    if (!this.busy) return this.retire();
  }

  /** Pointer events anywhere in the window report this pane body's bounds. */
  measure(event, cx, view) {
    const b = event?.bounds;
    const { pane, host, order, key } = view;
    if (!b || !(b.width > 0) || !(b.height > 0)) return;
    const next = { pane, x: b.x, y: b.y, width: b.width, height: b.height,
      window: { width: host.width, height: host.height }, order, key };
    const text = JSON.stringify(next);
    const measured = shared(MEASURED);
    if (text === this.measuredText && measured?.key === key && measured.pane === pane) return;
    this.measuredText = text;
    cx.spawn(async () => {
      if (this.ownsPane(view)) setShared(MEASURED, next);
    });
  }

  // Pane-body mods do not always receive props().pane; claim an unclaimed live Browser pane.
  resolvePane(allPanes, activeTabId) {
    const explicit = props()?.pane;
    if (typeof explicit === "string" && explicit) {
      this.paneId = explicit;
      CLAIMED_PANES.set(this, explicit);
      return explicit;
    }
    const live = new Set(allPanes.filter(p => p.mod === NAME).map(p => p.pane));
    for (const [view, id] of CLAIMED_PANES) if (view.closed || !live.has(id)) CLAIMED_PANES.delete(view);
    if (this.paneId && live.has(this.paneId)) {
      CLAIMED_PANES.set(this, this.paneId);
      return this.paneId;
    }
    const taken = new Set(CLAIMED_PANES.values());
    const free = allPanes.filter(p => p.mod === NAME && !taken.has(p.pane));
    const pick = free.find(p => p.tab === activeTabId && p.focused)
      ?? free.find(p => p.tab === activeTabId)
      ?? free[0];
    this.paneId = pick?.pane ?? null;
    if (this.paneId) CLAIMED_PANES.set(this, this.paneId);
    return this.paneId;
  }

  // A focus change can leave callbacks from the previous owner in flight.
  ownsPane({ pane, tab }) {
    return !this.closed && (!this.paneId || this.paneId === pane)
      && activeTab(spaces())?.id === tab && selectedBrowser(panes().filter(p => p.tab === tab))?.pane === pane;
  }

  clearUnderlay() {
    this._standinTimer?.cancel();
    this._standinTimer = this._standinPrev = null;
  }

  renderStandin(el, { root, view }, page, info, cx) {
    // Keep one compatible generation underneath while GPUI decodes the new PNG.
    const now = Date.now(), shown = this._standinShown;
    const changed = shown?.path !== info.path;
    const prev = changed ? shown : this._standinPrev;
    const expiresAt = changed ? Math.min(now, info.replacedAt ?? now) + STANDIN_UNDERLAY_MS : prev?.expiresAt;
    const compatible = prev?.page === page && prev.full === info.full && prev.chrome === info.chrome
      && sameDimension(prev.width, info.width) && sameDimension(prev.height, info.height)
      && (info.previous === undefined || info.previous === prev.path) && now < expiresAt;
    if (changed || !compatible) this.clearUnderlay();
    if (changed && compatible) {
      const underlay = this._standinPrev = { ...prev, expiresAt };
      this._standinTimer = cx?.timer?.after(expiresAt - now, () => {
        if (this._standinPrev !== underlay) return;
        this._standinPrev = this._standinTimer = null;
        cx.notify();
      });
    }
    this._standinShown = { page, ...info };

    const zoom = view.zoom || 1;
    if (info.full) el.p(6);
    else {
      const chromePt = Math.min(52, Math.max(32, Math.round(36 * zoom))) / zoom;
      el.pt(6 + chromePt).px(6).pb(6);
    }
    const slotW = view.size ? view.size.width - 12 * zoom : null;
    const slotH = view.size ? view.size.height - 12 * zoom : null;
    const snapshot = ({ path, width, height }, underlay = false) => {
      if (width && height && slotW > 0 && slotH > 0 && (!sameDimension(width, slotW) || !sameDimension(height, slotH)))
        return image(path).absolute().left(0).top(0).w(width / zoom).h(height / zoom);
      return underlay ? image(path).absolute().inset_0().size_full() : image(path).size_full();
    };
    const host = div().relative().size_full().overflow_hidden().rounded_b(paneRadius(root));
    if (this._standinPrev) host.child(snapshot(this._standinPrev, true));
    el.child(host.child(snapshot(info)));
  }

  render(cx) {
    if (this.pages) return this.pages.render(cx);
    if (this.controller) {
      // Read wake and prune sources unconditionally so Herdr's reactive read-set re-renders
      // this dormant controller when a Browser pane, open-request, space, window, or machine readiness changes.
      const openRequest = shared(OPEN_REQUEST);
      const pageStore = shared(PAGES);
      const keyboard = shared(KEYBOARD);
      const token = shared(TAB_CAPTURE)?.token;
      const focus = shared(FOCUS);
      const measured = shared(MEASURED);
      const corner = shared(CORNER);
      const stack = shared(TOAST_STACK), session = shared(TOAST_SESSION);
      const currentLayout = shared("layout");
      const allPanes = panes();
      const allSpaces = spaces();
      if (typeof herdr.machines === "function") herdr.machines();
      const win = appWindow();
      const platform = win?.platform;
      if (!this.closed && !checking() && (!platform || platform === "macos")) {
        const cfg = settings(), zoom = cfg?.zoom ?? 1;
        const { root, view } = browserPane((win && window.bounds()) ?? {}, zoom, win?.fullscreen, allSpaces, allPanes);
        const work = this.hasActiveBrowserWork(allPanes, openRequest, keyboard);
        if (work || this.dir) {
          const space = allSpaces.find(s => s.active)?.id;
          const pages = Array.from(keptSpaces(allSpaces, allPanes, NAME, view.pane && space), id => {
            const entry = pageStore?.spaces?.[id];
            return [id, entry?.active, entry?.pages?.length];
          });
          // The geometry key already includes zoom, pane order, sidebar and inspector layout.
          const signature = JSON.stringify([currentLayout, space, view.tab, view.pane, view.key, chromeInsets(root, zoom, view.inspectorWidth),
            view.host.x, view.host.y, view.size?.width, view.size?.height,
            corner?.key === view.cornerKey && [corner.x, corner.y],
            measured?.key === view.key && [measured.pane, measured.x, measured.y, measured.width, measured.height],
            win?.visible, win?.active, platform, isDark(palette(), cfg), token, keyboard, focus, openRequest, pages,
            toastHoles(stack, session, win && window.viewport_size(), zoom)]);
          const changed = !this.tick || signature !== this.signature;
          this.signature = signature;
          if (work) this.ensureTick(cx);
          if (changed) this.scheduleFlush(cx);
        } else if (!this.tick && pageStore?.spaces && Object.keys(pageStore.spaces).length > 0) {
          this.scheduleSavedPrune(cx, pageStore, { defer: true, allSpaces, win });
        }
      }
      return div();
    }
    const w = appWindow();
    const mac = w?.platform === "macos";
    const allSpaces = spaces(), allPanes = panes();
    const body = mac ? browserPane(window.bounds(), settings()?.zoom ?? 1, w.fullscreen, allSpaces, allPanes) : null;
    const myPane = this.resolvePane(allPanes, activeTab(allSpaces)?.id);
    const otherPane = body?.page && myPane && myPane !== body.page.pane;
    const split = body?.split;
    const awaitingSize = split && !body.view.size && (body.view.last
      || (body.view.first && shared(CORNER)?.key === body.view.cornerKey));
    const hint = split && !awaitingSize && !placement(body) ? "Move the pointer to show the page." : "";
    const text = mac ? shared(ERROR) ?? hint : "Browser requires macOS.";
    const space = allSpaces.find(s => s.active);
    const entry = body?.page && !otherPane && !text && space ? shared(PAGES)?.spaces?.[space.id] : null;
    const info = entry && standinInfo(shared(REPORT), entry);
    if (!info) {
      this._standinShown = null;
      this.clearUnderlay();
    }
    if (otherPane) return showHere(myPane);
    const el = div().size_full().flex().items_center().justify_center().text_color(palette().muted).text_size(12)
      .when(Boolean(text), el => el.px(16).child(div().w_full().max_w(260).min_w(0).whitespace_normal().text_center().child(text)));
    if (!body?.page) return el;
    if (entry?.pages?.length === 0) el.px(16).child(emptyPages(space, () => newPage(space, this)));
    if (info) this.renderStandin(el, body, entry.active, info, cx);
    const { pane, key, sizeKey } = body.view;
    const measure = (event, cx) => this.measure(event, cx, body.view);
    // A divider can move a split pane without changing its size or geometry key.
    return el.id(`browser-body:${key}`)
      .when(split, el => el.on_window_mouse_move(measure))
      .on_mouse_down("left", measure)
      .on_mouse_down_out(measure)
      .on_size_change((size, cx) => cx.spawn(async () => {
        if (!(size.width > 0 && size.height > 0) || !this.ownsPane(body.view)) return;
        const measured = shared(MEASURED);
        if (measured?.pane === pane && (measured.key !== key || measured.width !== size.width || measured.height !== size.height))
          setShared(MEASURED, null);
        const old = shared(TAB_SIZE);
        if (old?.width !== size.width || old?.height !== size.height || old?.pane !== pane || old?.key !== sizeKey)
          setShared(TAB_SIZE, { pane, width: size.width, height: size.height, key: sizeKey });
      }));
  }
}
