/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Vim's keys for quick find in Gecko tabs (ZenVimFind).
// browser_blink_vim_find.js has the same for Blink tabs.

const PAGE = "https://example.com/browser/zen/tests/find/find_page.html";
const PREF = "zen.find.vim-keys";

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [
      // Would close the bar if anything still let it.
      ["accessibility.typeaheadfind.timeout", 500],
      ["accessibility.typeaheadfind.flashBar", 0],
      // browser_vim_navigation.js has the rest.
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

/** The start of the selected text, as "paragraph:offset". */
const selectionIn = browser =>
  SpecialPowers.spawn(browser, [], () => {
    let selection = content.getSelection();
    if (selection.isCollapsed) {
      return "none";
    }
    let paragraphs = [...content.document.querySelectorAll("p")];
    let { startContainer, startOffset } = selection.getRangeAt(0);
    return `${paragraphs.indexOf(startContainer.parentNode)}:${startOffset}`;
  });

/** How many matches are highlighted. */
const marksIn = browser =>
  SpecialPowers.spawn(
    browser,
    [],
    () =>
      content.docShell
        .QueryInterface(Ci.nsIInterfaceRequestor)
        .getInterface(Ci.nsISelectionDisplay)
        .QueryInterface(Ci.nsISelectionController)
        .getSelection(Ci.nsISelectionController.SELECTION_FIND).rangeCount
  );

const takeKeys = browser =>
  SpecialPowers.spawn(browser, [], () =>
    content.wrappedJSObject.keys.splice(0).join(", ")
  );

const isPageFocused = browser => document.activeElement === browser;

/** Presses a key in the page until quick find has the focus. */
async function openWith(name, browser) {
  await SimpleTest.promiseFocus(browser);
  key(name, name === "?" ? { shiftKey: true } : {});
  let bar = await gFindBarPromise;
  await TestUtils.waitForCondition(
    () => !bar.hidden && document.activeElement === bar._findField,
    `${name} opens quick find`
  );
  Assert.equal(bar._findField.value, "", "The field is empty");
  return bar;
}

const withPage = (hash, task) => BrowserTestUtils.withNewTab(PAGE + hash, task);

add_task(async function test_search() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    Assert.equal(bar.getAttribute("zen-vim-find"), "typing");
    await takeKeys(browser);

    EventUtils.sendString("need", window);
    await waitForCount(bar, "1/3");
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    await new Promise(resolve => setTimeout(resolve, 1000));
    Assert.ok(!bar.hidden, "Quick find has no timeout");

    key("KEY_Enter");
    Assert.equal(bar.getAttribute("zen-vim-find"), "accepted");
    Assert.ok(isPageFocused(browser), "The page has the focus");
    Assert.ok(!bar.hidden, "The bar still shows the count");
    // Right away, before the page's process knows of the focus.
    key("n");
    await waitForCount(bar, "2/3");
    Assert.equal(await selectionIn(browser), "1:13");
    Assert.equal(await marksIn(browser), 3, "All matches are marked");
    key("n");
    await waitForCount(bar, "3/3");
    key("n");
    await waitForCount(bar, "1/3");
    Assert.equal(bar._findStatusIcon.getAttribute("status"), "wrapped");
    key("N", { shiftKey: true });
    await waitForCount(bar, "3/3");
    Assert.equal(await selectionIn(browser), "2:0");

    for (let action of ["previous", "next"]) {
      let button = bar.querySelector(`[data-action=${action}]`);
      Assert.ok(BrowserTestUtils.isVisible(button), `${action} is shown`);
      EventUtils.synthesizeMouseAtCenter(button, {}, window);
      await waitForCount(bar, action === "previous" ? "2/3" : "3/3");
      Assert.ok(isPageFocused(browser), "The page keeps the focus");
    }

    Assert.equal(await takeKeys(browser), "", "The page saw none of it");
    key("x");
    await TestUtils.waitForCondition(
      async () => (await takeKeys(browser)).includes("keydown x"),
      "Other keys are the page's"
    );
    Assert.equal(bar.getAttribute("zen-vim-find"), "accepted");

    await takeKeys(browser);
    key("KEY_Escape");
    Assert.ok(bar.hidden, "Escape ends it");
    Assert.equal(await selectionIn(browser), "none", "The mark is gone");
    await TestUtils.waitForCondition(
      async () => !(await marksIn(browser)),
      "And the others"
    );
    Assert.equal(await takeKeys(browser), "", "Not the page's Escape");
    key("n");
    await TestUtils.waitForCondition(
      async () => (await takeKeys(browser)).includes("keydown n"),
      "n is the page's again"
    );
    Assert.ok(bar.hidden, "And doesn't search");
  });
});

add_task(async function test_key_repeat_and_new_search() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    // Held down: the repeats wait for the match.
    key("n", { repeat: 4 });
    await waitForCount(bar, "2/3");

    bar = await openWith("/", browser);
    Assert.equal(countOf(bar), "none", "A new search starts from nothing");
    EventUtils.sendString("three", window);
    await waitForCount(bar, "1/1");
    key("KEY_Escape");
    Assert.ok(bar.hidden, "Escape cancels while typing");
    Assert.ok(isPageFocused(browser), "The page has the focus");
    Assert.equal(await selectionIn(browser), "none");
  });
});

add_task(async function test_backwards() {
  await withPage("", async browser => {
    let bar = await openWith("?", browser);
    Assert.ok(bar.hasAttribute("zen-vim-find-backwards"));
    // From the top, so from the end of the page.
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "3/3");
    Assert.equal(await selectionIn(browser), "2:0");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    key("n");
    await waitForCount(bar, "1/3");
    key("N", { shiftKey: true });
    await waitForCount(bar, "2/3");
    key("KEY_Escape");
    Assert.ok(bar.hidden);

    // From the second one. Letter by letter it stays on a match, or goes up to
    // the one before: "nettle", "needle one".
    bar = await openWith("?", browser);
    for (let [text, count] of [
      ["ne", "3/5"],
      ["e", "1/3"],
      ["dle", "1/3"],
    ]) {
      EventUtils.sendString(text, window);
      await waitForCount(bar, count);
    }
    key("KEY_Escape");
  });
});

add_task(async function test_page_keeps_its_keys() {
  await withPage("#keep", async browser => {
    await SimpleTest.promiseFocus(browser);
    for (let name of ["/", "?"]) {
      key(name);
      await TestUtils.waitForCondition(
        async () => (await takeKeys(browser)).includes(`keyup ${name}`),
        `The page has ${name}`
      );
    }
    Assert.ok(!gFindBarInitialized || gFindBar.hidden, "No quick find");
  });
});

add_task(async function test_text_field() {
  await withPage("", async browser => {
    let valueIs = expected =>
      TestUtils.waitForCondition(
        () =>
          SpecialPowers.spawn(
            browser,
            [expected],
            value => content.document.getElementById("field").value === value
          ),
        `The field has “${expected}”`
      );
    await SimpleTest.promiseFocus(browser);
    await BrowserTestUtils.synthesizeMouseAtCenter("#field", {}, browser);
    EventUtils.sendString("/?", window);
    await valueIs("/?");
    Assert.ok(!gFindBarInitialized || gFindBar.hidden, "No quick find");
    await SpecialPowers.spawn(browser, [], () =>
      content.document.activeElement.blur()
    );

    let bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    await BrowserTestUtils.synthesizeMouseAtCenter("p", {}, browser);
    key("n");
    await TestUtils.waitForCondition(
      () => bar.getAttribute("zen-vim-find") === "accepted",
      "A click elsewhere doesn't end it"
    );
    await BrowserTestUtils.synthesizeMouseAtCenter("#field", {}, browser);
    await TestUtils.waitForCondition(() => bar.hidden, "One in a field does");
    EventUtils.sendString("nN", window);
    await valueIs("/?nN");

    // The page moves the focus by itself.
    await SpecialPowers.spawn(browser, [], () => {
      content.document.activeElement.value = "";
      content.document.activeElement.blur();
    });
    bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    await TestUtils.waitForCondition(
      () =>
        window.windowUtils.IMEStatus ===
        Ci.nsIDOMWindowUtils.IME_STATUS_DISABLED,
      "The page's process has the focus"
    );
    await SpecialPowers.spawn(browser, [], () =>
      content.document.getElementById("field").focus()
    );
    await TestUtils.waitForCondition(
      () =>
        window.windowUtils.IMEStatus ===
        Ci.nsIDOMWindowUtils.IME_STATUS_ENABLED,
      "The field has the focus"
    );
    EventUtils.sendString("n", window);
    await valueIs("n");
    Assert.ok(bar.hidden, "Typing there ends it");
  });
});

add_task(async function test_match_in_text_field() {
  await withPage("", async browser => {
    await SpecialPowers.spawn(browser, [], () => {
      content.document.getElementById("field").value = "a needle";
    });
    let bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/4");
    key("KEY_Enter");
    for (let count of ["2/4", "3/4", "4/4", "1/4", "2/4"]) {
      key("n");
      await waitForCount(bar, count);
    }
    Assert.equal(
      await SpecialPowers.spawn(
        browser,
        [],
        () => content.document.getElementById("field").value
      ),
      "a needle",
      "Nothing was typed into the field"
    );
    key("KEY_Escape");
  });
});

add_task(async function test_not_found() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    EventUtils.sendString("nowhere", window);
    await TestUtils.waitForCondition(
      () => BrowserTestUtils.isVisible(bar._findStatusDesc),
      "It says that nothing was found"
    );
    key("KEY_Enter");
    key("n");
    Assert.ok(!bar.hidden, "Still there");
    key("KEY_Escape");
    Assert.ok(bar.hidden, "Escape ends it");
  });
});

add_task(async function test_backwards_typed_at_once() {
  await withPage("", async browser => {
    let bar = await openWith("?", browser);
    EventUtils.sendString("needle", window);
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    key("KEY_Escape");
  });
});

add_task(async function test_navigation_and_tab_switch() {
  await withPage("", async browser => {
    let search = async () => {
      let bar = await openWith("/", browser);
      EventUtils.sendString("needle", window);
      await waitForCount(bar, "1/3");
      key("KEY_Enter");
      return bar;
    };
    let bar = await search();
    let loaded = BrowserTestUtils.browserLoaded(browser);
    BrowserTestUtils.startLoadingURIString(browser, PAGE + "?again");
    await loaded;
    await TestUtils.waitForCondition(() => bar.hidden, "A new page ends it");

    bar = await search();
    let other = await BrowserTestUtils.openNewForegroundTab(gBrowser, PAGE);
    Assert.ok(bar.hidden, "Another tab ends it");
    BrowserTestUtils.removeTab(other);
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
  });
});

add_task(async function test_normal_find_bar() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    // Ctrl+F while going through the matches.
    document.getElementById("cmd_find").doCommand();
    await TestUtils.waitForCondition(
      () => document.activeElement === bar._findField,
      "The normal find bar"
    );
    Assert.equal(bar.findMode, bar.FIND_NORMAL);
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
    Assert.ok(
      BrowserTestUtils.isHidden(bar.querySelector(".zen-find-hints")),
      "Without the hints"
    );
    bar._findField.value = "";
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(
      () => browser.finder.searchString === "needle" && countOf(bar) !== "none",
      "Found"
    );
    let before = countOf(bar);
    key("KEY_Enter");
    await TestUtils.waitForCondition(
      () => ![before, "none"].includes(countOf(bar)),
      "Enter still goes to the next match"
    );
    Assert.equal(document.activeElement, bar._findField, "And stays there");
    key("KEY_Escape");
    Assert.ok(bar.hidden);
  });
});

add_task(async function test_composition() {
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    EventUtils.synthesizeCompositionChange(
      {
        composition: {
          string: "nee",
          clauses: [
            { length: 3, attr: Ci.nsITextInputProcessor.ATTR_RAW_CLAUSE },
          ],
        },
        caret: { start: 3, length: 0 },
      },
      window
    );
    EventUtils.synthesizeComposition(
      { type: "compositioncommit", data: "needle" },
      window
    );
    await waitForCount(bar, "1/3");
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    await new Promise(resolve => setTimeout(resolve, 800));
    Assert.ok(!bar.hidden, "Composing brings no timeout back");
    key("KEY_Enter");
    key("n");
    await waitForCount(bar, "2/3");
    key("KEY_Escape");
  });
});

add_task(async function test_links_only_is_firefoxs() {
  await withPage("", async browser => {
    let bar = await openWith("'", browser);
    Assert.equal(bar.findMode, bar.FIND_LINKS);
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
    await TestUtils.waitForCondition(() => bar.hidden, "With its timeout");
  });
});

add_task(async function test_off() {
  await SpecialPowers.pushPrefEnv({ set: [[PREF, false]] });
  await withPage("", async browser => {
    let bar = await openWith("/", browser);
    Assert.ok(!bar.hasAttribute("zen-vim-find"));
    EventUtils.sendString("needle", window);
    await waitForCount(bar, "1/3");
    key("KEY_Enter");
    Assert.ok(bar.hidden, "Enter closes Firefox's quick find");
    await takeKeys(browser);
    key("n");
    key("?");
    await TestUtils.waitForCondition(
      async () => (await takeKeys(browser)).includes("keyup ?"),
      "The page has the keys"
    );
    Assert.ok(bar.hidden);

    bar = await openWith("/", browser);
    await TestUtils.waitForCondition(() => bar.hidden, "It times out");
  });
  await SpecialPowers.popPrefEnv();
});
