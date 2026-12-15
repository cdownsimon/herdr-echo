import { View } from "gpui-kit";
import { checking, closeOverlay, props, spaces, shared, setShared, nextCommand, run } from "herdr";
import { afterRender, windowVisible, inspectorShown } from "./hig-ui.js";
import { Graph } from "./graph.js";
import { openDiff } from "./preview.js";
import { SourceControl } from "./source-control.js";
import Changes from "./changes/main.js";
import { Menu } from "./menu.js";
import { Dialog } from "./dialog.js";
import { Update } from "./update.js";
import { Settings } from "./settings.js";
import { acquireSourceSnapshots, releaseSourceSnapshots, warmSourceSnapshots } from "./source-snapshots.js";

// One mod, several roles: the graph (a panel or a pane), and over the window the
// right-click menu, the dialogs its actions ask first, the update window and
// the Manygit settings (props.role).
export default class SourceControlMod extends View {
  init(_props, cx) {
    this.closed = false;
    const p = props() ?? _props ?? {};
    if (p.role === "snapshots") {
      this.snapshots = true;
      acquireSourceSnapshots(this, "background");
      if (checking()) return;
      // The selected panel mounts before the first speculative pass.
      this.snapshotsTimer = cx.timer.every(1000, c => {
        if (this.closed) return;
        this.warming = true;
        this.warmSnapshots(c, true);
      });
      cx.spawn(async () => {
        while (!this.closed) {
          const cmd = await nextCommand();
          if (this.closed) return;
          if (["refresh", "commit", "flat", "tree", "inline", "split"].includes(cmd) && !inspectorShown("source-control")) {
            const key = "echo-git.pending-commands";
            setShared(key, [...(shared(key) ?? []), cmd]);
            run("echo-chrome.show-source-control");
          }
        }
      });
      return;
    }
    if (p.role === "open-diff") {
      if (checking()) return;
      cx.spawn(async () => {
        try {
          const space = spaces().find(space => space.active && space.id === p.space);
          if (space && p.source?.cwd && p.selection?.path) openDiff(space, p.source, p.selection);
        } finally {
          closeOverlay(p.overlay);
        }
      });
      return;
    }
    if (p.mode === "diff" || p.pane || (p.overlay && !p.role)) {
      this.part = new Changes();
      this.part.init(p, cx);
      return;
    }
    const roles = { menu: Menu, dialog: Dialog, update: Update, settings: Settings, graph: Graph };
    const Part = roles[p.role] ?? SourceControl;
    this.part = new Part();
    this.part.init(cx);
  }

  close(cx) {
    if (this.closed) return;
    this.closed = true;
    this.renderTimer?.cancel?.();
    this.renderTimer = null;
    this.snapshotsTimer?.cancel?.();
    this.snapshotsTimer = null;
    this.warming = false;
    if (this.snapshots) releaseSourceSnapshots(this, { lane: "background" });
    this.part?.close?.(cx);
  }

  warmSnapshots(cx, timer = false) {
    const hover = shared("echo.inspector-hover");
    const settled = shared("echo.inspector-settled");
    const key = JSON.stringify([hover?.space ?? hover?.id, hover?.at, settled]);
    if (!timer && key === this.warmKey) return;
    this.warmKey = key;
    warmSourceSnapshots(cx);
  }

  render(cx) {
    if (this.closed || (!this.part && !this.snapshots)) return null;
    windowVisible();
    if (this.warming && windowVisible()) afterRender(this, cx, c => this.warmSnapshots(c));
    return this.part?.render(cx) ?? null;
  }
}
