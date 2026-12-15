// Picks a file's or folder's icon from Echo Icons (Option A).
// Shared between this package's mods: each keeps an identical copy, because a mod can't import from
// another's folder. The icons themselves are read by path, so only echo-icons holds them.
import { appHome, readTextFile, watchFolder } from "herdr";

const PACK = "mods/echo-icons";

// Read once per copy and shared by its views; reread only when the icon pack's folder changes.
let table = null;
const POLL_MS = 10000;
// The longest path rule in the table has this many parts; the tests check it.
const RULE_PARTS = 2;

// The table, or null when the icon pack isn't installed, so the caller keeps its fallback icons.
// reread: read icons.json again, as after an update or an uninstall. A reread gives a new object,
// so a view can tell by identity alone whether it needs to redraw.
export async function loadFileIcons(reread = false) {
  if (!table || reread) table = await readTable();
  return table;
}

// Keeps view.fileIcons current and redraws the view when it changes: now, whenever the icon pack's
// folder changes, as on an update, and every 10 seconds while there's no folder to watch, so
// installing it needs no restart.
export function followFileIcons(view, cx) {
  view.fileIcons ??= null;
  const show = async (cx, reread) => {
    const next = await loadFileIcons(reread);
    if (view.isClosed || next === view.fileIcons) return;
    view.fileIcons = next;
    cx.notify();
  };
  cx.spawn(async (cx) => {
    await show(cx, false);
    while (!view.isClosed) {
      let timer;
      try {
        const watch = watchFolder(`${appHome()}/${PACK}`);
        view.fileIconWatch = watch;
        await watch;
      } catch {
        if (view.isClosed) break;
        await new Promise((done) => {
          timer = cx.timer.after(POLL_MS, done);
          view.fileIconWatch = { cancel: () => { timer?.cancel?.(); done(); } };
        });
      } finally {
        view.fileIconWatch = null;
      }
      if (view.isClosed) break;
      await show(cx, true);
    }
  });
}

async function readTable() {
  try {
    const text = await readTextFile(`${appHome()}/${PACK}/icons.json`);
    const read = text ? JSON.parse(text) : null;
    return read?.file && read?.folder && read?.fileNames && read?.folderNames && read?.fileExtensions ? read : null;
  } catch {
    return null;
  }
}

// Herdr's settings say nothing of light or dark, so a theme counts as light when its background is.
export function isLight(background) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(background ?? "")?.[1];
  if (!hex) return false;
  const [r, g, b] = hex.length === 3 ? [...hex].map((c) => parseInt(c + c, 16)) : [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 128;
}

// path: the full path, so a rule such as .github/workflows matches whichever folder is on show.
// A rule for a path beats a name, a name beats an extension, and the longest extension wins.
const resolvedIcons = new WeakMap();

export function fileIcon(table, path, { dir = false, open = false, light = false } = {}) {
  if (!table) return null;
  let memo = resolvedIcons.get(table);
  if (!memo) {
    // Most icons depend only on the basename. Keep the parent in the key
    // only for names that actually occur in a multi-component rule.
    const scopedNames = new Set();
    for (const rules of [table.fileNames, table.folderNames, table.light?.fileNames, table.light?.folderNames]) {
      for (const rule of Object.keys(rules ?? {}))
        if (rule.includes("/")) scopedNames.add(rule.slice(rule.lastIndexOf("/") + 1));
    }
    memo = { scopedNames, cache: new Map() };
    resolvedIcons.set(table, memo);
  }
  const { cache, scopedNames } = memo;
  const filename = path.replace(/\/+$/, "");
  const name = filename.slice(filename.lastIndexOf("/") + 1).toLowerCase();
  const parts = scopedNames.has(name) ? filename.toLowerCase().split("/").filter(Boolean).slice(-RULE_PARTS) : [name];
  const key = `${light ? 1 : 0}:${dir ? (open ? 2 : 1) : 0}:${parts.join("/")}`;
  if (cache.has(key)) return cache.get(key);
  const find = (kind, key) => (light && table.light?.[kind]?.[key]) || table[kind]?.[key];
  const names = dir ? "folderNames" : "fileNames";
  let icon;
  for (let i = Math.max(0, parts.length - RULE_PARTS); i < parts.length - 1 && !icon; i++)
    icon = find(names, parts.slice(i).join("/"));
  icon ??= find(names, name);
  for (let dot = name.indexOf("."); !dir && !icon && dot !== -1; dot = name.indexOf(".", dot + 1))
    icon = find("fileExtensions", name.slice(dot + 1));
  icon ??= dir ? table.folder : table.file;
  if (dir && open) icon = table.open?.[icon] ?? icon;
  const asset = `${PACK}/icons/${icon}.svg`;
  if (cache.size >= 2048) cache.delete(cache.keys().next().value);
  cache.set(key, asset);
  return asset;
}
