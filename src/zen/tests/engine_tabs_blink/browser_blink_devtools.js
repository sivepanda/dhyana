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
