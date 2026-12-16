# Installing Echo for Herdr

This repository root is the layout folder. For a request to add Echo, use the installer below. Copying just `layouts/` and `mods/` skips themes, shortcuts and the native Browser build.

## Check compatibility first

Before running any installer command (including a dry run), copying files or changing Herdr, check the computer running Herdr. Echo requires **macOS on Apple Silicon (M1 or newer)**.

- On Windows, Linux or an Intel Mac, **stop and tell the user** which platform you detected. For example, “Echo requires an Apple Silicon Mac (M1 or newer). This computer runs Windows, so I stopped before installing Echo. No Herdr settings were changed.”
- On macOS, run `python3 -c 'import sys, platform; print(sys.platform, platform.machine())'`. Continue only if it prints `darwin arm64`. If it prints `darwin x86_64`, check `/usr/sbin/sysctl -n hw.optional.arm64`. A result of `1` means this Mac has Apple Silicon. Explain that the installer needs native arm64 Python 3 and recheck with that interpreter before proceeding.
- If you cannot confirm compatibility, stop and explain what you could not verify. Do not bypass the check by copying layout files manually.

## Before installing

1. Follow the running app’s `AGENTS.md` and any `AGENTS.local.md` in `${HERDR_APP_HOME:-$HOME/.config/herdr-app}`. Keep the selected app home throughout. From a projects directory outside the app home, run `git clone https://github.com/cdownsimon/herdr-echo.git` and `cd herdr-echo`, or reuse a clean checkout of that repository. Keep it for updates and removal.
2. Read [RECIPE.md](RECIPE.md), [permissions](docs/guide.md#what-echo-can-access) and every file in the package, including [the installer](scripts/install.py). Before changing the app, tell the user that Echo can read project files and terminal output, run local programs and Git or `hc` commands, and contact websites and Git remotes. Explain that opening Mentioned Files reads matching local Codex history by default. Users can turn this off in Settings → Look → Echo options. Preserve their choice during installation and updates. Adding Echo shortcuts makes Herdr treat `keys.json` as user-managed.
3. Check for a running Herdr app, `herdr-app`, `hc`, Git, Python 3 and Apple’s Command Line Tools (`swiftc` and `codesign`). Run `herdr-app status`. Record the active layout, space, tab and focused pane. Resolve any reported errors first.

## Add the layout

If `.echo-install.json` already exists in the app home, use the existing installation instructions below. Otherwise, from the checkout root, run `./install.sh --dry-run`. For a new install, expect 33 Echo paths, the `layout:echo` shortcut section and a switch to `echo`. If the preview succeeds, continue with the install in the same session.

```sh
./install.sh && herdr-app status
```

The installer builds and locally signs Browser, checks all 13 mods, backs up affected files, installs both layout files and 18 themes, merges 32 shortcuts and activates Echo. Files builds its preview helper on first use. Leave Herdr’s own files and other shortcut sections in place.

- For an existing installation, verify it with `./install.sh --update --dry-run`. If the check succeeds and Echo is inactive, run `herdr-app do layout.switch --name echo`. Only [update or remove](README.md#update-or-remove) when requested.
- If a name or shortcut conflicts, files have local edits, or a check fails, stop and report the exact path or error. Never delete or overwrite the conflict. Echo’s names are linked across mods, themes and shortcuts. See [recovery](docs/guide.md#recovery).

## Verify and report

Confirm `herdr-app status` shows `"layout": "echo"` and `"errors": []`. Check for new `*.error` files in the app home. Verify that the window renders and the same space, tab and pane are selected. Keep any screenshot private. Report the result, checkout location and backup path if created. To switch back without uninstalling, use `herdr-app do layout.switch --name` followed by the original layout name.

For development and test commands, see [CONTRIBUTING.md](CONTRIBUTING.md).
