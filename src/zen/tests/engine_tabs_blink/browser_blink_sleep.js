/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Blink tabs nobody looks at are unloaded after a while (ZenEngineSleep).

add_setup(setupBlink);

const { gZenEngineSleep } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineSleep.sys.mjs"
);
const HOUR = 60 * 60 * 1000;
const isAsleep = tab =>
  tab.hasAttribute("pending") && !tab.linkedBrowser.engineView;

add_task(async function test_sleep() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let idle = await openBlinkTab(BLINK_PAGE_1);
  await waitForPage(idle.linkedBrowser, BLINK_PAGE_1, "Blink one");
  let typed = await openBlinkTab(BLINK_PAGE_1);
  let playing = await openBlinkTab(BLINK_PAGE_1);
  let pinned = await openBlinkTab(BLINK_PAGE_1);
  let notifies = await openBlinkTab(BLINK_PAGE_1);
  let shown = await openBlinkTab(BLINK_PAGE_2);
  await waitForPage(shown.linkedBrowser, BLINK_PAGE_2, "Blink two");
  await TestUtils.waitForCondition(
    () => !notifies.linkedBrowser.docShellIsActive,
    "The others are hidden"
  );

  await gZenEngineSleep.check(Date.now());
  Assert.ok(!isAsleep(idle), "Not at once");
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.sleep-after-minutes", 0]],
  });
  await gZenEngineSleep.check(Date.now() + HOUR);
  Assert.ok(!isAsleep(idle), "Not if it is turned off");
  await SpecialPowers.popPrefEnv();

  typed.linkedBrowser.userTypedInPage = true;
  playing.setAttribute("soundplaying", "true");
  gBrowser.pinTab(pinned);
  // All of them are on the same site: only while this one is looked at.
  let { principal } = { principal: notifies.linkedBrowser.contentPrincipal };
  Services.perms.addFromPrincipal(
    principal,
    "desktop-notification",
    Services.perms.ALLOW_ACTION
  );
  let before = Date.now() + HOUR;
  Assert.ok(!gZenEngineSleep.maySleep(notifies, before), "It may notify");
  Services.perms.removeFromPrincipal(principal, "desktop-notification");
  Assert.ok(gZenEngineSleep.maySleep(notifies, before), "else it may sleep");

  await gZenEngineSleep.check(Date.now() + HOUR);
  Assert.ok(isAsleep(idle), "An idle tab sleeps");
  Assert.equal(idle.label, "Blink one", "It keeps its title");
  Assert.ok(!isAsleep(typed), "Typed text is kept");
  Assert.ok(!isAsleep(playing), "Sound goes on");
  Assert.ok(!isAsleep(pinned), "Pinned tabs stay");
  Assert.ok(!isAsleep(shown), "and the one in front");

  await BrowserTestUtils.switchTab(gBrowser, idle);
  await waitForPage(idle.linkedBrowser, BLINK_PAGE_1, "Blink one");
  Assert.ok(!isAsleep(idle), "It wakes when it is shown");
  playing.removeAttribute("soundplaying");
  for (let tab of [idle, typed, playing, pinned, notifies, shown]) {
    await removeTab(tab);
  }
});
