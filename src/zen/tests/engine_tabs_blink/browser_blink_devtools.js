/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Chrome DevTools for a Blink tab: a second engine surface docked inside the
// <zen-engine-browser> (ZenEngineDevTools), opened with F12, Ctrl+Shift+I or
// the context menu's Inspect.

const { engineContextMenuPopup } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
);

const MENU_PAGE = BLINK_BASE + "blink_menu.html";
const LINK = { x: 40, y: 60 };

const LONG_PAGE = BLINK_BASE + "blink_long.html";

async function loadPage(browser, url, title) {
  browser.loadURI(Services.io.newURI(url), {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await waitForPage(browser, url, title);
}

const PREF_DOCK = "zen.engines.devtools.dock";
const PREF_SIZE_BOTTOM = "zen.engines.devtools.size-bottom";

function devtoolsModule() {
  return ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEngineDevTools.sys.mjs"
  );
}

function dockOf(browser) {
  return devtoolsModule().engineDevToolsDock(browser);
}

function paneOf(browser) {
  return browser.querySelector(":scope > .zen-engine-devtools");
}

/** Waits for DevTools to show frames in its own surface. */
async function waitForDevTools(browser, what) {
  await TestUtils.waitForCondition(
    () => dockOf(browser)?.isOpen && paneOf(browser),
    `DevTools is docked (${what})`
  );
  let view = dockOf(browser).view.QueryInterface(Ci.nsIZenEngineSurface);
  await TestUtils.waitForCondition(
    () => view.frameCount > 0,
    `DevTools shows frames (${what})`,
    100,
    300
  );
  let canvas = paneOf(browser).querySelector(".zen-engine-surface");
  await TestUtils.waitForCondition(
    () => !canvas.hidden && canvas.width > 0,
    "The DevTools canvas is shown"
  );
  return view;
}

async function waitForDevToolsClosed(browser, what) {
  await TestUtils.waitForCondition(
    () => !dockOf(browser)?.isOpen && !paneOf(browser),
    `DevTools is gone (${what})`
  );
}

// Chrome DevTools needs a CEF with off-screen DevTools (CEF_HAS_OSR_DEVTOOLS).
function devToolsMissing(browser) {
  if (browser.canShowDevTools) {
    return false;
  }
  Assert.ok(true, "This CEF can't show off-screen DevTools; skipping");
  return true;
}

function firefoxToolboxShown() {
  return !!document.querySelector(
    ".devtools-toolbox-bottom-iframe, .devtools-toolbox-side-iframe"
  );
}

function pressInPage(browser, key, modifiers = {}) {
  browser.focus();
  EventUtils.synthesizeKey(key, modifiers, window);
}

add_task(async function test_blink_devtools() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [
      [PREF_DOCK, "bottom"],
      [PREF_SIZE_BOTTOM, 300],
    ],
  });
  await setupBlink();
  let tab = await openBlinkTab(MENU_PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, MENU_PAGE, "Blink menu");
  if (devToolsMissing(browser)) {
    pressInPage(browser, "KEY_F12");
    Assert.ok(!firefoxToolboxShown(), "F12 doesn't open Firefox's toolbox either");
    await removeTab(tab);
    return;
  }
  let backend = blinkBackend();
  let viewsBefore = backend.viewCount;
  let pageHeight = placeholderOf(browser).getBoundingClientRect().height;

  info("F12 opens Chrome DevTools docked at the bottom");
  pressInPage(browser, "KEY_F12");
  let devtools = await waitForDevTools(browser, "F12");
  Assert.equal(backend.viewCount, viewsBefore + 1, "DevTools is one more view");
  Assert.equal(browser.getAttribute("zen-devtools-dock"), "bottom", "Docked at the bottom");
  Assert.ok(!firefoxToolboxShown(), "Firefox's toolbox didn't open for the Blink tab");
  let pane = paneOf(browser);
  Assert.less(
    Math.abs(pane.getBoundingClientRect().height - 300),
    2,
    "DevTools has the remembered height"
  );
  await TestUtils.waitForCondition(
    () => placeholderOf(browser).getBoundingClientRect().height < pageHeight - 250,
    "The page got smaller"
  );
  Assert.equal(
    surfaceOf(browser).devTools,
    dockOf(browser).view,
    "nsIZenEngineSurface.devTools is the docked view"
  );
  await maybeSaveFrame(browser, "devtools-page");

  info("Input reaches DevTools: a click in it gets new frames");
  let frames = devtools.frameCount;
  let content = pane.querySelector(".zen-engine-devtools-content");
  EventUtils.synthesizeMouse(content, 200, 60, {}, window);
  EventUtils.synthesizeMouseAtCenter(content, { type: "mousemove" }, window);
  await TestUtils.waitForCondition(
    () => devtools.frameCount > frames,
    "DevTools repaints after input"
  );

  info("The splitter resizes DevTools and remembers the size");
  let splitter = browser.querySelector(":scope > .zen-engine-devtools-splitter");
  EventUtils.synthesizeMouse(splitter, 20, 1, { type: "mousedown" }, window);
  EventUtils.synthesizeMouse(splitter, 20, -60, { type: "mousemove" }, window);
  EventUtils.synthesizeMouse(splitter, 20, -60, { type: "mouseup" }, window);
  await TestUtils.waitForCondition(
    () => Services.prefs.getIntPref(PREF_SIZE_BOTTOM) > 340,
    "Dragging the splitter up makes DevTools taller"
  );
  info(`size-bottom is now ${Services.prefs.getIntPref(PREF_SIZE_BOTTOM)}`);

  info("Dock to the right");
  pane.querySelector("button[data-dock=right]").click();
  Assert.equal(browser.getAttribute("zen-devtools-dock"), "right", "Docked at the right");
  Assert.equal(Services.prefs.getStringPref(PREF_DOCK), "right", "The dock side is remembered");
  frames = devtools.frameCount;
  await TestUtils.waitForCondition(
    () => devtools.frameCount > frames,
    "DevTools repaints at its new size"
  );
  pane.querySelector("button[data-dock=bottom]").click();

  info("F12 again closes it");
  pressInPage(browser, "KEY_F12");
  await waitForDevToolsClosed(browser, "F12 again");
  await TestUtils.waitForCondition(
    () => backend.viewCount === viewsBefore,
    "The DevTools view is closed"
  );
  Assert.equal(surfaceOf(browser).devTools, null, "No DevTools view any more");
  await TestUtils.waitForCondition(
    () => Math.abs(placeholderOf(browser).getBoundingClientRect().height - pageHeight) < 2,
    "The page has its full size again"
  );

  info("Ctrl+Shift+I opens it, the close button closes it");
  pressInPage(browser, "I", { accelKey: true, shiftKey: true });
  await waitForDevTools(browser, "Ctrl+Shift+I");
  Assert.ok(!firefoxToolboxShown(), "Still no Firefox toolbox");
  paneOf(browser).querySelector(".zen-engine-devtools-close").click();
  await waitForDevToolsClosed(browser, "close button");

  info("Inspect from the context menu");
  EventUtils.synthesizeMouse(placeholderOf(browser), LINK.x, LINK.y, { button: 2 }, window);
  await TestUtils.waitForCondition(
    () => engineContextMenuPopup(window)?.state === "open",
    "The context menu opened"
  );
  let popup = engineContextMenuPopup(window);
  let inspect = popup.querySelector("#zen-engine-context-inspect");
  Assert.ok(inspect && !inspect.disabled, "The menu has Inspect");
  Assert.equal(inspect.label, "Inspect", "Inspect is labelled");
  let hidden = BrowserTestUtils.waitForEvent(popup, "popuphidden");
  popup.activateItem(inspect);
  await hidden;
  await waitForDevTools(browser, "Inspect");

  info("Ctrl+Shift+C with DevTools open keeps it open (element picker)");
  pressInPage(browser, "C", { accelKey: true, shiftKey: true });
  await new Promise(resolve => setTimeout(resolve, 500));
  Assert.ok(dockOf(browser).isOpen, "DevTools stays open");

  info("Zen's shortcuts work with the focus in DevTools");
  let ran = 0;
  let count = event => {
    if (event.target.id === "cmd_zenTogglePinTab") {
      ran++;
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener("command", count, true);
  paneOf(browser).querySelector(".zen-engine-devtools-content").focus();
  EventUtils.synthesizeKey("D", { accelKey: true, shiftKey: true }, window);
  window.removeEventListener("command", count, true);
  Assert.equal(ran, AppConstants.platform === "macosx" ? 0 : 1, "Ctrl+Shift+D");

  info("Closing the tab closes its DevTools");
  await removeTab(tab);
  await TestUtils.waitForCondition(
    () => backend.viewCount === viewsBefore - 1,
    `The page and DevTools views are closed (${backend.viewCount} left)`
  );
});

add_task(async function test_blink_devtools_host_crash() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  let tab = await openBlinkTab(MENU_PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, MENU_PAGE, "Blink menu");
  if (devToolsMissing(browser)) {
    await removeTab(tab);
    return;
  }
  Assert.ok(browser.showDevTools(), "showDevTools()");
  await waitForDevTools(browser, "before the crash");

  info("A host crash takes DevTools down with the page");
  let crashed = BrowserTestUtils.waitForEvent(browser, "ZenEngineCrashed");
  blinkBackend().killHostForTesting();
  await crashed;
  await waitForDevToolsClosed(browser, "host crash");
  await removeTab(tab);
});

/** What DevTools shows, as a hash. */
async function shownPanel(browser) {
  // Its page is out of reach: compare what is painted.
  let canvas = paneOf(browser).querySelector(".zen-engine-surface");
  let copy = new OffscreenCanvas(canvas.width, canvas.height);
  copy.getContext("2d").drawImage(canvas, 0, 0);
  let bytes = await (await copy.convertToBlob()).arrayBuffer();
  let hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).toHex();
}

add_task(async function test_developer_toolbar() {
  if (!blinkAvailable()) {
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [
      ["zen.browser-toolbar.enabled", true],
      ["zen.developer-mode.show-callout", false],
    ],
  });
  let tab = await openBlinkTab(MENU_PAGE);
  let browser = tab.linkedBrowser;
  let toolbar = () =>
    browser.closest(".browserStack").querySelector(".zen-browser-toolbar");
  await TestUtils.waitForCondition(
    () => toolbar()?.hasAttribute("developer"),
    "A local page has the developer toolbar"
  );
  let button = name => toolbar().querySelector(`.zen-browser-toolbar-${name}`);

  let seen = new Set();
  for (let [name, panel] of [
    ["console", "console"],
    ["network", "network"],
    ["inspector", "elements"],
  ]) {
    button(name).click();
    await waitForDevTools(browser, name);
    Assert.equal(dockOf(browser).panel, panel, `${name} asks for its panel`);
    await TestUtils.waitForCondition(
      async () => !seen.has(await shownPanel(browser)),
      `${name} shows something else`
    );
    // Let it finish loading and drawing.
    let last;
    await TestUtils.waitForCondition(
      async () => {
        let now = await shownPanel(browser);
        let same = now === last;
        last = now;
        return same;
      },
      `${name} has settled`,
      700
    );
    seen.add(last);
  }
  button("inspector").click();
  await waitForDevToolsClosed(browser, "the same button again");

  button("portrait").click();
  let capture = document.getElementById("zen-browser-toolbar-capture");
  await BrowserTestUtils.waitForPopupEvent(capture, "shown");
  Assert.ok(true, "The page can be captured");
  capture.hidePopup();
  await BrowserTestUtils.waitForPopupEvent(capture, "hidden");

  let picture = async which => {
    let preview = TestUtils.topicObserved("screenshots-preview-ready");
    button("screenshot").click();
    let buttons = await TestUtils.waitForCondition(() => {
      let panel = browser
        .closest(".browserStack, .browserSidebarContainer")
        .querySelector(
          ".screenshotsPagePanel:not([hidden]) screenshots-buttons"
        );
      return (
        panel ||
        document.querySelector(
          ".screenshotsPagePanel:not([hidden]) screenshots-buttons"
        )
      );
    }, "Firefox's buttons are shown");
    buttons[which].click();
    await preview;
  };
  await picture("visibleButton");
  let { ScreenshotsUtils } = ChromeUtils.importESModule(
    "moz-src:///browser/components/screenshots/ScreenshotsUtils.sys.mjs"
  );
  let dialog = ScreenshotsUtils.getDialog(browser);
  let image = dialog._frame.contentDocument.querySelector(
    "screenshots-preview"
  ).previewImg;
  await image.decode();
  let page = placeholderOf(browser).getBoundingClientRect();
  Assert.equal(
    image.naturalWidth,
    Math.round(page.width * devicePixelRatio),
    "The screenshot is of the page"
  );
  await SimpleTest.promiseClipboardChange(
    () => true,
    () =>
      dialog._frame.contentDocument
        .querySelector("screenshots-preview")
        .copyButtonEl.click(),
    "image/png"
  );
  await TestUtils.waitForCondition(
    () => !ScreenshotsUtils.getDialog(browser),
    "Copying closes the preview"
  );
  await TestUtils.waitForCondition(
    () => !ScreenshotsUtils.browserToScreenshotsState.has(browser),
    "Firefox is done with that picture"
  );

  // The whole page, also below what is shown.
  let shown = page.height;
  await loadPage(browser, LONG_PAGE, "Blink long");
  await picture("fullpageButton");
  image = ScreenshotsUtils.getDialog(
    browser
  )._frame.contentDocument.querySelector("screenshots-preview").previewImg;
  await image.decode();
  Assert.greater(
    image.naturalHeight,
    shown * devicePixelRatio * 3,
    "The screenshot is of the whole page"
  );
  ScreenshotsUtils.closeDialogBox(browser);
  await loadPage(browser, MENU_PAGE);

  // The other engine, in the same tab.
  gZenEngineRouter.reopenIn(tab, "gecko");
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser !== browser && !tab.linkedBrowser.zenEngine,
    "The tab is a Firefox tab"
  );
  browser = tab.linkedBrowser;
  await TestUtils.waitForCondition(
    () => browser.currentURI.spec === MENU_PAGE && toolbar(),
    "It has the toolbar too"
  );
  Assert.equal(
    browser.closest(".browserStack").querySelectorAll(".zen-browser-toolbar")
      .length,
    1,
    "and only one"
  );
  gZenEngineRouter.reopenIn(tab, "blink");
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.zenEngine === "blink",
    "Back to Chromium"
  );
  browser = tab.linkedBrowser;
  await TestUtils.waitForCondition(
    () => toolbar()?.hasAttribute("developer"),
    "The toolbar is still there"
  );
  button("console").click();
  await waitForDevTools(browser, "after the change");
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});
