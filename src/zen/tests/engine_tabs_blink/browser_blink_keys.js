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

/** Runs task with the ids of the commands that shortcuts gave, which don't
 * run. */
async function withCommands(task) {
  let commands = [];
  let record = event => {
    if (event.target.localName === "command") {
      commands.push(event.target.id);
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener("command", record, true);
  try {
    await task(commands);
  } finally {
    window.removeEventListener("command", record, true);
  }
}

const toast = () =>
  [...document.getElementById("zen-toast-container").children].find(
    ({ _messageId }) => _messageId === "zen-shortcut-blocked-toast"
  );

const BLINK_KEYS = BLINK_BASE + "blink_keys.html";

add_task(async function test_page_that_uses_everything() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_KEYS);
  let browser = tab.linkedBrowser;
  await waitForTitle(browser, "keys");
  await withCommands(async commands => {
    let zens = async () => {
      commands.length = 0;
      for (let [key, options] of [
        ["D", { accelKey: true, shiftKey: true }],
        ["/", { altKey: true }],
        [";", { altKey: true }],
        ["KEY_ArrowRight", { accelKey: true, altKey: true }],
        ["L", { altKey: true, shiftKey: true }],
        ["C", { accelKey: true, shiftKey: true }],
        ["*", { accelKey: true, shiftKey: true }],
      ]) {
        EventUtils.synthesizeKey(key, options, window);
      }
      // Some of them run a moment later.
      await TestUtils.waitForCondition(() => commands.length >= 7);
      Assert.deepEqual(
        commands.sort(),
        [
          "cmd_zenTogglePinTab",
          "cmd_zenQuickFind",
          "cmd_zenVimNavigation",
          "cmd_zenWorkspaceForward",
          "cmd_zenToggleLibrary",
          "cmd_zenCopyCurrentURL",
          "cmd_zenNewEmptySplit",
        ].sort(),
        "Zen's shortcuts run at once"
      );
    };
    if (AppConstants.platform !== "macosx") {
      browser.focus();
      await zens();
      clickPage(browser);
      await TestUtils.waitForCondition(() => browser.imeTarget, "In a field");
      await zens();
    }

    // The page keeps its own: once, if it is one of ours.
    commands.length = 0;
    clickPage(browser);
    let before = browser.contentTitle === "keys" ? "" : browser.contentTitle;
    let title = more => `${before} ${more}`.trim();
    EventUtils.synthesizeKey("f", { accelKey: true }, window);
    EventUtils.synthesizeKey("b", { accelKey: true }, window);
    EventUtils.synthesizeKey("c", { accelKey: true }, window);
    await waitForTitle(browser, title("f b c"));
    Assert.ok(!toast(), "Nobody asks about those");
    EventUtils.synthesizeKey("s", { accelKey: true }, window);
    await waitForTitle(browser, title("f b c s"));
    await TestUtils.waitForCondition(toast, "The toast says what it would do");
    Assert.deepEqual(commands, [], "Nothing ran");
    EventUtils.synthesizeKey("s", { accelKey: true }, window);
    await TestUtils.waitForCondition(() => commands.length, "The second time");
    Assert.deepEqual(commands, ["cmd_toggleCompactModeIgnoreHover"]);

    ZenKeyboardShortcuts.setConflict("zen-toggle-pin-tab", "website");
    registerCleanupFunction(() =>
      ZenKeyboardShortcuts.setConflict("zen-toggle-pin-tab", "zen")
    );
    commands.length = 0;
    EventUtils.synthesizeKey("D", { accelKey: true, shiftKey: true }, window);
    await waitForTitle(browser, title("f b c s s D"));
    Assert.deepEqual(commands, [], "about:keyboard's choice counts");
  });
  await removeTab(tab);
});

add_task(async function test_page_that_hangs() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_KEYS + "#hang");
  let browser = tab.linkedBrowser;
  await waitForTitle(browser, "keys");
  clickPage(browser, 20, 200);
  await waitForTitle(browser, "hanging");
  // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
  await new Promise(resolve => setTimeout(resolve, 600));
  await withCommands(async commands => {
    EventUtils.synthesizeKey(
      "KEY_ArrowRight",
      { accelKey: true, altKey: true },
      window
    );
    Assert.deepEqual(commands, ["cmd_zenWorkspaceForward"], "It runs");
  });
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
    EventUtils.synthesizeMouse(
      page,
      x,
      y,
      { type, button: 0, buttons: 1 },
      window
    );
  mouse("mousedown", 42, 52);
  mouse("mousemove", 100, 52);
  await waitForTitle(browser, /^selected a/);
  // Over Zen's own UI above the page's text, and back to its right.
  mouse("mousemove", width + 5, 52);
  await waitForTitle(browser, "selected abcdefghij");
  EventUtils.synthesizeMouse(page, width + 5, 52, { type: "mouseup" }, window);
  await removeTab(tab);
});

add_task(async function test_switch_engine() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  tab.linkedBrowser.focus();
  let press = () =>
    EventUtils.synthesizeKey("E", { altKey: true, shiftKey: true }, window);
  press();
  await TestUtils.waitForCondition(
    () =>
      !tab.linkedBrowser.zenEngine &&
      tab.linkedBrowser.currentURI.spec === BLINK_PAGE_1,
    "The page is in Firefox"
  );
  press();
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.zenEngine === "blink",
    "and in Chromium again"
  );
  await waitForPage(tab.linkedBrowser, BLINK_PAGE_1, "Blink one");
  await removeTab(tab);
});

add_task(async function test_recently_used_order() {
  if (!blinkAvailable()) {
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [["browser.ctrlTab.sortByRecentlyUsed", true]],
  });
  let last = await openBlinkTab(BLINK_PAGE_1);
  await waitForPixel(last.linkedBrowser, 300, 400, [51, 102, 204], "Painted");
  let between = await openBlinkTab(BLINK_PAGE_2);
  let tab = await openBlinkTab(BLINK_PAGE_2);
  await BrowserTestUtils.switchTab(gBrowser, last);
  await BrowserTestUtils.switchTab(gBrowser, tab);
  tab.linkedBrowser.focus();
  await TestUtils.waitForCondition(
    () => !last.linkedBrowser.docShellIsActive,
    "The other page is hidden"
  );

  let shown = BrowserTestUtils.waitForPopupEvent(ctrlTab.panel, "shown");
  EventUtils.synthesizeKey("VK_CONTROL", { type: "keydown" });
  EventUtils.synthesizeKey("VK_TAB", { ctrlKey: true });
  await shown;
  let preview = ctrlTab.previews.find(p => p._tab === last);
  let canvas = await TestUtils.waitForCondition(
    () => preview._canvas.querySelector("canvas"),
    "A hidden page has a picture"
  );
  let copy = new OffscreenCanvas(canvas.width, canvas.height);
  let ctx = copy.getContext("2d");
  ctx.drawImage(canvas, 0, 0);
  let page = placeholderOf(tab.linkedBrowser).getBoundingClientRect();
  let scale = canvas.width / page.width;
  Assert.deepEqual(
    [...ctx.getImageData(300 * scale, 400 * scale, 1, 1).data].slice(0, 3),
    [51, 102, 204],
    "of the page as it was"
  );
  EventUtils.synthesizeKey("VK_CONTROL", { type: "keyup" });
  await TestUtils.waitForCondition(
    () => gBrowser.selectedTab === last,
    "Letting go shows the page before this one"
  );
  for (let t of [last, between, tab]) {
    await removeTab(t);
  }
  await SpecialPowers.popPrefEnv();
});
