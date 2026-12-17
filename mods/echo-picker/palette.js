// The catalog and keybinding resolver also drive inline navigation. A command
// with a destination opens that picker; its choices carry concrete arguments.
const tabs = "echo-tabs.";
const spaces = "echo-spaces.";
const chrome = "echo-chrome.";
const dirs = ["left", "right", "up", "down"];

export const pickerModes = {
  search: ["Search", "Go to a tab, space or agent…"],
  commands: ["Commands", "Search commands…"],
  keybinds: ["Keybinds", "Search keyboard shortcuts…"],
  layouts: ["Layout", "Switch layout…"],
  themes: ["Theme", "Switch theme…"],
  "clone-layout": ["Duplicate Layout", "Choose a layout to duplicate…"],
  "reset-layout": ["Reset Layout", "Choose a layout to reset…"],
  "clone-mod": ["Duplicate Mod", "Choose a mod to duplicate…"],
};

const curated = {
  Tab: [
    ["New tab", "tab.new"], ["Go to space or tab…", tabs + "open-search", {}, "search"],
    ["Open mentioned file", tabs + "open-mentioned"], ["Rename tab", tabs + "rename-tab"], ["Close tab", tabs + "request-close"],
    ["Next tab", "tab.next"], ["Previous tab", "tab.prev"], ["Move tab left", "tab.move", { by: -1 }],
    ["Move tab right", "tab.move", { by: 1 }],
  ],
  Pane: [
    ["Split right", chrome + "split-right"], ["Split down", chrome + "split-down"],
    ["Close pane", tabs + "request-close-pane"], ["Toggle Focus mode or zoom pane", chrome + "focus-pane"], ["Rename pane", "pane.rename"],
    ...dirs.map(direction => ["Focus pane " + direction, "pane.go", { direction }]),
    ...dirs.map(direction => ["Swap pane " + direction, "pane.swap", { direction }]),
  ],
  Space: [["New space", "space.new"], ["Rename space", tabs + "rename-space"], ["Close space", tabs + "confirm-close-space"],
    ["Next space", spaces + "next-space"], ["Previous space", spaces + "previous-space"]],
  Agent: [["Next agent", spaces + "next-agent"], ["Previous agent", spaces + "previous-agent"]],
  "View & Inspector": [
    ["Toggle sidebar", chrome + "toggle-sidebar"], ["Toggle inspector", chrome + "toggle-inspector", {}, undefined, "files source control panel"],
    ["Show Files inspector", chrome + "show-files"], ["Show Source Control inspector", chrome + "show-source-control"],
    ["Hide inspector", chrome + "hide-inspector"], ["Find in Files or terminal", tabs + "request-find"],
    ["Toggle Reduce Transparency", chrome + "toggle-reduce-transparency"], ["Zoom in", "app.zoom_in"],
    ["Zoom out", "app.zoom_out"], ["Reset zoom", "app.zoom_reset"],
  ],
  "Appearance & Layout": [
    ["Switch theme…", "app.theme", {}, "themes"], ["Switch layout…", "layout.switch", {}, "layouts"],
    ["Duplicate layout…", "layout.clone", {}, "clone-layout"], ["Reset layout…", "layout.reset", {}, "reset-layout"],
    ["Duplicate mod…", "mod.clone", {}, "clone-mod"],
  ],
  Terminal: [["Copy terminal ID", tabs + "copy-terminal-id", {}, undefined, "hc id address clipboard"],
    ["Copy", "terminal.copy"], ["Paste", "terminal.paste"], ["Paste image", "terminal.paste_image"],
    ["Select all", "terminal.select_all"], ["Search terminal", "terminal.search"],
    ["Scroll to top", "terminal.scroll", { to: "top" }], ["Scroll to bottom", "terminal.scroll", { to: "bottom" }]],
  App: [
    ["Keyboard shortcuts…", tabs + "open-keybinds", {}, "keybinds"], ["Settings", "app.settings"],
    ...["look", "machines", "alerts", "updates", "privacy"].map(section =>
      ["Settings: " + capitalize(section), "app.settings", { section }]),
    ["Check for updates", "app.check_updates"], ["What is new", "app.whats_new"], ["Send feedback", "app.feedback"],
    ["Welcome", "app.welcome"], ["Open Native Command Palette", "app.palette"], ["Hide Herdr", "app.hide"],
    ["Minimize window", "window.minimize"], ["Quit Herdr", "app.quit"],
  ],
};

function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
function humanize(command) {
  return capitalize(command.replace(/^echo-[^.]+\./, "").replace(/[._:-]+/g, " "));
}
function actionId(command, args = {}) {
  const fields = Object.entries(args).sort(([a], [b]) => a.localeCompare(b));
  return fields.length ? command + ":" + JSON.stringify(fields) : command;
}
function action(group, title, command, args = {}, mode, words = "") {
  return { kind: "action", id: actionId(command, args), group, title, command, args, mode, words };
}
const builtins = Object.entries(curated).flatMap(([group, items]) => items.map(item => action(group, ...item)));

const MOD_DISCOVERY_TTL_MS = 15_000;
const modDiscoveryCache = new WeakMap();

function isMissingFileError(err) {
  if (typeof err?.code === "string" && err.code.length) return err.code === "ENOENT";
  const msg = String(err?.message ?? "");
  return /^(?:error:\s*)?enoent(?::|\b)/i.test(msg) || /\bno such file or directory\b/i.test(msg);
}

export async function discoverMods(fs, home) {
  const cacheable = Boolean(fs && (typeof fs === "object" || typeof fs === "function"));
  let byHome = cacheable ? modDiscoveryCache.get(fs) : null;
  const now = Date.now();
  const cached = byHome?.get(home);
  if (cached) {
    if (cached.promise) return cached.promise;
    const age = now - cached.at;
    if (age >= 0 && age < MOD_DISCOVERY_TTL_MS) return cached.value;
  }
  if (cacheable && !byHome) {
    byHome = new Map();
    modDiscoveryCache.set(fs, byHome);
  }
  const entry = { at: now, value: null, promise: null };
  if (byHome) {
    if (!byHome.has(home) && byHome.size >= 8) {
      for (const [k, v] of byHome) {
        if (!v.promise) {
          byHome.delete(k);
          if (byHome.size < 8) break;
        }
      }
    }
    byHome.set(home, entry);
  }
  const load = (async () => {
    const root = home + "/mods";
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch {
      if (byHome?.get(home) === entry) byHome.delete(home);
      return { names: [], extras: [] };
    }
    const names = entries.filter(e => e.isDirectory()).map(e => e.name).sort();
    let transientFailure = false;
    const manifests = await Promise.all(names.map(async name => {
      let raw;
      try {
        raw = await fs.readFile(root + "/" + name + "/mod.json", "utf8");
      } catch (err) {
        if (!isMissingFileError(err)) transientFailure = true;
        return [];
      }
      try {
        const { palette } = JSON.parse(raw);
        return Array.isArray(palette) ? palette : [];
      } catch {
        transientFailure = true;
        return [];
      }
    }));
    const value = { names, extras: manifests.flat() };
    if (byHome?.get(home) === entry) {
      if (transientFailure) {
        byHome.delete(home);
      } else {
        entry.at = Date.now();
        entry.value = value;
        entry.promise = null;
      }
    }
    return value;
  })();
  if (byHome?.get(home) === entry && entry.value === null) entry.promise = load;
  try {
    return await load;
  } catch (err) {
    if (byHome?.get(home) === entry) byHome.delete(home);
    throw err;
  }
}

export function commandCatalog(definitions, extras) {
  const rows = new Map(builtins.map(row => [row.id, row]));
  for (const item of extras) {
    if (typeof item?.title !== "string" || !item.title.trim() || typeof item.command !== "string" || !item.command.trim()) continue;
    if (item.args != null && (typeof item.args !== "object" || Array.isArray(item.args))) continue;
    if (item.command === "pane.close" || item.command === "tab.close" || item.command === "space.close" || item.command === "tab.rename" || item.command === "space.rename") continue;
    const group = typeof item.group === "string" && item.group.trim() && item.group !== "Recent" ? item.group : "Mod";
    const row = action(group, item.title, item.command, item.args ?? {}, undefined, item.words);
    if (!rows.has(row.id)) rows.set(row.id, row);
  }
  const represented = new Set([...rows.values()].map(row => row.command));
  represented.add("pane.close");
  represented.add("tab.close"); // The curated Close tab action owns the confirmation.
  represented.add("space.close"); // The curated Close space action owns the confirmation.
  represented.add("tab.rename"); // The curated Rename tab action opens the Liquid Glass rename dialog.
  represented.add("space.rename"); // The curated Rename space action opens the Liquid Glass rename dialog.
  for (const native of ["space.next", "space.prev", "agent.next", "agent.prev", "app.help", "pane.split", "pane.zoom"]) represented.add(native);
  for (const { name, args, about } of definitions) {
    if (!represented.has(name) && !args.some(arg => arg.required))
      rows.set(name, action("Other Commands", humanize(name), name, {}, undefined, about));
  }
  return [...rows.values()];
}

const symbols = { cmd: "⌘", shift: "⇧", alt: "⌥", ctrl: "⌃", tab: "⇥", enter: "↩", return: "↩", backspace: "⌫",
  left: "←", right: "→", up: "↑", down: "↓", escape: "⎋", space: "Space", delete: "⌦" };
export function macShortcut(keys) {
  return keys.trim().split(/\s+/).map(chord => {
    const parts = chord.toLowerCase().split("-");
    const key = chord.endsWith("--") ? "-" : parts.at(-1);
    const mods = ["ctrl", "alt", "shift", "cmd"].filter(mod => parts.includes(mod)).map(mod => symbols[mod]).join("");
    return mods + (symbols[key] ?? key.toUpperCase());
  }).join(" ");
}

const keySections = ["layout:echo", "global", "terminal"];
export function activeBindings(keys) {
  const selected = new Map();
  for (const section of keySections) for (const binding of keys) {
    const chord = section === "terminal" ? "terminal:" + binding.keys : binding.keys;
    if (binding.section === section && !selected.has(chord)) selected.set(chord, binding);
  }
  return [...selected.values()];
}

const bindingModes = new Map([
  [tabs + "open-search", "search"], [tabs + "open-palette", "commands"], [tabs + "open-keybinds", "keybinds"],
  [tabs + "open-layouts", "layouts"], ["mod.open:echo-picker", "search"],
]);
const bindingGroups = ["Spaces", "Tabs", "Panes", "Agents", "View & Inspector", "Terminal", "App"];
function bindingGroup(command, group) {
  if (group === "View & Inspector" || group === "Appearance & Layout" || command.startsWith("layout.")) return "View & Inspector";
  if (command.startsWith("agent.") || group === "Agent" || command.startsWith(spaces) && command.includes("agent")) return "Agents";
  if (group === "Space" || command.startsWith("space.") || command.startsWith(spaces)) return "Spaces";
  if (group === "Tab" || command.startsWith("tab.")) return "Tabs";
  if (group === "Pane" || command.startsWith("pane.")) return "Panes";
  if (group === "Terminal" || command.startsWith("terminal") || command === "send") return "Terminal";
  return "App";
}

function resolveBinding(raw, byId, byMode, defs) {
  const text = typeof raw === "string" ? raw : raw?.command ?? "";
  if (text === tabs + "new-tab") return byId.get("tab.new");
  if (text === "pane.close") return byId.get(tabs + "request-close-pane");
  if (text === "tab.close") return byId.get(tabs + "request-close");
  if (text === "space.close") return byId.get(tabs + "confirm-close-space");
  if (text === "tab.rename") return byId.get(tabs + "rename-tab");
  if (text === "space.rename") return byId.get(tabs + "rename-space");
  if (text === tabs + "request-find") return action("View & Inspector", "Find in Files or terminal", text);
  if (bindingModes.has(text)) {
    const mode = bindingModes.get(text);
    return byMode.get(mode) ?? action("App", "Command palette", text, {}, mode);
  }
  const colon = text.indexOf(":");
  let command = colon < 0 ? text : text.slice(0, colon);
  const value = colon < 0 ? null : text.slice(colon + 1);
  const def = defs.get(command);
  let args = typeof raw === "object" ? raw.args ?? {} : {};
  if (value !== null) {
    // Herdr passes a mod's suffix through nextCommand verbatim. App command
    // shorthand fills the first declared parameter, including numeric indices.
    const param = def?.args[0]?.name;
    if (param) args = { [param]: ["index", "by", "lines", "pages", "px"].includes(param) ? Number(value) : value };
    else if (!def && command.includes(".")) command = text;
  }
  const known = byId.get(actionId(command, args));
  if (known) return known;
  const title = command === "send" ? "Send text to terminal" : command === "terminal" ? "Pass key to terminal"
    : humanize(command) + (Object.keys(args).length ? " " + Object.values(args).join(" ") : "");
  const row = action("", title, command, args);
  row.disabled = def ? def.args.some(arg => arg.required && !(arg.name in args)) : !command.includes(".");
  return row;
}

export function keybindingRows(keys, catalog, definitions, macos = true) {
  const defs = new Map(definitions.map(def => [def.name, def]));
  const byId = new Map(catalog.map(row => [row.id, row]));
  const byMode = new Map(catalog.filter(row => row.mode).map(row => [row.mode, row]));
  const rows = [], byChord = new Map();
  for (const binding of activeBindings(keys)) {
    const row = resolveBinding(binding.action, byId, byMode, defs);
    const previous = byChord.get(binding.keys);
    if (previous?.id === row.id) continue;
    const group = binding.section === "terminal" ? "Terminal" : bindingGroup(row.command, row.group);
    const context = binding.section.startsWith("layout:") ? "Layout" : capitalize(binding.section);
    const bindingRow = { ...row, group, context, keycap: macos ? macShortcut(binding.keys) : binding.keys, shortcut: binding.keys };
    if (previous) {
      previous.badge = previous.context;
      bindingRow.badge = context;
    }
    byChord.set(binding.keys, bindingRow);
    rows.push(bindingRow);
  }
  return rows;
}

function matches(row, filter) {
  const terms = filter.toLowerCase().trim().split(/\s+/);
  const command = row.command?.replace(/^echo-[^.]+\./, "");
  return [row.title, command, row.group, row.words, row.keycap, row.shortcut, row.context].some(field =>
    typeof field === "string" && terms.every(word => field.toLowerCase().includes(word)));
}
function grouped(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  return [...groups].flatMap(([title, items]) => [{ kind: "head", title }, ...items]);
}

export const recentKey = "echo-picker.recent";
export function recentCommands(json) {
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? [...new Set(list.filter(id => typeof id === "string"))].slice(0, 5) : [];
  } catch { return []; }
}
export function rememberCommand(ids, id) { return [id, ...ids.filter(old => old !== id)].slice(0, 5); }

export function commandRows(catalog, bindings, recent, filter) {
  const keycaps = new Map();
  for (const row of bindings) if (!keycaps.has(row.id)) keycaps.set(row.id, row.keycap);
  const all = catalog.map(row => ({ ...row, keycap: keycaps.get(row.id) }));
  const history = filter.trim() ? [] : recent.flatMap(id => {
    const row = all.find(row => row.id === id);
    return row ? [{ ...row, group: "Recent" }] : [];
  });
  return grouped([...history, ...all.filter(row => matches(row, filter))]);
}
export function shortcutRows(bindings, filter) {
  return grouped(bindings.filter(row => matches(row, filter))
    .sort((a, b) => bindingGroups.indexOf(a.group) - bindingGroups.indexOf(b.group)));
}

const choiceCommands = { themes: "app.theme", layouts: "layout.switch", "clone-layout": "layout.clone",
  "reset-layout": "layout.reset", "clone-mod": "mod.clone" };
export function choiceRows(mode, choices, current, filter) {
  const group = mode === "themes" ? "Themes" : mode === "clone-mod" ? "Mods" : "Layouts";
  return grouped(choices.map(choice => {
    const name = String((typeof choice === "string" ? choice : choice?.name) ?? "");
    const row = action(group, name, choiceCommands[mode], { name });
    if (mode === "themes") {
      row.swatch = choice?.colors?.surface ?? choice?.background ?? choice?.colors?.background;
      row.accent = choice?.colors?.accent;
      row.badge = choice?.light ? "Light" : "Dark";
      row.words = row.badge;
    }
    row.current = name === current;
    return row;
  }).filter(row => matches(row, filter)));
}
