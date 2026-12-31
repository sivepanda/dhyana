/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Vim navigation: a link's address, the first field, what is on the clipboard
// and websites without it, in a Blink tab. tests/find has the same for Gecko
// tabs.

const { labelsFor } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimHints.sys.mjs"
);
const { gZenVimSites } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimSites.sys.mjs"
);

const PAGE = BLINK_BASE + "blink_hints.html";

add_setup(async function () {
  await setupBlink();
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
  let tab = await openBlinkTab(PAGE);
  await waitForTitle(tab.linkedBrowser, "hints");
  await settle();
  await task(tab.linkedBrowser);
  await removeTab(tab);
}

// eslint-disable-next-line mozilla/no-arbitrary-setTimeout
const settle = () => new Promise(resolve => setTimeout(resolve, 500));

const SHORTCUT =
  AppConstants.platform === "macosx" ? { metaKey: true } : { altKey: true };
const key = (name, opts = {}) => EventUtils.synthesizeKey(name, opts, window);
const pill = () => document.querySelector(".zen-vim-overlay:not([leaving])");
const pending = () => pill()?.querySelector(".zen-vim-pending").textContent;

const toast = id =>
  [...document.getElementById("zen-toast-container").children].find(
    ({ _messageId }) => _messageId === id
  );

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

const copy = text =>
  SimpleTest.promiseClipboardChange(text, () =>
    Cc["@mozilla.org/widget/clipboardhelper;1"]
      .getService(Ci.nsIClipboardHelper)
      .copyString(text)
  );

add_task(async function test_copy_link() {
  await withPage(async browser => {
    let page = browser.currentURI.spec;
    await startNavigation(browser);
    let expected = Services.io.newURI("?next", null, browser.currentURI).spec;
    await SimpleTest.promiseClipboardChange(expected, () => {
      key("y");
      key("f");
      Assert.equal(pending(), "yf", "The pill says so");
      // One link is on screen: the buttons have no label.
      key(labelsFor(1)[0]);
    });
    await TestUtils.waitForCondition(
      () => toast("zen-vim-link-copied-toast"),
      "It says so"
    );
    Assert.equal(browser.currentURI.spec, page, "Nothing was opened");
    Assert.equal(browser.contentTitle, "hints", "Or clicked");
    Assert.ok(pill(), "Navigation is still on");
    key("KEY_Escape");
  });
});

add_task(async function test_first_field() {
  await withPage(async browser => {
    await startNavigation(browser);
    key("g");
    key("i");
    await TestUtils.waitForCondition(
      () => isEditing(browser),
      "The field has the focus"
    );
    await TestUtils.waitForCondition(() => !pill(), "Navigation ends");
    key("j");
    await waitForTitleOf(browser, "typed j");
  });
});

add_task(async function test_open_copied() {
  await withPage(async browser => {
    let tab = gBrowser.selectedTab;
    let count = gBrowser.tabs.length;
    let page = browser.currentURI.spec;
    let there = Services.io.newURI("?copied", null, browser.currentURI).spec;
    await startNavigation(browser);
    for (let text of [
      `javascript:document.title="ran"`,
      `  JavaScript:document.title="ran"`,
      "java\nscript:document.title='ran'",
      "data:text/html,<script>document.title='ran'</script>",
      "view-source:javascript:1",
      "blob:https://example.com/1",
    ]) {
      await copy(text);
      let loaded = null;
      let original = window.openTrustedLinkIn;
      // What becomes a search doesn't have to be made.
      window.openTrustedLinkIn = url => (loaded = url);
      try {
        key("P", { shiftKey: true });
      } finally {
        window.openTrustedLinkIn = original;
      }
      Assert.ok(
        !loaded || /^https?:/.test(loaded),
        `"${text}" isn't opened: ${loaded}`
      );
    }
    await TestUtils.waitForCondition(
      () => toast("zen-vim-nothing-to-open-toast"),
      "It says why"
    );
    Assert.equal(browser.currentURI.spec, page);
    Assert.equal(browser.contentTitle, "hints", "None of it ran");
    Assert.equal(gBrowser.tabs.length, count);

    await copy(there);
    let opened = BrowserTestUtils.waitForEvent(
      gBrowser.tabContainer,
      "TabOpen"
    );
    key("P", { shiftKey: true });
    let { target } = await opened;
    await TestUtils.waitForCondition(
      () =>
        gBrowser.selectedTab === target &&
        target.linkedBrowser.currentURI.spec === there,
      "P opens a tab"
    );
    await TestUtils.waitForCondition(pill, "Navigation goes on there");
    await settle();
    BrowserTestUtils.removeTab(target);
    gBrowser.selectedTab = tab;
    await settle();
    await startNavigation(browser);
    key("p");
    await TestUtils.waitForCondition(
      () => browser.currentURI.spec === there,
      "p opens it here"
    );
    await TestUtils.waitForCondition(pill, "And navigation goes on");

    await copy("two words");
    let url = null;
    let original = window.openTrustedLinkIn;
    window.openTrustedLinkIn = (...args) => (url = args);
    await startNavigation(browser);
    key("p");
    window.openTrustedLinkIn = original;
    Assert.ok(url[0].includes("two"), `A search: ${url[0]}`);
    Assert.ok(/^https?:/.test(url[0]));
    Assert.equal(url[1], "current");
    browser.focus();
    if (pill()) {
      key("KEY_Escape");
    }
  });
});

add_task(async function test_excluded_site() {
  await withPage(async browser => {
    let host = gZenVimSites.of(browser);
    Assert.ok(host, "It is a website");
    await startNavigation(browser);
    let button = pill().querySelector(".zen-vim-exclude");
    key("g");
    key("?", { shiftKey: true });
    await TestUtils.waitForCondition(
      () => BrowserTestUtils.isVisible(button),
      "The help has a button for it"
    );
    await settle();
    EventUtils.synthesizeMouseAtCenter(button, {}, window);
    await TestUtils.waitForCondition(() => !pill(), "It ends");
    Assert.deepEqual(gZenVimSites.all, [host], "The site is on the list");

    browser.focus();
    key("j");
    await waitForTitleOf(browser, "keys j");
    toast("zen-vim-site-off-toast")?.remove();
    key(";", SHORTCUT);
    await TestUtils.waitForCondition(
      () => toast("zen-vim-site-off-toast"),
      "The shortcut says why nothing happens"
    );
    Assert.ok(!pill());
    let turnOn = toast("zen-vim-site-off-toast").querySelector("toolbarbutton");
    await document.l10n.translateElements([turnOn]);
    await settle();
    EventUtils.synthesizeMouseAtCenter(turnOn, {}, window);
    await TestUtils.waitForCondition(pill, "And can turn them on");
    Assert.deepEqual(gZenVimSites.all, []);
    key("KEY_Escape");
  });
  Services.prefs.clearUserPref(gZenVimSites.PREF);
});

add_task(async function test_switch_engine() {
  await withPage(async browser => {
    let tab = gBrowser.selectedTab;
    browser.focus();
    key(";", SHORTCUT);
    await TestUtils.waitForCondition(pill, "Navigation has started");
    key("g");
    key("s");
    await TestUtils.waitForCondition(
      () =>
        !tab.linkedBrowser.zenEngine &&
        tab.linkedBrowser.currentURI.spec === PAGE &&
        !tab.linkedBrowser.webProgress.isLoadingDocument,
      "gs opens the page in Firefox"
    );
    await settle();
    Assert.ok(pill(), "Navigation follows, as it does to another page");

    key("g");
    key("i");
    await TestUtils.waitForCondition(
      () =>
        SpecialPowers.spawn(
          tab.linkedBrowser,
          [],
          () => content.document.activeElement.localName === "input"
        ),
      "Its keys work there: gi goes to the text field"
    );
    if (pill()) {
      key("KEY_Escape");
      await TestUtils.waitForCondition(() => !pill(), "Escape ends it");
    }

    await SpecialPowers.spawn(tab.linkedBrowser, [], () =>
      content.document.activeElement.blur()
    );
    key(";", SHORTCUT);
    await TestUtils.waitForCondition(pill, "Navigation starts there too");
    key("g");
    key("s");
    await TestUtils.waitForCondition(
      () => tab.linkedBrowser.zenEngine,
      "gs goes back to Chromium"
    );
    await waitForTitle(tab.linkedBrowser, "hints");
    key("KEY_Escape");
    await TestUtils.waitForCondition(() => !pill(), "Escape ends it");
  });
});
