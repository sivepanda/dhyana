/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// "Chromium" and "Firefox" in the menu of the New Tab button.

const { UrlbarTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/UrlbarTestUtils.sys.mjs"
);

add_setup(async function () {
  await setupBlink();
  await gZenEngineRouter.ready;
});

function engineItem(engine) {
  const button = gZenWorkspaces.activeWorkspaceStrip.querySelector(
    "#tabs-newtab-button"
  );
  EventUtils.synthesizeMouseAtCenter(button, {
    type: "contextmenu",
    button: 2,
  });
  return gZenUIManager.newTabMenu.element.querySelector(
    `[data-engine="${engine}"]`
  );
}

add_task(async function test_next_tab_engine() {
  if (!blinkAvailable()) {
    ok(true, "SKIPPED: no Blink");
    return;
  }
  gZenEngineRouter.setNextTabEngine(window, "blink");
  let tab = gBrowser.addTrustedTab(BLINK_PAGE_1);
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.zenEngine === "blink",
    "The next tab opens in Chromium"
  );
  let next = gBrowser.addTrustedTab(BLINK_PAGE_1);
  await BrowserTestUtils.browserLoaded(next.linkedBrowser);
  Assert.ok(!next.linkedBrowser.zenEngine, "Only that one");
  await removeTab(next);
  await removeTab(tab);

  let rule = gZenEngineRouter.addRule({ match: "127.0.0.1", engine: "blink" });
  gZenEngineRouter.setNextTabEngine(window, "gecko");
  tab = gBrowser.addTrustedTab(BLINK_PAGE_1);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser);
  Assert.ok(!tab.linkedBrowser.zenEngine, "Firefox goes before a site's rule");
  await removeTab(tab);
  gZenEngineRouter.clearRules();
  Assert.ok(
    !Services.prefs.getBoolPref("zen.engines.routing.enabled", false),
    "Tabs don't ask the router any more"
  );
  void rule;
});

add_task(async function test_container_in_chromium() {
  if (!blinkAvailable()) {
    return;
  }
  const [{ userContextId }] = ContextualIdentityService.getPublicIdentities();
  engineItem("blink");
  const row = gZenUIManager.newTabMenu.element.querySelector(
    `.container[data-usercontextid="${userContextId}"]`
  );
  row.focus();
  EventUtils.synthesizeKey("KEY_ArrowRight");
  Assert.ok(
    document.activeElement.matches(".zen-newtab-menu-side"),
    "The right arrow goes to the container's Chromium button"
  );
  const opened = BrowserTestUtils.waitForEvent(window, "TabOpen");
  EventUtils.synthesizeKey("KEY_Enter");
  const { target: tab } = await opened;
  Assert.equal(tab.userContextId, userContextId, "The tab is in the container");
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.zenEngine === "blink",
    "and in Chromium"
  );
  tab.linkedBrowser.fixupAndLoadURIString(BLINK_PAGE_1, {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.currentURI.spec === BLINK_PAGE_1,
    "A page opens in it"
  );
  Assert.equal(tab.linkedBrowser.zenEngine, "blink", "It's still Chromium");
  Assert.equal(tab.linkedBrowser.userContextId, userContextId, "as before");
  const loaded = BrowserTestUtils.browserLoaded(
    gZenEngineRouter.reopenIn(tab, "gecko"),
    false,
    BLINK_PAGE_1
  );
  await loaded;
  Assert.equal(
    tab.linkedBrowser.contentPrincipal.userContextId,
    userContextId,
    "Reopened in Firefox it keeps its container"
  );
  await removeTab(tab);
});

add_task(async function test_with_new_tab_bar() {
  if (!blinkAvailable()) {
    return;
  }
  const manager = gZenUIManager;
  const testing = manager.testingEnabled;
  manager.testingEnabled = false;
  await SpecialPowers.pushPrefEnv({
    set: [["zen.urlbar.replace-newtab", true]],
  });
  registerCleanupFunction(() => (manager.testingEnabled = testing));

  async function enterAddress(url) {
    engineItem("blink").click();
    await TestUtils.waitForCondition(
      () => gURLBar.hasAttribute("zen-newtab"),
      "The new tab bar opens"
    );
    Assert.equal(
      gURLBar.getAttribute("zen-next-engine"),
      "blink",
      "and shows the engine"
    );
    await UrlbarTestUtils.promiseAutocompleteResultPopup({
      window,
      waitForFocus: SimpleTest.waitForFocus,
      value: url,
    });
    EventUtils.synthesizeKey("KEY_Enter");
    await TestUtils.waitForCondition(
      () =>
        gBrowser.selectedBrowser.zenEngine === "blink" &&
        gBrowser.currentURI.spec === url,
      "The address opens in Chromium",
      100,
      300
    );
    await TestUtils.waitForCondition(
      () => !gURLBar.hasAttribute("zen-next-engine"),
      "The bar is back to normal"
    );
  }

  let page = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    BLINK_PAGE_1
  );
  let count = gBrowser.tabs.length;
  await enterAddress(BLINK_PAGE_2);
  Assert.equal(gBrowser.tabs.length, count + 1, "in a tab of its own");
  Assert.ok(!page.linkedBrowser.zenEngine, "The page before stays as it was");
  await removeTab(gBrowser.selectedTab);

  let blank = BrowserTestUtils.addTab(gBrowser, "about:blank");
  gBrowser.selectedTab = blank;
  await enterAddress(BLINK_PAGE_2);
  if (gBrowser.selectedTab !== blank) {
    await removeTab(gBrowser.selectedTab);
  }
  await removeTab(blank);
  gBrowser.selectedTab = page;

  engineItem("blink").click();
  await TestUtils.waitForCondition(() => gURLBar.hasAttribute("zen-newtab"));
  gURLBar._zenHandleUrlbarClose();
  await TestUtils.waitForCondition(
    () => !Services.prefs.getBoolPref("zen.engines.routing.enabled", false),
    "Closing the bar forgets the choice"
  );
  await removeTab(page);
  manager.testingEnabled = testing;
});
