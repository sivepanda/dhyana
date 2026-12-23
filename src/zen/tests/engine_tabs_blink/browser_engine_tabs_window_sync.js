/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// With window sync on (the default), switching to a synced engine tab in a
// second window must not try to swap docshells it doesn't have.

add_setup(async function () {
  await gZenEngineRouter.ready;
  gZenEngineManager.resetForTesting();
  Assert.ok(
    Services.prefs.getBoolPref("zen.window-sync.enabled"),
    "Window sync is on, as by default"
  );
});

add_task(async function test_window_sync_skips_engine_browsers() {
  let tabsBefore = new Set(gBrowser.tabs);
  let errors = [];
  let listener = {
    observe(message) {
      if (
        message instanceof Ci.nsIScriptError &&
        /swapping browsers/i.test(message.errorMessage)
      ) {
        errors.push(message.errorMessage);
      }
    },
  };
  Services.console.registerListener(listener);

  let tab = gZenEngineRouter.openTab(window, "https://example.org/sync", "mock", {});
  let browser = tab.linkedBrowser;
  gBrowser.selectedTab = tab;
  await TestUtils.waitForCondition(
    () => browser.currentURI.spec === "https://example.org/sync",
    "The mock tab loaded"
  );
  let view = browser.engineView;

  await gZenWorkspaces.promiseInitialized;
  let win = await BrowserTestUtils.openNewBrowserWindow();
  await win.gZenWorkspaces.promiseInitialized;
  let other = await TestUtils.waitForCondition(
    () => win.gZenWindowSync.getItemFromWindow(win, tab.id),
    "The tab is synced into the new window"
  );
  win.gBrowser.selectedTab = other;
  await new Promise(resolve => win.setTimeout(resolve, 500));
  window.focus();
  gBrowser.selectedTab = tab;
  await new Promise(resolve => setTimeout(resolve, 500));

  Assert.equal(tab.linkedBrowser, browser, "The engine browser stayed put");
  Assert.equal(browser.engineView, view, "And kept its view");
  Assert.ok(!browser.mDestroyed, "And wasn't destroyed");
  Assert.deepEqual(errors, [], "No swap was attempted");

  Services.console.unregisterListener(listener);
  // Not closeWindow(): it waits for a last message from each tab's content
  // process, and the synced engine tab has none.
  let closed = BrowserTestUtils.domWindowClosed(win);
  win.close();
  await closed;
  // The new window's own first tab was synced into this one too.
  for (let t of gBrowser.tabs.filter(t => !tabsBefore.has(t))) {
    gBrowser.removeTab(t);
  }
});
