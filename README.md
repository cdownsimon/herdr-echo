<h1 align="center">Echo</h1>
<p align="center">A Herdr layout for coding agents, terminals and Git on Apple Silicon Macs.</p>

![Echo’s default dark theme with sample Codex, agy and Claude Code sessions, sidebar filters and a Git inspector](preview.png)

<p align="center">
  <a href="#install-the-beta">Install</a> ·
  <a href="docs/tour.mp4">Tour</a> ·
  <a href="docs/themes.md">18 themes</a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="RECIPE.md">Recipe</a>
</p>

Keep an eye on running agents, split a terminal, inspect a diff and open a local site in the same workspace. Each space remembers its inspector. Search workspaces and agents in the sidebar, then drag across **All**, **Running**, **Needs You** and **Done** to narrow the list.

## Install the beta

Use an Apple Silicon Mac with [Herdr](https://herdr.dev/) running. Tested with Herdr Desktop 0.1.21 and hc 0.1.23.

By default, opening **Mentioned Files** (⇧⌘O) in a local Codex session checks recent messages and changed filenames in the matching conversation. To use terminal output alone, turn off **Use Codex history for Mentioned Files** in **Settings → Look → Echo options**. [What Echo can access](docs/guide.md#what-echo-can-access)

### Ask your agent

Paste this into an agent in Herdr.

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/cdownsimon/herdr-echo
```

Echo’s [agent instructions](AGENTS.md) cover the native build, shortcuts and checks. If you use a custom `HERDR_APP_HOME`, replace the guide path in the prompt with the one in that folder.

### Install manually

You need `herdr-app` and `hc` on your PATH, Git, Python 3 and Apple’s Command Line Tools. Run `xcode-select --install` if the tools are missing. The terminal uses Hack Nerd Font Mono when available.

1. Review [what Echo can access](docs/guide.md#what-echo-can-access). The installer compiles Browser and the Files preview helper locally with Swift so the first file can open without waiting for a build. Both use local ad hoc signatures. No Apple Developer account or administrator access is required to run the installer.
2. Clone the repo and preview the changes.

   ```sh
   git clone https://github.com/cdownsimon/herdr-echo.git
   cd herdr-echo
   ./install.sh --dry-run
   ```

3. After a successful preview, run `./install.sh && herdr-app status`. The installer checks all 13 mods, backs up affected files, adds the `layout:echo` shortcuts and switches to Echo. Confirm the status shows `"layout": "echo"` and `"errors": []`. Press **⌘P** for global search or **⌥⌘1** to open Files.

The default home is `~/.config/herdr-app`. A custom `HERDR_APP_HOME` must point to a running Herdr session. The installer stops on collisions. It leaves existing layouts and their shortcuts in place. **Herdr treats an edited keys.json as user-managed**, so future default shortcuts may need to be merged by hand.

## Update or remove

Close Echo file, diff and browser tabs first. From this checkout, run `git pull --ff-only` followed by `./install.sh --update`. To switch away temporarily, press **⇧⌘L** and choose another layout.

Run `./uninstall.sh --dry-run` to preview removal, then `./uninstall.sh`. When Echo is active, this returns to the layout recorded at installation. It removes managed files and the Echo shortcut section. Unrelated shortcut edits, per-mod state, local caches and backups stay on disk. Modified files stop the operation so you can save your edits.

See [recovery and troubleshooting](docs/guide.md#recovery) for a missing layout, a failed build or a local change.

## Contribute

[Development and tests](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changes](CHANGELOG.md)

Echo is an independent community layout. Distributed under [Apache-2.0](LICENSE) with separately licensed components listed in [NOTICE](NOTICE). All screenshots and the tour use synthetic terminal output and a sample repository.
