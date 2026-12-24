/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* import-globals-from head_extensions_toolbar.js */

// The extensions section of the toolbar, with real add-ons in Gecko tabs and
// made-up Chrome extensions in tabs of the mock engine.

Services.scriptloader.loadSubScript(
  getRootDirectory(gTestPath) + "head_extensions_toolbar.js",
  this
);

const ONE = "toolbar-one@example.com";
const TWO = "toolbar-two@example.com";
const THREE = "toolbar-three@example.com";

let chrome;
let addons;

add_setup(async function () {
  chrome = await setupExtensionsToolbar();
  addons = [
    await loadAddon(ONE, "One"),
    await loadAddon(TWO, "Two"),
    await loadAddon(THREE, "Three", { popup: false }),
  ];
  chrome.add(CHROME_ONE, "Chrome One");
  chrome.add(CHROME_TWO, "Chrome Two");
});

registerCleanupFunction(closeExtensionsPanel);

function reset() {
  gZenExtensionsToolbar.resetForTesting();
  return section().settled();
}

add_task(async function test_empty() {
  await reset();
  Assert.deepEqual(shownInSection(), [], "Nothing is there at first");
  Assert.ok(
    BrowserTestUtils.isVisible(section().button),
    "But the section's button is"
  );
  let panel = await openExtensionsPanel();
  Assert.ok(
    panel.querySelector("[data-l10n-id=zen-extensions-hint]"),
    "The panel says how to begin"
  );
  Assert.ok(panelRow("gecko", ONE), "It has the add-ons");
  Assert.ok(
    panelRow("blink", CHROME_ONE).closest("[dim]"),
    "And the Chrome extensions, dimmed in a Gecko tab"
  );
  await closeExtensionsPanel();
});

add_task(async function test_follows_the_engine() {
  await reset();
  gZenExtensionsToolbar.place("gecko", ONE);
  gZenExtensionsToolbar.place("blink", CHROME_ONE);
  gZenExtensionsToolbar.place("gecko", TWO);
  gZenExtensionsToolbar.place("blink", CHROME_TWO);
  gZenExtensionsToolbar.group(TWO, CHROME_TWO);
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`gecko:${ONE}`, `gecko:${TWO}`],
    "A Gecko tab has the add-ons"
  );
  Assert.deepEqual(
    CustomizableUI.getWidgetIdsInArea("zen-extensions-section"),
    [ONE, TWO].map(id => gZenExtensionsToolbar.widgetIdOf(id)),
    "CustomizableUI has them in the same order"
  );

  let geckoTab = gBrowser.selectedTab;
  let tab = await openMockTab();
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`blink:${CHROME_ONE}`, `blink:${CHROME_TWO}`],
    "The other engine's tab has the Chrome extensions"
  );
  let order = gZenExtensionsToolbar.entries.map(e => e.gecko ?? e.blink);
  Assert.deepEqual(order, [ONE, CHROME_ONE, TWO], "The group is one entry");

  chrome.get(CHROME_ONE).action = {
    title: "Changed",
    badge: "7",
    badgeColor: 0xff112233,
    enabled: false,
  };
  section().buttonsChanged(tab.linkedBrowser);
  let button = tileButton("blink", CHROME_ONE);
  Assert.equal(button.getAttribute("badge"), "7", "It has the badge");
  Assert.equal(button.getAttribute("tooltiptext"), "Changed", "And the title");
  Assert.ok(button.disabled, "And the state");

  EventUtils.synthesizeMouseAtCenter(tileButton("blink", CHROME_TWO), {});
  Assert.equal(chrome.runs.length, 1, "A click runs the extension");
  Assert.equal(chrome.runs[0].id, CHROME_TWO, "The right one");
  Assert.equal(
    chrome.runs[0].anchor,
    tileButton("blink", CHROME_TWO),
    "Its popup has the tile as anchor"
  );

  gBrowser.selectedTab = geckoTab;
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`gecko:${ONE}`, `gecko:${TWO}`],
    "Back to the add-ons"
  );

  gZenEngineRouter.reopenIn(tab, "gecko");
  gBrowser.selectedTab = tab;
  gZenEngineRouter.reopenIn(tab, "mock");
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`blink:${CHROME_ONE}`, `blink:${CHROME_TWO}`],
    "Reopening the tab in the other engine changes them too"
  );
  await removeTab(tab);
});

add_task(async function test_only_a_chrome_extension() {
  await reset();
  gZenExtensionsToolbar.place("blink", CHROME_ONE);
  let tab = await openMockTab();
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`blink:${CHROME_ONE}`],
    "A Chrome extension can be the first tile"
  );
  await removeTab(tab);
});

add_task(async function test_motion() {
  await SpecialPowers.pushPrefEnv({ set: [["ui.prefersReducedMotion", 0]] });
  await reset();
  gZenExtensionsToolbar.place("gecko", ONE);
  gZenExtensionsToolbar.place("blink", CHROME_ONE);
  await section().settled();
  let gecko = tileOf("gecko", ONE);
  let geckoTab = gBrowser.selectedTab;
  let tab = await openMockTab();
  let same = await openMockTab(MOCK_URL_2, { select: false });
  await section().settled();

  gBrowser.selectedTab = geckoTab;
  Assert.greater(
    gecko.getAnimations().length,
    0,
    "The add-on comes in with a motion"
  );
  // In the middle of it, the other way again, and again.
  gBrowser.selectedTab = tab;
  gBrowser.selectedTab = geckoTab;
  gBrowser.selectedTab = tab;
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`blink:${CHROME_ONE}`],
    "Interrupting it ends in the right place"
  );
  Assert.ok(BrowserTestUtils.isHidden(gecko), "Nothing is left behind");
  Assert.equal(
    gecko.style.insetInlineStart + gecko.style.width,
    "",
    "Nor any style"
  );

  gBrowser.selectedTab = same;
  Assert.equal(
    section()
      .tiles.getAnimations({ subtree: true })
      .filter(a => !(a instanceof CSSTransition)).length,
    0,
    "Nothing moves between two tabs of one engine"
  );

  await SpecialPowers.pushPrefEnv({ set: [["ui.prefersReducedMotion", 1]] });
  gBrowser.selectedTab = geckoTab;
  Assert.equal(gecko.getAnimations().length, 0, "Nor if the user wants none");
  Assert.deepEqual(shownInSection(), [`gecko:${ONE}`], "But it is right");
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  await removeTab(tab);
  await removeTab(same);
});

add_task(async function test_popup_of_an_addon() {
  await reset();
  gZenExtensionsToolbar.place("gecko", ONE);
  await section().settled();
  let button = tileButton("gecko", ONE);
  let shown = BrowserTestUtils.waitForEvent(document, "popupshown", true);
  EventUtils.synthesizeMouseAtCenter(button, {});
  let { target: popup } = await shown;
  Assert.ok(
    button.contains(popup.anchorNode) || popup.anchorNode === button,
    "The popup points at the tile"
  );
  let hidden = BrowserTestUtils.waitForPopupEvent(popup, "hidden");
  popup.hidePopup();
  await hidden;
});

add_task(async function test_panel_pins() {
  await reset();
  await openExtensionsPanel();
  let pin = () => panelRow("gecko", TWO).querySelector(".zen-extensions-pin");
  pin().click();
  await section().settled();
  Assert.deepEqual(shownInSection(), [`gecko:${TWO}`], "It is in the toolbar");
  Assert.equal(pin().getAttribute("aria-pressed"), "true", "The pin says so");
  pin().click();
  await section().settled();
  Assert.deepEqual(shownInSection(), [], "And out of it again");
  Assert.equal(
    CustomizableUI.getPlacementOfWidget(gZenExtensionsToolbar.widgetIdOf(TWO))
      .area,
    CustomizableUI.AREA_ADDONS,
    "Back in the site panel"
  );
  await closeExtensionsPanel();
});

add_task(async function test_menus() {
  await reset();
  for (let id of [ONE, TWO, THREE]) {
    gZenExtensionsToolbar.place("gecko", id);
  }
  await section().settled();

  let menu = await openMenu(tileButton("gecko", TWO), "toolbar-context-menu");
  Assert.ok(
    BrowserTestUtils.isHidden(
      document.getElementById("toolbar-context-pin-to-toolbar")
    ),
    "Firefox's own item makes room for ours"
  );
  Assert.ok(
    BrowserTestUtils.isVisible(
      document.getElementById("toolbar-context-manage-extension")
    ),
    "Those about the add-on are there"
  );
  await choose(menu, menuItem(menu, "zen-extensions-menu-move-back"));
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [TWO, ONE, THREE].map(id => `gecko:${id}`),
    "It moved"
  );

  menu = await openMenu(tileButton("gecko", TWO), "toolbar-context-menu");
  let choices = menuItem(menu, "zen-extensions-menu-group").menupopup.children;
  Assert.deepEqual(
    [...choices].map(item => item.label),
    ["Chrome One", "Chrome Two"],
    "One can group it with the Chrome extensions"
  );
  await choose(menu, choices[1]);
  Assert.equal(
    gZenExtensionsToolbar.entryOf("gecko", TWO).blink,
    CHROME_TWO,
    "They are a group"
  );

  menu = await openMenu(tileButton("gecko", TWO), "toolbar-context-menu");
  Assert.ok(!menuItem(menu, "zen-extensions-menu-group"), "Only one at a time");
  await choose(menu, menuItem(menu, "zen-extensions-menu-ungroup"));
  Assert.ok(gZenExtensionsToolbar.isPlaced("blink", CHROME_TWO), "Both stay");
  Assert.ok(!gZenExtensionsToolbar.entryOf("gecko", TWO).blink, "Apart");

  menu = await openMenu(tileButton("gecko", TWO), "toolbar-context-menu");
  await choose(menu, menuItem(menu, "zen-extensions-menu-remove"));
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [ONE, THREE].map(id => `gecko:${id}`),
    "It is gone"
  );
  let undo = await TestUtils.waitForCondition(
    () => document.getElementById("zen-extensions-undo-button"),
    "One can take that back"
  );
  undo.doCommand();
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [TWO, ONE, THREE].map(id => `gecko:${id}`),
    "It is where it was"
  );
  await TestUtils.waitForCondition(
    () =>
      !document.querySelector(
        "#toolbar-context-menu [data-l10n-id^=zen-extensions-menu]"
      ),
    "Our items leave Firefox's menu"
  );

  let tab = await openMockTab();
  await section().settled();
  menu = await openMenu(tileButton("blink", CHROME_TWO), "zen-extension-menu");
  Assert.ok(menuItem(menu, "zen-extensions-menu-manage"), "It has a menu too");
  await choose(menu, menuItem(menu, "zen-extensions-menu-remove"));
  await section().settled();
  Assert.deepEqual(shownInSection(), [], "Removed from there as well");
  await removeTab(tab);
});

add_task(async function test_known_pairs_and_names() {
  await reset();
  const KNOWN = "eimadpbcbfnmbkopoojfekhnkhdbieeh";
  gZenExtensionsToolbar.place("gecko", ONE);
  let dark = await loadAddon("addon@darkreader.org", "Dark Reader");
  gZenExtensionsToolbar.place("gecko", "addon@darkreader.org");
  chrome.add(KNOWN, "Dark Reader");
  let entry = () => gZenExtensionsToolbar.entryOf("blink", KNOWN);
  Assert.equal(
    entry()?.gecko,
    "addon@darkreader.org",
    "A known pair is joined"
  );
  Assert.ok(entry().placed, "Where the one was");

  gZenExtensionsToolbar.ungroup("blink", KNOWN);
  chrome.changed();
  Assert.ok(!entry().gecko, "Not again once the user has ungrouped them");
  chrome.remove(KNOWN);
  await dark.unload();

  chrome.add(CHROME_THREE, "Two");
  Assert.ok(
    !gZenExtensionsToolbar.entryOf("blink", CHROME_THREE),
    "The same name alone joins nothing"
  );
  await openExtensionsPanel();
  let suggestion = document.querySelector(".zen-extensions-suggestion");
  Assert.equal(suggestion.dataset.gecko, TWO, "But the panel asks");
  suggestion.querySelector("[data-action=group]").click();
  Assert.equal(
    gZenExtensionsToolbar.entryOf("gecko", TWO).blink,
    CHROME_THREE,
    "And the user decides"
  );
  gZenExtensionsToolbar.ungroup("gecko", TWO);
  await section().settled();
  Assert.ok(
    !document.querySelector(".zen-extensions-suggestion"),
    "It doesn't ask again"
  );
  await closeExtensionsPanel();
  chrome.remove(CHROME_THREE);
});

add_task(async function test_file_and_reinstall() {
  await reset();
  for (let id of [ONE, TWO, THREE]) {
    gZenExtensionsToolbar.place("gecko", id);
  }
  gZenExtensionsToolbar.group(TWO, CHROME_TWO);
  await gZenExtensionsToolbar.flush();
  let stored = await IOUtils.readJSON(
    PathUtils.join(PathUtils.profileDir, "zen-extensions-toolbar.json")
  );
  Assert.deepEqual(
    stored.entries,
    [
      { gecko: ONE, blink: null, placed: true },
      { gecko: TWO, blink: CHROME_TWO, placed: true },
      { gecko: THREE, blink: null, placed: true },
    ],
    "The file has the entries"
  );

  await addons[1].unload();
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`gecko:${ONE}`, `gecko:${THREE}`],
    "An add-on that is gone has no tile"
  );
  addons[1] = await loadAddon(TWO, "Two");
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [ONE, TWO, THREE].map(id => `gecko:${id}`),
    "It finds its place when it comes back"
  );
  Assert.equal(
    gZenExtensionsToolbar.entryOf("gecko", TWO).blink,
    CHROME_TWO,
    "And its group"
  );
});

add_task(async function test_pinned_before_the_section() {
  await reset();
  CustomizableUI.addWidgetToArea(
    gZenExtensionsToolbar.widgetIdOf(ONE),
    CustomizableUI.AREA_NAVBAR
  );
  await section().settled();
  Assert.deepEqual(shownInSection(), [], "The add-on is next to the section");
  gZenExtensionsToolbar.adoptPinned();
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`gecko:${ONE}`],
    "An add-on pinned in an older version moves into the section"
  );
  Assert.ok(gZenExtensionsToolbar.isPlaced("gecko", ONE), "And is an entry");
});

add_task(async function test_customize_mode() {
  await reset();
  gZenExtensionsToolbar.place("gecko", ONE);
  gZenExtensionsToolbar.place("blink", CHROME_ONE);
  await section().settled();
  let ready = BrowserTestUtils.waitForEvent(gNavToolbox, "customizationready");
  gCustomizeMode.enter();
  await ready;
  Assert.equal(
    document.querySelectorAll("#zen-extensions-tiles [data-chrome-id]").length,
    0,
    "Customize mode has no tiles it can't handle"
  );
  let done = BrowserTestUtils.waitForEvent(gNavToolbox, "aftercustomization");
  gCustomizeMode.exit();
  await done;
  await section().settled();
  Assert.deepEqual(shownInSection(), [`gecko:${ONE}`], "All is as before");
  Assert.ok(
    gZenExtensionsToolbar.isPlaced("blink", CHROME_ONE),
    "The Chrome extension kept its place"
  );
});

add_task(async function test_second_window() {
  await reset();
  gZenExtensionsToolbar.place("gecko", ONE);
  let win = await BrowserTestUtils.openNewBrowserWindow();
  let there = await TestUtils.waitForCondition(
    () => win.gZenExtensionsSection,
    "Another window has the section"
  );
  gZenExtensionsToolbar.place("gecko", TWO, gZenExtensionsToolbar.entries[0]);
  await there.settled();
  Assert.deepEqual(
    there.visibleItems.map(item => item.id),
    [TWO, ONE],
    "With the same tiles"
  );
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_end() {
  for (let addon of addons) {
    await addon.unload();
  }
  await section().settled();
  Assert.deepEqual(shownInSection(), [], "No add-on, no tile");
});
