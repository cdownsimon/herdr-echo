# Contributing to Echo

Start with [the recipe](RECIPE.md) and [module guide](docs/guide.md). Work from a new branch. Keep each change focused and add a regression test. Use synthetic fixtures for recordings and bug reports.

## Checks

Run these from the root with Node 22, Python 3 and Apple’s Command Line Tools. The scroll tests run in four processes to limit VM memory use.

```sh
python3 -B -m unittest discover -s tests -p '*_test.py'
scripts/test.sh
scripts/test.sh --scroll
python3 -B -m unittest discover -s mods/echo-files/tests -p '*_test.py'
node --experimental-default-type=module --experimental-vm-modules --test mods/echo-files/tests/native-dock.test.mjs
sh mods/echo-files/native/HerdrPreviewHost/tests/run-tests.sh
```

For Browser on an unlocked Apple Silicon Mac, run the following inside `mods/echo-browser`. The integration test opens temporary windows.

```sh
out=$(mktemp -d)
swiftc native/Host.swift native/Pool.swift native/tests/main.swift -o "$out/unit"
"$out/unit"
swiftc -D BROWSER_INTEGRATION -target arm64-apple-macos13.0 native/Host.swift native/Pool.swift native/main.swift native/tests/integration.swift -o "$out/integration"
"$out/integration"
```

Run the installer against a disposable Herdr session before release. Set separate `HERDR_APP_HOME`, `HC_SESSION`, `HC_SOCKET` and XDG directories for both app and shell. Unset inherited terminal identifiers. Verify fresh install, update, switching to the previous layout, and uninstall. Compare the original shortcut file byte for byte. Confirm `herdr-app status` has no errors. The installer runs `herdr-app check` on each staged mod. These checks require a running app for the full lifecycle.

## Repository conventions

Keep the 12 copies of `hig-ui.js` identical. The same applies to the three `empty-state.js` copies, the two top-level `material.js` copies and both `syntax.js` copies. Each mod loads its own local modules. Keep Echo state, themes and commands namespaced. Preserve upstream licenses and identify modifications.

Commit source and intentional media only. Exclude generated typings, signed binaries, app data, caches, personal paths and access tokens. The workflow exercises a subset of the checks on pull requests. Test native behavior locally before proposing changes to Swift helpers.
