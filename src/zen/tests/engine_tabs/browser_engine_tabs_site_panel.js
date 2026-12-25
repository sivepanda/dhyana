/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* import-globals-from head_extensions_toolbar.js */

// "Always open in Firefox/Chromium" in the site panel of the URL bar.

Services.scriptloader.loadSubScript(
  getRootDirectory(gTestPath) + "head_extensions_toolbar.js",
  this
);

const SITE = "https://example.org/";

add_setup(async function () {
  await setupExtensionsToolbar();
});

async function openSitePanel(win = window) {
  let panel = win.document.getElementById("zen-unified-site-data-panel");
  let shown = BrowserTestUtils.waitForPopupEvent(panel, "shown");
  // As gUnifiedExtensions.togglePanel does it, without the button's hover.
  win.PanelMultiView.openPopup(panel, win.document.getElementById("nav-bar"), {
    position: "bottomleft topleft",
  });
  await shown;
  return panel;
}

async function closeSitePanel(win = window) {
  let panel = win.document.getElementById("zen-unified-site-data-panel");
  let hidden = BrowserTestUtils.waitForPopupEvent(panel, "hidden");
  win.PanelMultiView.hidePopup(panel);
  await hidden;
}

function engines(win = window) {
  let section = win.document.getElementById("zen-site-data-section-engine");
  let [gecko, blink] = section.querySelectorAll("toolbarbutton");
  return { section, gecko, blink };
}

const isChosen = button => button.getAttribute("aria-checked") === "true";

add_task(async function test_there_and_back() {
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, SITE);
  let uri = Services.io.newURI(SITE);
  let { section, gecko, blink } = engines();
  for (let [button, engine] of [
    [blink, "mock"],
    [gecko, "gecko"],
  ]) {
    await openSitePanel();
    await TestUtils.waitForCondition(() => !section.hidden, "It is offered");
    Assert.ok(!isChosen(button), "The other one is chosen now");
    let changed = BrowserTestUtils.waitForEvent(tab, "ZenEngineChanged");
    let clicked = BrowserTestUtils.waitForEvent(section, "command");
    EventUtils.synthesizeMouseAtCenter(button, {});
    await clicked;
    await changed;
    await TestUtils.waitForCondition(
      () => gBrowser.currentURI.spec === SITE,
      "The page is back"
    );
    Assert.equal(gZenEngineRouter.engineOfTab(tab), engine, "At once");
    Assert.equal(gZenEngineRouter.siteDefault(uri), engine, "And from now on");
  }
  Assert.deepEqual(gZenEngineRouter.getRules(), [], "No rule is left");

  await openSitePanel();
  Assert.ok(isChosen(gecko) && !isChosen(blink), "Shows what is chosen");
  await closeSitePanel();
  await removeTab(tab);
});

add_task(async function test_where_it_is_not_offered() {
  let tab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "about:blank"
  );
  await openSitePanel();
  Assert.ok(engines().section.hidden, "Not without a site");
  await closeSitePanel();
  await removeTab(tab);

  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  await TestUtils.waitForCondition(() => win.gZenExtensionsSection, "Set up");
  await BrowserTestUtils.openNewForegroundTab(win.gBrowser, SITE);
  await openSitePanel(win);
  let { section, gecko, blink } = engines(win);
  await TestUtils.waitForCondition(() => !section.hidden, "Shown");
  Assert.ok(gecko.disabled && blink.disabled, "A private window can't choose");
  await closeSitePanel(win);

  let rule = gZenEngineRouter.addRule({ match: "example.org", engine: "mock" });
  gZenEngineRouter.updateTabContextMenu(win, win.gBrowser.selectedTab);
  Assert.ok(
    win.document.getElementById("context_zenAlwaysOpenInEngine").hidden,
    "Nor in the tab menu"
  );
  gZenEngineRouter.removeRule(rule.id);
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_names() {
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, SITE);
  gZenEngineRouter.updateTabContextMenu(window, tab);
  Assert.equal(
    document.querySelector('#context_zenReopenInEngine [data-engine="gecko"]')
      .label,
    "Firefox",
    "The tab menu has the browsers' names"
  );
  Assert.equal(gZenEngineManager.displayName("blink"), "Chromium");
  await removeTab(tab);
});
