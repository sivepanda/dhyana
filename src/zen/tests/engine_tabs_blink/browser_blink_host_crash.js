/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Killing dhyana-cef-host crashes every Blink tab but not Gecko, and a reload
// starts a new host.

add_setup(setupBlink);

add_task(async function test_host_death_crashes_tabs_not_gecko() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab1 = await openBlinkTab(BLINK_PAGE_1);
  let tab2 = await openBlinkTab(BLINK_PAGE_2);
  await waitForPage(tab1.linkedBrowser, BLINK_PAGE_1);
  await waitForPage(tab2.linkedBrowser, BLINK_PAGE_2);
  let backend = blinkBackend();
  let pid = backend.hostPid;
  Assert.greater(pid, 0, "The host runs");

  let crashed = [tab1, tab2].map(tab =>
    BrowserTestUtils.waitForEvent(tab.linkedBrowser, "ZenEngineCrashed")
  );
  backend.killHostForTesting();
  let events = await Promise.all(crashed);
  for (let event of events) {
    Assert.equal(event.detail.reason, "host-exited", "Crash reason");
  }
  await TestUtils.waitForCondition(() => backend.hostPid === 0, "Host gone");

  for (let tab of [tab1, tab2]) {
    let browser = tab.linkedBrowser;
    Assert.ok(tab.hasAttribute("crashed"), "The tab shows as crashed");
    Assert.equal(browser.engineView, null, "The dead view was dropped");
    Assert.ok(
      placeholderOf(browser).textContent.includes("crashed"),
      "The tab says it crashed"
    );
    Assert.ok(
      browser.querySelector(".zen-engine-surface").hidden,
      "No stale frame is shown"
    );
  }

  // Gecko is fine: a normal tab still loads.
  let geckoTab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "http://mochi.test:8888/"
  );
  Assert.equal(
    geckoTab.linkedBrowser.currentURI.spec,
    "http://mochi.test:8888/",
    "Gecko tabs keep working"
  );
  await removeTab(geckoTab);

  // Reloading a crashed tab starts a new host.
  gBrowser.selectedTab = tab1;
  let painted = BrowserTestUtils.waitForEvent(
    tab1.linkedBrowser,
    "ZenEngineFirstPaint"
  );
  tab1.linkedBrowser.reload();
  await painted;
  await waitForPage(tab1.linkedBrowser, BLINK_PAGE_1, "Blink one");
  let newPid = backend.hostPid;
  Assert.greater(newPid, 0, "A new host runs");
  Assert.notEqual(newPid, pid, "It is a new process");
  Assert.ok(!tab1.hasAttribute("crashed"), "The reloaded tab is not crashed");
  await waitForPixel(
    tab1.linkedBrowser,
    40,
    200,
    [51, 102, 204],
    "The reloaded page paints"
  );

  await removeTab(tab1);
  await removeTab(tab2);
});
