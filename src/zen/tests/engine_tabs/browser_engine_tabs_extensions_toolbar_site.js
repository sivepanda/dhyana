/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* import-globals-from head_extensions_toolbar.js */

// "Set Chromium as default for this site", from the section's button.

Services.scriptloader.loadSubScript(
  getRootDirectory(gTestPath) + "head_extensions_toolbar.js",
  this
);

const SITE = "https://example.org/";

add_setup(async function () {
  await setupExtensionsToolbar();
  registerCleanupFunction(closeExtensionsPanel);
});

function siteItem(menu) {
  return menu.querySelector(".zen-extensions-site-default");
}

function engineOf(item) {
  return document.l10n.getAttributes(item).args.engine;
}

add_task(async function test_there_and_back() {
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, SITE);
  let uri = Services.io.newURI(SITE);
  let menu = await openMenu(section().button, "zen-extensions-button-menu");
  Assert.equal(engineOf(siteItem(menu)), "Chromium", "It offers the other one");
  let changed = BrowserTestUtils.waitForEvent(tab, "ZenEngineChanged");
  await choose(menu, siteItem(menu));
  await changed;
  Assert.equal(gZenEngineRouter.engineOfTab(tab), "mock", "At once");
  Assert.equal(gZenEngineRouter.siteRuleEngine(uri), "mock", "From now on");
  Assert.equal(gBrowser.selectedTab, tab, "In the same tab");

  let panel = await openExtensionsPanel();
  let row = panel.querySelector(".zen-extensions-site");
  Assert.equal(
    engineOf(row.querySelector(".zen-extensions-name")),
    "Firefox",
    "The way back is in the panel"
  );
  row.click();
  Assert.equal(gZenEngineRouter.engineOfTab(tab), "gecko", "Back");
  Assert.deepEqual(gZenEngineRouter.getRules(), [], "And no rule is left");
  await removeTab(tab);
});

add_task(async function test_other_rules_stay() {
  let all = gZenEngineRouter.addRule({ match: "*://*/*", engine: "mock" });
  let uri = Services.io.newURI(SITE);
  gZenEngineRouter.setSiteDefault(uri, "gecko");
  Assert.equal(gZenEngineRouter.engineForURI(uri), "gecko", "This site is out");
  Assert.equal(
    gZenEngineRouter.engineForURI("https://example.com/"),
    "mock",
    "The rule for all sites is still there"
  );
  gZenEngineRouter.setSiteDefault(uri, "mock");
  Assert.deepEqual(
    gZenEngineRouter.getRules().map(rule => rule.id),
    [all.id],
    "Going back leaves only that"
  );
  gZenEngineRouter.clearRules();
});

add_task(async function test_where_it_is_not_offered() {
  let tab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "about:blank"
  );
  let menu = await openMenu(section().button, "zen-extensions-button-menu");
  Assert.ok(siteItem(menu).hidden, "Not without a site");
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.hidePopup();
  await hidden;
  await removeTab(tab);

  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  await TestUtils.waitForCondition(() => win.gZenExtensionsSection, "Set up");
  await BrowserTestUtils.openNewForegroundTab(win.gBrowser, SITE);
  let site = win.gZenExtensionsSection.panel.siteDefault();
  Assert.ok(site.isPrivate, "A private window can't choose");
  win.gZenExtensionsSection.panel.switchSiteDefault();
  Assert.deepEqual(gZenEngineRouter.getRules(), [], "And stores nothing");
  await BrowserTestUtils.closeWindow(win);
});
