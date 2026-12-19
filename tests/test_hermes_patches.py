import os
import stat
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

import hermes_patches
from hermes_runtime import RuntimeManager


class HermesPatchTests(unittest.TestCase):
    def test_voice_and_attachments_contract_is_patched_idempotently_and_rejects_conflicts(self):
        source = textwrap.dedent('''\
            class SessionCorrectionParams(SessionParams):
                text: str
                voice_aside: VoiceAside | None = None
                # ``session.steer`` only: staged media ``[{path, mime}]``, the ``prompt.submit`` attachment shape.
                attachments: list[dict[str, str]] | None = None


            class SessionCorrectionResult(Result):
                status: CorrectionStatus
        ''')
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "tui_gateway/contracts/sessions.py"
            target.parent.mkdir(parents=True)
            target.write_text(source)
            hermes_patches.apply_runtime_patches(directory)
            hermes_patches.apply_runtime_patches(directory)
            expected = source.replace("    text: str\n", "    text: str\n    current_turn_only: bool = False\n")
            self.assertEqual(target.read_text(), expected)
            conflict = source.replace("    voice_aside:", "    current_turn_only: bool = True\n    voice_aside:")
            target.write_text(conflict)
            with self.assertRaisesRegex(ValueError, "conflicts"):
                hermes_patches.apply_runtime_patches(directory)
            self.assertEqual(target.read_text(), conflict)

    def test_voice_aside_contract_keeps_voice_field_and_rejects_conflicting_defaults(self):
        source = textwrap.dedent('''\
            class SessionCorrectionParams(SessionParams):
                text: str
                voice_aside: VoiceAside | None = None


            class SessionCorrectionResult(Result):
                status: CorrectionStatus
        ''')
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "tui_gateway/contracts/sessions.py"
            target.parent.mkdir(parents=True)
            target.write_text(source)
            hermes_patches.apply_runtime_patches(directory)
            hermes_patches.apply_runtime_patches(directory)
            expected = source.replace("    text: str\n", "    text: str\n    current_turn_only: bool = False\n")
            self.assertEqual(target.read_text(), expected)
            conflict = source.replace("None = None\n", "None = None\n    current_turn_only: bool = True\n")
            target.write_text(conflict)
            with self.assertRaisesRegex(ValueError, "conflicts"):
                hermes_patches.apply_runtime_patches(directory)
            self.assertEqual(target.read_text(), conflict)

    def test_runtime_patches_include_idempotent_current_turn_wire_contract(self):
        source = textwrap.dedent('''\
            class SessionCorrectionParams(SessionParams):
                text: str


            class SessionCorrectionResult(Result):
                status: CorrectionStatus
                text: str
        ''')
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "tui_gateway/contracts/sessions.py"
            target.parent.mkdir(parents=True)
            target.write_text(source)
            hermes_patches.apply_runtime_patches(directory)
            hermes_patches.apply_runtime_patches(directory)
            self.assertEqual(target.read_text(), source.replace(
                "    text: str\n", "    text: str\n    current_turn_only: bool = False\n", 1,
            ))

    def test_current_turn_redirect_cannot_queue_guidance_for_a_later_turn(self):
        source = textwrap.dedent('''\
            def outer():
                def correct(params, session):
                    verb = "redirect"
                    text = params["text"]
                    rid = 1
                    _note_user_input(session)
                    agent = session.get("agent")
                    # Redirect during the turn-build window (running=True, agent None): queue for the next turn instead of
                    # a misleading 4010 the client swallows into a lost follow-up.
                    if verb == "redirect" and agent is None and session.get("running"):
                        return _queue_correction(rid, session, text)
                    if _session_compression_in_flight(session):
                        return _queue_correction(rid, session, text)
                    return {"status": "redirected"}
                return correct
        ''')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "tui_gateway" / "methods_session_interrupt.py"
            target.parent.mkdir()
            target.write_text(source)
            hermes_patches.apply_patch(root, "tui_gateway/methods_session_interrupt.py", "current-turn-controls.patch")
            queued = []
            namespace = {
                "_note_user_input": lambda session: None,
                "_session_compression_in_flight": lambda session: session.get("compressing", False),
                "_ok": lambda rid, result: result,
                "_queue_correction": lambda rid, session, text: queued.append(text) or {"status": "queued"},
            }
            exec(compile(target.read_text(), str(target), "exec"), namespace)
            correct = namespace["outer"]()
            for session in (
                {"running": False, "agent": object()},
                {"running": True, "agent": None},
                {"running": True, "agent": object(), "compressing": True},
            ):
                self.assertEqual(correct({"text": "guidance", "current_turn_only": True}, session)["status"], "rejected")
            self.assertEqual(queued, [])
            self.assertEqual(correct({"text": "guidance", "current_turn_only": True},
                                     {"running": True, "agent": object()})["status"], "redirected")
            self.assertEqual(correct({"text": "normal correction"}, {"running": True, "agent": None})["status"], "queued")
            self.assertEqual(queued, ["normal correction"])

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
