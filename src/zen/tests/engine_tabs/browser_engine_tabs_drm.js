/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Sites that need DRM open in Gecko, because Blink tabs don't have it. The
// mock engine stands in for Blink.

const WIDEVINE = "com.widevine.alpha";
const DRM_URL = "https://example.org/drm/watch";
const OTHER_URL = "https://example.org/other/page";
const RUNTIME_URL = "https://example.com/engine-tabs/player";

add_setup(async function () {
  await setupEngineTabs();
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.drm.gecko-sites", "example.org/drm, https://*.example.net"]],
  });
});

function noticeIn(tab) {
  return gBrowser
    .getNotificationBox(tab.linkedBrowser)
    .getNotificationWithValue("zen-engine-drm");
}

async function waitForNotice(tab) {
  await TestUtils.waitForCondition(() => noticeIn(tab), "The notice shows");
  return noticeIn(tab);
}

function waitForGecko(tab) {
  return TestUtils.waitForCondition(
    () => !isEngineBrowser(tab.linkedBrowser),
    "The tab moved to Gecko"
  );
}

async function clickNoticeButton(notice) {
  await notice.updateComplete;
  let button = notice.buttonContainer.querySelector(".notification-button");
  Assert.ok(button, "The notice has a button");
  button.click();
}

add_task(function test_site_list() {
  let { gZenEngineDrm } = ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEngineDrm.sys.mjs"
  );
  for (let [spec, listed] of [
    ["https://example.org/drm", true],
    ["https://www.example.org/drm/a?b", true],
    ["https://example.org/drmless", false],
    ["https://example.org/", false],
    ["https://example.net/", true],
    ["https://a.example.net/x", true],
    ["https://notexample.net/", false],
    ["ftp://example.net/", false],
  ]) {
    let uri = Services.io.newURI(spec);
    Assert.equal(gZenEngineDrm.isListed(uri, "mock"), listed, spec);
    Assert.ok(!gZenEngineDrm.isListed(uri, "gecko"), "Gecko has DRM");
  }
  let defaults = Services.prefs
    .getDefaultBranch("")
    .getStringPref("zen.engines.drm.gecko-sites");
  Assert.stringContains(defaults, "netflix.com", "The default list is set");
});

add_task(async function test_links_and_popups() {
  let tab = gZenEngineRouter.openTab(window, DRM_URL, "mock");
  Assert.ok(!isEngineBrowser(tab.linkedBrowser), "A listed URL opens in Gecko");
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, DRM_URL, true);
  await removeTab(tab);
});

add_task(async function test_navigating_an_engine_tab() {
  // From the URL bar.
  let tab = await openMockTab(OTHER_URL);
  let index = tab._tPos;
  tab.linkedBrowser.fixupAndLoadURIString(DRM_URL, {});
  await waitForGecko(tab);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, DRM_URL, true);
  Assert.equal(tab._tPos, index, "The same tab, in the same place");
  await waitForNotice(tab);
  await removeTab(tab);

  // By a link in the page.
  tab = await openMockTab(OTHER_URL);
  emitFromEngine(tab.linkedBrowser, "onURLChanged", DRM_URL, false);
  await waitForGecko(tab);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, DRM_URL, true);
  await removeTab(tab);
});

add_task(async function test_rules() {
  let everything = gZenEngineRouter.addRule({ match: "https://*/*", engine: "mock" });
  Assert.equal(gZenEngineRouter.engineForURI(OTHER_URL), "mock", "Catch-all rule");
  Assert.equal(gZenEngineRouter.engineForURI(DRM_URL), null, "…not for DRM sites");
  let tab = BrowserTestUtils.addTab(gBrowser, DRM_URL);
  Assert.ok(!isEngineBrowser(tab.linkedBrowser), "It opens in Gecko");
  await removeTab(tab);

  let site = gZenEngineRouter.addRule({ match: "example.org", engine: "mock" });
  Assert.equal(gZenEngineRouter.engineForURI(DRM_URL), "mock", "A site rule wins");
  tab = BrowserTestUtils.addTab(gBrowser, DRM_URL);
  let browser = tab.linkedBrowser;
  Assert.ok(isEngineBrowser(browser), "The site rule's engine is used");
  await waitForEngineLoad(browser, DRM_URL);
  // Not even a refused request moves it, but there is an offer.
  browser.onEmeBlocked(WIDEVINE, true, DRM_URL);
  await waitForNotice(tab);
  Assert.equal(tab.linkedBrowser, browser, "The tab stays where the rule says");
  await removeTab(tab);
  gZenEngineRouter.removeRule(site.id);
  gZenEngineRouter.removeRule(everything.id);
});

add_task(async function test_refused_request_moves_the_tab_once() {
  let tab = await openMockTab(RUNTIME_URL);
  tab.linkedBrowser.onEmeBlocked(WIDEVINE, true, RUNTIME_URL);
  await waitForGecko(tab);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, RUNTIME_URL, true);

  // Back to the engine through the notice: it must stay there now.
  // The load can be over before clickNoticeButton() returns.
  let loaded;
  tab.addEventListener(
    "ZenEngineChanged",
    () => (loaded = waitForEngineLoad(tab.linkedBrowser, RUNTIME_URL)),
    { once: true }
  );
  await clickNoticeButton(await waitForNotice(tab));
  let browser = tab.linkedBrowser;
  Assert.ok(isEngineBrowser(browser), "Back in the engine");
  await loaded;
  browser.onEmeBlocked(WIDEVINE, true, RUNTIME_URL);
  let offer = await waitForNotice(tab);
  Assert.equal(tab.linkedBrowser, browser, "It isn't moved again");

  // The offer still leads to Gecko.
  await clickNoticeButton(offer);
  await waitForGecko(tab);
  await removeTab(tab);
});

add_task(async function test_when_it_only_offers() {
  let cases = {
    "an embedded frame of another site": browser =>
      browser.onEmeBlocked(WIDEVINE, false, "https://ads.example.net/"),
    "text typed into the page": browser => {
      browser.focus();
      EventUtils.synthesizeKey("a");
      Assert.ok(browser.userTypedInPage, "Typing was noticed");
      browser.onEmeBlocked(WIDEVINE, true, RUNTIME_URL);
    },
    "sound playing": browser => {
      emitFromEngine(browser, "onAudioStateChanged", true);
      browser.onEmeBlocked(WIDEVINE, true, RUNTIME_URL);
    },
  };
  for (let [what, act] of Object.entries(cases)) {
    let tab = await openMockTab(RUNTIME_URL);
    let browser = tab.linkedBrowser;
    act(browser);
    await waitForNotice(tab);
    Assert.equal(tab.linkedBrowser, browser, `Not moved: ${what}`);
    await removeTab(tab);
  }

  // PlayReady: Gecko has it on Windows only.
  if (AppConstants.platform !== "win") {
    let tab = await openMockTab(RUNTIME_URL);
    let browser = tab.linkedBrowser;
    browser.onEmeBlocked("com.microsoft.playready", true, RUNTIME_URL);
    await TestUtils.waitForTick();
    Assert.equal(tab.linkedBrowser, browser, "PlayReady doesn't move the tab");
    Assert.ok(!noticeIn(tab), "…and says nothing");
    await removeTab(tab);
  }
});

add_task(async function test_auto_reopen_off() {
  await SpecialPowers.pushPrefEnv({ set: [["zen.engines.drm.auto-reopen", false]] });
  let tab = await openMockTab(RUNTIME_URL);
  let browser = tab.linkedBrowser;
  browser.onEmeBlocked(WIDEVINE, true, RUNTIME_URL);
  await waitForNotice(tab);
  Assert.equal(tab.linkedBrowser, browser, "Only an offer");
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_restoring_a_tab_whose_site_needs_drm() {
  let tab = await openMockTab(RUNTIME_URL);
  let state = SessionStore.getTabState(tab);
  Assert.equal(JSON.parse(state).extData?.["zen-engine"], "mock", "Saved as an engine tab");
  await removeTab(tab);

  // The site got on the list after the tab was saved.
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.drm.gecko-sites", "example.com"]],
  });
  let restored = BrowserTestUtils.addTab(gBrowser, "about:blank");
  await BrowserTestUtils.switchTab(gBrowser, restored);
  let done = BrowserTestUtils.waitForEvent(restored, "SSTabRestored");
  SessionStore.setTabState(restored, state);
  await done;
  Assert.ok(!isEngineBrowser(restored.linkedBrowser), "Restored in Gecko");
  Assert.equal(restored.linkedBrowser.currentURI.spec, RUNTIME_URL, "The same page");
  Assert.ok(
    !SessionStore.getCustomTabValue(restored, "zen-engine"),
    "It stays a Gecko tab after the next restart"
  );
  await removeTab(restored);
  await SpecialPowers.popPrefEnv();
});
