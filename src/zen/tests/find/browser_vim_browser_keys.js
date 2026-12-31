/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The keys of vim navigation for tabs, spaces and the URL bar. They don't
// depend on the engine but for the page they start from:
// browser_blink_vim_navigation.js.

const { gZenVimKeymap } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimKeymap.sys.mjs"
);
const PAGE = "https://example.com/browser/zen/tests/find/navigation_page.html";

ChromeUtils.defineESModuleGetters(this, {
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
  UrlbarTestUtils: "resource://testing-common/UrlbarTestUtils.sys.mjs",
});

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.find.vim-mode.intros-left", 0]],
  });
  UrlbarTestUtils.init(this);
});

const SHORTCUT =
  AppConstants.platform === "macosx" ? { metaKey: true } : { altKey: true };
const key = (name, opts = {}) => EventUtils.synthesizeKey(name, opts, window);
const pill = () => document.querySelector(".zen-vim-overlay:not([leaving])");
const pending = () => pill()?.querySelector(".zen-vim-pending").textContent;
const upper = name => key(name, { shiftKey: true });

const openTab = hash =>
  BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE + hash);

async function startNavigation() {
  gBrowser.selectedBrowser.focus();
  key(";", SHORTCUT);
  await TestUtils.waitForCondition(pill, "The pill shows up");
}

/** The selected tab, once navigation is on in it. */
const waitForNavigationIn = (tab, message) =>
  TestUtils.waitForCondition(
    () =>
      gBrowser.selectedTab === tab &&
      pill()?.parentNode.contains(tab.linkedBrowser),
    message
  );

add_task(async function test_tabs() {
  let blank = gBrowser.selectedTab;
  for (let hash of ["#1", "#2", "#3"]) {
    await openTab(hash);
  }
  // Where new tabs open is a setting.
  let [first, second, third] = gBrowser.visibleTabs.filter(tab =>
    tab.linkedBrowser.currentURI.spec.startsWith(PAGE)
  );
  gBrowser.moveTabToStart(blank);
  gBrowser.selectedTab = first;
  await SimpleTest.promiseFocus(first.linkedBrowser);
  await startNavigation();
  upper("J");
  upper("J");
  await waitForNavigationIn(third, "J twice, without waiting");
  upper("K");
  await waitForNavigationIn(second, "K goes back");
  key("g");
  Assert.equal(pending(), "g", "The pill shows the first key");
  key("t");
  await waitForNavigationIn(third, "gt");
  Assert.equal(pending(), "");
  key("g");
  upper("T");
  await waitForNavigationIn(second, "gT");
  key("g");
  key("$", { shiftKey: true });
  await waitForNavigationIn(
    gBrowser.visibleTabs.at(-1),
    "g$ goes to the last tab"
  );
  Assert.equal(gBrowser.selectedTab, third);

  let url = third.linkedBrowser.currentURI.spec;
  await SimpleTest.promiseClipboardChange(url, () => {
    key("y");
    key("y");
  });
  let closedBefore = SessionStore.getClosedTabCountForWindow(window);
  let closed = BrowserTestUtils.waitForEvent(third, "TabClose");
  key("x");
  await closed;
  await TestUtils.waitForCondition(
    () => pill()?.parentNode.contains(gBrowser.selectedBrowser),
    "On in the tab after it"
  );
  await TestUtils.waitForCondition(
    () => SessionStore.getClosedTabCountForWindow(window) > closedBefore,
    "The browser remembers it"
  );
  let opened = BrowserTestUtils.waitForEvent(gBrowser.tabContainer, "TabOpen");
  upper("X");
  let { target } = await opened;
  await waitForNavigationIn(target, "X brings it back");
  await TestUtils.waitForCondition(
    () => target.linkedBrowser.currentURI.spec === url
  );

  let loaded = BrowserTestUtils.browserLoaded(target.linkedBrowser);
  await TestUtils.waitForCondition(
    () => !target.linkedBrowser.webProgress.isLoadingDocument
  );
  key("r");
  await loaded;
  await waitForNavigationIn(target, "r loads it again");

  key("c");
  Assert.equal(pending(), "c");
  await TestUtils.waitForCondition(
    () => pending() === "",
    "A key alone is forgotten"
  );
  key("KEY_Escape");
  Assert.ok(!pill());
  for (let tab of [first, second, target]) {
    BrowserTestUtils.removeTab(tab);
  }
});

add_task(async function test_url_bar() {
  let first = await openTab("#searched");
  let second = await openTab("#2");
  await SimpleTest.promiseFocus(second.linkedBrowser);
  await startNavigation();
  upper("T");
  await TestUtils.waitForCondition(
    () => gURLBar.focused && gURLBar.searchMode,
    "T searches"
  );
  Assert.equal(
    gURLBar.searchMode.source,
    UrlbarShared.RESULT_SOURCE.TABS,
    "The tabs"
  );
  Assert.ok(!pill(), "Navigation steps aside");
  EventUtils.sendString("searched", window);
  await UrlbarTestUtils.promiseSearchComplete(window);
  key("KEY_ArrowDown");
  key("KEY_Enter");
  await waitForNavigationIn(first, "Navigation goes on in the tab");

  key("o");
  await TestUtils.waitForCondition(() => gURLBar.focused, "o is for addresses");
  await UrlbarTestUtils.promisePopupClose(window);
  gBrowser.selectedBrowser.focus();
  await waitForNavigationIn(first, "Back in the page it goes on");
  let tabs = [...gBrowser.tabs];
  key("t");
  await TestUtils.waitForCondition(() => gURLBar.focused, "t is for new tabs");
  await UrlbarTestUtils.promisePopupClose(window);
  gBrowser.selectedTab = first;
  first.linkedBrowser.focus();
  for (let tab of gBrowser.tabs) {
    if (!tabs.includes(tab)) {
      BrowserTestUtils.removeTab(tab);
    }
  }
  if (!pill()) {
    await startNavigation();
  }
  key("KEY_Escape");
  BrowserTestUtils.removeTab(first);
  BrowserTestUtils.removeTab(second);
});

add_task(async function test_spaces() {
  let { activeWorkspace } = gZenWorkspaces;
  let space = await gZenWorkspaces.createAndSaveWorkspace("Vim space");
  let there = await openTab("#there");
  await gZenWorkspaces.changeWorkspaceWithID(activeWorkspace);
  let here = await openTab("#here");
  await SimpleTest.promiseFocus(here.linkedBrowser);
  await startNavigation();
  key("c");
  key("n");
  await TestUtils.waitForCondition(
    () => gZenWorkspaces.activeWorkspace === space.uuid,
    "cn: the next space"
  );
  await waitForNavigationIn(there, "Navigation goes on there");
  key("c");
  key("p");
  await waitForNavigationIn(here, "cp: the one before");

  key("c");
  key("w");
  await TestUtils.waitForCondition(
    () => gURLBar.focused && gURLBar.searchMode,
    "cw searches"
  );
  Assert.equal(
    gURLBar.searchMode.source,
    UrlbarShared.RESULT_SOURCE.WORKSPACES,
    "The spaces"
  );
  EventUtils.sendString("vim", window);
  await UrlbarTestUtils.promiseSearchComplete(window);
  key("KEY_Enter");
  await TestUtils.waitForCondition(
    () => gZenWorkspaces.activeWorkspace === space.uuid,
    "Its name and Enter go there"
  );
  await waitForNavigationIn(there, "Navigation goes on there");
  key("KEY_Escape");
  await gZenWorkspaces.changeWorkspaceWithID(activeWorkspace);
  BrowserTestUtils.removeTab(here);
  BrowserTestUtils.removeTab(there);
  await gZenWorkspaces.removeWorkspace(space.uuid);
});

add_task(async function test_help() {
  let tab = await openTab("");
  await SimpleTest.promiseFocus(tab.linkedBrowser);
  await startNavigation();
  let help = pill().querySelector(".zen-vim-help");
  Assert.ok(!BrowserTestUtils.isVisible(help));
  key("g");
  upper("?");
  await TestUtils.waitForCondition(
    () => BrowserTestUtils.isVisible(help),
    "g? shows all keys"
  );
  Assert.equal(help.children.length, gZenVimKeymap.groups.length + 1);
  await document.l10n.translateFragment(help);
  let rows = [...help.querySelectorAll(".zen-vim-help-row")];
  Assert.equal(help.children.length, rows.length + 1);
  for (let row of rows) {
    Assert.ok(row.lastElementChild.textContent, row.textContent.trim());
  }
  key("KEY_Escape");
  await TestUtils.waitForCondition(
    () => !BrowserTestUtils.isVisible(help),
    "Escape hides them"
  );
  Assert.ok(pill(), "And only them");
  key("KEY_Escape");
  BrowserTestUtils.removeTab(tab);
});

add_task(async function test_off() {
  let tab = await openTab("");
  let browser = tab.linkedBrowser;
  await SimpleTest.promiseFocus(browser);
  let expected = [];
  for (let name of "fHLJKTxXotrgicwypP") {
    key(name, { shiftKey: name !== name.toLowerCase() });
    expected.push(name);
  }
  await TestUtils.waitForCondition(
    () => browser.contentTitle === `0 0 0 [${expected.join(" ")}]`,
    "Without navigation they are all the page's"
  );
  Assert.equal(gBrowser.selectedTab, tab);
  BrowserTestUtils.removeTab(tab);
});
