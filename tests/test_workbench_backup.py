import json
from pathlib import Path
import shutil
import subprocess
import sys
import unittest
import uuid


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "deploy" / "workbench_backup.py"


class WorkbenchBackupTests(unittest.TestCase):
    def setUp(self):
        self.root = ROOT / f".backup-test-{uuid.uuid4().hex}"
        self.root.mkdir(mode=0o700)
        self.addCleanup(shutil.rmtree, self.root)
        self.source = self.root / "spatial-workbench"
        self.source.mkdir()
        self.backups = self.root / "snapshots"
        self.destination = self.root / "recovered"
        (self.source / "documents.json").write_bytes(b'[{"title":"fixture"}]\n')
        (self.source / "settings.json").write_bytes(b'{"key":"excluded"}')

    def cli(self, *args, success=True):
        result = subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return result.stdout.strip()

    def snapshot(self):
        return Path(self.cli("create", self.source, self.backups))

    def test_round_trip_only_managed_data(self):
        (self.source / "board.json").write_bytes(b'{"elements":[]}')
        (self.source / "project-files.json").write_bytes(b'{"fixture":["project/a"]}')
        (self.source / "state.json").write_bytes(b'{"chat_sessions":[]}')
        (self.source / "opencode-main.key").write_bytes(b"excluded")
        snapshot = self.snapshot()
        names = {"board.json", "state.json", "project-files.json", "documents.json"}
        self.assertEqual({p.name for p in snapshot.iterdir()}, names | {"manifest.json"})
        self.assertEqual(self.cli("list", self.backups), str(snapshot))
        self.assertIn("documents.json", self.cli("verify", snapshot))
        self.cli("restore", snapshot, self.destination)
        self.assertEqual({p.name for p in self.destination.iterdir()}, names)
        for path in self.destination.iterdir():
            self.assertEqual(path.read_bytes(), (self.source / path.name).read_bytes())
            self.assertEqual(path.stat().st_mode & 0o077, 0)

    def test_existing_destination_and_snapshot_are_untouched(self):
        snapshot = self.snapshot()
        self.destination.mkdir()
        self.cli("restore", snapshot, self.destination, success=False)
        self.assertFalse(list(self.destination.iterdir()))
        self.cli("restore", snapshot, snapshot / "nested", success=False)
        self.cli("verify", snapshot)

    def test_corruption_prevents_restore(self):
        snapshot = self.snapshot()
        (snapshot / "documents.json").write_bytes(b"[]")
        self.cli("verify", snapshot, success=False)
        self.cli("restore", snapshot, self.destination, success=False)
        self.assertFalse(self.destination.exists())

    def test_manifest_cannot_add_config_files(self):
        snapshot = self.snapshot()
        manifest = snapshot / "manifest.json"
        data = json.loads(manifest.read_bytes())
        data["sha256"]["settings.json"] = data["sha256"]["documents.json"]
        shutil.copyfile(snapshot / "documents.json", snapshot / "settings.json")
        manifest.write_text(json.dumps(data))
        self.cli("restore", snapshot, self.destination, success=False)
        self.assertFalse(self.destination.exists())

    def test_no_data_or_linked_settings_refused(self):
        (self.source / "documents.json").unlink()
        self.cli("create", self.source, self.backups, success=False)
        (self.source / "state.json").symlink_to(self.source / "settings.json")
        self.cli("create", self.source, self.backups, success=False)
        self.assertFalse(self.backups.exists())
