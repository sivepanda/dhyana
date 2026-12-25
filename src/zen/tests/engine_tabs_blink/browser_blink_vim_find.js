/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// "/" and "?" and vim's keys for quick find in a Blink tab (ZenEngineKeys,
// ZenVimFind). tests/find has the same for Gecko tabs.

const PAGE = BLINK_BASE + "blink_find.html";

add_setup(async function () {
  await setupBlink();
  await SpecialPowers.pushPrefEnv({
    set: [
      ["accessibility.typeaheadfind.timeout", 500],
      ["accessibility.typeaheadfind.flashBar", 0],
      // browser_blink_vim_navigation.js has the rest.
      ["zen.find.vim-mode", false],
    ],
  });
});

const key = (name, opts = {}) => EventUtils.synthesizeKey(name, opts, window);

const countOf = bar => {
  let { args } = document.l10n.getAttributes(bar._foundMatches);
  return bar._foundMatches.hidden ? "none" : `${args.current}/${args.total}`;
};

const waitForCount = (bar, expected) =>
  TestUtils.waitForCondition(
    () => countOf(bar) === expected,
    `Match ${expected}`
  ).catch(e => {
    info(`Last: ${countOf(bar)}`);
    throw e;
  });

async function openWith(name, browser) {
  browser.focus();
  key(name);
  let bar = await gFindBarPromise;
  await TestUtils.waitForCondition(
    () => !bar.hidden && document.activeElement === bar._findField,
    `${name} opens quick find`
  );
  return bar;
}

const isPageFocused = browser => browser.contains(document.activeElement);

async function withPage(hash, task) {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(PAGE + hash);
  await waitForTitle(tab.linkedBrowser, "find");
  await task(tab.linkedBrowser, tab);
  await removeTab(tab);
}

add_task(async function test_search() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    Assert.equal(bar._findField.value, "", "The field is empty");
    Assert.equal(bar.getAttribute("zen-vim-find"), "typing");
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    await new Promise(resolve => setTimeout(resolve, 1000));
    Assert.ok(!bar.hidden, "Quick find has no timeout");

    key("KEY_Enter");
    Assert.ok(isPageFocused(browser), "The page has the focus");
    Assert.equal(countOf(bar), "1/3", "Enter keeps the match");
    await waitForTitle(browser, "keyup /");
    key("n");
    await waitForCount(bar, "2/3");
    key("n");
    await waitForCount(bar, "3/3");
    key("n");
    await waitForCount(bar, "1/3");
    Assert.equal(bar._findStatusIcon.getAttribute("status"), "wrapped");
    key("N", { shiftKey: true });
    await waitForCount(bar, "3/3");
    // Held down: the repeats wait for the match.
    key("n", { repeat: 4 });
    await waitForCount(bar, "1/3");
    Assert.equal(browser.contentTitle, "keyup /", "The page saw none of it");
    key("x");
    await waitForTitle(browser, "keyup x", "Other keys are the page's");

    // A new one from here.
    bar = await openWith("/", browser);
    Assert.equal(countOf(bar), "none", "It starts from nothing");
    EventUtils.sendString("two", window);
    await waitForCount(bar, "1/1");
    key("KEY_Enter");
    await waitForTitle(browser, "keyup /");
    key("KEY_Escape");
    Assert.ok(bar.hidden, "Escape ends it");
    Assert.ok(isPageFocused(browser));
    Assert.equal(browser.contentTitle, "keyup /", "Not the page's Escape");
    key("n");
    await waitForTitle(browser, "keyup n", "n is the page's again");
    Assert.ok(bar.hidden);
  });
});

add_task(async function test_typed_at_once() {
  await withPage("", async browser => {
    browser.focus();
    // The page still has the focus for some of these.
    EventUtils.sendString("/needle", window);
    let bar = await gFindBarPromise;
    await TestUtils.waitForCondition(
      () => bar._findField.value === "needle",
      "No letter was lost"
    );
    await waitForCount(bar, "1/3");
    key("KEY_Escape");
    Assert.ok(bar.hidden, "Escape cancels while typing");
  });
});

add_task(async function test_backwards() {
  await withPage("", async browser => {
    let bar = await openWith("?", browser);
    Assert.ok(bar.hasAttribute("zen-vim-find-backwards"));
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "3/3");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    key("N", { shiftKey: true });
    await waitForCount(bar, "3/3");
    key("KEY_Escape");

    // Letter by letter it stays on a match, or goes up to the one before.
    bar = await openWith("?", browser);
    for (let [text, count] of [
      ["ne", "5/5"],
      ["e", "3/3"],
      ["dle", "3/3"],
      [" tw", "1/1"],
    ]) {
      EventUtils.sendString(text, window);
      await waitForCount(bar, count);
    }
    key("KEY_Backspace", { repeat: 3 });
    await waitForCount(bar, "2/3");
    key("KEY_Escape");
  });
});

add_task(async function test_page_keeps_its_keys() {
  await withPage("#keep", async browser => {
    browser.focus();
    for (let name of ["/", "?"]) {
      key(name);
      await waitForTitle(browser, `keyup ${name}`);
    }
    key("a");
    await waitForTitle(browser, "keyup a");
    Assert.ok(!gFindBarInitialized || gFindBar.hidden, "No quick find");
  });
});

add_task(async function test_text_field() {
  await withPage("", async browser => {
    let clickField = () => clickPage(browser, 40, 18);
    clickField();
    await TestUtils.waitForCondition(() => browser.imeTarget, "In the field");
    EventUtils.sendString("/?", window);
    await waitForTitle(browser, "keyup ?");
    Assert.ok(!gFindBarInitialized || gFindBar.hidden, "No quick find");
    clickPage(browser, 300, 300);
    await TestUtils.waitForCondition(() => !browser.imeTarget, "Out of it");

    let bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    clickPage(browser, 300, 300);
    key("n");
    await TestUtils.waitForCondition(
      () => !["2/3", "none"].includes(countOf(bar)),
      "A click elsewhere doesn't end it"
    );
    clickField();
    await TestUtils.waitForCondition(() => bar.hidden, "One in a field does");
    await waitForTitle(browser, "keyup /");
    key("n");
    await waitForTitle(browser, "keyup n");
    Assert.ok(bar.hidden);
  });
});

add_task(async function test_navigation_and_tab_switch() {
  await withPage("", async (browser, tab) => {
    let search = async () => {
      let bar = await openWith("/", browser);
      EventUtils.sendString("needle", window);
      await waitForCount(bar, "1/3");
      key("KEY_Enter");
      return bar;
    };
    let bar = await search();
    browser.loadURI(PAGE + "?again");
    await waitForPage(browser, PAGE + "?again", "find");
    await TestUtils.waitForCondition(() => bar.hidden, "A new page ends it");

    bar = await search();
    let other = await BrowserTestUtils.openNewForegroundTab(
      gBrowser,
      "about:blank"
    );
    Assert.ok(bar.hidden, "Another tab ends it");
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
    BrowserTestUtils.removeTab(other);
    gBrowser.selectedTab = tab;
  });
});

add_task(async function test_off() {
  await SpecialPowers.pushPrefEnv({ set: [["zen.find.vim-keys", false]] });
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    Assert.ok(bar.hidden, "Enter closes Firefox's quick find");
    key("n");
    await waitForTitle(browser, "keyup n", "The page has n");
    key("?");
    await waitForTitle(browser, "keyup ?", "and ?");
    Assert.ok(bar.hidden);
    bar = await openWith("/", browser);
    await TestUtils.waitForCondition(() => bar.hidden, "It times out");
  });
  await SpecialPowers.popPrefEnv();
});
