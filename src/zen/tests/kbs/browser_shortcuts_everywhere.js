/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Zen's shortcuts wherever the focus is. engine_tabs_blink/browser_blink_keys.js
// has the places that only Blink tabs have.

ChromeUtils.defineESModuleGetters(this, {
  ZenLittleWindow:
    "resource:///modules/zen/littlewindow/ZenLittleWindow.sys.mjs",
});

const PAGE = `data:text/html,<title>keys</title><body style="height:900px">
  <input autofocus><script>
  addEventListener("keydown", e => {
    e.preventDefault();
    document.title = e.key;
  });
  addEventListener("mousedown", () => document.documentElement.requestFullscreen());
</script>`;

/** Presses Ctrl+Alt+Right, which mustn't do anything else. */
async function assertRuns(where, win = window) {
  let ran = 0;
  let onCommand = event => {
    if (event.target.id === "cmd_zenWorkspaceForward") {
      ran++;
      event.stopImmediatePropagation();
    }
  };
  win.addEventListener("command", onCommand, true);
  EventUtils.synthesizeKey(
    "KEY_ArrowRight",
    { accelKey: true, altKey: true },
    win
  );
  await TestUtils.waitForCondition(() => ran, `It runs: ${where}`);
  // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
  await new Promise(resolve => setTimeout(resolve, 100));
  win.removeEventListener("command", onCommand, true);
  Assert.equal(ran, 1, `Once: ${where}`);
}

add_task(async function test_browser_fields() {
  gURLBar.focus();
  await assertRuns("URL bar");
  gURLBar.blur();
  let bar = await gFindBarPromise;
  bar.onFindCommand();
  await TestUtils.waitForCondition(
    () => document.activeElement === bar._findField,
    "The find bar has the focus"
  );
  await assertRuns("find bar");
  bar.close(true);
  await BrowserTestUtils.withNewTab("about:preferences", async () => {
    await assertRuns("settings");
  });
  await BrowserTestUtils.withNewTab("about:blank", async () => {
    await assertRuns("blank tab");
  });
});

add_task(async function test_page() {
  await BrowserTestUtils.withNewTab(PAGE, async browser => {
    await SimpleTest.promiseFocus(browser);
    await assertRuns("text field of a page");
    Assert.equal(browser.contentTitle, "keys", "The page didn't see it");
    EventUtils.synthesizeKey(";", { altKey: true }, window);
    await TestUtils.waitForCondition(
      () => document.querySelector(".zen-vim-overlay"),
      "Vim navigation is on"
    );
    await assertRuns("vim navigation");
    EventUtils.synthesizeKey("KEY_Escape", {}, window);

    let entered = BrowserTestUtils.waitForEvent(window, "fullscreen");
    await BrowserTestUtils.synthesizeMouseAtPoint(99, 99, {}, browser);
    await entered;
    await TestUtils.waitForCondition(() => document.fullscreenElement);
    await assertRuns("fullscreen page");
    let left = BrowserTestUtils.waitForEvent(window, "fullscreen");
    document.exitFullscreen();
    await left;
  });
});

add_task(async function test_little_window() {
  let url = "https://example.com/browser/";
  let win = ZenLittleWindow.open({ openerWindow: window, url });
  await TestUtils.topicObserved(
    "browser-delayed-startup-finished",
    subject => subject === win
  );
  await win.gZenStartup.promiseInitialized;
  await SimpleTest.promiseFocus(win);
  await assertRuns("little window", win);
  await BrowserTestUtils.closeWindow(win);
});
