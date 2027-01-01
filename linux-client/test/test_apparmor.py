#!/usr/bin/env python3
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("apparmor_policy", pathlib.Path(__file__).resolve().parents[1] / "deploy" / "apparmor_policy.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
LOADED = {"ptp4l (enforce)", "phc2sys (enforce)"}

class AppArmorTests(unittest.TestCase):
    def setup_profiles(self, root, shared=True):
        (root / "local").mkdir()
        (root / "usr.sbin.ptp4l").write_text("profile ptp4l /usr/sbin/ptp4l {\n  include if exists <local/usr.sbin.ptp4l>\n}\n")
        name = "ptp4l" if shared else "phc2sys"
        # The shared-include case is the exact include observed on camera-01.
        (root / "usr.sbin.phc2sys").write_text(f"profile phc2sys /usr/sbin/phc2sys {{\n  include if exists <local/usr.sbin.{name}>\n}}\n")

    def test_shared_include_preserves_and_reloads_both(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.setup_profiles(root)
            override = root / "local" / "usr.sbin.ptp4l"
            original = "# existing administrator rule\n  /run/existing r,\n"
            override.write_text(original)
            profile_before = (root / "usr.sbin.phc2sys").read_text()
            calls = []
            m.apply(root, LOADED, lambda p: calls.append(p.name))
            result = override.read_text()
            self.assertTrue(result.startswith(original))
            self.assertEqual(result.count("/run/velvet-ptp-client/ptp4l rw,"), 1)
            self.assertFalse((root / "local" / "usr.sbin.phc2sys").exists())
            self.assertEqual(calls, ["usr.sbin.ptp4l", "usr.sbin.phc2sys"])
            self.assertEqual((root / "usr.sbin.phc2sys").read_text(), profile_before)
            m.apply(root, LOADED, lambda _: None)
            self.assertEqual(override.read_text(), result)

    def test_dedicated_includes(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.setup_profiles(root, False)
            m.apply(root, LOADED, lambda _: None)
            self.assertIn("ptp4l.conf r,", (root / "local" / "usr.sbin.ptp4l").read_text())
            self.assertIn("ptp4l rw,", (root / "local" / "usr.sbin.phc2sys").read_text())

    def test_reject_unknown_include_without_changes(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.setup_profiles(root)
            (root / "usr.sbin.phc2sys").write_text("profile phc2sys /usr/sbin/phc2sys {}")
            with self.assertRaisesRegex(RuntimeError, "lacks a supported"):
                m.apply(root, LOADED, lambda _: None)
            self.assertEqual(list((root / "local").iterdir()), [])

    def test_shared_rollback_on_second_reload_failure(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.setup_profiles(root)
            override = root / "local" / "usr.sbin.ptp4l"
            override.write_text("# original\n")
            calls = []
            def reload(profile):
                calls.append(profile.name)
                if len(calls) == 2:
                    raise RuntimeError("synthetic reload failure")
            with self.assertRaisesRegex(RuntimeError, "previous local overrides restored"):
                m.apply(root, LOADED, reload)
            self.assertEqual(override.read_text(), "# original\n")
            self.assertEqual(calls, ["usr.sbin.ptp4l", "usr.sbin.phc2sys"] * 2)

    def test_unloaded_profiles_untouched(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.setup_profiles(root)
            m.apply(root, set(), lambda _: self.fail("unexpected reload"))
            self.assertEqual(list((root / "local").iterdir()), [])

    def test_chrony_fixed_local_socket_and_pid_paths(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);self.setup_profiles(root)
            profile=root/'usr.sbin.chronyd'
            original='/usr/sbin/chronyd {\n  include if exists <local/usr.sbin.chronyd>\n}\n'
            profile.write_text(original)
            calls=[];m.apply(root,LOADED|{'/usr/sbin/chronyd (enforce)'},lambda p:calls.append(p.name))
            override=(root/'local'/'usr.sbin.chronyd').read_text()
            self.assertIn('/run/velvet-ptp-client/chrony/chronyd.sock rw,',override)
            self.assertIn('/run/velvet-ptp-client/chrony/chronyd.pid rw,',override)
            self.assertNotIn('**',override);self.assertEqual(profile.read_text(),original)
            self.assertIn('usr.sbin.chronyd',calls)

if __name__ == "__main__":
    unittest.main()
