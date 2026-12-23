/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// title="…" tooltips of a Blink tab (ZenEngineTooltip).

add_setup(async function () {
  await setupBlink();
  await SpecialPowers.pushPrefEnv({ set: [["ui.tooltip.delay_ms", 10]] });
  await SimpleTest.promiseFocus(window);
  if (Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo).isHeadless) {
    // Firefox's own function first asks the drag service, which needs a
    // display. The rest of it is the same here.
    let { showTooltip } = XULBrowserWindow;
    XULBrowserWindow.showTooltip = (x, y, text, direction) => {
      let tooltip = document.getElementById("remoteBrowserTooltip");
      tooltip.label = text;
      tooltip.style.direction = direction;
      let dpr = window.devicePixelRatio;
      tooltip.openPopupAtScreen(x / dpr, y / dpr, false, null);
    };
    registerCleanupFunction(() => {
      XULBrowserWindow.showTooltip = showTooltip;
    });
  }
});

add_task(async function test_tooltip() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "tooltip");
  await waitForTitle(browser, "titled");
  let tooltip = document.getElementById("remoteBrowserTooltip");
  let shown = BrowserTestUtils.waitForEvent(tooltip, "popupshown");
  let page = placeholderOf(browser);
  for (let x of [40, 45, 50]) {
    EventUtils.synthesizeMouse(page, x, 40, { type: "mousemove" }, window);
  }
  await shown;
  Assert.equal(tooltip.label, "A tooltip");
  let hidden = BrowserTestUtils.waitForEvent(tooltip, "popuphidden");
  EventUtils.synthesizeMouse(page, 50, 40, {}, window);
  await hidden;
  await removeTab(tab);
});
