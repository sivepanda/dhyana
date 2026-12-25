/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Firefox arranges the tab menu after a list of its items, and leaves it alone
// if there is one that the list doesn't have.

const ALT_PREF = "browser.tabs.contextmenu.altstructure.enabled";

const menu = document.getElementById("tabContextMenu");

const idsIn = popup => [...popup.children].map(item => item.id);

async function openAndClose() {
  let shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  let event = new Event("");
  gBrowser.selectedTab.dispatchEvent(event);
  menu.openPopup(gBrowser.selectedTab, "end_after", 0, 0, true, false, event);
  await shown;
  let visible = [...menu.children]
    .filter(item => BrowserTestUtils.isVisible(item))
    .map(item => item.id);
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.hidePopup();
  await hidden;
  return visible;
}

/** Whether these are next to each other in this order. */
function assertRun(ids, run) {
  let start = ids.indexOf(run[0]);
  Assert.deepEqual(ids.slice(start, start + run.length), run, run.join(", "));
}

add_task(async function test_layouts() {
  let stop = TestUtils.listenForConsoleMessages();
  // Another test may have opened it.
  TabContextMenu._tabContextMenuArranged = false;

  let before = idsIn(menu).filter(id => /zen/i.test(id));
  Assert.greater(before.length, 5, "Zen has items in it");
  Assert.ok(!idsIn(menu).includes(""), "They all have an id");

  let editItems = [
    "context_zen-remove-essential",
    "context_zen-edit-separator",
    "context_zen-edit-tab-title",
    "context_zen-edit-tab-icon",
    "context_zenIntegrationsPill",
    "context_zen-pin-separator",
  ];

  let visible = await openAndClose();
  let classic = idsIn(menu);
  Assert.ok(visible.includes("context_zen-edit-tab-icon"), "Zen's are shown");
  Assert.deepEqual(
    classic.filter(id => before.includes(id)),
    before,
    "Zen's items are in Zen's order"
  );
  assertRun(classic, [
    "context_zenSplitTabs",
    "context_zenShareSplitView",
    "context_moveTabToSplitView",
  ]);
  assertRun(classic, [...editItems, "context_pinTab"]);
  Assert.equal(
    document.getElementById("moveTabOptionsMenu").firstElementChild.id,
    "context_zen-add-essential",
    "Essentials come first in the submenu"
  );

  // Firefox's other layout.
  await SpecialPowers.pushPrefEnv({ set: [[ALT_PREF, true]] });
  await openAndClose();
  let alternative = idsIn(menu);
  assertRun(alternative, ["context_openANewTab", "context_duplicateTab"]);
  Assert.ok(
    document
      .getElementById("closeTabOptions")
      .contains(document.getElementById("context_closeDuplicateTabs")),
    "This one was arranged too"
  );
  assertRun(alternative, editItems);
  Assert.deepEqual(
    [...before].sort(),
    alternative.filter(id => before.includes(id)).sort(),
    "None of Zen's items got lost"
  );

  await SpecialPowers.popPrefEnv();
  await openAndClose();
  Assert.deepEqual(idsIn(menu), classic, "And back");

  let errors = (await stop())
    .map(message => message.wrappedJSObject ?? message)
    .filter(({ level }) => level === "error")
    .map(({ arguments: args }) => args.map(String).join(" "));
  Assert.deepEqual(errors, [], "No errors");
});
