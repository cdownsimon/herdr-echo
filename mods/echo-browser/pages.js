// Each space's pages, kept in the shared store, and what the helper hears about them.
// Plain data in and out, so the tests load it as it is.

export const PAGES = "echo-browser.pages";
export const REPORT = "echo-browser.report";
export const OPEN_REQUEST = "echo-browser.open-request";
/** A token the inspector sets to put the cursor in the helper's address field. */
export const FOCUS = "echo-browser.focus";
/** Keeps activeWindow() true while the page has the keyboard or is handing it back to Herdr. */
export const KEYBOARD = "echo-browser.has-keyboard";
export const POINTER_ENTER = "echo-browser.pointer-enter";

/** A delayed helper report must never show another page's snapshot. */
export function standinPath(report, entry) {
  const path = report?.standin;
  if (typeof path !== "string" || !/\.png$/i.test(path) || /[\\:\x00-\x1f]/.test(path)
    || path.split("/").some(part => !part || part === "." || part === "..")) return null;
  return entry?.active && report.standinPage === entry.active && entry.pages?.some(p => p.id === entry.active) ? path : null;
}

export function standinInfo(report, entry) {
  const path = standinPath(report, entry);
  if (!path) return null;
  const info = { path, full: report.standinFull === true,
    width: Number.isFinite(report.standinWidth) && report.standinWidth > 0 ? report.standinWidth : null,
    height: Number.isFinite(report.standinHeight) && report.standinHeight > 0 ? report.standinHeight : null };
  if (report.standinChrome != null) info.chrome = JSON.stringify(report.standinChrome);
  // A delayed read may have missed a generation or the entire native retention window.
  if (Number.isFinite(report.standinReplacedAt)) {
    info.replacedAt = report.standinReplacedAt;
    info.previous = report.standinPrevious ?? null;
  }
  return info;
}

/** How long the helper's command stands before pages.json must agree with it. */
const KEYBOARD_CONFIRM_MS = 1000;

/** A shown page needs a recent keyboard command or confirmation from pages.json.
 *  During handoff the panel can hide before Herdr reports active. A stale report
 *  cannot extend that wait beyond KEYBOARD_CONFIRM_MS. */
export function holdsKeyboard({ held, shown, alive, reported, sinceCommand, handedBack = false, handoff = false, visible = true }) {
  const recent = sinceCommand < KEYBOARD_CONFIRM_MS;
  return Boolean(held && alive && visible && !handedBack && (handoff ? recent : shown && (reported || recent)));
}

export const pageId = () => "p" + Math.random().toString(36).slice(2, 10);

const spacePages = (store, space) => store?.spaces?.[space]?.pages ?? [];
const withSpace = (store, space, value) => ({ ...store, spaces: { ...(store?.spaces ?? {}), [space]: value } });

/** Spaces whose pages stay live: those with a Browser tab, and the shown one while a page is on screen. */
export function keptSpaces(spaces, panes, mod, shown) {
  const tabSpace = new Map(spaces.flatMap(s => (s.tabs ?? []).map(t => [t.id, s.id])));
  const kept = new Set(panes.filter(p => p.mod === mod).map(p => tabSpace.get(p.tab)).filter(Boolean));
  if (shown) kept.add(shown);
  return kept;
}

/** Only a first visit needs a blank page. An empty list means the last page was closed. */
export function ensureActive(store, space, newId = pageId) {
  const { pages, active } = store?.spaces?.[space] ?? {};
  if (!pages) return addPage(store, space, newId);
  if (!pages.length || pages.some(p => p.id === active)) return store;
  return withSpace(store, space, { pages, active: pages[0].id });
}

/** What slot.json says about pages: every kept space's pages, and the shown space's selected page. */
export function pageFields(store, kept, shown) {
  const pages = [];
  for (const space of kept) {
    for (const { id, url, fileFolder } of spacePages(store, space)) {
      pages.push({ id, ...(url ? { url } : {}), ...(fileFolder ? { fileFolder } : {}) });
    }
  }
  return { pages, active: shown ? store?.spaces?.[shown]?.active ?? null : null };
}

/** The store after the helper's report: a page's URL, title and icon follow its navigation, so an
 *  asleep page keeps showing them. */
export function mergeReport(store, report) {
  if (!report?.pages || !store?.spaces) return store;
  let changed = false;
  const spaces = {};
  for (const [id, space] of Object.entries(store.spaces)) {
    const pages = space.pages.map(p => {
      const seen = report.pages[p.id];
      if (!seen) return p;
      const url = seen.url ?? p.url;
      const file = filePathOf(url);
      const navigated = Boolean(seen.url && p.url && seen.url !== p.url);
      const finished = Boolean(seen.live && !seen.loading);
      const title = finished || navigated ? seen.title || undefined : seen.title || p.title;
      const icon = file ? undefined : seen.icon ?? (navigated ? undefined : p.icon);
      const fileFolder = file ? seen.fileFolder ?? p.fileFolder : undefined;
      if (url === p.url && title === p.title && icon === p.icon && fileFolder === p.fileFolder) return p;
      changed = true;
      const updated = { ...p, url, title, icon, fileFolder };
      for (const field of ["url", "title", "icon", "fileFolder"]) if (updated[field] === undefined) delete updated[field];
      return updated;
    });
    spaces[id] = { ...space, pages };
  }
  return changed ? { ...store, spaces } : store;
}

/** The store without pages of closed spaces on this Mac. Spaces on other machines (IDs with a
 *  `machine/` prefix) are kept, since a machine that is briefly unreachable can drop out of the list. */
export function pruneSpaces(store, liveIds) {
  if (!store?.spaces || !liveIds?.size) return store;
  const gone = Object.keys(store.spaces).filter(id => !id.includes("/") && !liveIds.has(id));
  if (!gone.length) return store;
  const spaces = { ...store.spaces };
  for (const id of gone) delete spaces[id];
  return { ...store, spaces };
}

/** Links a page opened in a new window become pages beside it, in its space. Returns the store and the last one taken. */
export function adoptOpened(store, report, taken = 0, newId = pageId) {
  let next = store, last = taken;
  for (const open of report?.opened ?? []) {
    if (!(open.n > last) || typeof open.url !== "string") continue;
    last = open.n;
    const space = Object.keys(next?.spaces ?? {}).find(id => spacePages(next, id).some(p => p.id === open.opener));
    if (!space) continue;
    const pages = [...spacePages(next, space)], id = newId();
    pages.splice(pages.findIndex(p => p.id === open.opener) + 1, 0, { id, url: open.url });
    next = withSpace(next, space, { pages, active: id });
  }
  return { store: next, taken: last };
}

export function selectPage(store, space, id) {
  if (!spacePages(store, space).some(p => p.id === id) || store.spaces[space].active === id) return store;
  return withSpace(store, space, { ...store.spaces[space], active: id });
}

/** A new empty page at the top of the space's list, selected. */
export function addPage(store, space, newId = pageId) {
  const id = newId();
  return withSpace(store, space, { pages: [{ id }, ...spacePages(store, space)], active: id });
}

/** The store without the page. Closing the selected page selects the one after it, else the one before. */
export function closePage(store, space, id) {
  const pages = spacePages(store, space), at = pages.findIndex(p => p.id === id);
  if (at < 0) return store;
  const rest = pages.filter(p => p.id !== id);
  const active = store.spaces[space].active === id ? (rest[at] ?? rest[at - 1])?.id ?? null : store.spaces[space].active;
  return withSpace(store, space, { pages: rest, active });
}

/** WebKit resolves macOS root symlinks. Compare their targets without changing the requested URL or folder access. */
export function samePage(a, b) {
  const key = url => {
    const file = filePathOf(url);
    if (file) return JSON.stringify([file.replace(/^\/private(?=\/(?:tmp|var|etc)\/)/, ""), url.match(/[?#].*$/)?.[0] ?? ""]);
    try {
      const u = new URL(url);
      u.hash = "";
      return u.href.replace(/\/$/, "");
    } catch {
      return null;
    }
  };
  const left = key(a);
  return left !== null && left === key(b);
}

function filePathOf(url) {
  const match = /^file:\/\/(\/(?!\/)[^?#\s]+)(?:[?#].*)?$/i.exec(url ?? "");
  if (!match) return null;
  try {
    const path = decodeURIComponent(match[1]);
    return path.startsWith("//") || /[\\\x00-\x1f]/.test(path) ? null : path;
  } catch {
    return null;
  }
}

/** Whether a URL points at this Mac: localhost, *.localhost, 127.x.x.x or [::1]. */
export function isLocal(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(host) || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/** Which ⌘-clicked links open here: "local" (the default), "all" or "off". */
export function opensHere(url, scope) {
  if (!/^https?:\/\//i.test(url ?? "") || scope === "off") return false;
  return scope === "all" || isLocal(url);
}

/** mod.json's `settings.links`, read from the installed copy; anything unknown means "local". */
export async function linkScope(read, home) {
  try {
    const scope = JSON.parse((await read(`${home}/mods/echo-browser/mod.json`)) ?? "{}").settings?.links;
    return ["local", "all", "off"].includes(scope) ? scope : "local";
  } catch {
    return "local";
  }
}

/** The store with the URL selected in the space: an open page with the same URL, else a new page at the top. */
export function openUrl(store, space, url, newId = pageId) {
  const pages = spacePages(store, space);
  const open = pages.find(p => p.url && samePage(p.url, url));
  if (open) return withSpace(store, space, { pages, active: open.id });
  const id = newId();
  return withSpace(store, space, { pages: [{ id, url }, ...pages], active: id });
}

export function localOpenRequest(request, spaces) {
  const { space, url, seq } = request ?? {};
  if (typeof space !== "string" || !Number.isFinite(seq) || typeof url !== "string" || /[?#]/.test(url) || !filePathOf(url)) return null;
  return spaces.find(s => s.id === space && !s.machine) ?? null;
}

const hostOf = url => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** The inspector's rows for a space: title, host, icon and what the helper says each page is doing. */
export function pageRows(store, report, space) {
  const active = store?.spaces?.[space]?.active;
  return spacePages(store, space).map(p => {
    const seen = report?.pages?.[p.id];
    const url = seen?.url ?? p.url, file = filePathOf(url);
    const status = { loading: Boolean(seen?.loading), live: Boolean(seen?.live), selected: p.id === active };
    if (file) {
      const slash = file.lastIndexOf("/");
      const named = seen?.live && !seen.loading ? seen.title : seen?.title || p.title;
      const folder = file.slice(0, slash).split("/").at(-1) || "/";
      return { id: p.id, title: named || file.slice(slash + 1), folder,
        path: file, icon: null, ...status };
    }
    const host = url ? hostOf(url) : "";
    // Until a page has a title its row shows the address, which already names the host.
    const named = seen?.title || p.title;
    const title = named || (url ? url.replace(/^https?:\/\//i, "").replace(/\/$/, "") : "New Page");
    return { id: p.id, title, host: named && named !== host ? host : "", icon: seen?.icon ?? p.icon ?? null,
      ...status };
  });
}
