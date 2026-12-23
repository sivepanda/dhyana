/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// A real Chromium page in a Dhyana tab: it loads, paints, takes clicks and
// keys from the element, and navigates back.

add_setup(setupBlink);

add_task(async function test_blink_page_renders_and_responds() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  Assert.equal(blinkBackend().hostPid, 0, "No host before the first Blink tab");
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  Assert.greater(blinkBackend().hostPid, 0, "dhyana-cef-host runs");
  Assert.ok(blinkBackend().hostReady, "The host answered Hello");
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  Assert.equal(tab.label, "Blink one", "The tab shows the page title");

  let surface = surfaceOf(browser);
  Assert.greater(surface.frameCount, 0, "Frames arrived");
  Assert.ok(!surface.crashed, "Not crashed");
  // The link is orange across the top 120px, the page blue below it.
  await waitForPixel(browser, 40, 60, [255, 136, 0], "The link is painted");
  await waitForPixel(browser, 40, 200, [51, 102, 204], "The page is painted");
  info(
    `host pid ${blinkBackend().hostPid}, ${surface.frameCount} frames, ` +
      `link pixel ${JSON.stringify(framePixel(browser, 40, 60))}`
  );
  await maybeSaveFrame(browser, "blink_page1");
  for (let child of placeholderOf(browser).children) {
    if (!["canvas", "video"].includes(child.localName)) {
      Assert.ok(child.hidden, "Placeholder text is hidden once painted");
    }
  }

  // Click the link through the element's own input path.
  let target = placeholderOf(browser);
  EventUtils.synthesizeMouse(target, 40, 60, {}, window);
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  Assert.ok(browser.canGoBack, "Can go back after the click");
  await waitForPixel(browser, 40, 200, [0, 160, 80], "The second page paints");
  info(`after the click: ${surface.frameCount} frames`);

  // Focus the text field and type into it.
  EventUtils.synthesizeMouse(target, 40, 60, {}, window);
  Assert.equal(document.activeElement, target, "The engine tab has focus");
  EventUtils.sendString("abc", window);
  await TestUtils.waitForCondition(
    () => browser.contentTitle === "typed:abc",
    "The typed text reached the page"
  );
  info(`typed; title is now "${browser.contentTitle}"`);
  await maybeSaveFrame(browser, "blink_page2_typed");

  // Back to the first page.
  let history = browser.engineView.historyEntries.map(e => e.url);
  Assert.deepEqual(history, [BLINK_PAGE_1, BLINK_PAGE_2], "Session history");
  browser.goBack();
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  await waitForPixel(browser, 40, 60, [255, 136, 0], "Back shows page one");
  Assert.ok(browser.canGoForward, "Can go forward after going back");

  // Resizing reaches the engine: a narrower window repaints at a new size.
  let before = frameWidth(browser);
  let shrunk = BrowserTestUtils.waitForEvent(window, "resize");
  window.resizeBy(-100, 0);
  await shrunk;
  await TestUtils.waitForCondition(
    () => frameWidth(browser) !== before,
    "Frames follow the new size"
  );
  let resized = BrowserTestUtils.waitForEvent(window, "resize");
  window.resizeBy(100, 0);
  await resized;

  await removeTab(tab);
  await TestUtils.waitForCondition(
    () => blinkBackend().viewCount === 0,
    "Closing the tab closes its view"
  );
});

// The first page after the host starts often paints a single frame, which
// must show without waiting for another. It took a few tries to go wrong.
add_task(async function test_single_first_frame() {
  if (!blinkAvailable()) {
    return;
  }
  for (let i = 0; i < 12; i++) {
    gZenEngineManager.shutdown("blink");
    let tab = await openBlinkTab(BLINK_PAGE_1);
    await waitForPage(tab.linkedBrowser, BLINK_PAGE_1, "Blink one");
    await waitForPixel(tab.linkedBrowser, 40, 60, [255, 136, 0], `Painted, start ${i}`);
    await removeTab(tab);
  }
});
