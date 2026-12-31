/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const kOldBuild = "20261201020304";
const kVersion = `${kOldBuild}.1798700000`;

const get = (win, name) =>
  win.document.getElementById(`zen-settings-builds${name && "-"}${name}`);
const textId = element => element.getAttribute("data-l10n-id");

function click(win, element) {
  element.scrollIntoView({ block: "center", behavior: "instant" });
  EventUtils.synthesizeMouseAtCenter(element, {}, win);
}

const shows = (win, id) =>
  TestUtils.waitForCondition(
    () => !get(win, "state").hidden && textId(get(win, "state")) == id,
    `The settings say "${id}"`
  );

add_task(async function test_set_location_and_check() {
  await reset();
  Services.prefs.clearUserPref(kLocationPref);
  await answer("check", "error=bad-location", "message=x");
  const win = await openSettings();
  ok(!get(win, "").hidden, "The group is there");
  ok(
    win.document.getElementById("zen-settings-updates").hidden,
    "The updater that has nothing for Dhyana isn't"
  );
  ok(get(win, "check").disabled, "There is nowhere to look");

  const input = get(win, "location");
  input.scrollIntoView({ block: "center", behavior: "instant" });
  EventUtils.synthesizeMouseAtCenter(input, {}, win);
  EventUtils.sendString("nonsense", win);
  EventUtils.synthesizeKey("KEY_Enter", {}, win);
  await shows(win, "zen-build-update-error-bad-location");
  is(Services.prefs.getStringPref(kLocationPref), "nonsense");

  await announce();
  input.select();
  EventUtils.sendString("laptop:builds", win);
  EventUtils.synthesizeKey("KEY_Tab", {}, win);
  await phase("available");
  is(Services.prefs.getStringPref(kLocationPref), "laptop:builds");
  ok(!get(win, "available").hidden, "The build is offered");
  is(get(win, "notes").textContent, "Maps <b>works</b>\nVim keys");
  ok(
    !document.querySelector("zen-sidebar-notification"),
    "Who asked needs no notice"
  );

  await answer("check", "newer=0");
  await forgetCalls();
  click(win, get(win, "check"));
  await shows(win, "zen-build-update-settings-newest");
  is((await calls()).length, 1, "It looked once");
  ok(get(win, "available").hidden, "Nothing is offered");
  await closeSettings();
});

add_task(async function test_install_and_cancel() {
  await reset();
  await announce();
  await ZenBuildUpdates.check();
  const win = await openSettings();
  await answer("prepare.wait");
  await answer("prepare", `ready=${kNewBuild}`);
  click(win, get(win, "install"));
  await phase("preparing");
  ok(get(win, "install").hidden, "It can't be started twice");
  ok(get(win, "check").disabled, "Looking has to wait");
  click(win, get(win, "cancel"));
  await phase("available");
  ok(!get(win, "install").hidden, "It can be started again");
  await IOUtils.remove(PathUtils.join(gFolder, "prepare.wait"));
  is(gQuits, 0, "The browser stays open");
  await closeSettings();
});

async function answerQuestion(win, dialogButton, expected) {
  const answered = BrowserTestUtils.promiseAlertDialog(null, undefined, {
    callback(dialog) {
      const common = dialog.document.getElementById("commonDialog");
      const text = dialog.document.getElementById("infoBody").textContent;
      ok(text.includes(expected), `The question warns: ${text}`);
      is(common.defaultButton, "cancel", "Nothing happens by accident");
      common.getButton(dialogButton).click();
    },
  });
  await forgetCalls();
  click(
    win,
    win.document.querySelector("#zen-settings-previous-builds button")
  );
  await answered;
}

add_task(async function test_go_back() {
  await reset();
  const previous = profile =>
    `previous=${kVersion}\t${kOldBuild}\t1.26b\t1798700000\t${profile}`;
  await answer("status", "supported=1", previous(PathUtils.profileDir));
  await answer("rollback", "waiting=1");
  let win = await openSettings();
  const group = win.document.getElementById("zen-settings-previous-builds");
  ok(!group.hidden, "There is a version to go back to");
  is(group.querySelectorAll(".zen-settings-row").length, 1);

  await answerQuestion(win, "cancel", "everything since then is missing");
  Assert.deepEqual(await calls(), [], "Cancel does nothing");

  const tail =
    ` --pid ${Services.appinfo.processID} --profile ${PathUtils.profileDir}` +
    ` --local-profile ${PathUtils.localProfileDir}`;
  for (const [button, option] of [
    ["accept", "--restore-profile"],
    ["extra1", "--keep-profile"],
  ]) {
    await answerQuestion(win, button, "everything since then is missing");
    await TestUtils.waitForCondition(
      async () => (await calls()).length == 2,
      "The script was called, and called off"
    );
    is(
      (await calls())[0],
      `--porcelain rollback --version ${kVersion} ${option}${tail}`
    );
    await phase("idle");
  }

  // Saved from another profile.
  await answer("status", "supported=1", previous("/other"));
  win = await openSettings();
  await answerQuestion(win, "accept", "no saved copy of this profile");
  await TestUtils.waitForCondition(async () => (await calls()).length == 2);
  ok((await calls())[0].includes("--keep-profile"), "It keeps the current one");
  await phase("idle");
  await closeSettings();
});

add_task(async function test_unsupported_folder() {
  await reset();
  await answer("status", "supported=0", "reason=system-package");
  await announce();
  await ZenBuildUpdates.check();
  const win = await openSettings();
  await shows(win, "zen-build-update-error-system-package");
  ok(get(win, "check").disabled, "There is nothing to look for");
  ok(get(win, "available").hidden, "Nothing is offered");
  await answer("status", "supported=1");
  await closeSettings();
});
