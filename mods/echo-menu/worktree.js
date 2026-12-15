// Worktree operations run on the machine captured when the menu opened.
import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Scrollbar, ScrollHandle } from "gpui-base";
import { appHome, checking, readTextFile, spaces, panes, terminals, run, closeOverlay } from "herdr";
import { classifyGitCheckout, DIALOG_SHADOW_PAD, directoryExists, homeOn, MISSING_FOLDER, notifyTerminalFolder, parseWorktreePorcelainZ, withAlpha, InputShake, OverlayMotion, SlidingHighlight,
  errorPill, field, glassSurface, glassLook, glassMaterial, focusHalo, focusMainPane, isScrollThumbActive, narrowDialog, palette, pillScrollbar, prime, runWithInspector,
  selectWithInspector, clearScrollHover, scrollHover, scrollToItem, scrollSideInset, stopScrollThumbs, trackScrollThumb, worktreeParentSpace,
  terminalFolder, visibleExec, windowVisible, safeZoom, setScrollbarHover, activityIndicator } from "./hig-ui.js";

const absolute = path => typeof path === "string" && /^(?:\/|[A-Za-z]:\/)/.test(path);
const join = (dir, name) => dir.replace(/\/$/, "") + "/" + name;
const line = text => text.replace(/\r?\n$/, "");
const tilde = (path, home) => home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path;
const place = (s, all = panes()) => {
  const tabs = new Set(s?.tabs?.map(t => t.id));
  const local = all.filter(p => tabs.has(p.tab) && p.cwd);
  return local.find(p => p.focused)?.cwd ?? local[0]?.cwd ?? s?.folder;
};
const inside = (dir, path) => path === dir || path?.startsWith(join(dir, ""));
function hash8(text) {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function git(cwd, args, on, allowed = [], timeout) {
  const r = await visibleExec("git", args, { cwd, on, ...(timeout ? { timeout } : {}) });
  if (r.code !== 0 && !allowed.includes(r.code)) throw Error(r.stderr || `git ${args[0]} failed (${r.code})`);
  return r;
}

async function dialogRepo(folder, on) {
  try { return await classifyGitCheckout(visibleExec, folder, on); }
  catch (error) {
    const bare = await visibleExec("git", ["rev-parse", "--is-bare-repository"], { cwd: folder, on });
    if (bare.code !== 0 || line(bare.stdout) !== "true") throw error;
    const admin = await git(folder, ["rev-parse", "--absolute-git-dir"], on);
    const top = line(admin.stdout), parts = top.split("/");
    const name = parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1).replace(/\.git$/, "");
    return { top, gitDir: top, commonDir: top, main: top, name, linked: false };
  }
}

async function records(repo, on) {
  const result = await git(repo.top, ["worktree", "list", "--porcelain", "-z"], on);
  return parseWorktreePorcelainZ(result.stdout);
}

async function worktreeRoot(userHome) {
  const settings = JSON.parse(await readTextFile(join(appHome(), "settings.json")) ?? "{}");
  let dir = settings?.worktrees?.directory ?? "~/.herdr/worktrees";
  if (typeof dir === "string") {
    dir = dir.replace(/\\/g, "/");
    if (dir === "~" || dir.startsWith("~/")) dir = userHome + dir.slice(1);
  }
  if (!absolute(dir)) throw Error("Set worktrees.directory to an absolute path or a path beginning with ~/.");
  return dir;
}

// Follow Git's module names (which can differ from their checkout paths).
async function moduleRisk(dir, config, on, risk, prefix = "") {
  const read = (args, allowed) => git(dir, ["--git-dir", dir, ...args], on, allowed);
  const keys = await read(["config", ...config, "-z", "--get-regexp", "^submodule\\..*\\.path$"], [1]);
  for (const record of keys.stdout.split("\0").filter(Boolean)) {
    const split = record.indexOf("\n");
    const name = record.slice(10, split - 5), path = record.slice(split + 1);
    if (name.split(/[\\/]/).some(part => !part || part === "." || part === "..")) throw Error("Invalid Git submodule name.");
    const child = join(dir, "modules/" + name);
    if (await readTextFile(join(child, "HEAD"), { on }) === null) continue;
    risk.hasModules = true;
    const entry = await read(["ls-tree", "-z", "HEAD", "--", path]);
    const pin = /^160000 commit ([a-f0-9]+)\t/.exec(entry.stdout)?.[1];
    const args = ["--git-dir", child, "rev-list", "-n1", "HEAD", "--all", "--not", "--remotes"];
    if (pin) args.push(pin);
    const local = await git(dir, args, on);
    if (local.stdout && !risk.unpushed.includes(prefix + name)) {
      risk.unpushed.push(prefix + name);
      risk.commits.push(line(local.stdout));
    }
    const nested = await git(dir, ["--git-dir", child, "ls-tree", "-z", "HEAD", "--", ".gitmodules"], on);
    if (nested.stdout) await moduleRisk(child, ["--blob", "HEAD:.gitmodules"], on, risk, prefix + name + "/");
  }
}

export function worktreeFooter(primary, cancel, { actions = [], stack = false, primaryDisabled = false } = {}) {
  const stacked = stack || actions.length > 0;
  const ordered = stacked ? [primary, ...actions, cancel] : [cancel, primary];
  let tabOrder = 0;
  const placed = ordered.map(button => {
    const sized = stacked ? button.w_full() : button.flex_1().flex_basis(0);
    return primaryDisabled && button === primary ? sized.tab_stop(false) : sized.tab_index(tabOrder++);
  });
  return (stacked ? v_flex().gap(8) : h_flex().gap(10)).children(placed);
}

export class WorktreeDialog {
  init(p, cx) {
    this.p = p;
    this.action = p.action;
    this.expectedFolder = p.folder ?? null;
    const space = this.space();
    this.spaceName = space?.name || space?.id;
    this.expectedMachine = p.machine ?? space?.machine ?? null;
    this.on = this.expectedMachine;
    this.motion = new OverlayMotion();
    this.shake = new InputShake();
    this.highlight = new SlidingHighlight();
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.cancelFocus = cx.focus_handle();
    this.confirmFocus = cx.focus_handle();
    this.handle.focus();
    this.text = p.branch ?? "";
    this.list = [];
    this.unpushed = [];
    this.at = 0;
    this.listHeight = null;
    this.lastWheelAt = -Infinity;
    if (this.action === "open" || this.action === "new") {
      this.inputLabel = this.action === "open" ? "Filter worktrees" : "Branch name";
      this.input = InputState.new({ value: this.text, placeholder: this.inputLabel });
      this.input.on("change", (_e, c) => {
        if (this.closed || this.motion.exiting) return;
        clearScrollHover(this);
        this.text = this.input.value();
        this.error = "";
        this.errorEntering = false;
        this.at = 0;
        this.snap = true;
        scrollToItem(this.scroll, 0);
        c.notify();
      });
      this.shake.init(cx);
      this.input.on("focus", (_e, c) => { if (this.closed || this.motion.exiting) return; this.focused = true; this.shake.notify(c); });
      this.input.on("blur", (_e, c) => { if (this.closed || this.motion.exiting) return; this.focused = false; this.shake.notify(c); });
      this.input.on("submit", (_e, c) => {
        if (this.action === "open") this.openSelected(c);
        else this.submitCreate(c);
      });
    }
    if (checking()) {
      this.loading = false;
      return;
    }
    this.input?.focus();
    this.loading = true;
    // Defer async HostModule execs past the opening turn so handing off from a
    // closing menu overlay does not strand init() promises during teardown.
    this.loadTimer = cx.timer.after(0, loadCx => {
      this.loadTimer = null;
      if (this.closed || this.motion.exiting) return;
      loadCx.spawn(async c => {
        try {
          this.userHome = await homeOn(this.on);
          this.expectedFolder ??= place(this.space()) ?? this.userHome;
          if (!await directoryExists(this.expectedFolder, this.on, visibleExec)) throw Error(MISSING_FOLDER);
          this.repo = await dialogRepo(this.expectedFolder, this.on);
          if (!this.repo) throw Error("This folder is outside a Git working tree.");
          const rows = await records(this.repo, this.on);
          if (this.action === "new") {
            this.list = rows;
            this.root = await worktreeRoot(this.userHome);
          } else if (this.action === "open") {
            const live = rows.filter(c => !c.bare && !c.prunable);
            const heads = [...new Set(live.map(c => c.head).filter(h => /^[a-f0-9]{40,64}$/.test(h) && !/^0+$/.test(h)))];
            const dates = heads.length ? await git(this.repo.top, ["log", "--no-walk=unsorted", "--format=%H%x09%ct", ...heads, "--"], this.on) : null;
            const ages = new Map(line(dates?.stdout ?? "").split("\n").map(row => row.split("\t")));
            let primary = this.repo.main;
            if (rows.some(c => c.primary) && this.repo.linked && primary === this.repo.commonDir) {
              // Separate Git directories do not always contain a backlink to their primary checkout.
              primary = null;
              for (const space of spaces().filter(s => (s.machine ?? null) === this.on)) {
                const folder = place(space);
                if (!folder || folder === this.expectedFolder) continue;
                const other = await classifyGitCheckout(visibleExec, folder, this.on).catch(() => null);
                if (other && !other.linked && other.commonDir === this.repo.commonDir) { primary = other.top; break; }
              }
            }
            this.list = live.map(c => ({ ...c,
              path: c.primary && primary ? primary : c.path, unresolved: c.primary && !primary, at: Number(ages.get(c.head)) || 0 }))
              .sort((a, b) => b.primary - a.primary || b.at - a.at);
          } else if (this.action === "remove") {
            await this.verifyTarget();
            this.applyRisk(await this.checkoutRisk());
          } else throw Error("Unknown worktree action.");
          this.ready = true;
        } catch (e) {
          if (!this.closed && !this.motion.exiting) this.showError(e.message, c);
        }
        if (this.closed || this.motion.exiting) return;
        this.loading = false;
        c.notify();
        if (this.input) this.focusTimer = c.timer.after(0, () => {
          if (!this.closed && !this.motion.exiting && !this.cancelFocus.is_focused() && !this.confirmFocus.is_focused())
            this.input.focus();
        });
      });
    });
  }

  space() { return spaces().find(s => s.id === this.p.space); }

  close(cx) {
    if (this.closed) return;
    this.closed = true;
    this.shake?.close(cx);
    this.loadTimer?.cancel();
    this.loadTimer = null;
    this.focusTimer?.cancel();
    this.input?.release?.();
    stopScrollThumbs(this);
    this.scroll.release();
    this.handle.release();
    this.cancelFocus.release();
    this.confirmFocus.release();
    this.motion.close();
  }

  dismiss(cx, restore = true) {
    if (this.closed || this.motion.exiting) return;
    clearScrollHover(this);
    this.motion.dismiss(cx, () => {
      closeOverlay(this.p.overlay);
      if (restore) focusMainPane();
    });
  }

  available() { return this.ready && !this.closed && !this.busy && !this.motion.exiting; }

  showError(message, cx) {
    this.error = message;
    this.errorEntering = true;
    this.errorVersion = (this.errorVersion ?? 0) + 1;
    this.shake.trigger(cx);
  }

  perform(cx, work) {
    if (!this.available()) return;
    this.busy = true;
    this.error = "";
    this.errorEntering = false;
    cx.notify();
    cx.spawn(async c => {
      try {
        await work(c);
        this.dismiss(c, false);
      } catch (e) {
        if (!this.closed && !this.motion.exiting) this.showError(e.message, c);
      }
      this.busy = false;
      if (!this.closed && !this.motion.exiting) c.notify();
    });
  }

  destination(branch) {
    if (!branch || !absolute(this.root)) return null;
    const normalized = branch.normalize("NFC");
    const slug = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "branch-" + hash8(normalized);
    const base = join(join(this.root, this.repo.name), slug);
    let path = base;
    for (let suffix = 0; this.list.some(c => c.path === path && c.branch !== branch); suffix++) {
      path = base + "-" + hash8(suffix ? branch + "-" + suffix : branch);
    }
    return path;
  }

  submitCreate(cx) {
    if (this.action !== "new" || this.createdPath || !this.available()) return;
    if (!this.text.trim()) {
      this.showError("Enter a branch name.", cx);
      cx.notify();
      return;
    }
    this.perform(cx, () => this.create());
  }

  async create() {
    if (!absolute(this.root)) throw Error("An absolute worktree destination is required.");
    const branch = this.text.trim();
    if (!branch) throw Error("Enter a branch name.");
    const checked = await git(this.repo.top, ["check-ref-format", "--branch", branch], this.on);
    if (line(checked.stdout) !== branch) throw Error("Enter a literal branch name.");
    this.list = await records(this.repo, this.on);
    const path = this.destination(branch);
    const existing = await git(this.repo.top, ["show-ref", "--verify", "--quiet", "refs/heads/" + branch], this.on, [1]);
    if (this.closed || this.motion.exiting) throw Error("Cancelled.");
    const args = existing.code === 0 ? ["worktree", "add", "--", path, branch] : ["worktree", "add", "-b", branch, "--", path, "HEAD"];
    await git(this.repo.top, args, this.on, [], 600000);
    this.createdPath = path;
    if (!this.closed && !this.motion.exiting) await this.openPath(path);
  }

  async openPath(folder) {
    const selected = await terminalFolder(this.space(), folder, this.on);
    if (this.closed || this.motion.exiting) return;
    run("space.new", { folder: selected.folder, machine: this.on ?? "",
      ...(this.p.tab ? { tab: this.p.tab } : {}), ...(this.p.argv ? { argv: this.p.argv } : {}) });
    notifyTerminalFolder(selected);
  }

  retryOpenCreated(cx) {
    if (this.createdPath) this.perform(cx, () => this.openPath(this.createdPath));
  }

  shown() {
    const filter = this.text.toLowerCase();
    return this.list.filter(c => !filter || (c.path + " " + (c.branch ?? "")).toLowerCase().includes(filter));
  }

  spaceFor(row, candidates = spaces(), all = panes()) {
    return candidates.find(s => {
      if ((s.machine ?? null) !== this.on) return false;
      const cwd = place(s, all);
      const path = /^[A-Za-z]:[\\/]/.test(cwd) ? cwd.replace(/\\/g, "/") : cwd;
      return inside(row.path, path) && !this.list.some(c => c.path.length > row.path.length && inside(c.path, path));
    });
  }

  openSelected(cx, row = this.shown()[this.at]) {
    clearScrollHover(this);
    if (this.action !== "open" || !row) return;
    this.perform(cx, async () => {
      if (row.unresolved) throw Error("Git has no path to the primary checkout. Open its folder in a Space first.");
      const s = this.spaceFor(row);
      if (s && await directoryExists(row.path, this.on, visibleExec)) {
        if (!this.closed && !this.motion.exiting) runWithInspector("space.select", { id: s.id });
      }
      else return this.openPath(row.path);
    });
  }

  async verifyTarget() {
    const s = this.space(), folder = place(s);
    const current = s && (s.machine ?? null) === this.expectedMachine && folder
      ? await dialogRepo(folder, this.on) : null;
    const latest = this.space(), latestFolder = place(latest);
    const moved = !latest || latestFolder !== folder || (latest.machine ?? null) !== this.expectedMachine;
    if (moved || !current || current.top !== this.repo.top || current.gitDir !== this.repo.gitDir) {
      this.targetChanged = true;
      throw Error(`Checkout changed. Expected ${this.repo.top}. Current: ${(moved ? latestFolder : current?.top ?? folder) ?? "Space unavailable"}.`);
    }
    return latest;
  }

  async checkoutRisk() {
    const list = await records(this.repo, this.on);
    const row = list.find(c => c.path === this.repo.top);
    if (!this.repo.linked || !row || row.bare || row.primary || row.prunable) throw Error("Git does not identify this path as a removable linked checkout.");
    if (row.locked) throw Error("Worktree is locked" + (row.lockReason ? ": " + row.lockReason : "."));
    const status = await git(this.repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "-z", "--no-renames", "--ignore-submodules=none"], this.on);
    const risk = { status: status.stdout, hasModules: false, unpushed: [], commits: [] };
    if (await readTextFile(join(this.repo.top, ".gitmodules"), { on: this.on }) !== null)
      await moduleRisk(this.repo.gitDir, ["--file", join(this.repo.top, ".gitmodules")], this.on, risk);
    // A locally deleted or renamed module entry can still own an on-disk Git history.
    if (risk.status.split("\0").some(entry => entry.slice(3) === ".gitmodules")) {
      const tracked = await git(this.repo.top, ["ls-tree", "-z", "HEAD", "--", ".gitmodules"], this.on);
      if (tracked.stdout) await moduleRisk(this.repo.gitDir, ["--blob", "HEAD:.gitmodules"], this.on, risk);
    }
    return risk;
  }

  applyRisk(risk) {
    this.risk = risk;
    this.dirty = Boolean(risk.status);
    this.unpushed = risk.unpushed;
  }

  submitRemove(cx, explicit) {
    if (this.action !== "remove" || this.targetChanged || this.spaceClosed || (!explicit && (this.dirty || this.unpushed.length))) return;
    this.perform(cx, async c => {
      await this.verifyTarget();
      const risk = await this.checkoutRisk();
      const changed = JSON.stringify(this.risk) !== JSON.stringify(risk);
      this.applyRisk(risk);
      if (changed) throw Error("The checkout changed. Review the warnings and confirm removal again.");
      const s = await this.verifyTarget();
      if (this.closed || this.motion.exiting) throw Error("Cancelled.");
      const tabs = new Set(s.tabs.map(tab => tab.id));
      const closing = new Set(panes().filter(p => tabs.has(p.tab)).map(p => p.terminal));
      const parentId = s.active
        ? (worktreeParentSpace(s.id) ?? (this.repo?.main ? this.spaceFor({ path: this.repo.main })?.id : null))
        : null;
      if (parentId && parentId !== s.id) selectWithInspector(parentId);
      await run("space.close", { id: s.id, confirmed: true });
      this.spaceClosed = true;
      const deadline = Date.now() + 10000;
      while (terminals().some(t => closing.has(t.address) && t.state === "live")) {
        if (this.closed || this.motion.exiting) return;
        if (Date.now() >= deadline) throw Error("The Space closed, but its terminals are still running.");
        await c.sleep(50);
      }
      if (this.closed || this.motion.exiting) return;
      if (JSON.stringify(await this.checkoutRisk()) !== JSON.stringify(risk))
        throw Error("The checkout changed while the Space was closing. Reopen it to review the changes.");
      if (this.closed || this.motion.exiting) return;
      await git(this.repo.commonDir, ["worktree", "remove", ...(this.dirty || risk.hasModules ? ["--force"] : []), "--", this.repo.top], this.on, [], 600000);
    });
  }

  key(event, cx) {
    clearScrollHover(this);
    const key = event.keystroke ?? event.key;
    if (key === "escape" || key === "cmd-.") this.dismiss(cx);
    else if (event.is_held) return;
    else if (this.action === "remove" && (key === "enter" || key === "cmd-enter")) this.submitRemove(cx, key === "cmd-enter");
    else if (this.action === "open" && (key === "up" || key === "down")) {
      const n = this.shown().length;
      if (n) { this.at = (this.at + (key === "down" ? 1 : n - 1)) % n; scrollToItem(this.scroll, this.at + 1); cx.notify(); }
    } else return;
    cx.stop_propagation();
  }

  render(cx) {
    if (this.closed) return null;
    windowVisible();
    const t = palette({ dialog: true }), look = glassLook(t), material = glassMaterial(t, look);
    const open = this.action === "open", remove = this.action === "remove";
    const label = open ? "Open Worktree" : remove ? "Remove Worktree" : "Create Worktree";
    const actionTitle = open ? "Open Worktree" : "New Worktree";
    const title = remove ? `Remove Worktree${this.spaceName ? " " + this.spaceName : ""}?`
      : this.repo?.name ? `${actionTitle} of ${this.repo.name}` : actionTitle;
    const radius = 24;
    const errorVersion = this.errorVersion;
    let caption = this.createdPath ?? this.repo?.top ?? "";
    if (this.action === "new" && !this.createdPath && this.root) {
      const destination = this.destination(this.text.trim());
      caption = destination ? tilde(destination, this.userHome)
        : `Checks out an existing branch or starts a new one in ${tilde(join(this.root, this.repo.name), this.userHome)}/`;
    }
    const destructive = remove && !this.spaceClosed;
    const guarded = Boolean(this.dirty || this.unpushed.length);
    const primaryFg = destructive ? material.dangerForeground : t.accent_foreground;
    const button = (id, title, primary, enabled, click) => focusHalo(h_flex().id(id).role("button").accessibility_label(title)
      .track_focus(primary ? this.confirmFocus : this.cancelFocus).tab_stop(enabled).disabled(!enabled)
      .h(32).px(12).items_center().justify_center()
      .when(primary && destructive, el => el.font_semibold()).when(!primary || !destructive, el => el.font_medium())
      .bg(primary ? (destructive ? material.dangerFill : t.accent) : t.raised)
      .text_color(primary ? primaryFg : t.foreground)
      .opacity(enabled ? 1 : 0.5)
      .on_key_down((e, c) => {
        const key = e.keystroke ?? e.key;
        if (key !== "enter" && key !== "space") return;
        c.stop_propagation();
        if (enabled && !e.is_held && !this.closed && !this.motion.exiting) click(c);
      })
      .when(enabled, el => el.cursor_pointer().hover(style => primary ? style.opacity(0.9) : style.bg(t.hover))
        .active(style => style.opacity(0.75)).on_click((_e, c) => click(c))).child(title),
      t, 12, { color: primary ? primaryFg : undefined });
    const card = glassSurface(v_flex().id("worktree-card").size_full()
      .role(destructive ? "alert_dialog" : "dialog").accessibility_label(title), t, radius, "dialog", el => el
      .child(v_flex().relative().size_full().min_h(0).when(open, s => s.py(12)).when(!open, s => s.p(12)).gap(10).text_color(t.foreground).text_size(13)
        .child(h_flex().when(open, el => el.px(12)).items_center().gap(8).child(div().min_w(0).truncate().tooltip(title).font_semibold().child(title))
          .when(this.loading || this.busy, box => box.child(activityIndicator(t).size(14))))
        .when(Boolean(this.input && !this.createdPath), box => {
          const input = this.shake.wrap("worktree-input-shake", () =>
            field(Input.new(this.input).accessibility_label(this.inputLabel).h(36).px(12).items_center(), palette({ dialog: true }), this.focused, { radius: 12 }), cx, t);
          return box.child(open ? div().px(12).child(input) : input);
        })
        .when(open, box => box.child(this.renderList(t, look)))
        .when(!open, box => box.child(v_flex().id("worktree-details").flex_1().min_h(0).overflow_y_scroll().gap(8)
          .child(div().flex_none().whitespace_normal().when(!remove, el => el.text_size(12)).text_color(t.muted).child(caption))
          .when(guarded, area => area.child(div().id("worktree-warning").flex_none().whitespace_normal().rounded(12).p(8)
            .bg(withAlpha(t.blocked, "24")).text_color(t.foreground)
            .child([this.dirty && "Uncommitted changes will be lost.", this.unpushed.length && "Unpushed submodule commits: " + this.unpushed.join(", ")].filter(Boolean).join(" "))))
          .when(destructive && this.ready, area => area.child(div().flex_none().whitespace_normal().text_color(t.muted).child("Closes this Space and deletes its checkout. The branch stays.")))))
        .when(Boolean(this.error), box => {
          const pill = errorPill("worktree-error-pill", this.error, t, look, { entering: this.errorEntering });
          return box
            .child(open ? div().px(12).child(pill) : pill)
            .when(this.errorEntering, area => area.child(prime(`worktree-error-enter-${errorVersion}`, c => {
              if (this.closed || this.motion.exiting || !this.errorEntering || errorVersion !== this.errorVersion) return;
              this.errorEntering = false;
              c.notify();
            })));
        })
        .when(open, box => box.child(div().px(12).text_size(11).text_color(t.muted).child("↑↓ Select · ↵ Open · Esc Dismiss")))
        .when(destructive && this.ready && !this.busy, box => box.child(div().text_size(11).text_color(t.dim)
          .child(guarded ? "Select Remove Worktree or ⌘↩ to confirm. Esc or ⌘. cancels." : "Return confirms. Esc or ⌘. cancels.")))
        .when(!open, box => {
          const primaryLabel = this.spaceClosed ? "Reopen Space" : this.createdPath ? "Open Existing Checkout" : label;
          const primaryEnabled = this.spaceClosed || this.createdPath
            ? !this.busy
            : Boolean(this.available() && !this.targetChanged && (remove || this.text.trim()));
          const primary = this.spaceClosed ? button("worktree-reopen", primaryLabel, true, primaryEnabled, c => this.perform(c, () => this.openPath(this.repo.top)))
            : this.createdPath ? button("worktree-retry", primaryLabel, true, primaryEnabled, c => this.retryOpenCreated(c))
            : button("worktree-confirm", primaryLabel, true, primaryEnabled,
              c => remove ? this.submitRemove(c, true) : this.submitCreate(c));
          const cancel = button("worktree-cancel", this.busy ? "Dismiss" : "Cancel", false, true, c => this.dismiss(c));
          return box.child(worktreeFooter(primary, cancel, { stack: remove || narrowDialog() || primaryLabel.length > 16, primaryDisabled: !primaryEnabled }).pt(2));
        })));
    const shell = div().size_full().min_h(0).p(DIALOG_SHADOW_PAD).track_focus(this.handle)
      .when(open, el => el.on_mouse_down_out((_e, c) => { if (!this.busy) this.dismiss(c); }))
      .on_key_down((e, c) => this.key(e, c)).child(card);
    return this.motion.render("worktree", shell);
  }

  renderList(t, look) {
    const rows = this.shown(), height = 44, rowRadius = Math.min(height / 2, 12), candidates = spaces(), all = panes();
    const handleH = Number(this.scroll?.viewport_size?.()?.height ?? 0);
    const viewH = this.listHeight > 0 ? this.listHeight : (handleH > 0 ? handleH : 0);
    const totalH = rows.length * height;
    const scrolls = viewH > 0 ? totalH > viewH + 1 : totalH > 260;
    clearScrollHover(this, "worktrees", key => scrolls && rows.some(row => row.path === key));
    const inset = 12;
    const pill = this.highlight.render("worktree-selection", rows[this.at] ? { top: this.at * height, height, left: inset, right: inset, radius: rowRadius, scope: this.text } : null, t, look, { snap: this.snap });
    this.snap = false;
    return div().id("worktrees-viewport").relative().flex_1().min_h(0)
      .on_size_change((size, c) => {
        if (this.closed || this.motion.exiting) return;
        const logicalH = Number(size?.height ?? 0) / safeZoom();
        if (!(logicalH > 0)) return;
        const prev = this.listHeight;
        this.listHeight = logicalH;
        if (prev !== logicalH && scrolls !== (totalH > logicalH + 1)) c.notify();
      })
      .on_hover((hovered, c) => setScrollbarHover(this, "worktrees", hovered, c))
      .child(v_flex().relative().size_full().id("worktrees").px(inset).overflow_y_scroll().track_scroll(this.scroll)
        .on_scroll_wheel((_e, c) => {
          if (!scrolls || this.closed || this.motion.exiting) return;
          this.lastWheelAt = Date.now();
          this.snap = true;
          trackScrollThumb(this, "worktrees", this.scroll, c, null, "vertical", false, true, _e?.delta);
        })
        .when(Boolean(pill), list => list.child(pill))
        .children(rows.map((row, i) => {
          const there = this.spaceFor(row, candidates, all), minutes = Math.max(1, Math.floor((Date.now() / 1000 - row.at) / 60));
          const age = minutes < 60 ? minutes + "m" : minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d";
          return v_flex().id("worktree-row-" + i).role("button").accessibility_label(row.path).h(height).px(14).rounded(rowRadius).justify_center().flex_none().cursor_pointer()
            .on_hover(scrollHover(this, scrolls && "worktrees", row.path, (hovered, c) => {
              if (!hovered) return;
              const index = this.shown().findIndex(item => item.path === row.path);
              if (index < 0 || this.at === index) return;
              this.at = index;
              c.notify();
            }, false, null, () => this.busy))
            .on_click((_e, c) => this.openSelected(c, row))
            .child(h_flex().gap(8).child(div().flex_1().truncate().child(row.branch ?? "Detached HEAD"))
              .child(div().text_color(t.muted).child(row.primary ? "Primary" : "Worktree"))
              .child(div().text_color(there ? t.accent : t.muted).child(there ? "Open" : row.at ? age : "")))
            .child(div().truncate().text_color(t.muted).child(tilde(row.path, this.userHome)));
        }))
        .when(this.ready && !rows.length, list => list.child(div().p(8).text_color(t.muted).child("No matching worktrees."))))
      .when(isScrollThumbActive(this, "worktrees") || (scrolls && this.hoveredScrollbars?.has("worktrees")), el => el.child(
        pillScrollbar(Scrollbar.vertical("worktrees"), {
          id: "worktrees", handle: this.scroll, t,
          top: 4, bottom: 4, right: scrollSideInset, visible: scrolls, mode: "always", view: this,
        })));
  }
}
