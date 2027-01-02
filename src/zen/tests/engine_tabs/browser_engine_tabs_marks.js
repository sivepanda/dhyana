/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const MARKS_PREF = "zen.engines.tab-marks";
const PAGE = "https://example.com/";

const markOf = tab => tab.getAttribute("zen-engine-mark");
const drawn = tab =>
  getComputedStyle(tab.querySelector(".tab-icon-stack"), "::after");

add_setup(setupEngineTabs);

add_task(async function test_each_engine_has_its_symbol() {
  const tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE);
  is(markOf(tab), "gecko", "A page in Firefox has one");
  ok(drawn(tab).backgroundImage.includes("engine-mark-gecko"), "It's drawn");

  const browser = gZenEngineRouter.reopenIn(tab, "mock");
  await waitForEngineLoad(browser, PAGE);
  is(markOf(tab), "mock", "The other engine has another");
  ok(!drawn(tab).backgroundImage.includes("engine-mark-gecko"), "Drawn too");

  await SpecialPowers.pushPrefEnv({ set: [[MARKS_PREF, "none"]] });
  is(markOf(tab), null, "They can be turned off");
  is(drawn(tab).content, "none", "Then nothing is drawn");
  await SpecialPowers.pushPrefEnv({ set: [[MARKS_PREF, "chromium"]] });
  is(markOf(tab), "mock", "Or be for the other engine only");
  const gecko = gZenEngineRouter.reopenIn(tab, "gecko");
  await BrowserTestUtils.browserLoaded(gecko, false, PAGE);
  is(markOf(tab), null, "Not for Firefox then");
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  is(markOf(tab), "gecko", "Back to both");

  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.enabled", false]],
  });
  is(markOf(tab), null, "With one engine there's nothing to tell apart");
  await SpecialPowers.popPrefEnv();
  await removeTab(tab);
});

add_task(async function test_pages_of_the_browser_have_none() {
  const tab = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "about:license"
  );
  is(markOf(tab), null, "They are always in Firefox");
  const loaded = BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, PAGE);
  BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, PAGE);
  await loaded;
  is(markOf(tab), "gecko", "Until a page opens there");
  await removeTab(tab);
});

add_task(async function test_tab_that_was_not_loaded_yet() {
  const tab = BrowserTestUtils.addTab(gBrowser, "about:blank");
  SessionStore.setCustomTabValue(tab, "zen-engine", "blink");
  tab.setAttribute("pending", "true");
  tab.dispatchEvent(new CustomEvent("SSTabRestoring", { bubbles: true }));
  is(markOf(tab), "blink", "It has the engine it will open in");
  await removeTab(tab);
});
