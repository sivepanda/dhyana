/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Link hints and the history keys of vim navigation, in a Blink tab. tests/find
// has the same for Gecko tabs.

const { labelsFor } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimHints.sys.mjs"
);

const PAGE = BLINK_BASE + "blink_hints.html";
let gOther;

add_setup(async function () {
  await setupBlink();
  gOther = startOtherSite();
  await SpecialPowers.pushPrefEnv({
    set: [["zen.find.vim-mode.intros-left", 0]],
  });
});

const isEditing = browser => !!browser.imeTarget;

async function withPage(task) {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(`${PAGE}#other=${gOther}`);
  await waitForTitle(tab.linkedBrowser, "hints");
  await settle();
  await task(tab.linkedBrowser);
  await removeTab(tab);
}

// eslint-disable-next-line mozilla/no-arbitrary-setTimeout
const settle = () => new Promise(resolve => setTimeout(resolve, 500));

async function scrollPage(browser) {
  EventUtils.synthesizeWheel(
    placeholderOf(browser),
    300,
    300,
    { deltaY: 40, deltaMode: WheelEvent.DOM_DELTA_PIXEL },
    window
  );
}

const SHORTCUT =
  AppConstants.platform === "macosx" ? { metaKey: true } : { altKey: true };
const key = (name, opts = {}) => EventUtils.synthesizeKey(name, opts, window);
const pill = () => document.querySelector(".zen-vim-overlay:not([leaving])");
const pending = () => pill()?.querySelector(".zen-vim-pending").textContent;

const waitForTitleOf = (browser, title) =>
  TestUtils.waitForCondition(
    () => browser.contentTitle === title,
    `The page says "${title}"`
  ).catch(e => {
    info(`Last: ${browser.contentTitle}`);
    throw e;
  });

async function startNavigation(browser) {
  browser.focus();
  if (!pill()) {
    key(";", SHORTCUT);
  }
  await TestUtils.waitForCondition(pill, "The pill shows up");
}

// What there is, in the order that the page's frames find it.
const THINGS = [
  "link",
  "button",
  "opens",
  "div",
  "field",
  "shadow",
  "near",
  "other",
];

/** Shows the hints and types the one for a thing. */
async function hit(name, letter = "f") {
  key(letter, { shiftKey: letter === "F" });
  Assert.equal(pending(), letter, "The pill says so");
  let label = labelsFor(THINGS.length)[THINGS.indexOf(name)];
  // Even before the page has answered.
  key(label);
}

/** The buttons in the frames, whichever comes first. */
async function hitFrames(browser) {
  let clicked = new Set();
  for (let name of ["near", "other"]) {
    let before = browser.contentTitle;
    await hit(name);
    await TestUtils.waitForCondition(
      () => browser.contentTitle !== before,
      "A button in a frame is clicked"
    );
    clicked.add(browser.contentTitle);
  }
  Assert.deepEqual([...clicked].sort(), ["near true", "other true"]);
}

add_task(function test_labels() {
  for (let count of [1, 8, 14, 15, 60, 300]) {
    let labels = labelsFor(count);
    Assert.equal(new Set(labels).size, count, "One for each");
    Assert.ok(
      labels.every(a => labels.every(b => a === b || !b.startsWith(a))),
      "None begins like another"
    );
  }
  Assert.equal(Math.max(...labelsFor(14).map(l => l.length)), 1);
  Assert.equal(Math.max(...labelsFor(196).map(l => l.length)), 2);
});

add_task(async function test_clicks() {
  await withPage(async browser => {
    await startNavigation(browser);
    for (let name of ["button", "div", "shadow"]) {
      await hit(name);
      await waitForTitleOf(browser, `${name} true true`);
    }
    await hitFrames(browser);
    Assert.ok(pill(), "Navigation is still on");
    await hit("field");
    await TestUtils.waitForCondition(
      () => isEditing(browser),
      "The field has the focus"
    );
    key("j");
    await waitForTitleOf(browser, "typed j");
    Assert.ok(!pill(), "And the letters");
  });
});

add_task(async function test_opens_window() {
  await withPage(async browser => {
    await startNavigation(browser);
    let opened = BrowserTestUtils.waitForEvent(
      gBrowser.tabContainer,
      "TabOpen"
    );
    await hit("opens");
    let { target: tab } = await opened;
    await waitForTitleOf(browser, "opened");
    BrowserTestUtils.removeTab(tab);
    await TestUtils.waitForCondition(pill, "Navigation is on");
    key("KEY_Escape");
  });
});

add_task(async function test_link() {
  await withPage(async browser => {
    await startNavigation(browser);
    let { selectedTab } = gBrowser;
    let opened = BrowserTestUtils.waitForEvent(
      gBrowser.tabContainer,
      "TabOpen"
    );
    await hit("link", "F");
    let { target: tab } = await opened;
    Assert.equal(gBrowser.selectedTab, selectedTab, "In the background");
    Assert.equal(
      tab.linkedBrowser.zenEngine ?? "",
      browser.zenEngine ?? "",
      "By the same engine"
    );
    Assert.equal(tab.userContextId, selectedTab.userContextId);
    BrowserTestUtils.removeTab(tab);

    let page = browser.currentURI.spec;
    await hit("link");
    await TestUtils.waitForCondition(
      () => browser.currentURI.query === "next",
      "The link opens here"
    );
    await TestUtils.waitForCondition(
      () => pill() && browser.contentTitle === "hints",
      "Navigation goes on"
    );
    await settle();
    key("H", { shiftKey: true });
    await TestUtils.waitForCondition(
      () => browser.currentURI.spec === page,
      "H goes back"
    );
    await settle();
    Assert.ok(pill(), "And on");
    key("L", { shiftKey: true });
    await TestUtils.waitForCondition(
      () => browser.currentURI.query === "next",
      "L goes forward"
    );
    await settle();
    Assert.ok(pill(), "And on");
    key("KEY_Escape");
  });
});

add_task(async function test_end() {
  await withPage(async browser => {
    await startNavigation(browser);
    let show = async () => {
      key("f");
      await settle();
      Assert.equal(pending(), "f", "The hints are there");
    };
    await show();
    key("KEY_Escape");
    Assert.equal(pending(), "", "Escape ends them");
    Assert.ok(pill(), "And only them");

    await show();
    key("z");
    key("KEY_Backspace");
    Assert.equal(pending(), "f", "Letters without a label do nothing");
    await scrollPage(browser);
    await TestUtils.waitForCondition(() => pending() === "", "Scrolling does");

    await startNavigation(browser);
    await show();
    gURLBar.focus();
    Assert.ok(!pill(), "So does the URL bar");
    Assert.equal(browser.contentTitle, "hints", "The page got none of it");
  });
});

add_task(async function test_zoomed() {
  await withPage(async browser => {
    FullZoom.enlarge(browser);
    FullZoom.enlarge(browser);
    await settle();
    await startNavigation(browser);
    await hit("button");
    await waitForTitleOf(browser, "button true true");
    await hitFrames(browser);
    key("f");
    await settle();
    await maybeSaveFrame(browser, "vim-hints");
    key("KEY_Escape");
    key("KEY_Escape");
    Assert.ok(!pill(), "First the hints end, then navigation");
    FullZoom.reset(browser);
    await settle();
  });
});
