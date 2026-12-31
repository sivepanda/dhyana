/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Ctrl+Tab in recently used order, with the settings that also hold for the
// order of the tab strip.

const RECENT = "browser.ctrlTab.sortByRecentlyUsed";
const SKIP_PENDING = "zen.tabs.ctrl-tab.ignore-pending-tabs";
const SKIP_ESSENTIALS = "zen.tabs.ctrl-tab.ignore-essential-tabs";

function press(times = 1, options = {}) {
  EventUtils.synthesizeKey("VK_CONTROL", { type: "keydown" });
  for (let i = 0; i < times; i++) {
    EventUtils.synthesizeKey("VK_TAB", { ctrlKey: true, ...options });
  }
}

async function letGo(tab, what) {
  let panelOpen = ctrlTab.panel.state !== "closed";
  EventUtils.synthesizeKey("VK_CONTROL", { type: "keyup" });
  await TestUtils.waitForCondition(() => gBrowser.selectedTab === tab, what);
  if (panelOpen) {
    await TestUtils.waitForCondition(
      () => ctrlTab.panel.state === "closed",
      "The panel is gone"
    );
  }
  Assert.equal(gBrowser.selectedTab, tab, what);
}

let gTabs;

add_setup(async () => {
  await SpecialPowers.pushPrefEnv({ set: [[RECENT, true]] });
  gTabs = [];
  for (let i = 0; i < 4; i++) {
    gTabs.push(
      await BrowserTestUtils.openNewForegroundTab(
        gBrowser,
        `data:text/html,<title>tab ${i}</title>`
      )
    );
  }
  registerCleanupFunction(() => {
    for (let tab of gTabs) {
      BrowserTestUtils.removeTab(tab);
    }
  });
});

async function visit(...tabs) {
  for (let tab of tabs) {
    await BrowserTestUtils.switchTab(gBrowser, tab);
  }
}

add_task(async function test_back_and_forth() {
  let [a, b, c, d] = gTabs;
  await visit(c, a, d, b);
  press();
  await letGo(d, "The tab before this one, wherever it is in the strip");
  press();
  await letGo(b, "and back");
});

add_task(async function test_panel() {
  let [a, b, c, d] = gTabs;
  await visit(d, c, b, a);
  press(1);
  await BrowserTestUtils.waitForPopupEvent(ctrlTab.panel, "shown");
  Assert.deepEqual(
    ctrlTab.tabList.slice(0, 4),
    [a, b, c, d],
    "In the order they were used"
  );
  press(1);
  await letGo(c, "Two presses: the one before the last");
});

add_task(async function test_skips() {
  let [a, b, c, d] = gTabs;
  await visit(d, c, b, a);
  Assert.ok(await gBrowser.explicitUnloadTabs([b]), "Unloaded");
  Assert.ok(b.hasAttribute("pending"), "b isn't loaded");
  Assert.ok(ctrlTab.tabList.includes(b), "It is there all the same");
  await SpecialPowers.pushPrefEnv({ set: [[SKIP_PENDING, true]] });
  Assert.ok(!ctrlTab.tabList.includes(b), "unless the user skips those");
  press();
  await letGo(c, "Past the one that isn't loaded");
  await SpecialPowers.popPrefEnv();

  await visit(d, c, a);
  gZenPinnedTabManager.addToEssentials(c);
  await SpecialPowers.pushPrefEnv({ set: [[SKIP_ESSENTIALS, true]] });
  Assert.ok(!ctrlTab.tabList.includes(c), "Essentials can be skipped");
  press();
  await letGo(d, "Past the Essential");
  await SpecialPowers.popPrefEnv();
  Assert.ok(ctrlTab.tabList.includes(c), "but aren't by default");
  gZenPinnedTabManager.removeEssentials(c);
});

add_task(async function test_nothing_else_to_show() {
  let [a, b, c, d] = gTabs;
  await visit(a);
  Assert.ok(await gBrowser.explicitUnloadTabs([b, c, d]), "Unloaded");
  await SpecialPowers.pushPrefEnv({ set: [[SKIP_PENDING, true]] });
  let others = gBrowser.tabs.filter(t => !gTabs.includes(t));
  for (let tab of others) {
    ctrlTab.detachTab(tab);
  }
  Assert.deepEqual(ctrlTab.tabList, [a], "Only the current tab is left");
  press();
  Assert.ok(!ctrlTab.isOpen, "Nothing to choose from");
  await letGo(a, "Still the same tab");
  await SpecialPowers.popPrefEnv();
  ctrlTab._initRecentlyUsedTabs();
});
