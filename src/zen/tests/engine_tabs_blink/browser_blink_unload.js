/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Unloading Blink tabs: the view closes, the tab keeps its title and
// history, the host stops once no Blink view is left, and showing the tab
// again loads it with its history.

add_setup(setupBlink);

const SYSTEM = Services.scriptSecurityManager.getSystemPrincipal();

async function blinkTabWithHistory() {
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  browser.loadURI(Services.io.newURI(BLINK_PAGE_2), {
    triggeringPrincipal: SYSTEM,
  });
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  await TestUtils.waitForCondition(
    () => browser.engineHistory.entries.length == 2,
    "The engine reported both entries"
  );
  return tab;
}

async function unloadAndReload(tab, what) {
  let other = gBrowser.tabs.find(t => t != tab && !t.linkedBrowser?.zenEngine);
  await BrowserTestUtils.switchTab(gBrowser, other);
  let views = gZenEngineManager.liveViewCount("blink");
  Assert.ok(await gBrowser.explicitUnloadTabs([tab]), `${what}: unloaded`);
  Assert.ok(tab.isConnected, `${what}: the tab stays`);
  Assert.ok(!tab.linkedBrowser.engineView, `${what}: its engine view is gone`);
  Assert.ok(tab.hasAttribute("pending"), `${what}: pending`);
  Assert.equal(tab.label, "Blink two", `${what}: keeps its title`);
  Assert.equal(
    gZenEngineManager.liveViewCount("blink"),
    views - 1,
    `${what}: its view was closed`
  );
  await TestUtils.waitForCondition(
    () => blinkBackend().hostPid === 0,
    `${what}: the host stops once no Blink view is left`
  ).catch(e => {
    info(
      `views ${gZenEngineManager.liveViewCount("blink")}, ` +
        `initialized ${gZenEngineManager.isInitialized("blink")}, ` +
        `host ${blinkBackend().hostPid}, linkedPanel ${tab.linkedPanel}, ` +
        `browser ${tab.linkedBrowser.localName} view ${!!tab.linkedBrowser.engineView}`
    );
    throw e;
  });

  await BrowserTestUtils.switchTab(gBrowser, tab);
  let browser = tab.linkedBrowser;
  Assert.equal(browser.localName, "zen-engine-browser", `${what}: Blink again`);
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  Assert.greater(blinkBackend().hostPid, 0, `${what}: the host started again`);
  Assert.ok(!tab.hasAttribute("pending"), `${what}: loaded`);
  Assert.ok(browser.canGoBack, `${what}: kept its history`);
  browser.goBack();
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
}

add_task(async function test_unload_blink_tab() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.idle-shutdown-seconds", 0]],
  });
  let tab = await blinkTabWithHistory();
  await unloadAndReload(tab, "Unloaded tab");
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_unload_essential_blink_tab() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.idle-shutdown-seconds", 0]],
  });
  let tab = await blinkTabWithHistory();
  gZenPinnedTabManager.addToEssentials(tab);
  Assert.ok(tab.hasAttribute("zen-essential"), "An essential Blink tab");
  await unloadAndReload(tab, "Unloaded essential");
  Assert.ok(tab.hasAttribute("zen-essential"), "Still essential");
  gZenPinnedTabManager.removeEssentials(tab);
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});
