#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Dhyana: announce a finished package to the copies that look for updates.

  write-build-manifest.py PACKAGE --commit HASH [--note TEXT]... [--root DIR]

Writes latest.manifest in DIR, the folder that "Where new builds are" in the
settings points at. By default that is the folder above the package's own:
builds/2026-12-31/dhyana-2026-12-31.tar.xz is announced in builds/. PACKAGE
must already be in place. Nothing else is changed, and nothing is sent.

src/zen/updates/helper/dhyana-update reads the file; its read_manifest has the rules.
"""

import argparse
import hashlib
import os
import re
import sys
import tarfile
import tempfile
from pathlib import Path

NAME = "latest.manifest"
MAX_NOTES = 20
MAX_NOTE_BYTES = 300
MACHINES = {62: "x86_64", 183: "aarch64"}  # e_machine in an ELF header


def fail(message):
    sys.exit(f"write-build-manifest: {message}")


def read_package(path):
    """The build ID, unpacked size and platform, from the package itself."""
    unpacked = 0
    ini = machine = None
    try:
        with tarfile.open(path, "r|xz") as archive:
            for entry in archive:
                if not (entry.isfile() or entry.isdir()):
                    fail(f"{entry.name} is a link or a device; the updater refuses those")
                if entry.name != "zen" and not entry.name.startswith("zen/"):
                    fail(f"{entry.name} is outside zen/")
                unpacked += entry.size
                if entry.name == "zen/application.ini":
                    ini = archive.extractfile(entry).read().decode()
                elif entry.name == "zen/libxul.so":
                    header = archive.extractfile(entry).read(20)
                    machine = MACHINES.get(int.from_bytes(header[18:20], "little"))
    except (tarfile.TarError, EOFError, OSError) as error:
        fail(f"{path} isn't a whole .tar.xz package: {error}")
    if not ini or "CodeName=Dhyana" not in ini.splitlines():
        fail("there is no Dhyana in the package")
    build = re.search(r"^BuildID=(\d{14})$", ini, re.M)
    if not build:
        fail("the package has no build ID")
    if not machine:
        fail("can't tell what kind of computer the package is for")
    return build[1], unpacked, f"linux-{machine}"


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("package", type=Path)
    parser.add_argument("--commit", required=True, help="the commit it was built from")
    parser.add_argument("--date", help="default: the day in the build ID")
    parser.add_argument("--note", action="append", default=[], help="one line of what's new")
    parser.add_argument("--root", type=Path, help="default: the folder above the package's")
    args = parser.parse_args()

    package = args.package.resolve()
    root = (args.root or package.parent.parent).resolve()
    try:
        name = package.relative_to(root).as_posix()
    except ValueError:
        fail(f"{package} isn't below {root}")
    if not re.fullmatch(r"(?:[A-Za-z0-9_][A-Za-z0-9._-]*/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.tar\.xz", name):
        fail(f"the updater doesn't accept the name {name}")
    if not re.fullmatch(r"[0-9a-f]{7,40}", args.commit):
        fail("--commit takes a commit hash")
    notes = [" ".join(note.split()) for note in args.note]
    if len(notes) > MAX_NOTES or any(len(note.encode()) > MAX_NOTE_BYTES for note in notes):
        fail(f"at most {MAX_NOTES} notes of {MAX_NOTE_BYTES} bytes each")

    build, unpacked, platform = read_package(package)
    date = args.date or f"{build[:4]}-{build[4:6]}-{build[6:8]}"
    if not re.fullmatch(r"\d{4}-\d\d-\d\d", date):
        fail("--date takes YYYY-MM-DD")
    with open(package, "rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()

    lines = [
        "dhyana-builds=1",
        f"build-id={build}",
        f"date={date}",
        f"commit={args.commit}",
        f"platform={platform}",
        f"file={name}",
        f"size={package.stat().st_size}",
        f"unpacked={unpacked}",
        f"sha256={digest}",
        *(f"note={note}" for note in notes if note),
    ]
    # A reader gets the old file or the new one, never half of one.
    handle, partial = tempfile.mkstemp(dir=root, prefix=f".{NAME}.")
    try:
        with os.fdopen(handle, "w") as file:
            file.write("\n".join(lines) + "\n")
        os.chmod(partial, 0o644)
        os.replace(partial, root / NAME)
    except BaseException:
        os.unlink(partial)
        raise
    print(f"{root / NAME}: build {build}")


if __name__ == "__main__":
    main()
