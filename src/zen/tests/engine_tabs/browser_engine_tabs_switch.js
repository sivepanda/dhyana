/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

const GECKO_URL = "https://example.com/";

add_task(async function test_switching_between_gecko_and_engine_tabs() {
  let geckoTab = BrowserTestUtils.addTab(gBrowser, GECKO_URL);
  await BrowserTestUtils.browserLoaded(geckoTab.linkedBrowser, false, GECKO_URL);
  let mockTab = await openMockTab(MOCK_URL_1, { select: false });
  let mockBrowser = mockTab.linkedBrowser;

  await BrowserTestUtils.switchTab(gBrowser, mockTab);
  Assert.equal(gBrowser.selectedBrowser, mockBrowser, "Mock tab selected");
  Assert.ok(mockBrowser.docShellIsActive, "The engine view is active");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_1, "URL bar shows the mock URL");
  Assert.ok(
    mockBrowser.hasAttribute("primary"),
    "The engine browser is the primary content area"
  );

  await BrowserTestUtils.switchTab(gBrowser, geckoTab);
  await waitForInactive(mockBrowser, "The engine view went inactive");
  Assert.equal(gURLBar.untrimmedValue, GECKO_URL, "URL bar shows the Gecko URL");
  Assert.equal(
    gBrowser.currentURI.spec,
    GECKO_URL,
    "gBrowser.currentURI follows the selection"
  );

  await BrowserTestUtils.switchTab(gBrowser, mockTab);
  Assert.ok(mockBrowser.docShellIsActive, "Active again");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_1, "URL bar back on the mock");

  await removeTab(geckoTab);
  await removeTab(mockTab);
});

add_task(async function test_switching_between_two_engine_tabs() {
  let one = await openMockTab(MOCK_URL_1);
  let two = await openMockTab(MOCK_URL_2);
  Assert.equal(gBrowser.selectedTab, two, "Second mock tab selected");
  Assert.ok(two.linkedBrowser.docShellIsActive, "Second view active");
  await waitForInactive(one.linkedBrowser, "First view inactive");

  await BrowserTestUtils.switchTab(gBrowser, one);
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_1, "URL bar shows tab one");
  Assert.ok(one.linkedBrowser.docShellIsActive, "First view active");
  await waitForInactive(two.linkedBrowser, "Second view inactive");

  await removeTab(one);
  await removeTab(two);
});

add_task(async function test_not_taken_for_a_blank_tab() {
  let geckoTab = gBrowser.selectedTab;
  let tab = await openMockTab(MOCK_URL_1, { select: false });
  let wasBlank = false;
  let observer = new MutationObserver(() => (wasBlank = true));
  observer.observe(tab.linkedBrowser, { attributeFilter: ["blank"] });

  let done = BrowserTestUtils.waitForEvent(gBrowser, "TabSwitchDone");
  await BrowserTestUtils.switchTab(gBrowser, tab);
  await done;
  await BrowserTestUtils.switchTab(gBrowser, geckoTab);
  observer.disconnect();
  // The switcher's finish() asserts that none is left.
  Assert.ok(!wasBlank, "The tab switcher shows the engine's page");

  await removeTab(tab);
});

add_task(async function test_input_is_forwarded() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  let content = browser.querySelector(".zen-engine-placeholder");
  Assert.ok(content, "The placeholder content area is there");
  Assert.ok(
    content.textContent.includes("Mock") &&
      content.textContent.includes(MOCK_URL_1),
    "The placeholder shows the engine and the URL"
  );

  mockView(browser).clearRecordedInput();
  EventUtils.synthesizeMouseAtCenter(content, {});
  EventUtils.synthesizeKey("a");
  let inputs = recordedInput(browser);
  let down = inputs.find(i => i.method === "sendMouse" && i.type === "mousedown");
  Assert.ok(down, "The mouse press reached the engine");
  let rect = browser.getBoundingClientRect();
  Assert.less(
    Math.abs(down.x - rect.width / 2),
    2,
    "x is in CSS pixels relative to the element"
  );
  Assert.equal(down.button, 0, "Left button");
  Assert.ok(
    inputs.some(i => i.method === "sendMouse" && i.type === "mouseup"),
    "The release reached the engine"
  );
  let key = inputs.find(i => i.method === "sendKey" && i.type === "keydown");
  Assert.ok(key, "The key press reached the engine");
  Assert.equal(key.key, "a", "key");
  Assert.equal(key.text, "a", "text");
  Assert.equal(key.modifiers, 0, "No modifiers");

  // Browser shortcuts don't go to the page.
  let before = recordedInput(browser).length;
  EventUtils.synthesizeKey("l", { accelKey: true });
  Assert.equal(
    recordedInput(browser).length,
    before,
    "Accel+L stays with the browser"
  );
  gURLBar.blur();

  await removeTab(tab);
});

add_task(async function test_closing_releases_the_view() {
  let tab = await openMockTab(MOCK_URL_1, { select: false });
  let count = gZenEngineManager.liveViewCount("mock");
  Assert.greater(count, 0, "A live mock view");
  await removeTab(tab);
  Assert.equal(
    gZenEngineManager.liveViewCount("mock"),
    count - 1,
    "Closing the tab released its view"
  );
});

add_task(async function test_closing_a_window_releases_its_views() {
  let count = gZenEngineManager.liveViewCount("mock");
  let win = await BrowserTestUtils.openNewBrowserWindow();
  let tabs = [0, 1].map(() =>
    gZenEngineRouter.openTab(win, MOCK_URL_1, "mock", {})
  );
  win.gBrowser.selectedTab = tabs[0];
  await TestUtils.waitForCondition(
    () => tabs[0].linkedBrowser.engineView,
    "The window has a view"
  );
  Assert.greater(
    gZenEngineManager.liveViewCount("mock"),
    count,
    "Views of the new window"
  );
  // BrowserTestUtils.closeWindow() waits for content processes, which engine
  // tabs don't have.
  let closed = BrowserTestUtils.domWindowClosed(win);
  win.close();
  await closed;
  await TestUtils.waitForCondition(
    () => gZenEngineManager.liveViewCount("mock") === count,
    "Closing the window released them"
  );
});

// As after a restart: a background tab has no browser until it is selected, so
// it gets its engine browser in the middle of the tab switch.
add_task(async function test_selecting_a_lazy_restored_tab() {
  let first = gBrowser.selectedTab;
  let tab = await openMockTab(MOCK_URL_1);
  let state = SessionStore.getTabState(tab);
  Assert.equal(
    JSON.parse(state).extData?.["zen-engine"],
    "mock",
    "The engine is in the saved state"
  );
  await removeTab(tab);

  let lazyTab = BrowserTestUtils.addTab(gBrowser, MOCK_URL_1, {
    createLazyBrowser: true,
    skipRoute: true,
  });
  SessionStore.setTabState(lazyTab, state);
  await BrowserTestUtils.switchTab(gBrowser, lazyTab);
  await TestUtils.waitForCondition(
    () => lazyTab.linkedBrowser.zenEngine === "mock",
    "The restored tab is an engine tab"
  );
  Assert.equal(gBrowser.selectedTab, lazyTab, "It is the selected tab");
  Assert.equal(
    gBrowser.selectedBrowser,
    lazyTab.linkedBrowser,
    "And its browser the selected one"
  );

  await BrowserTestUtils.switchTab(gBrowser, first);
  Assert.equal(gBrowser.selectedTab, first, "Back at the first tab");
  Assert.equal(gBrowser.selectedBrowser, first.linkedBrowser, "And browser");
  await removeTab(lazyTab);
});
