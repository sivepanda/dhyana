/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// <input type=file> and the File System Access pickers of a Blink tab, with
// nsIFilePicker (ZenEngineFilePicker).

const { MockFilePicker } = SpecialPowers;
const { FileUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/FileUtils.sys.mjs"
);

let dir;

add_setup(async function () {
  await setupBlink();
  MockFilePicker.init();
  dir = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "blink-picker");
  await IOUtils.writeUTF8(PathUtils.join(dir, "a.txt"), "content of a");
  await IOUtils.writeUTF8(PathUtils.join(dir, "b ü.txt"), "content of b");
  registerCleanupFunction(async () => {
    MockFilePicker.cleanup();
    await IOUtils.remove(dir, { recursive: true });
  });
});

function pickerAnswers(names) {
  MockFilePicker.reset();
  let shown = {};
  MockFilePicker.showCallback = picker => {
    shown.mode = picker.mode;
    shown.name = picker.defaultString;
    MockFilePicker.setFiles(
      names.map(n => new FileUtils.File(n ? PathUtils.join(dir, n) : dir))
    );
    return names.length ? MockFilePicker.returnOK : MockFilePicker.returnCancel;
  };
  return shown;
}

add_task(async function test_inputs() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;

  let shown = pickerAnswers(["a.txt"]);
  await runAction(browser, "file");
  await waitForTitle(browser, "a.txt");
  Assert.equal(shown.mode, Ci.nsIFilePicker.modeOpen, "One file");

  shown = pickerAnswers(["a.txt", "b ü.txt"]);
  await runAction(browser, "files");
  await waitForTitle(browser, "a.txt,b ü.txt");
  Assert.equal(shown.mode, Ci.nsIFilePicker.modeOpenMultiple, "Several files");

  pickerAnswers([]);
  await runAction(browser, "file");
  await waitForTitle(browser, "canceled");

  // Chromium's own question about folders crashes without the CEF patch.
  if (!(await gZenEngineUI.features()).windowlessDialogs) {
    await removeTab(tab);
    return;
  }
  shown = pickerAnswers([""]);
  await runAction(browser, "folder");
  await answerTabDialog(browser, true);
  await waitForTitle(browser, /a\.txt.*b ü\.txt|b ü\.txt.*a\.txt/);
  Assert.equal(shown.mode, Ci.nsIFilePicker.modeGetFolder, "A folder");

  pickerAnswers([""]);
  await runAction(browser, "folder");
  await answerTabDialog(browser, false);
  await waitForTitle(browser, "canceled");
  await removeTab(tab);
});

add_task(async function test_file_system_access() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  pickerAnswers(["a.txt"]);
  await runAction(browser, "openPicker");
  await waitForTitle(browser, "content of a");

  let shown = pickerAnswers(["new.txt"]);
  await runAction(browser, "savePicker");
  await waitForTitle(browser, "save new.txt");
  Assert.equal(shown.mode, Ci.nsIFilePicker.modeSave, "A save picker");
  Assert.equal(shown.name, "out.txt", "With the page's name");

  if ((await gZenEngineUI.features()).windowlessDialogs) {
    for (let allow of [false, true]) {
      pickerAnswers(["b ü.txt"]);
      await runAction(browser, "writePicker");
      await TestUtils.waitForCondition(
        () => PopupNotifications.panel.state === "open",
        "The page's question shows",
        100,
        100
      );
      let doorhanger =
        PopupNotifications.panel.querySelector("popupnotification");
      (allow ? doorhanger.button : doorhanger.secondaryButton).click();
      await waitForTitle(browser, allow ? "written" : /^NotAllowedError/);
    }
    Assert.equal(
      await IOUtils.readUTF8(PathUtils.join(dir, "b ü.txt")),
      "from the page",
      "The page wrote to the file it opened"
    );
  }
  await removeTab(tab);
});
