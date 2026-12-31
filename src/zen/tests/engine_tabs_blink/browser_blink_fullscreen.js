/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Element fullscreen of a Blink tab (ZenEngineFullscreen).

const root = document.documentElement;
const inFullscreen = () =>
  window.fullScreen && root.hasAttribute("inDOMFullscreen");

add_setup(async function () {
  await setupBlink();
  await SpecialPowers.pushPrefEnv({
    set: [["full-screen-api.warning.timeout", 1000]],
  });
  await SimpleTest.promiseFocus(window);
});

async function enter(browser) {
  await runAction(browser, "fullscreen");
  await waitForTitle(browser, /^fullscreen true/);
  await TestUtils.waitForCondition(inFullscreen, "The window is fullscreen");
}

async function waitForExit(browser) {
  await TestUtils.waitForCondition(
    () => !window.fullScreen && !root.hasAttribute("inDOMFullscreen"),
    "The window is back"
  );
  await waitForTitle(browser, /^fullscreen false/);
}

add_task(async function test_escape_and_button() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await enter(browser);
  let notice = document.getElementById("fullscreen-warning");
  await TestUtils.waitForCondition(
    () => notice.hasAttribute("onscreen"),
    "The notice is up"
  );
  Assert.ok(!notice.hidden, "The notice is visible");
  Assert.equal(
    gNavToolbox.getBoundingClientRect().bottom <= 0 ||
      !BrowserTestUtils.isVisible(gNavToolbox),
    true,
    "No toolbars"
  );
  await TestUtils.waitForCondition(() => {
    let rect = placeholderOf(browser).getBoundingClientRect();
    return (
      Math.round(rect.width) === window.innerWidth &&
      Math.round(rect.height) === window.innerHeight
    );
  }, "The page fills the window");
  let forward = document.getElementById("cmd_zenWorkspaceForward");
  let ran = BrowserTestUtils.waitForEvent(forward, "command", true, e => {
    e.stopImmediatePropagation();
    return true;
  });
  EventUtils.synthesizeKey("KEY_ArrowRight", { accelKey: true, altKey: true });
  await ran;
  Assert.ok(true, "Zen's shortcuts work in fullscreen");
  EventUtils.synthesizeKey("KEY_Escape", {}, window);
  await waitForExit(browser);

  await enter(browser);
  document.getElementById("fullscreen-exit-button").click();
  await waitForExit(browser);
  await removeTab(tab);
});

add_task(async function test_other_ways_out() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let other = BrowserTestUtils.addTab(gBrowser, "about:blank");

  await enter(browser);
  gBrowser.selectedTab = other;
  await waitForExit(browser);

  gBrowser.selectedTab = tab;
  await enter(browser);
  window.fullScreen = false; // F11
  await waitForExit(browser);

  await enter(browser);
  browser.loadURI(BLINK_PAGE_1);
  await TestUtils.waitForCondition(
    () => !window.fullScreen && !root.hasAttribute("inDOMFullscreen"),
    "Navigating ends it"
  );

  await enter(browser);
  await removeTab(tab);
  await TestUtils.waitForCondition(
    () => !window.fullScreen && !root.hasAttribute("inDOMFullscreen"),
    "Closing the tab ends it"
  );
  BrowserTestUtils.removeTab(other);
});
