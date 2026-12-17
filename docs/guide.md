# Using Echo

## Find a workspace or agent

Type in the sidebar to filter by workspace or agent name. Press ↓ to focus the first match, Return to open it or Escape to clear the query. **⌘P** opens global search even when the sidebar is hidden.

Choose **All**, **Running**, **Needs You** or **Done** below the search field. Drag across the filters and release to apply one, or press Escape during the drag to cancel. With a filter focused, use ← and → to switch. Gray counts show running agents, amber counts show blocked agents and green counts show unread completions from top-level agents. Counts follow the query across machines and include folded agents. Pinned agents count once.

In **Done**, open a completed agent to mark it as read. Its green dot becomes a gray ring and the count drops. The row stays in place until you leave **Done** or the agent resumes work.

Clear the query and select **All** to restore your previous folds and scroll position.

![Echo sidebar showing only agents that need attention](screenshots/needs-you.png)

## Keyboard shortcuts

| Action | macOS |
| --- | --- |
| Global search, Commands, Keybinds, Switch Layout | ⌘P, ⇧⌘P, ⌘/, ⇧⌘L |
| New tab, close, rename tab, rename space | ⌘T, ⌘W, F2, ⇧F2 |
| Split right or down outside Focus mode | ⌘D, ⇧⌘D |
| Toggle Focus mode on a single pane or zoom an existing split | ⇧⌘↩ |
| Show Files, Source Control or Browser | ⌥⌘1, ⌥⌘2, ⌥⌘3 |
| Toggle inspector, hide inspector, toggle sidebar | ⌥⌘I, ⌥⌘0, ⌘B |
| Find, files mentioned by the active terminal | ⌘F, ⇧⌘O |
| Open a local HTML file with Browser focused | ⌘O |
| Choose space, previous or next space | ⌃1–9, ⌥⌘[ or ⌥⌘] |
| Previous or next agent, copy terminal ID | ⌘[ or ⌘], ⌥⌘C |
| Toggle Reduce Transparency | ⌥⇧⌘T |

See [keys.json](../keys.json) for the full scoped map. Split and zoom use Herdr defaults. Terminal-specific bindings and macOS menu shortcuts can take precedence. If ⌘F always opens terminal search, inspect the terminal section of your key map. Echo leaves that section untouched.

![Search in Echo](screenshots/search.png)

Use `>` in Search for commands or `?` for shortcuts. Escape cancels Rename. Close asks for confirmation unless the tab is a disposable preview with another tab left. A running agent or a space close requires deliberate confirmation.

![Rename Tab in Echo](screenshots/rename.png)

## Open a local HTML file

In a Browser tab, press **⌘O** or click the folder button. On a new page you can also paste a `file://` URL, an absolute path or a path starting with `~/`. Use **⌘O** to open a file from another folder on a separate page. Local URLs keep their query strings and fragments.

## What Echo can access

- **Files and agents** read project directories, file contents and selected terminal output, including files mentioned in the active terminal. Previewing remote documents can stage copies on this Mac. Peek uses `hc read`. Commands can open external editors, launch agents and send files or prompts to a selected agent. That agent’s own services and policies apply.
- **Mentioned Files** (⇧⌘O) scans recent terminal output when you open it. By default, it also checks matching local Codex history for files that have scrolled out of view. To use terminal output alone, turn off **Settings → Look → Echo options → Use Codex history for Mentioned Files**. Reopen the picker after changing the switch. Updates preserve an explicit off setting.
- **Local history access** reads up to 64 recent entries from the local Codex databases in `$CODEX_HOME` or `~/.codex`. Echo looks for paths in user and assistant messages and completed file changes. It checks the foreground process and requires exactly one unarchived conversation matching the title and working directory. The lookup is read-only and results bypass the picker cache. Remote sessions, ambiguous matches and missing history use terminal output alone.
- **Source Control** runs Git locally or on the selected host to read status, history and diffs. Explicit actions can change branches, stage, commit, reset, manage worktrees and contact configured remotes. Review the target repository before confirming a write.
- **Browser** loads sites, favicons and links in WebKit. Search terms go to Google. Recognized local paths stay out of search even if the file is missing. Requests originate on this Mac even for an SSH space. Local HTML pages can read their own directory. Open only trusted local content. Page addresses and session state can persist in Herdr.
- **Helpers** use AppKit, WebKit, AVFoundation, Quick Look and PDFKit. Swift compiles Browser and the preview host during installation and updates. Python 3 reads document formats. Optional tools include Graphviz (`dot`), `mmdr` and FFmpeg. Echo stores state, preview snapshots and caches under the chosen Herdr home. Browser and preview helpers communicate with the local app and create local session files.

![Echo Browser showing a local HTML palette and the new folder button](screenshots/browser.png)

## Recovery

- **Herdr unavailable** — open Herdr and check `herdr-app status` in the same environment. Resolve existing app errors. Make sure the selected app home contains the running session.
- **Build failure** — check `xcrun --find swiftc` and `swiftc --version`. Both helpers must build before activation. If a file fails to display after installation, use Toggle Native Preview Engine in Commands to try the fallback viewer.
- **Local edits** — keep a separate copy before restoring the matching version. The installer verifies the files listed in `.echo-install.json`. Avoid deleting that manifest. Keep custom themes under a different filename outside the managed set.
- **Return to a working layout** — run `herdr-app do layout.switch --name main`. An ordinary activation failure triggers file rollback. If interrupted by a crash, compare the printed `backups/echo-*` directory with the current files before restoring anything. Resolve shortcut changes individually. Keep backups private because they include the old key map. If the layout recorded at installation was removed, switch to a working layout before uninstalling.
- **Coexistence** — layouts have separate IDs, themes and preferences. Existing tabs still belong to their original mods. Close those tabs in their original layout and reopen the files in Echo if needed. Installing Echo does not migrate old preferences.
