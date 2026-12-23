/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Permission prompts of a Blink tab, in Firefox's doorhangers and permission
// store (ZenEnginePermissions). 127.0.0.1 is a secure context.

const { SitePermissions } = ChromeUtils.importESModule(
  "resource:///modules/SitePermissions.sys.mjs"
);
const { gZenEngineUI } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs"
);

const PRINCIPAL = Services.scriptSecurityManager.createContentPrincipal(
  Services.io.newURI(BLINK_UI),
  {}
);
const KEYS = ["geo", "desktop-notification", "camera", "microphone", "screen"];

function forget() {
  for (let key of KEYS) {
    SitePermissions.removeFromPrincipal(PRINCIPAL, key);
  }
}

const stored = (key, browser) =>
  SitePermissions.getForPrincipal(PRINCIPAL, key, browser);

add_setup(async function () {
  await setupBlink();
  await SpecialPowers.pushPrefEnv({
    set: [
      ["security.notification_enable_delay", 0],
      ["dom.webnotifications.requireuserinteraction", true],
    ],
  });
  forget();
  registerCleanupFunction(forget);
});

async function waitForPrompt(id) {
  await TestUtils.waitForCondition(
    () =>
      PopupNotifications.isPanelOpen &&
      PopupNotifications.getNotification(id, gBrowser.selectedBrowser),
    `The ${id} prompt opened`,
    100,
    150
  );
  return PopupNotifications.panel.querySelector("popupnotification");
}

async function answerPrompt(id, allow, remember = null) {
  let node = await waitForPrompt(id);
  if (remember !== null) {
    node.checkbox.checked = remember;
  }
  let hidden = BrowserTestUtils.waitForEvent(
    PopupNotifications.panel,
    "popuphidden"
  );
  (allow ? node.button : node.secondaryButton).click();
  await hidden;
}

add_task(async function test_notifications() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  if (!(await blinkAsksForPermissions())) {
    await removeTab(tab);
    return;
  }
  await runAction(browser, "notify");
  let node = await waitForPrompt("web-notifications");
  Assert.ok(
    node.textContent.includes("127.0.0.1") ||
      node.getAttribute("name")?.includes("127.0.0.1"),
    "The prompt names the site"
  );
  await answerPrompt("web-notifications", true);
  await waitForTitle(browser, "notify granted");
  let { state, scope } = stored("desktop-notification");
  Assert.equal(state, SitePermissions.ALLOW, "Stored for the site");
  Assert.equal(scope, SitePermissions.SCOPE_PERSISTENT, "For good");

  // Chromium follows the store.
  SitePermissions.setForPrincipal(
    PRINCIPAL,
    "desktop-notification",
    SitePermissions.BLOCK
  );
  await runAction(browser, "notifyState");
  await waitForTitle(browser, "notify is denied");
  SitePermissions.removeFromPrincipal(PRINCIPAL, "desktop-notification");
  await runAction(browser, "notifyState");
  await waitForTitle(browser, "notify is default");

  await runAction(browser, "notify");
  await answerPrompt("web-notifications", false);
  await waitForTitle(browser, "notify denied");
  Assert.equal(
    stored("desktop-notification").state,
    SitePermissions.BLOCK,
    "“Always Block” is stored"
  );
  forget();
  await removeTab(tab);
});

add_task(async function test_temporary_and_navigation() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  if (!(await blinkAsksForPermissions())) {
    await removeTab(tab);
    return;
  }
  // Not remembered: a block that lasts for the tab.
  await runAction(browser, "geo");
  await answerPrompt("geolocation", false, false);
  await waitForTitle(browser, "geo error 1");
  Assert.equal(stored("geo").state, SitePermissions.UNKNOWN, "Not stored");
  Assert.equal(
    stored("geo", browser).state,
    SitePermissions.BLOCK,
    "Blocked in this tab"
  );
  await runAction(browser, "geo");
  await waitForTitle(browser, "geo error 1", "No second prompt");

  let other = await openBlinkTab(BLINK_UI);
  await runAction(other.linkedBrowser, "geo");
  await waitForPrompt("geolocation");
  Assert.ok(true, "Another tab asks");
  // The page leaves with its prompt open.
  other.linkedBrowser.loadURI(BLINK_PAGE_1);
  await TestUtils.waitForCondition(
    () =>
      !PopupNotifications.getNotification("geolocation", other.linkedBrowser),
    "The prompt went with its page"
  );
  await removeTab(other);
  await removeTab(tab);
  Assert.equal(stored("geo").state, SitePermissions.UNKNOWN, "Nothing is left");
});

add_task(async function test_geolocation_uses_firefox_provider() {
  if (!blinkAvailable()) {
    return;
  }
  // Firefox's network provider, pointed at a fixed answer.
  await SpecialPowers.pushPrefEnv({
    set: [
      ["geo.provider.testing", true],
      [
        "geo.provider.network.url",
        `data:application/json,${encodeURIComponent(
          JSON.stringify({ location: { lat: 12.5, lng: -45.25 }, accuracy: 10 })
        )}`,
      ],
      ["geo.provider.network.scan", false],
    ],
  });
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  if (!(await blinkAsksForPermissions())) {
    await removeTab(tab);
    return;
  }
  await runAction(browser, "geo");
  await answerPrompt("geolocation", true, false);
  await waitForTitle(browser, "geo 12.5 -45.25");
  Assert.ok(browser._sharingState.geo, "The tab shows that it is used");
  browser.loadURI(BLINK_PAGE_1);
  await waitForPage(browser, BLINK_PAGE_1);
  Assert.ok(!browser._sharingState.geo, "Until the page is left");
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_media_prompt() {
  if (!blinkAvailable()) {
    return;
  }
  // The build machine has no camera: check what is asked and answered.
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let replies = [];
  let original = gZenEngineUI.reply;
  gZenEngineUI.reply = (b, id, body) => replies.push(body);
  registerCleanupFunction(() => (gZenEngineUI.reply = original));
  let ask = wants =>
    gZenEngineUI.receive(
      browser,
      JSON.stringify({ type: "mediaAccess", id: 900, url: BLINK_UI, ...wants })
    );
  let reply = async () => {
    await TestUtils.waitForCondition(() => replies.length, "Answered");
    return replies.shift().ok;
  };

  ask({ camera: true, microphone: true });
  await answerPrompt("zen-engine-media", true, true);
  Assert.ok(await reply(), "Allowed");
  Assert.equal(stored("camera").state, SitePermissions.ALLOW, "Remembered");
  ask({ camera: true });
  Assert.ok(await reply(), "Not asked again");

  ask({ screen: true, camera: false });
  let node = await waitForPrompt("zen-engine-media");
  Assert.ok(!node.checkbox || node.checkbox.hidden, "A screen can't be kept");
  await answerPrompt("zen-engine-media", true);
  Assert.ok(await reply(), "The screen is allowed once");
  ask({ screen: true });
  await answerPrompt("zen-engine-media", false);
  Assert.ok(!(await reply()), "It is asked for each time");

  SitePermissions.setForPrincipal(PRINCIPAL, "camera", SitePermissions.BLOCK);
  ask({ camera: true, microphone: true });
  Assert.ok(!(await reply()), "A blocked camera refuses the whole request");

  gZenEngineUI.reply = original;
  gZenEngineUI.receive(
    browser,
    JSON.stringify({ type: "mediaState", video: false, audio: true })
  );
  Assert.equal(tab.getAttribute("sharing"), "microphone", "Tab indicator");
  gZenEngineUI.receive(
    browser,
    JSON.stringify({ type: "mediaState", video: false, audio: false })
  );
  Assert.ok(!tab.hasAttribute("sharing"), "It goes away");
  forget();
  await removeTab(tab);
});

add_task(async function test_clipboard_read_asks_every_time() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  if (!(await blinkAsksForPermissions())) {
    await removeTab(tab);
    return;
  }
  for (let i = 0; i < 2; i++) {
    await runAction(browser, "readClipboard");
    await answerPrompt("clipboard", false);
    await waitForTitle(browser, /^NotAllowedError/);
  }
  await removeTab(tab);
});
