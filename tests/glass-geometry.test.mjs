import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { blend, createHostEnv, find as findHost, flushMicrotasks, loadThemeJson, mountHigUi } from "./e2e/harness.mjs";
import { element, find, fixture, plain } from "../mods/echo-chrome/tests/fixture.mjs";

test("gradients opt into OKLab and preserve backgrounds without color-space support", async () => {
  const calls = [], converted = {};
  let background = { color_space(space) { calls.push([this, space]); return converted; } };
  const { helpers: { gradient } } = await fixture({ linearGradient: (...args) => {
    calls.push(args);
    return background;
  } });
  const args = [180, "#ff0000", "#0000ff"];
  assert.equal(gradient(...args), converted);
  assert.deepEqual(calls, [args, [background, "oklab"]]);
  for (const fallback of [args, { angle: 180 }]) {
    background = fallback;
    assert.equal(gradient(...args), fallback);
  }
});

test("all top domes meet at the tangent points and share one gradient across all three pieces", async () => {
  const ui = await fixture();
  const { glassLook, palette, glassSurface, GlassTransition, crystalPill, spaceLens, attentionGlass } = ui.helpers;
  const cached = new Map();
  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const t = palette();
    const transition = new GlassTransition().render("cap", element(), t, 18, "fill", "top");
    for (const [surface, r, tint, bordered] of [
      [find(transition, "cap-fill-live"), 18, dark ? "#ffffff0e" : "#ffffff42", false],
      [glassSurface(element(), t, 18, "popover"), 18, dark ? "#ffffff0e" : "#ffffff42", false],
      [glassSurface(element().size(30), t, 15, "toolbar"), 15, dark ? "#ffffff10" : "#ffffff52", false],
      [crystalPill(element().absolute(), t, 14), 14, dark ? "#ffffff18" : "#ffffff66", true],
      [spaceLens(element().absolute(), glassLook(t)), 8, dark ? "#ffffff0f" : "#ffffff42", true],
      [attentionGlass(element(), t), 12, dark ? "#d4b88210" : "#ffffff2c", true],
    ]) {
      const dome = surface.childrenList[0], ir = r - 1;
      assert.deepEqual(dome.styles.inset, [bordered ? -1 : 0]);
      assert.equal(dome.childrenList.length, 3);
      const [left, middle, right] = dome.childrenList;
      for (const piece of dome.childrenList) {
        assert.deepEqual(piece.styles.absolute, []);
        assert.deepEqual(piece.styles.top, [1]);
        assert.equal(piece.path.kind, "fill");
        assert.equal(piece.gradient, middle.gradient);
      }
      assert.deepEqual(middle.gradient, [180, tint, tint.slice(0, 7) + "00"]);
      assert.deepEqual([left.styles.left, left.styles.size, right.styles.right, right.styles.size], [[1], [ir], [1], [ir]]);
      assert.deepEqual([middle.styles.left, middle.styles.right, middle.styles.h], [[r], [r], [ir]]);
      assert.equal(middle.path.commands[0][0], "add_polygon");
      assert.deepEqual(left.path.commands, [
        ["move_to", 0, ir], ["arc_to", ir, ir, 0, false, true, ir, 0], ["line_to", ir, ir], ["close"],
      ]);
      assert.deepEqual(right.path.commands, [
        ["move_to", 0, 0], ["arc_to", ir, ir, 0, false, true, ir, ir], ["line_to", 0, ir], ["close"],
      ]);
      if (cached.has(ir)) {
        assert.equal(left.path, cached.get(ir)[0]);
        assert.equal(right.path, cached.get(ir)[1]);
      } else cached.set(ir, [left.path, right.path]);
    }
  }
});

test("joined bottom panels, small corners, inactive windows and accessibility modes omit the dome", async () => {
  const ui = await fixture();
  const { palette, GlassTransition } = ui.helpers;
  const draw = (r, part) => find(new GlassTransition().render("panel", element(), palette(), r, "fill", part), "panel-fill-live");
  assert.equal(draw(18, "bottom").childrenList.length, 0);
  assert.equal(draw(3, "full").childrenList.length, 0);
  assert.equal(draw(4, "full").childrenList.length, 1);
  ui.windowActive = false;
  assert.equal(draw(18, "top").childrenList.length, 0);
  ui.windowActive = true;
  for (const setting of ["reduceTransparency", "increaseContrast"]) {
    ui.data.set(ui.systemKey, { [setting]: true });
    assert.equal(draw(18, "full").childrenList.length, 0);
  }
});

test("full sculpted surfaces paint an inset bevel ring and seamless 3-piece bottom sheen after the dome", async () => {
  const ui = await fixture(), { palette, glassSurface, crystalPill, GlassTransition } = ui.helpers;
  const toolbar = (r, part) => find(
    new GlassTransition().render("bar", element(), palette(), r, "toolbar", part), "bar-fill-live");
  const cached = new Map();
  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const t = palette();
    for (const [surface, radius, outerInset] of [
      [crystalPill(element(), t, 6), 6, -1],
      [glassSurface(element(), t, 18, "fill"), 18, 0],
      [glassSurface(element(), t, 18, "popover"), 18, 0],
      [glassSurface(element(), t, 18, "dialog"), 18, 0],
      [glassSurface(element(), t, 12, "toolbar"), 12, 0],
      [toolbar(15, "full"), 15, 0],
    ]) {
      const [dome, bevel] = surface.childrenList, ir = radius - 1;
      assert.equal(dome.childrenList.length, 3);
      assert.equal(bevel.id, "hig-inner-bevel");
      assert.deepEqual(bevel.styles, { absolute: [], inset: [outerInset] });
      assert.deepEqual(bevel.handlers, {});
      assert.equal(bevel.childrenList.length, 4);
      const [ring, left, middle, right] = bevel.childrenList;
      assert.deepEqual(ring.styles, {
        absolute: [], inset: [1], rounded: [ir], border_1: [],
        border_color: [dark ? "#00000024" : "#0000000e"],
      });
      for (const piece of [left, middle, right]) {
        assert.deepEqual(piece.styles.absolute, []);
        assert.deepEqual(piece.styles.bottom, [1]);
        assert.equal(piece.path.kind, "fill");
        assert.equal(piece.gradient, middle.gradient);
      }
      assert.deepEqual(middle.gradient, dark ? [0, "#b4d4ff0e", "#b4d4ff00"] : [0, "#ffffff38", "#ffffff00"]);
      assert.deepEqual([left.styles.left, left.styles.size, right.styles.right, right.styles.size], [[1], [ir], [1], [ir]]);
      assert.deepEqual([middle.styles.left, middle.styles.right, middle.styles.h], [[radius], [radius], [ir]]);
      assert.deepEqual(left.path.commands, [
        ["move_to", 0, 0], ["line_to", ir, 0], ["line_to", ir, ir], ["arc_to", ir, ir, 0, false, true, 0, 0], ["close"],
      ]);
      assert.deepEqual(right.path.commands, [
        ["move_to", 0, 0], ["line_to", ir, 0], ["arc_to", ir, ir, 0, false, true, 0, ir], ["close"],
      ]);
      if (cached.has(ir)) {
        assert.equal(left.path, cached.get(ir)[0]);
        assert.equal(right.path, cached.get(ir)[1]);
      } else cached.set(ir, [left.path, right.path]);
    }
  }
  const t = palette();
  const bevel = surface => find(surface, "hig-inner-bevel");
  for (const surface of [crystalPill(element(), t, 5),
    toolbar(5, "full"), toolbar(18, "top"), toolbar(18, "bottom")]) assert.equal(bevel(surface), undefined);
  for (const mode of ["inactive", "increaseContrast", "reduceTransparency"]) {
    ui.windowActive = mode !== "inactive";
    ui.data.set(ui.systemKey, { [mode]: true });
    assert.equal(bevel(crystalPill(element(), t, 14)), undefined);
    assert.equal(bevel(toolbar(15, "full")), undefined);
  }
});

test("dialogs share popover material and use the highest active elevation tier", async () => {
  const ui = await fixture(), { palette, glassSurface, glassMaterial } = ui.helpers;
  for (const dark of [true, false]) for (const active of [true, false]) {
    ui.look.dark = dark;
    ui.windowActive = active;
    const t = palette(), m = glassMaterial(t);
    const dialog = glassSurface(element(), t, 18, "dialog");
    const popover = glassSurface(element(), t, 18, "popover");
    const toolbar = glassSurface(element(), t, 18, "toolbar");
    assert.deepEqual(dialog.styles.bg, [m.popover]);
    assert.deepEqual(dialog.childrenList.at(-1).childrenList[0]?.styles.border_color, active ? [m.popoverEdge] : undefined);
    assert.deepEqual(dialog.childrenList[0].childrenList[1]?.gradient,
      active ? [180, dark ? "#ffffff0e" : "#ffffff42", "#ffffff00"] : undefined);
    assert.deepEqual(dialog.styles.shadow_xl, active ? [] : undefined);
    assert.equal(dialog.styles.shadow_lg, undefined);
    assert.deepEqual(popover.styles.shadow_lg, active ? [] : undefined);
    assert.deepEqual(toolbar.styles.shadow_sm, active && !dark ? [] : undefined);
  }
});

test("active crystal pills elevate in both appearances and animate a separate landing rim", async () => {
  const ui = await fixture(), { palette, crystalPill, glassMaterial } = ui.helpers;
  const rim = "crystal-pill-boost";
  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const t = palette(), m = glassMaterial(t);
    const pill = (options) => crystalPill(element(), t, 14, options);
    assert.deepEqual(pill().styles.shadow_sm, []);
    const elevated = pill({ elevated: true });
    assert.deepEqual(elevated.styles.shadow_md, []);
    assert.equal(elevated.styles.shadow_sm, undefined);
    for (const boosted of [true, false]) {
      const surface = pill({ boosted });
      const flash = find(surface, rim);
      assert.equal(surface.childrenList[1].id, "hig-inner-bevel");
      assert.deepEqual(surface.childrenList[2].styles.inset, [-1]);
      assert.equal(surface.childrenList[2].childrenList.length, 4, "specular edge catches");
      assert.equal(surface.childrenList[3], flash);
      assert.deepEqual(surface.styles.border_color, [m.pillActiveEdge]);
      assert.deepEqual(flash.styles.inset, [-1]);
      assert.deepEqual(flash.styles.rounded, [14]);
      assert.deepEqual(flash.styles.border_1, []);
      assert.deepEqual(flash.styles.border_color, [dark ? "#ffffff66" : "#ffffff"]);
      assert.deepEqual(flash.styles.opacity, [boosted ? 1 : 0]);
      assert.deepEqual(plain(flash.transitions.opacity), { duration: boosted ? 0 : 240, easing: "ease-out" });
    }
    const custom = pill({ boostId: "own-rim" });
    assert.ok(find(custom, "own-rim"));
    assert.equal(find(custom, rim), undefined);
    ui.data.set(ui.systemKey, { reduceMotion: true });
    assert.equal(find(pill(), rim).transitions.opacity.duration, 0);
    ui.data.set(ui.systemKey, { increaseContrast: true });
    const contrast = pill({ boosted: true });
    assert.equal(find(contrast, rim), undefined);
    assert.deepEqual(contrast.styles.border_color, [glassMaterial(t).pillActiveEdge]);
    ui.data.delete(ui.systemKey);
    ui.windowActive = false;
    for (const elevated of [true, false]) {
      const inactive = pill({ elevated, boosted: true });
      assert.equal(inactive.styles.shadow_sm, undefined);
      assert.equal(inactive.styles.shadow_md, undefined);
      assert.equal(find(inactive, rim), undefined);
    }
    ui.windowActive = true;
  }
});

test("press light clamps the origin, blooms at 45 ms and clears at 265 ms", async () => {
  const { env, inst: { cx }, higUi: { PressLight, glassLook, palette, systemKey } } = await mountHigUi();
  const light = new PressLight(), look = glassLook(palette());
  const draw = () => light.render("target", look, 12);
  for (const [x, width] of [[NaN, 120], [Infinity, 120], [30, 0], [30, -1]]) light.trigger("target", x, width, cx);
  assert.equal(draw(), null);
  assert.equal(cx.notifies, 0);
  assert.deepEqual(env.activeTimers(), []);

  light.trigger("target", 160, 120, cx);
  assert.equal(cx.notifies, 1);
  assert.equal(light.current.x, 120);
  assert.equal(light.current.phase, "peak");
  assert.equal(light.render("other", look, 12), null);
  assert.equal(light.render("target", { ...look, sculpted: false }, 12), null);
  const peak = draw(), [bloom] = peak.childrenList;
  assert.equal(peak.elementId, "target-press-light");
  assert.deepEqual([peak.styles.absolute, peak.styles.inset_0, peak.styles.rounded, peak.styles.overflow_hidden],
    [[], [], [12], []]);
  assert.equal(bloom.elementId, "target-press-light-bloom");
  assert.deepEqual([bloom.styles.w, bloom.styles.left, bloom.styles.opacity, bloom.styles.bg],
    [[28], [106], [1], ["#ffffff24"]]);
  assert.ok(Object.values(bloom.transitions).every(policy => policy.duration === 0));
  await env.advanceTimers(44);
  assert.equal(light.current.phase, "peak");
  await env.advanceTimers(1);
  const [fade] = light.render("target", { ...look, dark: false }, 12).childrenList;
  assert.equal(light.current.phase, "fade");
  assert.deepEqual([fade.styles.w, fade.styles.left, fade.styles.opacity, fade.styles.bg],
    [[96], [72], [0], ["#ffffff66"]]);
  for (const property of ["opacity", "width", "left"]) {
    assert.deepEqual(plain(fade.transitions[property]), { duration: 220, easing: "ease-out" });
  }
  await env.advanceTimers(219);
  assert.ok(draw());
  await env.advanceTimers(1);
  assert.equal(draw(), null);
  assert.equal(cx.notifies, 3);

  light.trigger("target", 16, 60, cx);
  const stale = env.activeTimers();
  light.trigger("target", -2, 40, cx);
  assert.equal(light.current.x, 0);
  for (const timer of stale) {
    assert.equal(timer.cancelled, true);
    timer.cb(cx);
  }
  assert.equal(light.current.phase, "peak");
  await env.advanceTimers(45);
  assert.deepEqual(draw().childrenList[0].styles.w, [40]);
  light.trigger("target", 20, 40, cx);
  const pending = env.activeTimers();
  light.close();
  assert.equal(pending.length, 2);
  for (const timer of pending) {
    assert.equal(timer.cancelled, true);
    timer.cb(cx);
  }
  env.store.set(systemKey, { reduceMotion: true });
  light.trigger("target", 20, 40, cx);
  assert.equal(light.current, null);
  assert.deepEqual(env.activeTimers(), []);
});

test("disclosure seeds its opening spring, delays content and fades it before the exit collapses", async () => {
  const ui = await fixture(), { Disclosure, EXIT_MS } = ui.helpers;
  const disclosure = new Disclosure();
  const draw = (height, scope = "same", immediate = false) => disclosure.render("disc", height, element, scope, immediate);
  const content = frame => find(frame, "disc-content");
  const primePhase = frame => {
    frame.childrenList.at(-1).handlers.on_size_change({}, ui.cx);
    ui.timers.at(-1).cb(ui.cx);
  };
  assert.equal(content(draw(0)), undefined);
  const seed = draw(80);
  assert.deepEqual(seed.styles.h, [0]);
  assert.equal(seed.transitions.height.duration, 0);
  assert.equal(seed.springs.height.response, 0);
  assert.deepEqual(content(seed).styles.opacity, [0]);
  assert.deepEqual(plain(content(seed).transitions.opacity), { duration: 0, delay: 0, easing: "ease-out" });
  primePhase(seed);

  const open = draw(80);
  assert.deepEqual(open.styles.h, [80]);
  assert.deepEqual(plain(open.springs.height), { response: 220, damping: 0.94 });
  assert.deepEqual(content(open).styles.opacity, [1]);
  assert.deepEqual(plain(content(open).transitions.opacity), { duration: 140, delay: 45, easing: "ease-out" });
  for (const snap of [draw(100, "same", true), draw(90, "different")]) {
    assert.equal(snap.transitions.height.duration, 0);
    assert.deepEqual(plain(content(snap).transitions.opacity), { duration: 0, delay: 0, easing: "ease-out" });
  }

  const closing = draw(0, "different");
  assert.deepEqual(closing.styles.h, [0]);
  assert.deepEqual(plain(closing.transitions.height), { duration: EXIT_MS, easing: "ease-in" });
  assert.deepEqual(content(closing).styles.opacity, [0]);
  assert.deepEqual(plain(content(closing).transitions.opacity), { duration: 70, easing: "ease-in" });
  primePhase(closing);
  const exit = ui.timers.at(-1);
  assert.equal(exit.ms, EXIT_MS);
  exit.cb(ui.cx);
  assert.equal(content(draw(0, "different")), undefined);

  ui.data.set(ui.systemKey, { reduceMotion: true });
  primePhase(draw(80, "different"));
  const reduced = draw(80, "different");
  assert.deepEqual(reduced.springs, {});
  assert.equal(reduced.transitions.height.duration, 0);
  assert.deepEqual(plain(content(reduced).transitions.opacity), { duration: 100, delay: 0, easing: "ease-out" });
  const instantExit = draw(0, "different", true);
  assert.equal(instantExit.transitions.height.duration, 0);
  assert.equal(content(instantExit).transitions.opacity.duration, 0);
  primePhase(instantExit);
  const pending = ui.timers.at(-1);
  disclosure.close();
  assert.equal(pending.cancelled, true);
  pending.cb(ui.cx);
  assert.equal(disclosure.mounted, true);
});

test("menu rows seed silently, stagger through the sixth row and exit without delay", async () => {
  const ui = await fixture(), { menuRowArrival } = ui.helpers;
  const draw = (index, options) => menuRowArrival(element(), index, options);
  const entered = (index, opacityDuration, topDuration, delay) => {
    const row = draw(index);
    assert.deepEqual([row.styles.relative, row.styles.opacity, row.styles.top], [[], [1], [0]]);
    assert.deepEqual(plain(row.transitions), {
      opacity: { duration: opacityDuration, delay, easing: "ease-out" },
      top: { duration: topDuration, delay, easing: "ease-out" },
    });
  };
  for (const [index, delay] of [[-1, 0], [0, 0], [3, 42], [5, 70], [12, 70]]) entered(index, 130, 130, delay);
  const seed = draw(3, { entering: true });
  assert.deepEqual([seed.styles.opacity, seed.styles.top], [[0], [4]]);
  assert.deepEqual(plain(seed.transitions), {
    opacity: { duration: 0, easing: "ease-out" }, top: { duration: 0, easing: "ease-out" },
  });
  ui.data.set(ui.systemKey, { reduceMotion: true });
  entered(3, 100, 0, 0);
  assert.deepEqual(draw(3, { entering: true }).styles.top, [0]);
  assert.deepEqual(draw(3, { entering: true, reduced: false }).styles.top, [4]);
  const exit = draw(12, { entering: true, exiting: true });
  assert.deepEqual(exit.styles.opacity, [0]);
  assert.deepEqual(plain(exit.transitions), { opacity: { duration: 70, easing: "ease-in" } });
});

test("input shake steps every 40 ms, cancels on repeat or close and respects Reduce Motion", async () => {
  const { env, inst: { cx }, higUi: { InputShake, systemKey } } = await mountHigUi();
  const shake = new InputShake();
  shake.trigger(cx);
  await env.advanceTimers(39);
  assert.equal(shake.offset, 0);
  await env.advanceTimers(1);
  for (const [index, offset] of [-3.5, 3.5, -2.5, 2.5, 0].entries()) {
    const input = {}, wrapper = shake.wrap("field", input);
    assert.equal(wrapper.elementId, "field");
    assert.deepEqual([wrapper.styles.relative, wrapper.styles.left], [[], [offset]]);
    assert.equal(wrapper.childrenList[0], input);
    assert.deepEqual(plain(wrapper.transitions.left), { duration: 38, easing: "linear" });
    assert.equal(cx.notifies, index + 1);
    if (index < 4) await env.advanceTimers(40);
  }
  assert.deepEqual(env.activeTimers(), []);

  shake.trigger(cx);
  await env.advanceTimers(40);
  const [stale] = env.activeTimers();
  shake.trigger(cx);
  assert.equal(stale.cancelled, true);
  stale.cb(cx);
  assert.equal(shake.offset, 0);
  await env.advanceTimers(40);
  const [pending] = env.activeTimers();
  shake.close();
  assert.equal(pending.cancelled, true);
  pending.cb(cx);
  assert.equal(shake.offset, 0);

  shake.trigger(cx);
  await env.advanceTimers(40);
  env.store.set(systemKey, { reduceMotion: true });
  shake.trigger(cx);
  assert.equal(shake.offset, 0);
  assert.deepEqual(env.activeTimers(), []);
  assert.equal(shake.wrap("field", {}).transitions.left.duration, 0);
});

test("enabling Reduce Motion stops the bloom and shake before their next frame", async () => {
  const { env, inst: { cx }, higUi: { InputShake, PressLight, glassLook, palette, systemKey } } = await mountHigUi();
  const shake = new InputShake(), light = new PressLight(), look = glassLook(palette());
  const draw = () => light.render("target", look, 12);
  const assertStopped = () => {
    assert.equal(draw(), null);
    const wrapper = shake.wrap("field", {});
    assert.deepEqual(wrapper.styles.left, [0]);
    assert.equal(wrapper.transitions.left.duration, 0);
    assert.deepEqual(env.activeTimers(), []);
  };
  for (const wait of [0, 5, 225]) {
    env.store.delete(systemKey);
    light.trigger("target", 16, 60, cx);
    shake.trigger(cx);
    await env.advanceTimers(40);
    assert.ok(draw());
    assert.equal(shake.offset, -3.5);
    env.store.set(systemKey, { reduceMotion: true });
    if (wait) {
      await env.advanceTimers(wait);
      assert.equal(light.current, null, "the timer suppresses the bloom even before render");
      if (wait >= 40) assert.equal(shake.offset, 0, "the next shake tick resets to zero");
    }
    assertStopped();
  }
  env.store.delete(systemKey);
  light.trigger("target", 16, 60, cx);
  await env.advanceTimers(45);
  assert.equal(light.current.phase, "fade");
  env.store.set(systemKey, { reduceMotion: true });
  await env.advanceTimers(220);
  assert.equal(light.current, null);
  assertStopped();
});

test("error pills use readable opaque tints in accessibility modes and reduce movement", async () => {
  const ui = await fixture(), { errorPill, palette } = ui.helpers;
  const draw = (entering = false) => errorPill("err", "Try again", palette(), undefined, { entering });
  for (const dark of [true, false]) {
    ui.look.dark = dark;
    const active = draw();
    assert.equal(active.id, "err");
    assert.deepEqual(active.childrenList, ["Try again"]);
    assert.deepEqual([active.styles.px, active.styles.py, active.styles.rounded, active.styles.border_1], [[10], [6], [12], []]);
    assert.deepEqual([active.styles.bg, active.styles.border_color, active.styles.text_color],
      dark ? [["#ff453a24"], ["#ff453a66"], ["#ff8980"]] : [["#ff3b3018"], ["#ff3b3055"], ["#b5160e"]]);
    assert.deepEqual([active.styles.opacity, active.styles.top], [[1], [0]]);
    assert.deepEqual(plain(active.transitions.opacity), { duration: 130, easing: "ease-out" });
    assert.deepEqual(plain(active.springs.top), { response: 190, damping: 0.8 });
    const seed = draw(true);
    assert.deepEqual([seed.styles.opacity, seed.styles.top], [[0], [6]]);
    assert.equal(seed.transitions.opacity.duration, 0);
    assert.equal(seed.springs.top.response, 0);
    for (const setting of ["increaseContrast", "reduceTransparency"]) {
      ui.data.set(ui.systemKey, { [setting]: true });
      const { styles } = draw();
      assert.match(styles.bg[0], /^#[0-9a-f]{6}$/i);
      assert.ok(contrastRatio(styles.text_color[0], styles.bg[0]) >= 4.5);
    }
    ui.data.delete(ui.systemKey);
  }
  ui.data.set(ui.systemKey, { reduceMotion: true });
  assert.deepEqual(draw(true).styles.top, [0]);
  assert.equal(draw().transitions.top.duration, 0);
  assert.equal(draw().transitions.opacity.duration, 100);
});

test("error pill contrast meets WCAG AA across all 72 theme and material states", async () => {
  const ui = await fixture(), { errorPill, glassLook, glassMaterial, palette, popoverScrim, withAlpha } = ui.helpers;
  const themes = new URL("../themes/", import.meta.url);
  const files = readdirSync(themes).filter(file => file.endsWith(".json"));
  assert.equal(files.length, 18);
  for (const file of files) {
    const theme = JSON.parse(readFileSync(new URL(file, themes), "utf8"));
    Object.assign(ui.colors, theme.colors);
    ui.look.theme = file.slice(0, -5);
    ui.look.dark = contrastRatio(theme.foreground, "#000000") > contrastRatio(theme.foreground, "#ffffff");
    for (const active of [true, false]) {
      ui.windowActive = active;
      for (const solid of [false, true]) {
        ui.data.set(ui.systemKey, { reduceTransparency: solid });
        const t = palette({ dialog: true }), look = glassLook(t);
        assert.deepEqual([look.active, look.solid], [active, solid]);
        const { styles } = errorPill("error", "Try again", t, look);
        if (!look.dark && (!active || solid || look.contrast)) assert.deepEqual(styles.bg, ["#fff0ef"]);
        for (const desktop of ["#000000", "#ffffff"]) {
          let dialog = blend(glassMaterial(t, look).popover, desktop);
          if (look.sculpted) dialog = blend(popoverScrim(t, look), dialog);
          const ratio = contrastRatio(styles.text_color[0], blend(styles.bg[0], dialog));
          assert.ok(ratio >= 4.5, `${file} active=${active} solid=${solid} over ${desktop} measures ${ratio.toFixed(2)}:1`);
          const warnRatio = contrastRatio(t.foreground, blend(withAlpha(t.blocked, "24"), dialog));
          assert.ok(warnRatio >= 4.5, `worktree warning ${file} active=${active} solid=${solid} over ${desktop} measures ${warnRatio.toFixed(2)}:1`);
        }
      }
    }
  }
});

test("rubber band offsets keep their sign, diminish with distance and stay inside the limit", async () => {
  const { helpers: { rubberBand } } = await fixture();
  for (const [offset, limit] of [[NaN, 10], [Infinity, 10], [10, 0], [10, -1]]) assert.equal(rubberBand(offset, limit), 0);
  assert.equal(rubberBand(0, 10), 0);
  assert.equal(rubberBand(10, 10, 1), 5);
  assert.equal(rubberBand(-10, 10, 1), -5);
  assert.ok(Math.abs(rubberBand(100, 55) - 27.5) < 1e-9);
  assert.ok(rubberBand(200, 55) > 27.5 && rubberBand(200, 55) < 55);
});

test("rounded scroll fades track the inner circle and stay straight above small corners", async () => {
  const ui = await fixture(), { palette, radius: panelRadius, ScrollEdges, scrollBottomInset, scrollCornerInset } = ui.helpers;
  assert.equal(scrollBottomInset, 10);
  assert.equal(scrollCornerInset, 10);
  ui.data.set(ui.systemKey, { reduceTransparency: true });
  const edges = new ScrollEdges(), t = palette();
  edges.content = 300;
  for (const [width, radius] of [[240, 18], [240, 8], [16, 18]]) {
    edges.measureViewport({ width, height: 100 }, ui.cx);
    const view = edges.fade(element(), t, radius);
    const bottom = find(view, "scroll-edge-bottom");
    assert.deepEqual([view.styles.pb, bottom.styles.bottom], [[10], [10]]);
    const [fade, cap] = bottom.childrenList;
    if (Math.min(width / 2, radius) <= scrollBottomInset) {
      assert.equal(fade.path.commands[0][0], "add_polygon");
      assert.equal(cap.path, fade.path);
    } else {
      // The 14 px fade crosses the tangent at y=8 and joins the 2 px cap at arc depth 6.
      const inset = depth => 17 - Math.sqrt(17 ** 2 - depth ** 2);
      assert.deepEqual(fade.path.commands[2], ["line_to", width - 2, 8]);
      assert.deepEqual(fade.path.commands[4], ["line_to", inset(6), 14]);
      assert.deepEqual(cap.path.commands[0], ["move_to", inset(6), 0]);
      assert.deepEqual(cap.path.commands[3], ["line_to", inset(8), 2]);
    }
  }
  edges.measureViewport({ width: 240, height: 100 }, ui.cx);
  const [fade, cap] = find(edges.fade(element(), t, panelRadius), "scroll-edge-bottom").childrenList;
  assert.equal(fade.path.commands[0][0], "add_polygon", "the fade ends at the panel's tangent");
  assert.deepEqual(cap.path.commands[2].slice(0, 3), ["arc_to", 11, 11]);
});

const luminance = hex => hex.slice(1, 7).match(/../g).map(x => Number.parseInt(x, 16) / 255)
  .reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), 0);
const contrastRatio = (a, b) => {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
const BASE_THEME_FILES = {
  dark: "echo-dark",
  "dark-contrast": "echo-contrast-dark",
  light: "echo-light",
  "light-contrast": "echo-contrast-light",
};
const readTheme = name => JSON.parse(readFileSync(new URL(`../themes/${BASE_THEME_FILES[name]}.json`, import.meta.url), "utf8"));

test("base themes satisfy WCAG AA for accent and solid labels", () => {
  for (const name of ["dark", "dark-contrast", "light", "light-contrast"]) {
    const theme = readTheme(name);
    assert.ok(contrastRatio(theme.colors.accent_foreground, theme.colors.accent) >= 4.5, `${name} accent_foreground`);
    assert.ok(contrastRatio(theme.colors.solid_foreground, theme.colors.solid) >= 4.5, `${name} solid_foreground`);
  }
});

test("glassMaterial preserves menu reds, AA destructive fills, light solid hierarchy, and solid/contrast opacity", async () => {
  const ui = await fixture();
  const { palette, glassLook, glassMaterial, spaceLens } = ui.helpers;

  for (const name of ["dark", "dark-contrast", "light", "light-contrast"]) {
    const theme = readTheme(name);
    Object.assign(ui.colors, theme.colors);
    ui.look.theme = BASE_THEME_FILES[name];
    for (const solid of [false, true]) {
      for (const increaseContrast of [false, true]) {
        ui.data.set(ui.systemKey, { reduceTransparency: solid, increaseContrast });
        const t = palette(), look = glassLook(t), reads = ui.settingsReads;
        const m = glassMaterial(t, look);
        assert.equal(ui.settingsReads, reads, "caller-supplied look avoids another settings lookup");
        const dark = name.startsWith("dark"), contrast = increaseContrast || name.endsWith("-contrast");
        assert.equal(m.danger, contrast ? (dark ? "#ff6961" : "#d70015") : (dark ? "#ff453a" : "#ff3b30"));
        assert.equal(m.dangerFill, contrast ? (dark ? "#c92820" : "#d70015") : (dark ? "#d9342b" : "#d72c23"));
        assert.equal(m.dangerForeground, "#ffffff");
        assert.ok(contrastRatio(m.dangerForeground, m.dangerFill) >= 4.5, `${name} solid=${solid} contrast=${increaseContrast}`);
        if (solid || look.contrast) {
          assert.equal(m.pillActive.length, 7, `${name} pillActive opaque`);
          assert.equal(m.track.length, 7, `${name} track opaque`);
          assert.equal(m.badge.length, 7, `${name} badge opaque`);
          const lens = spaceLens(element(), look);
          assert.equal(lens.styles.bg[0].length, 7, `${name} spaceLens opaque`);
        }
      }
    }
  }

  Object.assign(ui.colors, readTheme("light").colors);
  ui.look.theme = "echo-light";
  ui.data.set(ui.systemKey, { reduceTransparency: true, increaseContrast: false });
  const lightSolidT = palette(), lightSolidM = glassMaterial(lightSolidT);
  assert.equal(lightSolidM.fill.length, 7);
  assert.ok(luminance(lightSolidM.track) < luminance(lightSolidM.fill));
  assert.ok(luminance(lightSolidM.fill) < luminance(lightSolidM.toolbar));
  assert.ok(luminance(lightSolidM.toolbar) < luminance(lightSolidT.surface));
});

const PAIR_THEMES = [
  ["echo-ember", "echo-dune"],
  ["echo-tide", "echo-foam"],
  ["echo-plum", "echo-mist"],
  ["echo-fjord", "echo-glacier"],
  ["echo-cedar", "echo-petal"],
  ["echo-onyx", "echo-chalk"],
  ["echo-steel", "echo-stone"],
];

test("folded Space and Machine rollups meet AA across all 18 themes and glass modes", async () => {
  const env = createHostEnv({ focused: null });
  for (const name of ["remote", "open"]) {
    env.spaces.push({ id: name, name, machine: name, folder: "/" + name, tabs: [] });
  }
  env.agents = env.spaces.map(({ id }) => ({ address: id, space: id, pane: id, status: "idle" }));
  const sidebar = await env.mount("echo-spaces");
  const { systemKey, isDark } = await sidebar.evaluateFile("hig-ui.js");
  sidebar.view.machines = ["remote", "open"].map(name => ({ name, state: "connected" }));
  sidebar.render();
  sidebar.view.folded.add(null);
  sidebar.view.folded.add("remote");
  sidebar.view.foldedTrees.add("open");

  for (const name of [...Object.values(BASE_THEME_FILES), ...PAIR_THEMES.flat()]) {
    env.colors = loadThemeJson(name).colors;
    env.settings.theme = name;
    env.settings.dark = isDark(env.colors);
    for (const mode of ["regular", "increaseContrast", "reduceTransparency"]) {
      env.store.set(systemKey, { reduceMotion: true, increaseContrast: mode === "increaseContrast",
        reduceTransparency: mode === "reduceTransparency" });
      for (const status of ["blocked", "done", "working", "idle"]) {
        for (const agent of env.agents) agent.status = status;
        const tree = sidebar.render();
        const chrome = env.colors.chrome;
        for (const [id, backing] of [
          ["space-rollup-open", chrome],
          ["machine-rollup-", blend(findHost(tree, "machine-pill-").styles.bg[0], chrome)],
          ["machine-rollup-remote", blend(findHost(tree, "machine-pill-remote").styles.bg[0], chrome)],
        ]) {
          const { bg, text_color } = findHost(tree, id).styles;
          const ratio = contrastRatio(text_color[0], blend(bg[0], backing));
          assert.ok(ratio >= 4.5, `${name} ${mode} ${status} ${id}: ${ratio}:1`);
          if (env.settings.dark) assert.match(bg[0], /^#[0-9a-f]{6}$/i);
        }
      }
    }
  }
  sidebar.view.close();
});

test("Sculpted Opaque Glass backs transparent terminals with the canvas and pane surface", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url)));
  assert.equal(layout.window_blur, false);
  assert.equal(layout.background, "canvas");
  assert.equal(layout.terminal_opacity, 0);
  assert.deepEqual(layout.theme, { light: "echo-light", dark: "echo-dark" });
});

test("all 18 palettes have ordered opaque planes, AA text and sculpted active materials", async () => {
  const ui = await fixture();
  const { glassLook, renderLook, glassColor, glassMaterial, popoverScrim } = ui.helpers;
  const themes = new URL("../themes/", import.meta.url);
  const names = [...Object.values(BASE_THEME_FILES), ...PAIR_THEMES.flat()];
  assert.deepEqual(readdirSync(themes).filter(f => f.endsWith(".json")).sort(), names.map(n => n + ".json").sort());
  const darkNames = new Set(["echo-dark", "echo-contrast-dark", ...PAIR_THEMES.map(([name]) => name)]);
  for (const name of names) {
    const { colors: t, ansi, background } = JSON.parse(readFileSync(new URL(name + ".json", themes)));
    const dark = darkNames.has(name);
    assert.equal(ansi.length, 16);
    const ansiRatio = name.startsWith("echo-contrast-") ? 7 : 4.5;
    for (const ink of dark ? ansi.slice(1) : ansi.slice(0, 15)) {
      assert.ok(contrastRatio(ink, background) >= ansiRatio, name + " ANSI " + ink);
      assert.ok(contrastRatio(ink, t.surface) >= ansiRatio, name + " terminal " + ink);
    }
    const tiers = dark ? ["canvas", "surface", "chrome", "popover", "raised"]
      : ["canvas", "raised", "chrome", "surface", "popover"];
    assert.match(t.background, /^#[0-9a-f]{6}00$/i, name);
    let previous = -1;
    for (const key of tiers) {
      assert.match(t[key], /^#[0-9a-f]{6}$/i, name + " " + key);
      assert.ok(luminance(t[key]) > previous, name + " " + key);
      previous = luminance(t[key]);
      for (const ink of ["foreground", "muted", "dim"])
        assert.ok(contrastRatio(t[ink], t[key]) >= 4.5, name + " " + ink + " on " + key);
    }
    Object.assign(ui.colors, t);
    ui.windowActive = true;
    ui.look.theme = name;
    ui.look.dark = dark;
    ui.data.delete(ui.systemKey);
    assert.equal(glassLook(t).contrast, name.startsWith("echo-contrast-"));
    const palette = ui.helpers.palette();
    for (const key of ["blocked", "done"]) {
      const ink = palette[key + "Text"];
      for (const bg of [t.chrome, t.surface, t.popover, blend(t[key] + "2c", t.chrome)])
        assert.ok(contrastRatio(ink, bg) >= 4.5, name + " " + key + " label on " + bg);
    }
    // Exercise each palette independently of the named Increase Contrast override.
    ui.look.theme = null;
    for (const mode of ["regular", "inactive", "reduceTransparency", "increaseContrast"]) {
      ui.windowActive = mode !== "inactive";
      ui.data.set(ui.systemKey, { [mode]: true });
      const look = glassLook(t), m = glassMaterial(t, look);
      assert.equal(look.sculpted, mode === "regular", name + " " + mode);
      assert.equal(renderLook(t).look.sculpted, look.sculpted);
      for (const key of ["fill", "toolbar", "popover", "pillActive", "track", "badge", "field"])
        assert.match(m[key], /^#[0-9a-f]{6}$/i, name + " " + mode + " " + key);
      assert.equal(popoverScrim(t, look), m.popover);
      if (look.sculpted) {
        assert.equal(m.fill, t.chrome);
        assert.equal(m.popover, t.popover);
        assert.equal(popoverScrim({ ...t, popover: "transparent" }, look), dark ? "#262933" : "#ffffff");
        assert.equal(m.pillActive, dark ? t.raised : t.popover);
        assert.ok(luminance(m.track) < luminance(m.fill));
        assert.ok(luminance(m.fill) < luminance(m.toolbar));
        assert.ok(luminance(m.toolbar) < luminance(m.pillActive));
        for (const desktop of ["#000000", "#ffffff"])
          assert.equal(blend(glassColor(t), blend(t.canvas, desktop)), t.chrome);
      }
    }
  }
});

test("all 7 curated Dark/Light theme pairs pass WCAG contrast and tinted glassMaterial invariants", async () => {
  const ui = await fixture();
  const { palette, glassLook, glassMaterial, glassColor, spaceLens } = ui.helpers;

  for (const [darkName, lightName] of PAIR_THEMES) {
    for (const [name, expectedDark] of [[darkName, true], [lightName, false]]) {
      assert.ok(name.length <= 12, `${name} stays short enough to avoid Settings picker truncation`);
      const theme = JSON.parse(readFileSync(new URL(`../themes/${name}.json`, import.meta.url), "utf8"));
      const c = theme.colors;
      assert.ok(contrastRatio(c.accent_foreground, c.accent) >= 4.5, `${name} accent contrast`);
      assert.ok(contrastRatio(c.solid_foreground, c.solid) >= 4.5, `${name} solid contrast`);
      assert.ok(contrastRatio(c.muted, c.surface) >= 5.0, `${name} muted contrast`);
      assert.ok(contrastRatio(c.dim, c.surface) >= 4.5, `${name} dim contrast`);
      Object.assign(ui.colors, c);
      ui.look.theme = name;
      ui.look.dark = expectedDark;
      ui.windowActive = true;
      ui.data.set(ui.systemKey, { reduceTransparency: false, increaseContrast: false });
      const regT = palette(), regLook = glassLook(regT), reads = ui.settingsReads;
      assert.equal(regLook.dark, expectedDark, `${name} appearance detection`);
      const regM = glassMaterial(regT, regLook);
      assert.equal(ui.settingsReads, reads, `${name} caller-supplied look avoids extra settings reads`);
      assert.equal(regM.dangerFill, expectedDark ? "#d9342b" : "#d72c23");
      assert.ok(contrastRatio(regM.dangerForeground, regM.dangerFill) >= 4.5, `${name} destructive label`);

      assert.equal(regM.toolbar, blend(expectedDark ? c.popover : c.surface, c.chrome, 0.65), name + " tinted toolbar");
      assert.equal(regM.field, c.surface);
      assert.equal(regM.track, c.canvas);
      assert.equal(regM.badge, c.raised);
      assert.ok(contrastRatio(c.foreground, glassColor(regT)) >= 7.0, name + " foreground on chrome");

      // Reduce Transparency & Increase Contrast keep all fills strictly 7-char opaque and preserve Light hierarchy.
      for (const [solid, increaseContrast] of [[true, false], [false, true], [true, true]]) {
        ui.data.set(ui.systemKey, { reduceTransparency: solid, increaseContrast });
        const t = palette(), look = glassLook(t), m = glassMaterial(t, look);
        for (const token of ["toolbar", "pillActive", "track", "badge", "field"]) {
          assert.equal(m[token].length, 7, `${name} ${token} opaque (solid=${solid}, contrast=${increaseContrast})`);
        }
        if (solid) {
          assert.equal(m.fill.length, 7, `${name} fill opaque in solid`);
          assert.equal(m.popover.length, 7, `${name} popover opaque in solid`);
        }
        assert.equal(spaceLens(element(), look).styles.bg[0].length, 7, `${name} spaceLens opaque`);
        if (!expectedDark && solid && !increaseContrast) {
          assert.ok(luminance(m.track) < luminance(m.fill), `${name} solid track < fill`);
          assert.ok(luminance(m.fill) < luminance(m.toolbar), `${name} solid fill < toolbar`);
          assert.ok(luminance(m.toolbar) < luminance(t.surface), `${name} solid toolbar < surface`);
        }
      }
    }
  }
});

test("shortcut handles space/delete and defaultInspectors points to Echo Files icon", async () => {
  const ui = await fixture();
  const { shortcut, inspectorItems } = ui.helpers;
  assert.equal(shortcut("space"), "Space");
  assert.equal(shortcut("cmd-space"), "⌘Space");
  assert.equal(shortcut("delete"), "⌦");
  assert.equal(shortcut("cmd-shift-delete"), "⇧⌘⌦");
  assert.equal(inspectorItems({})[0].icon, "mods/echo-files/icons/file.svg");
});

test("OverlayMotion supports asymmetric enter/exit offsets and interruptible cancelDismiss/close", async () => {
  const ui = await fixture();
  const { OverlayMotion } = ui.helpers;
  const overlay = new OverlayMotion();
  const draw = () => overlay.render("notification", element(), 10, 6);

  const entering = draw();
  assert.deepEqual(entering.styles.top, [10]);
  assert.equal(entering.springs.top.response, 0);

  find(entering, "notification-enter").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  assert.deepEqual(draw().styles.top, [0]);
  assert.deepEqual(plain(draw().springs.top), { response: 220, damping: 0.82 });

  let closed = 0;
  let notified = 0;
  const cx = { ...ui.cx, notify() { notified++; } };
  assert.equal(overlay.cancelDismiss(cx), false);

  overlay.dismiss(cx, () => { closed++; });
  const dismissTimer = ui.timers.at(-1);
  assert.equal(overlay.exiting, true);
  assert.deepEqual(draw().styles.top, [6]);

  assert.equal(overlay.cancelDismiss(cx), true);
  assert.equal(overlay.exiting, false);
  assert.equal(dismissTimer.cancelled, true);
  assert.equal(notified, 2);
  dismissTimer.cb(cx);
  assert.equal(closed, 0, "stale dismiss timer must not fire after cancelDismiss");
  assert.deepEqual(draw().styles.top, [0]);

  overlay.dismiss(cx, () => { closed++; });
  const secondTimer = ui.timers.at(-1);
  overlay.close();
  assert.equal(secondTimer.cancelled, true);
  secondTimer.cb(cx);
  assert.equal(closed, 0, "stale dismiss timer must not fire after close()");

  ui.data.set(ui.systemKey, { reduceMotion: true });
  assert.deepEqual(draw().styles.top, [0]);
  assert.deepEqual(draw().springs, {});
});

test("Disclosure.close, GlassTransition.clear, InspectorSurface.close, and SlidingHighlight manage lifecycle and springs", async () => {
  const ui = await fixture();
  const { Disclosure, GlassTransition, InspectorSurface, SlidingHighlight, SELECTION_SPRING, palette, glassLook } = ui.helpers;

  const disc = new Disclosure();
  disc.render("disc", 80, () => element(), "scope-a");
  const closing = disc.render("disc", 0, () => element(), "scope-a");
  find(closing, "disc-phase-1").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const exitTimer = ui.timers.at(-1);
  disc.close();
  assert.equal(exitTimer.cancelled, true);
  assert.equal(disc.seeding, false);
  exitTimer.cb(ui.cx);
  assert.equal(disc.mounted, true, "stale Disclosure exit timer blocked after close()");

  const gt = new GlassTransition();
  const t = palette();
  gt.render("panel", element(), { ...t, chrome: "#111111" }, 18, "fill");
  const fading = gt.render("panel", element(), { ...t, chrome: "#222222" }, 18, "fill");
  find(fading, "panel-fill-fade-1").handlers.on_size_change({}, ui.cx);
  ui.timers.at(-1).cb(ui.cx);
  const fadeTimer = ui.timers.at(-1);
  gt.clear();
  assert.equal(fadeTimer.cancelled, true);

  const surface = new InspectorSurface();
  surface.render(element(), "files", t, { part: "full" });
  assert.ok(surface.material);
  surface.close();
  assert.equal(surface.closed, true);

  ui.look.dark = true;
  const look = glassLook(t);
  const slider = new SlidingHighlight();
  assert.equal(slider.render("sel", null, t, look), null);
  const mount = slider.render("sel", { top: 10, height: 30, scope: "a" }, t, look);
  assert.deepEqual(mount.styles.top, [10]);
  assert.equal(mount.springs.top.response, 0);

  const glide = slider.render("sel", { top: 40, height: 34, scope: "a" }, t, look, { properties: ["top", "height"] });
  assert.deepEqual(glide.styles.top, [40]);
  assert.deepEqual(plain(glide.springs.top), plain(SELECTION_SPRING));
  assert.deepEqual(plain(glide.springs.height), plain(SELECTION_SPRING));

  const scopeReset = slider.render("sel", { top: 10, height: 30, scope: "b" }, t, look);
  assert.equal(scopeReset.springs.top.response, 0);

  const explicitSnap = slider.render("sel", { top: 70, height: 30, scope: "b" }, t, look, { snap: true });
  assert.equal(explicitSnap.springs.top.response, 0);

  ui.data.set(ui.systemKey, { reduceMotion: true });
  const reduced = slider.render("sel", { top: 100, height: 30, scope: "b" }, t, look);
  assert.deepEqual(reduced.springs, {});
  assert.deepEqual(plain(reduced.transitions.top), { duration: 0, easing: "ease-out" });
});

test("Crossfade can settle silently while the default still notifies", async () => {
  const ui = await fixture();
  const { Crossfade, CROSSFADE_MS } = ui.helpers;
  for (const options of [{ settle: false }, {}]) {
    let notifies = 0;
    const cx = { ...ui.cx, notify() { notifies++; } };
    const fade = new Crossfade();
    const draw = value => fade.render("swap", value, element(), () => element(), options);
    draw("a");
    find(draw("b"), "swap-fade-1").handlers.on_size_change({}, cx);
    ui.timers.at(-1).cb(cx);
    assert.equal(notifies, 1);
    assert.deepEqual(find(draw("b"), "swap-previous").styles.opacity, [0]);
    assert.equal(fade.timer.ms, CROSSFADE_MS);
    fade.timer.cb(cx);
    assert.equal(notifies, options.settle === false ? 1 : 2);
    assert.equal(fade.timer, null);
    assert.equal(fade.old, undefined);
    assert.equal(find(draw("b"), "swap-previous"), undefined);
  }
});

async function inspectorFixture(options) {
  const env = createHostEnv(options);
  const host = await env.mount("echo-chrome", {}, { entry: "hig-ui.js", exportName: "SpaceHover" });
  return { env, host, cx: host.cx, ...host.exports };
}

test("terminal launches preserve an existing folder and fall back within the destination machine", async () => {
  const space = { id: "remote", active: true, machine: "box", folder: "/workspace",
    tabs: [{ id: "focused", active: true }, { id: "other" }] };
  const panes = [
    { pane: "p1", tab: "focused", cwd: "/focused", focused: true },
    { pane: "p2", tab: "other", cwd: "/other" },
    { pane: "p3", tab: "another-space", cwd: "/wrong" },
  ];
  const order = ["/requested", "/focused", "/other", "/workspace", "/remote-home"];
  for (const [count, expected] of order.entries()) {
    const { env, runTerminal } = await inspectorFixture({ spaces: [space], panes,
      focused: { space: space.id, tab: "focused", pane: "p1", cwd: "/focused" },
      exec(bin, args, { on }) {
        assert.equal(on, "box");
        if (bin === "sh") return { code: 0, stdout: "/remote-home" };
        assert.equal(bin, "test");
        assert.equal(args[0], "-d");
        return { code: [expected, "/wrong"].includes(args[1]) ? 0 : 1 };
      },
    });
    await runTerminal("tab.new", { folder: "/requested", name: "Agent", argv: ["fixture"], task: "Test" });
    assert.deepEqual(env.execs.filter(call => call.bin === "test").map(call => call.args[1]), order.slice(0, count + 1));
    const tab = env.ran.find(([command]) => command === "tab.new");
    assert.deepEqual(tab?.[1], { folder: expected, name: "Agent", argv: ["fixture"], task: "Test", space: "remote" });
    assert.deepEqual(env.notifications.map(({ title, body, level }) => ({ title, body, level })), count ? [
      { title: "requested no longer exists", body: `Opened in ${expected.slice(1)}`, level: "info" },
    ] : []);
  }
});

test("terminal checks coalesce in flight, cache only successes by machine and expire", async () => {
  let finish;
  const { env, terminalFolder } = await inspectorFixture({ exec(bin, args, { on }) {
    if (bin === "sh") return { code: 0, stdout: "/remote-home" };
    if (args[1] === "/fresh" && !on && !finish) return new Promise(resolve => { finish = resolve; });
    return { code: args[1] === "/fresh" && on ? 1 : 0 };
  } });
  const first = terminalFolder(null, "/fresh");
  const second = terminalFolder(null, "/fresh");
  assert.equal(env.execs.length, 1);
  finish({ code: 0 });
  assert.deepEqual(plain(await Promise.all([first, second])), [{ folder: "/fresh" }, { folder: "/fresh" }]);
  assert.deepEqual(plain(terminalFolder(null, "/fresh")), { folder: "/fresh" });
  assert.equal(env.execs.length, 1);
  const remote = { machine: "box" };
  assert.deepEqual(plain(await terminalFolder(remote, "/fresh")), { folder: "/remote-home", missing: "/fresh" });
  await terminalFolder(remote, "/fresh");
  assert.equal(env.execs.filter(call => call.args[1] === "/fresh" && call.opts.on === "box").length, 2);
  await env.advanceTimers(2501);
  await terminalFolder(null, "/fresh");
  assert.equal(env.execs.filter(call => call.args[1] === "/fresh" && !call.opts.on).length, 2);
});

const hoverSignal = "echo.inspector-hover";

test("SpaceHover deduplicates repeat dwells for five seconds and respects other hover publishers", async () => {
  const { env, host, cx } = await inspectorFixture();
  const dwell = async id => {
    host.view.clear();
    host.view.update(id, true, cx, false);
    await env.advanceTimers(120);
    return env.store.get(hoverSignal);
  };
  const first = await dwell("a");
  assert.equal(first.id, "a");
  await env.advanceTimers(4760);
  assert.equal(await dwell("a"), first);
  assert.notEqual(await dwell("a"), first);
  assert.equal((await dwell("b")).space, "b");
  env.store.set(hoverSignal, { space: "a", at: env.now });
  assert.equal((await dwell("b")).space, "b");
});

test("hidden windows defer snapshot reads and equal full results refresh watches without invalidating the UI", async () => {
  const { env, host, cx, InspectorSnapshots } = await inspectorFixture({ window: { visible: false }, layout: {} });
  const item = { space: "space-1", cwd: "/repo", key: "repo" };
  let reads = 0;
  const original = { revision: 1 };
  const snapshots = new InspectorSnapshots("files", "revision", async () => {
    reads++;
    return original;
  }, { same: (a, b) => a.revision === b.revision });
  snapshots.update([item], cx);
  await flushMicrotasks();
  assert.equal(reads, 0);
  env.windowState.visible = true;
  snapshots.update([item], cx);
  await flushMicrotasks();
  assert.equal(reads, 1);
  const firstWatch = host.watches.at(-1);
  const notifies = cx.notifies;
  assert.equal(env.store.get("revision"), 1);
  env.now += 25;
  snapshots.dirty.set(item.key, env.now);
  snapshots.publish(item, { revision: 1, watchRoots: ["/new"] }, cx);
  await flushMicrotasks();
  assert.equal(snapshots.get(item.key), original);
  assert.equal(snapshots.records.get(item.key).at, env.now);
  assert.equal(snapshots.due(item), false);
  assert.equal(firstWatch.cancelled, true);
  assert.equal(host.watches.at(-1).path, "/new");
  assert.equal(env.store.get("revision"), 1);
  assert.equal(cx.notifies, notifies);
  snapshots.publish(item, original, cx, { partial: true });
  snapshots.publish(item, { revision: 2 }, cx);
  assert.equal(env.store.get("revision"), 3);
  assert.equal(cx.notifies, notifies + 2);
  assert.equal(snapshots.get(item.key).revision, 2);
});

test("dirty background snapshots wait five seconds or four read durations, while active and hovered rows use the watch debounce", async () => {
  for (const [duration, priority, wait] of [[20, "background", 5000], [1400, "background", 5600],
    [1400, "active", 750], [1400, "hovered", 750]]) {
    const { env, host, cx, InspectorSnapshots } = await inspectorFixture({ layout: {} });
    const item = { space: "other", cwd: "/repo", key: "repo" };
    env.spaces.push({ id: item.space, tabs: [] });
    let reads = 0;
    const snapshots = new InspectorSnapshots("files", "revision", async () => {
      reads++;
      env.now += duration;
      return {};
    }, { same: () => true });
    snapshots.update([item], cx);
    await flushMicrotasks();
    assert.equal(reads, 1);
    assert.equal(snapshots.records.get(item.key).lastDuration, duration);
    host.watches.at(-1).promise.trigger(["changed"]);
    await flushMicrotasks();
    if (priority === "active") {
      env.spaces[0].active = false;
      env.spaces[1].active = true;
    }
    if (priority === "hovered") env.store.set(hoverSignal, { space: item.space, at: env.now });
    env.now += wait - 1;
    snapshots.update([item], cx);
    await flushMicrotasks();
    assert.equal(reads, 1, priority);
    env.now++;
    snapshots.update([item], cx);
    await flushMicrotasks();
    assert.equal(reads, 2, priority);
  }
});

test("snapshots cancel historical watches and retain active, warm and in-flight aliases plus eight recent folders", async () => {
  const { env, host, cx, InspectorSnapshots } = await inspectorFixture({ layout: {} });
  const item = key => ({ key, cwd: key, space: "space-1" });
  const picked = item("/picked"), warm = item("/link"), pending = item("/pending");
  let finish;
  const snapshots = new InspectorSnapshots("files", "revision", () => new Promise(resolve => { finish = resolve; }),
    place => place.cwd === "/link" ? "/real" : place.key);
  snapshots.select(picked.key);
  snapshots.publish(picked, {}, cx);
  snapshots.publish(warm, {}, cx);
  snapshots.update([warm, pending], cx);
  await flushMicrotasks();
  assert.equal(snapshots.background.item.key, pending.key);
  snapshots.watch(pending, [pending.cwd], cx);
  await flushMicrotasks();
  const pendingWatch = host.watches.at(-1);
  snapshots.update([warm], cx);
  assert.equal(pendingWatch.cancelled, false);
  for (let i = 0; i < 40; i++) {
    const folder = item("/folder-" + i);
    snapshots.update([warm, folder], cx);
    snapshots.publish(folder, {}, cx, { signal: false });
    await flushMicrotasks();
  }
  snapshots.update([warm], cx);
  assert.equal(snapshots.records.size, 10);
  assert.ok(snapshots.get("/folder-32"));
  assert.equal(snapshots.get("/folder-31"), undefined);
  finish({});
  await flushMicrotasks();
  assert.equal(pendingWatch.cancelled, true);
  assert.deepEqual([...snapshots.watches.keys()].sort(), ["/picked", "/real"]);
  assert.deepEqual(host.watches.filter(w => !w.cancelled).map(w => w.path).sort(), ["/link", "/picked"]);
  assert.equal(snapshots.records.size, 10);
  assert.ok(snapshots.get("/folder-32"), "revisiting an older folder keeps its first frame cached");
  assert.equal(snapshots.get("/folder-33"), undefined);
});

test("M1 foundation maintains 12-copy hig-ui.js parity, 3-copy empty-state.js parity, layout and manifest contracts", async () => {
  const modsDir = new URL("../mods/", import.meta.url);
  const modNames = readdirSync(modsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.startsWith("echo-"))
    .map(d => d.name)
    .sort();
  assert.equal(modNames.length, 13);
  const uiModNames = modNames.filter(name => name !== "echo-icons");
  assert.equal(uiModNames.length, 12);
  const higHashes = new Set(uiModNames.map(name =>
    createHash("sha256").update(readFileSync(new URL(`../mods/${name}/hig-ui.js`, import.meta.url))).digest("hex")));
  assert.equal(higHashes.size, 1);

  const filesEmpty = readFileSync(new URL("../mods/echo-files/empty-state.js", import.meta.url), "utf8");
  const gitEmpty = readFileSync(new URL("../mods/echo-git/empty-state.js", import.meta.url), "utf8");
  assert.equal(filesEmpty, gitEmpty);
  assert.equal(readFileSync(new URL("../mods/echo-browser/empty-state.js", import.meta.url), "utf8"), filesEmpty);
  assert.match(filesEmpty, /mods\/echo-files\/icons\/folder\.svg/);

  for (const name of modNames) {
    const manifest = JSON.parse(readFileSync(new URL(`../mods/${name}/mod.json`, import.meta.url), "utf8"));
    assert.ok(manifest.title.startsWith("Echo "), `${name} title starts with Echo`);
  }

  const layout = JSON.parse(readFileSync(new URL("../layouts/echo.json", import.meta.url), "utf8"));
  assert.equal(layout.terminal_line_height, 1.08);
  const { helpers: { radius, menuRadius, menuInset } } = await fixture();
  assert.deepEqual([radius, layout.padding], [12, 4]);
  assert.equal(radius + layout.padding, 16, "panels and the native window share a corner center");
  assert.deepEqual([menuRadius, menuInset], [20, 5]);
  assert.equal(15 + menuInset, menuRadius);
  const mainBlock = layout.children.find(c => c.id === "shell")
    .children.find(c => c.id === "work")
    .children.find(c => c.id === "work-body")
    .children.find(c => c.id === "center")
    .children.find(c => c.id === "main");
  for (const outer of ["background", "radius", "border", "focus"])
    assert.equal(Object.hasOwn(mainBlock, outer), false, outer);
  assert.deepEqual(mainBlock.content.pane, {
    background: "surface", radius, gap: 4, lone: true, focus_lone: false,
    border: { width: 1.5, color: "border" }, focus: { width: 1.5, color: "accent" },
    header: { content: { mod: "echo-pane" }, height: 28, position: "top", reveal: "always" },
  });
  const filesBlock = layout.children.find(c => c.id === "shell")
    .children.find(c => c.id === "work")
    .children.find(c => c.id === "work-body")
    .children.find(c => c.id === "inspector")
    .children.find(c => c.id === "inspector-body")
    .children.find(c => c.id === "files");
  assert.equal(filesBlock.content.props.inspectorIcon, "mods/echo-files/icons/file.svg");
});
