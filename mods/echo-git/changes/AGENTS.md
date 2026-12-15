# Source Control changes and diffs

Better Changes modules used by the Echo Source Control mod. Runtime settings and shared state use the echo-git namespace.
Keep the original `better-changes` folder unchanged. The original diff
registry is read only when following an existing original diff pane. See
README.md for the styling.

Version 2.5.0, locally patched. Preserve these local patches before running any
upstream installer or synchronization script; keep changes in this folder scoped.

## Custom patches on top of 2.5.0

- Sidebar `props.hoverScrollbars` defaults to false. Liquid Glass opts in. The scroll owner keeps its stable ID. Its viewport mounts a native `Scrollbar` in `always` mode on pointer entry and removes it immediately on exit. Other layouts retain their default scrollbar policy.
- Sidebar `props.bordered` defaults to true. Liquid Glass passes false to
  remove its inner outline while keeping rounded clipping and scroll-edge shading.
  `main.js` passes it through `views/sidebar.js` to `InspectorFrame` in `views/ui.js`.
  Keep this separate from `framed: false`, which also removes inspector rounding
  for diff content already hosted in a native pane.
- `material.js` `opaqueContent` gives the diff view its own opaque
  `t.surface` backing rounded to the containing native pane frame (bottom
  corners when the header is on top): the native pane frame is opaque too,
  and the diff supplies the opaque reading surface itself. Keep the backing
  opaque and its rounding aligned to the frame rather than relying on the
  layout pane background.
- `views/diff.js` `scrollsTogether` — side-by-side horizontal scrolling lives on
  a plain `div` (`#diff-split-x`) wrapping the virtual list, which is
  `.overflow_x_hidden()`. Native `v_virtual_list` does **not** wire pointer
  handlers (`gpui-kit.d.ts`); never attach `.on_scroll_wheel` to it, and do not
  add per-row handlers. The handler consumes only `delta.x` or Shift+`delta.y`;
  plain vertical wheel stays with the list's native scrolling.
- `views/sidebar.js` `renderHistory` — distinguishes the four states:
  repository/commit errors first, then `No Git repository selected` without a
  root, `Loading history…` only while a read is actually pending, and
  `No commits yet` for a valid repository without HEAD.

## Tests and checks

```sh
node --experimental-default-type=module --experimental-vm-modules --test changes/tests/*.test.mjs
herdr-app check .
```

Run these commands from the parent `echo-git` mod directory.

`tests/regression.test.mjs` runs the real ES modules under Node's VM module
loader with stub gpui-kit/gpui-base builders and a routed `exec` stub. Only
the locale regression runs a real, read-only Git probe in an empty temp folder.
