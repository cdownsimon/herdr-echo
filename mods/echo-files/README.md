# Echo Files

Clone of `better-files` 1.5.0 (pinned at `ffbdb6d3`), made for the
`echo` layout. Echo keeps its pane registry separate. It includes the read-only native `Editor` for ordinary files, the
bounded Databricks-style notebook preview, hover-only scrollbars, and the dual
registry follow.

## What differs from `better-files`

- Shared state is namespaced to `echo-files.*`: its own viewer
  registry, editors list, cache folder and settings never touch the original
  mod's keys. `files/reads.js` additionally *reads* the original
  `better-files.viewers` registry when a `better-files` pane is focused, so the
  tree follows those file tabs too — it never writes or prunes it.
- `material.js` adds the preview glass surface (`glassMaterial`, `segmented`).
  With `props.glassInspector` the sidebar paints the glass layer instead of the
  theme background, and its controls take the segmented translucent shapes.
  The central viewer paints its own opaque reading background via `opaqueContent` (material.js), rounded to the native pane frame.
- Refresh scheduling is coalesced: Files groups background notifications in
  a fixed 750 ms window, keeps at most one follow-up refresh pending, and
  leaves the Refresh icon still during automatic reads. Clicking Refresh or
  sending its refresh command shows progress and bypasses the delay; if a
  read is already running, one immediate manual follow-up runs after it.
  Initial loading and folder navigation remain immediate. Folder changes
  and close cancel pending timers and watches; stale reads cannot update
  the current folder.
- Space switches paint the destination immediately: `location()` is a pure
  read that never borrows a stale focus from the old space, and while the
  committed tree lags the live space the sidebar shows the destination
  badge — with the folder's kept listing when one exists, or a quiet
  placeholder, never the previous space's rows, error or composer. A
  per-location post-layout marker (`files-follow-<key>`) commits the new
  root at paint time, so the 300 ms `follow` poll is only a fallback; a
  late callback re-checks the live place before reading. Rows captured by
  an outlived frame go inert, so a stale click cannot open an old-space
  name in the new root. Visited folders keep a bounded in-memory snapshot
  of top-level metadata (no file contents) that paints on revisit while a
  live re-read verifies it; a failed re-read discards the cached rows for
  the real error. A cold first read stays quiet for 300 ms before a
  "Loading folder…" hint, and inactive local spaces are gently
  pre-listed in the background — one directory at a time, never remote
  machines, never file contents or Git state; a visit always wins over a
  late warm reply.
- Image and Markdown-attachment previews are copied through a per-viewer
  `files/preview-images.js` cache under `cache/echo-files/`
  — outside the watched mods folder, which is why the location moved. Names
  are random per viewer and versioned per write; unchanged bytes keep the
  copy on screen, removed attachments and closing tabs retire theirs, and
  the cache only ever deletes files it created.
- Standalone image tabs zoom on the fitted plane (0.25–8×): pinch or
  Ctrl/Cmd-scroll magnifies around the pointer, a notched wheel zooms,
  precise two-finger scrolling and a left-drag pan while enlarged, and a
  double-click fits the image again. Opening another file refits; inline
  Markdown pictures are unchanged.
- Local PDFs preview one raster page at a time through `render_pdf.py`
  (Python 3 plus Poppler's `pdfinfo` and `pdftocairo`): a
  Previous / Page n of N / Next bar, the same gesture zoom, pan and
  double-click-to-fit as pictures, and a stat-fingerprint check so an
  unchanged file repaints nothing. Each viewer owns a private
  `pdf-view-*` session directory under the same cache — pages render
  there at up to 2048 px for sources up to 128 MiB, and closing or
  switching retires the whole session immediately instead of waiting on
  a render in flight. A swipe or quick roll of the wheel turns one page;
  another can turn when you lift and touch again or after 250 ms
  without real scroll motion. Pinch or Ctrl/Cmd-scroll to zoom. When
  enlarged, scroll to pan, then pause before scrolling again at the
  top or bottom to turn the page. Click the page to use the Up and
  Down arrow keys for single-page steps. This is a deliberate single-page reader, not a continuous
  scroll: up to ten completed pages are remembered per open viewer and
  one neighbor warms on the next turn — a pending raster may
  transiently exist on disk; nothing is shared or permanent and a
  first open is not faster. The current page stays on screen while its
  replacement renders *and* until the host has decoded the new raster:
  a PNG on disk is not yet a painted page, so nothing ever flashes a
  blank frame — a slow turn only notes itself in the toolbar. Missing tools or a password-protected file fall
  back to the default app; remote files are unsupported. There is no
  text selection, search, links, forms or execution. The collapsible
  Pages rail opens by default at widths of 640 px or more. Click a page
  or enter its number and press Enter; a jump skips intervening pages
  and the list never renders thumbnails.
- Closed `mermaid` code fences in a local Markdown preview render inline
  as PNG diagrams through `render_mermaid.py` and the `mmdr` binary
  (mermaid-rs-renderer 0.3.1 — install it yourself, for example into
  `~/.local/bin`; the mod never downloads anything). One render runs at a
  time per viewer, up to sixteen diagrams per file, and the helper
  re-checks the file while each job waits so a moved or edited fence can
  never draw under stale coordinates. A flat state chart whose every
  transition is labelled is laid out by a local Graphviz `dot` instead
  when one is installed — still optional, still local — because it
  reserves real room for edge captions; every other source stays with
  `mmdr`. Rasters live under
  `cache/echo-files/` as `mermaid-*.png`, at up to 2× the
  natural size and a 2048 px side cap, and retire with the diagram or the
  tab. A diagram wider than the inspector scrolls sideways at natural size
  rather than shrinking its text, and the reserved height keeps the
  Markdown that follows it reachable. Anything that cannot render — no
  `mmdr`, unsupported syntax, a remote machine — keeps the original
  fence as source with a short note. A diagram wider than the pane scrolls
  sideways natively: a fixed-width frame around it routes each wheel or
  trackpad gesture by direction, so horizontal swipes pan the diagram and
  clearly vertical ones keep scrolling the document — a deliberate turn
  switches owners mid-gesture, and momentum keeps its axis until the next
  gesture starts. The whole preview's scroll offset also clamps when a
  reflow shortens the document, so a resize never strands a reader
  mid-document on blank space.
- Every Markdown block uses the pane width with 24 px side margins and
  15 px body type. Closing Files expands the document; reopening it
  reflows the same blocks. On a width change the reader asks Herdr to
  keep the last wheeled or navigated block visible. Images retain their
  proportions; oversized diagrams and wireframes pan inside the pane.
  Tables are recognised conservatively: an isolated
  paragraph with matching header/delimiter/body column counts, while
  indented, listed, quoted or ambiguous layouts — and any document with
  reference link definitions — stay native Markdown.
- Rendering stays cheap on a poll: an unchanged file re-checks only its
  pictures (which notify on their own) and never repaints, and code-card
  rows are compact same-kind token runs rather than a view per word, so
  Find's amber marking still lands inside a token without re-lexing.
- Top-level GitHub-style `NOTE`, `TIP`, `IMPORTANT`, `WARNING` and `CAUTION`
  blockquotes render a labelled callout, with Markdown preserved in its body.
  A closed `carousel` fence containing one local Markdown image per slide
  (separated by `<!-- slide -->`, up to 16 slides) shows one picture at a time.
  Previous/Next switch pictures; Find can reveal a slide by its caption.
  Unsupported or mixed remote/local slide content stays literal code.
- Other closed, top-level fences (backticks or tildes, closed by the same
  character at the same or greater length) render as flat code cards:
  a language header — `javascript`, `typescript`, `python` and `shell`
  fold to `js`/`ts`/`py`/`sh`, unknown names stay literal — a Copy
  button that writes the exact source bytes, a per-card "Select text"
  toggle for native selectable Markdown, and the notebook's token
  colours (preview type floors at 15 px in both modes). Find marks the
  exact hit span in amber in the highlighted view; in selectable mode or
  the big-fence fallback it can only flag the containing card.
  Fences past 200 lines or 16 000 characters fall back to native
  selectable Markdown with the same header and Copy. Indented, listed,
  quoted or unclosed fences stay native Markdown, as do ordinary fences
  in documents with reference link definitions. A `text` fence holding a
  `+---+`/`|…|` ASCII wireframe is a fixed-width picture instead: its
  strip keeps the drawing's real column count, panning horizontally when
  it is wider than the reading column —
  wrapping it would break the box.
- Consecutive image-only lines — adjacent `![alt](path)` pictures,
  `[![alt](img)](link)` wrapped ones or standalone `<img src alt width>`
  tags — renders as a wrapping row; a linked item still follows its
  link, and an explicit width is honoured up to a cap. URLs, `//host`
  paths, non-image targets and anything inside a fence, list or table
  stay inert text, and nothing is ever fetched off this machine.
- Links between Markdown files keep a bounded trail (24 entries per
  viewer): a Back button in the toolbar returns to the file and scrolls
  to the chunk the link left, once that file's own preview is laid out.
  Web links and other file links are untouched, and picking a file in
  the tree clears the trail.
- The sidebar's search-icon button (`files-mentions`, "Open mentioned
  file") runs `echo-tabs.open-mentioned`. It scans the
  focused terminal's recent output, including quoted paths with spaces.
  It ignores web URLs. ↑↓ choose a row, Enter opens a preview tab, Cmd+Enter
  (Ctrl+Enter elsewhere) splits it into the tab's one reusable Files
  companion pane, and Escape closes. A typed path is checked the same
  way. The **Use Codex history for Mentioned Files** switch in Settings →
  Look → Echo options is off by default. When enabled for a local Codex
  pane, the picker also checks recent messages and changed filenames in
  the local Codex history. It verifies the
  foreground program and requires exactly one unarchived conversation
  matching the terminal title and working directory. If the match is
  ambiguous or the history is unavailable, only terminal results appear.
  Codex results bypass the terminal cache so changing conversations
  cannot reuse the previous list. Remote panes use terminal output only.
- Find (`Cmd+F` or the magnifier, the last icon in the viewer toolbar)
  opens a single-row popup beside the button without moving the document: literal case-insensitive
  matching, `n / m` counter, Enter/Shift+Enter or the arrows to step, Esc
  or a click away to close, and the location and nearby text on the counter's
  tooltip — plus an inline `line:col` beside the counter when the popup is
  wide enough. Ordinary source files, JSON, Markdown Code and notebook
  Source keep their retained native editor: the active hit is its
  selection, which becomes visible as soon as focus returns to the editor
  (typing or stepping never steals focus; closing Find or Esc restores
  it). With the Git gutter enabled, Find uses the existing line rows: it
  centres the matching row and marks the span without changing renderers.
  Extending or trimming a query keeps the current occurrence if it still
  matches. Rendered Markdown scrolls its
  paragraphs and marks the hit inline where safe — never inside code,
  links or HTML; diagrams and images are never matched. Rendered notebook
  cells outline the active cell and report its `Cell N · line:col`; code
  and raw-Markdown cells mark the exact hit span inline, and a hit on
  another page or in a collapsed cell reveals it once — refining the query
  never re-jumps. Inside a cell taller than the viewport the hit's own
  code line scrolls into view: that one virtual row is quietly subdivided
  into slices of the same total height (the cell itself never changes
  size), while a rendered-Markdown cell keeps its card outline. A PDF or an image says it has no searchable text —
  nothing is scanned, uploaded or OCR'd — while a remote file searches
  only the text already in memory, and the search never edits or changes
  what the file shows.
- Rich local document, presentation, spreadsheet, database, and archive
  previews run self-contained via `read_rich_file.py`, `office_readers.py`,
  `parquet_reader.py`, and `macos_draw.py` using only stock `/usr/bin/python3`
  stdlib and built-in macOS frameworks (with private `rich-view-*` cache
  sessions under `cache/echo-files/` — zero LibreOffice,
  Pandoc, Poppler, `openpyxl`, `PyYAML`, or `pyarrow` required):
  - `.docx`, `.doc`, `.rtf`, `.odt` open in reflowable **Reader** mode
    (headings, tables, lists, extracted embedded images, drag-select copy,
    and `⌘F`), using pure-Python OOXML/ODF readers and macOS `/usr/bin/textutil`.
  - `.pptx`, `.ppt`, `.odp` open with a **Slides | Text** switcher:
    native macOS CoreGraphics/CoreText slide rasterization (zero LibreOffice
    and zero Dock icon flash) alongside instant pure-Python slide text &
    speaker-notes extraction (including OLE2 `.ppt`) with **Copy Slide** and
    **Copy All**.
  - `.xlsx`, `.xls`, `.ods`, `.sqlite`, `.sqlite3`, `.db`, `.parquet`
    render in a virtualized sticky-header **Data Grid** (`views/data-grid.js`)
    with clickable Sheet or Table tabs, column type hints, 3-state column
    sorting, numeric right-alignment, `⌘F` row reveal, and **Copy Row /
    Copy TSV / Copy Markdown**, using pure-Python streaming XLSX, BIFF8 XLS,
    ODS, SQLite, and Apache Parquet (Uncompressed/Snappy/Gzip/LZ4/Zstd) readers.
  - `.zip`, `.tar`, `.tgz`, `.tar.gz`, `.tar.bz2`, `.tar.xz` inspect archive
    contents without extraction (header-only for `.zip` and `.tar`; bounded
    stream inspection for compressed `.tar.*`) with compression stats,
    virtualized listing, `⌘F`, and **Copy Path / Copy File List**.
- Structured text files gain a **Preview | Code** toggle (defaulting to
  Preview, preserving raw source + Git hunks in Code):
  - `.csv`, `.tsv`, `.tab` parse with an RFC-4180 parser into the unified
    virtualized **Data Grid**.
  - `.json`, `.jsonc`, `.jsonl`, `.ndjson`, `.xml`, `.yaml`, `.yml`,
    `.toml`, `.plist` (raw source in Code mode for XML plists; converted XML
    in Code mode for Apple binary `bplist00`) render in a virtualized
    **Interactive Collapsible Tree** (`views/tree-data.js`) with Expand All /
    Collapse All, type-colored values, JSONPath/XPath bar, `⌘F` search
    auto-expanding ancestors, and **Copy Path / Copy Value**. YAML 1.2 and
    TOML 1.0 parse in pure JS (`yaml-toml.js`) for both local and remote files.
    `.svg` stays an image.
- Local video (`.mp4`, `.mov`, `.m4v`, plus `.webm`, `.mkv`, `.avi` when optional
  `ffmpeg` is installed) and audio (`.mp3`, `.m4a`, `.wav`, `.aac`, plus `.flac`,
  `.ogg` when optional `ffmpeg` is installed) preview via
  `render_media.py` (`media-view-*` session dirs) using macOS native
  `AVFoundation`/`CoreMedia`/`CoreGraphics` + `/usr/bin/afplay` (zero Dock
  icon; optional `ffmpeg` fallback strictly for non-Apple containers):
  zero-flicker 1 px decoded video frames, 8-thumbnail filmstrip, interactive
  timeline scrubber, audio waveform visualization, `Space` Play/Pause,
  `←`/`→` ±2 s seek, `1×`/`1.5×`/`2×` speed, Loop, Mute, **Copy Info**,
  and automatic playback pause + `afplay` stop on tab hide,
  file switch, or close.
- Local PDFs preview via macOS native `CoreGraphics` (`macos_draw.py` /
  `render_pdf.py`, zero `AppKit`/`PDFKit` and zero Poppler requirement) for
  both raster rendering (up to 2048 px long side) and **Copy Page** text
  extraction (`CGPDFScanner` + `/ToUnicode` CMap).
- Universal Copy works across every preview surface: drag-select text in
  Markdown, `.docx` Reader, Slide Text, and Notebook Markdown cells via
  `on_selection_change` + `⌘C` (`EchoFileViewer && !Input && !Editor`,
  leaving native `Editor` and Find `Input` untouched) or `#viewer-copy`
  (`Copy Selection` / `Copy` with 1.5 s `Copied` feedback); Markdown tables
  include **Copy TSV** and **Copy Markdown**; Git-gutter code (`linesView`)
  supports click and Shift-click line-range selection without breaking
  changed-hunk expand/collapse; PDF adds **Copy Page** via native
  `CoreGraphics`; and Notebook cell Copy buttons flash `"Copied"`.
- Preview error, caution, and empty states use an embedded `EmptyState`-aligned
  `PreviewNotice` layout directly on the viewer background (bare 28 px glyph,
  title, muted message, optional monospace diagnostic pill, and flat pill
  recovery actions such as **Switch to Code**, **View Source**, or **Retry**).
- The top-right viewer actions capsule hosts a single unified suffix-smart
  **Open in** control (`open-apps.js` + `read_rich_file.py --warm-open-apps`):
  macOS LaunchServices app discovery pre-warms all common suffix families once
  at startup (with a one-time fallback only for uncached exotic binary
  suffixes), displays the primary suitable installed app directly on the button
  (e.g. `Open in Preview`, `Open in Word`, `Open in PowerPoint`, `Open in
  Numbers`, `Open in VS Code`, or `Open in Finder`), and merges code editors,
  native document/media apps, and **Show in Finder** into one menu.
- Other shape/fill choices are preview styling only; Git marks, the
  read-only editor and notebook behavior are unchanged from the pinned
  copy.
