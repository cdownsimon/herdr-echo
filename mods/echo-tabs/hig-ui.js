import { Background, PathBuilder, View, div, image, svg } from "gpui-kit";
import { shared, settings, theme, window as appWindow } from "herdr";
import * as herdr from "herdr";

const INSPECTORS = "echo.inspector-records";
const INSPECTOR_SWITCH = "echo.inspector-switch";
const PANEL_MOTION = "echo.inspector-motion";
const PANEL_EXITS = "echo.inspector-exits";
const INSPECTOR_HOVER = "echo.inspector-hover";
const INSPECTOR_SETTLED = "echo.inspector-settled";
const HIG = "echo";
export const ENTER_MS = 180;
export const EXIT_MS = 140;
export const CROSSFADE_MS = 110;
export const CONTENT_FADE_MS = 120;
export const DISMISS_MS = 100;
const IN = "ease-out", OUT = "ease-in";
const OVERLAY_SPRING = { response: 220, damping: 0.82 };
export const inspectorMotionKey = PANEL_MOTION;
export const sidebarMotionKey = "echo.sidebar-motion";
export const WORKTREE_PARENTS = "echo.worktree-parents";

export function worktreeParentSpace(spaceId, allSpaces = herdr.spaces()) {
  if (!spaceId) return null;
  const parentId = shared(WORKTREE_PARENTS)?.[spaceId];
  if (!parentId || parentId === spaceId) return null;
  return allSpaces.some(space => space.id === parentId) ? parentId : null;
}
const motionTime = (duration, movement = false, reduced = reduceMotion()) => !reduced ? duration : movement ? 0 : Math.min(duration, 100);
const defaultInspectors = [
  { id: "files", label: "Files", icon: "mods/echo-files/icons/file.svg" },
  { id: "source-control", label: "Source Control", icon: "mods/echo-git/icons/graph.svg" },
];
const namedInspector = view => view === "changes" || view === "git" ? "source-control" : view;
const records = () => shared(INSPECTORS) ?? {};

export function migrateInspectors(legacy) {
  const saved = records(), migrated = { ...saved };
  let changed = false;
  for (const [id, old] of Object.entries(legacy ?? {})) {
    if (Object.hasOwn(saved, id)) continue;
    const view = namedInspector(typeof old === "string" ? old : old?.view);
    const open = old === null ? false : old?.open;
    const record = {};
    if (validInspector(view)) record.view = view;
    if (typeof open === "boolean") record.open = open;
    if (!Object.keys(record).length) continue;
    migrated[id] = record;
    changed = true;
  }
  if (changed) herdr.setShared(INSPECTORS, migrated);
}

export function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
}

export function inspectorStack(root = herdr.layout()) {
  return findLayoutNode(root, "inspector-body") ?? findLayoutNode(root, "inspector");
}

export function inspectorItems(root = herdr.layout()) {
  const children = inspectorStack(root)?.children ?? [];
  if (!children.length) return defaultInspectors;
  return children.filter(child => child.id && (!child.type || child.type === "block")).map(child => {
    const props = child.content?.props, defaults = defaultInspectors.find(item => item.id === child.id);
    return {
      id: child.id,
      label: props?.inspectorTitle ?? defaults?.label ?? child.id.split(/[-_]+/)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(" "),
      icon: props?.inspectorIcon ?? defaults?.icon ?? "mods/echo-icons/ui/layers.svg",
    };
  });
}

const validInspector = (view, root = herdr.layout()) => inspectorItems(root).some(item => item.id === view);
const innerInspector = node => node?.type === "stack" ? node : findLayoutNode(node, "inspector-body") ?? node;
function panelState(node, root = herdr.layout()) {
  if (!node) return;
  const stack = innerInspector(node);
  return { open: !node.hidden, view: validInspector(stack.active, root) ? stack.active : inspectorItems(root)[0]?.id ?? "files" };
}

function desiredPanel(id, current) {
  const saved = records()[id];
  return { open: saved?.open ?? current.open, view: validInspector(saved?.view) ? saved.view : current.view };
}
const panelMatches = (now, want) => now.open === want.open && (!want.open || now.view === want.view);

function savePanel(id, panel, saved = records()) {
  if (!id || (saved[id]?.open === panel.open && saved[id]?.view === panel.view)) return;
  herdr.setShared(INSPECTORS, { ...saved, [id]: panel });
}

function applyPanel(now, want) {
  if (!want.open) {
    if (now.open) herdr.run("layout.hide", { id: "inspector" });
    return;
  }
  if (now.view !== want.view) herdr.run("layout.select", { stack: inspectorStack()?.id ?? "inspector", child: want.view });
  if (!now.open) herdr.run("layout.show", { id: "inspector" });
}

// Exits, unfinished views and missed layout primes can hide content beyond the tween.
const masksPanel = phase => phase.kind === "exit" || phase.kind === "view" || phase.seed;
const panelExpired = phase => Date.now() - phase.at >= panelTime(phase.kind);
const liveExit = phase => phase?.kind === "exit" && !panelExpired(phase);

function clearPanelMotion(space, phase) {
  herdr.setShared(PANEL_MOTION, { kind: "idle", space, at: Date.now(), serial: phase.serial + 1 });
}

function animatePanel(now, want, space, switchSpace = false) {
  // A raw layout.show can expose the last exit frame even after its timer expired.
  const phase = inspectorMotion(want.open ? space : undefined);
  const closing = now.open && phase?.kind === "exit";
  let kind;
  if (now.open && !want.open) kind = "exit";
  else if (!now.open || closing) kind = want.open ? "enter" : null;
  else if (now.view !== want.view && !switchSpace) kind = "view";
  else if (phase?.kind === "view" && !switchSpace) kind = "reveal";
  if (!kind) {
    if (switchSpace) {
      const current = phase ?? shared(PANEL_MOTION);
      if (current && current.kind !== "idle" && (masksPanel(current) || !panelExpired(current)))
        clearPanelMotion(space, current);
    }
    applyPanel(now, want);
    return;
  }
  const at = Date.now();
  const motion = { kind, space, view: want.view, at,
    serial: (shared(PANEL_MOTION)?.serial ?? 0) + 1,
    seed: kind === "enter" && !switchSpace && (!closing || now.view !== want.view),
  };
  if (kind === "enter" || kind === "exit") {
    const moving = now.open && (phase?.kind === "enter" || phase?.kind === "exit");
    motion.from = moving ? panelVisibility(phase) : now.open || switchSpace ? 1 : 0;
  }
  if (kind === "exit" && phase?.space === space && liveExit(phase)) return;
  if (kind === "exit") {
    // Browser and the panel owner load separate copies of this module.
    const exits = shared(PANEL_EXITS) ?? {};
    herdr.setShared(PANEL_EXITS, { ...exits, [space]: (exits[space] ?? 0) + 1 });
  }
  herdr.setShared(PANEL_MOTION, motion);
  if (kind === "exit" || kind === "view") herdr.run("echo-chrome.finish-panel");
  else {
    applyPanel(now, want);
    if (phase?.kind === "exit" || phase?.kind === "view") herdr.run("echo-chrome.finish-panel");
  }
}

function inspectorMotion(reopeningSpace) {
  const phase = shared(PANEL_MOTION);
  if (reopeningSpace && phase?.kind === "exit" && phase.space === reopeningSpace) return phase;
  return phase && Date.now() - phase.at < 1500 ? phase : null;
}

function inspectorExitPhase() {
  const phase = shared(PANEL_MOTION);
  if (phase?.kind !== "exit" && phase?.kind !== "hidden") return null;
  if (phase.space && !herdr.spaces().some(s => s.active && s.id === phase.space)) return null;
  return phase;
}

export function inspectorExiting() {
  const phase = inspectorExitPhase();
  return !!phase && (phase.kind === "hidden" || phase.at == null || !panelExpired(phase));
}

export function inspectorHoverToken() {
  const space = herdr.spaces().find(s => s.active)?.id ?? "";
  const rev = shared(PANEL_EXITS)?.[space] ?? 0;
  const phase = shared(PANEL_MOTION);
  const local = phase && (!phase.space || phase.space === space);
  const exit = local && (phase.kind === "exit" || phase.kind === "hidden")
    ? `${phase.kind}:${phase.serial ?? ""}:${phase.at ?? ""}` : "";
  return { space, rev, exit };
}

export function inspectorScrollbarPhase() {
  const phase = inspectorMotion();
  if (phase?.kind !== "exit" && !(phase?.kind === "enter" && phase.seed)) return null;
  if (panelExpired(phase)) return null;
  return phase.space === herdr.spaces().find(item => item.active)?.id ? phase : null;
}

function panelTime(kind) {
  if (kind === "exit" || kind === "enter")
    return reduceMotion() ? motionTime(CROSSFADE_MS) : kind === "exit" ? EXIT_MS : ENTER_MS;
  return Math.ceil(motionTime(CROSSFADE_MS) / 2);
}

function panelVisibility(phase) {
  const from = phase.from ?? (phase.kind === "exit" || !phase.seed ? 1 : 0);
  const elapsed = Math.min(1, Math.max(0, (Date.now() - phase.at) / panelTime(phase.kind)));
  return phase.kind === "exit" ? from * (1 - elapsed ** 3) : 1 - (1 - from) * (1 - elapsed) ** 3;
}

export const sidebarTime = exiting => panelTime(exiting ? "exit" : "enter");

export function withAlpha(color, alphaHex) {
  return typeof color === "string" && /^#[a-f0-9]{6}([a-f0-9]{2})?$/i.test(color)
    ? color.slice(0, 7) + alphaHex : color;
}

export function parseWorktreePorcelainZ(stdout) {
  const records = [];
  for (const block of stdout.split("\0\0")) {
    const [first, ...fields] = block.split("\0");
    if (!first.startsWith("worktree ")) continue;
    const row = { path: first.slice(9), head: null, branch: null, bare: false, detached: false,
      locked: false, lockReason: null, prunable: false, primary: false };
    for (const field of fields) {
      if (field.startsWith("HEAD ")) row.head = field.slice(5);
      else if (field.startsWith("branch ")) row.branch = field.slice(7).replace(/^refs\/heads\//, "");
      else if (field === "bare" || field === "detached") row[field] = true;
      else if (field === "locked" || field.startsWith("locked ")) {
        row.locked = true;
        row.lockReason = field.slice(7) || null;
      } else if (field === "prunable" || field.startsWith("prunable ")) row.prunable = true;
    }
    records.push(row);
  }
  if (records.length && !records.some(row => row.bare)) records[0].primary = true;
  return records;
}

export async function classifyGitCheckout(execFn, folder, on) {
  const read = flag => execFn("git", ["rev-parse", "--path-format=absolute", flag], { cwd: folder, on });
  const output = result => {
    if (result.code !== 0) throw new Error(result.stderr || "Git checkout lookup failed");
    return result.stdout.replace(/\r?\n$/, "");
  };
  const [result, admin, common] = await Promise.all([read("--show-toplevel"), read("--absolute-git-dir"), read("--git-common-dir")]);
  if (result.code !== 0 && /not a git repository/i.test(result.stderr)) return null;
  const top = output(result);
  const gitDir = output(admin), commonDir = output(common);
  const linked = gitDir !== commonDir;
  let main = top;
  if (linked) {
    const listing = await execFn("git", ["worktree", "list", "--porcelain", "-z"], { cwd: folder, on });
    if (listing.code !== 0) throw new Error(listing.stderr || "Git worktree listing failed");
    const [first] = parseWorktreePorcelainZ(listing.stdout);
    if (!first || (!first.primary && !first.bare)) throw new Error("Git returned no primary or bare worktree record");
    main = first.path;
    if (first.primary && main === commonDir) {
      // Submodules record their worktree explicitly. A detached administrative directory may have no backlink.
      const configured = await execFn("git", ["config", "--local", "--get", "core.worktree"], { cwd: folder, on });
      if (configured.code === 0) {
        const primary = await execFn("git", ["--git-dir", commonDir, "rev-parse", "--show-toplevel"], { cwd: commonDir, on });
        main = output(primary);
      } else if (configured.code !== 1) throw new Error(configured.stderr || "Git worktree configuration lookup failed");
    }
  }
  const parts = main.replace(/\/+$/, "").split("/");
  const name = parts.at(-1) === ".bare" ? parts.at(-2) : linked && main === commonDir ? parts.at(-1).replace(/\.git$/, "") : parts.at(-1);
  return { top, gitDir, commonDir, main, name, linked };
}

export function focusMainPane(spaceId) {
  focusMain(herdr.spaces().find(space => spaceId === undefined ? space.active : space.id === spaceId));
}

export function schedulePanelFinish(cx, previous) {
  previous?.cancel();
  const phase = inspectorMotion();
  if (phase?.kind !== "exit" && phase?.kind !== "view") return null;
  return cx.timer.after(Math.max(0, phase.at + panelTime(phase.kind) - Date.now()), () => {
    if (shared("layout") !== HIG || shared(PANEL_MOTION)?.serial !== phase.serial) return;
    const pending = shared(INSPECTOR_SWITCH);
    if (pending?.interrupted === phase.serial) return;
    if (herdr.spaces().find(item => item.active)?.id !== phase.space) {
      // Local commands can lose their finish while away. Routed selections still own their rollback.
      if (pending?.to === phase.space && pending.from == null && pending.want.view === phase.view
          && pending.want.open === (phase.kind === "view"))
        herdr.setShared(INSPECTOR_SWITCH, { ...pending, interrupted: phase.serial });
      return;
    }
    if (phase.kind === "exit") {
      herdr.run("layout.hide", { id: "inspector" });
      // The host can batch the hide and an external show into a single visible frame.
      if (pending?.to === phase.space && !pending.want.open
          && (pending.from == null || findLayoutNode(herdr.layout(), "inspector")?.hidden))
        herdr.setShared(INSPECTOR_SWITCH, null);
    } else {
      herdr.setShared(PANEL_MOTION, { ...phase, kind: "reveal", seed: true, at: Date.now(), serial: phase.serial + 1 });
      if (validInspector(phase.view)) herdr.run("layout.select", { stack: inspectorStack()?.id ?? "inspector", child: phase.view });
    }
  });
}

export function inspectorSelection(node) {
  if (!node || node.hidden) return null;
  const phase = inspectorMotion();
  if ((liveExit(phase) || phase?.kind === "view") && phase.space === herdr.spaces().find(item => item.active)?.id)
    return phase.kind === "exit" ? null : phase.view;
  return innerInspector(node).active;
}

export const inspectorOpen = node => Boolean(inspectorSelection(node));

export const TAB_FOCUS = "echo-tabs.focused-panes";

// Pane.focused clears when a tab loses focus. Only trust IDs still in this tab.
export function focusedTabPane(local, saved) {
  const live = local.find(p => p.focused);
  if (live || local.length < 2) return live;
  const id = (saved ?? shared(TAB_FOCUS))?.[local[0].tab];
  return id ? local.find(p => p.pane === id) : undefined;
}

function focusMain(space) {
  const tab = space?.tabs.find(child => child.active);
  if (!tab) return;
  const panes = herdr.panes().filter(item => item.tab === tab.id);
  const pane = focusedTabPane(panes) ?? panes.find(item => item.terminal) ?? panes[0];
  if (pane) herdr.run("pane.focus", { pane: pane.pane });
}

function beginPanelSwitch(to, want, from, before) {
  herdr.setShared(INSPECTOR_SWITCH, { to, want, from, before, at: Date.now() });
}

export function showInspector(view) {
  const root = herdr.layout(), node = findLayoutNode(root, "inspector");
  const now = panelState(node, root);
  if (!now) return;
  const space = herdr.spaces().find(item => item.active);
  const remembered = records()[space?.id]?.view;
  const previous = inspectorSelection(node) ?? remembered;
  const want = validInspector(view, root) ? { open: true, view }
    : { open: false, view: validInspector(previous, root) ? previous : now.view };
  if (space) {
    if (!panelMatches(now, want) || inspectorMotion()?.kind === "exit" || inspectorMotion()?.kind === "view")
      beginPanelSwitch(space.id, want);
    savePanel(space.id, want);
  }
  if (!want.open && now.open) focusMain(space);
  animatePanel(now, want, space?.id);
}

export function toggleInspector() {
  const root = herdr.layout(), node = findLayoutNode(root, "inspector");
  if (inspectorOpen(node)) return showInspector(null);
  const space = herdr.spaces().find(item => item.active);
  const remembered = records()[space?.id]?.view;
  showInspector(validInspector(remembered, root) ? remembered : panelState(node, root)?.view ?? inspectorItems(root)[0]?.id);
}

// Owned navigation prepares the destination and dispatches selection in a
// single handler. The tabs listener covers selections originating in Herdr.
export function selectWithInspector(id, command = "space.select", args = { id }) {
  if (shared("layout") === HIG) {
    const spaces = herdr.spaces();
    if (!spaces.some(space => space.id === id)) return;
    const from = spaces.find(space => space.active);
    const now = panelState(findLayoutNode(herdr.layout(), "inspector"));
    if (now && id !== from?.id) {
      const want = desiredPanel(id, now);
      const phase = inspectorMotion(want.open ? id : undefined);
      if (!panelMatches(now, want) || shared(INSPECTOR_SWITCH) || (phase && phase.kind !== "idle" && masksPanel(phase)))
        beginPanelSwitch(id, want, from?.id, now);
      savePanel(id, want);
      animatePanel(now, want, id, true);
    }
  }
  herdr.run(command, args);
}

export function runWithInspector(command, args = {}) {
  if (shared("layout") !== HIG || !["space.select", "tab.select", "agent.focus", "pane.focus", "terminal.peek"].includes(command)) {
    herdr.run(command, args);
    return;
  }
  const spaces = herdr.spaces();
  let space;
  if (command === "space.select") space = spaces.find(item => item.id === args.id) ?? spaces[args.index - 1];
  else if (command === "tab.select") space = spaces.find(item => item.tabs.some(tab => tab.id === args.id));
  else if (command === "agent.focus" || command === "pane.focus" || command === "terminal.peek") {
    const panes = herdr.panes();
    const own = panes.find(pane => args.pane ? pane.pane === args.pane : pane.terminal === args.terminal);
    const tab = own?.tab;
    const agent = herdr.agents().find(item => item.address === args.terminal);
    space = spaces.find(item => item.id === agent?.space || item.tabs.some(child => child.id === tab));
    if (!space && args.terminal) {
      const terminals = herdr.terminals();
      let target = terminals.find(item => item.address === args.terminal);
      const visited = new Set();
      while (target?.parent && !visited.has(target.address)) {
        visited.add(target.address);
        const pane = panes.find(item => item.terminal === target.parent);
        space = pane && spaces.find(item => item.tabs.some(child => child.id === pane.tab));
        if (space) break;
        target = terminals.find(item => item.address === target.parent);
      }
    }
  }
  if (command === "terminal.peek") {
    if (space) selectWithInspector(space.id);
    openAgentPeek(args.terminal);
  } else if (space) selectWithInspector(space.id, command, args);
  else herdr.run(command, args);
}

const PEEK_WINDOW_KEY = "echo-peek";

export function peekSheetLayout(terminal) {
  return {
    id: "hig-peek-card",
    type: "column",
    resizable: false,
    radius: 18,
    background: "#00000000",
    border: { width: 1.5, color: "#00000000" },
    children: [
      {
        id: "hig-peek-header",
        type: "block",
        size: { px: 36 },
        resizable: false,
        content: { mod: "echo-agents", props: { role: "peek-header", terminal } },
      },
      { id: "hig-peek-terminal", type: "block", content: { terminal } },
    ],
  };
}

export function openAgentPeek(terminal) {
  if (!terminal) return null;
  if (shared("layout") !== HIG) {
    herdr.run("terminal.peek", { terminal });
    return null;
  }
  if (!herdr.terminals().some((term) => term.address === terminal && term.state === "live")) return null;
  return herdr.openOverlay({
    mod: "echo-agents",
    kind: "window",
    key: PEEK_WINDOW_KEY,
    width: 1,
    height: 1,
    at: { x: 0, y: 0 },
    frame: "none",
    props: { role: "peek-sheet", terminal },
  });
}

export function followInspector(space, node, previous) {
  if (!space || !node) return previous;
  const now = panelState(node);
  const phase = now.open ? shared(PANEL_MOTION) : null;
  const pending = shared(INSPECTOR_SWITCH);
  // The original timer already fired, even if a preference change extended the current duration.
  const interrupted = pending?.interrupted != null && pending.from == null && pending.to === space.id
    && phase?.space === space.id && pending.interrupted === phase.serial;
  if (pending) {
    const matched = pending.to === space.id && panelMatches(now, pending.want);
    if (!matched && !interrupted && Date.now() - pending.at < 1200) return previous;
    herdr.setShared(INSPECTOR_SWITCH, null);
    if (matched || interrupted) previous = space.id;
    // A rejected selection can leave the panel staged in the outgoing space.
    else if (pending.from === space.id && !panelMatches(now, pending.before)) {
      beginPanelSwitch(space.id, pending.before);
      applyPanel(now, pending.before);
      return space.id;
    }
  }
  // A raw return and layout.show can reach Tabs together. Honor that show before restoring a saved close.
  const reopened = phase?.kind === "exit" && phase.space === space.id && panelExpired(phase);
  if (space.id !== previous && !reopened) {
    const want = desiredPanel(space.id, now);
    if (!panelMatches(now, want)) {
      beginPanelSwitch(space.id, want);
      savePanel(space.id, want);
      animatePanel(now, want, space.id, true);
      return space.id;
    }
  }
  const saved = records(), remembered = saved[space.id];
  // Host layout.show bypasses animatePanel, including on a same-space reopen.
  if (phase && phase.kind !== "idle" && (interrupted || remembered?.open === false
      || (masksPanel(phase) && (phase.space !== space.id || panelExpired(phase)))))
    clearPanelMotion(space.id, phase);
  savePanel(space.id, now.open ? now : { ...now, view: remembered?.view ?? now.view }, saved);
  return space.id;
}

// Seed the native transition in a real layout pass. The next native render
// can then retarget it. Every callback is checked against its current token.
export function prime(id, start, pending) {
  return div().id(id).absolute().top(0).left(0).size(1)
    .on_size_change((_size, cx) => {
      if (pending?.cancelled || pending?.timer) return;
      const timer = cx.timer.after(0, start);
      if (pending) pending.timer = timer;
      return timer;
    });
}

const tween = (el, property, duration, easing = IN, reduced = reduceMotion()) =>
  el.transition(property, { duration: motionTime(duration, property !== "opacity", reduced), easing });

export function springMotion(el, property, policy, snap = false, reduced = reduceMotion()) {
  const native = typeof el.spring === "function";
  if (snap || reduced || !native) {
    el = el.transition(property, { duration: snap || reduced ? 0 : policy?.response ?? 180, easing: IN });
    // GPUI keys spring state separately from transition state. On a native
    // snap, seed the spring at rest so its next target moves from this frame.
    if (snap && native && !reduced) el = el.spring(property, { ...policy, response: 0 });
    return el;
  }
  return el.spring(property, policy);
}

export function fadeOpacity(el, duration, exiting = false) {
  return tween(el, "opacity", duration, exiting ? OUT : IN);
}

export function heightMotion(el, duration, exiting = false) {
  return tween(el, "height", duration, exiting ? OUT : IN);
}

export function rubberBand(offset, limit, resistance = 0.55) {
  if (!(limit > 0) || !Number.isFinite(offset)) return 0;
  return Math.sign(offset) * limit * (1 - 1 / ((Math.abs(offset) * resistance) / limit + 1));
}

export const SELECTION_SPRING = { response: 170, damping: 0.88 };

// Longer jumps cover more pixels per millisecond without extending the wait past 240 ms.
export function travelDuration(distance) {
  const d = Math.abs(Number(distance) || 0);
  if (d < 1) return 0;
  return Math.min(240, Math.round(110 + 4.2 * Math.sqrt(d)));
}

// Keep the selection damping while scaling in-view travel up to a 200 ms response.
export function travelSpring(distance, base = SELECTION_SPRING) {
  const d = Math.abs(Number(distance) || 0);
  if (d < 1) return base;
  return { ...base, response: Math.min(200, Math.round(130 + 2.4 * Math.sqrt(d))) };
}

export class SlidingHighlight {
  render(id, target, t, look = glassLook(t), { snap = false, properties = ["top"], capsule = false } = {}) {
    if (!target) {
      this.visible = false;
      this.last = null;
      return null;
    }
    const { top, height, left = 0, right = 0, width, radius = 8, scope } = target;
    const changedScope = scope !== this.scope;
    const immediate = snap || changedScope || !this.visible || !this.last;
    this.scope = scope;
    this.visible = true;
    this.last = { top, height, left };
    const rim = look.sculpted ? (look.dark ? "#ffffff22" : "#00000014") : "#00000000";
    let pill = div().id(id).absolute().top(top).left(left).h(height)
      .when(capsule, el => el.rounded_full()).when(!capsule, el => el.rounded(radius))
      .bg(t.selected).border_1().border_color(rim);
    if (width !== undefined) pill = pill.w(width);
    else pill = pill.right(right);
    for (const prop of properties) pill = springMotion(pill, prop, SELECTION_SPRING, immediate);
    return pill;
  }
}

export class OverlayMotion {
  render(id, el, offset = 6, exitOffset = offset) {
    const entering = this.visible !== true && !this.exiting;
    const duration = entering ? 0 : this.exiting ? DISMISS_MS : CONTENT_FADE_MS;
    const shift = entering ? offset : this.exiting ? exitOffset : 0;
    const edge = !reduceMotion() ? shift : 0;
    el = fadeOpacity(el.id(id).relative().opacity(entering || this.exiting ? 0 : 1), duration, this.exiting);
    if (offset || exitOffset) springMotion(el.top(edge), "top", OVERLAY_SPRING, entering);
    if (entering) el.child(prime(`${id}-enter`, cx => {
      if (this.closed || this.exiting) return;
      this.visible = true;
      cx.notify();
    }));
    return el;
  }

  dismiss(cx, close) {
    if (this.closed || this.exiting) return;
    this.exiting = true;
    if (!this.visible) {
      close(cx);
      return;
    }
    this.timer?.cancel();
    const token = this.dismissToken = (this.dismissToken ?? 0) + 1;
    cx.notify();
    this.timer = cx.timer.after(DISMISS_MS, doneCx => {
      if (this.closed || this.dismissToken !== token || !this.exiting) return;
      this.timer = null;
      close(doneCx);
    });
  }

  cancelDismiss(cx) {
    if (this.closed || !this.exiting) return false;
    this.dismissToken = (this.dismissToken ?? 0) + 1;
    this.timer?.cancel();
    this.timer = null;
    this.exiting = false;
    cx?.notify?.();
    return true;
  }

  reset() {
    this.dismissToken = (this.dismissToken ?? 0) + 1;
    this.timer?.cancel();
    this.timer = null;
    this.visible = false;
    this.exiting = false;
  }

  close() {
    this.closed = true;
    this.reset();
  }
}

export class Disclosure {
  close() {
    this.timer?.cancel();
    this.timer = null;
    this.serial = (this.serial ?? 0) + 1;
    this.seeding = false;
  }

  render(id, height, body, scope, immediate = false) {
    const open = height > 0;
    const reset = scope !== this.scope || this.open === undefined;
    if (reset) {
      this.timer?.cancel();
      this.mounted = open;
      this.seeding = false;
    } else if (open !== this.open) {
      this.timer?.cancel();
      this.serial = (this.serial ?? 0) + 1;
      this.seeding = open && !this.mounted;
      this.mounted ||= open;
    }
    this.scope = scope;
    this.open = open;
    if (open) this.lastHeight = height;
    const snap = reset || immediate || this.seeding;
    const frame = div().id(id).w_full().flex_none().relative().overflow_hidden().h(this.seeding ? 0 : height);
    const wrapper = open
      ? springMotion(frame, "height", { response: 220, damping: 0.94 }, snap)
      : heightMotion(frame, snap ? 0 : EXIT_MS, true);
    if (!this.mounted) return wrapper;
    wrapper.child(body().id(`${id}-content`).absolute().top(0).left(0).w_full().h(this.lastHeight)
      .opacity(open && !this.seeding ? 1 : 0)
      .transition("opacity", open
        ? { duration: snap ? 0 : motionTime(140), delay: snap ? 0 : motionTime(45, true), easing: IN }
        : { duration: snap ? 0 : motionTime(70), easing: OUT }));
    const serial = this.serial;
    if (this.seeding || !open) wrapper.child(prime(`${id}-phase-${serial}`, cx => {
      if (this.serial !== serial || this.scope !== scope) return;
      if (this.open) {
        this.seeding = false;
        cx.notify();
      } else {
        this.timer = cx.timer.after(motionTime(EXIT_MS), done => {
          if (this.serial !== serial || this.open) return;
          this.mounted = false;
          done.notify();
        });
      }
    }));
    return wrapper;
  }
}

export function menuRowArrival(el, index, { entering = false, exiting = false, reduced = reduceMotion() } = {}) {
  el = el.relative();
  if (exiting) return el.opacity(0).transition("opacity", { duration: motionTime(70, false, reduced), easing: OUT });
  if (entering) return el.opacity(0).top(reduced ? 0 : 4)
    .transition("opacity", { duration: 0, easing: IN })
    .transition("top", { duration: 0, easing: IN });
  const delay = reduced ? 0 : Math.min(Math.max(0, index), 5) * 14;
  return el.opacity(1).top(0)
    .transition("opacity", { duration: motionTime(130, false, reduced), delay, easing: IN })
    .transition("top", { duration: motionTime(130, true, reduced), delay, easing: IN });
}

class InputShakeView extends View {
  init({ shake }) {
    this.shake = shake;
  }

  render() {
    const { shake } = this;
    return shake.el ? shake.draw(shake.id, shake.el) : div();
  }
}

export class InputShake {
  constructor() {
    this.offset = 0;
    this.timer = null;
    this.token = 0;
    this.entity = null;
  }

  init(cx) {
    if (this.entity || typeof cx?.new !== "function") return;
    try { this.entity = cx.new(InputShakeView, { shake: this }); }
    catch { this.entity = null; }
  }

  notify(cx) {
    if (this.entity) cx.notify(this.entity);
    else cx.notify();
  }

  trigger(cx) {
    const shifted = this.offset !== 0;
    this.reset();
    if (shifted && this.entity && cx) this.notify(cx);
    if (reduceMotion() || !cx?.timer?.after) return;
    const token = this.token, offsets = [-3.5, 3.5, -2.5, 2.5, 0];
    let index = 0;
    const step = c => {
      if (this.token !== token) return;
      if (reduceMotion()) this.reset();
      else {
        this.offset = offsets[index++];
        this.timer = index < offsets.length ? c.timer.after(40, step) : null;
      }
      this.notify(c);
    };
    this.timer = cx.timer.after(40, step);
  }

  wrap(id, el, cx, t) {
    if (!this.entity) return this.draw(id, el);
    this.id = id;
    this.el = el;
    const reduced = reduceMotion();
    if (reduced) this.reset();
    const style = t ? [reduced, t.accent, t.input ?? t.border, t.foreground, t.dim,
      glassMaterial(t).field, isDark(t), activeWindow()].join() : reduced;
    // A retained description needs explicit invalidation, which is illegal during render.
    if (this.style !== undefined && this.style !== style && cx && !herdr.checking?.()) {
      afterRender(this, cx, c => { if (this.entity) this.notify(c); });
    }
    this.style = style;
    return this.entity;
  }

  draw(id, el, reduced = reduceMotion()) {
    if (reduced) this.reset();
    // A retained view needs fresh GPUI elements around the same input state on each paint.
    return div().id(id).relative().left(this.offset)
      .transition("left", { duration: reduced ? 0 : 38, easing: "linear" }).child(typeof el === "function" ? el() : el);
  }

  reset() {
    this.token++;
    this.timer?.cancel();
    this.timer = null;
    this.offset = 0;
  }

  close(cx) {
    this.reset();
    this.renderTimer?.cancel();
    this.renderTimer = null;
    const entity = this.entity;
    if (!entity) return;
    this.entity = null;
    this.el = null;
    if (cx?.timer?.after) cx.timer.after(0, () => entity.release?.(), { owner: null });
    else entity.release?.();
  }
}

export class SidebarSurface {
  render(surface, { lead = false, phase = shared(sidebarMotionKey), reduced } = {}) {
    const pending = phase?.kind === "hidden" || (phase?.kind === "enter" && phase.seed);
    const exiting = phase?.kind === "exit";
    const displaced = exiting || pending;
    const isReduced = reduced ?? reduceMotion();
    const duration = pending ? 0 : (isReduced ? motionTime(CROSSFADE_MS, false, true) : exiting ? EXIT_MS : ENTER_MS);
    const seed = phase?.kind === "enter" && phase.seed;
    const width = shared("echo.focus-mode")?.sidebar;
    const body = surface.absolute().top(0).bottom(0)
      .when(Boolean(width), el => el.right(0).w(width))
      .when(!width, el => el.left(0).w_full()).opacity(seed ? 0.28 : displaced ? 0 : 1);
    const direction = exiting ? OUT : IN;
    const root = div().size_full().relative().overflow_hidden()
      .child(tween(body, "opacity", duration, direction, isReduced));
    if (seed && lead) {
      root.child(prime(`sidebar-entry-${phase.serial}`, () => {
        const current = shared(sidebarMotionKey);
        if (current?.serial !== phase.serial || current.kind !== "enter" || !current.seed) return;
        herdr.setShared(sidebarMotionKey, { ...current, seed: false });
      }));
    }
    return root;
  }
}

// Paint the live element in its usual position. A caller can supply an
// inert previous value if its old position is still inside the same block.
export class Crossfade {
  render(id, value, live, previous, { scope, duration = CROSSFADE_MS, settle = true, bare = false, reduced } = {}) {
    const reset = this.scope !== scope;
    this.scope = scope;
    if (!reset && this.value !== undefined && this.value !== value) {
      this.timer?.cancel();
      this.old = this.value;
      this.seeding = true;
      this.serial = (this.serial ?? 0) + 1;
    }
    if (reset) this.clear();
    this.value = value;
    const fading = this.old !== undefined;
    if (!fading) {
      live.id(`${id}-live`);
      return bare ? live : div().relative().flex().flex_col().child(live);
    }
    const isReduced = reduced ?? reduceMotion();
    const root = div().relative().flex().flex_col();
    root.child(tween(live.id(`${id}-live`).opacity(this.seeding ? 0 : 1),
      "opacity", this.seeding ? 0 : duration, IN, isReduced));
    if (previous) {
      root.child(tween(previous(this.old).id(`${id}-previous`).absolute().inset_0()
        .opacity(this.seeding ? 1 : 0), "opacity", this.seeding ? 0 : duration, OUT, isReduced));
    }
    if (this.seeding) {
      const serial = this.serial;
      root.child(prime(`${id}-fade-${serial}`, cx => {
        if (this.serial !== serial || !this.seeding) return;
        this.seeding = false;
        this.timer = cx.timer.after(motionTime(duration), done => {
          if (this.serial !== serial || this.old === undefined) return;
          this.clear();
          if (settle) done.notify();
        });
        cx.notify();
      }));
    }
    return root;
  }

  clear() {
    this.timer?.cancel();
    this.timer = null;
    this.old = undefined;
    this.seeding = false;
  }
}

export class InspectorSurface {
  close() {
    this.closed = true;
    this.material?.clear();
  }

  render(surface, view, t, { part = "full" } = {}) {
    const top = part === "top";
    const space = herdr.spaces().find(item => item.active)?.id;
    const requested = inspectorMotion();
    const switched = this.space !== undefined && this.space !== space;
    // A native selection can land while this destination still has a recent
    // same-space view transition. Its seed belongs to that previous visit.
    if (switched && (requested?.kind === "view" || requested?.kind === "reveal"))
      this.skipViewPhase = requested.at;
    const phase = requested?.space === space && requested?.at !== this.skipViewPhase ? requested : null;
    const exit = liveExit(phase);
    const viewOut = phase?.kind === "view";
    const enter = phase?.kind === "enter";
    const pairedMotion = part !== "full" && (exit || enter);
    this.space = space;
    const isChecking = Boolean(herdr.checking?.());
    if (isChecking) {
      this.pending = false;
    } else {
      if (phase?.serial !== this.phase?.serial) {
        this.phase = phase;
        this.pending = Boolean(phase?.seed && (pairedMotion || phase.view === view)
          && Date.now() - phase.at < panelTime(phase.kind));
      }
      if (enter && pairedMotion) this.pending = Boolean(phase.seed && Date.now() - phase.at < panelTime(phase.kind));
    }
    const duration = exit || enter ? panelTime(phase.kind)
      : phase?.kind === "reveal" || viewOut ? panelTime("view") : CROSSFADE_MS;
    const panelOpacity = exit ? 0 : enter && this.pending ? Math.max(0.28, phase.from ?? 0) : 1;
    const contentOpacity = !top && (viewOut || (!enter && this.pending)) ? 0 : 1;
    const direction = exit || viewOut ? OUT : IN;
    const content = div().id("hig-inspector-content").size_full().opacity(contentOpacity).child(surface);
    tween(content, "opacity", switched || (!enter && this.pending) ? 0 : duration, direction);
    this.material ??= new GlassTransition();
    const materialId = part === "full" ? "inspector" : `inspector-${part}`;
    const width = shared("echo.focus-mode")?.inspector;
    const slab = this.material.render(materialId, content, t, radius, "fill", part).id("hig-inspector-surface")
      .absolute().top(0).bottom(0).left(0).w_full().when(Boolean(width), el => el.w(width)).opacity(panelOpacity);
    const root = div().relative().size_full().min_h(0).min_w(0).overflow_hidden()
      .child(tween(slab, "opacity", (enter && this.pending) || (switched && !exit) ? 0 : duration, direction));
    if (this.pending) {
      const serial = phase?.serial;
      root.child(prime(`${top ? "inspector-tabs" : "inspector"}-motion-${serial}`, cx => {
        if (this.closed || this.phase?.serial !== serial || !this.pending) return;
        if (pairedMotion && enter) {
          const current = inspectorMotion();
          if (!top || current?.serial !== serial || !current.seed) return;
          this.pending = false;
          herdr.setShared(PANEL_MOTION, { ...current, seed: false });
          return;
        }
        this.pending = false;
        cx.notify();
      }));
    }
    return root;
  }
}

export const SNAPSHOT_FALLBACK = 60_000;
export const FOREGROUND_READ_MS = 5_000;
const BACKGROUND_READ_MS = 1_500;
const HOVER_STALE = 5_000;
const FOLDER_PATH_LIMIT = 512;
const folderPaths = new Map();
const folderPathKey = (cwd, on) => JSON.stringify([on ?? null, cwd]);

export function knownFolder(cwd, on) {
  return folderPaths.get(folderPathKey(cwd, on))?.path ?? cwd;
}

export function rememberFolder(cwd, on, physical, at = Date.now()) {
  if (!cwd || !physical) return;
  const record = { path: physical, at };
  for (const path of new Set([cwd, physical])) {
    const key = folderPathKey(path, on);
    if ((folderPaths.get(key)?.at ?? 0) > at) continue;
    folderPaths.delete(key);
    folderPaths.set(key, record);
  }
  while (folderPaths.size > FOLDER_PATH_LIMIT) folderPaths.delete(folderPaths.keys().next().value);
}

// cd -P resolves on the machine that owns the folder, including hosts
// whose realpath command is unavailable. NUL keeps newlines in the name.
export const PHYSICAL_FOLDER = 'unset CDPATH; cd -P -- "$1" && printf "%s\\0" "$PWD"';

export async function resolveFolder(cwd, on, run) {
  const cached = folderPaths.get(folderPathKey(cwd, on));
  if (cached && Date.now() - cached.at < SNAPSHOT_FALLBACK) return cached;
  const at = Date.now();
  const result = await run("sh", ["-c", PHYSICAL_FOLDER, "inspector-folder", cwd], { on }).catch(() => null);
  const path = result?.code === 0 ? result.stdout.split("\0")[0] : null;
  return path ? { path, at } : null;
}

function visibleInspector() {
  const node = findLayoutNode(herdr.layout(), "inspector");
  const space = herdr.spaces().find(item => item.active);
  if (!node || node.hidden || !space) return null;
  return { view: panelState(node).view, space: space.id, tab: space.tabs.find(tab => tab.active)?.id };
}

export function inspectorShown(view) { return visibleInspector()?.view === view; }

// Keep the shared repaint past the sidebar's longest (240 ms) auto-scroll.
const INSPECTOR_SETTLE_QUIET_MS = 260;
const inspectorSettleState = new Map();

function cancelSettleTimer(state) {
  if (!state?.timer) return;
  state.timer.cancel?.();
  state.timer = null;
  state.pendingKey = null;
}

export function cancelInspectorSettlement(view = null) {
  if (view == null) return inspectorSettleState.forEach(cancelSettleTimer);
  const state = inspectorSettleState.get(view);
  if (!state) return;
  cancelSettleTimer(state);
  // A resumed view starts a new visit even if it last showed the same space.
  state.key = "";
}

export function resetInspectorSettlement() {
  cancelInspectorSettlement();
  inspectorSettleState.clear();
  if (!herdr.checking?.() && shared(INSPECTOR_SETTLED)) herdr.setShared(INSPECTOR_SETTLED, null);
}

function inspectorSettleKey(view, space) {
  if (herdr.checking?.() || !windowVisible()) return null;
  const visible = visibleInspector();
  if (!visible || visible.view !== view || visible.space !== space) return null;
  return JSON.stringify(visible);
}

function trackInspectorSettlement(view, space) {
  const key = inspectorSettleKey(view, space);
  let state = inspectorSettleState.get(view);
  if (!key) return cancelSettleTimer(state);
  if (!state) {
    state = { key, seenAt: 0, timer: null, pendingKey: null };
    inspectorSettleState.set(view, state);
  } else if (state.key !== key) {
    cancelSettleTimer(state);
    state.key = key;
    state.seenAt = Date.now();
  }
  return state;
}

// A read can interrupt a pending write without invalidating the shared key.
export function observeInspectorSettlement(view, space) {
  cancelSettleTimer(trackInspectorSettlement(view, space));
}

export function settleInspector(view, space, ready = true, cx = null) {
  const state = trackInspectorSettlement(view, space);
  if (!state) return;
  const { key } = state;
  const settled = shared(INSPECTOR_SETTLED) === key;
  if (!ready || settled) {
    cancelSettleTimer(state);
    // A different key already blocks background snapshots without a null broadcast.
    if (!ready && settled) herdr.setShared(INSPECTOR_SETTLED, null);
    return;
  }

  const elapsed = state.seenAt ? Math.max(0, Date.now() - state.seenAt) : INSPECTOR_SETTLE_QUIET_MS;
  const wait = !cx?.timer?.after || reduceMotion() ? 0 : Math.max(0, INSPECTOR_SETTLE_QUIET_MS - elapsed);
  if (!wait) {
    cancelSettleTimer(state);
    herdr.setShared(INSPECTOR_SETTLED, key);
    return;
  }
  if (state.timer && state.pendingKey === key) return;
  cancelSettleTimer(state);
  state.pendingKey = key;
  const timer = cx.timer.after(wait, () => {
    if (state.timer !== timer) return;
    state.timer = null;
    state.pendingKey = null;
    if (inspectorSettleKey(view, space) === key && shared(INSPECTOR_SETTLED) !== key)
      herdr.setShared(INSPECTOR_SETTLED, key);
  });
  state.timer = timer;
}

// Timers and renders both observe presentation. A read between two subprocesses
// waits here too, so minimizing during an async refresh cannot start its next step.
let presentationWait, resumePresentation;
export function windowVisible() {
  if (herdr.window?.()?.visible === false) return false;
  if (resumePresentation) {
    resumePresentation();
    presentationWait = resumePresentation = null;
  }
  return true;
}

// Use the timer's live context for work that can change native view state.
export function afterRender(owner, cx, work) {
  if (owner.renderTimer) return;
  owner.renderTimer = cx.timer.after(0, c => {
    owner.renderTimer = null;
    if (!owner.isClosed && owner.closed !== true) work(c);
  });
}

export function whenWindowVisible(work) {
  if (windowVisible()) return work();
  presentationWait ??= new Promise(resolve => { resumePresentation = resolve; });
  return presentationWait.then(() => whenWindowVisible(work));
}

export const visibleExec = (...args) => whenWindowVisible(() => herdr.exec(...args));
export const visibleHc = (...args) => whenWindowVisible(() => herdr.hc(...args));
export const visibleKnownAgents = (...args) => whenWindowVisible(() => herdr.knownAgents(...args));

export function machineLayout(on) {
  return on ? herdr.machines().find(machine => machine.name === on)?.layout ?? "unavailable" : "ready";
}

// Use the native process timeout and also bound the wait for a reply from Core.
// A superseded or expired read cannot issue any further commands.
export async function readBefore(cx, timeout, read, current = () => true) {
  const end = Date.now() + timeout;
  const timedOut = () => new Error("The inspector read timed out.");
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = cx.timer.after(timeout, () => reject(timedOut()));
  });
  const run = (command, args, options) => {
    const remaining = end - Date.now();
    if (!current() || remaining <= 0 || !windowVisible()) throw timedOut();
    return herdr.exec(command, args, { ...options, timeout: remaining });
  };
  try { return await Promise.race([deadline, read(run)]); }
  finally { timer?.cancel(); }
}

export function checkInspectorMachine(on) {
  if (machineLayout(on) === "unavailable") throw new Error(`Machine ${on} is unavailable.`);
}

export function spacePane(space, panes = herdr.panes()) {
  const tab = space?.tabs?.find(tab => tab.active) ?? space?.tabs?.[0];
  const inTab = tab ? panes.filter(pane => pane.tab === tab.id) : [];
  return inTab.find(pane => pane.focused) ?? inTab.find(pane => pane.cwd) ?? inTab[0];
}

const LAST_TAB_PANE = new Map();

export function rememberWorkspacePane(spaceId, tabId, paneId) {
  if (!spaceId || !tabId || !paneId) return;
  const key = `${spaceId}\0${tabId}`;
  LAST_TAB_PANE.delete(key);
  LAST_TAB_PANE.set(key, paneId);
  while (LAST_TAB_PANE.size > 256) LAST_TAB_PANE.delete(LAST_TAB_PANE.keys().next().value);
}

export function workspaceFocus(space, all = herdr.panes(), focus = space?.active ? herdr.focused() : null) {
  const raw = focus?.space === space?.id ? focus : null;
  // In echo (a tabbed workspace with no bare layout terminal blocks),
  // focused().pane === null means an overlay/peek terminal holds keyboard focus.
  // Keep workspace inspectors (Files, Source Control) pinned to the active tab's pane.
  const f = raw?.pane === null && shared("layout") === HIG ? null : raw;
  const tab = space?.tabs?.find(child => child.active) ?? space?.tabs?.[0];
  const key = space?.id && tab?.id ? `${space.id}\0${tab.id}` : null;
  let pane = f?.pane ? all.find(item => item.pane === f.pane) ?? null : null;
  if (pane && key) rememberWorkspacePane(space.id, tab.id, pane.pane);
  if (!pane && !f) {
    const remembered = key ? LAST_TAB_PANE.get(key) : null;
    pane = (remembered && tab && all.find(item => item.pane === remembered && item.tab === tab.id))
      || spacePane(space, all)
      || null;
  }
  return { f, pane };
}

function parentDirOf(filePath) {
  if (typeof filePath !== "string" || !filePath.startsWith("/")) return undefined;
  const cut = filePath.lastIndexOf("/");
  return cut <= 0 ? "/" : filePath.slice(0, cut);
}

function terminalSpace(space) {
  const allSpaces = herdr.spaces?.() ?? [];
  return typeof space === "string"
    ? allSpaces.find(item => item.id === space)
    : (space ?? allSpaces.find(item => item.active));
}

function terminalFolders(s, allPanes, focus) {
  if (!s) return [];
  const tabIds = new Set((s.tabs ?? []).map(t => t.id));
  const activeTabId = s.tabs?.find(t => t.active)?.id;
  const local = allPanes.filter(p => tabIds.has(p.tab) && p.cwd);
  const focused = s.active && focus?.space === s.id && focus.pane !== null && tabIds.has(focus.tab)
    ? focus.cwd : null;
  return [focused, ...local.filter(p => p.tab === activeTabId && p.focused).map(p => p.cwd),
    ...local.filter(p => p.tab === activeTabId).map(p => p.cwd),
    ...local.filter(p => p.focused).map(p => p.cwd), ...local.map(p => p.cwd)].filter(Boolean);
}

export function spaceLiveFolder(space, allPanes = herdr.panes?.() ?? [], focus = herdr.focused?.() ?? null) {
  const s = terminalSpace(space);
  if (!s) return undefined;
  const [terminalCwd] = terminalFolders(s, allPanes, focus);
  if (terminalCwd) return terminalCwd;
  const activeTabId = s.tabs?.find(t => t.active)?.id;
  const on = s.machine ?? null;
  for (const key of ["echo-files.viewers", "better-files.viewers"]) {
    const entries = Object.values(shared(key) ?? {}).filter(
      e => e?.space === s.id && (e.file?.on ?? null) === on && (e.file?.root || e.file?.path),
    );
    const picked = (activeTabId && entries.find(e => e.tab === activeTabId)) ?? entries[0];
    const dir = picked?.file?.root || parentDirOf(picked?.file?.path);
    if (dir) return dir;
  }
  const diffEntry = shared("echo-git.diff-tabs")?.[s.id];
  if (diffEntry && (diffEntry.source?.on ?? null) === on) {
    const diffDir = diffEntry.source?.root || diffEntry.source?.cwd;
    if (diffDir) return diffDir;
  }
  return s.folder || undefined;
}

export function newTabArgs(space, extra = {}) {
  const s = terminalSpace(extra.space ?? space);
  const out = { ...extra };
  if (s?.id && out.space === undefined) out.space = s.id;
  if (out.folder == null) {
    const folder = s && spaceLiveFolder(s);
    if (folder) out.folder = folder;
  }
  return Object.keys(out).length ? out : undefined;
}

export const MISSING_FOLDER = "This folder no longer exists.";

export async function directoryExists(folder, on, exec = herdr.exec) {
  let result;
  try { result = await exec("test", ["-d", folder], { on }); }
  catch (error) {
    if (!on) throw error;
    const literal = folder.replace(/[‘’']/g, quote => quote + quote);
    result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `if (Test-Path -LiteralPath '${literal}' -PathType Container) { exit 0 }; exit 1`], { on });
  }
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw Error(result.stderr || "Could not check the folder.");
}

export async function directoryMissing(folder, on, exec) {
  return !await directoryExists(folder, on, exec).catch(() => true);
}

export async function homeOn(on) {
  if (!on) return herdr.home();
  let result;
  try { result = await herdr.exec("sh", ["-c", 'printf %s "$HOME"'], { on }); } catch {}
  if (result?.code !== 0 || !result.stdout)
    result = await herdr.exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on });
  if (result.code !== 0 || !result.stdout) throw Error("Could not read the remote home folder.");
  return result.stdout.replace(/\\/g, "/");
}

const terminalFolderChecks = new Map();

function checkedTerminalFolder(folder, on) {
  const key = JSON.stringify([on, folder]);
  const check = terminalFolderChecks.get(key);
  if (check?.until > Date.now()) return true;
  if (check?.pending) return check.pending;
  const next = {};
  next.pending = directoryExists(folder, on).then(exists => {
    if (terminalFolderChecks.get(key) === next) {
      if (exists) terminalFolderChecks.set(key, { until: Date.now() + 2500 });
      else terminalFolderChecks.delete(key);
    }
    return exists;
  }, error => {
    if (terminalFolderChecks.get(key) === next) terminalFolderChecks.delete(key);
    throw error;
  });
  terminalFolderChecks.delete(key);
  terminalFolderChecks.set(key, next);
  if (terminalFolderChecks.size > 128) terminalFolderChecks.delete(terminalFolderChecks.keys().next().value);
  return next.pending;
}

export function terminalFolder(space, folder, on = space?.machine ?? null) {
  if (!folder) return { folder };
  const first = checkedTerminalFolder(folder, on);
  if (first === true) return { folder };
  const candidates = (space?.machine ?? null) === on
    ? terminalFolders(space, herdr.panes?.() ?? [], herdr.focused?.() ?? null).concat(space?.folder)
    : [];
  return first.then(async exists => {
    if (exists) return { folder };
    for (const next of new Set(candidates)) {
      if (next && next !== folder && await checkedTerminalFolder(next, on)) return { folder: next, missing: folder };
    }
    const home = await homeOn(on);
    if (home && home !== folder && await checkedTerminalFolder(home, on)) return { folder: home, missing: folder };
    throw Error("The machine's home folder is unavailable.");
  });
}

export function notifyTerminalFolder({ folder, missing }) {
  if (!missing) return;
  const label = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  herdr.notify({ title: `${label(missing)} no longer exists`, body: `Opened in ${label(folder)}`, level: "info", timeout: 4000 });
}

export function runTerminal(command, args = {}, { space, dispatch = action => action() } = {}) {
  const s = terminalSpace(args.space ?? space);
  const on = command === "space.new" && args.machine != null ? args.machine || null : s?.machine ?? null;
  const start = command === "tab.new" ? newTabArgs(s, args) : args;
  const location = command === "space.new" && !start?.folder && s && (s.machine ?? null) === on ? workspaceFocus(s) : null;
  const folder = start?.folder ?? (command === "space.new" ? location?.f?.cwd ?? location?.pane?.cwd : undefined);
  const open = selected => dispatch(() => {
    if (command === "tab.new" && start?.space && !terminalSpace(start.space)) return;
    herdr.run(command, selected.folder ? { ...start, folder: selected.folder } : start);
    notifyTerminalFolder(selected);
  });
  const selected = terminalFolder(s, folder, on);
  return selected.then ? selected.then(open, error => {
    herdr.notify({ title: "Could not open a terminal", body: error.message, level: "error" });
  }) : open(selected);
}

export function sidebarBlocked(phase = shared(sidebarMotionKey)) {
  return phase?.kind === "exit" || phase?.kind === "hidden";
}

export class SpaceHover {
  clear() {
    this.timer?.cancel();
    this.timer = null;
    this.id = null;
  }

  update(id, hovered, cx, isActive) {
    if (sidebarBlocked()) return this.clear();
    if (!hovered && this.id !== id) return;
    if (hovered && this.id === id) return;
    this.clear();
    if (!hovered) return;
    this.id = id;
    const active = isActive === undefined ? herdr.spaces().some(space => space.id === id && space.active) : isActive;
    if (!active) {
      this.timer = cx.timer.after(120, () => {
        if (this.id !== id) return;
        if (sidebarBlocked()) return this.clear();
        const at = Date.now();
        if (this.lastKey === id && at - this.lastAt < HOVER_STALE) {
          const hover = shared(INSPECTOR_HOVER);
          if ((hover?.space ?? hover?.id) === id) return;
        }
        this.lastKey = id;
        this.lastAt = at;
        herdr.setShared(INSPECTOR_HOVER, { id, space: id, at });
      });
    }
  }
}

// Source Control's repository job owns its process slots, independently of
// every speculative or superseded job.
export class InspectorReads {
  constructor(limit) { this.limit = limit; this.running = 0; this.waiting = []; }

  async run(read) {
    if (this.running === this.limit) await new Promise(resolve => this.waiting.push(resolve));
    else this.running++;
    try { return await read(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

// Data stays in memory. The shared revision only invalidates a visible copy
// when its own destination has new data.
export class InspectorSnapshots {
  constructor(view, signal, read, options = {}) {
    this.view = view;
    this.signal = signal;
    this.read = read;
    this.keyOf = typeof options === "function" ? options : options.keyOf ?? (item => item.key);
    this.same = options.same ?? null;
    this.warmItems = [];
    this.records = new Map();
    this.attempted = new Map();
    this.watches = new Map();
    this.dirty = new Map();
  }

  get(key) {
    const record = this.records.get(key);
    if (!record) return;
    this.records.delete(key);
    this.records.set(key, record);
    return record.value;
  }

  revise(key, fields) {
    const record = this.records.get(key);
    if (record) this.records.set(key, { ...record, value: { ...record.value, ...fields } });
  }

  publish(item, value, cx, { partial = false, signal = true, watch = true, started } = {}) {
    const key = this.keyOf(item, partial ? undefined : value);
    const prev = this.records.get(key);
    if (started !== undefined && prev?.at > started) return;
    if (!partial) {
      if (this.selectedKey === item.key) this.selectedKey = key;
      const at = Date.now();
      const equal = prev && typeof this.same === "function" && this.same(prev.value, value);
      if (key !== item.key) item = { ...item, key };
      this.records.delete(key);
      this.records.set(key, { item, value: equal ? prev.value : value, at, lastDuration: Math.max(0, at - (started ?? at)) });
      // start() consumed the dirty flag. A watch event during the read still needs a follow-up.
      if (equal && started === undefined) this.dirty.delete(key);
      if (this.foreground && this.keyOf(this.foreground.item) === key) delete this.foreground.partial;
      if (watch && !item.on) {
        const roots = value?.watchRoots ?? [item.cwd];
        if (roots.length) this.watch(item, roots, cx);
        else this.stopWatch(item.key);
      }
      this.prune(key);
      if (equal) return;
    }
    if (signal && (this.selectedKey === key || herdr.spaces().some(space => space.active && space.id === item.space))) {
      herdr.setShared(this.signal, (shared(this.signal) ?? 0) + 1);
      cx?.notify?.();
    }
  }

  select(key) {
    if (this.foreground && this.keyOf(this.foreground.item) !== key) this.foreground = null;
    if (this.selectedKey === key) return;
    this.selectedKey = key;
    this.prune();
  }

  request(item, cx, rerun = false) {
    if (!item.cwd) return;
    const key = this.keyOf(item);
    if (key !== item.key) item = { ...item, key };
    this.select(item.key);
    if (!windowVisible()) {
      this.dirty.set(item.key, Date.now());
      return;
    }
    if (this.foreground) {
      this.foreground.rerun ||= rerun;
      return;
    }
    this.start(item, cx, "foreground");
  }

  start(item, cx, lane) {
    const foreground = lane === "foreground";
    const job = { item };
    this[lane] = job;
    const before = this.records.get(item.key);
    const started = Date.now();
    this.attempted.set(item.key, started);
    this.dirty.delete(item.key);
    cx.spawn(async c => {
      const current = () => this[lane] === job;
      const canPublish = () => current() && this.records.get(item.key) === before
        && (foreground || !this.foreground || this.keyOf(this.foreground.item) !== this.keyOf(item))
        && herdr.spaces().some(space => space.id === item.space);
      try {
        checkInspectorMachine(item.on);
        const value = await readBefore(c, foreground ? FOREGROUND_READ_MS : BACKGROUND_READ_MS, run =>
          this.read(item, c, { run, foreground, publishPartial: partial => {
            if (!foreground || before || !canPublish()) return;
            job.partial = partial;
            this.publish(item, partial, c, { partial: true });
          } }), current);
        if (value && canPublish()) this.publish(item, value, c, { started });
      } catch (error) {
        if (current() && !windowVisible()) this.dirty.set(item.key, Date.now());
        else if (foreground && canPublish() && (!before || before.value.state === "error"))
          this.publish(item, { state: "error", cwd: item.cwd, on: item.on, error: error.message ?? String(error) }, c, { watch: false, started });
      } finally {
        if (current()) {
          this[lane] = null;
          this.prune();
          if (foreground && job.rerun) this.request(item, c);
        }
      }
    });
  }

  partial(key) {
    if (this.foreground && this.keyOf(this.foreground.item) === key) return this.foreground.partial;
  }

  due(item, now = Date.now(), background = false) {
    const key = this.keyOf(item);
    const dirty = this.dirty.get(key);
    const record = this.records.get(key);
    const last = record?.at ?? 0;
    if (dirty !== undefined) {
      const cooldown = background && record ? Math.max(5000, 4 * (record.lastDuration ?? 0)) : 0;
      return dirty <= now && now - last >= cooldown;
    }
    const tried = this.attempted.get(key) ?? 0;
    return now - Math.max(last, tried) >= SNAPSHOT_FALLBACK;
  }

  prune(extraKey) {
    const live = new Set([this.selectedKey, extraKey]);
    for (const item of [...this.warmItems, this.foreground?.item, this.background?.item]) {
      if (!item) continue;
      live.add(item.key);
      live.add(this.keyOf(item));
    }
    for (const key of this.watches.keys()) if (!live.has(key)) this.stopWatch(key);
    const history = [...this.records.keys()].filter(key => !live.has(key));
    for (const key of history.slice(0, -8)) this.records.delete(key);
    for (const map of [this.attempted, this.dirty]) {
      for (const key of map.keys()) if (!live.has(key) && !this.records.has(key)) map.delete(key);
    }
  }

  update(items, cx) {
    this.warmItems = items;
    const spaces = herdr.spaces();
    const known = new Set(spaces.map(space => space.id));
    const places = new Map(items.map(item => [this.keyOf(item), item]));
    for (const [key, record] of this.records) {
      if (known.has(record.item.space)) continue;
      if (places.has(key)) record.item = places.get(key);
      else {
        this.records.delete(key);
        this.dirty.delete(key);
        this.stopWatch(key);
      }
    }
    this.prune();
    if (!windowVisible()) return;
    const now = Date.now(), hover = shared(INSPECTOR_HOVER);
    const visible = visibleInspector();
    if (this.background || (visible && shared(INSPECTOR_SETTLED) !== JSON.stringify(visible))) return;
    const active = spaces.find(space => space.active)?.id;
    let candidate, priority = -1;
    for (const item of items) {
      // Remote snapshots come from foreground reads on the existing cadence.
      const key = this.keyOf(item);
      if (!item.cwd || item.on || (visible?.view === this.view && visible.space === item.space)
          || (this.foreground && this.keyOf(this.foreground.item) === key)) continue;
      const last = this.records.get(key)?.at ?? 0;
      const tried = this.attempted.get(key) ?? 0;
      const hovered = (hover?.space ?? hover?.id) === item.space && hover?.at > tried;
      const next = item.space === active ? 2 : hovered ? 1 : 0;
      const prefetch = hovered && hover.at - last >= HOVER_STALE && !this.dirty.has(key);
      if (next <= priority || !(prefetch || this.due(item, now, next === 0))) continue;
      candidate = key === item.key ? item : { ...item, key };
      priority = next;
    }
    if (candidate) this.start(candidate, cx, "background");
  }

  stopWatch(key) {
    for (const sub of this.watches.get(key) ?? []) sub.pending?.cancel?.();
    this.watches.delete(key);
  }

  watch(item, roots, cx) {
    roots = [...new Set(roots.filter(Boolean))];
    if (JSON.stringify(this.watches.get(item.key)?.map(sub => sub.root)) === JSON.stringify(roots)) return;
    this.stopWatch(item.key);
    const subscriptions = roots.map(root => ({ root }));
    this.watches.set(item.key, subscriptions);
    for (const sub of subscriptions) cx.spawn(async () => {
      try {
        while (this.watches.get(item.key) === subscriptions) {
          sub.pending = herdr.watchFolder(sub.root);
          const paths = await sub.pending;
          if (!paths.length) break;
          if (this.watches.get(item.key) === subscriptions) {
            if (!windowVisible()) this.dirty.set(item.key, Date.now());
            else if (!this.dirty.has(item.key)) this.dirty.set(item.key, Date.now() + 750);
          }
        }
      } catch { /* The fallback also covers paths the host cannot watch. */ }
    });
  }
}

export function snapshotSkeleton(id, t, count, rowHeight) {
  return div().id(id).flex_1().min_h(0).overflow_hidden().px(12).py(5)
    .children(Array.from({ length: count }, (_, i) => div().h(rowHeight).flex_none().flex().items_center()
      .child(div().w(56 + ((i * 29) % 108)).max_w("85%").h(7).rounded(4).bg(t.border).opacity(0.55))));
}

// Reconcile data rather than elements. A removed record is supplied to the
// caller as a paint-only row until it has faded and its slot has collapsed.
export class RefreshRows {
  reconcile(scope, rows, disclosure, groupedKeys, reduced = reduceMotion()) {
    this.reduced = reduced;
    const before = this.rows;
    const current = new Map(rows.map(row => [row.key, row]));
    const reset = this.scope !== scope;
    const resizing = this.disclosure !== disclosure;
    this.disclosure = disclosure;
    this.scope = scope;
    this.rows = current;
    if (reset || !before) {
      this.effects = new Map();
      this.token = (this.token ?? 0) + 1;
      this.timer?.cancel();
      this.deadline = null;
      return rows;
    }
    const now = Date.now();
    this.expire(now);
    if (!this.effects.size && this.timer) {
      this.timer.cancel();
      this.timer = null;
      this.deadline = null;
    }
    let changed = false;
    for (const key of groupedKeys ?? []) this.effects.delete(key);
    for (const row of rows) {
      if (groupedKeys?.has(row.key)) continue;
      const old = before.get(row.key);
      if (old?.signature === row.signature && old) continue;
      const reversing = !old && this.effects.get(row.key)?.kind === "remove";
      this.effects.set(row.key, { kind: old ? "change" : "add", seed: !reversing, resizing, start: true, at: now });
      changed = true;
    }
    let position = 0;
    for (const [key, row] of before) {
      if (!current.has(key) && !groupedKeys?.has(key)) {
        const reversing = this.effects.get(key)?.kind === "add";
        this.effects.set(key, { kind: "remove", row, position, seed: !reversing, resizing, start: true, at: now });
        changed = true;
      }
      position++;
    }
    if (changed) this.token++;
    const result = [...rows];
    for (const { row, position } of this.effects.values()) {
      if (row) result.splice(Math.min(position, result.length), 0, row);
    }
    return result;
  }

  removed(row) { return this.effects.get(row.key)?.kind === "remove"; }

  height(row, height) {
    const fx = this.effects.get(row.key);
    if (fx?.collapse || (fx?.resizing && !this.reduced &&
        ((fx.kind === "remove" && !fx.seed) || (fx.kind === "add" && fx.seed)))) return 0;
    return height;
  }

  paintInline(id, row, el, fx = this.effects.get(row.key)) {
    if (!fx) return el;
    const removed = fx.kind === "remove";
    const alpha = fx.seed ? fx.kind === "change" ? 0.6 : removed ? 1 : 0
      : removed ? 0 : 1;
    const duration = fx.resizing && fx.kind !== "change" ? removed ? EXIT_MS : ENTER_MS : CONTENT_FADE_MS;
    return tween(el.id(`${id}-${row.key}`).opacity(alpha),
      "opacity", fx.seed ? 0 : duration, removed ? OUT : IN, this.reduced);
  }

  paint(id, row, el, height, fx = this.effects.get(row.key)) {
    if (!height) return fx ? this.paintInline(id, row, el, fx) : el;
    if (!fx) return div().w_full().min_w(0).flex_none().overflow_hidden().h(height).child(el);
    const growing = fx.kind === "add" && fx.resizing;
    const wrapper = div().id(`${id}-${row.key}`).relative().w_full().min_w(0).flex_none()
      .overflow_hidden().h(this.height(row, height))
      .child(this.paintInline(`${id}-ink`, row, div().w_full().min_w(0).flex_none().child(el), fx));
    const heightMs = fx.seed || (!fx.resizing && !fx.collapse) ? 0 : growing ? ENTER_MS : EXIT_MS;
    return tween(wrapper, "height", heightMs, growing ? IN : OUT, this.reduced);
  }

  expire(now) {
    for (const [key, fx] of this.effects) {
      // A view may never receive its layout prime while new snapshots keep arriving.
      if ((fx.start && now - fx.at >= ENTER_MS + EXIT_MS) || (this.reduced && fx.collapse)) this.effects.delete(key);
      else if (fx.until <= now) {
        if (fx.kind === "remove" && !fx.resizing && !fx.collapse && !this.reduced && now < fx.until + EXIT_MS) {
          fx.collapse = true;
          fx.until += EXIT_MS;
        } else this.effects.delete(key);
      }
    }
  }

  schedule(cx, now = Date.now()) {
    let next = Infinity;
    for (const fx of this.effects.values()) if (fx.until < next) next = fx.until;
    if (this.deadline === next) return;
    this.timer?.cancel();
    this.deadline = next;
    if (next === Infinity) return;
    this.timer = cx.timer.after(Math.max(0, next - now), c => {
      if (this.deadline !== next) return;
      this.deadline = null;
      this.reduced = reduceMotion();
      const elapsed = Math.max(next, Date.now());
      this.expire(elapsed);
      this.schedule(c, elapsed);
      c.notify();
    });
  }

  cancel() {
    this.token = (this.token ?? 0) + 1;
    this.timer?.cancel?.();
    this.timer = null;
    this.deadline = null;
  }

  driver(id) {
    if (![...this.effects.values()].some(fx => fx.start)) return null;
    const token = this.token;
    return prime(`${id}-refresh-${token}`, cx => {
      if (token !== this.token) return;
      const now = Date.now();
      for (const fx of this.effects.values()) {
        if (!fx.start) continue;
        const duration = fx.resizing && fx.kind !== "change"
          ? fx.kind === "add" ? ENTER_MS : EXIT_MS : CONTENT_FADE_MS;
        fx.at = now;
        fx.until = now + motionTime(duration, false, this.reduced);
        fx.seed = false;
        fx.start = false;
      }
      this.schedule(cx, now);
      cx.notify();
    });
  }
}

export function countMotion(el, id, count, reduced = reduceMotion()) {
  return tween(el.id(id).w(Math.max(18, 12 + 7 * String(count).length)), "width", CONTENT_FADE_MS, IN, reduced);
}

// The callers mount this only once a read has crossed its existing wait
// threshold. The placeholder keeps its flex slot while the hint fades in.
export function loadingFade(owner, el, key) {
  if (owner.readFade !== key) {
    owner.readFade = key;
    owner.readVisible = false;
  }
  const visible = owner.readVisible;
  const root = tween(el.opacity(visible ? 1 : 0), "opacity", visible ? CONTENT_FADE_MS : 0).relative();
  if (!visible) root.child(prime(`read-fade-${key}`, cx => {
    if (owner.readFade !== key) return;
    owner.readVisible = true;
    cx.notify();
  }));
  return root;
}

// Fills are painted behind the row contents. Keep the hierarchy gutter out
// of the fill, and paint the strokes as foreground elements.
export function hierarchyFill({ inset = 0, corner = 8, rest, hover, pressed }) {
  return div().absolute().inset_0().left(inset).rounded(corner)
    .when(Boolean(rest), el => el.bg(rest))
    .when(Boolean(hover), el => el.hover(style => style.bg(hover)))
    .when(Boolean(pressed), el => el.active(style => style.bg(pressed)));
}

export function hierarchyGuides(depth, x, step, ink, stem = 0) {
  const line = level => div().absolute().bottom(0).left(x + level * step).w(1).bg(ink);
  const guides = Array.from({ length: depth }, (_, level) => line(level).top(0));
  if (stem) guides.push(line(depth).h(stem));
  return guides;
}

// A stationary pointer may never send another enter after scrolling stops.
export class ScrollHover {
  defer(id, key, cx, delay, apply, blocked = null, watch = null) {
    this.clear();
    const invalidated = watch?.();
    this.id = id;
    this.key = key;
    const schedule = (c, ms) => {
      const timer = this.timer = c.timer.after(ms, done => {
        if (this.timer !== timer) return;
        // An exit can begin and expire between entry and timer delivery.
        if (blocked?.() || invalidated?.()) return this.clear();
        const wait = delay();
        if (wait > 0) return schedule(done, wait);
        this.timer = null;
        this.key = null;
        apply(true, done);
      });
    };
    if (cx?.timer?.after) schedule(cx, delay());
  }

  clear() {
    this.timer?.cancel?.();
    this.timer = null;
    this.key = null;
  }
}

export function clearScrollHover(view, id = null, keep = null) {
  for (const pending of [view?._scrollHover, view?._scrollButtonHover]) {
    if (pending?.key != null && (!id || pending.id === id) && !keep?.(pending.key)) pending.clear();
  }
}

export function scrollHover(view, id, key, apply, button = false, wheelAt = null, blocked = null, watch = null) {
  const isBlocked = (over = true) => view?.closed || view?.isClosed || view?.motion?.closed || view?.motion?.exiting || blocked?.(over, key);
  const slot = button ? "_scrollButtonHover" : "_scrollHover";
  const delay = () => {
    const at = wheelAt ? wheelAt() : view.edges?.lastWheelAt ?? view.lastWheelAt;
    if (at === false || (!wheelAt && view.edges?.maximum === 0)) return 0;
    if (isScrollThumbActive(view, id)) return 16;
    if (view.reveal?.isAutoScrolling?.()) return 0;
    return at > 0 ? Math.max(0, SCROLL_HOVER_IDLE_MS - (Date.now() - at)) : 0;
  };
  return (over, cx) => {
    if (isBlocked(over)) return;
    const pending = view?.[slot];
    if (!over) {
      if (pending && pending.id === id && pending.key === key) pending.clear();
      const control = view?._scrollButtonHover;
      if (!button && control && control.id === id && control.key === key) control.clear();
    }
    if (over && view && id && delay() > 0) {
      (view[slot] ??= new ScrollHover()).defer(id, key, cx, delay, apply, isBlocked, watch);
      return;
    }
    if (over) pending?.clear();
    apply(over, cx);
  };
}

export function setScrollbarHover(view, id, hovered, cx) {
  if (!hovered) clearScrollHover(view, id);
  view.hoveredScrollbars ??= new Set();
  if (view.hoveredScrollbars.has(id) === hovered) return;
  if (hovered) view.hoveredScrollbars.add(id);
  else view.hoveredScrollbars.delete(id);
  cx.notify();
}

export const radius = 12;
export const DIALOG_SHADOW_PAD = 32;
export const menuRadius = 20;
export const menuInset = 5;
export const scrollBottomInset = 10;
export const scrollTopInset = 6;
export const scrollCornerInset = 10;
export const scrollSideInset = 2;
export const scrollThumbWidth = 4;
const SCROLL_THUMB_MIN = 24;
const SCROLL_IDLE_MS = 180;
const WHEEL_INTENT_MS = 80;
const SCROLL_THUMB_TICK_MS = 16;
const SCROLL_THUMB_ENTITY_TICK_MS = 8;

// Native handles report distance. Older handles use a signed translation instead.
const scrollDirections = new WeakMap();
function directionFor(handle, axis, now) {
  let axes = scrollDirections.get(handle);
  if (!axes) scrollDirections.set(handle, axes = {});
  const d = axes[axis] ??= {
    sign: 0, confirmed: false, peak: 0, bouncePeak: 0, previous: null,
    intent: 0, intentAt: 0, inwardAt: 0, outwardAt: 0, programmaticAt: 0,
    lastWheelIntent: 0, lastWheelAt: 0, reversalFrom: 0, conflicted: false,
    dragging: false, dragMoved: false,
    oppPrev: 0, oppSteps: 0, returnedZero: false,
  };
  // A packet can arrive after idle before the next poll samples the handle.
  if (d.conflicted && now - d.lastWheelAt > SCROLL_IDLE_MS) d.conflicted = false;
  return d;
}

function clearEdgeIntent(d) {
  d.intent = d.intentAt = d.inwardAt = d.outwardAt = 0;
}

function clearWheelInput(d) {
  clearEdgeIntent(d);
  d.conflicted = false;
  d.lastWheelIntent = d.lastWheelAt = d.reversalFrom = 0;
}

function movingOutward(d, now) {
  return d.lastWheelIntent < 0 && now - d.lastWheelAt <= SCROLL_IDLE_MS;
}

function conflictingWheels(d, now) {
  return d.inwardAt > 0 && now - d.inwardAt <= SCROLL_IDLE_MS
    && d.outwardAt > 0 && now - d.outwardAt <= SCROLL_IDLE_MS;
}

function reachedZero(d, now) {
  if (!d.previous) return;
  clearEdgeIntent(d);
  d.conflicted = false;
  if (movingOutward(d, now)) d.reversalFrom = Math.sign(d.previous);
}

export function resetScrollIntent(handle, axis = null) {
  if (!handle) return;
  const now = Date.now();
  for (const name of axis ? [axis] : ["vertical", "horizontal"]) {
    const d = directionFor(handle, name, now);
    clearWheelInput(d);
    d.previous = null;
    d.programmaticAt = now;
  }
}

export function scrollToItem(handle, index) {
  resetScrollIntent(handle);
  handle?.scroll_to_item(index);
}

function endScrollInput(handle, forgetTentative = false) {
  const axes = scrollDirections.get(handle);
  for (const axis in axes) {
    const d = axes[axis];
    d.dragging = d.dragMoved = false;
    // An older wheel poll may go idle while a keyboard reveal is awaiting layout.
    if (forgetTentative || Date.now() - d.programmaticAt > SCROLL_IDLE_MS) d.programmaticAt = 0;
    clearWheelInput(d);
    if (forgetTentative && !d.confirmed) delete axes[axis];
  }
}

function recordScrollInput(handle, axis, amount, dragStart) {
  if (!handle || (!amount && !dragStart)) return;
  const now = Date.now();
  const d = directionFor(handle, axis, now);
  if (dragStart) {
    clearWheelInput(d);
    d.programmaticAt = 0;
    d.dragging = true;
    d.dragMoved = false;
    return;
  }
  if (d.dragging) return;
  const intent = -Math.sign(amount);
  if (now - d.programmaticAt > SCROLL_IDLE_MS) d.programmaticAt = 0;
  // Classify movement since the last poll using the previous packet's intent.
  try {
    const horizontal = axis === "horizontal";
    const live = Number(handle.offset?.()?.[horizontal ? "x" : "y"]);
    if (Number.isFinite(live) && live !== d.previous) {
      const dimension = horizontal ? "width" : "height";
      const content = handle.content_size?.()?.[dimension], viewport = handle.viewport_size?.()?.[dimension];
      if (Number.isFinite(content) && Number.isFinite(viewport) && viewport > 0 && content <= viewport + 1) return;
      scrollDistance(handle, live, axis);
    }
  } catch {
    return; // The handle was released before the wheel arrived.
  }
  if (d.previous === 0 && d.programmaticAt) return;
  if (d.previous !== 0 && d.lastWheelIntent !== intent) clearEdgeIntent(d);
  d.lastWheelIntent = intent;
  d.lastWheelAt = now;
  if (intent > 0) {
    d.reversalFrom = 0;
    if (d.previous !== 0) d.conflicted = false;
  }
  if (d.previous !== 0) return;
  if (intent > 0) d.inwardAt = now;
  else d.outwardAt = now;
  // Polls may expire a single packet before the gesture's other packets arrive.
  const conflict = conflictingWheels(d, now);
  if (conflict) d.conflicted = true;
  d.intent = conflict ? 0 : intent;
  d.intentAt = conflict ? 0 : now;
}

const BOUNCE_LIMIT = 64;
export function scrollDistance(handle, offset, axis = "vertical") {
  const now = Date.now();
  const d = directionFor(handle, axis, now);
  if (d.intent && now - d.intentAt > WHEEL_INTENT_MS) d.intent = 0;
  if (offset || now - d.programmaticAt > SCROLL_IDLE_MS) d.programmaticAt = 0;
  if (!offset) {
    reachedZero(d, now);
    d.previous = 0;
    d.returnedZero = true;
    d.oppPrev = d.oppSteps = 0;
    return 0;
  }

  const sign = Math.sign(offset), distance = Math.abs(offset);
  // The poll may sample zero between the forward side and the elastic return.
  const outward = movingOutward(d, now);
  const conflictedOutward = d.conflicted && outward;
  if (outward && !d.sign && (offset * d.previous < 0 || sign === -d.reversalFrom)) d.sign = -sign;
  const samePrev = d.previous != null && offset * d.previous > 0;
  const growing = samePrev && distance > Math.abs(d.previous);
  const movingIn = d.previous === 0 || growing;
  // The first sample consumes intent. Its timestamp can still corroborate the next growing sample.
  const inward = d.intent > 0 || (growing && d.intentAt > d.outwardAt && now - d.intentAt <= WHEEL_INTENT_MS);
  if (outward && d.sign === -sign) {
    d.bouncePeak = Math.max(d.bouncePeak, distance);
    d.returnedZero = false;
  } else if (d.confirmed && d.sign !== sign) {
    d.oppSteps = samePrev && distance > d.oppPrev ? d.oppSteps + 1 : 1;
    if ((d.dragging || inward) && d.oppSteps >= 2) d.sign = sign;
  } else if (!d.confirmed) {
    if (d.dragging && (!d.dragMoved || d.returnedZero)) {
      d.sign = sign;
      d.dragMoved = true;
    } else if (inward && movingIn) {
      d.sign = sign;
    } else if (d.intent < 0 && d.previous === 0 && distance <= BOUNCE_LIMIT) {
      d.sign = -sign;
      d.bouncePeak = Math.max(d.bouncePeak, distance);
      d.returnedZero = false;
    } else if (!d.sign && growing && !conflictedOutward) {
      d.sign = sign;
    } else if (d.sign === -sign) {
      if (!d.returnedZero) d.bouncePeak = Math.max(d.bouncePeak, distance);
      else if (distance > BOUNCE_LIMIT || (distance > d.oppPrev && distance > Math.max(d.peak, d.bouncePeak))) d.sign = sign;
    }
  }
  if (d.sign === sign) {
    d.peak = Math.max(d.peak, distance);
    if (d.peak > BOUNCE_LIMIT || (growing && (d.dragging || inward))) d.confirmed = true;
    if (d.confirmed) d.inwardAt = d.outwardAt = 0;
    d.returnedZero = false;
    d.oppPrev = d.oppSteps = 0;
  } else d.oppPrev = distance;
  d.previous = offset;
  d.intent = 0;
  return d.sign && d.sign !== sign ? 0 : distance;
}

function readScrollMetrics(handle, edges, axis = "vertical") {
  const horiz = axis === "horizontal";
  try {
    const offPt = handle?.offset?.();
    const contentSz = handle?.content_size?.();
    const viewSz = handle?.viewport_size?.();
    const hContent = horiz ? Number(contentSz?.width) : Number(contentSz?.height);
    const hView = horiz ? Number(viewSz?.width) : Number(viewSz?.height);
    const hOffset = horiz ? Number(offPt?.x) : Number(offPt?.y);
    if (Number.isFinite(hContent) && Number.isFinite(hView) && hView > 0 && hContent > 0) {
      return {
        offset: hContent > hView + 1 && Number.isFinite(hOffset) ? scrollDistance(handle, hOffset, axis) : 0,
        content: hContent,
        viewport: hView,
        fromHandle: true,
      };
    }
  } catch {
    // Handle may have been released or not yet laid out; fall back to edges.
  }
  if (!horiz && edges && Number.isFinite(edges.viewport) && edges.viewport > 0 && Number.isFinite(edges.content) && edges.content > 0) {
    return {
      offset: Number.isFinite(edges.offset) ? Math.max(0, edges.offset) : 0,
      content: edges.content,
      viewport: edges.viewport,
      fromHandle: false,
    };
  }
  return null;
}

function renderPillThumbs(cfg, target) {
  if (!cfg?.visible) return target;
  const { id, handle, edges, top, bottom, right, left, axis, width, viewportExtra, thumbColor, contentSize } = cfg;
  const drawVertical = axis === "vertical" || axis === "both";
  const drawHorizontal = axis === "horizontal" || axis === "both";
  if (drawVertical) {
    const rawM = readScrollMetrics(handle, edges, "vertical");
    const m = rawM && Number.isFinite(contentSize) && contentSize > 0 ? { ...rawM, content: contentSize } : rawM;
    if (m && m.content > m.viewport + 1) {
      const boxH = m.viewport + viewportExtra;
      const trackH = Math.max(0, boxH - top - bottom);
      const maxScroll = Math.max(1, m.content - m.viewport);
      if (trackH > 0) {
        const thumbH = Math.min(trackH, Math.max(SCROLL_THUMB_MIN, Math.round(trackH * (m.viewport / m.content) * 2) / 2));
        const thumbTop = Math.round((Math.min(m.offset, maxScroll) / maxScroll) * (trackH - thumbH) * 2) / 2;
        target.child(
          div().id(`${id}-scroll-thumb`).absolute().right(right).top(top + thumbTop).w(width).h(thumbH)
            .rounded_full().bg(thumbColor),
        );
      }
    }
  }
  if (drawHorizontal) {
    const m = readScrollMetrics(handle, null, "horizontal");
    if (m && m.content > m.viewport + 1) {
      const trackW = Math.max(0, m.viewport - left - right);
      const maxScroll = Math.max(1, m.content - m.viewport);
      if (trackW > 0) {
        const thumbW = Math.min(trackW, Math.max(SCROLL_THUMB_MIN, Math.round(trackW * (m.viewport / m.content) * 2) / 2));
        const thumbLeft = Math.round((Math.min(m.offset, maxScroll) / maxScroll) * (trackW - thumbW) * 2) / 2;
        target.child(
          div().id(`${id}-scroll-thumb-x`).absolute().bottom(Math.max(1, bottom)).left(left + thumbLeft).w(thumbW).h(width)
            .rounded_full().bg(thumbColor),
        );
      }
    }
  }
  return target;
}

class PillScrollbarThumbView extends View {
  init(p) {
    this.state = p?.state ?? null;
  }

  render() {
    const out = div().absolute().inset_0();
    if (this.state) this.state.dragPaintPending = false;
    return this.state?.cfg ? renderPillThumbs(this.state.cfg, out) : out;
  }
}

export function isScrollThumbActive(view, id) {
  return Boolean(view?._scrollThumbState?.get(id)?.dragging);
}

export function stopScrollThumbs(view, cx, id = null) {
  clearScrollHover(view, id);
  if (!view?._scrollThumbState) return;
  const entries = id == null
    ? [...view._scrollThumbState.entries()]
    : view._scrollThumbState.has(id) ? [[id, view._scrollThumbState.get(id)]] : [];
  for (const [key, state] of entries) {
    state.timer?.cancel?.();
    state.timer = null;
    state.active = false;
    state.dragging = false;
    state.dragEnded = false;
    const thumb = state.thumbEntity;
    state.thumbEntity = null;
    state.cfg = null;
    endScrollInput(state.handle, true);
    if (thumb) {
      // The detached thumb still needs releasing if the view closes first.
      if (cx) cx.timer.after(0, () => { thumb.release?.(); }, { owner: null });
      else thumb.release?.();
    }
    view._scrollThumbState.delete(key);
  }
}

export function trackScrollThumb(view, id, handle, cx, edges = null, axis = "vertical", dragging = false, notifyStart = true, delta = null, guard = null) {
  if (!view || view.closed || view.isClosed) return false;
  view._scrollThumbState ??= new Map();
  let state = view._scrollThumbState.get(id);
  if (!state) {
    state = {
      lastAt: 0,
      lastOffset: null,
      timer: null,
      active: false,
      dragging: false,
      dragEnded: false,
      dragSeq: 0,
      thumbEntity: null,
      needsMount: false,
      cfg: null,
    };
    view._scrollThumbState.set(id, state);
  }
  state.handle = handle;
  if (guard) state.guard = guard;
  const dragStart = dragging && !state.dragging;
  if (axis !== "horizontal") recordScrollInput(handle, "vertical", delta?.y, dragStart);
  if (axis !== "vertical") recordScrollInput(handle, "horizontal", delta?.x, dragStart);
  const wasActive = state.active || state.dragging;
  const wasDragging = state.dragging;
  state.lastAt = Date.now();
  state.dragPaintPending = false;
  state.active = true;
  if (dragging) {
    if (!wasDragging) {
      view._scrollDragSeq = (view._scrollDragSeq ?? 0) + 1;
      state.dragSeq = view._scrollDragSeq;
    }
    state.dragging = true;
    state.dragEnded = false;
  }
  // Only the isolated thumb can track at 120 Hz without repainting the parent.
  let needsParentMount = dragging && !wasDragging;
  if (!state.thumbEntity && typeof cx?.new === "function") {
    try {
      state.thumbEntity = cx.new(PillScrollbarThumbView, { state });
    } catch {
      state.thumbEntity = null;
    }
    if (state.thumbEntity) {
      state.needsMount = true;
      needsParentMount = true;
      // A later wheel event can recover from a failed allocation during this scroll.
      state.timer?.cancel?.();
      state.timer = null;
    }
  }
  // Callers clearing hover need to know whether the parent already has a paint.
  let notified = false;
  if (needsParentMount || (notifyStart && !wasActive && !state.thumbEntity)) {
    cx?.notify?.();
    notified = true;
  }
  if (state.timer || !cx?.timer?.every || herdr.checking?.()) return notified;
  const sampleKey = m => {
    if (!m) return "0";
    const offset = Math.max(0, Math.min(m.offset, Math.max(0, m.content - m.viewport)));
    return `${Math.round(offset * 2)}:${Math.round(m.content * 2)}:${Math.round(m.viewport * 2)}`;
  };
  const sampleAxis = axis => readScrollMetrics(handle, edges, axis);
  const readSample = () => {
    if (axis === "both") {
      const mv = sampleAxis("vertical");
      const mh = sampleAxis("horizontal");
      if (!mv && !mh) return { key: null, handleMetrics: null };
      return {
        key: `${sampleKey(mv)}|${sampleKey(mh)}`,
        handleMetrics: mv?.fromHandle ? mv : null,
      };
    }
    const m = sampleAxis(axis);
    return m
      ? {
          key: sampleKey(m),
          handleMetrics: axis !== "horizontal" && m.fromHandle ? m : null,
        }
      : { key: null, handleMetrics: null };
  };
  const notifyThumb = (c) => {
    if (!state.thumbEntity) c.notify();
    else if (!state.needsMount) c.notify(state.thumbEntity);
  };
  const initialSample = readSample();
  if (notifyStart && !wasActive && !needsParentMount && state.thumbEntity && state.lastOffset !== initialSample.key) {
    notifyThumb(cx);
  }
  state.lastOffset = initialSample.key;
  if (edges && initialSample.handleMetrics) {
    const parent = notified ? null : cx;
    if (typeof edges.syncHandle === "function") {
      if (edges.syncHandle(initialSample.handleMetrics, parent)) notified = true;
    } else edges.setOffset(initialSample.handleMetrics.offset, parent);
  }
  const tick = state.thumbEntity ? SCROLL_THUMB_ENTITY_TICK_MS : SCROLL_THUMB_TICK_MS;
  const timer = state.timer = cx.timer.every(tick, c => {
    if (state.timer !== timer) return;
    if (view.closed || view.isClosed || view._scrollThumbState?.get(id) !== state) {
      endScrollInput(handle);
      state.timer?.cancel?.();
      state.timer = null;
      state.active = false;
      state.dragging = false;
      state.dragEnded = false;
      return;
    }
    if (state.guard && !state.guard()) return stopScrollThumbs(view, c, id);
    // A held drag with a pending paint needs only one sample per frame.
    if (state.dragging && state.dragPaintPending && Date.now() - state.lastAt < SCROLL_THUMB_TICK_MS) return;
    const sample = readSample();
    // Wheel predictions can change a fade even when the clamped thumb hasn't moved.
    let parentPaint = false;
    if (edges && sample.handleMetrics) {
      if (typeof edges.syncHandle === "function") parentPaint = edges.syncHandle(sample.handleMetrics, c);
      else edges.setOffset(sample.handleMetrics.offset, c);
    }
    if (sample.key !== null && sample.key !== state.lastOffset) {
      state.lastOffset = sample.key;
      state.lastAt = Date.now();
      state.dragPaintPending = state.dragging && Boolean(state.thumbEntity);
      if (state.thumbEntity || !parentPaint) notifyThumb(c);
      return;
    }
    if (!state.dragging && Date.now() - state.lastAt >= SCROLL_IDLE_MS) {
      state.timer?.cancel?.();
      state.timer = null;
      state.active = false;
      endScrollInput(handle);
      if (state.dragEnded) {
        state.dragEnded = false;
        if (!parentPaint) c.notify();
      }
    }
  });
  return notified;
}

function releaseScrollThumbDrag(view, id) {
  const state = view?._scrollThumbState?.get(id);
  if (!state) return;
  if (state.dragging) {
    state.dragEnded = true;
    endScrollInput(state.handle);
  }
  state.dragging = false;
  state.lastAt = Date.now();
}

export function pillScrollbar(nativeBar, {
  id,
  handle = null,
  edges = null,
  t = palette(),
  top = scrollTopInset,
  bottom = scrollCornerInset,
  right = scrollSideInset,
  left = 0,
  mode = null,
  axis = "vertical",
  width = scrollThumbWidth,
  trackWidth = 12,
  visible = true,
  view = null,
  height = null,
  viewportExtra = 0,
  look = null,
  guard = null,
  contentSize = null,
} = {}) {
  const { dark, contrast } = look ?? glassLook(t);
  const thumbColor = contrast
    ? (dark ? "#ffffff66" : "#00000055")
    : (dark ? "#ffffff3d" : "#00000030");

  let bar = nativeBar;
  if (typeof bar?.viewport_from_layout === "function") bar = bar.viewport_from_layout();
  bar = bar.absolute();
  if (axis === "horizontal") {
    bar = bar.left(left).right(right).bottom(bottom);
    if (height != null) bar = bar.h(height);
  } else {
    bar = bar.inset_0().top(top).bottom(bottom).right(right);
    if (left > 0) bar = bar.left(left);
    if (typeof bar.rounded_full === "function") bar = bar.rounded_full();
  }
  if (mode) bar = bar.mode(mode);

  const cfg = { id, handle, edges, top, bottom, right, left, axis, width, viewportExtra, thumbColor, visible, contentSize };
  const state = view?._scrollThumbState?.get(id);
  // Constrain the overlay container to the narrow edge strip so no Stateful<Div>
  // hitbox covers document text or interactive content underneath.
  const layer = (axis === "both" ? div() : div().id(`${id}-pill-scrollbar`))
    .absolute()
    .when(axis === "vertical", el => el.top(0).bottom(0).right(0).w(trackWidth))
    .when(axis === "horizontal", el => el.left(0).right(0).bottom(0).h(Math.max(12, height ?? 12)))
    .when(axis === "both", el => el.inset_0());
  if (visible) {
    if (state?.thumbEntity) {
      state.cfg = cfg;
      state.needsMount = false;
      layer.child(state.thumbEntity);
    } else {
      renderPillThumbs(cfg, layer);
    }
  } else if (state) {
    state.cfg = cfg;
  }
  const dragAxis = axis === "horizontal" ? "horizontal" : "vertical";
  let ownedDragState = state?.dragging ? state : null;
  let ownedDragSeq = ownedDragState?.dragSeq ?? 0;
  const endDrag = () => {
    const current = view?._scrollThumbState?.get(id);
    if (!current?.dragging || current !== ownedDragState || current.dragSeq !== ownedDragSeq) return;
    releaseScrollThumbDrag(view, id);
  };
  const nativeWrap = div().id(`${id}-native-scrollbar`).absolute().opacity(0)
    .when(axis === "vertical", el => el.top(0).bottom(0).right(0).w(trackWidth))
    .when(axis === "horizontal", el => el.left(0).right(0).bottom(0).h(Math.max(12, height ?? 12)))
    .when(axis === "both", el => el.inset_0())
    .when(Boolean(view && (handle || edges) && axis !== "both"), el => el
      .on_mouse_down("left", (_e, cx) => {
        if (guard && !guard()) return;
        trackScrollThumb(view, id, handle, cx, edges, dragAxis, true, true, null, guard);
        ownedDragState = view?._scrollThumbState?.get(id) ?? null;
        ownedDragSeq = ownedDragState?.dragSeq ?? 0;
      })
      .on_mouse_move((e, cx) => {
        if (e?.pressed_button === "left") {
          if (guard && !guard()) return;
          trackScrollThumb(view, id, handle, cx, edges, dragAxis, true, true, null, guard);
          ownedDragState = view?._scrollThumbState?.get(id) ?? null;
          ownedDragSeq = ownedDragState?.dragSeq ?? 0;
        } else if (e?.pressed_button !== undefined) endDrag();
      })
      .on_window_mouse_up("left", endDrag))
    .when(visible, el => el.child(bar));
  return layer.child(nativeWrap);
}
export const systemKey = "echo.system";
export const transparencyKey = "echo.reduce-transparency";
export const prefs = () => shared(systemKey) ?? {};
export const reduceMotion = () => prefs().reduceMotion === true;
export const reduceTransparency = () => prefs().reduceTransparency === true || shared(transparencyKey) === true;
export const increaseContrast = () => prefs().increaseContrast === true;
// While the Browser page has the keyboard, Herdr's window isn't key but is still the one in use.
export const activeWindow = () => appWindow()?.active !== false
  || shared("echo-browser.has-keyboard") === true
  || shared("echo-files.has-keyboard") === true;

export function isDark(t, currentSettings) {
  const surface = t.surface;
  if (!/^#[0-9a-f]{6}/i.test(surface)) return (currentSettings ?? settings()).dark === true;
  const red = Number.parseInt(surface.slice(1, 3), 16);
  const green = Number.parseInt(surface.slice(3, 5), 16);
  const blue = Number.parseInt(surface.slice(5, 7), 16);
  return red * 0.299 + green * 0.587 + blue * 0.114 < 128;
}

const GRAPHITE = ["#8e8e93", "#98989d"];
// RGB values from macOS system accent colors, in light and dark appearance.
const accents = {
  "-1": GRAPHITE,
  0: ["#ff3b30", "#ff453a"],
  1: ["#ff9500", "#ff9f0a"],
  2: ["#ffcc00", "#ffd60a"],
  3: ["#28cd41", "#32d74b"],
  4: ["#007aff", "#0a84ff"],
  5: ["#af52de", "#bf5af2"],
  6: ["#ff2d55", "#ff375f"],
};

const channel = (color, i) => Number.parseInt(color.slice(i, i + 2), 16);
const colorBytes = color => [1, 3, 5].map(i => channel(color, i));
const hex = values => "#" + values.map(n => Math.round(n).toString(16).padStart(2, "0")).join("");
const isHex = color => /^#[a-f0-9]{6}([a-f0-9]{2})?$/i.test(color);
const inactiveFill = dark => dark ? "#303030" : "#ebebeb";
export const safeZoom = (raw = settings()?.zoom) => {
  const z = Number(raw);
  return Number.isFinite(z) && z > 0 ? z : 1;
};
const zoom = safeZoom;
export const narrowDialog = () => (window.viewport_size?.()?.width ?? Infinity) / safeZoom() < 640;

export function searchPopupLayout(chromeHeight) {
  const viewport = window.viewport_size?.();
  const z = safeZoom();
  const width = (viewport?.width ?? Infinity) / z;
  const height = (viewport?.height ?? Infinity) / z;
  // Match the popup defaults and leave room for OverlayMotion's 6 px slide.
  const available = Math.floor(Math.min(height * 0.8, height - 40)) - chromeHeight - 6;
  const maxWidth = width < 640 ? Math.max(280, Math.floor(width) - 24) : null;
  const effectiveWidth = maxWidth ?? width;
  const pad = Math.max(0, Math.min(24, Math.floor((effectiveWidth - 600) / 2), Math.floor((available - 96) / 2)));
  return { pad, maxWidth, maxListHeight: Math.min(356, Math.max(0, available - 2 * pad)) };
}

function blend(color, behind, opacity = isHex(color) && color.length === 9 ? channel(color, 7) / 255 : 1) {
  if (!isHex(color) || !isHex(behind)) return color ?? behind;
  const base = colorBytes(behind);
  return hex(colorBytes(color).map((n, index) => n * opacity + base[index] * (1 - opacity)));
}

export function palette({ dialog = false } = {}) {
  const t = theme();
  const dark = isDark(t), active = activeWindow();
  const setting = prefs().accent;
  const systemAccent = accents[setting]?.[Number(dark)];
  const accent = active || dialog ? systemAccent ?? t.accent ?? GRAPHITE[Number(dark)] : t.muted;
  let label = t.accent_foreground;
  if (accent !== t.accent || !label) {
    // Keep the specified white labels on system blue and red. Other explicit
    // accents get a dark label when white falls below 4.5:1.
    const whiteLabel = accent === accents[0][Number(dark)] || accent === accents[4][Number(dark)];
    label = !whiteLabel && isHex(accent) && 1.05 / (luminance(accent) + 0.05) < 4.5
      ? "#000000" : "#ffffff";
  }
  // Keep small status labels readable over their own tinted backgrounds.
  const result = { ...t, accent, accent_foreground: label,
    blockedText: blend(t.blocked, t.foreground, 0.7), doneText: blend(t.done, t.foreground, 0.7) };
  if (active) return result;
  return {
    ...result,
    muted: t.dim,
    dim: blend(t.dim, inactiveFill(dark), 0.87),
    selected: dark ? "#ffffff17" : "#20202020",
  };
}

const DANGER_FOREGROUND = {
  "#c92820": "#ffffff", "#d70015": "#ffffff",
  "#d9342b": "#ffffff", "#d72c23": "#ffffff",
};

const DEFAULT_GLASS_DARK = ["#1f2128", "#17181d"];
const DEFAULT_GLASS_LIGHT = ["#e2e6ef", "#fcfcfd"];

function isTintedTheme(t, dark) {
  if (!isHex(t.chrome) || !isHex(t.canvas) || !isHex(t.surface) || !isHex(t.raised) || !isHex(t.popover)) return false;
  const isDefault = dark
    ? t.chrome.toLowerCase() === DEFAULT_GLASS_DARK[0] && t.surface.toLowerCase() === DEFAULT_GLASS_DARK[1]
    : t.canvas.toLowerCase() === DEFAULT_GLASS_LIGHT[0] && t.surface.toLowerCase() === DEFAULT_GLASS_LIGHT[1];
  return !isDefault;
}

export function popoverScrim(t, look = glassLook(t)) {
  if (!look.active) return inactiveFill(look.dark);
  return isHex(t.popover) ? t.popover.slice(0, 7) : look.dark ? "#262933" : "#ffffff";
}

export function glassMaterial(t, look = glassLook(t)) {
  const { dark, active, contrast } = look;
  const tinted = !contrast && isTintedTheme(t, dark);
  const chrome = t.chrome?.slice(0, 7) ?? (dark ? "#1f2128" : "#f1f3f8");
  const toolbar = contrast ? (dark ? "#34343c" : "#f6f7fa")
    : tinted ? blend(dark ? t.popover : t.surface, chrome, 0.65)
    : dark ? "#252831" : "#f7f8fc";
  const danger = contrast ? (dark ? "#ff6961" : "#d70015") : (dark ? "#ff453a" : "#ff3b30");
  const dangerFill = contrast ? (dark ? "#c92820" : "#d70015") : (dark ? "#d9342b" : "#d72c23");
  return {
    fill: active ? chrome : inactiveFill(dark),
    toolbar: active ? toolbar : inactiveFill(dark),
    popover: popoverScrim(t, look),
    popoverEdge: contrast ? (dark ? "#ffffff66" : t.border) : (dark ? "#ffffff2e" : "#00000024"),
    pillActive: !active ? (dark ? "#434343" : "#f9f9f9")
      : contrast ? (dark ? "#43444c" : "#ffffff")
      : tinted ? (dark ? t.raised : t.popover).slice(0, 7)
      : dark ? "#313542" : "#ffffff",
    pillActiveEdge: contrast ? (dark ? "#ffffff66" : t.border) : (dark ? "#ffffff2a" : "#00000018"),
    danger,
    dangerFill,
    dangerForeground: DANGER_FOREGROUND[dangerFill],
    selected: t.selected,
    track: contrast ? (dark ? "#101013" : "#d6d9e0")
      : tinted ? t.canvas.slice(0, 7) : dark ? "#121318" : "#dfe3ec",
    badge: contrast ? (dark ? "#34343c" : "#dfe1e7")
      : tinted ? t.raised.slice(0, 7) : dark ? "#313542" : "#e5e8f0",
    field: contrast ? (dark ? "#101012" : "#ffffff")
      : tinted ? t.surface.slice(0, 7) : dark ? "#1a1a1d" : "#ffffff",
    edge: contrast ? t.border : "#00000000",
    glyph: t.muted,
  };
}

const rectangle = () => PathBuilder.fill()
  .add_polygon([[0, 0], ["100%", 0], ["100%", "100%"], [0, "100%"]], true).build();
export const gradient = (angle, a, b) => {
  const bg = Background.linear_gradient(angle, a, b);
  return typeof bg?.color_space === "function" ? bg.color_space("oklab") : bg;
};
const gradientCache = new Map();
function cachedGradient(angle, a, b) {
  const key = `${angle}|${a}|${b}`;
  if (gradientCache.has(key)) return gradientCache.get(key);
  const bg = gradient(angle, a, b);
  if (gradientCache.size >= 64) gradientCache.delete(gradientCache.keys().next().value);
  gradientCache.set(key, bg);
  return bg;
}
let stripPath;
const strip = (background) => window.paint_path(stripPath ??= rectangle(), background).absolute();

// Read appearance and motion flags once into a call-local snapshot so a render
// can reuse them across rows without module-global state surviving an interrupt.
export function renderLook(t) {
  const system = prefs();
  const st = settings();
  const dark = isDark(t, st);
  const contrastTheme = dark ? "echo-contrast-dark" : "echo-contrast-light";
  const win = appWindow();
  const active = activeWindow();
  const contrast = system.increaseContrast === true || st.theme === contrastTheme;
  const solid = system.reduceTransparency === true || shared(transparencyKey) === true;
  const reduced = system.reduceMotion === true;
  const look = { active, dark, contrast, solid, sculpted: active && !contrast && !solid, border: t.border };
  return { look, dark, active, reduced, solid, zoom: safeZoom(st?.zoom), platform: win?.platform };
}

export function glassLook(t) {
  const dark = isDark(t);
  const contrastTheme = dark ? "echo-contrast-dark" : "echo-contrast-light";
  const system = prefs();
  const active = activeWindow(), contrast = system.increaseContrast === true || settings().theme === contrastTheme;
  const solid = system.reduceTransparency === true || shared(transparencyKey) === true;
  return { active, dark, contrast, solid, sculpted: active && !contrast && !solid, border: t.border };
}

function roundPart(el, r, part) {
  return part === "top" ? el.rounded_t(r) : part === "bottom" ? el.rounded_b(r) : el.rounded(r);
}

const topLeftArcs = new Map(), bottomRightArcs = new Map();

function paintHighlight({ active, dark, contrast, border }, r, part = "full", rim = true, rimColor = null) {
  // A border on the layer would inset its absolute children by 1 px.
  const layer = rim ? div().absolute().inset_0() : div().absolute().inset(-1);
  if (rim && (active || contrast)) {
    const edge = roundPart(div().absolute().inset_0(), r, part)
      .border_color(rimColor ?? (contrast ? (dark ? "#ffffff59" : border) : (dark ? "#ffffff1c" : "#00000016")));
    if (part === "full") edge.border_1();
    else {
      edge.border_l(1).border_r(1);
      if (part === "top") edge.border_t(1);
      else edge.border_b(1);
    }
    layer.child(edge);
  }
  if (!active || contrast) return layer;

  const clear = "#ffffff00";
  if (part !== "bottom") {
    const light = dark ? "#ffffff36" : "#ffffffd8";
    if (!topLeftArcs.has(r)) topLeftArcs.set(r, PathBuilder.stroke(1).move_to(0.5, r)
      .arc_to(r - 0.5, r - 0.5, 0, false, true, r, 0.5).build());
    layer.child(window.paint_path(topLeftArcs.get(r), cachedGradient(180, light, clear)).absolute().size(r).top(0).left(0))
      .child(strip(cachedGradient(90, light, clear)).top(0).left(r).right(r).h(1));
  }
  if (part !== "top") {
    const coolClear = dark ? "#a8ccff00" : clear;
    const catchlight = dark ? "#a8ccff1c" : "#ffffff66";
    if (!bottomRightArcs.has(r)) bottomRightArcs.set(r, PathBuilder.stroke(1).move_to(r - 0.5, 0)
      .arc_to(r - 0.5, r - 0.5, 0, false, true, 0, r - 0.5).build());
    layer.child(window.paint_path(bottomRightArcs.get(r), cachedGradient(180, coolClear, catchlight)).absolute().size(r).bottom(0).right(0))
      .child(strip(cachedGradient(90, coolClear, catchlight)).bottom(0).left(r).right(r).h(1));
  }
  return layer;
}

export function specularHighlightPart(t, r = radius, part = "full", frameLook) {
  return paintHighlight(frameLook ?? glassLook(t), r, part);
}

export function specularHighlight(t, r = radius, frameLook) {
  return specularHighlightPart(t, r, "full", frameLook);
}

const domeTints = {
  fill: ["#ffffff0e", "#ffffff42"],
  toolbar: ["#ffffff10", "#ffffff52"],
  pill: ["#ffffff18", "#ffffff66"],
  spaceLens: ["#ffffff0f", "#ffffff42"],
  attention: ["#d4b88210", "#ffffff2c"],
};
const topLeftWedges = new Map(), topRightWedges = new Map();
const bottomLeftWedges = new Map(), bottomRightWedges = new Map();

function paintCurvedDome(el, look, r, part = "full", kind = "fill") {
  const ir = r - 1;
  if (!look.sculpted || part === "bottom" || ir < 3) return el;
  if (!topLeftWedges.has(ir)) {
    topLeftWedges.set(ir, PathBuilder.fill().move_to(0, ir)
      .arc_to(ir, ir, 0, false, true, ir, 0).line_to(ir, ir).close().build());
    topRightWedges.set(ir, PathBuilder.fill().move_to(0, 0)
      .arc_to(ir, ir, 0, false, true, ir, ir).line_to(0, ir).close().build());
  }
  const tint = (domeTints[kind] ?? domeTints.fill)[look.dark ? 0 : 1];
  const paint = cachedGradient(180, tint, withAlpha(tint, "00"));
  // Bordered controls position absolute children inside their 1 px border.
  // Use the outer box as the origin so the two wedges meet even on a circle.
  const bordered = kind === "pill" || kind === "spaceLens" || kind === "attention";
  return el.child(div().absolute().inset(bordered ? -1 : 0)
    .child(window.paint_path(topLeftWedges.get(ir), paint).absolute().top(1).left(1).size(ir))
    .child(strip(paint).top(1).left(r).right(r).h(ir))
    .child(window.paint_path(topRightWedges.get(ir), paint).absolute().top(1).right(1).size(ir)));
}

function paintInnerBevel(el, look, r, part = "full", kind = "fill") {
  const ir = r - 1;
  if (!look.sculpted || part !== "full" || r < 6) return el;
  if (!bottomLeftWedges.has(ir)) {
    bottomLeftWedges.set(ir, PathBuilder.fill().move_to(0, 0).line_to(ir, 0).line_to(ir, ir)
      .arc_to(ir, ir, 0, false, true, 0, 0).close().build());
    bottomRightWedges.set(ir, PathBuilder.fill().move_to(0, 0).line_to(ir, 0)
      .arc_to(ir, ir, 0, false, true, 0, ir).close().build());
  }
  const bordered = kind === "pill";
  const bounceTint = look.dark ? "#b4d4ff0e" : "#ffffff38";
  const bouncePaint = cachedGradient(0, bounceTint, withAlpha(bounceTint, "00"));
  return el.child(div().id("hig-inner-bevel").absolute().inset(bordered ? -1 : 0)
    .child(div().absolute().inset(1).rounded(ir)
      .border_1().border_color(look.dark ? "#00000024" : "#0000000e"))
    .child(window.paint_path(bottomLeftWedges.get(ir), bouncePaint).absolute().bottom(1).left(1).size(ir))
    .child(strip(bouncePaint).bottom(1).left(r).right(r).h(ir))
    .child(window.paint_path(bottomRightWedges.get(ir), bouncePaint).absolute().bottom(1).right(1).size(ir)));
}

export function attentionGlass(el, t, frameLook) {
  const look = frameLook ?? glassLook(t), { dark } = look;
  if (!look.sculpted) return el.bg(withAlpha(t.blocked, "20"));
  el.relative().rounded(12).bg(dark ? "#d4b88216" : "#8f622b14")
    .border_1().border_color(dark ? "#d4b88238" : "#8f622b36")
    .hover(style => style.bg(dark ? "#d4b88222" : "#8f622b20").border_color(dark ? "#d4b88254" : "#8f622b52"))
    .active(style => style.bg(dark ? "#d4b88230" : "#8f622b2e").border_color(dark ? "#d4b88270" : "#8f622b6e"));
  return paintCurvedDome(el, look, 12, "full", "attention");
}

const spaceLensFill = dark => dark ? "#ffffff1a" : "#ffffffcc";

export function spaceLens(el, look, radius = 8) {
  const { dark, active, contrast, solid } = look;
  const bg = contrast ? (dark ? "#3b3b44" : "#ffffff")
    : solid ? (dark ? "#353740" : "#ffffff")
    : active ? spaceLensFill(dark)
    : dark ? "#ffffff17" : "#ffffffb0";
  const edge = contrast ? (dark ? "#ffffff66" : (look.border ?? "#55555c"))
    : solid ? (dark ? "#ffffff2e" : "#0000001a")
    : dark ? "#ffffff24" : "#00000014";
  el.bg(bg).border_1().border_color(edge);
  return paintCurvedDome(el, look, radius, "full", "spaceLens");
}

export function recessedTrack(el, t, r, frameLook) {
  const look = frameLook ?? glassLook(t);
  return el.relative().rounded(r).bg(glassMaterial(t, look).track);
}

export function crystalPill(el, t, r, { boosted = false, elevated = false, boostId = null, look: frameLook = null } = {}) {
  const look = frameLook ?? glassLook(t), m = glassMaterial(t, look);
  el.rounded(r).bg(m.pillActive).border_1().border_color(m.pillActiveEdge)
    .when(look.active, pill => elevated ? pill.shadow_md() : pill.shadow_sm());
  paintCurvedDome(el, look, r, "full", "pill");
  paintInnerBevel(el, look, r, "full", "pill");
  if (look.sculpted) el.child(paintHighlight(look, r, "full", false));
  if (look.active && !look.contrast) {
    el.child(div().id(boostId ?? "crystal-pill-boost").absolute().inset(-1).rounded(r)
      .border_1().border_color(look.dark ? "#ffffff66" : "#ffffff")
      .opacity(boosted ? 1 : 0)
      .transition("opacity", { duration: boosted ? 0 : motionTime(240, true), easing: IN }));
  }
  return el;
}

export class PressLight {
  trigger(id, localX, width, cx) {
    if (reduceMotion() || !Number.isFinite(localX) || !(width > 0)) return;
    this.close();
    const serial = this.serial = (this.serial ?? 0) + 1;
    this.current = { id, x: Math.max(0, Math.min(width, localX)), width, phase: "peak", serial };
    cx?.notify?.();
    this.fadeTimer = cx.timer.after(45, c => {
      if (this.current?.serial !== serial) return;
      if (reduceMotion()) {
        this.close();
        c.notify();
        return;
      }
      this.fadeTimer = null;
      this.current.phase = "fade";
      c.notify();
    });
    this.clearTimer = cx.timer.after(265, c => {
      if (this.current?.serial !== serial) return;
      if (reduceMotion()) {
        this.close();
        c.notify();
        return;
      }
      this.clearTimer = null;
      this.current = null;
      c.notify();
    });
  }

  render(id, look, r) {
    if (reduceMotion()) {
      this.close();
      return null;
    }
    const current = this.current;
    if (!look.sculpted || !current || current.id !== id) return null;
    const peak = current.phase === "peak";
    const width = peak ? 28 : Math.min(current.width, 96);
    const motion = { duration: peak ? 0 : 220, easing: IN };
    return div().id(`${id}-press-light`).absolute().inset_0().rounded(r).overflow_hidden()
      .child(div().id(`${id}-press-light-bloom`).absolute().top(0).bottom(0).rounded_full()
        .bg(look.dark ? "#ffffff24" : "#ffffff66")
        .w(width).left(current.x - width / 2).opacity(peak ? 1 : 0)
        .transition("opacity", motion).transition("width", motion).transition("left", motion));
  }

  close() {
    this.fadeTimer?.cancel();
    this.clearTimer?.cancel();
    this.fadeTimer = this.clearTimer = null;
    this.current = null;
  }
}

export function errorPill(id, message, t, look = glassLook(t), { entering = false } = {}) {
  const { dark, solid, contrast, active } = look;
  const opaque = solid || contrast;
  const bg = dark ? (opaque ? "#3b2022" : "#ff453a24") : (opaque || !active ? "#fff0ef" : "#ff3b3018");
  const el = div().id(id).relative().px(10).py(6).rounded(12).border_1()
    .bg(bg).border_color(dark ? "#ff453a66" : "#ff3b3055")
    .text_size(11).font_medium().text_color(dark ? "#ff8980" : "#b5160e")
    .opacity(entering ? 0 : 1).top(entering && !reduceMotion() ? 6 : 0)
    .transition("opacity", { duration: entering ? 0 : motionTime(130), easing: IN });
  return springMotion(el, "top", { response: 190, damping: 0.80 }, entering).child(message);
}

// Keep content below the perimeter. Native rounded backgrounds follow the corner radius.
export function glassSurface(el, t, r = radius, kind = "fill", contents, frameLook) {
  const look = frameLook ?? glassLook(t), m = glassMaterial(t, look);
  const popover = kind === "popover" || kind === "dialog";
  const surface = paintCurvedDome(el.relative().rounded(r).bg(popover ? m.popover : m[kind]), look, r, "full", kind);
  paintInnerBevel(surface, look, r, "full", kind);
  contents?.(surface);
  return surface.when(popover && look.active, card => kind === "dialog" ? card.shadow_xl() : card.shadow_lg())
    .when(kind === "toolbar" && !look.dark && look.active, card => card.shadow_sm())
    .child(paintHighlight(look, r, "full", true, popover ? m.popoverEdge : null));
}

export class GlassTransition {
  constructor() {
    this.fill = new Crossfade();
    this.highlight = new Crossfade();
    this.currentKey = undefined;
    this.currentLook = null;
    this.previousKey = undefined;
    this.previousLook = null;
  }

  render(id, content, t, r = radius, kind = "fill", part = "full", interactive = false, frameLook, reduced) {
    const look = frameLook ?? glassLook(t);
    const color = glassMaterial(t, look)[kind];
    const fill = value => roundPart(div().size_full().relative(), r, part).bg(value);
    const liveFill = paintCurvedDome(fill(color), look, r, part, kind);
    paintInnerBevel(liveFill, look, r, part, kind);
    if (interactive && look.sculpted) liveFill
      .hover(style => style.bg(blend(look.dark ? "#ffffff0c" : "#ffffff38", color)))
      .active(style => style.bg(blend(look.dark ? "#ffffff18" : "#ffffff60", color)));
    const lookKey = `${+look.active}|${+look.dark}|${+look.contrast}|${+look.solid}|${+look.sculpted}|${look.border ?? ""}`;
    if (this.currentKey !== undefined && this.currentKey !== lookKey) {
      this.previousKey = this.currentKey;
      this.previousLook = this.currentLook;
    }
    this.currentKey = lookKey;
    this.currentLook = look;
    const edge = value => div().size_full().relative().child(paintHighlight(value, r, part));
    const fadeOptions = reduced === undefined ? undefined : { reduced };
    return roundPart(div().relative(), r, part)
      .when(kind === "toolbar" && !look.dark && look.active, card => card.shadow_sm())
      .child(this.fill.render(`${id}-fill`, color, liveFill, fill, fadeOptions).absolute().inset_0())
      .child(content)
      .child(this.highlight.render(`${id}-edge`, lookKey, edge(look),
        value => edge(value === this.previousKey ? this.previousLook : (value === this.currentKey ? this.currentLook : look)),
        fadeOptions).absolute().inset_0());
  }

  clear() {
    this.fill.clear();
    this.highlight.clear();
    this.previousKey = undefined;
    this.previousLook = null;
  }
}

export function glassColor(t) {
  return glassMaterial(t).fill;
}

const SCROLL_EDGE_CAP = 2, SCROLL_EDGE_FADE = 14, SCROLL_HOVER_IDLE_MS = 160;
const bottomEdgePaths = new Map();

function bottomEdgePath(width, radius, start, end) {
  const key = `${width}|${radius}|${start}|${end}`;
  if (bottomEdgePaths.has(key)) return bottomEdgePaths.get(key);
  const inset = y => radius - Math.sqrt(Math.max(0, radius ** 2 - Math.max(0, y) ** 2));
  const left = inset(start), bottom = inset(end), height = end - start;
  const builder = PathBuilder.fill().move_to(left, 0).line_to(width - left, 0);
  if (start < 0) builder.line_to(width, -start);
  const path = builder.arc_to(radius, radius, 0, false, true, width - bottom, height)
    .line_to(bottom, height)
    .arc_to(radius, radius, 0, false, true, left, Math.max(0, -start))
    .close().build();
  if (bottomEdgePaths.size >= 64) bottomEdgePaths.delete(bottomEdgePaths.keys().next().value);
  bottomEdgePaths.set(key, path);
  return path;
}

function scrollEdge(t, edge, width = 0, bottomRadius = 0, frameLook, sideInset = 0) {
  const look = frameLook ?? glassLook(t);
  const color = glassMaterial(t, look).fill;
  const capHeight = look.solid || look.contrast ? SCROLL_EDGE_CAP : 0;
  const cap = capHeight ? color : withAlpha(color, look.dark ? "42" : "5c");
  const height = capHeight + SCROLL_EDGE_FADE;
  if (edge === "top") {
    return div().id("scroll-edge-top").absolute().top(0).left(sideInset).right(sideInset).h(height)
      .when(capHeight > 0, el => el.child(div().absolute().top(0).left(0).right(0).h(capHeight).bg(cap)))
      .child(strip(cachedGradient(180, cap, withAlpha(color, "00"))).top(capHeight).left(0).right(0).h(SCROLL_EDGE_FADE));
  }
  const fade = cachedGradient(0, cap, withAlpha(color, "00"));
  const curve = Math.min(bottomRadius, width / 2);
  const end = Math.max(0, curve - scrollBottomInset);
  const paint = (background, top, size) => {
    const start = end - height + top;
    const stop = start + size;
    // Above the arc the side is straight. Both pieces use the same circle
    // one pixel inside the panel rim, including their shared seam.
    const fill = bottomRadius && stop > 0
      ? window.paint_path(bottomEdgePath(width - 2, curve - 1, start, stop), background).absolute()
      : strip(background);
    return fill.left(0).right(0).top(top).h(size);
  };
  const inset = bottomRadius ? 1 : sideInset;
  return div().id("scroll-edge-bottom").absolute().left(inset).right(inset)
    .h(height).bottom(bottomRadius ? scrollBottomInset : 0)
    .child(paint(fade, 0, SCROLL_EDGE_FADE))
    .when(capHeight > 0, el => el.child(paint(cap, SCROLL_EDGE_FADE, capHeight)));
}

const plausiblePair = (native, inner) => inner > 0 && native >= inner - 1 && native - inner <= 24;

// Native sizes can arrive between row updates or one layout behind them.
class ContentHeights {
  constructor() {
    this.pairs = new Map();
    this.pending = [];
    this.tol = 0.5;
    this.stale = this.staleCenter = this.earlyNative = this.earlyFromLast = null;
  }

  remember(height, inner) {
    this.pairs.set(height, inner);
    if (this.pairs.size > 12) this.pairs.delete(this.pairs.keys().next().value);
  }

  accept(height, inner) {
    // Prior padding gives a center even when the first measurement is rounded.
    if (this.native != null && this.tol > 0.5 && inner !== this.accepted) {
      const expected = height - (this.native - this.accepted);
      if (expected > 0 && Math.abs(inner - expected) <= this.tol) inner = expected;
    }
    this.native = height;
    this.accepted = inner;
    this.bandMin = this.bandMax = this.last;
    this.stale = this.staleCenter = this.earlyNative = this.earlyFromLast = null;
    this.pending.length = 0;
    this.remember(height, inner);
  }

  // A one-pixel step can cross the inferred center when both layouts were rounded.
  withinBand(value) {
    const min = Math.min(this.bandMin, value), max = Math.max(this.bandMax, value);
    if (Math.abs(value - this.last) > this.tol || max - min > 2 * this.tol) return false;
    this.bandMin = min;
    this.bandMax = max;
    return true;
  }

  matches(height, inner, tolerance = Math.max(2, this.tol)) {
    return plausiblePair(height, inner)
      && Math.abs((height - inner) - (this.native - this.accepted)) <= tolerance;
  }

  fitsPriorPadding(height) {
    return plausiblePair(height, this.last)
      && (this.native == null || height - this.last <= this.native - this.accepted + 2);
  }

  reconcileTravel(height) {
    if (this.stale === height && this.fitsPriorPadding(height)) this.accept(height, this.last);
  }

  get useNative() { return !this.stale && !(this.last === 0 && this.earlyNative != null); }

  request(value) {
    if (this.pending.at(-1) !== value) this.pending.push(value);
    if (this.pending.length > 8) this.pending.shift();
  }

  reconcile(height, value, changed) {
    // A padding revision can coincide with a rounded size on either side of the anchor.
    if (!changed && this.matches(height, this.accepted, 2)) return this.accept(height, this.accepted);
    if (this.matches(height, value)) {
      this.accept(height, value);
      return;
    }
    const repeated = this.earlyFromLast != null && Math.abs(value - this.earlyFromLast) <= this.tol;
    if (value > 0 && (!changed || repeated)) return;

    // Only a small padding revision can be attributed to an earlier set of rows.
    const prior = [this.accepted, this.earlyFromLast].find(inner => this.matches(height, inner, 2));
    if (prior != null) {
      this.accept(height, prior);
      this.stale = this.staleCenter = height;
    }
    this.request(value);
  }

  layout(height) {
    if (this.last == null) return;
    // Rounding can straddle a delayed intermediate layout as well as the accepted one.
    if (this.stale != null && (Math.abs(height - this.stale) <= 2 || Math.abs(height - this.native) <= 2
      || (this.staleCenter != null && Math.abs(height - this.staleCenter) <= 2)) && !this.fitsPriorPadding(height)) {
      this.stale = height;
      return;
    }
    const known = this.pairs.get(height);
    if (Math.abs(this.last - known) <= this.tol) return this.accept(height, known);
    if (this.native == null) {
      if (plausiblePair(height, this.last)) return this.accept(height, this.last);
    } else if (this.stale) {
      if (this.matches(height, this.last)) return this.accept(height, this.last);
      const pad = this.native - this.accepted;
      const index = this.pending.findIndex(prev =>
        prev !== this.last && Math.abs(height - (prev + pad)) <= Math.max(2, this.tol));
      if (index >= 0) {
        // Recognize obsolete rows even when the rounded sample cannot form a valid pair.
        const prev = this.pending[index];
        this.staleCenter = prev + pad;
        this.stale = height;
        if (height > pad && plausiblePair(height, prev)) this.remember(height, height - pad);
        this.pending.splice(0, index + 1);
        return;
      }
      // Layout skipped the pending rows. The current rows may report their size again first.
      this.earlyFromLast = this.last;
      this.stale = this.staleCenter = null;
    }
    this.earlyNative = height;
  }
}

export class ScrollEdges {
  constructor({ topInset = 0, bottomInset = 0 } = {}) {
    this.topInset = topInset;
    this.bottomInset = bottomInset;
    this.offset = 0;
    this.viewport = 0;
    this.content = 0;
    this.handleContent = null;
    this.estimate = new ContentHeights();
    this.measurement = new ContentHeights();
    this.width = 0;
    this.lastWheelAt = 0;
  }

  get lastEstimatedContent() { return this.estimate.last; }
  get lastMeasuredContent() { return this.measurement.last; }
  get maximum() { return Math.max(0, this.content - this.viewport); }
  get top() { return this.viewport > 0 && this.offset > this.topInset + 1; }
  get bottom() { return this.viewport > 0 && this.maximum - this.offset > this.bottomInset + 1; }

  updateContent(source, value, tol = 0.5) {
    const native = this.handleContent;
    const anchor = source.accepted ?? source.last;
    const repeated = source.stale === native && Math.abs(value - source.last) <= 0.01;
    source.tol = tol;
    const measured = tol > 0.5 && !source.stale && native != null && native === source.native;
    const changed = measured ? !source.withinBand(value) : anchor != null && Math.abs(value - anchor) > tol;
    source.last = value;
    const known = source.pairs.get(native);
    if (native && source.native == null) {
      if (source.earlyNative === native && value > native + 1) {
        source.earlyNative = null;
        source.stale = source.staleCenter = native;
      } else source.layout(native);
    } else if (native && source.earlyNative === native) {
      source.reconcile(native, value, changed);
    } else if (native && repeated) {
      // A width-only callback supplies no new evidence about the pending height.
      this.content = value;
      this.offset = Math.min(this.offset, this.maximum);
      return;
    } else if (native && !measured && Math.abs(value - known) <= tol) {
      // Keep the original anchor so successive subpixel changes can accumulate.
      if (source.stale || source.native !== native) source.accept(native, known);
    } else if (native && changed) {
      if (source.stale !== native) source.stale = source.staleCenter = native;
      source.request(value);
    }
    this.content = native && source.useNative ? native : value;
    this.offset = Math.min(this.offset, this.maximum);
  }

  nativeContent(height, travel = false) {
    if (height !== this.handleContent) {
      this.handleContent = height;
      this.estimate.layout(height);
      this.measurement.layout(height);
    }
    if (travel) {
      this.estimate.reconcileTravel(height);
      this.measurement.reconcileTravel(height);
    }
    if (this.estimate.useNative && this.measurement.useNative) this.content = height;
  }

  setContent(estimated, handle = null) {
    const native = handle && readScrollMetrics(handle, null);
    if (native?.fromHandle) this.nativeContent(native.content);
    this.updateContent(this.estimate, Math.max(0, Number(estimated) || 0));
  }

  measure(key, height, cx, scale = zoom()) {
    const wasTop = this.top, wasBottom = this.bottom;
    this.lastZoom = scale;
    const measured = Math.max(0, height / scale);
    if (key === "content") this.updateContent(this.measurement, measured, Math.max(0.5, 1 / (scale || 1) + 0.05));
    else this[key] = measured;
    this.offset = Math.min(this.offset, this.maximum);
    if (wasTop !== this.top || wasBottom !== this.bottom) cx.notify();
  }

  measureViewport({ width, height }, cx, bottomInset = 0) {
    const scale = zoom();
    const logical = width === undefined ? this.width : width / scale;
    const changed = logical !== this.width;
    this.width = logical;
    const hadBottom = this.bottom;
    this.measure("viewport", height - bottomInset * scale, cx, scale);
    if (changed && hadBottom && this.bottom) cx.notify();
  }

  setOffset(offset, cx) {
    const wasTop = this.top, wasBottom = this.bottom;
    this.offset = Math.max(0, Math.min(this.maximum, offset));
    if (wasTop !== this.top || wasBottom !== this.bottom) cx?.notify();
  }

  peekHandle(handle) {
    this.syncHandle(readScrollMetrics(handle, null), null, true);
  }

  syncHandle(metrics, cx, peek = false) {
    if (!metrics) return;
    const wasTop = this.top, wasBottom = this.bottom;
    if (Number.isFinite(metrics.viewport) && metrics.viewport > 0) this.viewport = metrics.viewport;
    const { offset, content } = metrics;
    if (Number.isFinite(content) && content > 0) {
      const moved = offset > 0 && this.lastHandleOffset != null && Math.abs(offset - this.lastHandleOffset) > 0.5;
      this.nativeContent(content, moved || (peek && this.maximum <= 0 && content > this.viewport));
    }
    if (Number.isFinite(offset)) {
      this.lastHandleOffset = offset;
      this.offset = Math.max(0, Math.min(this.maximum, offset));
    } else this.offset = Math.min(this.offset, this.maximum);
    if (wasTop === this.top && wasBottom === this.bottom) return false;
    cx?.notify();
    return true;
  }

  wheel(event, cx) {
    const delta = event?.delta?.y;
    if (this.maximum <= 0 || !delta) return false;
    this.lastWheelAt = Date.now();
    this.setOffset(this.offset - delta / (this.lastZoom || 1), cx);
    return true;
  }

  trackWheel(event, cx, view, id, handle, needNotify = false) {
    const wasTop = this.top, wasBottom = this.bottom;
    // Apply the delta before sampling the handle, then coalesce edge, hover and mount paints.
    this.wheel(event, null);
    const tracked = view && trackScrollThumb(view, id, handle, cx, this, "vertical", false, true, event?.delta);
    if (!tracked && (needNotify || wasTop !== this.top || wasBottom !== this.bottom)) cx.notify();
  }

  scrolling(now = Date.now()) { return this.lastWheelAt > 0 && now - this.lastWheelAt < SCROLL_HOVER_IDLE_MS; }

  reveal(top, height, cx) {
    if (top < this.offset) this.setOffset(top, cx);
    else if (top + height > this.offset + this.viewport) this.setOffset(top + height - this.viewport, cx);
  }

  fade(el, t, bottomRadius = 0, scale = zoom(), frameLook, sideInset = 0) {
    this.lastZoom = scale;
    return el.when(Boolean(bottomRadius), root => root.pb(scrollBottomInset))
      .when(this.top, root => root.child(scrollEdge(t, "top", 0, 0, frameLook, sideInset)))
      .when(this.bottom && (!bottomRadius || this.width > 0),
        root => root.child(scrollEdge(t, "bottom", this.width, bottomRadius, frameLook, sideInset)));
  }
}

const luminance = color => colorBytes(color).reduce((result, n, i) => {
  const s = n / 255;
  const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  return result + linear * [0.2126, 0.7152, 0.0722][i];
}, 0);

const avatarMaterials = new Map();

export function avatarMaterial(t, active = false, frameLook) {
  const windowActive = frameLook ? frameLook.active : activeWindow();
  const dark = frameLook ? frameLook.dark : isDark(t);
  const key = JSON.stringify([t.accent, t.chrome, active, windowActive, dark,
    t.surface, t.hover, t.selected, t.raised, t.foreground, t.muted]);
  if (avatarMaterials.has(key)) return avatarMaterials.get(key);
  const avatar = !windowActive ? { fill: t.raised, glyph: t.foreground }
    : active ? activeAvatarMaterial(t, dark, frameLook)
    : { fill: dark ? "#ffffff16" : "#00000010", glyph: t.muted };
  if (avatarMaterials.size >= 32) avatarMaterials.delete(avatarMaterials.keys().next().value);
  avatarMaterials.set(key, avatar);
  return avatar;
}

function activeAvatarMaterial(t, dark, frameLook) {
  const fill = withAlpha(t.accent, dark ? "30" : "22");
  const base = glassMaterial(t, frameLook).fill;
  if (!isHex(base)) return { fill, glyph: t.foreground };
  const lens = blend(spaceLensFill(dark), base);
  const backgrounds = [base, blend(t.hover, base), blend(t.selected, base), lens, blend(domeTints.spaceLens[dark ? 0 : 1], lens)];
  const ink = dark ? "#ffffff" : "#000000";
  for (const backing of [fill, withAlpha(blend(fill, t.surface), "99")]) {
    const levels = backgrounds.map(bg => luminance(blend(backing, bg)));
    for (let step = 0; step <= 20; step++) {
      const glyph = blend(ink, t.accent, step / 20), level = luminance(glyph);
      if (levels.every(bg => (Math.max(level, bg) + 0.05) / (Math.min(level, bg) + 0.05) >= 4.5))
        return { fill: backing, glyph };
    }
  }
  return { fill: blend(fill, t.surface), glyph: ink };
}

export function belowButton(event, rightAligned = false, width = 0) {
  const bounds = event.bounds;
  if (!bounds) return "pointer";
  const scale = zoom();
  return { x: rightAligned ? (bounds.x + bounds.width) / scale - width : bounds.x / scale,
    y: (bounds.y + bounds.height) / scale + 4 };
}

// A hint is a child with its own identity. Removing it on press invalidates
// GPUI's retained tooltip without replacing the control that receives mouse-up.
export class ControlHints {
  constructor() { this.suppressed = new Set(); }

  attach(el, id, label) {
    return el.relative()
      .on_hover((hovered, cx) => {
        if (!hovered && this.suppressed.delete(id)) cx.notify();
      })
      .when(!this.suppressed.has(id), control => control.child(
        div().id(`hint-${id}-${label}`).absolute().inset_0().tooltip(label)));
  }

  press(id, cx) {
    if (this.suppressed.has(id)) return;
    this.suppressed.add(id);
    cx.notify();
  }
}

export function motion(el, property, duration = 150) {
  return el.transition(property, { duration: reduceMotion() ? 0 : duration, easing: "ease-out" });
}

export function focusHalo(el, t, r, { showFocus = true, dark, active, color } = {}) {
  el.rounded(r).border(2).border_color("#00000000");
  if (!showFocus) return el;
  const ring = color ?? t.accent;
  if (dark !== undefined && active !== undefined) {
    return el.focus(!dark && active ? style => style.border_color(ring).shadow_sm() : style => style.border_color(ring));
  }
  return el.focus(style => !isDark(t) && activeWindow() ? style.border_color(ring).shadow_sm() : style.border_color(ring));
}

export function activityIndicator(t, reduced = reduceMotion()) {
  const glyph = svg("mods/echo-icons/ui/spinner.svg").text_color(t.working);
  return reduced ? glyph : glyph.spin(900);
}

const DEVIN_ICON = "mods/echo-agents/devin.svg";
const LEGACY_DEVIN_ICON = "mods/liquid-glass-hig-agents/devin.svg";
const DEVIN_TITLE = /^(?:[^\p{L}\p{N}\p{Ps}\p{Pi}]|\[ [!.] \] )*devin\s*:/iu;

function withBundledProgramIcon(program) {
  return program?.icon === LEGACY_DEVIN_ICON ? { ...program, icon: DEVIN_ICON, tint: true } : program;
}

export function resolveProgram(entry) {
  const base = withBundledProgramIcon(entry?.program ?? null);
  if (base?.key && base.key !== "agent" && base.key !== "program") return base;
  const title = entry?.title ?? "";
  const devin = entry?.app?.toLowerCase() === "devin"
    || entry?.foreground?.name?.toLowerCase() === "devin"
    || (title.length >= 6 && /devin/i.test(title) && DEVIN_TITLE.test(title));
  if (!devin) return base;
  return {
    ...(base ?? {}),
    key: "devin",
    name: "Devin",
    icon: DEVIN_ICON,
    tint: true,
    agent: true,
  };
}

const GENERIC_AGENT_LABELS = new Set(["agent", "program", "shell"]);
const TITLE_PATH = /^[~/]|^[A-Za-z]:\\/;
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isAsciiWord = code => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const stripTitleStatus = value => {
  if (!value) return "";
  if (isAsciiWord(value.charCodeAt(0))) return value.trim();
  return value
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
};
const stripTitleStatusForPath = value => {
  if (!value) return "";
  const first = value.charCodeAt(0);
  if (isAsciiWord(first) || first === 47 || first === 126) return value.trim();
  return value
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}~/]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
};
const labelPrefixPatterns = new Map();
function labelPrefixRegex(label) {
  let pattern = labelPrefixPatterns.get(label);
  if (!pattern) {
    pattern = new RegExp(`^${escapeRegExp(label)}\\s*:\\s*`, "iu");
    if (labelPrefixPatterns.size >= 128) labelPrefixPatterns.delete(labelPrefixPatterns.keys().next().value);
    labelPrefixPatterns.set(label, pattern);
  }
  return pattern;
}

function agentLabels(program, app) {
  const labels = [], seen = new Set();
  for (const candidate of [program?.key, program?.name, app]) {
    if (typeof candidate !== "string") continue;
    const label = candidate.trim(), key = label.toLowerCase();
    if (!label || GENERIC_AGENT_LABELS.has(key) || seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

const cleanTitleCache = new Map();
const pathTitleCache = new Map();
const titleCacheKey = (raw, program, app) => `${raw || ""}\0${program?.key ?? ""}\0${program?.name ?? ""}\0${app ?? ""}`;

export function cleanAgentTitle(raw, program, app) {
  const key = titleCacheKey(raw, program, app);
  if (cleanTitleCache.has(key)) return cleanTitleCache.get(key);
  let text = stripTitleStatus(raw);
  if (text.includes(":")) {
    for (const label of agentLabels(program, app)) {
      const match = text.match(labelPrefixRegex(label));
      if (!match) continue;
      text = stripTitleStatus(text.slice(match[0].length));
      break;
    }
  }
  if (cleanTitleCache.size >= 512) cleanTitleCache.delete(cleanTitleCache.keys().next().value);
  cleanTitleCache.set(key, text);
  return text;
}

// Path detection must happen without cleanAgentTitle's destructive leading-strip:
// a slash or tilde is meaningful at the start of a path, not a status glyph.
export function agentTitleIsPath(raw, program, app) {
  const key = titleCacheKey(raw, program, app);
  if (pathTitleCache.has(key)) return pathTitleCache.get(key);
  let text = stripTitleStatusForPath(raw);
  let result = TITLE_PATH.test(text);
  if (!result && text.includes(":")) {
    for (const label of agentLabels(program, app)) {
      const match = text.match(labelPrefixRegex(label));
      if (match) { result = TITLE_PATH.test(stripTitleStatusForPath(text.slice(match[0].length))); break; }
    }
  }
  if (pathTitleCache.size >= 512) pathTitleCache.delete(pathTitleCache.keys().next().value);
  pathTitleCache.set(key, result);
  return result;
}

export function programGlyph(program, t, size = 14, color = t?.muted, active) {
  program = withBundledProgramIcon(program);
  if (!program?.icon) return null;
  if (program.tint || program.shell) return svg(program.icon).size(size).flex_none().text_color(color);
  return image(program.icon).size(size).flex_none().opacity((active ?? activeWindow()) ? 1 : 0.72);
}

const SHORTCUT_NAMED = { enter: "↩", return: "↩", escape: "⎋", backspace: "⌫", delete: "⌦", space: "Space", tab: "⇥", up: "↑", down: "↓", left: "←", right: "→" };
const SHORTCUT_ORDER = [["ctrl", "⌃"], ["alt", "⌥"], ["shift", "⇧"], ["cmd", "⌘"]];
const shortcutCache = new Map();
export function shortcut(key) {
  if (appWindow()?.platform !== "macos") return key;
  if (shortcutCache.has(key)) return shortcutCache.get(key);
  const parts = key.toLowerCase().split("-");
  const character = key.endsWith("--") ? "-" : parts.at(-1);
  const out = SHORTCUT_ORDER.filter(([modifier]) => parts.includes(modifier)).map(([, glyph]) => glyph).join("")
    + (SHORTCUT_NAMED[character] ?? character.toUpperCase());
  if (shortcutCache.size >= 128) shortcutCache.delete(shortcutCache.keys().next().value);
  shortcutCache.set(key, out);
  return out;
}

export function field(el, t, focused = false, { radius = 10 } = {}) {
  return el.rounded(radius).border(focused ? 1.5 : 1).border_color(focused ? t.accent : t.input ?? t.border)
    .bg(glassMaterial(t).field).text_color(t.foreground).text_size(12)
    .when(focused && !isDark(t) && activeWindow(), control => control.shadow_sm())
    .focus(style => !isDark(t) && activeWindow() ? style.border_color(t.accent).shadow_sm() : style.border_color(t.accent));
}

// Menu selection has one owner. A pointer entry replaces the selection;
// keyboard movement leaves a stationary pointer alone.
export function menuHover(owner, index, hovered, cx, scrollId = null, blocked = null) {
  scrollHover(owner, scrollId, index, (over, c) => {
    if (!over || owner.at === index) return;
    owner.at = index;
    c.notify();
  }, false, () => owner.lastWheelAt || owner.lastMenuWheelAt, blocked)(hovered, cx);
}

export function menuKeys(event, cx, owner, indices, choose, dismiss) {
  const key = event.keystroke ?? event.key;
  if (!["up", "down", "enter", "escape", "cmd-."].includes(key)) return false;
  clearScrollHover(owner);
  cx.stop_propagation();
  if (key === "escape" || key === "cmd-.") dismiss(cx);
  else if (key === "enter") {
    if (!event.is_held && indices.includes(owner.at)) choose(owner.at, cx);
  } else if (indices.length) {
    const current = indices.indexOf(owner.at);
    const next = key === "down" ? current + 1 : current < 0 ? indices.length - 1 : current - 1;
    owner.at = indices[(next + indices.length) % indices.length];
    cx.notify();
  }
  return true;
}

export const newMenuCache = "echo-new-menu.agents";
export const newMenuRowHeight = 30;

export function newMenuAgents(list) {
  return [...list.filter(agent => agent.installed), ...list.filter(agent => !agent.installed).slice(0, 2)];
}

export function newMenuAgentHeight(count) {
  // Cap the scrollable agent list independently of the surrounding controls.
  return Math.min(322, Math.max(1, count) * newMenuRowHeight);
}

export function newMenuHeight(list) {
  return 2 * menuInset + 2 * 9 + 22 + 4 * newMenuRowHeight
    + newMenuAgentHeight(newMenuAgents(list).length);
}
