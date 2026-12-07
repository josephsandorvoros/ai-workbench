import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import hermes_patches
from hermes_runtime import RuntimeManager


class HermesPatchTests(unittest.TestCase):
    def test_patch_is_checked_idempotent_and_preserves_unrelated_content(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "example.txt"
            target.write_text("before\nold\nafter\nuser content\n")
            target.chmod(0o640)
            (root / "test.patch").write_text(
                "--- a/example.txt\n+++ b/example.txt\n"
                "@@ -1,3 +1,3 @@\n before\n-old\n+fixed\n after\n"
            )
            with patch.object(hermes_patches, "PATCHES", root):
                hermes_patches.apply_patch(root, "example.txt", "test.patch")
                hermes_patches.apply_patch(root, "example.txt", "test.patch")
            self.assertEqual(target.read_text(), "before\nfixed\nafter\nuser content\n")
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o640)

    def test_conflicts_and_symlinked_paths_are_left_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "example.txt"
            target.write_text("user-edited\n")
            (root / "test.patch").write_text(
                "--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-old\n+fixed\n"
            )
            with patch.object(hermes_patches, "PATCHES", root):
                with self.assertRaisesRegex(ValueError, "conflicts"):
                    hermes_patches.apply_patch(root, "example.txt", "test.patch")
                link = root / "linked"
                link.symlink_to(root, target_is_directory=True)
                with self.assertRaisesRegex(ValueError, "symlinked"):
                    hermes_patches.apply_patch(link, "example.txt", "test.patch")
            self.assertEqual(target.read_text(), "user-edited\n")

    def test_managed_runtime_prefers_packaged_tools_without_reordering_local_paths(self):
        manager = RuntimeManager("/data", {
            "WORKBENCH_HERMES_MANAGED": "1", "PATH": "/data/.local/bin:/usr/bin",
        })
        environment = manager.runtime_environment(Path("/runtime"), python="/pm/venv/bin/python")
        self.assertEqual(environment["PATH"], "/opt/workbench/bin:/pm/venv/bin:/data/.local/bin:/usr/bin")
        self.assertEqual(environment["HERMES_PYTHON"], "/pm/venv/bin/python")
        local = RuntimeManager("/data", {"PATH": os.environ["PATH"]})
        self.assertFalse(local.runtime_environment(Path("/runtime"))["PATH"].startswith("/opt/workbench/bin:"))

    def test_conflicting_release_is_not_selected(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = RuntimeManager(directory, {"WORKBENCH_HERMES_MANAGED": "1"})
            release = "release-" + "a" * 32
            target = manager.runtime_path(release) / "pm" / "cli.py"
            target.parent.mkdir(parents=True)
            target.write_text("user-edited CLI\n")
            with self.assertRaisesRegex(ValueError, "conflicts"):
                manager._select(release, "image")
            self.assertEqual(manager.selection()["current"], "image")
            self.assertEqual(target.read_text(), "user-edited CLI\n")
