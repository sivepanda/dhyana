/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The device picker of a Blink tab: Chromium asks, Gecko shows its panel
// (ZenEngineDeviceChooser) and answers. Uses the machine's own devices, so it
// only selects one if there is one; needs CEF with cef-device-chooser.patch.

const { deviceChooserState, showDeviceChooser, updateDeviceChooser } =
  ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEngineDeviceChooser.sys.mjs"
  );
const DEVICES = BLINK_BASE + "blink_devices.html";

function panel() {
  return deviceChooserState(window)?.panel;
}

async function waitForState(state) {
  await TestUtils.waitForCondition(
    () => (panel()?.state ?? "closed") === state,
    `The device panel is ${state}`,
    100,
    100
  );
}

/** Clicks the page until the panel opens; Chromium drops early input. */
async function ask(browser) {
  for (let i = 0; i < 6; i++) {
    EventUtils.synthesizeMouse(placeholderOf(browser), 80, 80, {}, window);
    try {
      await TestUtils.waitForCondition(() => panel()?.state === "open", "", 100, 20);
      return;
    } catch {}
  }
  Assert.ok(false, `No device panel; title "${browser.contentTitle}"`);
}

async function waitForTitle(browser, title) {
  await TestUtils.waitForCondition(
    () => browser.contentTitle === title,
    `The page got "${title}"`
  );
}

add_setup(async function () {
  if (blinkAvailable()) {
    await setupBlink();
  }
});

add_task(async function test_real_requests() {
  if (!blinkAvailable()) {
    ok(true, "No Blink engine in this build");
    return;
  }
  let tab = await openBlinkTab(`${DEVICES}?usb`);
  let browser = tab.linkedBrowser;
  if (!blinkBackend().deviceChoosersSupported) {
    ok(true, "This CEF has no device choosers");
    BrowserTestUtils.removeTab(tab);
    return;
  }

  for (let api of ["usb", "hid", "serial", "bluetooth"]) {
    let url = `${DEVICES}?${api}`;
    browser.fixupAndLoadURIString(url, {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    await waitForPage(browser, url, "ready");
    await ask(browser);
    Assert.equal(deviceChooserState(window).current.kind, api, "The right kind");
    Assert.stringContains(
      panel().querySelector(".zen-device-chooser-title").textContent,
      "127.0.0.1:8888",
      "The title names the site"
    );
    Assert.ok(
      panel().querySelector(".zen-device-chooser-ok").disabled,
      "Nothing is preselected"
    );
    panel().querySelector(".zen-device-chooser-cancel").doCommand();
    await waitForState("closed");
    await waitForTitle(browser, `NotFoundError ${api}`);
  }

  // Pick a real device, if this machine has one.
  let url = `${DEVICES}?usb`;
  browser.fixupAndLoadURIString(url, {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await waitForPage(browser, url, "ready");
  await ask(browser);
  await TestUtils.waitForCondition(
    () => deviceChooserState(window).current.state.initialized,
    "Enumeration finished"
  );
  let item = panel().querySelector(".zen-device-chooser-item");
  if (item) {
    panel().querySelector(".zen-device-chooser-list").selectedItem = item;
    panel().querySelector(".zen-device-chooser-ok").doCommand();
    await waitForState("closed");
    await waitForTitle(browser, "ok usb");
  } else {
    info("No USB device here");
    panel().hidePopup();
    await waitForTitle(browser, "NotFoundError usb");
  }

  // Switching tabs cancels.
  browser.fixupAndLoadURIString(`${DEVICES}?serial`, {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await waitForPage(browser, `${DEVICES}?serial`, "ready");
  await ask(browser);
  let other = await BrowserTestUtils.openNewForegroundTab(gBrowser, "about:blank");
  await waitForState("closed");
  await waitForTitle(browser, "NotFoundError serial");
  BrowserTestUtils.removeTab(other);
  BrowserTestUtils.removeTab(tab);
});

// The panel itself, with made-up devices.
add_task(async function test_panel_list() {
  if (!blinkAvailable()) {
    ok(true, "No Blink engine in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  let answers = [];
  browser.deviceChooserReply = (...args) => answers.push(args);

  let option = (id, name, extra = {}) => ({
    id, name, signal: -1, paired: false, connected: false, ...extra,
  });
  showDeviceChooser(browser, {
    requestId: 7,
    kind: "bluetooth",
    origin: "https://example.com",
    adapterOff: false,
    scanning: true,
    initialized: true,
    options: [option(1, "<b>One</b>", { signal: 3 })],
  });
  await waitForState("open");
  let names = () =>
    [...panel().querySelectorAll(".zen-device-chooser-name")].map(n =>
      n.getAttribute("value")
    );
  Assert.deepEqual(names(), ["<b>One</b>"], "Names are plain text");
  Assert.ok(!panel().querySelector("b"), "No markup from a device name");

  panel().querySelector(".zen-device-chooser-list").selectedIndex = 0;
  updateDeviceChooser(browser, { requestId: 7, op: "add", option: option(2, "Two") });
  Assert.deepEqual(names(), ["<b>One</b>", "Two"], "A new device is listed");
  Assert.equal(
    panel().querySelector(".zen-device-chooser-list").selectedItem.value,
    "1",
    "The selection survives an update"
  );
  updateDeviceChooser(browser, { requestId: 7, op: "remove", option: { id: 1 } });
  Assert.deepEqual(names(), ["Two"], "A removed device is gone");
  Assert.ok(
    panel().querySelector(".zen-device-chooser-ok").disabled,
    "Losing the selected device disables Pair"
  );
  updateDeviceChooser(browser, { requestId: 6, op: "add", option: option(9, "Stale") });
  Assert.deepEqual(names(), ["Two"], "Updates for another request are ignored");

  panel().hidePopup();
  await waitForState("closed");
  Assert.deepEqual(answers, [[7, "cancel", 0]], "Dismissing cancels, once");

  // Same option id, other request: nothing may be preselected.
  let chooser = requestId => ({
    requestId,
    kind: "usb",
    origin: "https://example.com",
    adapterOff: false,
    scanning: false,
    initialized: true,
    options: [option(1, "Three")],
  });
  showDeviceChooser(browser, chooser(8));
  await waitForState("open");
  panel().querySelector(".zen-device-chooser-list").selectedIndex = 0;
  Assert.ok(
    !panel().querySelector(".zen-device-chooser-ok").disabled,
    "Selecting a device enables Connect"
  );
  panel().hidePopup();
  await waitForState("closed");
  showDeviceChooser(browser, chooser(9));
  await waitForState("open");
  Assert.ok(
    panel().querySelector(".zen-device-chooser-ok").disabled,
    "A new request starts with nothing selected"
  );
  panel().hidePopup();
  await waitForState("closed");
  delete browser.deviceChooserReply;
  BrowserTestUtils.removeTab(tab);
});
