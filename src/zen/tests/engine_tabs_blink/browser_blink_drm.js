/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// A real page in Blink asks for Widevine, is refused, and the tab reopens in
// Gecko. It doesn't matter whether a CDM is installed: the host turns DRM
// off (HOST_PROTOCOL.md, "Media: protected content").

const EME_PAGE = BLINK_BASE + "blink_eme.html";

add_setup(setupBlink);

function noticeIn(tab) {
  return gBrowser
    .getNotificationBox(tab.linkedBrowser)
    .getNotificationWithValue("zen-engine-drm");
}

add_task(async function test_clearkey_stays() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  let url = `${EME_PAGE}?system=org.w3.clearkey`;
  let tab = await openBlinkTab(url);
  await waitForPage(tab.linkedBrowser, url, "eme yes");
  Assert.ok(!noticeIn(tab), "Nothing to say about ClearKey");
  await removeTab(tab);
});

add_task(async function test_widevine_reopens_in_gecko() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  let url = `${EME_PAGE}?system=com.widevine.alpha`;
  // Not openBlinkTab(): the tab can move before Blink paints.
  let tab = gZenEngineRouter.openTab(window, url, "blink", {});
  gBrowser.selectedTab = tab;
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.localName === "browser",
    "The tab moved to Gecko",
    100,
    300
  );
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.currentURI.spec === url,
    "At the same URL"
  );
  await TestUtils.waitForCondition(() => noticeIn(tab), "With a notice");

  // Put back by hand: Blink refuses again, but the tab stays.
  gZenEngineRouter.reopenIn(tab, "blink");
  let browser = tab.linkedBrowser;
  await waitForPage(browser, url, "eme NotSupportedError");
  await TestUtils.waitForCondition(() => noticeIn(tab), "An offer this time");
  Assert.equal(tab.linkedBrowser, browser, "The tab wasn't moved again");
  await removeTab(tab);
});

add_task(async function test_frame_of_another_site_only_offers() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  // localhost is another site than 127.0.0.1, and also a secure context.
  let frame =
    EME_PAGE.replace("127.0.0.1", "localhost") + "?system=com.widevine.alpha";
  let url = `${EME_PAGE}?frame=${encodeURIComponent(frame)}`;
  let tab = await openBlinkTab(url);
  let browser = tab.linkedBrowser;
  await TestUtils.waitForCondition(() => noticeIn(tab), "An offer", 100, 200);
  Assert.equal(tab.linkedBrowser, browser, "The page stays in Blink");
  await removeTab(tab);
});
