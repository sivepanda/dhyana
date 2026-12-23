/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Printing, saving and view-source of a Blink tab (ZenEnginePrint).

const { MockFilePicker } = SpecialPowers;

add_setup(async function () {
  await setupBlink();
  await SpecialPowers.pushPrefEnv({
    set: [
      ["print.always_print_silent", false],
      ["print.prefer_system_dialog", false],
      ["print_printer", "Mozilla Save to PDF"],
    ],
  });
  MockFilePicker.init(window.browsingContext);
  registerCleanupFunction(() => MockFilePicker.cleanup());
});

async function waitForPreview(browser) {
  let preview;
  await TestUtils.waitForCondition(
    () => {
      let manager = gBrowser.getTabDialogBox(browser).getTabDialogManager();
      for (let dialog of manager._dialogs) {
        preview = dialog._box.querySelector(".printPreviewBrowser");
        if (preview?.getAttribute("sheet-count")) {
          return true;
        }
      }
      return false;
    },
    "Firefox's print preview shows the page",
    100,
    300
  );
  return preview;
}

async function closePreview(browser) {
  let manager = gBrowser.getTabDialogBox(browser).getTabDialogManager();
  manager.abortDialogs();
  await TestUtils.waitForCondition(
    () => !manager._dialogs.length,
    "The dialog closed"
  );
}

add_task(async function test_print() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await loadAction(browser, "print");
  document.getElementById("cmd_print").doCommand();
  let preview = await waitForPreview(browser);
  Assert.equal(preview.getAttribute("sheet-count"), "1", "One page");
  await closePreview(browser);

  // window.print()
  clickPage(browser);
  await waitForTitle(browser, "print returned");
  await waitForPreview(browser);
  await closePreview(browser);

  let dir = PathUtils.join(PathUtils.profileDir, "engines", "blink-print");
  Assert.deepEqual(await IOUtils.getChildren(dir), [], "No PDF stays behind");
  await removeTab(tab);
});

add_task(async function test_save() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let dir = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "zen-save");
  for (let [name, index, start] of [
    ["saved.html", 0, "\u00EF\u00BB\u00BF"],
    ["saved.pdf", 1, "%PDF-"],
  ]) {
    let file = await IOUtils.getFile(dir, name);
    MockFilePicker.setFiles([file]);
    MockFilePicker.filterIndex = index;
    MockFilePicker.returnValue = MockFilePicker.returnOK;
    document.getElementById("Browser:SavePage").doCommand();
    let bytes;
    await TestUtils.waitForCondition(async () => {
      bytes = await IOUtils.read(file.path).catch(() => null);
      return bytes?.length > start.length;
    }, `${name} was written`);
    Assert.equal(
      String.fromCharCode(...bytes.slice(0, start.length)),
      start,
      `${name} is what it says`
    );
  }
  await IOUtils.remove(dir, { recursive: true });
  let list = await Downloads.getList(Downloads.PUBLIC);
  await list.removeFinished();
  await removeTab(tab);
});

add_task(async function test_view_source() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let opened = BrowserTestUtils.waitForNewTab(
    gBrowser,
    `view-source:${BLINK_PAGE_1}`
  );
  document.getElementById("View:PageSource").doCommand();
  BrowserTestUtils.removeTab(await opened);
  await removeTab(tab);
});
