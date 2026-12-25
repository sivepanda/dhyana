/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { menuOutline } = ChromeUtils.importESModule(
  "chrome://browser/content/zen-components/ZenNewTabMenu.mjs",
  { global: "current" }
);

function newTabButton() {
  return gZenWorkspaces.activeWorkspaceStrip.querySelector(
    "#tabs-newtab-button"
  );
}

async function openMenu() {
  EventUtils.synthesizeMouseAtCenter(newTabButton(), {
    type: "contextmenu",
    button: 2,
  });
  const menu = gZenUIManager.newTabMenu.element;
  ok(menu, "A right click on New Tab opens the menu");
  return menu;
}

async function waitForClose() {
  await TestUtils.waitForCondition(
    () => !document.getElementById("zen-newtab-menu"),
    "The menu is gone"
  );
}

add_task(async function test_outline() {
  const shape = {
    rowWidth: 240,
    rowHeight: 36,
    menuWidth: 150,
    menuHeight: 120,
    radius: 8,
  };
  const context = document
    .createElementNS("http://www.w3.org/1999/xhtml", "canvas")
    .getContext("2d");
  const inside = (options, x, y) =>
    context.isPointInPath(
      new Path2D(menuOutline({ ...shape, ...options })),
      x,
      y
    );

  ok(inside({}, 230, 18), "The row is as wide as before");
  ok(inside({}, 75, 150), "The menu hangs below its start");
  ok(!inside({}, 200, 100), "There is nothing beside the menu");
  ok(inside({}, 152, 38), "Row and menu are joined by a round inner corner");
  ok(!inside({}, 163, 49), "which ends where the menu's side begins");
  ok(!inside({ menuHeight: 0 }, 75, 40), "Closed, it is just the row");
  ok(inside({ up: true }, 75, -60), "It can open upwards");
  ok(!inside({ up: true }, 75, 60), "and is then not below");
  ok(inside({ mirrored: true }, 200, 100), "It is mirrored for right-to-left");
  ok(!inside({ mirrored: true }, 20, 100), "with the gap on the other side");

  const collapsed = { rowWidth: 40, menuWidth: 160 };
  ok(inside(collapsed, 120, 100), "In a collapsed sidebar the menu is wider");
  ok(!inside(collapsed, 120, 18), "than the row above it");
});

add_task(async function test_keyboard_and_others() {
  let menu = await openMenu();
  ok(newTabButton().hasAttribute("open"), "The button looks pressed");
  is(
    document.getElementById("new-tab-button-popup")?.state ?? "closed",
    "closed",
    "Firefox's own menu stays closed"
  );
  EventUtils.synthesizeKey("KEY_ArrowDown");
  ok(
    document.activeElement.classList.contains("zen-newtab-menu-row"),
    "The first item is New Tab"
  );
  EventUtils.synthesizeKey("KEY_ArrowDown");
  ok(document.activeElement.classList.contains("private"), "then Private");
  const containers = ContextualIdentityService.getPublicIdentities();
  for (const { userContextId } of containers) {
    EventUtils.synthesizeKey("KEY_ArrowDown");
    is(
      document.activeElement.dataset.usercontextid,
      String(userContextId),
      "then the containers"
    );
  }
  EventUtils.synthesizeKey("KEY_ArrowDown");
  const others = document.activeElement;
  ok(others.classList.contains("others"), "then Others");
  is(others.getAttribute("aria-expanded"), "false", "which is folded");

  const list = menu.querySelector(".zen-newtab-menu-list");
  EventUtils.synthesizeKey("KEY_Enter");
  is(others.getAttribute("aria-expanded"), "true", "Enter unfolds it");
  ok(!list.hidden, "Its items are there");
  ok(gZenUIManager.newTabMenu.isOpen, "and the menu stays open");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  ok(list.contains(document.activeElement), "The arrows go into it");
  EventUtils.synthesizeKey("KEY_Escape");
  ok(!gZenUIManager.newTabMenu.isOpen, "Escape closes the menu");
  await waitForClose();
  ok(!newTabButton().hasAttribute("open"), "The button is back to normal");
  ok(
    !document.documentElement.hasAttribute("zen-newtab-menu-open"),
    "and so is the sidebar"
  );
});

add_task(async function test_containers() {
  const space = gZenWorkspaces.getActiveWorkspaceFromCache();
  const [{ userContextId }] = ContextualIdentityService.getPublicIdentities();
  const itemFor = (menu, id) =>
    menu.querySelector(`.container[data-usercontextid="${id}"]`);

  let menu = await openMenu();
  const item = itemFor(menu, userContextId);
  await TestUtils.waitForCondition(() => item.textContent, "It has its name");
  is(
    item.textContent,
    ContextualIdentityService.getUserContextLabel(userContextId)
  );
  ok(BrowserTestUtils.isVisible(item), "Containers show without unfolding");
  ok(!itemFor(menu, 0), "New Tab is the one without a container");
  let opened = BrowserTestUtils.waitForEvent(window, "TabOpen");
  item.click();
  let { target: tab } = await opened;
  is(tab.userContextId, userContextId, "The new tab is in the container");
  BrowserTestUtils.removeTab(tab);
  await waitForClose();

  const before = space.containerTabId;
  space.containerTabId = userContextId;
  try {
    menu = await openMenu();
    opened = BrowserTestUtils.waitForEvent(window, "TabOpen");
    itemFor(menu, 0).click();
    ({ target: tab } = await opened);
    is(tab.userContextId, 0, "In a space with one, a tab without can be had");
    BrowserTestUtils.removeTab(tab);
  } finally {
    space.containerTabId = before;
  }
  await waitForClose();
});

add_task(async function test_click_outside_and_reopen() {
  await openMenu();
  EventUtils.synthesizeMouseAtCenter(gBrowser.selectedBrowser, {});
  ok(!gZenUIManager.newTabMenu.isOpen, "A click elsewhere closes it");
  await openMenu();
  is(
    document.querySelectorAll("#zen-newtab-menu:not([closing])").length,
    1,
    "It can be opened again while the last one still closes"
  );
  gZenUIManager.newTabMenu.close({ instantly: true });
  await waitForClose();
});

add_task(async function test_private_window() {
  const menu = await openMenu();
  const opened = BrowserTestUtils.waitForNewWindow();
  menu.querySelector(".private").click();
  const win = await opened;
  ok(PrivateBrowsingUtils.isWindowPrivate(win), "Private opens such a window");
  ok(!gZenUIManager.newTabMenu.isOpen, "and closes the menu");
  await BrowserTestUtils.closeWindow(win);
  await waitForClose();
});
