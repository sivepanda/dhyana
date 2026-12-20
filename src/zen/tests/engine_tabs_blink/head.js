/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

ChromeUtils.defineESModuleGetters(this, {
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

// CEF doesn't go through the mochitest proxy, so mochi.test and example.com
// don't resolve there. The test server also answers on 127.0.0.1:8888.
const BLINK_BASE =
  "http://127.0.0.1:8888/browser/zen/tests/engine_tabs_blink/";
const BLINK_PAGE_1 = BLINK_BASE + "blink_page1.html";
const BLINK_PAGE_2 = BLINK_BASE + "blink_page2.html";

// Real pages in a real engine: be patient on a loaded build machine.
requestLongerTimeout(3);

function blinkAvailable() {
  return gZenEngineManager.isAvailable("blink");
}

function blinkBackend() {
  return gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefBackendTesting);
}

function surfaceOf(browser) {
  return browser.engineView?.QueryInterface(Ci.nsIZenEngineSurface);
}

async function setupBlink() {
  await gZenEngineRouter.ready;
  gZenEngineRouter.clearRules();
  registerCleanupFunction(async () => {
    gZenEngineRouter.clearRules();
    await gZenEngineRouter.flush();
    // Stops the host; nothing may outlive the test.
    gZenEngineManager.shutdown("blink");
    if (blinkAvailable()) {
      Assert.equal(blinkBackend().hostPid, 0, "dhanya-cef-host was stopped");
    }
  });
}

/** Waits for the page's URL (and title, if given) in the engine tab. */
async function waitForPage(browser, url, title) {
  await TestUtils.waitForCondition(
    () =>
      browser.currentURI.spec === url &&
      !browser.isLoadingDocument &&
      (title === undefined || browser.contentTitle === title),
    `Blink tab shows ${url}${title === undefined ? "" : ` (“${title}”)`}`,
    100,
    300
  );
}

/** Opens a Blink tab and waits for its first painted frame. */
async function openBlinkTab(url) {
  let tab = gZenEngineRouter.openTab(window, url, "blink", {});
  Assert.ok(tab, "Opened a Blink tab");
  let browser = tab.linkedBrowser;
  Assert.equal(browser.localName, "zen-engine-browser", "Engine browser");
  let painted = BrowserTestUtils.waitForEvent(browser, "ZenEngineFirstPaint");
  gBrowser.selectedTab = tab;
  await painted;
  return tab;
}

/** The colour at a point of the frame shown in the tab (CSS px). */
function framePixel(browser, x, y) {
  let canvas = browser.querySelector(".zen-engine-surface");
  Assert.ok(canvas && !canvas.hidden, "The frame canvas is shown");
  Assert.greater(canvas.width, 0, "The frame canvas has a size");
  let scale = canvas.width / canvas.getBoundingClientRect().width;
  let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  let ctx = copy.getContext("2d");
  ctx.drawImage(canvas, 0, 0);
  let [r, g, b, a] = ctx.getImageData(
    Math.floor(x * scale),
    Math.floor(y * scale),
    1,
    1
  ).data;
  return { r, g, b, a };
}

/** Waits until the frame shows about the colour [r, g, b] at (x, y). */
async function waitForPixel(browser, x, y, [r, g, b], what) {
  let last;
  await TestUtils.waitForCondition(
    () => {
      last = framePixel(browser, x, y);
      return (
        Math.abs(last.r - r) <= 8 &&
        Math.abs(last.g - g) <= 8 &&
        Math.abs(last.b - b) <= 8
      );
    },
    what,
    100,
    100
  ).catch(e => {
    info(`Last pixel at ${x},${y}: ${JSON.stringify(last)}`);
    throw e;
  });
}

/** With DHANYA_BLINK_FRAME_DIR set, saves the shown frame there as PNG. */
async function maybeSaveFrame(browser, name) {
  let dir = Services.env.get("DHANYA_BLINK_FRAME_DIR");
  if (!dir) {
    return;
  }
  let canvas = browser.querySelector(".zen-engine-surface");
  let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext("2d").drawImage(canvas, 0, 0);
  let blob = await new Promise(resolve => copy.toBlob(resolve, "image/png"));
  let path = PathUtils.join(dir, `${name}.png`);
  await IOUtils.write(path, new Uint8Array(await blob.arrayBuffer()));
  info(`Saved the frame to ${path}`);
}

function placeholderOf(browser) {
  return browser.querySelector(".zen-engine-placeholder");
}

async function removeTab(tab) {
  if (!tab?.isConnected) {
    return;
  }
  let closed = BrowserTestUtils.waitForEvent(tab, "TabClose");
  gBrowser.removeTab(tab);
  await closed;
}
