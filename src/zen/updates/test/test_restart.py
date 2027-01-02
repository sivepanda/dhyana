#!/usr/bin/env python3
# Any copyright is dedicated to the Public Domain.
# https://creativecommons.org/publicdomain/zero/1.0/
"""Lets a real browser close for an update, which a mochitest can't.

  python3 src/zen/updates/test/test_restart.py PROGRAM_FOLDER [unittest options]

PROGRAM_FOLDER has the program "zen": an unpacked package, or dist/bin of a
build. It runs without a window, with a made-up home folder. dhyana-update is a
stand-in that notes how it was called, so nothing is installed.
"""

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BUILD = "20990102030405"
# As with a large profile. The script looks five times a second.
SLOW_MS = 3000

HELPER = """echo "$*" >> '{top}/calls'
case $2 in
  check) printf '%s\\n' newer=1 build={build} date=2099-01-02 commit=abc size=1 ;;
  prepare) echo ready={build} ;;
  status) echo supported=1 ;;
  *) echo waiting=1 ;;
esac
"""

SETUP = """
  const [helper, slow, done] = arguments;
  (async () => {
    const { ZenBuildUpdates } = ChromeUtils.importESModule(
      "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs");
    const { AsyncShutdown } = ChromeUtils.importESModule(
      "resource://gre/modules/AsyncShutdown.sys.mjs");
    const { setTimeout } = ChromeUtils.importESModule(
      "resource://gre/modules/Timer.sys.mjs");
    Object.defineProperty(ZenBuildUpdates, "helperPath", { value: helper });
    AsyncShutdown.profileBeforeChange.addBlocker("A large profile",
      () => new Promise(resolve => setTimeout(resolve, slow)));
    ZenBuildUpdates.location = "~/builds";
    await ZenBuildUpdates.check();
    return ZenBuildUpdates.phase;
  })().then(done, e => done(String(e)));
"""

START = """
  const { ZenBuildUpdates } = ChromeUtils.importESModule(
    "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs");
  const { setTimeout } = ChromeUtils.importESModule(
    "resource://gre/modules/Timer.sys.mjs");
  setTimeout(() => ZenBuildUpdates[arguments[0]](...arguments[1]), 200);
"""


class Marionette:
    def __init__(self, port):
        end = time.time() + 60
        while True:
            try:
                self.socket = socket.create_connection(("127.0.0.1", port), 60)
                break
            except OSError:
                if time.time() > end:
                    raise
                time.sleep(0.2)
        self.file = self.socket.makefile("rb")
        self.count = 0
        self.read()
        self.send("WebDriver:NewSession", capabilities={})
        self.send("Marionette:SetContext", value="chrome")

    def read(self):
        size = b""
        while (char := self.file.read(1)) != b":":
            if not char:
                raise EOFError
            size += char
        return json.loads(self.file.read(int(size)))

    def send(self, command, **parameters):
        self.count += 1
        data = json.dumps([0, self.count, command, parameters]).encode()
        self.socket.sendall(b"%d:%s" % (len(data), data))
        _, _, error, result = self.read()
        if error:
            raise RuntimeError(error)
        return result

    def run(self, script, *args, wait=False):
        command = "ExecuteAsyncScript" if wait else "ExecuteScript"
        result = self.send(
            f"WebDriver:{command}", script=script, args=args, sandbox="system"
        )
        return result["value"]

    def close(self):
        self.file.close()
        self.socket.close()


class RestartTest(unittest.TestCase):
    program = None

    def setUp(self):
        self.top = Path(tempfile.mkdtemp(prefix="dhyana-restart-"))
        self.addCleanup(shutil.rmtree, self.top, ignore_errors=True)
        self.profile = self.top / "profile"
        self.profile.mkdir()
        (self.top / "run").mkdir(mode=0o700)
        helper = self.top / "dhyana-update"
        helper.write_text(HELPER.format(top=self.top, build=BUILD))
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        prefs = {
            "marionette.port": port,
            "zen.welcome-screen.seen": True,
            "app.update.disabledForTesting": True,
            "datareporting.policy.dataSubmissionEnabled": False,
        }
        (self.profile / "user.js").write_text("".join(
            f"user_pref({json.dumps(name)}, {json.dumps(value)});\n"
            for name, value in prefs.items()
        ))
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.top),
            "XDG_RUNTIME_DIR": str(self.top / "run"),
            "MOZ_CRASHREPORTER_DISABLE": "1",
            "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1",
        }
        with open(self.top / "output", "wb") as output:
            self.browser = subprocess.Popen(
                [
                    self.program / "zen",
                    "--headless",
                    "--no-remote",
                    "--marionette",
                    "--remote-allow-system-access",
                    "--profile",
                    self.profile,
                ],
                env=env,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        self.addCleanup(self.stop)
        self.marionette = Marionette(port)
        self.addCleanup(self.marionette.close)
        phase = self.marionette.run(
            SETUP, str(helper), SLOW_MS, wait=True
        )
        self.assertEqual(phase, "available")

    def stop(self):
        if self.browser.poll() is None:
            self.browser.kill()
        self.browser.wait()

    def closes_for(self, method, *args):
        """Returns the commands the script got, without "check"."""
        begun = time.time()
        self.marionette.run(START, method, args)
        self.assertEqual(self.browser.wait(60), 0)
        self.assertGreater(time.time() - begun, SLOW_MS / 1000, "It was slow")
        calls = (self.top / "calls").read_text().splitlines()
        commands = [call.split()[1] for call in calls]
        return [name for name in commands if name not in ("check", "status")]

    def assert_remembers(self, during):
        prefs = (self.profile / "prefs.js").read_text()
        pending = re.search(r'"zen\.updates\.builds\.pending", "(\w+)"', prefs)
        self.assertEqual(pending and pending[1], during)
        self.assertIn('"browser.sessionstore.resume_session_once", true', prefs)

    def test_update(self):
        self.assertEqual(self.closes_for("install"), ["prepare", "apply"])
        self.assert_remembers("install")

    def test_go_back(self):
        self.assertEqual(self.closes_for("rollback", "old", True), ["rollback"])
        self.assert_remembers("rollback")


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1].startswith("-"):
        sys.exit(__doc__)
    RestartTest.program = Path(sys.argv.pop(1)).resolve()
    unittest.main()
