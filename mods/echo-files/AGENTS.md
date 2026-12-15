# Echo Files

Styling clone used by the `echo` layout. Runtime settings, caches and
shared state use `echo-files`. The original `better-files` folder stays unchanged. Its
viewer registry is read only when following an existing original file pane.
See README.md for the styling.

Pinned copy of `better-files` 1.5.0 from
`github.com/munza/herdr-mods` at commit
`ffbdb6d36d28e2d2bda4705fd7eca5bf7d283c2b`, plus a read-only local notebook
preview embedded in the central file viewer and one Git hardening fix.

## Pin / revert

- Source of truth: the audited tree of that commit (`snapshot.json` in
  `tests/` records its Git tree; `tests/upstream.test.cjs` verifies
  `syntax.js` is the pinned blob shared with Better Changes).
- Do not run upstream `sync.sh`; there is no auto-update. To revert,
  point the layout's Files block `content.mod` back to `files` (the
  stock mod is untouched), then this folder can be removed with approval.
- Companion diff integration uses `echo-git`; the
  original mods remain available for existing panes.

## Changes vs upstream

- Sidebar `props.hoverScrollbars` defaults to false. Liquid Glass opts in. The scroll owner keeps its stable ID. Its viewport mounts a native `Scrollbar` in `always` mode on pointer entry and removes it immediately on exit. Other layouts retain their default scrollbar policy.
- Sidebar `props.bordered` defaults to true. Liquid Glass passes false to
  suppress the inner outline while retaining rounded clipping and header
  dividers. `main.js` passes it through `views/tree.js` to `InspectorFrame` in
  `views/ui.js`; standalone/default rendering keeps its frame.
- `material.js` `opaqueContent` gives the central viewer its own opaque
  `t.surface` backing rounded to the containing native pane frame (bottom
  corners when the header is on top): the native pane frame is opaque too,
  and the viewer supplies the opaque reading surface itself. Keep the backing
  opaque and its rounding aligned to the frame rather than relying on the
  layout pane background.
- `views/viewer.js`: `core.fsmonitor=false` on every Git call in
  `readHunks`; `syncViewer`/`readFile`/`readHunks` compare the full
  `{on, root, path}` key; `readFile` routes local `.py`/`.ipynb` to
  `readNotebook`; `readHunks` skips notebook candidates; `newCode` accepts
  an optional language override; viewer actions/body branch on
  `notebookCandidate`; the upstream Keep-tab button is gone — a
  double-click on a file in the tree keeps the tab instead.
- `views/image-viewport.js`: standalone image tabs keep the native fitted
  picture, painted as a percent rect inside the clipped `image-viewport`
  element — pinch or Ctrl/Cmd-scroll (and an unmodified notched wheel)
  zooms 0.25–8× around the pointer, precise unmodified scrolling or a
  left-drag pans while enlarged, pointer up/exit ends the drag, and a
  double-click refits. `syncViewer` recreates the viewport on a real
  `{on,root,path}` switch so a new file starts fitted; same-path refreshes
  keep the transform. Inline Markdown pictures are unchanged.
- `render_pdf.py` + `files/pdf-preview.js`: local `.pdf`/`.PDF` files get
  a one-page raster preview. Each viewer owns a private session
  directory: `--new` allocates `pdf-view-*` under
  `cache/echo-files/` (0700), renders pass the token as
  a 6th CLI argument, and `--close <session>` retires it by renaming to
  `<session>.closed`, unlinking only strict `pdf-*.png` entries and
  `rmdir`-ing — a worker still mid-render writes to an unlinked inode
  and can never recreate the directory. `close()` marks closed and
  starts `--close` synchronously (the close window is ~250 ms; it must
  not await a render in flight). The render CLI
  `python3 -B render_pdf.py <abs-source> <page> <version|''> <total|0>
  <shown|0> <session>` fingerprints by `stat`, answers `{"same":true}`
  for an unchanged displayed page without touching Poppler, reuses the
  known page count while the fingerprint is unchanged, else runs
  `pdfinfo` (8 s, `LC_ALL=C`, arg list) and
  `pdftocairo -png -singlefile -scale-to 2048 -` (15 s, stdout to a
  `pdf-*` mkstemp in the session), re-checking the fingerprint before
  publishing. `render` never creates the session directory. Errors are
  fixed human-readable lines — Poppler stderr never reaches the caller.
  `PdfPreview` keeps `pending` as a flag (not a promise `close` waits
  on) and runs its async poll inside `cx.spawn` with the task's own cx;
  it clamps to the document, requires `out.page === min(requested,
  total)`, adopts version/total only for the page actually published,
  releases replaced/stale pages only inside its own session token, and
  resets the shared `ImageViewport` on a page change but not on a
  same-page refresh. `views/pdf-pages.js` uses a fixed-height virtual
  list and one retained jump input, both owned by the PDF viewer.
  `PdfPreview` also keeps an in-memory LRU of up to ten
  completed rasters (`cache`, keyed by page): `go`/`showCached` serve
  hits from memory without a render (still behind the decode gate
  below), `planPreload` warms exactly `page + direction`
  on the next event-loop turn after a publish or cache hit (one warm
  worker, no chaining), `go` onto a warming page promotes that worker
  instead of duplicating it, a version change or `fail` drops the
  whole map, and `close` cancels the timer and clears references —
  session teardown, not `rm`, reclaims the files. All publication
  paths funnel through `present`, which never swaps directly: the
  PNG is remembered but staged as `decode = {page, asset, epoch}` —
  a disk raster is not yet a painted page. `viewer.js` mounts an
  invisible 1 px probe (`div.pdf-decode` holding an inner
  `pdf-decode-<asset>` div with `on_size_change` over a
  natural-size `image`) only while a candidate exists; the host
  reports 0×0 until decoded, then the real size. Only a positive
  `finishDecode` under the live request and epoch swaps
  `asset`/`shown`, refits on a real page change (`lastPresented`),
  reveals the rail and plans the warm — so the prior raster, label
  and transform hold through slow turns and an undecoded PNG can
  never blank the canvas. Cache hits stage the same probe (the host
  controls texture eviction); re-visiting the displayed asset is
  immediate, `go` redirects/`clearCache`/`close` drop the candidate
  synchronously, `remember` protects the `shown` and `decode.page`
  keys, and a superseded candidate is released once untracked.
  `poll` names a staged candidate as the `shown` CLI argument so a
  stat answers `{same:true}` without re-rendering it. A turn still
  pending after 300 ms surfaces only as the `pdf-turn-status`
  toolbar hint (`armHint`/`clearHint`, canceled on publish,
  redirect, invalidation or close).
  `views/pdf-viewport.js` extends `ImageViewport`: unmodified scroll
  pages at most one page per uninterrupted scroll burst — a turn on
  the first notch or on a 40 px swipe spends the burst, and it re-arms
  250 ms after the last packet with real motion (`scrollBurst`; end
  and zero-delta packets never move that clock) or sooner when a
  genuinely new touch begins: a `started` at least 60 ms after an
  `ended`/`cancelled` packet (`RECONTACT`) clears the burst even while
  tail packets still arrive, a `started` inside 60 ms or without an
  end is just another packet. `ended`/`cancelled` spend the burst and
  stamp the first end only, modifiers and pinch block the burst so
  their unmodified tails can't page, and a mid-render or zoomed-edge
  swallow latches it too — synthesized momentum and rapid notch
  trains can't chain pages. While zoomed a pan still works on a
  blocked burst but marks it so the edge turn needs real quiet. The
  wheel handler lives on `pdf-scroll-surface`, a transparent
  absolute/inset-0 layer that is the topmost child of the persistent
  `image-viewport` frame throughout raster swaps and native decodes
  (`ImageViewport.render` takes an optional `wheelSurface`; without
  one the frame itself keeps the handler, unchanged for standalone
  images) — pinch, drag, click and the retained focus handle that
  gives unmodified Up/Down one-step paging stay on the frame — no
  global bindings. Ctrl/Cmd-scroll and pinch keep the shared zoom.
  Remote files are rejected before the helper; no text selection,
  search, links, forms or execution.
- `main.js`: notebook fields initialized in `initViewer`, released in
  `close()`, `notebookMethods` mixed into the prototype, `render(cx)`
  forwards `cx`; `initSidebar` restores `showHidden` from
  per-mod-copy `localStorage["show-hidden"]` (default `false`).
  `mod.json` sets `settings.gutter: false`, so ordinary files render in a
  read-only native `Editor` — colours, line numbers and text selection —
  instead of the diff-gutter view (inline change highlights/old lines off
  in the Files viewer only; the tree's Git marks and Better Changes are
  untouched). When settings land after the file read, the cached text
  becomes the editor directly — no re-read, no transport invalidation.
- Native editors keep concrete syntax colours from their creation.
  `views/viewer.js` records each editor's palette, language and focus in
  `editorStyles`. The existing `syncViewer` follow timer calls
  `syncEditorTheme` to refresh ordinary code and notebook Source editors
  only when that palette changes. It preserves retained text, selection
  and focus without reading the file again. Do not allocate editor state
  in render or rebuild it for an unchanged palette. Herdr 0.1.16 exposes
  neither a syntax-update setter nor editor scroll-position access, so
  switching palettes can reset the native editor's scroll position.
  The native editor API also exposes no inner gutter padding or indent-guide
  toggle. A live comparison confirmed that `Editor.new(state).pl(12)` moves
  the gutter and text together, leaving their internal gap unchanged.
  Do not add spaces to source text to simulate a visual inset: selection
  and copied text must remain faithful to the file.
- `views/tree.js`: `treeRows` skips `.*` entries unless `showHidden`; the
  filter is presentation-only — cached entries and expanded folders are
  preserved, so toggling never re-reads. The Files header has an
  eye/eye-off `files-hidden` toggle (icons `icons/eye*.svg`).
- `files/reads.js`: the directory script no longer excludes `.git`; all
  hidden names are listed and the tree filter decides visibility.
  `location()` resolves a focused better-files pane to the registry
  entry's file (`tab` + `space` match): the tree follows the file's
  `root` (or its parent folder) and `on`, so refocusing a file tab
  returns to where the file lives instead of keeping a terminal's
  folder; a focused terminal or a pane with no matching entry keeps the
  old behavior.
- `files/reads.js` refresh scheduling: one `treeSession` object per folder
  location is the identity for pending timers, the folder watch and
  in-flight reads — async guards compare `this.treeSession`, never the
  location string, so stale A→B→A completions cannot commit. Folder-watch
  and periodic-timer notifications go through `queueRefresh`: a fixed,
  non-sliding 750 ms batch window with at most one pending full reread,
  running quietly without the Refresh activity indicator. Manual refresh (the
  `files-refresh` button or the `refresh` command → `refresh(cx, true)`)
  shows progress and bypasses the window; a manual request while a read is
  in flight promotes it and runs one immediate follow-up instead of a
  parallel read, and background events never downgrade that priority.
  Initial loads and folder-follow refreshes stay immediate. Folder
  switches and `close()` call `stopTreeRefresh`: it clears
  `this.treeSession` first, then cancels the session's `cx.timer.after`
  Task via `Task.cancel()` and its `watchFolder` FolderWatch via
  `FolderWatch.cancel()` — cancellation resolves an empty batch, which is
  not a change. Remote folders register no local watch.
- `files/reads.js` `location()` is a pure read: it never assigns `this.place`
  (only `refresh` commits it on a key change) and ignores `focused()` data
  whose `space` is not the live active space, so a mid-switch focus cannot
  pin the tree on the old folder. `views/tree.js` `sidebarView` compares
  the live place key with the committed `this.key`: on mismatch it draws
  the destination badge — using the destination's kept listing when one
  exists, otherwise a quiet `files-switch-placeholder` body — while old
  rows, errors, the folder chooser and the composer stay hidden — plus a
  per-location `files-follow-<key>` `on_size_change` marker that calls
  `follow` at paint time and re-checks the live place first, so the 300 ms
  poll is only a fallback and dropped frames read nothing. Row click and
  context handlers capture `{key, treeSession}` and re-check at
  interaction time, making outlived rows inert instead of opening an
  old-space path under the new root; rows drawn from an uncommitted
  snapshot are likewise inert until the marker commits. `refresh` keeps a
  bounded `treeSnapshots` map (8 locations, ~5000 entries each) holding
  top-level listing metadata only — root, entries, expanded folder sets,
  marks and scroll — restored on revisit under the live session and still
  revalidated: the reread owns truth, so a failed root read clears the
  cached rows for the real error, and a changed listing notifies as soon
  as the root lands, before expanded folders or Git marks. Expansion
  always comes from the destination's own `saved` folder set first. A
  cold first read with no snapshot arms one per-session 300 ms
  `session.hintTask` before the placeholder admits "Loading folder…";
  leaving, finishing or closing the session retires it, and a stale
  callback cannot surface the hint in another folder. `warmTrees` runs on
  a 1500 ms timer and pre-lists at most one inactive local space's folder
  per tick — top-level names only, no watchers, expanded reads, Git or
  remote machines — capped at six deduplicated candidates with tried keys
  not re-attempted until the candidate set changes. Each candidate comes
  from the space's reported active tab (or its first tab, then its
  folder): the tab's focused or first cwd pane, a Files pane's registry
  root when the backing file is local — a lone Files pane counts even
  without focus or a cwd, so a remote-backed file yields no candidate.
  Only one warm read flies at a time; a foreground read wins the slot,
  and entering a key still being warmed marks it superseded — a late
  reply is discarded whenever the foreground visited its key or the
  candidate vanished, and a collapsed warm listing never displaces a kept
  expanded one. Same-key background reads never blank painted rows.
- `files/preview-images.js`: image and Markdown-attachment previews are
  copied through `PreviewImages`, one instance per viewer — independent of
  the `viewer` prop. Copies live only under
  `cache/echo-files/` with a random per-instance prefix and
  a fresh sequence name on every write, so a displayed file is never
  replaced and no prop text reaches a path. `cmp` short-circuits unchanged
  bytes (`same`); stale or failed candidates and replaced or evicted copies
  are deleted by explicit name only — no globs, no recursive delete.
  `close()` evicts every slot and awaits in-flight copy/delete work. The
  mod only ever writes outside its watched folder into this cache, and
  never removes pre-existing files.
- `files/mermaid-preview.js` + `render_mermaid.py`: a closed top-level
  `mermaid` fence in a local Markdown preview becomes one PNG rendered by
  the `mmdr` binary (mermaid-rs-renderer 0.3.1, installed manually — the
  mod never downloads it and renders nothing without it). Jobs run one at
  a time per viewer, keyed by the fence's own source and theme so
  identical diagrams share a raster and an unchanged poll is a few
  reference compares — never a subprocess. The helper re-reads the file's bounded lines and
  re-derives the fence fingerprint, so a block that moved or changed
  while queued is refused rather than drawn stale; sources over 32 KiB or
  512 lines, NULs, include directives and external image or file
  references are rejected. Rasters land
  under `cache/echo-files/` as `mermaid-*.png` at up to
  2× the natural size, capped at a 2048 px side, and only that basename
  shape with bounded dimensions is ever displayed. A reply that lands
  after the fence, file or viewer moved on releases only its own asset;
  remote files, missing tools and failures show the original fence plus a
  short note. Ordinary and unclosed fences always stay literal text.
  When the whole source is a flat state chart of `A --> B` transitions —
  at least one labelled, optional `direction` — `flat_state_dot` emits
  DOT for a local Graphviz `dot` at 192 dpi (generated `n0..` ids,
  distinct `[*]` start/end sentinels, backward-rank edges kept with
  `constraint=false`, labels wrapped at 23 chars and JSON-quoted) and
  the logical size is half the raster; any richer syntax, or a missing
  or failing `dot`, falls back to mmdr unchanged. Success renders at
  natural size inside a horizontal scroll owner, so a wide chart scrolls
  sideways instead of crushing its type.
- New: `notebook.js` (parser), `read_notebook.py` (bounded reader,
  `python3 <script> <path> [--source]`), `notebook-code.js` (`codeLines`
  numbered syntax fragments, `codeMarkdown` retained), `notebook-toc.js`
  (table-of-contents tree), `notebook-preview.js` (embedded component, no
  IO), `notebook-support.js` (`notebookMethods` mixin).
- Preview tabs (`shared("echo-files.viewers")` entries with
  `preview: true` on a live `echo-files` pane) use secondary text in `echo-tabs`, not here — this mod only maintains its registry
  (`preview: false` when a file is kept by a double-click in the tree).
- Notebook cells render as numbered, syntax-coloured rows of flex-wrapped
  token fragments: they wrap and grow to full height, so only the whole
  notebook scrolls. A headerless "Table of contents" column (one entry per
  cell; a markdown cell's first heading only — inner headings are ignored)
  starts closed at every width and toggles from the toolbar; its state is
  kept across resizes while the preview lives. The whole-file Source view
  stays a native read-only Editor.
- `line_height` units: a bare number is a line-height multiplier, not
  pixels — pass `"Npx"` for pixels (`h`/`min_h`/`top` do take numeric px).
- Code-cell line/fragment/gutter elements intentionally carry no element
  ids — hundreds of static ids per cell cost native bookkeeping on every
  scroll frame. Only interactive or looked-up elements keep ids (cards,
  body `code-N`, headers, TOC, jump markers).
- Notebook scrolling is viewport-only: each page cell is one retained
  `cx.new` entity (`NotebookCellView`, owns its own handlers/Markdown;
  `NotebookRootView` owns the model render). All rows are measured once in
  a plain scroll column (`measureRow`), then `v_virtual_list` mounts only
  visible entities inside handler-free row wrappers. Entity creation
  happens in init/event paths only — never in render or the range
  callback (it only mounts pre-created entities and records
  `firstVisible`). A font change sets `refreshCells` and re-renders the
  retained entities via a post-layout marker before re-measuring.
- Direct selection in coloured, numbered code cells is still pending.
  The user requires selection in the normal rendered view, not a separate
  plain-text selection mode. Herdr 0.1.15's generated `gpui-kit.d.ts`
  exposes `TextView.selectable`, but not Base's `SelectableText`,
  `TextSelectionHandle`, or `TextView.code_block_highlighter`. Upstream
  Base joins separate selection participants with newlines and omits
  whitespace-only copies, so a selectable TextView per token is not a
  source-faithful replacement. Do not remove colours, line numbers,
  wrapping, or viewport-only rendering to work around this API gap.
- `VirtualListScrollHandle.scroll_to_item(i, 'top')` is nearest-reveal in
  this host, not forced-top (native-proven; gpui-kit `list` ignores the
  handle entirely). Top alignment works by advertising only the target
  row's extent as viewport height, letting nearest-reveal top it
  (`jumpStage` phase 0 marker → `timer.after(0)` → scroll), then restoring
  real extents after the scroll layout (phase 1 marker clears
  `jumpPending`). Prefix extents stay real and a viewport-height end
  spacer is always last, so every cell top is reachable. Scroll
  requests also need notification of the view that renders/tracks the
  handle; a native animation alone did not apply queued requests in
  live tests.

## Prerequisites

- Node ≥ 22 (vm modules flag), Python 3 on `PATH` (the notebook reader and
  the `--source` preview), a running Herdr app for `check`. Mermaid
  previews need the `mmdr` binary (mermaid-rs-renderer 0.3.1) in
  `~/.local/bin` or on `PATH`; `tests/mermaid_test.py` skips its real-render
  cases without it, and its Graphviz cases without a `dot` binary.

## Verify

```sh
node --experimental-default-type=module --experimental-vm-modules --test \
  tests/*.test.mjs tests/*.test.cjs
python3 -m unittest discover -s tests -p '*_test.py'
herdr-app check .
```

Run these commands from this mod's directory.

`tests/upstream.test.cjs` stubs the notebook hooks out of scope
(`canReadNotebook` false); notebook behavior is covered by
`tests/integration.test.mjs`.
