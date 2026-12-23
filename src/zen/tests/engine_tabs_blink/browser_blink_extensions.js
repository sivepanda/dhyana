/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Chrome extensions in Blink tabs, with the host test's extension from a store
// on this machine: nothing here reaches the network. Not in release builds,
// which only take extensions from Google's store.

const { HttpServer } = ChromeUtils.importESModule(
  "resource://testing-common/httpd.sys.mjs"
);
const { gZenEngineExtensions } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs"
);
const { gZenEngineExtensionsUI } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs"
);
const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs"
);

const PREF = "zen.engines.blink.extensions.enabled";
const STORE_PREF = "zen.engines.blink.extensions.test-store";
const TEST_ENV = "DHYANA_CEF_HOST_TEST_EXTENSIONS";
const COMMON_DIALOG = "chrome://global/content/commonDialog.xhtml";
const PERMISSIONS = ["activeTab", "scripting", "storage", "tabs"];
const VERSIONS = { 1: "1.0", 2: "2.0", 3: "3.0" };

let ID;
let gVersion = 1;
let gSkip = false;

add_setup(async function () {
  await setupBlink();
  if (!blinkAvailable() || AppConstants.MOZILLA_OFFICIAL) {
    gSkip = true;
    ok(true, "SKIPPED: no Blink, or a release build");
    return;
  }
  let dir = getChromeDir(getResolvedURI(gTestPath)).path;
  ID = (await IOUtils.readJSON(PathUtils.join(dir, "blink_extension.json"))).id;

  let server = new HttpServer();
  for (let n of Object.keys(VERSIONS)) {
    let bytes = await IOUtils.read(
      PathUtils.join(dir, `blink_extension${n}.crx`)
    );
    server.registerPathHandler(`/${n}.crx`, (_request, response) => {
      response.setHeader("Content-Type", "application/x-chrome-extension");
      let out = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(
        Ci.nsIBinaryOutputStream
      );
      out.setOutputStream(response.bodyOutputStream);
      out.writeByteArray([...bytes]);
    });
  }
  server.registerPathHandler("/update.xml", (_request, response) => {
    response.setHeader("Content-Type", "text/xml");
    response.write(
      `<?xml version='1.0'?><gupdate protocol='2.0'
        xmlns='http://www.google.com/update2/response'><app appid='${ID}'>
        <updatecheck codebase='http://127.0.0.1:${server.identity.primaryPort}/${gVersion}.crx'
        version='${VERSIONS[gVersion]}'/></app></gupdate>`
    );
  });
  server.start(-1);

  // The last test's host may still run without the feature.
  gZenEngineManager.shutdown("blink");
  Services.env.set(TEST_ENV, "1");
  await SpecialPowers.pushPrefEnv({
    set: [
      [
        STORE_PREF,
        `http://127.0.0.1:${server.identity.primaryPort}/update.xml`,
      ],
      [PREF, true],
    ],
  });
  registerCleanupFunction(async () => {
    await gZenEngineExtensions.remove(ID);
    await gZenEngineExtensions.flush();
    gZenEngineManager.shutdown("blink");
    Services.env.set(TEST_ENV, "");
    await new Promise(done => server.stop(done));
  });
  if (!(await supportsExtensions())) {
    gSkip = true;
    ok(true, "SKIPPED: this CEF has no extension support");
  }
});

async function supportsExtensions() {
  gZenEngineManager.startHost("blink");
  gZenEngineUI.listen();
  return (await gZenEngineUI.features()).extensions;
}

/** Answers the next approval prompt; returns what it said. */
async function answerPrompt(accept, check = () => {}) {
  let said;
  await BrowserTestUtils.promiseAlertDialog(null, COMMON_DIALOG, {
    isSubDialog: true,
    async callback(win) {
      let dialog = win.document.getElementById("commonDialog");
      said = win.document.getElementById("infoBody").textContent;
      Assert.equal(dialog.defaultButton, "cancel", "Cancel is the default");
      Assert.ok(dialog.getButton("accept").disabled, "No click by accident");
      await check(win);
      await TestUtils.waitForCondition(
        () => !dialog.getButton("accept").disabled,
        "The prompt takes an answer"
      );
      if (accept) {
        dialog.acceptDialog();
      } else {
        dialog.cancelDialog();
      }
    },
  });
  return said;
}

function buttonState(browser) {
  return gZenEngineExtensions.buttonsFor(browser).find(b => b.id === ID);
}

async function waitForBadge(browser, badge) {
  await TestUtils.waitForCondition(
    () => buttonState(browser)?.action?.badge === badge,
    `The button's badge is ${badge}`,
    100,
    300
  );
}

async function openSitePanel() {
  let panel = gZenSiteDataPanel.unifiedPanel;
  let shown = BrowserTestUtils.waitForEvent(panel, "popupshown");
  gZenSiteDataPanel.anchor.click();
  await shown;
  return panel;
}

async function closeSitePanel() {
  let panel = gZenSiteDataPanel.unifiedPanel;
  if (panel.state === "closed") {
    return;
  }
  let hidden = BrowserTestUtils.waitForEvent(panel, "popuphidden");
  panel.hidePopup();
  await hidden;
}

/** Opens the extension's popup with a click on its button. */
async function openPopup() {
  let panel = await openSitePanel();
  let button = panel.querySelector(`[data-extension-id="${ID}"]`);
  Assert.ok(button, "The extension has a button");
  button.doCommand();
  await TestUtils.waitForCondition(
    () =>
      gZenEngineExtensionsUI.popupBrowser(window)?.contentTitle.includes("="),
    "The popup loaded",
    100,
    200
  );
  return gZenEngineExtensionsUI.popupBrowser(window);
}

/** Runs a command of the extension's popup.js in its popup. */
async function runInPopup(command, before = () => {}) {
  let popup = await openPopup();
  before();
  popup.loadURI(
    `chrome-extension://${ID}/popup.html?${Math.random()}#${command}`
  );
  let name = command.split(",")[0];
  return { popup, name };
}

/** How wide the frame is that the popup shows. */
function popupFrameWidth(popup) {
  let video = popup.querySelector(".zen-engine-video");
  let canvas = popup.querySelector(".zen-engine-surface");
  return video.hidden ? !canvas.hidden && canvas.width : video.videoWidth;
}

function popupClosed() {
  return TestUtils.waitForCondition(
    () => !gZenEngineExtensionsUI.popupBrowser(window),
    "The popup closed"
  );
}

add_task(function test_store_links() {
  const id = "ddkjiahejlhfcafbddmgiahcphecmpfh";
  const STORE = "https://chromewebstore.google.com/detail/";
  for (let text of [
    id,
    ` ${id}\n`,
    `${STORE}ublock-origin-lite/${id}`,
    `${STORE}ublock-origin-lite/${id}?hl=en#x`,
    `${STORE}${id}`,
    `https://chrome.google.com/webstore/detail/ublock/${id}/reviews`,
  ]) {
    Assert.equal(gZenEngineExtensions.idFrom(text), id, `An id in ${text}`);
  }
  for (let text of [
    "",
    null,
    "ddkjiahejlhfcafbddmgiahcphecmpf",
    `http://chromewebstore.google.com/detail/a/${id}`,
    `https://chromewebstore.google.com.evil.example/detail/a/${id}`,
    `https://evil.example/detail/a/${id}`,
    `https://evil.example/?https://chromewebstore.google.com/detail/a/${id}`,
    `${STORE}ublock-origin-lite/${id}x`,
    `chrome-extension://${id}/`,
  ]) {
    Assert.equal(gZenEngineExtensions.idFrom(text), null, `None in ${text}`);
  }
});

add_task(async function test_store_button() {
  if (gSkip) {
    return;
  }
  let button = document.getElementById("zen-engine-extension-install-button");
  Assert.ok(button, "The window has the button once the feature is on");
  Assert.ok(button.hidden, "It is hidden on other pages");
  // As if this tab showed the store, which tests can't reach.
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  let store = Services.io.newURI(
    `https://chromewebstore.google.com/detail/some-name/${ID}`
  );
  Object.defineProperty(browser, "currentURI", {
    configurable: true,
    get: () => store,
  });
  Services.obs.notifyObservers(null, "zen-engine-extensions-changed", "");
  Assert.ok(!button.hidden, "It is there for an extension in the store");
  Assert.ok(BrowserTestUtils.isVisible(button), "and visible");
  delete browser.currentURI;
  Services.obs.notifyObservers(null, "zen-engine-extensions-changed", "");
  Assert.ok(button.hidden, "and goes away with the page");
  await removeTab(tab);
});

add_task(async function test_cancel() {
  if (gSkip) {
    return;
  }
  Assert.equal(gZenEngineManager.liveViewCount("blink"), 0, "No Blink tab");
  let answered = answerPrompt(false);
  Assert.equal(
    await gZenEngineExtensionsUI.install(window, ID),
    false,
    "Not added"
  );
  let said = await answered;
  Assert.stringContains(said, "Dhyana host test", "The prompt names it");
  Assert.stringContains(said, ID, "with its id");
  Assert.stringContains(
    said,
    "asks Google",
    "and says who is asked for updates"
  );
  for (let permission of PERMISSIONS) {
    Assert.stringContains(said, permission, "and what it asks for");
  }
  Assert.ok(!gZenEngineExtensions.has(ID), "Nothing is left of it");
});

add_task(async function test_install_and_button() {
  if (gSkip) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  let answered = answerPrompt(true, () => {
    Assert.ok(!buttonState(browser)?.action, "It doesn't run yet");
  });
  Assert.ok(await gZenEngineExtensionsUI.install(window, ID), "Added");
  await answered;
  await waitForBadge(browser, "1.0");
  let item = gZenEngineExtensions.get(ID);
  Assert.equal(item.name, "Dhyana host test");
  Assert.ok(item.icon.startsWith("data:image/png;base64,"), "It has its icon");
  Assert.ok(!item.private, "Not allowed in private windows");
  await gZenEngineExtensions.flush();
  let stored = await IOUtils.readJSON(
    PathUtils.join(PathUtils.profileDir, "zen-engine-extensions.json")
  );
  Assert.deepEqual(
    [...stored.extensions[ID].approved].sort(),
    PERMISSIONS,
    "Exactly what the prompt showed was approved"
  );

  let popup = await openPopup();
  Assert.equal(
    popup.contentTitle,
    `active=${new URL(BLINK_PAGE_1).pathname} self:none`,
    "The popup sees the tab in front"
  );
  await TestUtils.waitForCondition(
    () => popup.getBoundingClientRect().width === 240,
    "The popup is as wide as its page"
  );
  Assert.equal(popup.getBoundingClientRect().height, 130, "and as high");
  await TestUtils.waitForCondition(
    () => popupFrameWidth(popup) === 240 * window.devicePixelRatio,
    "The popup is painted"
  );
  EventUtils.synthesizeKey("KEY_Escape");
  await popupClosed();
  Assert.ok(popup.mDestroyed, "Its view is gone");
  Assert.ok(tab.selected && tab.isConnected, "The tab stayed");

  popup = await openPopup();
  let other = await openBlinkTab(BLINK_PAGE_2);
  await popupClosed();
  await removeTab(other);

  let gecko = await BrowserTestUtils.openNewForegroundTab(
    gBrowser,
    "about:blank"
  );
  Assert.deepEqual(
    gZenEngineExtensions.buttonsFor(gecko.linkedBrowser),
    [],
    "No buttons in a Gecko tab"
  );
  let panel = await openSitePanel();
  let section = panel.querySelector("#zen-engine-extensions-section");
  Assert.ok(!section || section.hidden, "nor a section for them");
  await closeSitePanel();
  BrowserTestUtils.removeTab(gecko);
  await removeTab(tab);
});

add_task(async function test_pages() {
  if (gSkip) {
    return;
  }
  let own = Services.io.newURI(`chrome-extension://${ID}/popup.html`);
  let other = Services.io.newURI(`chrome-extension://${"a".repeat(32)}/x.html`);
  Assert.ok(gZenEngineExtensions.canLoad(own), "Its own pages can be opened");
  Assert.ok(!gZenEngineExtensions.canLoad(other), "Those of others can't");
  gZenEngineExtensions.setEnabled(ID, false);
  Assert.ok(!gZenEngineExtensions.canLoad(own), "nor while it is off");
  gZenEngineExtensions.setEnabled(ID, true);

  let page = gZenEngineExtensions.openPage(
    window,
    gZenEngineExtensions.get(ID).optionsUrl
  );
  await waitForTitle(page, /^active=/, "The options page opens in a tab");
  Assert.ok(
    gZenEngineExtensions.pageCanOpen(page, own.spec),
    "An extension can open its own pages"
  );
  Assert.ok(
    !gZenEngineExtensions.pageCanOpen(page, other.spec),
    "but not another's"
  );
  await removeTab(page.engineTab);

  // Chromium doesn't stop a site here: only we know who asked.
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  Assert.ok(
    !gZenEngineExtensions.pageCanOpen(browser, own.spec),
    "A site can't open an extension's page"
  );
  let before = gBrowser.tabs.length;
  for (let disposition of ["new_foreground_tab", "new_background_tab"]) {
    await browser.onNewWindowRequest({
      url: own.spec,
      disposition,
      userGesture: true,
    });
  }
  Assert.equal(gBrowser.tabs.length, before, "No tab was opened for it");

  let opened = [];
  let onOpen = event => opened.push(event.target);
  gBrowser.tabContainer.addEventListener("TabOpen", onOpen);
  await runAction(browser, `openTab ${own.spec}`);
  await waitForTitle(browser, "clicked");
  // Then one that may be opened, to see that the first one wasn't.
  await runAction(browser, `openTab ${BLINK_PAGE_2}`);
  await TestUtils.waitForCondition(
    () =>
      opened.some(made => made.linkedBrowser.currentURI.spec === BLINK_PAGE_2),
    "The site opens a page of its own",
    100,
    300
  );
  gBrowser.tabContainer.removeEventListener("TabOpen", onOpen);
  for (let made of opened) {
    Assert.ok(
      !made.linkedBrowser.currentURI.spec.startsWith("chrome-extension:"),
      "It isn't the extension's page"
    );
    await removeTab(made);
  }
  await removeTab(tab);
});

add_task(async function test_tabs() {
  if (gSkip) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  await waitForBadge(tab.linkedBrowser, "1.0");
  let opened = BrowserTestUtils.waitForEvent(gBrowser.tabContainer, "TabOpen");
  await runInPopup(`create,${encodeURIComponent(BLINK_PAGE_2)}`);
  let { target: made } = await opened;
  await TestUtils.waitForCondition(
    () => made.linkedBrowser.zenEngine === "blink",
    "The extension's tab uses Blink"
  );
  await waitForPage(made.linkedBrowser, BLINK_PAGE_2);
  Assert.ok(!made.selected, "It was asked for in the background");
  let popup = gZenEngineExtensionsUI.popupBrowser(window);
  await waitForTitle(popup, /^create=/, "The extension gets its tab");
  gZenEngineExtensionsUI.closePopup(window);
  await popupClosed();

  let before = gBrowser.tabs.length;
  ({ popup } = await runInPopup("create,file:///etc/passwd"));
  await waitForTitle(popup, /^create!/, "It gets no file");
  Assert.equal(gBrowser.tabs.length, before, "No tab was opened");
  gZenEngineExtensionsUI.closePopup(window);
  await popupClosed();

  let closed = BrowserTestUtils.waitForEvent(made, "TabClose");
  await runInPopup("close,1");
  await closed;
  ok(true, "The extension closed its tab");
  gZenEngineExtensionsUI.closePopup(window);
  await popupClosed();
  await removeTab(tab);
});

add_task(async function test_private_window() {
  if (gSkip) {
    return;
  }
  // The test profile has no tracker lists.
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.allow-unblocked-trackers", true]],
  });
  let backend = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  if (!backend.canCheckRequests || !backend.canProtectPrivateWindows) {
    info("SKIPPED: no Blink in private windows with this CEF or these fonts");
    return;
  }
  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  let tab = gZenEngineRouter.openTab(win, BLINK_PAGE_1, "blink", {});
  win.gBrowser.selectedTab = tab;
  await waitForPage(tab.linkedBrowser, BLINK_PAGE_1);
  await new Promise(r => setTimeout(r, 1000));
  Assert.deepEqual(
    gZenEngineExtensions.buttonsFor(tab.linkedBrowser),
    [],
    "It isn't in private windows"
  );
  gZenEngineExtensions.setPrivate(ID, true);
  await waitForBadge(tab.linkedBrowser, "1.0");
  gZenEngineExtensions.setPrivate(ID, false);
  await closeEngineWindow(win);
  await gZenEngineExtensions.flush();
  let stored = await IOUtils.readUTF8(
    PathUtils.join(PathUtils.profileDir, "zen-engine-extensions.json")
  );
  Assert.ok(!stored.includes("blink_page1"), "No trace of the private tab");
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_clear_data() {
  if (gSkip) {
    return;
  }
  let error = await new Promise(resolve =>
    Services.clearData.deleteData(
      Ci.nsIClearDataService.CLEAR_COOKIES_AND_SITE_DATA |
        Ci.nsIClearDataService.CLEAR_HISTORY |
        Ci.nsIClearDataService.CLEAR_ALL_CACHES,
      { onDataDeleted: resolve }
    )
  );
  Assert.equal(error, 0, "All data was cleared");
  let tab = await openBlinkTab(BLINK_PAGE_1);
  await waitForBadge(tab.linkedBrowser, "1.0");
  Assert.ok(
    !gZenEngineExtensions.get(ID).needsApproval,
    "It is still approved"
  );
  await removeTab(tab);
});

add_task(async function test_update_asks_again() {
  if (gSkip) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  await waitForBadge(browser, "1.0");
  let prompts = 0;
  let count = () => prompts++;
  Services.obs.addObserver(count, "common-dialog-loaded");
  await runInPopup("update", () => {
    gVersion = 2; // not sooner: Chromium also looks for updates by itself
  });
  await TestUtils.waitForCondition(
    () => gZenEngineExtensions.get(ID).needsApproval,
    "The update waits for the user",
    100,
    400
  );
  gZenEngineExtensionsUI.closePopup(window);
  await popupClosed();
  await new Promise(r => setTimeout(r, 1000));
  Services.obs.removeObserver(count, "common-dialog-loaded");
  Assert.equal(prompts, 0, "No prompt opens by itself");

  let panel = await openSitePanel();
  let button = panel.querySelector(`[data-extension-id="${ID}"]`);
  let answered = answerPrompt(false);
  button.doCommand();
  Assert.stringContains(await answered, "history", "The prompt shows the rest");
  Assert.ok(gZenEngineExtensions.has(ID), "Cancel keeps it");
  Assert.ok(gZenEngineExtensions.get(ID).needsApproval, "but off");

  answered = answerPrompt(true);
  Assert.ok(await gZenEngineExtensions.approve(ID, window), "Allowed");
  await answered;
  await waitForBadge(browser, "2.0");
  await removeTab(tab);
});

add_task(async function test_settings() {
  if (gSkip) {
    return;
  }
  const { ZenSettings } = ChromeUtils.importESModule(
    "resource:///modules/zen/settings/ZenSettings.sys.mjs"
  );
  let win = ZenSettings.open("engine-extensions");
  await TestUtils.waitForCondition(
    () =>
      win.document.querySelector(
        `#zen-settings-extensions-list [data-id="${ID}"]`
      ),
    "The settings list it"
  );
  let row = win.document.querySelector(
    `#zen-settings-extensions-list [data-id="${ID}"]`
  );
  Assert.ok(row.querySelector("moz-toggle").pressed, "It is on");
  Assert.ok(!row.querySelector("[data-action=private]").checked);

  row.querySelector("[data-action=private]").click();
  Assert.ok(gZenEngineExtensions.get(ID).private, "Allowed in private windows");
  gZenEngineExtensions.setPrivate(ID, false);

  win.document.getElementById("zen-settings-extensions-link").value =
    "https://evil.example/";
  win.document.getElementById("zen-settings-extensions-add").requestSubmit();
  await TestUtils.waitForCondition(
    () => !win.document.getElementById("zen-settings-extensions-status").hidden,
    "Another link is refused"
  );
  let closed = BrowserTestUtils.domWindowClosed(win);
  win.close();
  await closed;
});

add_task(async function test_remove_and_blocked() {
  if (gSkip) {
    return;
  }
  await gZenEngineExtensions.remove(ID);
  Assert.ok(!gZenEngineExtensions.has(ID), "Removed");
  Assert.deepEqual(gZenEngineExtensions.list(), []);
  let files = PathUtils.join(
    PathUtils.profileDir,
    "engines",
    "blink",
    "Default",
    "Extensions",
    ID
  );
  await TestUtils.waitForCondition(
    async () => !(await IOUtils.exists(files)),
    "Its files are gone",
    100,
    200
  );

  gVersion = 3; // needs "proxy"
  await Assert.rejects(
    gZenEngineExtensions.install(ID, window),
    e => e.reason === "blocked",
    "One that wants to change the proxy isn't installed"
  );
  Assert.ok(!gZenEngineExtensions.has(ID));
  Assert.deepEqual(gZenEngineExtensions.failures, [
    { id: ID, reason: "blocked" },
  ]);
  gZenEngineExtensions.dismissFailure(ID);
});

add_task(async function test_turning_off() {
  if (gSkip) {
    return;
  }
  Assert.equal(gZenEngineManager.liveViewCount("blink"), 0, "No Blink tab");
  await SpecialPowers.pushPrefEnv({ set: [[PREF, false]] });
  Assert.ok(!gZenEngineManager.isInitialized("blink"), "The host was stopped");
  await Assert.rejects(
    gZenEngineExtensions.install(ID, window),
    e => e.reason === "off",
    "Nothing is installed while it is off"
  );
  gZenEngineExtensions.dismissFailure(ID);
});
