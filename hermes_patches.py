"""Small checked upstream fixes carried by the Workbench image."""

import os
import stat
import subprocess
import sys
from pathlib import Path


PATCHES = Path(__file__).parent / "hermes-patches"
if not PATCHES.is_dir():
    PATCHES = Path(__file__).parent / "deploy" / "agent" / "hermes-patches"


def apply_patch(root, relative_path, patch_name):
    root = Path(root)
    target = root / relative_path
    for path in (target, *target.parents):
        if path.is_symlink():
            raise ValueError(f"Refusing to patch symlinked Hermes path: {path}")
        if path == root:
            break
    if not target.exists():
        print(f"[workbench-patches] {target} not installed; no patch needed", flush=True)
        return
    if patch_name == "current-turn-contract.patch":
        source = target.read_text(encoding="utf-8")
        correction = source.partition("class SessionCorrectionParams(SessionParams):\n")[2].split("\nclass ", 1)[0]
        if "    voice_aside: VoiceAside | None = None" in correction.splitlines():
            patch_name = "current-turn-contract-voice.patch"
            if "    attachments: list[dict[str, str]] | None = None" in correction.splitlines():
                patch_name = "current-turn-contract-voice-attachments.patch"
    patch = PATCHES / patch_name
    environment = dict(os.environ, GIT_CEILING_DIRECTORIES=str(root.parent))
    command = ["git", "-C", str(root), "apply", "--whitespace=nowarn"]
    forward = subprocess.run([*command, "--check", str(patch)], env=environment,
                             capture_output=True, text=True, check=False)
    if forward.returncode:
        reverse = subprocess.run([*command, "--reverse", "--check", str(patch)], env=environment,
                                 capture_output=True, text=True, check=False)
        if reverse.returncode == 0:
            return
        raise ValueError(f"Hermes patch {patch_name} conflicts with {target}; file left unchanged:\n"
                         f"{forward.stderr.strip()}")
    metadata = target.stat()
    subprocess.run([*command, str(patch)], env=environment, check=True)
    os.chmod(target, stat.S_IMODE(metadata.st_mode))
    if os.getuid() == 0:
        os.chown(target, metadata.st_uid, metadata.st_gid)
    print(f"[workbench-patches] applied {patch_name} to {target}", flush=True)


def apply_runtime_patches(runtime):
    runtime = Path(runtime)
    apply_patch(runtime, "pm/cli.py", "pm-help.patch")
    apply_patch(runtime, "tui_gateway/methods_session_interrupt.py", "current-turn-controls.patch")
    apply_patch(runtime, "tui_gateway/contracts/sessions.py", "current-turn-contract.patch")
    apply_patch(runtime / "skills", "creative/p5js/templates/viewer.html", "p5-viewer.patch")


if __name__ == "__main__":
    apply_runtime_patches(sys.argv[1])
