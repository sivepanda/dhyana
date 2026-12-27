/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Private windows may use Blink only while it protects them as well as Gecko.

const READBACK = BLINK_BASE + "blink_readback.html";

add_setup(setupBlink);

function canProtect() {
  let backend = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  return backend.canCheckRequests && backend.canProtectPrivateWindows;
}

async function readBack(win, engine) {
  let tab = gZenEngineRouter.openTab(win, READBACK, engine, {});
  win.gBrowser.selectedTab = tab;
  Assert.equal(gZenEngineRouter.engineOfTab(tab), engine, `A tab in ${engine}`);
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.contentTitle?.startsWith("{"),
    `The page read its canvas in ${engine}`
  );
  info(`${engine}: ${tab.linkedBrowser.contentTitle}`);
  let result = JSON.parse(tab.linkedBrowser.contentTitle);
  win.gBrowser.removeTab(tab);
  return result;
}

add_task(async function test_when_private_windows_can_use_blink() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let reason = () => gZenEngineManager.blockReason("blink", true);
  let { canCheckRequests } = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  Assert.equal(
    reason(),
    canCheckRequests ? "private-trackers-off" : "private-trackers",
    "Not without tracker blocking"
  );
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.block-trackers", true]],
  });
  if (canProtect()) {
    // The test profile has no tracker lists, so it may still wait for those.
    Assert.ok(
      [null, "tracker-lists"].includes(reason()),
      `With tracker blocking (${reason()})`
    );
  } else {
    Assert.equal(
      reason(),
      canCheckRequests ? "private-fingerprinting" : "private-trackers",
      "Not with this CEF or these fonts"
    );
  }
  await SpecialPowers.pushPrefEnv({
    set: [["privacy.fingerprintingProtection.overrides", "+AllTargets"]],
  });
  Assert.equal(
    reason(),
    canCheckRequests ? "private-fingerprinting" : "private-trackers",
    "Not with extra protections"
  );
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_private_blink_tab_tells_no_more_than_gecko() {
  if (!blinkAvailable() || !canProtect()) {
    ok(true, "Private windows use Gecko here");
    return;
  }
  let normal = await readBack(window, "blink");
  Assert.equal(normal.noise, 0, "A normal Blink tab reads what it drew");

  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.allow-unblocked-trackers", true]],
  });
  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  let gecko = await readBack(win, "gecko");
  let blink = await readBack(win, "blink");
  // Gecko's default leaves the pixels alone and marks exported PNGs instead.
  Assert.greater(blink.noise, 0, "Blink: noise");
  Assert.greaterOrEqual(blink.noise, gecko.noise, "No less than in Gecko");
  Assert.lessOrEqual(blink.most, 3, "that nobody sees");
  Assert.ok(blink.stable, "the same when read twice");
  Assert.equal(blink.processors, gecko.processors, "The same processor count");
  Assert.deepEqual(
    blink.screen,
    [true, true],
    "No sign of the desktop's panels"
  );
  Assert.lessOrEqual(blink.touchPoints, 1, "No count of touch points");
  await BrowserTestUtils.closeWindow(win);
  await SpecialPowers.popPrefEnv();
});
