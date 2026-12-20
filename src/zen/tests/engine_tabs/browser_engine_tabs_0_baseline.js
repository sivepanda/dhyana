/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// No add_setup(setupEngineTabs) here: it would load the engine modules,
// which is exactly what this test checks doesn't happen.

const TAB_COUNT = 50;

add_task(async function test_gecko_tabs_cost_nothing_without_rules() {
  Assert.ok(
    !Services.prefs.getBoolPref("zen.engines.routing.enabled", false),
    "No routing rules, so the Tabbrowser hook is off"
  );
  // Another test in this run may already have loaded the router; then its
  // counters must not move.
  let routerLoaded = Cu.isESModuleLoaded(ROUTER_URL);
  let managerLoaded = Cu.isESModuleLoaded(MANAGER_URL);
  let callsBefore = routerLoaded ? gZenEngineRouter.stats.hookCalls : 0;

  let tabs = [];
  for (let i = 0; i < TAB_COUNT; i++) {
    let tab = BrowserTestUtils.addTab(gBrowser, `https://example.com/?tab=${i}`);
    tabs.push(tab);
  }
  await Promise.all(
    tabs.map(tab => BrowserTestUtils.browserLoaded(tab.linkedBrowser))
  );
  for (let tab of tabs) {
    Assert.equal(tab.linkedBrowser.localName, "browser", "A Gecko tab");
    Assert.ok(!tab.hasAttribute("zen-engine"), "Not marked as an engine tab");
  }
  for (let tab of tabs) {
    BrowserTestUtils.removeTab(tab);
  }

  if (!routerLoaded) {
    Assert.ok(
      !Cu.isESModuleLoaded(ROUTER_URL),
      "Opening and closing Gecko tabs didn't load the engine router"
    );
  } else {
    Assert.equal(
      gZenEngineRouter.stats.hookCalls,
      callsBefore,
      "The router was never called"
    );
  }
  if (!managerLoaded) {
    Assert.ok(
      !Cu.isESModuleLoaded(MANAGER_URL),
      "…nor the engine manager"
    );
  }
  if (!routerLoaded) {
    Assert.ok(
      !customElements.get("zen-engine-browser"),
      "<zen-engine-browser> wasn't defined"
    );
  }
});
