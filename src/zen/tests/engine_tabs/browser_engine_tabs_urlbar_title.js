/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

// 1x1 transparent PNG.
const ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

add_task(async function test_urlbar_and_title_follow_the_engine() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;

  Assert.equal(gBrowser.selectedTab, tab, "The mock tab is selected");
  Assert.equal(gBrowser.currentURI.spec, MOCK_URL_1, "gBrowser.currentURI");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_1, "The URL bar shows the URL");
  Assert.equal(browser.contentTitle, `Mock: ${MOCK_URL_1}`, "contentTitle");
  await TestUtils.waitForCondition(
    () => tab.label === `Mock: ${MOCK_URL_1}`,
    "The tab label shows the engine's title"
  );
  Assert.ok(!tab.hasAttribute("busy"), "The tab isn't busy after the load");

  // A later title change from the engine.
  info('A later title change from the engine.');
  emitFromEngine(browser, "onTitleChanged", "A new title");
  await TestUtils.waitForCondition(
    () => tab.label === "A new title",
    "The tab label follows onTitleChanged"
  );

  // A same-document navigation (pushState, #fragment).
  info('A same-document navigation (pushState, #fragment).');
  let fragmentURL = `${MOCK_URL_1}#section`;
  emitFromEngine(browser, "onURLChanged", fragmentURL, true);
  await TestUtils.waitForCondition(
    () => gURLBar.untrimmedValue === fragmentURL,
    "The URL bar follows a same-document URL change"
  );
  Assert.equal(browser.currentURI.spec, fragmentURL, "currentURI updated");

  // Favicons.
  info('Favicons.');
  emitFromEngine(browser, "onFaviconChanged", [ICON]);
  await TestUtils.waitForCondition(
    () => tab.getAttribute("image") === ICON,
    "The tab shows the engine's favicon"
  );

  // A load typed in the URL bar goes to the engine.
  info('A load typed in the URL bar goes to the engine.');
  let loaded = waitForEngineLoad(browser, MOCK_URL_2);
  gURLBar.focus();
  gURLBar.value = MOCK_URL_2;
  EventUtils.synthesizeKey("KEY_Enter");
  await loaded;
  Assert.equal(tab.linkedBrowser, browser, "Still the same engine browser");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_2, "URL bar shows the new URL");
  await TestUtils.waitForCondition(
    () => tab.label === `Mock: ${MOCK_URL_2}`,
    "The tab label shows the new page's title"
  );

  await removeTab(tab);
});

add_task(async function test_busy_state_while_loading() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  let busy = BrowserTestUtils.waitForAttribute("busy", tab);
  let loaded = waitForEngineLoad(browser, MOCK_URL_3);
  browser.loadURI(Services.io.newURI(MOCK_URL_3), {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await busy;
  Assert.ok(tab.hasAttribute("busy"), "The tab is busy while the engine loads");
  await loaded;
  await TestUtils.waitForCondition(
    () => !tab.hasAttribute("busy"),
    "The tab stops being busy when the engine finishes"
  );
  await removeTab(tab);
});

add_task(async function test_engine_tabs_refuse_local_files() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  browser.loadURI(Services.io.newURI("file:///etc/hosts"), {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  Assert.equal(browser.currentURI.spec, MOCK_URL_1, "file: wasn't loaded");
  let inputs = recordedInput(browser);
  Assert.ok(Array.isArray(inputs), "The mock records input as an array");
  await removeTab(tab);
});
