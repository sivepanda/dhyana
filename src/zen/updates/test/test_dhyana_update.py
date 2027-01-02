#!/usr/bin/env python3
# Any copyright is dedicated to the Public Domain.
# https://creativecommons.org/publicdomain/zero/1.0/
"""Tests of dhyana-update and write-build-manifest.py with small made-up packages.

  python3 src/zen/updates/test/test_dhyana_update.py [-v] [NAME]

ssh is a stand-in on PATH. The full disk is a real one of 1 MB, which needs
unprivileged user namespaces; that test is skipped where they are off.
"""

import hashlib
import io
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
SCRIPT = REPO / "src/zen/updates/helper/dhyana-update"
WRITER = REPO / "scripts/write-build-manifest.py"
SHELL = os.environ.get("TEST_SHELL", "sh").split()

OLD = "20260101000000"
NEW = "20260202000000"
NEWER = "20260303000000"

FAKE_ZEN = """#!/bin/sh
[ "$1" = --version ] && exit %(version_status)d
{ printf '%%s\\0' "$PWD" "$XRE_PROFILE_PATH" "$XRE_PROFILE_LOCAL_PATH" "${LC_ALL-unset}" "$@"; } > "$FAKE_ZEN_LOG.new"
mv "$FAKE_ZEN_LOG.new" "$FAKE_ZEN_LOG"
"""

# Counts the commands that change something and kills whoever called the Nth,
# before or after it runs. That is a power cut at every point of the script.
KILLER = """#!/bin/sh
n=$(($(/bin/cat "$KILL_DIR/count") + 1)); echo $n > "$KILL_DIR/count"
if [ -n "${NO_EXCHANGE:-}" ] && [ "$1" = --exchange ]; then exit 1; fi
if [ "$n:$KILL_WHEN" = "$KILL_AT:before" ]; then kill -9 $PPID; exit 1; fi
/usr/bin/NAME "$@"; status=$?
if [ "$n:$KILL_WHEN" = "$KILL_AT:after" ]; then kill -9 $PPID; fi
exit $status
"""


def program_files(build, commit="abc1234", version_status=0):
    files = {
        "zen/application.ini": f"[App]\nCodeName=Dhyana\nVersion=1.27.1b\nBuildID={build}\n",
        "zen/platform.ini": f"[Build]\nBuildID={build}\n",
        "zen/omni.ja": f"omni {build}",
        "zen/browser/omni.ja": f"browser {build}",
        "zen/libxul.so": b"\x7fELF"
        + bytes(14)
        + (62).to_bytes(2, "little")
        + build.encode(),
        "zen/dependentlibs.list": "libxul.so\n",
        "zen/zen-bin": "bin",
        "zen/zen": FAKE_ZEN % {"version_status": version_status},
        "zen/engines/blink/libcef.so": "cef",
        "zen/dhyana-update": SCRIPT.read_bytes(),
    }
    names = [name.removeprefix("zen/") for name in files]
    files["zen/precomplete"] = "".join(f'remove "{name}"\n' for name in names)
    return {k: v if isinstance(v, bytes) else v.encode() for k, v in files.items()}


def write_package(path, files, extra=()):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path, "w:xz", preset=0) as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = (
                0o755
                if name in ("zen/zen", "zen/zen-bin", "zen/dhyana-update")
                else 0o644
            )
            archive.addfile(info, io.BytesIO(data))
        for info, data in extra:
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))


class UpdateTest(unittest.TestCase):
    def setUp(self):
        # Spaces, a quote and a glob in every path.
        self.top = Path(tempfile.mkdtemp(prefix="dhyana update's [test] "))
        self.addCleanup(self.clean_up)
        self.app = self.top / "my apps"
        self.program = self.app / "zen"
        self.updates = self.app / "zen-updates"
        self.profile = self.app / "profile"
        self.builds = self.top / "the builds"
        self.log = self.top / "zen.log"
        self.bin = self.top / "bin"
        self.bin.mkdir()
        self.env = {
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "HOME": str(self.top),
            "FAKE_ZEN_LOG": str(self.log),
        }
        self.reset()
        self.publish(NEW)

    def clean_up(self):
        subprocess.run(["chmod", "-R", "u+rwX", self.top], check=False)
        shutil.rmtree(self.top)

    def reset(self):
        if self.app.exists():
            shutil.rmtree(self.app)
        for name, data in program_files(OLD).items():
            path = self.app / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(0o755)
        self.profile.mkdir()
        (self.profile / "compatibility.ini").write_text("old")
        (self.profile / "places.sqlite").write_text("history")
        (self.profile / ".hidden").write_text("hidden")
        (self.profile / "a folder").mkdir()
        (self.profile / "a folder/file").write_text("deep")
        (self.profile / "cache2").mkdir()
        (self.profile / "cache2/big").write_text("cache")
        self.log.unlink(missing_ok=True)

    def publish(self, build, files=None, extra=(), notes=("One", "Two & <b>")):
        package = self.builds / build[:8] / f"dhyana-{build}.tar.xz"
        write_package(package, files or program_files(build), extra)
        subprocess.run(
            [sys.executable, WRITER, package, "--commit", "abc1234"]
            + [part for note in notes for part in ("--note", note)],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        return package

    def edit_manifest(self, key, value):
        path = self.builds / "latest.manifest"
        lines = path.read_text().splitlines()
        path.write_text(
            "\n".join(
                f"{key}={value}" if line.startswith(f"{key}=") else line
                for line in lines
            )
            + "\n"
        )

    def announce_as_is(self, package):
        """The right size and checksum for a package that was tampered with."""
        data = package.read_bytes()
        self.edit_manifest("size", len(data))
        self.edit_manifest("sha256", hashlib.sha256(data).hexdigest())

    def script(self, *args, script=None, env=(), porcelain=True):
        return subprocess.run(
            [*SHELL, script or self.program / "dhyana-update", *args]
            + (["--porcelain"] if porcelain else []),
            env={**self.env, **dict(env)},
            capture_output=True,
            text=True,
            check=False,
            cwd="/",
        )

    def values(self, result):
        return dict(line.split("=", 1) for line in result.stdout.splitlines())

    def update(self, **kwargs):
        return self.script("update", "--from", self.builds, **kwargs)

    def assert_ok(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")

    def assert_refused(self, result, code):
        self.assertEqual(
            self.values(result).get("error"), code, result.stdout + result.stderr
        )
        self.assertEqual(result.returncode, 1)

    def assert_untouched(self):
        self.assertEqual(self.installed(), OLD)
        self.assertEqual((self.profile / "places.sqlite").read_text(), "history")
        self.assertEqual(self.saved_versions(), [])
        self.assertFalse((self.updates / "download").exists())
        self.assertEqual(list(self.updates.glob("*/*")), [])

    def installed(self, program=None):
        ini = ((program or self.program) / "application.ini").read_text()
        return ini.split("BuildID=")[1].strip()

    def saved_versions(self):
        return sorted(
            path.name.split(".")[0] for path in self.updates.glob("versions/*")
        )

    def profile_copies(self):
        return sorted(
            path.name.split(".")[0] for path in self.updates.glob("profiles/*")
        )

    # The way it should go

    def test_check(self):
        values = self.script("check", "--from", self.builds)
        self.assert_ok(values)
        self.assertIn("newer=1\n", values.stdout)
        self.assertIn(f"build={NEW}\n", values.stdout)
        self.assertIn("note=One\nnote=Two & <b>\n", values.stdout)
        self.assert_untouched()
        self.edit_manifest("build-id", OLD)
        self.assertIn("newer=0", self.script("check", "--from", self.builds).stdout)

    def test_update_and_back(self):
        (self.program / "distribution").mkdir()
        (self.program / "distribution/policies.json").write_text("{}")
        self.assert_ok(self.update())
        self.assertEqual(self.installed(), NEW)
        self.assertEqual(
            (self.program / "distribution/policies.json").read_text(), "{}"
        )
        self.assertEqual(self.saved_versions(), [OLD])
        self.assertEqual(self.updates.stat().st_mode & 0o777, 0o700)
        (copy,) = self.updates.glob("profiles/*/data")
        self.assertEqual((copy / "a folder/file").read_text(), "deep")
        self.assertEqual((copy / ".hidden").read_text(), "hidden")
        self.assertFalse((copy / "cache2").exists())

        # Going back asks what to do with the profile.
        (self.profile / "places.sqlite").write_text("newer history")
        self.assert_refused(self.script("rollback"), "choose-profile")
        self.assertEqual(self.installed(), NEW)
        self.assert_ok(self.script("rollback", "--restore-profile"))
        self.assertEqual(self.installed(), OLD)
        self.assertEqual((self.profile / "places.sqlite").read_text(), "history")
        (kept,) = self.app.glob("profile.kept-*")
        self.assertEqual((kept / "places.sqlite").read_text(), "newer history")
        self.assertEqual(self.saved_versions(), [NEW])
        # What was left isn't pushed again, but it can still be chosen.
        values = self.values(self.script("check", "--from", self.builds))
        self.assertEqual((values["newer"], values["skipped"]), ("1", "1"))
        self.assert_ok(self.update())
        self.assertEqual(self.installed(), NEW)
        self.assertEqual(self.saved_versions(), [OLD])

    def test_back_with_current_profile(self):
        self.assert_ok(self.update())
        (self.profile / "places.sqlite").write_text("newer history")
        self.assert_ok(self.script("rollback", "--keep-profile"))
        self.assertEqual(self.installed(), OLD)
        self.assertEqual((self.profile / "places.sqlite").read_text(), "newer history")
        self.assertEqual(self.profile_copies(), [OLD, NEW])
        # Forward again, to the profile as the newer version left it.
        self.assert_ok(self.script("rollback", "--restore-profile"))
        self.assertEqual(self.installed(), NEW)

    def test_restore_needs_the_same_profile(self):
        self.assert_ok(self.update())
        other = self.top / "other"
        shutil.copytree(self.profile, other)
        self.assert_refused(
            self.script("rollback", "--restore-profile", "--profile", other),
            "no-saved-profile",
        )
        self.assertEqual(self.installed(), NEW)

    def test_keeps_two_versions_and_foreign_files(self):
        self.assert_ok(self.update())
        # The user's own, in our folder.
        (self.updates / "versions/mine").mkdir()
        (self.updates / "profiles/mine").mkdir()
        (self.updates / "profiles/mine/places.sqlite").write_text("mine")
        for name in ("zen-old", "profile-2026-01-01"):
            (self.app / name).mkdir()
        for month in range(3, 7):
            self.publish(f"20260{month}03000000")
            self.assert_ok(self.update())
        self.assertEqual(
            self.saved_versions(), ["20260403000000", "20260503000000", "mine"]
        )
        self.assertEqual(
            self.profile_copies(), ["20260403000000", "20260503000000", "mine"]
        )
        self.assertTrue((self.updates / "profiles/mine/places.sqlite").exists())
        self.assertTrue((self.app / "zen-old").exists())
        self.assertTrue((self.app / "profile-2026-01-01").exists())
        status = self.script("status")
        self.assertEqual(status.stdout.count("previous="), 2)

    def test_two_step_renames(self):
        self.wrap_tools()
        env = {"NO_EXCHANGE": "1", "KILL_AT": "0"}.items()
        self.assert_ok(self.update(env=env))
        self.assertEqual(self.installed(), NEW)
        self.assert_ok(self.script("rollback", "--restore-profile", env=env))
        self.assertEqual(self.installed(), OLD)

    def test_ssh(self):
        # Leaves out what the real one does; checks how it is called.
        (self.bin / "scp").write_text(
            '#!/bin/sh\nprintf "%s\\n" "$@" >> "$HOME/scp.log"\n'
            'case "$*" in *BatchMode=yes*ConnectTimeout=*) ;; *) exit 9 ;; esac\n'
            'while [ "$1" != -- ]; do shift; done\n'
            '[ "${2%%:*}" = laptop ] || { echo "ssh: connect to host x: Connection timed out" >&2; exit 255; }\n'
            'cd "$HOME" && exec cp -- "${2#*:}" "$3"\n'
        )
        (self.bin / "scp").chmod(0o755)
        self.builds.rename(self.top / "builds")
        self.assert_ok(self.script("update", "--from", "laptop:builds"))
        self.assertEqual(self.installed(), NEW)
        self.assertIn(
            "laptop:builds/latest.manifest", (self.top / "scp.log").read_text()
        )
        self.assert_refused(
            self.script("check", "--from", "away:builds"), "unreachable"
        )
        self.assert_refused(
            self.script("check", "--from", "laptop:nothing"), "no-manifest"
        )

    # What must not go through

    def test_bad_locations(self):
        for place in (
            "",
            "builds",
            "-oProxyCommand=x:builds",
            "me@-x:builds",
            "host:-builds",
            "host:builds;touch x",
            "host:$(touch x)",
            "host:my builds",
            "ho st:builds",
            ":builds",
            "host:builds\nx",
        ):
            self.assert_refused(self.script("check", "--from", place), "bad-location")
        self.assert_refused(self.script("check", "--from", "/nowhere"), "unreachable")
        self.assert_refused(self.script("check", "--from", self.app), "no-manifest")

    def test_bad_manifests(self):
        good = (self.builds / "latest.manifest").read_text()
        for key, value in {
            "build-id": "2026",
            "date": "$(date)",
            "commit": "; rm",
            "file": "../secret.tar.xz",
            "size": "-1",
            "unpacked": "1e9",
            "sha256": "abc",
        }.items():
            self.edit_manifest(key, value)
            self.assert_refused(self.update(), "bad-manifest")
            (self.builds / "latest.manifest").write_text(good)
        for name in (
            "/etc/x.tar.xz",
            "a/../../x.tar.xz",
            "-x.tar.xz",
            "a/-x.tar.xz",
            "a b.tar.xz",
            "x.zip",
        ):
            self.edit_manifest("file", name)
            self.assert_refused(self.update(), "bad-manifest")
        for text in (
            "",
            "<html>",
            good + "size=1\n",
            good.replace("size=", "sise="),
            good * 400,
        ):
            (self.builds / "latest.manifest").write_text(text)
            self.assert_refused(
                self.update(), "bad-manifest" if len(text) < 60000 else "download"
            )
        (self.builds / "latest.manifest").write_text(good)
        self.edit_manifest("platform", "linux-riscv64")
        self.assert_refused(self.update(), "wrong-platform")
        self.assert_untouched()

    def test_damaged_packages(self):
        package = self.builds / NEW[:8] / f"dhyana-{NEW}.tar.xz"
        whole = package.read_bytes()
        package.write_bytes(whole[:-100])
        self.assert_refused(self.update(), "bad-size")
        self.announce_as_is(package)
        self.assert_refused(self.update(), "bad-package")
        package.write_bytes(whole[:-1] + bytes([whole[-1] ^ 1]))
        self.edit_manifest("size", len(whole))
        self.edit_manifest("sha256", hashlib.sha256(whole).hexdigest())
        self.assert_refused(self.update(), "bad-hash")
        package.write_bytes(whole + bytes(10_000_000))
        self.assertNotEqual(self.update().returncode, 0)
        package.unlink()
        self.assert_refused(self.update(), "no-manifest")
        self.assert_untouched()

    def test_archive_escapes(self):
        def entry(name, kind=tarfile.REGTYPE, link="", mode=0o644):
            info = tarfile.TarInfo(name)
            info.type, info.linkname, info.mode = kind, link, mode
            return info, b"" if link else b"escaped"

        for extra in (
            [entry("../escaped")],
            [entry("zen/../../escaped")],
            [entry("zen/..")],
            [entry(str(self.top / "escaped"))],
            [entry("other/escaped")],
            [entry("zen/link", tarfile.SYMTYPE, "../../.."), entry("zen/link/escaped")],
            [entry("zen/hard", tarfile.LNKTYPE, "zen/omni.ja")],
            [entry("zen/new\nline")],
            [entry("zen/setuid", mode=0o4755)],
            [entry("zen/pipe", tarfile.FIFOTYPE)],
        ):
            package = self.builds / NEW[:8] / f"dhyana-{NEW}.tar.xz"
            write_package(package, program_files(NEW), extra)
            self.announce_as_is(package)
            self.assert_refused(self.update(), "bad-package")
        self.assertEqual(list(self.top.rglob("*escaped*")), [])
        self.assert_untouched()

    def test_incomplete_packages(self):
        files = program_files(NEW)
        del files["zen/browser/omni.ja"]
        self.publish(NEW, files)
        self.assert_refused(self.update(), "bad-package")
        files = program_files(NEW)
        files["zen/precomplete"] += b'remove "gone.so"\n'
        self.publish(NEW, files)
        self.assert_refused(self.update(), "bad-package")
        self.publish(NEW)
        self.edit_manifest("build-id", NEWER)
        self.assert_refused(self.update(), "bad-package")
        self.publish(NEW, program_files(NEW, version_status=127))
        self.assert_refused(self.update(), "wont-start")
        self.assert_untouched()

    def test_layouts(self):
        def status():
            return self.values(self.script("status"))

        self.assertEqual(status()["supported"], "1")
        (self.program / "is-packaged-app").touch()
        self.assertEqual(status()["reason"], "system-package")
        self.assert_refused(self.update(), "system-package")
        (self.program / "is-packaged-app").unlink()
        self.app.chmod(0o555)
        self.assertEqual(status()["reason"], "unwritable")
        self.app.chmod(0o755)
        self.program.chmod(0o555)
        self.assertEqual(status()["reason"], "unwritable")
        self.program.chmod(0o755)
        self.updates.symlink_to(self.top)
        self.assertEqual(status()["reason"], "unwritable")
        self.updates.unlink()
        (self.program / "omni.ja").rename(self.program / "omni")
        self.assertEqual(status()["reason"], "development-build")
        (self.program / "omni").rename(self.program / "omni.ja")
        for program in ("/usr/lib/dhyana", "/opt/../usr/lib/dhyana"):
            values = self.values(
                self.script("status", "--program", os.path.normpath(program))
            )
            self.assertEqual(values["reason"], "system-package")
        inside = self.program / "profile"
        shutil.copytree(self.profile, inside)
        self.assert_refused(
            self.script("update", "--from", self.builds, "--profile", inside),
            "bad-profile",
        )
        self.assert_refused(
            self.script("update", "--from", self.builds, "--profile", self.builds),
            "bad-profile",
        )
        shutil.rmtree(self.profile)
        self.assert_refused(self.update(), "no-profile")
        self.assert_ok(
            self.script("update", "--from", self.builds, "--no-profile-backup")
        )

    def test_running_program(self):
        shutil.copy2("/usr/bin/sleep", self.program / "plugin")
        process = subprocess.Popen([self.program / "plugin", "60"])
        try:
            self.assert_refused(self.update(), "running")
            self.assertEqual(self.installed(), OLD)
        finally:
            process.kill()
            process.wait()
        # What was fetched is used, also if the builds are out of reach by now.
        (self.builds / NEW[:8]).rename(self.top / "away")
        self.assert_ok(self.update())
        self.assertEqual(self.installed(), NEW)

    def test_one_at_a_time(self):
        self.assert_ok(self.script("check", "--from", self.builds))
        with subprocess.Popen(
            ["flock", self.updates / "lock", "sleep", "30"], start_new_session=True
        ) as other:
            time.sleep(0.3)
            self.assert_refused(self.update(), "locked")
            os.killpg(other.pid, signal.SIGKILL)

    # Started by the browser

    def start_browser(self, *args):
        return subprocess.Popen(
            ["./zen/zen", "-c", "read x", *args],
            executable="/bin/sh",
            stdin=subprocess.PIPE,
            cwd=self.app,
            env=self.env,
        )

    def wait_for_log(self, seconds=20):
        end = time.time() + seconds
        while not self.log.exists():
            self.assertLess(time.time(), end, (self.updates / "log").read_text())
            time.sleep(0.05)
        return self.log.read_text().split("\0")[:-1]

    def prepare_and_apply(self, browser, **env):
        self.assert_ok(
            self.script("prepare", "--from", self.builds, "--profile", self.profile)
        )
        self.assertEqual(self.installed(), OLD)
        result = self.script(
            "apply",
            "--build",
            NEW,
            "--pid",
            str(browser.pid),
            "--profile",
            self.profile,
            "--local-profile",
            self.top / "local",
            env=env.items(),
        )
        self.assert_ok(result)

    def test_apply_restarts_with_same_arguments(self):
        arguments = [
            "--no-remote",
            "--profile",
            "a path/with spaces",
            "line\nbreak",
            "",
            "$(x) *",
        ]
        with self.start_browser(*arguments) as browser:
            self.prepare_and_apply(browser, LC_ALL="C.UTF-8")
            time.sleep(1)
            self.assertEqual(self.installed(), OLD)
            browser.stdin.close()
            browser.wait()
        cwd, profile, local, locale, *rest = self.wait_for_log()
        self.assertEqual(
            (cwd, profile, local),
            (str(self.app), str(self.profile), str(self.top / "local")),
        )
        self.assertEqual(locale, "C.UTF-8")
        self.assertEqual(rest, ["-c", "read x", *arguments])
        self.assertEqual(self.installed(), NEW)
        self.assertEqual(self.values(self.script("status"))["last-result"], "updated")
        self.assertEqual(self.profile_copies(), [OLD])

    def test_apply_called_off(self):
        with self.start_browser() as browser:
            self.prepare_and_apply(browser)
            self.assert_ok(self.script("cancel"))
            time.sleep(1)
            browser.stdin.close()
            browser.wait()
        time.sleep(1)
        self.assertFalse(self.log.exists())
        self.assertEqual(self.installed(), OLD)
        values = self.values(self.script("status"))
        self.assertEqual(
            (values["last-result"], values["last-to-build"]), ("interrupted", NEW)
        )

    def test_failure_after_closing_starts_the_old_one(self):
        with self.start_browser() as browser:
            self.prepare_and_apply(browser)
            secret = self.profile / "unreadable"
            secret.write_text("x")
            secret.chmod(0)
            browser.stdin.close()
            browser.wait()
        self.wait_for_log()
        secret.chmod(0o600)
        self.assertEqual(self.installed(), OLD)
        values = self.values(self.script("status"))
        self.assertEqual(
            (values["last-result"], values["last-code"]), ("failed", "backup")
        )
        self.assertEqual(self.profile_copies(), [])

    def test_update_and_rollback_from_browser(self):
        with self.start_browser("--no-remote") as browser:
            self.prepare_and_apply(browser)
            browser.stdin.close()
            browser.wait()
        self.wait_for_log()
        self.log.unlink()
        (self.profile / "places.sqlite").write_text("newer")
        with self.start_browser() as browser:
            self.assert_ok(
                self.script(
                    "rollback",
                    "--restore-profile",
                    "--pid",
                    str(browser.pid),
                    "--profile",
                    self.profile,
                )
            )
            browser.stdin.close()
            browser.wait()
        self.wait_for_log()
        self.assertEqual(self.installed(), OLD)
        self.assertEqual((self.profile / "places.sqlite").read_text(), "history")

    # Being cut short

    def wrap_tools(self):
        for name in ("mv", "cp", "rm", "mkdir", "chmod", "sync", "tar", "timeout"):
            (self.bin / name).write_text(KILLER.replace("NAME", name))
            (self.bin / name).chmod(0o755)
        (self.top / "count").write_text("0")
        self.env.update(KILL_DIR=str(self.top), KILL_WHEN="")

    def check_after_cut(self, history, exchange):
        """Whatever happened, both the program and the profile are whole."""
        if exchange:
            self.assertTrue(
                (self.program / "zen").exists(), "The program was never away"
            )
            self.assertTrue((self.profile / "places.sqlite").exists())
        rescue = self.program / "dhyana-update"
        if not rescue.exists():
            rescue = self.updates / "dhyana-update"
        result = self.script("recover", script=rescue)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(self.installed(), (OLD, NEW))
        for name in program_files(NEW):
            self.assertTrue((self.app / name).exists(), name)
        self.assertEqual((self.profile / "a folder/file").read_text(), "deep")
        found = {
            path.read_text()
            for path in [
                self.profile / "places.sqlite",
                *self.app.glob("profile.kept-*/places.sqlite"),
            ]
        }
        self.assertIn(history, found, "The profile in use was not lost")
        for left in ("download", "trash", "journal-program", "journal-profile"):
            self.assertFalse((self.updates / left).exists(), left)
        self.assertEqual(list(self.updates.glob("*/*.partial")), [])
        for entry in self.updates.glob("versions/*"):
            self.assertTrue((entry / "zen/libxul.so").exists())

    def cut_everywhere(self, prepare, act, finish, history):
        self.wrap_tools()
        for exchange in (True, False):
            for when in ("before", "after"):
                cut = 0
                while True:
                    cut += 1
                    self.reset()
                    prepare()
                    (self.top / "count").write_text("0")
                    env = {"KILL_AT": str(cut), "KILL_WHEN": when}
                    if not exchange:
                        env["NO_EXCHANGE"] = "1"
                    act(env.items())
                    if int((self.top / "count").read_text()) < cut:
                        break
                    with self.subTest(cut=cut, when=when, exchange=exchange):
                        self.check_after_cut(history, exchange)
                        finish()
                self.assertGreater(cut, 15)

    def test_update_cut_short(self):
        def finish():
            if self.installed() == OLD:
                self.assert_ok(self.update())
            self.assertEqual(self.installed(), NEW)
            self.assertEqual(self.saved_versions(), [OLD])

        self.cut_everywhere(
            lambda: None, lambda env: self.update(env=env), finish, "history"
        )

    def test_rollback_cut_short(self):
        def prepare():
            self.assert_ok(self.update())
            (self.profile / "places.sqlite").write_text("newer")

        def finish():
            if self.installed() == NEW:
                self.assert_ok(self.script("rollback", "--restore-profile"))
            self.assertEqual(self.installed(), OLD)
            self.assertEqual((self.profile / "places.sqlite").read_text(), "history")

        self.cut_everywhere(
            prepare,
            lambda env: self.script("rollback", "--restore-profile", env=env),
            finish,
            "newer",
        )

    def test_stopped_by_signal(self):
        # A slow copy, as if from far away.
        (self.bin / "timeout").write_text(
            '#!/bin/sh\ntouch "$HOME/started"\nexec sleep 30\n'
        )
        (self.bin / "timeout").chmod(0o755)
        with subprocess.Popen(
            [*SHELL, self.program / "dhyana-update", "update", "--from", self.builds],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            while not (self.top / "started").exists():
                time.sleep(0.05)
            process.terminate()
            started = time.time()
            process.communicate(timeout=10)
            self.assertLess(time.time() - started, 3)
        (self.bin / "timeout").unlink()
        self.assert_untouched()
        self.assert_ok(self.update())

    def test_full_disk(self):
        # The free space that df gives is made up, so that the writes really fail.
        space = ["unshare", "--user", "--map-current-user", "--keep-caps", "--mount"]
        if subprocess.run(
            [*space, "true"], stderr=subprocess.DEVNULL, check=False
        ).returncode:
            self.skipTest("no user namespaces")
        self.assert_refused(
            self.update(env={"PATH": f"{self.fake_df(1000)}:/usr/bin"}.items()),
            "no-space",
        )
        files = program_files(NEW)
        files["zen/big"] = os.urandom(300_000)
        self.publish(NEW, files)
        disk = self.top / "disk"
        disk.mkdir()
        # Too small for the package, for what is in it, for the profile.
        for size, padding in (("200k", 0), ("600k", 0), ("900k", 300_000)):
            (self.profile / "padding").write_bytes(os.urandom(padding))
            script = (
                f'mount -t tmpfs -o size={size} t "$1" && cp -a "$2/zen" "$2/profile" "$1" && '
                f'{" ".join(SHELL)} "$1/zen/dhyana-update" update --porcelain --from "$3"; '
                'cat "$1/zen/application.ini" "$1/profile/places.sqlite"; '
                'ls "$1/zen-updates/versions" "$1/zen-updates/profiles" | grep -c partial'
            )
            result = subprocess.run(
                [*space, "sh", "-c", script, "sh", disk, self.app, self.builds],
                env={**self.env, "PATH": f"{self.fake_df(10**9)}:/usr/bin"},
                capture_output=True,
                text=True,
                check=False,
            )
            with self.subTest(size=size):
                self.assertRegex(
                    result.stdout,
                    "error=(no-space|download|backup|bad-package)",
                    result.stderr,
                )
                self.assertIn(f"BuildID={OLD}\nhistory", result.stdout)
                self.assertTrue(result.stdout.endswith("history0\n"), result.stdout)

    def fake_df(self, free):
        folder = self.top / f"df{free}"
        folder.mkdir(exist_ok=True)
        (folder / "df").write_text(f"#!/bin/sh\necho Avail\necho {free}\n")
        (folder / "df").chmod(0o755)
        return folder


if __name__ == "__main__":
    unittest.main()
