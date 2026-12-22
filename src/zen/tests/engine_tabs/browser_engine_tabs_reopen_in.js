/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

const GECKO_URL = "https://example.com/";

function tabState(tab) {
  return {
    index: tab._tPos,
    pinned: tab.pinned,
    essential: tab.hasAttribute("zen-essential"),
    workspace: tab.getAttribute("zen-workspace-id"),
    parent: tab.parentNode,
    selected: tab.selected,
  };
}

function assertSameTab(before, tab, what) {
  let after = tabState(tab);
  Assert.ok(tab.isConnected, `${what}: the tab element is still there`);
  Assert.equal(after.index, before.index, `${what}: same position`);
  Assert.equal(after.pinned, before.pinned, `${what}: same pinned state`);
  Assert.equal(after.essential, before.essential, `${what}: same essential state`);
  Assert.equal(after.workspace, before.workspace, `${what}: same space`);
  Assert.equal(after.parent, before.parent, `${what}: same container`);
  Assert.equal(after.selected, before.selected, `${what}: same selection`);
}

async function openGeckoTab(url = GECKO_URL) {
  let tab = BrowserTestUtils.addTab(gBrowser, url);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, url);
  return tab;
}

add_task(async function test_reopen_keeps_tab_in_place() {
  let first = await openGeckoTab();
  let tab = await openGeckoTab();
  let last = await openGeckoTab();
  gBrowser.selectedTab = tab;

  let before = tabState(tab);
  let oldBrowser = tab.linkedBrowser;
  let permanentKey = oldBrowser.permanentKey;
  Assert.ok(!isEngineBrowser(oldBrowser), "Starts in Gecko");

  let newBrowser = gZenEngineRouter.reopenIn(tab, "mock");
  let loaded = waitForEngineLoad(newBrowser, GECKO_URL);
  Assert.ok(isEngineBrowser(newBrowser), "Now an engine browser");
  Assert.equal(tab.linkedBrowser, newBrowser, "The tab points at it");
  Assert.equal(gBrowser.getTabForBrowser(newBrowser), tab, "Lookup works");
  Assert.equal(gBrowser.getTabForBrowser(oldBrowser), null, "Old browser forgotten");
  Assert.ok(!oldBrowser.isConnected, "The Gecko browser was removed");
  Assert.equal(newBrowser.permanentKey, permanentKey, "Same session store key");
  Assert.equal(gBrowser.selectedBrowser, newBrowser, "Selected browser updated");
  Assert.equal(tab.getAttribute("zen-engine"), "mock", "Tab marked as mock");
  assertSameTab(before, tab, "Gecko → Mock");
  await loaded;
  Assert.equal(newBrowser.currentURI.spec, GECKO_URL, "Same page in the mock");

  Assert.strictEqual(
    gZenEngineRouter.reopenIn(tab, "mock"),
    null,
    "Reopening in the same engine does nothing"
  );

  let back = gZenEngineRouter.reopenIn(tab, "gecko");
  await BrowserTestUtils.browserLoaded(back, false, GECKO_URL);
  Assert.ok(!isEngineBrowser(back), "Back in Gecko");
  Assert.ok(!tab.hasAttribute("zen-engine"), "Tab no longer marked");
  Assert.equal(back.permanentKey, permanentKey, "Still the same key");
  assertSameTab(before, tab, "Mock → Gecko");
  Assert.equal(gBrowser.currentURI.spec, GECKO_URL, "Gecko loaded the page");

  await removeTab(first);
  await removeTab(tab);
  await removeTab(last);
});

add_task(async function test_reopen_keeps_pin_and_space() {
  let other = await openGeckoTab();
  let tab = await openGeckoTab();
  gBrowser.pinTab(tab);
  Assert.ok(tab.pinned, "Pinned");
  let before = tabState(tab);
  Assert.ok(before.workspace, "The tab belongs to a space");

  let engineBrowser = gZenEngineRouter.reopenIn(tab, "mock");
  await waitForEngineLoad(engineBrowser, GECKO_URL);
  assertSameTab(before, tab, "Pinned Gecko → Mock");

  // Switch away and back: the pinned engine tab keeps working.
  gBrowser.selectedTab = other;
  gBrowser.selectedTab = tab;
  Assert.equal(gBrowser.selectedBrowser, engineBrowser, "Engine browser selected");

  let geckoBrowser = gZenEngineRouter.reopenIn(tab, "gecko");
  await BrowserTestUtils.browserLoaded(geckoBrowser, false, GECKO_URL);
  assertSameTab(
    { ...before, selected: tab.selected },
    tab,
    "Pinned Mock → Gecko"
  );

  gBrowser.unpinTab(tab);
  await removeTab(tab);
  await removeTab(other);
});

add_task(async function test_reopen_from_context_menu() {
  let tab = await openGeckoTab();
  await BrowserTestUtils.switchTab(gBrowser, tab);
  let before = tabState(tab);

  let menu = await openTabContextMenu(tab);

  let reopen = document.getElementById("context_zenReopenInEngine");
  Assert.ok(reopen, "The Reopen in menu exists");
  Assert.ok(!reopen.hidden, "It is shown when another engine is available");
  let popup = reopen.menupopup;
  let geckoItem = popup.querySelector("[data-engine='gecko']");
  let mockItem = popup.querySelector("[data-engine='mock']");
  Assert.ok(geckoItem.hasAttribute("checked"), "Gecko is the current engine");
  Assert.ok(geckoItem.disabled, "The current engine can't be picked");
  Assert.ok(!mockItem.hidden, "Mock is offered");

  // Submenus don't open reliably in headless runs; fire the item's command,
  // as a click on it would.
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  mockItem.doCommand();
  menu.hidePopup();
  await hidden;

  // Poll for the end state: the mock may finish loading before a load
  // listener could be added.
  await TestUtils.waitForCondition(
    () =>
      isEngineBrowser(tab.linkedBrowser) &&
      tab.linkedBrowser.currentURI.spec === GECKO_URL &&
      !tab.linkedBrowser.isLoadingDocument,
    "The tab was reopened in the mock engine and loaded"
  );
  assertSameTab(before, tab, "Context menu Gecko → Mock");

  await removeTab(tab);
});

add_task(async function test_always_open_site_in_engine() {
  let tab = await openGeckoTab();
  await BrowserTestUtils.switchTab(gBrowser, tab);
  let engineBrowser = gZenEngineRouter.reopenIn(tab, "mock");
  await waitForEngineLoad(engineBrowser, GECKO_URL);

  let menu = await openTabContextMenu(tab);
  let always = document.getElementById("context_zenAlwaysOpenInEngine");
  Assert.ok(!always.hidden, "Offered: no rule sends example.com to Mock yet");
  Assert.equal(always.getAttribute("label"), "Always open example.com in Mock");
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.activateItem(always);
  await hidden;

  Assert.equal(
    gZenEngineRouter.engineForURI("https://example.com/other"),
    "mock",
    "The site now opens in Mock"
  );
  let routed = BrowserTestUtils.addTab(gBrowser, "https://example.com/other");
  Assert.ok(isEngineBrowser(routed.linkedBrowser), "A new tab is routed");

  // And back: in Gecko, "Always open in Gecko" removes the rule.
  let gecko = gZenEngineRouter.reopenIn(tab, "gecko");
  await BrowserTestUtils.browserLoaded(gecko, false, GECKO_URL);
  gZenEngineRouter.alwaysOpenSiteIn(gecko.currentURI, "gecko");
  Assert.equal(
    gZenEngineRouter.engineForURI("https://example.com/other"),
    null,
    "No rule left for the site"
  );

  await removeTab(routed);
  await removeTab(tab);
});
