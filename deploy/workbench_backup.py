"""Offline snapshots of Workbench JSON data, not appliance configuration."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat


STORES = {
    "board.json": dict,
    "documents.json": list,
    "project-files.json": dict,
    "state.json": dict,
}
MANIFEST = "manifest.json"


def require_directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f"Expected a non-symlink directory: {path}")


def read_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f"Expected a regular file without symbolic or hard links: {path.name}")
    return path.read_bytes()


def read_stores(root, names):
    files = {}
    for name in sorted(names):
        data = read_file(root / name)
        if not isinstance(json.loads(data.decode("utf-8")), STORES[name]):
            raise ValueError(f"Unexpected JSON structure: {name}")
        files[name] = data
    if not files:
        raise ValueError("No Workbench data files found")
    return files


def checksums(files):
    return {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}


def write_new(root, files):
    root.mkdir(mode=0o700)
    try:
        for name, data in files.items():
            with (root / name).open("xb") as stream:
                stream.write(data)
    except BaseException:
        shutil.rmtree(root)
        raise


def create(source, backups):
    require_directory(source)
    if backups.resolve().is_relative_to(source.resolve()):
        raise ValueError("Choose a backup directory outside the source")
    files = read_stores(source, STORES.keys() & {p.name for p in source.iterdir()})
    manifest = {"format": "workbench-v1", "sha256": checksums(files)}
    files[MANIFEST] = json.dumps(manifest, indent=2).encode()
    backups.mkdir(mode=0o700, exist_ok=True)
    require_directory(backups)
    snapshot = backups / datetime.now(timezone.utc).strftime("workbench-%Y%m%dT%H%M%S%fZ")
    write_new(snapshot, files)
    print(snapshot)


def verify(snapshot):
    require_directory(snapshot)
    manifest = json.loads(read_file(snapshot / MANIFEST))
    if not isinstance(manifest, dict) or manifest.get("format") != "workbench-v1":
        raise ValueError("Unknown backup format")
    hashes = manifest.get("sha256")
    if not isinstance(hashes, dict) or not hashes.keys() <= STORES.keys():
        raise ValueError("Invalid backup inventory")
    if {p.name for p in snapshot.iterdir()} != set(hashes) | {MANIFEST}:
        raise ValueError("Missing or unexpected backup files")
    files = read_stores(snapshot, hashes)
    if checksums(files) != hashes:
        raise ValueError("Backup checksum mismatch")
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create_cmd = commands.add_parser("create", help="snapshot a stopped spatial-workbench directory")
    create_cmd.add_argument("source", type=Path)
    create_cmd.add_argument("backups", type=Path)
    commands.add_parser("list", help="list local snapshots").add_argument("backups", type=Path)
    commands.add_parser("verify", help="check inventory and hashes").add_argument("snapshot", type=Path)
    restore = commands.add_parser("restore", help="verify and write to a new directory only")
    restore.add_argument("snapshot", type=Path)
    restore.add_argument("destination", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.command == "create":
            create(args.source, args.backups)
        elif args.command == "list":
            require_directory(args.backups)
            for path in sorted(args.backups.glob("workbench-*")):
                if not path.is_symlink() and path.is_dir():
                    print(path)
        else:
            files = verify(args.snapshot)
            if args.command == "restore":
                if args.destination.resolve().is_relative_to(args.snapshot.resolve()):
                    raise ValueError("Restore outside the snapshot")
                write_new(args.destination, files)
                print(args.destination)
            else:
                print("Verified:", ", ".join(files))
    except (OSError, ValueError, RecursionError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
