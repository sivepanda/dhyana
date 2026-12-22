/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const ROUTER_URL = "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs";
const MANAGER_URL =
  "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs";

// Lazy, so the baseline test can check the modules stay unloaded.
ChromeUtils.defineESModuleGetters(this, {
  compileMatch: ROUTER_URL,
  gZenEngineRouter: ROUTER_URL,
  gZenEngineManager: MANAGER_URL,
});

// The mock backend never touches the network, so these URLs only need to
// parse.
const MOCK_URL_1 = "https://example.org/engine-tabs/one";
const MOCK_URL_2 = "https://example.org/engine-tabs/two";
const MOCK_URL_3 = "https://example.org/engine-tabs/three";

/** Each engine-tab test file runs this with add_setup. */
async function setupEngineTabs() {
  await gZenEngineRouter.ready;
  gZenEngineRouter.clearRules();
  gZenEngineManager.resetForTesting();
  Assert.ok(
    gZenEngineManager.isAvailable("mock"),
    "The mock engine backend is built and enabled"
  );
  registerCleanupFunction(async () => {
    gZenEngineRouter.clearRules();
    await gZenEngineRouter.flush();
  });
}

function isEngineBrowser(browser) {
  return browser?.localName === "zen-engine-browser";
}

/**
 * Resolves when the engine browser finishes a load (and, if given, is at
 * `url`). Call it before triggering the load: the mock answers async.
 */
function waitForEngineLoad(browser, url) {
  return BrowserTestUtils.waitForEvent(
    browser,
    "ZenEngineLoadingStateChanged",
    false,
    event =>
      !event.detail.loading && (!url || browser.currentURI.spec === url)
  );
}

/** Opens a tab in the mock engine and waits for its first load. */
async function openMockTab(url = MOCK_URL_1, { select = true, ...options } = {}) {
  let tab = gZenEngineRouter.openTab(window, url, "mock", options);
  Assert.ok(tab, "addTab returned a tab");
  let browser = tab.linkedBrowser;
  Assert.ok(isEngineBrowser(browser), "The tab has an engine browser");
  let loaded = waitForEngineLoad(browser, url);
  if (select) {
    gBrowser.selectedTab = tab;
  }
  await loaded;
  return tab;
}

function mockView(browser) {
  let view = browser.engineView;
  Assert.ok(view, "The engine browser has a view");
  return view.QueryInterface(Ci.nsIZenEngineMockView);
}

/** Makes the mock engine call a delegate callback, as a real engine would. */
function emitFromEngine(browser, callbackName, ...args) {
  mockView(browser).emit(callbackName, JSON.stringify(args));
}

function recordedInput(browser) {
  let json = mockView(browser).recordedInputJSON;
  return json ? JSON.parse(json) : [];
}

async function removeTab(tab) {
  if (!tab?.isConnected) {
    return;
  }
  let closed = BrowserTestUtils.waitForEvent(tab, "TabClose");
  gBrowser.removeTab(tab);
  await closed;
}

/** Opens the tab context menu on `tab`, the way Zen's own tests do. */
async function openTabContextMenu(tab) {
  let menu = document.getElementById("tabContextMenu");
  let shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  let event = new Event("");
  tab.dispatchEvent(event);
  menu.openPopup(tab, "end_after", 0, 0, true, false, event);
  await shown;
  Assert.equal(TabContextMenu.contextTab, tab, "Menu opened for the tab");
  return menu;
}

/** The tab switcher unloads the previous tab after a short delay. */
function waitForInactive(browser, what) {
  return TestUtils.waitForCondition(() => !browser.docShellIsActive, what);
}
