/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenBuildUpdates } = ChromeUtils.importESModule(
  "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs"
);
const { ZenSettings } = ChromeUtils.importESModule(
  "resource:///modules/zen/settings/ZenSettings.sys.mjs"
);

const kLocationPref = "zen.updates.builds.location";
const kNewBuild = "20270102030405";
const kRealHelper = ZenBuildUpdates.helperPath;

// A stand-in for the script beside the program: it notes how it was called and
// prints what the test gave it for that command.
let gFolder;
let gQuits = 0;
let gMayQuit = true;

add_setup(async function () {
  gFolder = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "zen build updates"
  );
  const helper = PathUtils.join(gFolder, "dhyana-update");
  await IOUtils.writeUTF8(
    helper,
    `folder='${gFolder}'
printf '%s\\n' "$*" >> "$folder/calls"
shift
child=
trap 'kill $child; exit 130' TERM
if [ -e "$folder/$1.wait" ]; then sleep 30 > /dev/null & child=$!; fi
cat "$folder/$1.before" 2> /dev/null
wait
cat "$folder/$1" 2> /dev/null
! grep -qs '^error=' "$folder/$1"
`
  );
  Object.defineProperty(ZenBuildUpdates, "helperPath", {
    value: helper,
    configurable: true,
  });
  ZenBuildUpdates.askToQuit = () => gMayQuit;
  // Nothing closes, as when a page asks to stay. Quitting itself is the real
  // one; test_restart.py has the browser close.
  const { CanCloseWindow } = window;
  window.CanCloseWindow = () => {
    gQuits++;
    return false;
  };
  await answer("status", "supported=1");
  registerCleanupFunction(async () => {
    ZenBuildUpdates.stop();
    delete ZenBuildUpdates.helperPath;
    delete ZenBuildUpdates.askToQuit;
    window.CanCloseWindow = CanCloseWindow;
    ZenBuildUpdates.forget();
    for (const name of ["location", "dismissed", "pending"]) {
      Services.prefs.clearUserPref(`zen.updates.builds.${name}`);
    }
    Services.prefs.clearUserPref("browser.sessionstore.resume_session_once");
    await closeSettings();
    await IOUtils.remove(gFolder, { recursive: true });
  });
});

/** What the stand-in prints for a command. */
async function answer(command, ...lines) {
  await IOUtils.writeUTF8(
    PathUtils.join(gFolder, command),
    lines.map(line => `${line}\n`).join("")
  );
}

function announce(...extra) {
  return answer(
    "check",
    "newer=1",
    `build=${kNewBuild}`,
    "date=2027-01-02",
    "commit=abc1234",
    "size=1000",
    "note=Maps <b>works</b>",
    "note=Vim keys",
    ...extra
  );
}

async function calls() {
  const text = await IOUtils.readUTF8(PathUtils.join(gFolder, "calls")).catch(
    () => ""
  );
  return text.split("\n").filter(Boolean);
}

async function forgetCalls() {
  await IOUtils.remove(PathUtils.join(gFolder, "calls"), {
    ignoreAbsent: true,
  });
}

/** A new test starts as after a restart, with a location set. */
async function reset() {
  ZenBuildUpdates.forget();
  Services.prefs.clearUserPref("zen.updates.builds.dismissed");
  Services.prefs.setStringPref(kLocationPref, "laptop:builds");
  gMayQuit = true;
  gQuits = 0;
  await forgetCalls();
}

const phase = name =>
  TestUtils.waitForCondition(
    () => ZenBuildUpdates.phase == name,
    `The state becomes ${name}`
  );

async function closeSettings() {
  for (const win of Services.wm.getEnumerator(ZenSettings.windowType)) {
    if (!win.closed) {
      await BrowserTestUtils.closeWindow(win);
    }
  }
}

async function openSettings() {
  await closeSettings();
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded(
    null,
    win => win.location.href == ZenSettings.windowURL
  );
  ZenSettings.open("general");
  const win = await opened;
  await win.document.l10n.ready;
  await win.gZenSettingsWindow.sections.updates.promiseVersions;
  return win;
}
