/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Notifications of Blink pages go to Gecko's alerts service
// (ZenEngineNotifications). Needs our patched CEF.

const { MockRegistrar } = ChromeUtils.importESModule(
  "resource://testing-common/MockRegistrar.sys.mjs"
);

const shown = [];
const closed = [];

add_setup(async function () {
  await setupBlink();
  let cid = MockRegistrar.register("@mozilla.org/alerts-service;1", {
    QueryInterface: ChromeUtils.generateQI(["nsIAlertsService"]),
    showAlertWithCallbacks(alert, callbacks) {
      shown.push({ alert, callbacks });
      callbacks.onAlertShow();
    },
    closeAlert(name) {
      closed.push(name);
    },
  });
  let principal = Services.scriptSecurityManager.createContentPrincipal(
    Services.io.newURI(BLINK_UI),
    {}
  );
  Services.perms.addFromPrincipal(
    principal,
    "desktop-notification",
    Services.perms.ALLOW_ACTION
  );
  registerCleanupFunction(() => {
    MockRegistrar.unregister(cid);
    Services.perms.removeFromPrincipal(principal, "desktop-notification");
  });
});

add_task(async function test_notification() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let features = await gZenEngineUI.features();
  if (!features.notifications) {
    ok(true, "This CEF has no notification handler");
    await removeTab(tab);
    return;
  }
  let other = BrowserTestUtils.addTab(gBrowser, "about:blank");

  await runAction(browser, "showNotification granted");
  await TestUtils.waitForCondition(() => shown.length === 1, "Shown").catch(e => {
    info(`The page says “${browser.contentTitle}”, ${shown.length} shown`);
    throw e;
  });
  let { alert, callbacks } = shown[0];
  Assert.equal(alert.title, "Hello");
  Assert.equal(alert.text, "from the page");
  Assert.equal(alert.principal.originNoSuffix, "http://127.0.0.1:8888");
  Assert.ok(!alert.inPrivateBrowsing, "Not private");

  gBrowser.selectedTab = other;
  callbacks.onAlertClick(null);
  await waitForTitle(browser, "notification clicked");
  Assert.equal(gBrowser.selectedTab, tab, "The click selected the page's tab");

  callbacks.onAlertFinished();
  await waitForTitle(browser, "notification closed");

  await runAction(browser, "showNotification granted");
  await TestUtils.waitForCondition(() => shown.length === 2, "Shown again");
  shown[1].callbacks.onAlertDisable();
  await runAction(browser, "notifyState");
  await waitForTitle(browser, "notify is denied");

  await removeTab(tab);
  BrowserTestUtils.removeTab(other);
});

// The engine stops when it is idle. The next process must get the site
// permissions as they are then.
add_task(async function test_permission_changed_while_stopped() {
  if (!blinkAvailable()) {
    return;
  }
  let principal = Services.scriptSecurityManager.createContentPrincipal(
    Services.io.newURI(BLINK_UI),
    {}
  );
  for (let [action, state] of [
    [Services.perms.DENY_ACTION, "denied"],
    [Services.perms.ALLOW_ACTION, "granted"],
  ]) {
    gZenEngineManager.shutdown("blink");
    Services.perms.addFromPrincipal(principal, "desktop-notification", action);
    let tab = await openBlinkTab(BLINK_UI);
    await runAction(tab.linkedBrowser, "notifyState");
    await waitForTitle(tab.linkedBrowser, `notify is ${state}`);
    await removeTab(tab);
  }
});
