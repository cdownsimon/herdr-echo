import assert from "node:assert/strict";
import test from "node:test";
import { createHostEnv, find, strings } from "../../../tests/e2e/harness.mjs";

const MOD = "echo-picker";
const SYSTEM = "echo.system";
const MACHINES = "echo.connected-machines";
const tab = (id, name, extra) => ({ id, name, named: true, ...extra });
const workspace = tabs => ({ id: "studio", name: "Studio", active: true, tabs });

async function open(options = {}) {
  const env = createHostEnv({ ...options, sharedInit: { [MACHINES]: [], ...options.sharedInit } });
  const picker = await env.mount(MOD, { overlay: "spotlight" });
  const { view, render, cx } = picker;
  return {
    env, view, render, cx,
    type(text) { view.input.set_value(text); view.input.emit("change"); },
    press(key, extra) { render().handlers.on_key_down({ keystroke: key, ...extra }, cx); },
    click(id) { find(render(), id).handlers.on_click({}, cx); },
  };
}

test("Spotlight uses dialog elevation and paints both scrolling edge fades", async () => {
  const { render, cx } = await open({
    spaces: [workspace(Array.from({ length: 16 }, (_, i) => tab(`t${i}`, `Tab ${i}`)))],
    panes: [],
  });
  const first = render();
  const card = find(first, "picker-card");
  assert.deepEqual(first.styles.p, [24]);
  assert.deepEqual(card.styles.shadow_xl, []);
  assert.equal(card.styles.shadow_lg, undefined);
  assert.equal(find(first, "pk-fade-top"), null);
  assert.equal(find(first, "pk-list").handlers.on_scroll_wheel, undefined, "wheel belongs to full-width viewport");
  find(first, "pk-list-viewport").handlers.on_scroll_wheel({ delta: { y: -70 } }, cx);
  const scrolled = render();
  for (const [edge, angle] of [["top", 180], ["bottom", 0]]) {
    const { background } = find(scrolled, `pk-fade-${edge}`).childrenList[0];
    assert.equal(background.angle, angle);
    assert.match(background.to, /00$/);
  }
});

test("the Spotlight rim and list fit inside a 870 × 560 viewport at 130% zoom", async () => {
  const viewport = { width: 870, height: 560 }, zoom = 1.3;
  const { render } = await open({
    viewport, settings: { zoom },
    spaces: [workspace(Array.from({ length: 16 }, (_, i) => tab(`t${i}`, `Tab ${i}`)))],
  });
  const shell = render(), card = find(shell, "picker-card");
  const list = find(card, "pk-list-viewport"), pad = shell.styles.p[0];
  const search = find(card, "pk-search-bar"), chips = find(card, "pk-scope-chips");
  const row = find(card, "pk-t0"), highlight = find(card, "pk-selection");
  const rim = find(card, "hig-inner-bevel").childrenList[0];
  const clip = find(card, "pk-list-clip");
  assert.deepEqual([card.styles.rounded, rim.styles.rounded, card.styles.pt], [[22], [21], [4]]);
  assert.deepEqual([clip.styles.left, clip.styles.right, clip.styles.overflow_hidden], [[8], [8], []]);
  assert.deepEqual([card.styles.pb, row.styles.rounded, highlight.styles.rounded], [[8], [14], [14]]);
  assert.deepEqual([highlight.styles.left, highlight.styles.right], [[30], [0]]);
  assert.equal(highlight.styles.rounded[0] + card.styles.pb[0], card.styles.rounded[0]);
  const chrome = card.styles.pt[0] + card.styles.pb[0] + 2 * card.styles.gap[0] + search.styles.h[0] + chips.styles.h[0];
  assert.ok(pad > 0 && pad <= 24);
  assert.deepEqual(card.styles.shadow_xl, []);
  assert.ok(list.styles.h[0] >= 96 && list.styles.h[0] < 356);
  assert.ok(chrome + list.styles.h[0] + 2 * pad + shell.styles.top[0] <= 0.8 * (viewport.height / zoom));
});

test("the mounted clear button buds and retracts, with no motion under Reduce Motion", async () => {
  const { env, render, view, type, click, cx } = await open();
  const wrap = () => find(render(), "picker-clear-wrap");
  const assertWrap = (width, opacity, duration) => {
    const el = wrap();
    assert.deepEqual([el.styles.w[0], el.styles.opacity[0]], [width, opacity]);
    assert.deepEqual(el.styles.overflow_hidden, []);
    assert.deepEqual(el.styles.flex_none, []);
    assert.deepEqual([el.transitions.width.duration, el.transitions.opacity.duration], [duration, duration]);
    assert.ok(find(el, "picker-clear"));
  };
  const bar = find(render(), "pk-search-bar");
  const trailing = find(bar, "pk-search-trailing");
  assert.equal(bar.childrenList.at(-2).elementId, "pk-input-wrap");
  assert.equal(bar.childrenList.at(-2).childrenList[0].kind, "input");
  assert.equal(bar.childrenList.at(-1), trailing);
  assert.equal(trailing.styles.gap, undefined);
  assert.deepEqual(trailing.childrenList.map(el => el.elementId), ["picker-clear-wrap", "picker-esc"]);
  assert.deepEqual(find(trailing, "picker-clear").styles.mr, [8]);
  assertWrap(0, 0, 150);
  const notifies = cx.notifies;
  click("picker-clear");
  assert.equal(cx.notifies, notifies);
  type("term");
  assertWrap(30, 1, 150);
  click("picker-clear");
  assert.equal(view.input.value(), "");
  assertWrap(0, 0, 150);
  env.store.set(SYSTEM, { reduceMotion: true });
  type(">");
  assertWrap(30, 1, 0);
  click("picker-clear");
  assert.equal(view.mode, "search");
  assertWrap(0, 0, 0);
});

test("scope chips expose focus and selected state and support keyboard navigation", async () => {
  const { env, render, view, press, cx } = await open();
  const chip = scope => find(render(), `pk-scope-${scope}`);
  const scopes = ["all", "tabs", "agents", "commands"];
  const handles = scopes.map(scope => chip(scope).styles.track_focus[0]);
  assert.equal(new Set(handles).size, 4);
  for (const scope of scopes) {
    assert.deepEqual(chip(scope).styles.tab_stop, [true]);
    assert.deepEqual(chip(scope).styles.aria_selected, [scope === "all"]);
    assert.equal(typeof chip(scope).styles.focus[0], "function");
  }
  const key = (scope, keystroke, extra) => chip(scope).handlers.on_key_down({ keystroke, ...extra }, cx);
  press("tab", { is_held: true });
  assert.equal(handles[0].focusCalls, 0);
  press("tab");
  assert.equal(handles[0].focusCalls, 1);
  key("all", "left");
  assert.equal(handles[3].focusCalls, 1);
  key("commands", "right");
  assert.equal(handles[0].focusCalls, 2);
  key("all", "right");
  assert.equal(handles[1].focusCalls, 1);
  const foci = view.input.focusCalls;
  key("tabs", "enter");
  assert.equal(view.scopeFilter, "tabs");
  assert.deepEqual(chip("tabs").styles.aria_selected, [true]);
  assert.equal(view.input.focusCalls, foci + 1);
  press("tab");
  assert.equal(handles[1].focusCalls, 2);
  key("tabs", "right");
  assert.equal(handles[2].focusCalls, 1);
  key("agents", "space");
  assert.equal(view.scopeFilter, "agents");
  key("agents", "down");
  key("agents", "shift-tab");
  assert.equal(view.input.focusCalls, foci + 4);
  key("commands", "enter");
  assert.equal(view.mode, "commands");
  assert.deepEqual(chip("commands").styles.aria_selected, [true]);
  key("commands", "cmd-.");
  assert.deepEqual(env.closedOverlays, ["spotlight"]);
  view.close();
  assert.ok(handles.every(handle => handle.released));
});

test("scope chips filter search, restore All, and retain command prefix navigation", async () => {
  const { env, view, render, click, type, press, cx } = await open({
    spaces: [
      workspace([tab("shell", "Shell", { active: true }), tab("agent", "Build Agent"),
        tab("program", "Program"), tab("status", "Status", { status: "done" })]),
      { id: "quiet", name: "Quiet", tabs: [tab("notes", "Notes")] },
    ],
    agents: [{ tab: "agent", address: "lead" }],
    panes: [{ tab: "shell", terminal: "shell-term" },
      { tab: "program", program: { key: "claude", name: "Claude Code", agent: true } }],
    terminals: [{ address: "worker", parent: "shell-term", state: "live", name: "Worker" }],
  });
  const chips = () => find(render(), "pk-scope-chips");
  const results = () => Array.from(view.rows(), row => row.ctx?.id ?? row.sub?.address ?? row.w?.id ?? row.kind);
  const active = scope => find(chips(), `pk-scope-${scope}`).styles.text_color[0];
  const initial = results();
  assert.ok(initial.includes("worker") && initial.includes("earlier") && initial.includes("new"));
  const card = find(render(), "picker-card");
  assert.equal(card.childrenList.findIndex(el => el.elementId === "pk-scope-chips"),
    card.childrenList.findIndex(el => el.elementId === "pk-search-bar") + 1);
  assert.deepEqual(chips().styles.h, [28]);
  for (const scope of ["all", "tabs", "agents", "commands"]) {
    const { styles } = find(chips(), `pk-scope-${scope}`);
    assert.deepEqual([styles.h, styles.px, styles.rounded, styles.text_size], [[22], [9], [11], [11]]);
  }
  const foci = view.input.focusCalls;
  click("pk-scope-tabs");
  assert.deepEqual(results(), ["studio", "shell", "agent", "program", "status", "quiet", "notes"]);
  assert.equal(active("tabs"), env.colors.accent);
  assert.equal(view.input.focusCalls, foci + 1);
  click("pk-scope-agents");
  assert.deepEqual(results(), ["studio", "worker", "agent", "program", "status"]);
  assert.equal(active("agents"), env.colors.accent);
  type("worker");
  assert.deepEqual(results(), ["studio", "worker"]);
  click("pk-scope-tabs");
  assert.deepEqual(results(), []);
  assert.equal(view.filter, "worker");
  click("pk-scope-all");
  type("");
  assert.deepEqual(results(), initial);

  click("pk-scope-commands");
  assert.equal(view.mode, "commands");
  assert.equal(active("commands"), env.colors.accent);
  press("backspace");
  await env.advanceTimers(40);
  assert.equal(view.mode, "search");
  assert.equal(view.scopeFilter, "all");
  type(">");
  assert.equal(view.mode, "commands");
  assert.equal(view.prefix, ">");
  click("pk-scope-agents");
  assert.equal(view.mode, "search");
  assert.equal(view.scopeFilter, "agents");
  type("?");
  assert.equal(view.mode, "keybinds");
  assert.equal(chips(), null);
  type("");
  assert.equal(view.scopeFilter, "all");
  view.switchMode("layouts", cx);
  assert.equal(chips(), null);
});

test("inline ghost completion mirrors the input and keeps a standalone Tab badge", async () => {
  const { env, render, view, cx, type, press } = await open({
    spaces: [workspace([tab("notes", "Build Notes", { active: true }), tab("release", "Build Release | Studio")])],
    panes: [],
  });
  type("bUiLd");
  press("down");
  const bar = find(render(), "pk-search-bar");
  const wrap = find(bar, "pk-input-wrap");
  const inline = find(wrap, "pk-ghost-inline"), hint = find(bar, "pk-ghost-hint");
  const [mirror, suffix] = inline.childrenList;
  assert.deepEqual(wrap.childrenList.map(el => el.kind), [inline.kind, "input"]);
  assert.deepEqual([inline.styles.absolute, inline.styles.inset_0, inline.styles.whitespace_nowrap], [[], [], []]);
  assert.deepEqual([wrap.childrenList[1].styles.text_size, inline.styles.text_size], [[14], [14]]);
  assert.deepEqual([strings(mirror), mirror.styles.opacity, mirror.styles.flex_none], ["bUiLd", [0], []]);
  assert.deepEqual([strings(suffix), suffix.styles.text_color, suffix.styles.opacity, suffix.styles.truncate],
    [" Release", [env.colors.dim], [0.62], []]);
  assert.equal(strings(hint), "Tab");
  assert.deepEqual([hint.styles.text_color, hint.styles.border_1], [[env.colors.accent], []]);
  assert.deepEqual(bar.childrenList.slice(-3).map(el => el.elementId), ["pk-input-wrap", "pk-ghost-hint", "pk-search-trailing"]);
  press("tab", { is_held: true });
  assert.equal(view.input.value(), "bUiLd");
  const stopped = cx.stopped;
  press("tab");
  assert.equal(view.input.value(), "Build Release");
  assert.equal(view.filter, "Build Release");
  assert.deepEqual(view.input.selected_range(), { start: 13, end: 13 });
  assert.equal(cx.stopped, stopped + 1);
  assert.equal(find(render(), "pk-ghost-hint"), null);
  assert.equal(find(render(), "pk-ghost-inline"), null);

  type(">close sp");
  assert.equal(strings(find(render(), "pk-ghost-inline").childrenList[0]), ">close sp");
  view.input.set_selected_range({ start: 2, end: 2 });
  press("right");
  assert.equal(view.input.value(), ">close sp");
  view.input.set_selected_range({ start: 9, end: 9 });
  press("right");
  assert.equal(view.input.value(), ">Close space");
  assert.equal(view.filter, "Close space");
  assert.deepEqual(view.input.selected_range(), { start: 12, end: 12 });
});

test("a query longer than 36 characters uses the trailing suffix and accepts Tab", async () => {
  const query = "x".repeat(36);
  const { render, type, press, view } = await open({
    spaces: [workspace([tab("notes", query + "yz", { active: true })])],
  });
  type(query);
  assert.equal(strings(find(render(), "pk-ghost-inline").childrenList[1]), "yz");
  assert.equal(strings(find(render(), "pk-ghost-hint")), "Tab");
  type(query + "y");
  assert.equal(find(render(), "pk-ghost-inline"), null);
  const hint = find(render(), "pk-ghost-hint");
  assert.equal(strings(hint), "…z Tab");
  assert.deepEqual(hint.styles.max_w, [180]);
  press("tab");
  assert.equal(view.input.value(), query + "yz");
});

test("ghost completion maps Unicode case expansions back to the original title", async () => {
  const { render, type, press, view } = await open({
    spaces: [workspace([tab("notes", "İstanbul Notes", { active: true })])],
    panes: [],
  });
  type("i");
  assert.equal(find(render(), "pk-ghost-hint"), null, "a query ending inside the expansion has no suffix");
  type("i\u0307s");
  assert.equal(strings(find(render(), "pk-ghost-inline").childrenList[1]), "tanbul Notes");
  press("tab");
  assert.equal(view.input.value(), "İstanbul Notes");
});

test("Picker opens compact confirmations and keeps rename widths", async () => {
  const { env, press } = await open({ spaces: [workspace([tab("shell", "Shell", { active: true })])] });
  press("ctrl-d");
  assert.equal(env.overlays[0].width, 420);
  assert.equal(env.overlays[0].props.role, "confirm-close");
  for (const [role, width] of [["confirm-close-space", 420], ["rename-space", 484], ["rename-tab", 484]]) {
    const { env, view, cx } = await open({ spaces: [workspace([tab("shell", "Shell", { active: true })])] });
    view.go({ kind: "action", command: `echo-tabs.${role}` }, cx);
    assert.equal(env.overlays[0].props.role, role);
    assert.equal(env.overlays[0].width, width);
  }
});

test("Spotlight clamps shell width at 790x560 @ 130%, handles Tab action cleanly, and guards focusRetry", async () => {
  const { env, render, view, cx, type } = await open({
    settings: { zoom: 1.3 },
    viewport: { width: 790, height: 560 },
    spaces: [workspace([tab("i", "İstanbul Notes", { active: true })])],
    panes: [],
  });
  const root = render();
  assert.deepEqual(root.styles.w, [583]);
  assert.deepEqual(root.styles.p, [0]);
  assert.deepEqual(root.styles.key_context, ["EchoPicker"]);
  const tabAction = root.calls.find(c => c[0] === "on_action" && c[1] === "echo-picker.tab");
  assert.ok(tabAction);

  type("i\u0307s");
  render().calls.find(c => c[0] === "on_action" && c[1] === "echo-picker.tab")[2]({}, cx);
  assert.equal(view.input.value(), "İstanbul Notes");

  type("");
  view.focusSearch(cx);
  const beforeFoci = view.input.focusCalls;
  render().calls.find(c => c[0] === "on_action" && c[1] === "echo-picker.tab")[2]({}, cx);
  assert.equal(view.scopeFocus[0].is_focused(), true);
  await env.advanceTimers(650);
  assert.equal(view.input.focusCalls, beforeFoci, "600ms focusRetry must not steal focus from a focused scope chip");
});
