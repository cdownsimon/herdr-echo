import { withAlpha, visibleExec, visibleHc, activityIndicator, avatarMaterial, Crossfade, focusMainPane, glassLook, glassMaterial, glassSurface, gradient, clearScrollHover, scrollHover, OverlayMotion, palette, prime, reduceMotion, safeZoom, searchPopupLayout, scrollSideInset, scrollThumbWidth, scrollTopInset, SlidingHighlight, springMotion } from "../hig-ui.js";
import * as herdr from "herdr";
import { appHome, closeOverlay, focused, home, panes, props, setShared, shared, spaces, terminals } from "herdr";
import { PathBuilder, div, svg } from "gpui-kit";
import { h_flex, Input, InputState, v_flex } from "gpui-base";
import {
  absolutePosixPath, baseName, BINARY_EXT, isMediaPath, isValidPosixPath, LINE_SUFFIX,
  parentOf, parseFileOrEditorUri, splitPathLocation,
} from "../files/model.js";
import { fileProbe } from "../files/probe.js";
import { FileIcon } from "./ui.js";

const mentionRowKey = (row, i, generation) => row && `${generation}\0${i}\0${row.path}\0${row.location ?? ""}`;
const MENTION_LINES = 400;
const MENTIONS_OVERLAY = "echo-files.mentions-overlay";
const MENTION_CAP = 80;
const MENTION_BYTES = 128 * 1024;
const MENTION_EXT = /\.(?:md|markdown|mdx|txt|rst|adoc|ipynb|py|js|mjs|cjs|jsx|ts|tsx|mts|cts|json|jsonc|jsonl|yaml|yml|toml|ini|cfg|conf|env|xml|html|htm|css|scss|less|svg|rs|go|c|h|cc|cpp|hpp|java|kt|kts|swift|rb|php|sh|bash|zsh|fish|ps1|sql|graphql|gql|proto|tf|tfvars|hcl|vue|svelte|astro|lua|zig|ex|exs|erl|hs|ml|r|jl|dart|scala|clj|csv|tsv|log|diff|patch|lock|png|jpg|jpeg|gif|webp|bmp|pdf)$/i;
const MENTION_NAMES = /^(?:Makefile|Dockerfile|LICENSE|NOTICE|README|Gemfile|Procfile|Justfile|\.gitignore|\.env)$/i;

function mentionEntry(token, cwd, homeDir, on, typed = false) {
  const uri = parseFileOrEditorUri(token);
  const parts = splitPathLocation(uri?.path ?? token, uri ? LINE_SUFFIX : undefined);
  const base = parts.base;
  if (!isValidPosixPath(base) || /[\x7f-\x9f]/.test(base) || /^[a-z][a-z\d+.-]*:/i.test(base)) return null;
  const bare = !base.includes("/");
  if (!typed && bare && !MENTION_EXT.test(base) && !MENTION_NAMES.test(base)) return null;
  const path = absolutePosixPath(base, cwd, on, homeDir);
  if (!path || BINARY_EXT.test(path)) return null;
  const media = isMediaPath(path);
  if (media && on != null) return null;
  const originTag = uri ? (uri.schemeKind === "file" ? "file://" : "Editor") : media ? "Media" : null;
  return { path, lookupToken: base, location: uri?.location ?? parts.location, originTag, bare };
}

export function mentionEntries(text, folder, homeDir, { on = null } = {}) {
  const tail = String(text ?? "").slice(-MENTION_BYTES);
  const last = new Map();
  const opening = /^[`'"*(\[{<]+/;
  const closing = /[`'"*.,;:!?)\]}>]+$/;
  const knownName = path => MENTION_EXT.test(path) || MENTION_NAMES.test(baseName(path));
  const add = (raw, wrapped = false) => {
    const token = raw.replace(opening, "").replace(closing, "");
    const entry = mentionEntry(token, folder, homeDir, on);
    if (entry && (!wrapped || knownName(entry.lookupToken))) {
      last.delete(entry.path);
      last.set(entry.path, entry);
    }
  };
  // Keep each quoted span on its own line. A bare URL stays one token,
  // so an unsupported scheme cannot leak a path from its trailing segment.
  const tokens = /"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`|[^\s"'`]+(?:'[^\s"'`]+)*/g;
  const continuation = /[ \t]*\r?\n[ \t]*(\S+)/y;
  const pathChars = /^[\p{L}\p{M}\p{N}_./~:%@#+?=&$(),;!\[\]-]+$/u;
  for (const match of tail.matchAll(tokens)) {
    add(match[1] ?? match[2] ?? match[3] ?? match[0]);
    let prefix = match[0].replace(opening, "");
    // A bare prefix can only finish its extension (report.m + d). Ordinary
    // words cannot start a chain. Look ahead without consuming later mentions.
    const bare = !prefix.includes("/");
    if (bare && !/^[\w.-]+\.[a-z]+$/i.test(prefix)) continue;
    continuation.lastIndex = match.index + match[0].length;
    for (let lines = 1; lines < 4; lines++) {
      const next = continuation.exec(tail)?.[1];
      if (!next || !pathChars.test(prefix) || closing.test(prefix)) break;
      const uri = parseFileOrEditorUri(prefix);
      const { base } = splitPathLocation(uri?.path ?? prefix, uri ? LINE_SUFFIX : undefined);
      if (knownName(base) || BINARY_EXT.test(base)) break;
      const piece = next.replace(closing, "");
      if (!pathChars.test(piece) || /^[a-z][\w+.-]*:\/\//i.test(piece)) break;
      if (bare && !/^[a-z\d]+$/i.test(splitPathLocation(piece).base)) break;
      prefix += next;
      add(prefix, true);
    }
  }
  return [...last.values()].reverse().slice(0, MENTION_CAP);
}

export function mentionCandidates(text, folder, homeDir) {
  return mentionEntries(text, folder, homeDir).map(entry => entry.path);
}

function mentionVariants(entry, token) {
  // A URI fragment is separate from the filename. Colon locations (and
  // hash locations in plain paths) can also be literal POSIX filename text.
  const fragment = entry.location?.startsWith("#") && ["file://", "Editor"].includes(entry.originTag);
  return entry.location && !fragment ? [token + entry.location, token] : [token];
}

const mentionShell = (script, name, args, on) =>
  visibleExec("sh", ["-c", script, name, ...args], { on: on ?? null, timeout: 3000 }).catch(() => null);

// Return the actual absolute filename for each argument, including paths
// expanded against the remote HOME. NUL framing preserves spaces and colons.
async function probeMentions(paths, origin, cwd = "") {
  const script = `${fileProbe(origin.on)}
    top=
    if [ -n "$1" ]; then top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null); fi
    printf '%s\\0' "$top"
    shift
    for candidate do
      if probe_file "$candidate"; then printf '%s\\0' "$verified"; else printf '\\0'; fi
    done`;
  const result = await mentionShell(script, "mentioned-files", [cwd ?? "", ...paths], origin.on);
  const [root, ...found] = result?.code === 0 ? result.stdout.split("\0") : [];
  const existing = new Map();
  paths.forEach((p, i) => {
    const path = found[i];
    if (isValidPosixPath(path) && path.startsWith("/") && !BINARY_EXT.test(path)) existing.set(p, path);
  });
  return { root: absolutePosixPath(root), existing };
}

// A slash alone cannot be a Git index entry. It separates two NUL-framed
// streams without interpreting quoted names or confusing a rename's old path.
async function indexedMentions(entries, root, origin) {
  const tokens = new Map(entries.map(entry => [entry,
    mentionVariants(entry, entry.lookupToken.replace(/^(?:\.\/)+/, ""))]));
  // Ask Git for only the relevant suffixes, and quote glob metacharacters
  // inside the literal token. **/ also includes a match at the repository root.
  const pathspecs = [...new Set([...tokens.values()].flat())].map(tok =>
    ":(glob)**/" + tok.replace(/[[*?]/g, "\\$&"));
  const inspect = `${fileProbe(origin.on)}
    top=$1; shift
    for rel do
      probe_file "$top/$rel" && printf '%s\\0%s\\0' "$rel" "$verified"
    done`;
  const result = await mentionShell(`top=$1; inspect=$2; shift 2
    git -C "$top" ls-files --cached --others --exclude-standard -z -- "$@" |
      xargs -0 sh -c "$inspect" mentioned-index-files "$top"
    printf '/\\0'
    git --no-optional-locks -C "$top" -c core.fsmonitor=false status --porcelain=v1 -z --untracked-files=all -- "$@"`,
    "mentioned-index", [root, inspect, ...pathspecs], origin.on);
  const matches = new Map();
  if (result?.code !== 0) return matches;
  const fields = result.stdout.split("\0");
  const boundary = fields.indexOf("/");
  if (boundary < 0) return matches;
  const changed = new Set();
  for (let i = boundary + 1; i < fields.length; i++) {
    changed.add(fields[i].slice(3));
    if (/[RC]/.test(fields[i].slice(0, 2))) i++;
  }
  const byName = new Map();
  const verified = new Map();
  for (let i = 0; i < boundary; i += 2) {
    const path = fields[i], resolved = fields[i + 1];
    if (!isValidPosixPath(path) || !isValidPosixPath(resolved) || !resolved.startsWith("/")
        || BINARY_EXT.test(resolved) || verified.has(path)) continue;
    verified.set(path, resolved);
    const name = baseName(path);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(path);
  }
  for (const [entry, variants] of tokens) {
    for (const tok of variants) {
      const files = (byName.get(baseName(tok)) ?? []).filter(path => path === tok || path.endsWith("/" + tok));
      if (!files.length) continue;
      const dirty = files.filter(path => changed.has(path));
      const candidates = dirty.length ? dirty : files;
      candidates.sort((a, b) => a.length - b.length || a.localeCompare(b));
      matches.set(entry, candidates.slice(0, dirty.length ? 4 : 3).map(path => verified.get(path)));
      break;
    }
  }
  return matches;
}

const mentionUnder = (path, folder) => folder && path.startsWith(folder.endsWith("/") ? folder : folder + "/");
const mentionDirectory = (path, root) => {
  const dir = parentOf(path);
  if (mentionUnder(path, root)) return (dir.slice(root.length).replace(/^\//, "") || ".") + "/";
  return dir === "/" ? dir : dir + "/";
};

const MENTION_HEADER_H = 30;
const MENTIONS_RADIUS = 22;
const MENTION_LIST_INSET = 8;
const MENTION_ROW_RADIUS = 14;
const MENTION_SEARCH_H = 46;
const MENTION_ROW_H = 44;
const MENTION_FADE_H = 14;
const MENTION_FADE_CLEAR = MENTION_FADE_H + 2;
const MENTION_VIEWPORT_SPRING = { response: 200, damping: 0.88 };

const MENTION_CACHE_KEY = "echo-files.mentions-cache";
const MENTION_CACHE_TTL = 5 * 60 * 1000;
const MENTION_CACHE_LIMIT = 6;

function readMentionCache() {
  try {
    if (typeof localStorage !== "undefined") {
      const entries = Object.entries(JSON.parse(localStorage.getItem(MENTION_CACHE_KEY)) ?? {});
      const now = Date.now();
      const fresh = entries.filter(([, entry]) => Number.isFinite(entry?.at)
        && entry.at <= now && now - entry.at < MENTION_CACHE_TTL
        && (entry.root == null || isValidPosixPath(entry.root))
        && Array.isArray(entry.rows) && entry.rows.length > 0 && entry.rows.length <= MENTION_CAP
        && entry.rows.every(row => isValidPosixPath(row?.path) && row.path.startsWith("/")
          && (row.location == null || typeof row.location === "string")
          && (row.originTag == null || typeof row.originTag === "string")));
      return new Map(fresh.slice(-MENTION_CACHE_LIMIT));
    }
  } catch {}
  return new Map();
}

function writeMentionCache(cache) {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(MENTION_CACHE_KEY, JSON.stringify(Object.fromEntries([...cache].slice(-MENTION_CACHE_LIMIT))));
  } catch {}
}

function cachedMentions(origin) {
  const cache = readMentionCache(), entry = cache.get(origin.terminal);
  if (!entry || entry.cwd !== origin.cwd || (entry.on ?? null) !== (origin.on ?? null)) return null;
  // A hit changes eviction order, but only a completed scan renews its TTL.
  cache.delete(origin.terminal);
  cache.set(origin.terminal, entry);
  writeMentionCache(cache);
  return entry;
}

function cacheMentionRows(origin, root, rows) {
  const cache = readMentionCache();
  const hadEntry = cache.delete(origin.terminal);
  if (rows.length) cache.set(origin.terminal, { cwd: origin.cwd, on: origin.on ?? null, root, rows, at: Date.now() });
  if (hadEntry || rows.length) writeMentionCache(cache);
}

function mentionScrollFade(owner, edge, color) {
  const fade = div().id(`mentions-fade-${edge}`).absolute().left(MENTION_LIST_INSET).right(MENTION_LIST_INSET).h(MENTION_FADE_H);
  if (typeof window !== "undefined" && typeof window.paint_path === "function") {
    owner.mentionFadePath ??= PathBuilder.fill().add_polygon([[0, 0], ["100%", 0], ["100%", "100%"], [0, "100%"]], true).build();
    owner.mentionFadeGradients ??= new Map();
    const safeColor = typeof color === "string" && color ? color : "#262933";
    const key = `${edge}:${safeColor}`;
    let fill = owner.mentionFadeGradients.get(key);
    if (!fill) {
      if (owner.mentionFadeGradients.size >= 8) owner.mentionFadeGradients.clear();
      fill = gradient(edge === "top" ? 180 : 0, safeColor, withAlpha(safeColor, "00"));
      owner.mentionFadeGradients.set(key, fill);
    }
    fade.child(window.paint_path(owner.mentionFadePath, fill).absolute().inset_0());
  }
  return edge === "top" ? fade.top(0) : fade.bottom(0);
}

function codexTitle(title) {
  // Ignore the animated status glyph and the directory suffix in Codex's window title.
  return title?.replace(/^[\u2800-\u28ff]\s+/u, "").replace(/ \| [^|]+$/, "").trim();
}

function codexHistoryEnabled() {
  return shared("layout") === "echo" && herdr.layoutOptions?.()?.codex_history === true;
}

async function codexMentions(origin, title) {
  try {
    const info = await visibleHc(["get", origin.terminal, "--json"]);
    if (info.code !== 0 || !codexHistoryEnabled()) return [];
    const terminal = JSON.parse(info.stdout);
    // A terminal can set its own title and app label. Check the actual foreground process.
    if (terminal.foreground?.name !== "codex" || terminal.foreground.cwd !== origin.cwd
        || codexTitle(terminal.title) !== title) return [];
    const helper = appHome() + "/mods/echo-files/codex_mentions.py";
    const result = await visibleExec("python3", ["-I", "-B", helper, origin.cwd, title], { timeout: 1500 });
    return result.code === 0 && codexHistoryEnabled() ? mentionEntries(result.stdout, origin.cwd, home()) : [];
  } catch {
    return [];
  }
}

function liveMentionOrigin() {
  const f = focused();
  if (!f?.terminal) return {};
  return {
    space: f.space, tab: f.tab, pane: f.pane, terminal: f.terminal,
    cwd: (f.pane && panes().find(p => p.pane === f.pane)?.cwd) || f.cwd,
    on: f.terminal.includes("/") ? f.terminal.split("/")[0] : null,
  };
}

export const mentionMethods = {
  // The captured origin is usable only while its space is still active and
  // its terminal is live (in the captured pane, when present). Checked before every read and
  // again after every await, so a stale picker never opens into the wrong tab.
  mentionOriginLive(origin = this.mentionOrigin) {
    if (!origin?.space || !origin.terminal) return false;
    if (!spaces().find((s) => s.id === origin.space && s.active)) return false;
    if (origin.pane == null)
      return terminals().some(t => t.address === origin.terminal && t.state === "live");
    const pane = panes().find((p) => p.pane === origin.pane);
    if (this.mentionThreadTitle && (pane?.app !== "codex" || (pane.cwd && pane.cwd !== origin.cwd)
        || codexTitle(pane.title) !== this.mentionThreadTitle)) return false;
    return Boolean(pane && pane.tab === origin.tab && pane.terminal === origin.terminal);
  },

  initMentions(p, cx) {
    const host = props();
    const source = p && "origin" in p ? p : host;
    const origin = source && "origin" in source ? source.origin ?? {} : liveMentionOrigin();
    this.mentionOverlay = p?.overlay ?? host?.overlay ?? null;
    const request = shared(MENTIONS_OVERLAY);
    if (this.mentionOverlay && request?.cancelled && request.session === shared("echo-picker.session")) {
      this.mentionCancelled = true;
      setShared(MENTIONS_OVERLAY, null);
      closeOverlay(this.mentionOverlay);
      return;
    }
    if (this.mentionOverlay) setShared(MENTIONS_OVERLAY, this.mentionOverlay);
    const pane = origin.pane && panes().find(p => p.pane === origin.pane);
    // A Codex terminal can switch conversations without changing its address or folder.
    this.mentionCodex = pane?.app === "codex" && origin.on == null && !origin.terminal?.includes("/");
    this.mentionThreadTitle = this.mentionCodex && origin.cwd ? codexTitle(pane.title) : null;
    const live = this.mentionOriginLive(origin);
    const cached = live && !this.mentionCodex ? cachedMentions(origin) : null;
    this.mentionRoot = cached?.root ?? null;
    this.mentionOrigin = origin;
    this.mentionRows = cached?.rows ?? [];
    this.mentionFiltered = this.mentionRows;
    this.mentionWarm = Boolean(cached);
    this.mentionRefreshing = this.mentionWarm;
    this.mentionIndex = 0;
    this.mentionQuery = "";
    this.mentionSubmitting = false;
    this.mentionsClosed = false;
    this.mentionScanned = false;
    this.mentionError = null;
    this.mentionScanIssue = origin.terminal ? null : "Focus a terminal, then open the mentioned file picker.";
    if (this.mentionMotion?.exiting) {
      this.mentionMotion.cancelDismiss(cx);
    } else {
      this.mentionMotion?.close();
      this.mentionMotion = new OverlayMotion();
    }
    this.mentionBodyFade?.clear();
    this.mentionBodyFade = new Crossfade();
    this.mentionHighlight = new SlidingHighlight();
    this.mentionSnap = true;
    this.mentionViewportMounted = false;
    this.mentionViewportPrimed = false;
    this.mentionSawLoading = false;
    this.mentionSeedHeight = false;
    this.clearMentionSpring();
    this.mentionListHeight = null;
    this.mentionPrevTargetHeight = null;
    this.clearHovered = false;
    this.mentionCx = cx;
    clearScrollHover(this.mentionHoverOwner);
    this.mentionScroll = 0;
    this.mentionReveal = true;
    this.mentionUserScrolled = false;
    this.mentionListHovered = false;
    this.mentionLastWheelAt = 0;
    this.mentionFadePath = null;
    this.mentionFadeGradients = new Map();
    if (!this.mentionInput) {
      this.mentionInput = InputState.new({ placeholder: "Filter mentioned files or type any path…" });
      this.mentionInput.on("change", (_e, sCx) => {
        if (this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting || !this.mentionInput) return;
        this.setMentionQuery(this.mentionInput.value());
        (sCx ?? this.mentionCx)?.notify?.();
      });
      this.mentionInput.on("submit", (e, sCx) => {
        if (this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting || !this.mentionInput) return;
        this.submitMention(Boolean(e?.secondary), sCx ?? this.mentionCx);
      });
    }
    this.mentionInput.set_value?.("");
    this.mentionInput.focus?.();
    const generation = (this.mentionGeneration = (this.mentionGeneration ?? 0) + 1);
    if (live) {
      cx.spawn(async (sCx) => {
        try {
          await this.readMentions(generation);
        } catch {
          if (this.mentionGeneration === generation && !this.mentionsClosed)
            this.mentionScanIssue = "Couldn't read that terminal.";
        } finally {
          if (this.mentionGeneration === generation && !this.mentionsClosed) {
            this.mentionRefreshing = false;
            if (!this.mentionOriginLive(origin)) this.mentionScanIssue = "The terminal this came from isn't here anymore.";
            sCx.notify();
          }
        }
      });
    } else if (origin.terminal) {
      this.mentionScanIssue = "The terminal this came from isn't here anymore.";
    }
  },

  setMentionQuery(query) {
    this.mentionIndex = 0;
    this.mentionScroll = 0;
    this.mentionReveal = true;
    this.mentionUserScrolled = false;
    this.mentionSnap = true;
    this.clearMentionSpring();
    this.mentionError = null;
    this.mentionQuery = query;
    this.applyMentionFilter();
  },

  applyMentionFilter() {
    clearScrollHover(this.mentionHoverOwner);
    const lower = this.mentionQuery.trim().toLowerCase();
    this.mentionFiltered = this.mentionRows.filter(({ path, location }) =>
      (path + (location ?? "")).toLowerCase().includes(lower));
  },

  async readMentions(generation) {
    const origin = this.mentionOrigin;
    const stale = () => this.mentionsClosed || this.mentionGeneration !== generation || !this.mentionOriginLive(origin);
    if (stale()) return;
    const reply = await visibleHc(["read", origin.terminal, "--json", "--lines", String(MENTION_LINES)]).catch(() => null);
    if (stale()) return;
    if (reply?.code !== 0) {
      this.mentionScanIssue = "Couldn't read that terminal.";
      return;
    }
    let text = "";
    try {
      const json = JSON.parse(reply.stdout);
      text = typeof json === "string" ? json : (json.text ?? json.stdout ?? json.lines ?? "");
    } catch {
      text = "";
    }
    const entries = mentionEntries(Array.isArray(text) ? text.join("\n") : text, origin.cwd,
      origin.on == null ? home() : null, { on: origin.on });
    if (this.mentionThreadTitle && codexHistoryEnabled()) {
      const extra = await codexMentions(origin, this.mentionThreadTitle);
      if (stale()) return;
      // Bound each source separately. A page of unresolved screen tokens must not crowd out real paths.
      const seen = new Set(entries.map(entry => entry.path));
      for (const entry of extra) if (!seen.has(entry.path)) entries.push(entry);
    }
    const paths = [...new Set(entries.flatMap(entry => mentionVariants(entry, entry.path)))];
    const { root, existing } = paths.length
      ? await probeMentions(paths, origin, origin.cwd) : { root: null, existing: new Map() };
    if (stale()) return;
    const direct = entry => mentionVariants(entry, entry.path).map(path => existing.get(path)).find(Boolean);
    const missing = entries.filter(entry => !direct(entry) && !/^(?:\/|~\/)/.test(entry.lookupToken));
    const indexed = root && missing.length ? await indexedMentions(missing, root, origin) : new Map();
    if (stale()) return;
    this.mentionRoot = root;
    const rows = new Map();
    const add = (entry, path, originTag) => {
      if (rows.has(path) || rows.size >= MENTION_CAP) return;
      const literal = entry.location && baseName(path) === baseName(entry.path) + entry.location;
      rows.set(path, { path, location: literal ? null : entry.location, originTag });
    };
    for (const entry of entries) {
      const hit = direct(entry);
      if (hit) add(entry, hit, entry.originTag);
    }
    for (const entry of missing) {
      for (const path of indexed.get(entry) ?? []) add(entry, path, "Repo index");
    }
    const selected = this.mentionFiltered[this.mentionIndex]?.path;
    this.mentionRows = [...rows.values()];
    this.applyMentionFilter();
    const index = this.mentionFiltered.findIndex(row => row.path === selected);
    const next = index >= 0 ? index : Math.max(0, Math.min(this.mentionIndex, this.mentionFiltered.length - 1));
    if (next !== this.mentionIndex) {
      this.mentionReveal = true;
      this.mentionUserScrolled = false;
    }
    this.mentionIndex = next;
    this.mentionSnap = true;
    this.mentionScanned = true;
    this.mentionWarm = false;
    if (!this.mentionCodex) cacheMentionRows(origin, root, this.mentionRows);
  },

  async resolveMentionTyped(raw) {
    const origin = this.mentionOrigin;
    if (this.mentionsClosed || !this.mentionOriginLive(origin)) return null;
    const entry = mentionEntry(raw, origin.cwd, origin.on == null ? home() : null, origin.on, true);
    if (!entry) return null;
    const paths = mentionVariants(entry, entry.path);
    const { root, existing } = await probeMentions(paths, origin, origin.cwd);
    if (this.mentionsClosed || this.mentionOrigin !== origin || !this.mentionOriginLive(origin)) return null;
    this.mentionRoot = root;
    return existing.values().next().value ?? null;
  },

  selectableMentions() {
    return this.mentionError || this.mentionScanIssue ? [] : this.mentionFiltered;
  },

  // A row click carries the rendered row, so a late click cannot select a
  // different file if a refresh has reordered or hidden the list.
  submitMention(secondary, cx, clicked) {
    clearScrollHover(this.mentionHoverOwner);
    if (this.isClosed || this.mentionsClosed || this.mentionSubmitting || this.mentionMotion?.exiting) return;
    const origin = this.mentionOrigin;
    if (!this.mentionOriginLive(origin)) {
      this.mentionError = "The terminal this came from isn't here anymore.";
      cx.notify();
      return;
    }
    const rows = this.selectableMentions();
    if (clicked && !rows.includes(clicked)) return;
    const row = clicked ?? rows[this.mentionIndex];
    const typed = this.mentionQuery.trim();
    if (!row && !typed) return;
    this.mentionSubmitting = true;
    const generation = this.mentionGeneration;
    cx.spawn(async sCx => {
      const resolved = row
        ? (await probeMentions([row.path], origin)).existing.get(row.path)
        : await this.resolveMentionTyped(typed);
      if (generation !== this.mentionGeneration) return;
      this.mentionSubmitting = false;
      if (this.mentionsClosed || !this.mentionOriginLive(origin) || typed !== this.mentionQuery.trim()) return;
      if (row && this.mentionScanIssue) return;
      if (!resolved) {
        this.mentionError = row ? "That file is no longer available." : "That's not a file here.";
        sCx.notify();
        return;
      }
      if (row && !this.selectableMentions().some(item => item.path === row.path)) return;
      this.finishMention(resolved, secondary, sCx);
    });
  },

  clearMentionSpring() {
    this.mentionSpringToken = (this.mentionSpringToken ?? 0) + 1;
    this.mentionSpringTimer?.cancel();
    this.mentionSpringTimer = null;
    this.mentionSpringUntil = 0;
  },

  scheduleMentionSpringSettle(cx, until, now = Date.now(), generation = this.mentionGeneration) {
    if (this.mentionsClosed || this.mentionGeneration !== generation || !cx?.timer?.after || now >= until) return;
    this.mentionSpringTimer?.cancel();
    const token = (this.mentionSpringToken = (this.mentionSpringToken ?? 0) + 1);
    this.mentionSpringTimer = cx.timer.after(Math.max(16, until - now), doneCx => {
      if (this.mentionsClosed || this.mentionGeneration !== generation || this.mentionSpringToken !== token) return;
      this.mentionSpringTimer = null;
      this.mentionSpringUntil = 0;
      if (!this.mentionUserScrolled) this.mentionReveal = true;
      (doneCx ?? cx)?.notify?.();
    });
  },

  ownsMentionOverlay(cur = shared(MENTIONS_OVERLAY)) {
    const id = this.mentionOverlay;
    return Boolean(id && (cur === id || (cur && typeof cur === "object" && cur.overlay === id)));
  },

  clearMentionOverlay() {
    if (this.ownsMentionOverlay()) setShared(MENTIONS_OVERLAY, null);
  },

  finishMention(path, secondary, cx) {
    if (this.mentionsClosed || !this.mentionOriginLive()) return;
    const cwd = absolutePosixPath(this.mentionOrigin.cwd);
    const root = [this.mentionRoot, cwd].find(folder => mentionUnder(path, folder)) ?? parentOf(path);
    const file = { path, root, on: this.mentionOrigin.on ?? null };
    this.dismissMention(cx, done => {
      if (!this.mentionOriginLive()) return;
      if (secondary && this.mentionSplitOk()) this.openBeside(file, this.mentionOrigin, done);
      else this.openFile(file, done, { standalone: true });
    });
  },

  dismissMention(cx, after) {
    if (this.isClosed || this.mentionsClosed) return;
    clearScrollHover(this.mentionHoverOwner);
    this.mentionsClosed = true;
    this.clearMentionSpring();
    const hadOverlay = this.ownsMentionOverlay();
    if (hadOverlay) setShared(MENTIONS_OVERLAY, { overlay: this.mentionOverlay, exiting: true });
    this.mentionMotion.dismiss(cx, done => {
      const stillActive = hadOverlay && this.ownsMentionOverlay();
      if (hadOverlay && !stillActive) return;
      this.clearMentionOverlay();
      closeOverlay(this.mentionOverlay);
      if (after) after(done ?? cx);
      else if (!shared(MENTIONS_OVERLAY) && (!hadOverlay || stillActive)) focusMainPane();
    });
  },

  mentionSplitOk() {
    return !shared("echo.focus-mode") && Boolean(this.mentionOrigin?.pane && this.mentionOrigin.tab && this.mentionOriginLive());
  },

  mentionKey(e, cx) {
    clearScrollHover(this.mentionHoverOwner);
    if (this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting) return;
    const key = String(e?.keystroke ?? e?.key ?? "").toLowerCase();
    if (key === "escape" || key === "cmd-." || (key === "." && e.modifiers?.platform)) {
      cx?.stop_propagation?.();
      this.dismissMention(cx);
      return;
    }
    if (/^(?:(?:cmd|ctrl)-)?(?:enter|return)$/.test(key)) {
      cx?.stop_propagation?.();
      this.submitMention(key.includes("-") || Boolean(e.modifiers?.platform || e.modifiers?.control), cx);
      return;
    }
    const delta = key === "arrowdown" || key === "down" ? 1 : key === "arrowup" || key === "up" ? -1 : 0;
    if (!delta) return;
    const rows = this.selectableMentions();
    if (!rows.length) return;
    this.mentionIndex = (this.mentionIndex + delta + rows.length) % rows.length;
    this.mentionReveal = true;
    this.mentionUserScrolled = false;
    cx.stop_propagation?.();
    cx.notify?.();
  },

  mentionViewport(header, rows, rowView, material, dark, t, look, maxListHeight) {
    const generation = this.mentionGeneration;
    const headH = header ? MENTION_HEADER_H : 0;
    const total = headH + rows.length * MENTION_ROW_H;
    const targetHeight = Math.min(maxListHeight, total);
    const reduced = reduceMotion();
    if (!this.mentionViewportMounted && this.mentionSawLoading && !this.mentionWarm && !reduced) {
      this.mentionSeedHeight = headH + 36;
      this.mentionSawLoading = false;
    }
    this.mentionViewportMounted = true;
    const seedingHeight = this.mentionSeedHeight !== false;
    const displayHeight = seedingHeight ? Math.min(this.mentionSeedHeight, targetHeight) : targetHeight;
    const snapHeight = Boolean(!this.mentionViewportPrimed || reduced || seedingHeight || maxListHeight < this.mentionPrevTargetHeight);
    this.mentionViewportPrimed = true;
    const now = Date.now();
    const wasSpringingUp = now < (this.mentionSpringUntil ?? 0);
    const alreadyConstrained = !wasSpringingUp
      && this.mentionListHeight != null
      && this.mentionPrevTargetHeight != null
      && this.mentionListHeight < this.mentionPrevTargetHeight;
    if (this.mentionPrevTargetHeight != null && targetHeight > this.mentionPrevTargetHeight && !reduced && !alreadyConstrained) {
      const hadTimer = Boolean(this.mentionSpringTimer);
      this.clearMentionSpring();
      this.mentionSpringUntil = now + 450;
      if (this.mentionListHeight != null && this.mentionListHeight >= this.mentionPrevTargetHeight && this.mentionListHeight < targetHeight) {
        this.mentionListHeight = null;
      }
      if (hadTimer) this.scheduleMentionSpringSettle(this.mentionCx, this.mentionSpringUntil, now, generation);
    }
    this.mentionPrevTargetHeight = targetHeight;
    const springingUp = now < (this.mentionSpringUntil ?? 0);
    const height = springingUp && (this.mentionListHeight ?? targetHeight) < targetHeight
      ? targetHeight
      : Math.min(targetHeight, this.mentionListHeight ?? targetHeight);
    const maxScroll = total - height;
    if (maxScroll <= 0) {
      this.mentionLastWheelAt = 0;
      clearScrollHover(this.mentionHoverOwner);
    }
    if (this.mentionReveal) {
      this.mentionReveal = false;
      const top = headH + this.mentionIndex * MENTION_ROW_H;
      const bottom = top + MENTION_ROW_H;
      const minScroll = Math.max(0, bottom + (bottom < total ? MENTION_FADE_CLEAR : 0) - height);
      // Keep the group header whenever it fits with the selection.
      const maxTop = minScroll === 0 ? 0 : Math.max(0, top - MENTION_FADE_CLEAR);
      this.mentionScroll = minScroll <= maxTop
        ? Math.max(minScroll, Math.min(maxTop, this.mentionScroll))
        : Math.max(bottom - height, Math.min(top, this.mentionScroll));
    }
    this.mentionScroll = Number.isFinite(this.mentionScroll) ? Math.max(0, Math.min(this.mentionScroll, maxScroll)) : 0;
    const list = v_flex().id("mentions-list").relative().size_full().min_h(0).px(MENTION_LIST_INSET)
      .when(maxScroll > 0, el => el.overflow_hidden().on_scroll_wheel((e, cx) => {
        if (this.mentionGeneration !== generation || this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting) return;
        const dy = Number(e?.delta?.y);
        if (!Number.isFinite(dy) || dy === 0) return;
        const cur = Number.isFinite(this.mentionScroll) ? this.mentionScroll : 0;
        const next = Math.max(0, Math.min(cur - dy, maxScroll));
        this.mentionLastWheelAt = Date.now();
        if (next === cur) return;
        this.mentionScroll = next;
        this.mentionReveal = false;
        this.mentionUserScrolled = true;
        this.mentionSnap = true;
        cx.notify();
      }));
    const selectedTop = headH + this.mentionIndex * MENTION_ROW_H - this.mentionScroll;
    const showHighlight = this.mentionIndex >= 0 && this.mentionIndex < rows.length
      && selectedTop >= 0 && selectedTop + MENTION_ROW_H <= height;
    this.mentionHighlight ??= new SlidingHighlight();
    const pill = this.mentionHighlight.render(
      "mentions-highlight",
      showHighlight ? { top: selectedTop, height: MENTION_ROW_H, left: MENTION_LIST_INSET, right: MENTION_LIST_INSET, radius: MENTION_ROW_RADIUS, scope: this.mentionGeneration } : null,
      t,
      look,
      { snap: Boolean(this.mentionSnap) },
    );
    this.mentionSnap = false;
    if (pill) list.child(pill);
    const visible = (top, h) => top >= this.mentionScroll && top + h <= this.mentionScroll + height;
    const place = (el, top) => list.child(maxScroll > 0
      ? el.absolute().left(MENTION_LIST_INSET).right(MENTION_LIST_INSET).top(top - this.mentionScroll) : el);
    const visibleKeys = new Set();
    if (header && visible(0, headH)) place(header, 0);
    rows.forEach((row, i) => {
      const top = headH + i * MENTION_ROW_H;
      if (!visible(top, MENTION_ROW_H)) return;
      const key = mentionRowKey(row, i, generation);
      visibleKeys.add(key);
      place(rowView(row, i, key, maxScroll), top);
    });
    this.mentionVisibleKeys = visibleKeys;
    clearScrollHover(this.mentionHoverOwner, "mentions-list", key => maxScroll > 0 && visibleKeys.has(key));
    const viewport = springMotion(
      div().id("mentions-list-viewport").relative().h(displayHeight).min_h(0).overflow_hidden(),
      "height",
      MENTION_VIEWPORT_SPRING,
      snapHeight,
    )
      .on_size_change((size, cx) => {
        if (this.mentionsClosed || this.mentionGeneration !== generation) return;
        const zoom = safeZoom();
        const pxTol = Number.isInteger(zoom) ? 0 : 1 / zoom;
        const raw = size.height / zoom;
        if (raw <= 0) return;
        if (this.mentionSeedHeight !== false && raw <= this.mentionSeedHeight + pxTol) return;
        const measured = raw >= targetHeight - pxTol && raw < targetHeight ? targetHeight : raw;
        if (measured === this.mentionListHeight) return;
        this.mentionListHeight = measured;
        if (measured >= targetHeight) {
          this.clearMentionSpring();
        } else {
          const at = Date.now();
          if (at < (this.mentionSpringUntil ?? 0)) this.scheduleMentionSpringSettle(cx, this.mentionSpringUntil, at, generation);
        }
        if (!this.mentionUserScrolled) this.mentionReveal = true;
        cx.notify();
      }).on_hover((hovered, cx) => {
        if (this.mentionGeneration !== generation || this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting) return;
        if (!hovered) clearScrollHover(this.mentionHoverOwner);
        if (this.mentionListHovered === hovered) return;
        this.mentionListHovered = hovered;
        cx.notify();
      }).child(list);
    if (seedingHeight) {
      viewport.child(prime("mentions-viewport-seed", cx => {
        if (this.mentionsClosed || this.mentionGeneration !== generation) return;
        const zoom = safeZoom();
        const pxTol = Number.isInteger(zoom) ? 0 : 1 / zoom;
        this.mentionSeedHeight = false;
        if (this.mentionListHeight != null && this.mentionListHeight <= headH + 36 + pxTol) {
          this.mentionListHeight = null;
        }
        this.clearMentionSpring();
        this.mentionSpringUntil = Date.now() + 450;
        cx.notify();
      }));
    }
    if (this.mentionScroll > 1) viewport.child(mentionScrollFade(this, "top", material.popover));
    if (this.mentionScroll < maxScroll - 1) viewport.child(mentionScrollFade(this, "bottom", material.popover));
    if (maxScroll > 0 && this.mentionListHovered && total > 0 && height > 0) {
      const trackH = Math.max(0, height - 2 * scrollTopInset);
      if (trackH > 0) {
        const thumbH = Math.min(trackH, Math.max(24, Math.round(trackH * (height / total))));
        const thumbTop = scrollTopInset + Math.round((Math.min(this.mentionScroll, maxScroll) / maxScroll) * (trackH - thumbH));
        const thumbColor = look.contrast
          ? (dark ? "#ffffff66" : "#00000055")
          : (dark ? "#ffffff3d" : "#00000030");
        viewport.child(div().id("mentions-scroll-thumb").absolute().right(scrollSideInset).top(thumbTop).w(scrollThumbWidth).h(thumbH)
          .rounded_full().bg(thumbColor));
      }
    }
    return viewport;
  },

  mentionsView() {
    if (this.mentionCancelled || !this.mentionOrigin) return null;
    const t = palette(), look = glassLook(t), material = glassMaterial(t, look), { dark } = look;
    const { pad, maxWidth, maxListHeight } = searchPopupLayout(12 + 6 + MENTION_SEARCH_H);
    const { space, cwd, on } = this.mentionOrigin;
    const name = spaces().find(s => s.id === space)?.name || (cwd && (baseName(cwd) || cwd));
    const pill = () => h_flex().h(18).px(7).flex_none().items_center().justify_center().rounded(9).text_size(10);
    const accentPill = label => pill().bg(withAlpha(t.accent, dark ? "24" : "18")).border_1()
      .border_color(withAlpha(t.accent, dark ? "48" : "36")).font_medium().text_color(t.accent).child(label);
    const badge = (label, color) => pill().px(6).bg(material.badge).text_color(color).child(label);
    const avatar = avatarMaterial(t, true);
    const header = () => name && h_flex().id("mentions-header").h(MENTION_HEADER_H).flex_none().px(8).gap(8).items_center()
      .child(h_flex().size(18).flex_none().rounded(5).bg(avatar.fill).items_center().justify_center()
        .when(look.sculpted, el => el.border_1().border_color(withAlpha(t.accent, "55")))
        .text_size(11).font_bold().text_color(avatar.glyph).child([...name][0].toUpperCase()))
      .child(div().flex_1().truncate().text_size(11).font_semibold().text_color(t.foreground)
        .tooltip([on, cwd].filter(Boolean).join(" · ")).child(name))
      .child(div().size(11).flex_none().when(this.mentionRefreshing, el => el
        .child(activityIndicator(t).id("mentions-refreshing").size(11).flex_none())))
      .child(accentPill(on || "Current"));
    const rows = this.selectableMentions();
    const split = rows.length && this.mentionSplitOk();
    const generation = this.mentionGeneration;
    const hoverOwner = this.mentionHoverOwner ??= {};
    const rowView = (row, i, rowKey, maxScroll) => {
      const { path, location, originTag } = row;
      const root = mentionUnder(path, this.mentionRoot) ? this.mentionRoot : cwd;
      return h_flex().id(`mention-${i}`).h(MENTION_ROW_H).flex_none().min_w(0).px(14).gap(9).items_center()
        .rounded(MENTION_ROW_RADIUS).role("button").cursor_pointer().accessibility_label(path + (location ?? "")).tooltip(path)
        .border_1().border_color("#00000000")
        .on_hover(scrollHover(hoverOwner, "mentions-list", rowKey, (hovered, cx) => {
          if (!hovered || this.mentionIndex === i) return;
          if (mentionRowKey(this.selectableMentions()[i], i, generation) !== rowKey) return;
          this.mentionIndex = i;
          cx.notify();
        }, false, () => maxScroll > 0 && this.mentionLastWheelAt,
          () => this.mentionGeneration !== generation || !this.mentionVisibleKeys?.has(rowKey)
            || this.isClosed || this.mentionsClosed || this.mentionMotion?.closed || this.mentionMotion?.exiting))
        .on_key_down((e, cx) => {
          if (this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting || e.key !== "space") return;
          cx.stop_propagation();
          this.submitMention(false, cx, row);
        })
        .on_click((_e, cx) => this.submitMention(false, cx, row))
        .child(FileIcon({ icons: this.fileIcons, path, color: t.dim, t, size: 16 }))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().min_w(0).items_center().gap(5)
            .child(div().min_w(0).truncate().text_size(13).font_medium().child(baseName(path)))
            .when(Boolean(location), el => el.child(accentPill(location).px(6))))
          .child(div().truncate().text_size(11).text_color(t.dim).child(mentionDirectory(path, root))))
        .when(Boolean(originTag), el => el.child(badge(originTag, t.dim)))
        .when(split, el => el.child(accentPill("Split").id(`mention-split-${i}`)
          .role("button").accessibility_label("Open beside agent").tooltip("Open beside agent (⌘↩)").cursor_pointer()
          .hover(s => s.bg(withAlpha(t.accent, dark ? "3c" : "2a"))
            .border_color(look.contrast ? t.accent : withAlpha(t.accent, dark ? "70" : "58")))
          .active(s => s.bg(withAlpha(t.accent, dark ? "52" : "38"))
            .border_color(look.contrast ? t.accent : withAlpha(t.accent, dark ? "88" : "70")))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.submitMention(true, cx, row);
          })));
    };

    const solidClose = look.contrast || look.solid;
    const closeInk = solidClose ? t.foreground : (dark ? "#f5f5f7" : "#1d1d1f");
    const closeHover = s => s.bg(solidClose ? t.selected : (dark ? "#00000052" : "#0000001a"))
      .border_color(solidClose ? t.border : (dark ? "#ffffff26" : "#00000014"));
    const closeActive = s => s.bg(solidClose ? t.selected : (dark ? "#0000006e" : "#00000028"))
      .border_color(solidClose ? t.border : (dark ? "#ffffff36" : "#00000022"));
    const hasQuery = Boolean(this.mentionQuery);
    const clearMotion = { duration: reduceMotion() ? 0 : 150, easing: "ease-out" };
    const clear = h_flex().id("mentions-clear").size(22).mr(8).flex_none().rounded(11).items_center().justify_center()
      .when(hasQuery, el => el.role("button").accessibility_label("Clear search").cursor_pointer())
      .border_1().border_color("#00000000")
      .when(Boolean(this.clearHovered), closeHover)
      .hover(closeHover)
      .active(closeActive)
      .on_hover((hovered, cx) => {
        if (!hasQuery || !this.mentionQuery || this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting) return;
        if (this.clearHovered === hovered) return;
        this.clearHovered = hovered;
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (!hasQuery || !this.mentionQuery || this.isClosed || this.mentionsClosed || this.mentionMotion?.exiting) return;
        this.clearHovered = false;
        this.mentionInput.set_value("");
        this.setMentionQuery("");
        this.mentionInput.focus();
        cx.notify();
      }).child(svg("mods/echo-pane/close.svg").size(11).text_color(this.clearHovered ? closeInk : t.muted));
    const trailing = h_flex().id("mentions-search-trailing").flex_none().items_center()
      .child(div().id("mentions-clear-wrap").w(hasQuery ? 30 : 0).opacity(hasQuery ? 1 : 0)
        .overflow_hidden().flex_none().transition("width", clearMotion).transition("opacity", clearMotion).child(clear))
      .child(h_flex().id("mentions-esc").role("button").accessibility_label("Dismiss search")
        .h(20).px(7).flex_none().items_center().justify_center().rounded(10).bg(material.badge)
        .border_1().border_color(dark ? "#ffffff1a" : "#00000012").text_size(10).font_medium().text_color(t.muted)
        .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.dismissMention(cx)).child("ESC"));
    const search = h_flex().id("mentions-search-bar").h(MENTION_SEARCH_H).flex_none().mx(MENTION_LIST_INSET).px(14).gap(10).items_center()
      .border_b(1).border_color(t.border)
      .child(svg("mods/echo-icons/ui/search.svg").size(16).flex_none().text_color(t.muted))
      .child(Input.new(this.mentionInput).flex_1().h_full().text_size(14)
        .text_color(t.foreground).accessibility_label("Filter mentioned files or type any path"))
      .child(trailing);
    const typed = this.mentionQuery.trim();
    const issue = this.mentionError ?? this.mentionScanIssue;
    const loading = !this.mentionWarm && !this.mentionScanned && !issue;
    const missingTerminal = issue && !this.mentionOriginLive();
    const status = missingTerminal ? "Terminal unavailable" : issue ?? (typed ? "No matching files" : "No recent files in this terminal");
    let hint = "Type a file path to open it.";
    if (missingTerminal) hint = issue;
    else if (typed) hint = issue ? "Check the path and try again." : "Press Enter to open this path.";
    const loadingBody = () => v_flex().min_w(0).px(MENTION_LIST_INSET).when(Boolean(name), el => el.child(header()))
      .child(h_flex().id("mentions-loading").h(36).flex_none().px(10).gap(8).items_center()
        .child(activityIndicator(t).size(12).flex_none())
        .child(div().text_size(12).text_color(t.muted).child("Reading recent output…")));
    const statusBody = () => v_flex().min_w(0).px(MENTION_LIST_INSET).when(Boolean(name), el => el.child(header()))
      .child(v_flex().id("mentions-status").px(10).py(8).gap(2)
        .child(div().text_size(12).text_color(t.muted).child(status))
        .child(div().text_size(11).text_color(t.dim).child(hint)));
    const bodyKind = rows.length ? "list" : loading ? "loading" : "status";
    if (bodyKind !== "list") {
      this.mentionVisibleKeys = null;
      clearScrollHover(this.mentionHoverOwner);
      this.clearMentionSpring();
    }
    if (loading) this.mentionSawLoading = true;
    else if (bodyKind === "status") this.mentionSawLoading = false;
    const liveBody = v_flex().min_w(0).child(
      bodyKind === "list"
        ? this.mentionViewport(header(), rows, rowView, material, dark, t, look, maxListHeight)
        : bodyKind === "loading" ? loadingBody() : statusBody(),
    );
    this.mentionBodyFade ??= new Crossfade();
    const body = this.mentionBodyFade.render(
      "mentions-body",
      bodyKind,
      liveBody,
      old => old === "loading" ? loadingBody() : div(),
      { scope: this.mentionGeneration },
    );
    const card = glassSurface(v_flex().id("mentioned-files-card"), t, MENTIONS_RADIUS, "dialog", surface => surface
      .w_full().min_w(0).min_h(0)
      .pt(4).pb(8).gap(6).text_color(t.foreground).text_size(13)
      .on_mouse_down_out((_e, cx) => { if (!this.isClosed && !this.mentionsClosed && !this.mentionMotion?.exiting) this.dismissMention(cx); })
      .child(search)
      .child(body));
    const shell = div().role("dialog").accessibility_label("Open Mentioned File")
      .when(Boolean(maxWidth), el => el.w(maxWidth))
      .when(!maxWidth, el => el.w_full())
      .min_w(0).min_h(0).p(pad)
      .on_key_down((e, cx) => this.mentionKey(e, cx))
      .child(card);
    return this.mentionMotion.render("mentioned-files", shell);
  },
};
