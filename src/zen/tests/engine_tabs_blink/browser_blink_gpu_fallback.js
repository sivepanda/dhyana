/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// When the dmabuf frame path fails (no first frame, or Gecko can't import
// the buffers), the view starts over on the shm path at the same URL, and
// later views don't ask for dmabufs again. This runs anywhere: it forces
// the request (the host then sends shm anyway) and fakes the failure.
//
// Run it last: the failure lasts for the rest of the session.

add_task(async function test_gpu_frames_fall_back_to_shm() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.gpu-frames", true]],
  });
  Services.env.set("DHYANA_CEF_FORCE_SHARED_REQUEST", "1");
  registerCleanupFunction(() =>
    Services.env.set("DHYANA_CEF_FORCE_SHARED_REQUEST", "")
  );

  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  let surface = surfaceOf(browser);
  Assert.ok(surface.frameStats.sharedFrames, "The view asked for dmabuf frames");
  await waitForPixel(browser, 300, 400, [51, 102, 204], "The page is shown");

  info("It can fail before the page's first answer");
  let early = gZenEngineRouter.openTab(window, BLINK_PAGE_2, "blink", {});
  gBrowser.selectedTab = early;
  await TestUtils.waitForCondition(
    () => early.linkedBrowser.engineView,
    "The other tab has a view"
  );
  blinkBackend().failSharedFramesForTesting(early.linkedBrowser.engineView);
  await waitForPage(early.linkedBrowser, BLINK_PAGE_2, "Blink two");
  await BrowserTestUtils.switchTab(gBrowser, tab);
  await removeTab(early);

  info("The dmabuf path fails: the view starts over on shm");
  let viewsBefore = blinkBackend().viewCount;
  blinkBackend().failSharedFramesForTesting(browser.engineView);
  Assert.ok(!surface.frameStats.sharedFrames, "No more dmabuf frames");
  Assert.equal(blinkBackend().viewCount, viewsBefore, "Still one view for the tab");
  surface.resetFrameStats();
  await TestUtils.waitForCondition(
    () => surface.frameStats.frames > 0,
    "Frames come again after the restart"
  );
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  await waitForPixel(browser, 300, 400, [51, 102, 204], "The page is shown again");
  Assert.ok(!tab.hasAttribute("crashed"), "Not shown as crashed");

  info("Input still reaches the restarted view");
  let target = placeholderOf(browser);
  EventUtils.synthesizeMouse(target, 40, 60, {}, window);
  await waitForPage(browser, BLINK_PAGE_2);

  info("New views don't ask for dmabufs again");
  let tab2 = await openBlinkTab(BLINK_PAGE_1);
  Assert.ok(
    !surfaceOf(tab2.linkedBrowser).frameStats.sharedFrames,
    "A new view uses shm"
  );
  await removeTab(tab2);
  await removeTab(tab);
});
