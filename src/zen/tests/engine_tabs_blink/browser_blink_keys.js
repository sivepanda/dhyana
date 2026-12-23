/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Shortcuts and focus in a Blink tab (ZenEngineKeys).

const { MockFilePicker } = SpecialPowers;
const { ZenKeyboardShortcuts } = ChromeUtils.importESModule(
  "resource:///modules/zen/kbs/ZenKeyboardShortcuts.sys.mjs"
);

// Zen's default for "Save page", with S.
const SAVE_KEYS = { accelKey: true, altKey: true, shiftKey: true };

add_setup(async function () {
  await setupBlink();
  MockFilePicker.init(window.browsingContext);
  MockFilePicker.returnValue = MockFilePicker.returnCancel;
  registerCleanupFunction(() => MockFilePicker.cleanup());
});

add_task(async function test_shortcuts() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let commands = [];
  let record = e => commands.push(e.target.id);
  window.addEventListener("command", record, true);
  registerCleanupFunction(() =>
    window.removeEventListener("command", record, true)
  );
  await runAction(browser, "keys");
  await waitForTitle(browser, "listening");

  // Zen keeps Ctrl+L from websites unless the user gives it to them.
  EventUtils.synthesizeKey("l", { accelKey: true }, window);
  Assert.equal(commands.length, 1, "Zen's Ctrl+L runs at once");
  await TestUtils.waitForCondition(() => gURLBar.focused, "Ctrl+L");
  commands.length = 0;
  ZenKeyboardShortcuts.setConflict("focusURLBar", "website");
  registerCleanupFunction(() =>
    ZenKeyboardShortcuts.setConflict("focusURLBar", "zen")
  );
  gURLBar.view.close();
  browser.focus();
  Assert.ok(!gURLBar.focused, "Back in the page");
  Assert.equal(browser.contentTitle, "listening", "The page didn't see it");

  // The page doesn't use it: Gecko's shortcut runs, once.
  EventUtils.synthesizeKey("l", { accelKey: true }, window);
  await TestUtils.waitForCondition(() => gURLBar.focused, "Ctrl+L");
  await waitForTitle(browser, "key l");
  Assert.equal(
    commands.filter(id => id === "Browser:OpenLocation").length,
    1,
    "One command"
  );

  // The page keeps the shortcut for saving.
  browser.focus();
  let pickers = 0;
  MockFilePicker.showCallback = () => pickers++;
  EventUtils.synthesizeKey("s", SAVE_KEYS, window);
  await waitForTitle(browser, "key s");

  EventUtils.synthesizeKey("f", { accelKey: true }, window);
  let bar = await gFindBarPromise;
  await TestUtils.waitForCondition(() => !bar.hidden, "Ctrl+F");
  Assert.equal(pickers, 0, "Saving wasn't the browser's");
  bar.close(true);
  await waitForTitle(browser, "key f");

  // Reserved: the page never sees it.
  browser.focus();
  let opened = BrowserTestUtils.waitForEvent(gBrowser.tabContainer, "TabOpen");
  let ctrlT = document.getElementById("key_newNavigatorTab");
  Assert.equal(ctrlT.getAttribute("reserved"), "true");
  EventUtils.synthesizeKey("t", { accelKey: true }, window);
  let result = await Promise.race([
    opened.then(e => e.target),
    TestUtils.waitForCondition(() => gURLBar.focused || gURLBar.view.isOpen),
  ]);
  Assert.notEqual(browser.contentTitle, "key t", "Not for the page");
  if (result?.localName === "tab") {
    BrowserTestUtils.removeTab(result);
  }
  gURLBar.view.close();
  gURLBar.blur();

  // A page without shortcuts of its own.
  gBrowser.selectedTab = tab;
  await loadAction(browser, "keys");
  browser.focus();
  let shown = new Promise(resolve => (MockFilePicker.showCallback = resolve));
  EventUtils.synthesizeKey("s", SAVE_KEYS, window);
  await shown;
  Assert.ok(true, "The shortcut saves the page");
  await removeTab(tab);
});

add_task(async function test_selection_past_the_edge() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "selecting");
  await waitForTitle(browser, "selecting");
  let page = placeholderOf(browser);
  let { width } = page.getBoundingClientRect();
  let mouse = (type, x, y) =>
    EventUtils.synthesizeMouse(page, x, y, { type, button: 0, buttons: 1 }, window);
  mouse("mousedown", 42, 52);
  mouse("mousemove", 100, 52);
  await waitForTitle(browser, /^selected a/);
  // Over Zen's own UI above the page's text, and back to its right.
  mouse("mousemove", width + 5, 52);
  await waitForTitle(browser, "selected abcdefghij");
  EventUtils.synthesizeMouse(page, width + 5, 52, { type: "mouseup" }, window);
  await removeTab(tab);
});
