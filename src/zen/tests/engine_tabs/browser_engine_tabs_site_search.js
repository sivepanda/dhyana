/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);
const { engineContextMenuPopup, showEngineContextMenu } =
  ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
  );

add_setup(setupEngineTabs);

const RESULTS = "https://example.org/engine-tabs/find?q=cute+cats";

async function openMenu(browser, isEditable) {
  showEngineContextMenu(browser, {
    requestId: 1,
    x: 10,
    y: 10,
    pageURL: browser.currentURI.spec,
    isEditable,
    selectionText: "",
  });
  await TestUtils.waitForCondition(
    () => engineContextMenuPopup(window)?.state == "open",
    "The menu opens"
  );
  return engineContextMenuPopup(window);
}

async function closeMenu(menu) {
  const hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.hidePopup();
  await hidden;
}

async function typeAndEnter(text, options = {}) {
  gURLBar.focus();
  gURLBar.value = "";
  EventUtils.sendString(text);
  EventUtils.synthesizeKey("KEY_Enter", options);
}

add_task(async function test_searches_load_in_the_engine() {
  const site = ZenSiteSearch.save({
    name: "Example",
    keywords: "enginesite",
    searchUrl: "https://example.org/engine-tabs/find?q={searchTerms}",
  });
  const tab = await openMockTab(MOCK_URL_1);
  const browser = tab.linkedBrowser;

  const url = "https://example.org/engine-tabs/find?q=a%26b";
  const loaded = waitForEngineLoad(browser, url);
  await typeAndEnter("@enginesite a&b");
  await loaded;
  is(tab.linkedBrowser, browser, "A tab stays in its engine");

  // Like any other address, a search opens in a new tab in the engine that
  // is set for the site.
  const rule = gZenEngineRouter.addRule({
    match: "https://example.org/*",
    engine: "mock",
  });
  await typeAndEnter("@enginesite other", { altKey: true });
  await TestUtils.waitForCondition(
    () =>
      gBrowser.selectedTab != tab &&
      isEngineBrowser(gBrowser.selectedBrowser) &&
      gBrowser.currentURI.spec ==
        "https://example.org/engine-tabs/find?q=other",
    "A new tab opens the results in the engine of the site"
  );
  gZenEngineRouter.removeRule(rule.id);
  await removeTab(gBrowser.selectedTab);
  await removeTab(tab);
  ZenSiteSearch.remove(site.id);
});

add_task(async function test_add_from_an_engine_tab() {
  const tab = await openMockTab(RESULTS);
  const browser = tab.linkedBrowser;
  let menu = await openMenu(browser, false);
  is(
    menu.querySelector("#zen-engine-context-site-search"),
    null,
    "Only text fields offer it"
  );
  await closeMenu(menu);

  menu = await openMenu(browser, true);
  menu.activateItem(menu.querySelector("#zen-engine-context-site-search"));
  let dialog;
  await TestUtils.waitForCondition(() => {
    dialog = [...document.querySelectorAll(".dialogFrame")]
      .map(frame => frame.contentWindow)
      .find(frame =>
        frame?.location.href.endsWith("zen-site-search-dialog.xhtml")
      );
    return !!dialog?.document.mozSubdialogReady;
  }, "The dialog opens");
  await dialog.document.mozSubdialogReady;
  const closed = BrowserTestUtils.waitForEvent(dialog, "unload");
  dialog.document
    .getElementById("zen-site-search-dialog")
    .getButton("accept")
    .click();
  await closed;
  await TestUtils.waitForCondition(
    () => !gDialogBox.isOpen,
    "The window can be used again"
  );
  const site = ZenSiteSearch.getForHost("example.org");
  is(
    site?.searchUrl,
    "https://example.org/engine-tabs/find?q={searchTerms}",
    "The search works like one from any other tab"
  );
  await removeTab(tab);
  ZenSiteSearch.remove(site.id);
});
