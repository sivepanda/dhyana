/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Link hints and the history keys of vim navigation, in Gecko tabs.
// browser_blink_vim_hints.js has the same for Blink tabs.

const { labelsFor } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimHints.sys.mjs"
);

const PAGE = "https://example.com/browser/zen/tests/find/hints_page.html";
const OTHER = "https://example.org/browser/zen/tests/find/";

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["zen.find.vim-mode.intros-left", 0],
      ["test.wait300msAfterTabSwitch", true],
    ],
  });
});

const isEditing = () =>
  window.windowUtils.IMEStatus === Ci.nsIDOMWindowUtils.IME_STATUS_ENABLED;

const withPage = task =>
  BrowserTestUtils.withNewTab(`${PAGE}#other=${OTHER}`, async browser => {
    await SimpleTest.promiseFocus(browser);
    await task(browser);
  });

// eslint-disable-next-line mozilla/no-arbitrary-setTimeout
const settle = () => new Promise(resolve => setTimeout(resolve, 500));

const scrollPage = browser =>
  SpecialPowers.spawn(browser, [], () => content.scrollBy(0, 40));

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

/** The labels as drawn: [text, left, top, isShown]. */
const drawn = browser =>
  SpecialPowers.spawn(browser, [], () => {
    let host = [...content.document.documentElement.children].at(-1);
    if (host.localName !== "div") {
      return [];
    }
    return [...host.openOrClosedShadowRoot.children].map(node => {
      let { left, top, width } = node.getBoundingClientRect();
      let style = content.getComputedStyle(node);
      return {
        text: node.textContent,
        left,
        top,
        isShown: width > 5,
        spacing: style.letterSpacing,
      };
    });
  });

add_task(async function test_labels_drawn() {
  await withPage(async browser => {
    await startNavigation(browser);
    key("f");
    await TestUtils.waitForCondition(
      async () => (await drawn(browser)).length === 6,
      "A label on all that can be clicked, and on nothing else"
    );
    let labels = await drawn(browser);
    Assert.deepEqual(
      labels.map(({ text }) => text.toLowerCase()),
      labelsFor(THINGS.length).slice(0, 6)
    );
    for (let { left, top, isShown, spacing } of labels) {
      Assert.ok(isShown, "The page's rules don't count");
      Assert.equal(spacing, "normal");
      Assert.ok(left >= 17 && left <= 20 && top < 300, `At ${left}, ${top}`);
    }
    key("KEY_Escape");
    await TestUtils.waitForCondition(
      async () => !(await drawn(browser)).length,
      "Gone"
    );
  });
});

add_task(async function test_two_letters_and_dialog() {
  let url =
    "https://example.com/document-builder.sjs?html=" +
    encodeURIComponent(`<title>many</title><style>a{float:left;width:40px}</style>
      <dialog id=d></dialog>${"<a href='#x'>link</a>".repeat(20)}
      <script>let i=0;for(let a of document.links){let n=i++;a.onclick=e=>{
      document.title="link "+n;e.preventDefault()}}
      for(let a of [...document.links].slice(0,18))d.append(a);d.showModal();
      d.style.cssText="width:400px"</script>`);
  await BrowserTestUtils.withNewTab(url, async browser => {
    await SimpleTest.promiseFocus(browser);
    await startNavigation(browser);
    key("f");
    await TestUtils.waitForCondition(
      async () => (await drawn(browser)).length === 18,
      "Only what the dialog lets through"
    );
    let labels = labelsFor(18);
    let index = labels.findIndex(label => label.length === 2);
    let [first, second] = labels[index];
    key(first);
    Assert.equal(pending(), `f ${first.toUpperCase()}`);
    await TestUtils.waitForCondition(
      async () =>
        (await drawn(browser)).filter(({ isShown }) => isShown).length ===
        labels.filter(label => label.startsWith(first)).length,
      "The others go"
    );
    key("KEY_Backspace");
    await TestUtils.waitForCondition(
      async () => (await drawn(browser)).every(({ isShown }) => isShown),
      "Backspace brings them back"
    );
    key(first);
    key(second);
    await waitForTitleOf(browser, `link ${index}`);
    key("KEY_Escape");
  });
});
