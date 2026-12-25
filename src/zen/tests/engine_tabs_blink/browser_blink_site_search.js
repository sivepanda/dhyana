/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Site searches from the address bar of a real Blink tab: the results load in
// the tab's engine, and a search can be added from a text field of the page.

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);
const { engineContextMenuPopup } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
);

const START = BLINK_BASE + "blink_page1.html";
const RESULTS = BLINK_BASE + "blink_menu.html";
const FIELD = { x: 40, y: 170 };

function type(text) {
  gURLBar.focus();
  gURLBar.value = "";
  EventUtils.sendString(text);
}

add_task(async function test_site_search_in_blink() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  let site = ZenSiteSearch.save({
    name: "Blink site",
    keywords: "blinksite",
    searchUrl: `${RESULTS}?q={searchTerms}`,
  });
  let tab = await openBlinkTab(START);
  let browser = tab.linkedBrowser;
  registerCleanupFunction(() => {
    Services.prefs.clearUserPref(ZenSiteSearch.SYMBOL_PREF);
    for (let { id, builtIn } of ZenSiteSearch.getAll()) {
      if (!builtIn) {
        ZenSiteSearch.remove(id);
      }
    }
  });

  let expectResults = async (query, what) => {
    await waitForPage(browser, `${RESULTS}?q=${query}`, "Blink menu");
    Assert.equal(gBrowser.selectedTab, tab, `${what}: in the same tab`);
    Assert.equal(tab.linkedBrowser.zenEngine, "blink", "Which stays in Blink");
  };

  for (let id of ["at", "exclamation"]) {
    Services.prefs.setStringPref(ZenSiteSearch.SYMBOL_PREF, id);
    let { symbol } = ZenSiteSearch;

    type(`${symbol}blinksite a&b ${id}`);
    EventUtils.synthesizeKey("KEY_Enter");
    await expectResults(`a%26b%20${id}`, "The shortcut first");

    type(`last ${id} ${symbol}blinksite`);
    EventUtils.synthesizeKey("KEY_Enter");
    await expectResults(`last%20${id}`, "The shortcut last");

    type(`${symbol}blinksite`);
    await TestUtils.waitForCondition(
      () => gURLBar.hasAttribute("breakout-extend") && gURLBar.view.isOpen,
      "The list opens"
    );
    EventUtils.synthesizeKey(" ");
    Assert.equal(
      gURLBar.searchMode?.zenSiteSearch,
      site.id,
      "Space starts searching the site"
    );
    EventUtils.sendString(`mode ${id}`);
    EventUtils.synthesizeKey("KEY_Enter");
    await expectResults(`mode%20${id}`, "In the site's search mode");
  }
  Services.prefs.clearUserPref(ZenSiteSearch.SYMBOL_PREF);
  ZenSiteSearch.remove(site.id);

  info("Add Search for This Site from the page's own text field");
  EventUtils.synthesizeMouse(
    placeholderOf(browser),
    FIELD.x,
    FIELD.y,
    { button: 2 },
    window
  );
  await TestUtils.waitForCondition(
    () => engineContextMenuPopup(window)?.state === "open",
    "The page's menu opens",
    100,
    150
  );
  let popup = engineContextMenuPopup(window);
  let item = popup.querySelector("#zen-engine-context-site-search");
  Assert.ok(item && !item.hidden, "A text field offers to add the search");
  popup.activateItem(item);
  let dialog;
  await TestUtils.waitForCondition(() => {
    dialog = [...document.querySelectorAll(".dialogFrame")]
      .map(frame => frame.contentWindow)
      .find(frame =>
        frame?.location.href.endsWith("zen-site-search-dialog.xhtml")
      );
    return !!dialog?.document.mozSubdialogReady;
  }, "The dialog opens over the Blink tab");
  await dialog.document.mozSubdialogReady;
  let closed = BrowserTestUtils.waitForEvent(dialog, "unload");
  dialog.document
    .getElementById("zen-site-search-dialog")
    .getButton("accept")
    .click();
  await closed;
  await TestUtils.waitForCondition(() => !gDialogBox.isOpen, "It closes");
  Assert.equal(
    ZenSiteSearch.getForHost(new URL(RESULTS).host)?.searchUrl,
    `${RESULTS}?q={searchTerms}`,
    "The search of the results page is saved"
  );
  await removeTab(tab);
});
