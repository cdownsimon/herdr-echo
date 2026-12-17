import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, mock

from scripts import install


class Lifecycle(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.keys = self.home / "keys.json"
        self.keys.write_text('{"global":{"cmd-a":"custom"},"layout:studio":{"cmd-p":"studio.pick"}}\n')
        self.original = self.keys.read_bytes()
        for name in ["layouts", "mods", "themes"]:
            (self.home / name).mkdir()
        self.layout = "studio"
        self.active = self.home / "layouts/echo.json"

    def run_install(self, update=False, uninstall=False, fail=False, dry_run=False):
        def prepare(stage, names):
            for name in names:
                target = stage / name
                target.parent.mkdir(exist_ok=True)
                target.write_text("updated" if update else "initial")

        def switch(layout):
            if fail and layout == "echo" and self.active.read_text() == "updated":
                raise RuntimeError("simulated activation error")
            self.layout = layout

        with mock.patch.object(install, "prepare", prepare), mock.patch.object(install, "switch", switch), \
             mock.patch.object(install, "status", return_value=dict(layout=self.layout, errors=[])):
            install.apply(self.home, SimpleNamespace(update=update, uninstall=uninstall, dry_run=dry_run))

    def test_install_update_uninstall(self):
        self.run_install(dry_run=True)
        self.assertFalse(self.active.exists())
        self.run_install()
        self.assertEqual(self.layout, "echo")
        self.assertEqual(json.loads(self.keys.read_bytes())["layout:studio"], {"cmd-p": "studio.pick"})
        self.run_install(update=True)
        self.assertEqual(self.active.read_text(), "updated")
        self.run_install(uninstall=True)
        self.assertEqual(self.keys.read_bytes(), self.original)
        self.assertFalse(self.active.exists())
        self.assertEqual(self.layout, "studio")

    def test_only_close_echo_popups_before_replacing_files(self):
        self.run_install()
        with mock.patch.object(install, "close_notifications") as close:
            self.run_install(update=True, dry_run=True)
            close.assert_not_called()
            self.run_install(update=True)
            self.run_install(uninstall=True)
            self.assertEqual(close.call_args_list, [mock.call(self.home)] * 2)

    def test_expanded_popup_survives_session_reset(self):
        stack = [{"id": "stale"}, {"session": "old", "id": "o11", "expandedPanel": True}]
        (self.home / "shared.json").write_text(json.dumps({"echo-toast.stack": stack}))
        with mock.patch.object(install, "run") as run, mock.patch.object(install, "status") as status:
            status.side_effect = [{"overlays": ["echo-toast"]}, {"overlays": []}]
            install.close_notifications(self.home)
            run.assert_called_once_with("herdr-app", "do", "overlay.close", "--id", "o11")

    def test_unrelated_overlay_is_preserved(self):
        with mock.patch.object(install, "run") as run, mock.patch.object(install, "status") as status:
            status.return_value = {"overlays": ["echo-toast", "settings"]}
            with self.assertRaises(ValueError):
                install.close_notifications(self.home)
            run.assert_not_called()

    def test_failed_activation_rolls_back_every_target(self):
        self.run_install()
        files = [self.home / n for n in install.payload() + ["keys.json", install.MANIFEST]]
        before = [p.read_bytes() for p in files]
        with self.assertRaises(RuntimeError):
            self.run_install(update=True, fail=True)
        self.assertEqual([p.read_bytes() for p in files], before)
        self.assertEqual(self.layout, "echo")

    def test_collision_edit_and_symlink_are_preserved(self):
        self.active.symlink_to(self.keys)
        with self.assertRaises(ValueError):
            self.run_install()
        self.assertEqual(self.keys.read_bytes(), self.original)
        self.active.unlink()
        self.run_install()
        self.active.write_text("custom")
        for args in [dict(update=True), dict(uninstall=True)]:
            with self.assertRaises(ValueError):
                self.run_install(**args)
        self.assertEqual(self.active.read_text(), "custom")

    def test_shortcut_conflicts_stop_and_unrelated_edits_survive(self):
        for raw in ['{"layout:echo":{}}', '{"global":{},"global":{}}']:
            with self.assertRaises(ValueError):
                install.merge_keys(raw.encode(), None, {})
        self.run_install()
        data = json.loads(self.keys.read_bytes())
        data["terminal"] = {"cmd-f": "terminal.search"}
        self.keys.write_bytes(install.encode(data))
        self.layout = "main"
        self.run_install(update=True)
        self.run_install(uninstall=True)
        self.assertEqual(self.layout, "main")
        del data["layout:echo"]
        self.assertEqual(json.loads(self.keys.read_bytes()), data)


class Package(TestCase):
    def test_payload_and_shared_sources(self):
        root = install.ROOT
        names = install.payload()
        mods = [root / n for n in names if n.startswith("mods/")]
        self.assertEqual(len(mods), 13)
        self.assertEqual(len([n for n in names if n.startswith("themes/")]), 18)
        for mod in mods:
            self.assertTrue(json.loads((mod / "mod.json").read_bytes())["title"].startswith("Echo "))
        for pattern, count in [("*/hig-ui.js", 12), ("*/empty-state.js", 3),
                               ("*/material.js", 2), ("**/syntax.js", 2)]:
            copies = list((root / "mods").glob(pattern))
            self.assertEqual(len(copies), count, pattern)
            self.assertEqual(len({p.read_bytes() for p in copies}), 1, pattern)
        keys = json.loads((root / "keys.json").read_bytes())
        self.assertEqual(list(keys), [install.SECTION])
        self.assertEqual(len(keys[install.SECTION]), 36)
        self.assertEqual(keys[install.SECTION]["cmd-shift-enter"], "echo-chrome.focus-pane")
        self.assertEqual(keys[install.SECTION]["cmd-d"], "echo-chrome.split-right")
        self.assertEqual(keys[install.SECTION]["cmd-shift-d"], "echo-chrome.split-down")
        self.assertEqual(keys[install.SECTION]["cmd-shift-w"], "echo-tabs.request-close-pane")
        for action in keys[install.SECTION].values():
            self.assertIn("mods/" + action.split(".")[0], names)
