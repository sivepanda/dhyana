/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The page context menu of a Blink tab: CEF raises it, Gecko shows its own
// menupopup (ZenEngineContextMenu) and answers with a command or "cancel".

const { engineContextMenuPopup } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
);

const MENU_PAGE = BLINK_BASE + "blink_menu.html";
const LINK = { x: 40, y: 60 };
const FIELD = { x: 40, y: 170 };

function menuPopup() {
  return engineContextMenuPopup(window);
}

async function waitForMenu(what) {
  await TestUtils.waitForCondition(
    () => menuPopup()?.state === "open",
    `The engine context menu opened (${what})`,
    100,
    150
  );
  return menuPopup();
}

async function waitForMenuClosed() {
  await TestUtils.waitForCondition(
    () => menuPopup()?.state === "closed",
    "The engine context menu closed"
  );
}

/** Right-clicks the page at a point (CSS px of the tab). */
async function rightClick(browser, { x, y }, what) {
  EventUtils.synthesizeMouse(placeholderOf(browser), x, y, { button: 2 }, window);
  return waitForMenu(what);
}

/** ids (without the prefix) of the visible, enabled items. */
function shownItems(popup) {
  return [...popup.children]
    .filter(c => c.localName === "menuitem" && !c.hidden)
    .map(c => c.id.replace("zen-engine-context-", "") + (c.disabled ? "(off)" : ""));
}

function item(popup, id) {
  let node = popup.querySelector(`#zen-engine-context-${id}`);
  Assert.ok(node, `The menu has ${id}`);
  return node;
}

async function choose(popup, id) {
  let closed = waitForMenuClosed();
  popup.activateItem(item(popup, id));
  await closed;
}

/** Records the element's answers to the engine. */
function recordAnswers(browser) {
  let answers = [];
  let original = browser.contextMenuCommand;
  browser.contextMenuCommand = function (...args) {
    answers.push(args);
    return original.apply(this, args);
  };
  registerCleanupFunction(() => delete browser.contextMenuCommand);
  return answers;
}

async function chooseAndWaitForTab(popup, id) {
  let opened = BrowserTestUtils.waitForEvent(gBrowser.tabContainer, "TabOpen");
  await choose(popup, id);
  return (await opened).target;
}

add_task(async function test_blink_context_menu() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  let tab = await openBlinkTab(MENU_PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, MENU_PAGE, "Blink menu");
  let answers = recordAnswers(browser);
  let linkURL = BLINK_BASE + "blink_page2.html";
  const PAGE = { x: 400, y: 300 };

  info("A link: navigation and link items, Copy Link copies the URL");
  let popup = await rightClick(browser, LINK, "link");
  let items = shownItems(popup);
  info(`link menu: ${items.join(", ")}`);
  for (let id of ["open-link", "open-link-gecko", "copy-link", "reload", "reopen-gecko"]) {
    Assert.ok(items.includes(id), `The link menu has ${id}`);
  }
  Assert.equal(item(popup, "copy-link").label, "Copy Link", "Items are labelled when shown");
  Assert.ok(items.includes("back(off)"), "Back is disabled on a first page");
  for (let id of ["cut", "paste", "undo", "open-image", "view-source"]) {
    Assert.ok(!items.some(i => i.startsWith(id)), `The link menu has no ${id}`);
  }
  await SimpleTest.promiseClipboardChange(linkURL, () =>
    popup.activateItem(item(popup, "copy-link"))
  );
  await waitForMenuClosed();
  Assert.deepEqual(answers.at(-1).slice(1, 2), ["cancel"], "Copy Link answers cancel");

  info("Open Link in New Tab opens a Blink tab");
  popup = await rightClick(browser, LINK, "link again");
  let newTab = await chooseAndWaitForTab(popup, "open-link");
  Assert.equal(newTab.linkedBrowser.zenEngine, "blink", "The link opened in Blink");
  await TestUtils.waitForCondition(
    () => newTab.linkedBrowser.currentURI?.spec === linkURL,
    "The new tab loads the link"
  );
  await removeTab(newTab);
  gBrowser.selectedTab = tab;

  info("Open Link in New Gecko Tab opens a Gecko tab");
  popup = await rightClick(browser, LINK, "link, Gecko");
  newTab = await chooseAndWaitForTab(popup, "open-link-gecko");
  Assert.equal(newTab.linkedBrowser.localName, "browser", "The link opened in Gecko");
  await TestUtils.waitForCondition(
    () => newTab.linkedBrowser.currentURI?.spec === linkURL,
    "The Gecko tab loads the link"
  );
  await removeTab(newTab);
  gBrowser.selectedTab = tab;

  info("Escape closes the menu and answers cancel by itself");
  popup = await rightClick(browser, PAGE, "page");
  items = shownItems(popup);
  Assert.ok(!items.includes("copy-link"), "No link items on the page");
  Assert.ok(items.includes("view-source"), "View Page Source on the page");
  let before = answers.length;
  let closed = waitForMenuClosed();
  EventUtils.synthesizeKey("KEY_Escape", {}, window);
  await closed;
  await TestUtils.waitForCondition(
    () => answers.length > before,
    "Escape answered the menu"
  );
  Assert.equal(answers.at(-1)[1], "cancel", "Escape answers cancel");
  Assert.equal(answers.length, before + 1, "Exactly one answer");

  info("The engine dropping the menu (a reload) hides it, unanswered");
  popup = await rightClick(browser, PAGE, "before reload");
  before = answers.length;
  closed = waitForMenuClosed();
  browser.reload();
  await closed;
  await waitForPage(browser, MENU_PAGE, "Blink menu");
  Assert.equal(answers.length, before, "No answer to a menu the engine dropped");

  info("An input: edit items; Select All then Copy run in the page");
  EventUtils.synthesizeMouse(placeholderOf(browser), FIELD.x, FIELD.y, {}, window);
  EventUtils.sendString("hello", window);
  await TestUtils.waitForCondition(
    () => browser.contentTitle === "typed:hello",
    "Typed into the input"
  );
  popup = await rightClick(browser, FIELD, "input");
  items = shownItems(popup);
  info(`input menu: ${items.join(", ")}`);
  for (let id of ["cut", "copy", "paste", "select-all"]) {
    Assert.ok(items.some(i => i.startsWith(id)), `The input menu has ${id}`);
  }
  Assert.ok(!items.includes("open-link"), "No link items in the input");
  await choose(popup, "select-all");

  popup = await rightClick(browser, FIELD, "input, all selected");
  Assert.ok(shownItems(popup).includes("copy"), "Copy is enabled with a selection");
  await choose(popup, "copy");
  await TestUtils.waitForCondition(
    () => browser.contentTitle === "copied:hello",
    "Copy copied the whole input in the page"
  );

  info("Typing still reaches the input after the menu closed");
  EventUtils.sendString("x", window);
  await TestUtils.waitForCondition(
    () => browser.contentTitle === "typed:x",
    "Typing replaced the selection"
  );

  info("The menu key and Shift+F10 raise the menu from the keyboard");
  EventUtils.synthesizeKey("KEY_ContextMenu", {}, window);
  await waitForMenu("menu key");
  closed = waitForMenuClosed();
  EventUtils.synthesizeKey("KEY_Escape", {}, window);
  await closed;
  EventUtils.synthesizeKey("KEY_F10", { shiftKey: true }, window);
  await waitForMenu("Shift+F10");
  closed = waitForMenuClosed();
  EventUtils.synthesizeKey("KEY_Escape", {}, window);
  await closed;

  info("View Page Source opens the page's source in a new tab");
  popup = await rightClick(browser, PAGE, "page, source");
  newTab = await chooseAndWaitForTab(popup, "view-source");
  Assert.equal(newTab.linkedBrowser.localName, "browser", "The source shows in Gecko");
  await TestUtils.waitForCondition(
    () => newTab.linkedBrowser.currentURI?.spec === "view-source:" + MENU_PAGE,
    "The new tab shows the source"
  );
  await removeTab(newTab);
  gBrowser.selectedTab = tab;

  info("Reopen in Gecko moves the tab out of Blink");
  popup = await rightClick(browser, PAGE, "page, reopen");
  await choose(popup, "reopen-gecko");
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.localName === "browser",
    "The tab is a Gecko tab now"
  );
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.currentURI?.spec === MENU_PAGE,
    "The Gecko tab loads the page"
  );

  await removeTab(tab);
});
