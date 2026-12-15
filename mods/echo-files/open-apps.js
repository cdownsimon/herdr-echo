import { appHome, checking, focused, setShared, shared, spaces } from "herdr";
import { visibleExec } from "./hig-ui.js";
import { BINARY_EXT, baseName, isValidPosixPath } from "./files/model.js";
import { isLight } from "./files/file-icons.js";
import { foundEditors } from "./actions/outside.js";
import { appChoiceIcon, editorIcon } from "./views/ui.js";

const HELPER = () => `${appHome()}/mods/echo-files/read_rich_file.py`;
export const OPEN_APPS_CACHE = "echo-files.open-apps-cache";
const OPEN_APPS_WARMING = "echo-files.open-apps-warming";
const FINDER_ID = "finder";
const DEFAULT_APP_ID = "default-app";
const FINDER_ICON = "mods/echo-icons/ui/folder.svg";
const DEFAULT_ICON = "mods/echo-icons/ui/file-text.svg";
const HERDR_BROWSER = "herdr-browser";
const BROWSER_REQUEST = "echo-browser.open-request";
export const BROWSER_GLOBE = "mods/echo-icons/ui/globe.svg";

const DOC_EXTS = new Set(["docx", "doc", "odt", "rtf", "pages"]);
const SLIDE_EXTS = new Set(["pptx", "ppt", "odp", "key"]);
const SHEET_EXTS = new Set(["xlsx", "xls", "ods", "numbers"]);
const DELIMITED_EXTS = new Set(["csv", "tsv", "tab"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv", "m4v", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "m4a", "wav", "flac", "ogg", "aac"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "heic", "tiff", "tif"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "tgz", "tar.gz", "tar.bz2", "tar.xz", "7z", "rar", "gz", "bz2", "xz"]);
const DATA_BINARY_EXTS = new Set(["sqlite", "sqlite3", "db", "parquet"]);
const HTML_EXTS = new Set(["html", "htm"]);
const MARKDOWN_EXTS = new Set(["md", "markdown"]);
const EXTRA_BINARY_EXTS = new Set([
  "psd", "ai", "sketch", "fig", "blend", "fbx", "obj", "glb", "gltf", "stl",
  "epub", "mobi", "djvu", "heif", "avif", "raw", "cr2", "nef", "dng",
  "caf", "aiff", "aif", "mid", "midi",
]);

const CODE_EDITOR_RE =
  /dev\.zed\.zed|microsoft\.vscode|vscodium|todesktop\.230313mzl4w4u92|exafunction\.windsurf|sublimetext|panic\.nova|dev\.kiro|google\.antigravity|jetbrains\.|apple\.dt\.xcode|barebones\.bbedit|coteditor|macvim|neovim|\b(?:zed|vs\s*code|visual studio code|cursor|windsurf|sublime text|nova|kiro|antigravity|xcode|bbedit|coteditor|pycharm|intellij|webstorm|datagrip|goland|clion|rubymine|macvim|neovim)\b/i;
const MARKDOWN_APP_RE =
  /md\.obsidian|abnerworks\.typora|pro\.writer|brettterpstra\.marked|macdown|\b(?:obsidian|typora|ia writer|marked|macdown)\b/i;
const NOTEBOOK_APP_RE =
  /microsoft\.vscode|todesktop\.230313mzl4w4u92|dev\.zed\.zed|exafunction\.windsurf|dev\.kiro|google\.antigravity|sublimetext|pycharm|dataspell|jupyter|anaconda|\b(?:vs\s*code|cursor|zed|windsurf|kiro|antigravity|sublime text|pycharm|dataspell|jupyter)\b/i;
const PDF_PRIMARY_RE = /apple\.preview|acrobat|skim|pdfexpert|goodnotes|ibooksx|\b(?:preview|acrobat|skim|pdf expert|goodnotes|books)\b/i;
const DESIGN_OR_OFFICE_NOISE_FOR_PDF_RE = /photoshop|illustrator|microsoft\.word/i;
const DOC_NOISE_RE = /photoshop|illustrator|com\.electron\.app|^mineru$/i;

const BINARY_FAMILIES = new Set([
  "pdf",
  "doc",
  "slides",
  "sheet",
  "video",
  "audio",
  "image",
  "archive",
  "data-binary",
  "other-binary",
]);
const HYBRID_FAMILIES = new Set(["delimited", "image-vector", "html", "plist"]);

let openAppsCache;
let openAppsWarming = false;
const openAppsListeners = new Set();
const cachedApps = () => openAppsCache ?? shared(OPEN_APPS_CACHE);

function notifyOpenApps(ext) {
  for (const viewer of openAppsListeners) {
    if ((!ext || suffixOf(viewer.file?.path) === ext) && viewer.viewerVisible()) viewer.notifyViewer?.();
  }
}

let warmAttempted = false;
const pendingExtProbes = new Set();
const attemptedExtProbes = new Set();

export function suffixOf(path) {
  const lower = baseName(String(path ?? "")).toLowerCase();
  for (const compound of ["tar.gz", "tar.bz2", "tar.xz"]) {
    if (lower.endsWith(`.${compound}`)) return compound;
  }
  const dot = lower.lastIndexOf(".");
  return dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : "";
}

export function suffixFamily(path, { binaryProblem = false } = {}) {
  const ext = suffixOf(path);
  if (ext === "pdf") return "pdf";
  if (DOC_EXTS.has(ext)) return "doc";
  if (SLIDE_EXTS.has(ext)) return "slides";
  if (SHEET_EXTS.has(ext)) return "sheet";
  if (DELIMITED_EXTS.has(ext)) return "delimited";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === "svg") return "image-vector";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (DATA_BINARY_EXTS.has(ext)) return "data-binary";
  if (ext === "plist") return "plist";
  if (HTML_EXTS.has(ext)) return "html";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (ext === "ipynb") return "notebook";
  if (EXTRA_BINARY_EXTS.has(ext) || BINARY_EXT.test(String(path ?? "")) || binaryProblem) return "other-binary";
  return "code";
}

function appIdentity(app) {
  return `${app?.bundle ?? ""} ${app?.name ?? ""}`;
}

function isCodeEditorApp(app) {
  return CODE_EDITOR_RE.test(appIdentity(app));
}

function isTextEdit(app) {
  return /com\.apple\.textedit|^textedit$/i.test(appIdentity(app));
}

export function shortAppLabel(choice) {
  if (!choice) return "";
  if (choice.id === DEFAULT_APP_ID) return "";
  if (choice.id === FINDER_ID) return "Finder";
  const raw = String(choice.label ?? choice.name ?? "").trim();
  if (!raw) return "";
  if (/^microsoft word$/i.test(raw)) return "Word";
  if (/^microsoft excel$/i.test(raw)) return "Excel";
  if (/^microsoft powerpoint$/i.test(raw)) return "PowerPoint";
  if (/^quicktime player$/i.test(raw)) return "QuickTime";
  if (/adobe acrobat|acrobat reader/i.test(raw)) return "Acrobat";
  if (/photoshop/i.test(raw)) return "Photoshop";
  if (/illustrator/i.test(raw)) return "Illustrator";
  if (/elmedia/i.test(raw)) return "Elmedia";
  if (/google chrome/i.test(raw)) return "Chrome";
  if (/visual studio code|^code$/i.test(raw)) return "VS Code";
  if (/^db browser for sqlite$/i.test(raw)) return "SQLite Browser";
  return raw;
}

function filterBinaryApps(apps, defaultBundle, family) {
  const withoutEditors = apps.filter((app) => app.bundle === defaultBundle || !isCodeEditorApp(app));
  if (family === "pdf") {
    const dedicated = withoutEditors.filter((app) => PDF_PRIMARY_RE.test(appIdentity(app)));
    const rest = withoutEditors.filter(
      (app) => !PDF_PRIMARY_RE.test(appIdentity(app)) && !DESIGN_OR_OFFICE_NOISE_FOR_PDF_RE.test(appIdentity(app)),
    );
    const merged = [...dedicated, ...rest];
    if (merged.length > 0) return merged;
  }
  if (family === "doc" || family === "slides" || family === "sheet") {
    const cleaned = withoutEditors.filter((app) => app.bundle === defaultBundle || !DOC_NOISE_RE.test(appIdentity(app)));
    if (cleaned.length > 0) return cleaned;
  }
  return withoutEditors;
}

function lookupCachedApps(cache, ext, family) {
  if (!cache || typeof cache !== "object") return null;
  if (ext && Object.hasOwn(cache, ext)) return cache[ext];
  if (!BINARY_FAMILIES.has(family) && !HYBRID_FAMILIES.has(family)) return cache.__code__ ?? null;
  return null;
}

export const openAppsMethods = {
  resetOpenApps() {
    openAppsListeners.delete(this);
  },

  migrateOpenApps() {
    const legacy = shared(OPEN_APPS_CACHE);
    if (legacy != null) {
      openAppsCache ??= legacy;
      setShared(OPEN_APPS_CACHE, null);
    }
    if (legacy != null || shared(OPEN_APPS_WARMING) != null) setShared(OPEN_APPS_WARMING, null);
  },

  warmOpenApps(cx) {
    if (checking()) return;
    if (cachedApps() != null || openAppsWarming || warmAttempted) return;
    warmAttempted = openAppsWarming = true;
    cx.spawn(async () => {
      try {
        const res = await visibleExec("/usr/bin/python3", ["-B", HELPER(), "--warm-open-apps"], { timeout: 8000 });
        const raw = res?.stdout?.trim();
        if (res?.code === 0 && raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            openAppsCache = { ...parsed, ...cachedApps() };
            notifyOpenApps();
          }
        }
      } catch {
      } finally {
        openAppsWarming = false;
      }
    });
  },

  syncOpenApps(cx) {
    const file = this.file;
    if (!file || file.on || checking()) return;
    const ext = suffixOf(file.path);
    const binaryProblem = /binary|can't be shown/i.test(this.problem ?? "");
    const family = suffixFamily(file.path, { binaryProblem });
    openAppsListeners.add(this);
    const cache = cachedApps();
    if (cache == null && !warmAttempted) this.warmOpenApps(cx);
    if (openAppsWarming) return;

    // One-time lookup ONLY for an uncached binary or hybrid suffix (e.g. .blend, .psd, .dmg).
    if (
      ext &&
      (BINARY_FAMILIES.has(family) || HYBRID_FAMILIES.has(family)) &&
      !(cache && Object.hasOwn(cache, ext)) &&
      !pendingExtProbes.has(ext) &&
      !attemptedExtProbes.has(ext)
    ) {
      pendingExtProbes.add(ext);
      attemptedExtProbes.add(ext);
      const targetPath = file.path;
      cx.spawn(async () => {
        let entry;
        try {
          const res = await visibleExec("/usr/bin/python3", ["-B", HELPER(), "--open-apps", targetPath], { timeout: 6000 });
          const raw = res?.stdout?.trim();
          if (res?.code === 0 && raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed?.apps)) entry = parsed;
          }
        } catch {
        } finally {
          pendingExtProbes.delete(ext);
        }
        const prev = cachedApps();
        if (!entry && prev != null && !Object.hasOwn(prev, ext)) entry = { ext, defaultApp: null, apps: [] };
        if (entry) {
          openAppsCache = { ...prev, [ext]: entry };
          notifyOpenApps(ext);
        }
      });
    }
  },

  browserOpenRequest() {
    const file = this.file;
    if (this.linkBlocked || this.isClosed || this.notebookClosed) return null;
    if (this.isUnverifiedLocalLink?.() && !this.freezingDisplay?.()) return null;
    if (file?.on || !isValidPosixPath(file?.path) || !file.path.startsWith("/") || suffixFamily(file.path) !== "html") return null;
    const id = this.viewerEntry()?.space ?? this.viewerSpace ?? focused()?.space;
    const space = spaces().find(s => s.id === id);
    if (!space || space.machine) return null;
    return { space: space.id, url: "file://" + file.path.split("/").map(encodeURIComponent).join("/") };
  },

  openInBrowser() {
    if (this.isClosed || this.notebookClosed || this.linkBlocked || this.isUnverifiedLocalLink?.()) return;
    const request = this.browserOpenRequest();
    if (request) setShared(BROWSER_REQUEST, { ...request, seq: Date.now() });
  },

  viewerOpenSpec(t, { compact = false } = {}) {
    const file = this.file;
    if (!file || file.on || this.linkBlocked || this.isClosed || this.notebookClosed) return null;
    if (this.isUnverifiedLocalLink?.() && !this.freezingDisplay?.()) return null;
    const ext = suffixOf(file.path);
    const binaryProblem = /binary|can't be shown/i.test(this.problem ?? "");
    const family = suffixFamily(file.path, { binaryProblem });
    const editors = foundEditors();
    const light = isLight(t.background);
    const hasBetterIcons = Boolean(this.fileIcons);
    const probed = lookupCachedApps(cachedApps(), ext, family);
    const probedApps = Array.isArray(probed?.apps) ? probed.apps : [];
    const defaultBundle = probed?.defaultApp?.bundle ?? null;

    const seen = new Set();
    const choices = [];
    const appMap = new Map();

    const addApp = (app, { isEditor = false, divided = false } = {}) => {
      if (!app?.bundle || seen.has(app.bundle)) return false;
      seen.add(app.bundle);
      const item = {
        id: app.bundle,
        label: app.name,
        divided,
        iconSpec: isEditor
          ? editorIcon(app, { light, hasBetterIcons })
          : appChoiceIcon({ ...app, family, isEditor }, { light, hasBetterIcons }),
      };
      choices.push(item);
      appMap.set(app.bundle, app);
      return true;
    };

    const addFinder = (divided = true) => {
      choices.push({ id: FINDER_ID, label: "Show in Finder", icon: FINDER_ICON, divided });
    };

    const addDefault = (label = "Default App", divided = false) => {
      choices.push({ id: DEFAULT_APP_ID, label, icon: DEFAULT_ICON, divided });
    };

    if (BINARY_FAMILIES.has(family)) {
      const suitable = filterBinaryApps(probedApps, defaultBundle, family);
      for (const app of suitable) addApp(app, { isEditor: false });
      if (choices.length > 0) {
        addFinder(true);
      } else if (probed) {
        addFinder(false);
        addDefault("Choose Default App", false);
      } else {
        addDefault("Default App", false);
        addFinder(true);
      }
    } else if (HYBRID_FAMILIES.has(family)) {
      const dedicated = probedApps.filter((app) => {
        if (family === "plist" && /com\.apple\.dt\.xcode/i.test(app.bundle)) return true;
        return !isCodeEditorApp(app) && !isTextEdit(app) && !DOC_NOISE_RE.test(appIdentity(app));
      });
      for (const app of dedicated) addApp(app, { isEditor: false });
      const hadDedicated = choices.length > 0;
      let addedEditorDivider = false;
      for (const ed of editors) {
        const added = addApp(ed, { isEditor: true, divided: hadDedicated && !addedEditorDivider });
        if (added) addedEditorDivider = true;
      }
      if (choices.length === 0) addDefault("Default App", false);
      addFinder(true);
    } else {
      // Code, structured text, Markdown, and Notebooks.
      if (family === "markdown" && probed?.defaultApp && MARKDOWN_APP_RE.test(appIdentity(probed.defaultApp))) {
        addApp(probed.defaultApp, { isEditor: false });
      }
      for (const ed of editors) addApp(ed, { isEditor: true });
      for (const app of probedApps) {
        const idText = appIdentity(app);
        if (family === "markdown") {
          if (MARKDOWN_APP_RE.test(idText) || isCodeEditorApp(app) || isTextEdit(app)) {
            addApp(app, { isEditor: isCodeEditorApp(app) });
          }
        } else if (family === "notebook") {
          if (NOTEBOOK_APP_RE.test(idText)) {
            addApp(app, { isEditor: isCodeEditorApp(app) });
          }
        } else if (isCodeEditorApp(app) || isTextEdit(app)) {
          addApp(app, { isEditor: isCodeEditorApp(app) });
        }
      }
      if (choices.length === 0) addDefault("Default App", false);
      addFinder(true);
    }

    const primary = choices[0];
    const short = shortAppLabel(primary);
    const triggerLabel = !compact && short ? `Open in ${short}` : "Open in";
    const accessibilityLabel = short ? `Open in ${short}` : "Open in application";
    if (this.browserOpenRequest()) {
      choices.unshift({ id: HERDR_BROWSER, label: "Echo Browser", icon: BROWSER_GLOBE });
    }

    return {
      triggerLabel,
      accessibilityLabel,
      width: 216,
      choices,
      runChoice: (id) => {
        if (this.isClosed || this.notebookClosed || !this.file || this.linkBlocked || this.isUnverifiedLocalLink?.()) return;
        if (id === HERDR_BROWSER) {
          this.openInBrowser();
        } else if (id === FINDER_ID) {
          this.revealInFinder(this.file.path);
        } else if (id === DEFAULT_APP_ID) {
          this.openWithDefault(this.file.path);
        } else {
          const target = appMap.get(id);
          if (target) this.openInEditor(target, this.file.path);
        }
      },
    };
  },
};
