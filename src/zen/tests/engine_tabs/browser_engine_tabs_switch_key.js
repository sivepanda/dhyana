/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The shortcut that opens the page in the other engine, and its toast.

add_setup(setupEngineTabs);

const PAGE = "https://example.com/";

const toast = engine =>
  document.querySelector(
    `#zen-toast-container [data-l10n-id="zen-engine-switched-to-${engine}"]`
  );

function press() {
  EventUtils.synthesizeKey("E", { altKey: true, shiftKey: true });
}

async function alwaysButton() {
  const button = await TestUtils.waitForCondition(
    () => document.getElementById("zen-engine-always-button"),
    "The toast offers to remember it"
  );
  await TestUtils.waitForCondition(
    () =>
      BrowserTestUtils.isVisible(button.querySelector(".toolbarbutton-text")),
    "The button says what it does"
  );
  return button;
}

add_task(async function test_there_and_back() {
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE);
  // The mock stands in for Blink (see browser_blink_keys.js).
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.enabled", false]],
  });
  let other = "mock";
  press();
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.zenEngine === other,
    "The same tab in the other engine"
  );
  let button = await alwaysButton();
  Assert.ok(toast("blink"), "It says so");
  Assert.equal(
    gZenEngineRouter.siteDefault(Services.io.newURI(PAGE)),
    "gecko",
    "Nothing is remembered yet"
  );
  button.click();
  Assert.equal(
    gZenEngineRouter.siteDefault(Services.io.newURI(PAGE)),
    other,
    "Now it is"
  );
  await TestUtils.waitForCondition(() => !toast("blink"), "The toast is gone");

  press();
  await TestUtils.waitForCondition(
    () => !isEngineBrowser(tab.linkedBrowser),
    "Back in Firefox"
  );
  await TestUtils.waitForCondition(() => toast("gecko"), "It says so");
  (await alwaysButton()).click();
  Assert.equal(
    gZenEngineRouter.siteDefault(Services.io.newURI(PAGE)),
    "gecko",
    "The other way round too"
  );
  gZenEngineRouter.clearRules();
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_pages_of_the_browser() {
  let tab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "about:support"
  );
  Assert.ok(!gZenEngineRouter.switchEngine(tab), "Only Firefox has this one");
  Assert.ok(!isEngineBrowser(tab.linkedBrowser), "Still Firefox");
  BrowserTestUtils.removeTab(tab);
});
