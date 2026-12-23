/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Firefox's zoom on Blink tabs: commands, URL bar, per site, Ctrl+wheel.

add_setup(async function () {
  await setupBlink();
  registerCleanupFunction(async () => {
    let cps = Cc["@mozilla.org/content-pref/service;1"].getService(
      Ci.nsIContentPrefService2
    );
    await new Promise(resolve =>
      cps.removeByName(FullZoom.name, null, { handleCompletion: resolve })
    );
  });
});

const button = () => document.getElementById("urlbar-zoom-button");
const base = Math.round(window.devicePixelRatio * 100);
const zoomed = factor => `zoom ${Math.round(base * factor)}`;

add_task(async function test_zoom() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "zoom");
  await waitForTitle(browser, zoomed(1));
  Assert.ok(button().hidden, "No zoom shown at 100%");

  document.getElementById("cmd_fullZoomEnlarge").doCommand();
  await waitForTitle(browser, zoomed(1.1));
  await TestUtils.waitForCondition(
    () => !button().hidden && /110/.test(button().getAttribute("label")),
    "The URL bar shows 110%"
  );

  // The site keeps it: other tabs and after a load.
  let second = await openBlinkTab(BLINK_UI);
  await runAction(second.linkedBrowser, "zoom");
  await waitForTitle(second.linkedBrowser, zoomed(1.1));
  Assert.ok(!button().hidden, "Shown for the second tab");
  await removeTab(second);

  gBrowser.selectedTab = tab;
  document.getElementById("cmd_fullZoomReset").doCommand();
  await waitForTitle(browser, zoomed(1));
  await TestUtils.waitForCondition(() => button().hidden, "Hidden again");

  let wheel = deltaY =>
    EventUtils.synthesizeWheel(
      placeholderOf(browser),
      50,
      50,
      { deltaY, deltaMode: WheelEvent.DOM_DELTA_LINE, ctrlKey: true },
      window
    );
  wheel(-3);
  await waitForTitle(browser, zoomed(1.1));
  Assert.equal(browser.fullZoom, 1.1, "Gecko's step");
  wheel(3);
  await waitForTitle(browser, zoomed(1));

  // A page that uses Ctrl+wheel itself keeps it.
  await runAction(browser, "ctrlWheel");
  await waitForTitle(browser, "listening");
  wheel(-3);
  await waitForTitle(browser, "wheel true");
  await new Promise(resolve => setTimeout(resolve, 400));
  Assert.equal(browser.fullZoom, 1, "Not zoomed");
  await removeTab(tab);
});
