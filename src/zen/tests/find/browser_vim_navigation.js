/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Vim navigation, its shortcuts and "/" on websites that use it, in Gecko
// tabs. browser_blink_vim_navigation.js has the same for Blink tabs.

const PAGE = "https://example.com/browser/zen/tests/find/navigation_page.html";

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.find.vim-mode.intros-left", 0]],
  });
});

const isPageFocused = browser => document.activeElement === browser;
const isEditing = () =>
  window.windowUtils.IMEStatus === Ci.nsIDOMWindowUtils.IME_STATUS_ENABLED;
// Through the window, as from a mouse.
const clickIn = (browser, x, y) =>
  EventUtils.synthesizeMouse(browser, x, y, {}, window);

const withPage = (hash, task) =>
  BrowserTestUtils.withNewTab(PAGE + hash, async browser => {
    await SimpleTest.promiseFocus(browser);
    await task(browser);
  });

async function load(browser, query) {
  let loaded = BrowserTestUtils.browserLoaded(browser);
  BrowserTestUtils.startLoadingURIString(browser, PAGE + query);
  await loaded;
}

const SHORTCUT =
  AppConstants.platform === "macosx" ? { metaKey: true } : { altKey: true };
const key = (name, opts = {}) => EventUtils.synthesizeKey(name, opts, window);
const pill = () => document.querySelector(".zen-vim-overlay:not([leaving])");

/** The box's and the window's positions, and the keys the page got. */
const waitForState = (browser, expected, message) =>
  TestUtils.waitForCondition(
    () => browser.contentTitle === expected,
    message ?? expected
  ).catch(e => {
    info(`Last: ${browser.contentTitle}`);
    throw e;
  });

async function startNavigation(browser) {
  browser.focus();
  key(";", SHORTCUT);
  await TestUtils.waitForCondition(pill, "The pill shows up");
  Assert.ok(isPageFocused(browser), "The page has the focus");
}

function assertEnded(message) {
  Assert.ok(!pill(), message);
}

async function openQuickFind(name, opts) {
  key(name, opts);
  let bar = await gFindBarPromise;
  await TestUtils.waitForCondition(
    () => !bar.hidden && document.activeElement === bar._findField,
    "Quick find is open"
  );
  return bar;
}

add_task(async function test_moves() {
  await withPage("", async browser => {
    await startNavigation(browser);
    key("j");
    await waitForState(browser, "0 60 0 []", "j goes down");
    key("j", { repeat: 3 });
    await waitForState(browser, "0 240 0 []", "Held down it goes on");
    key("k");
    await waitForState(browser, "0 180 0 []", "k goes up");
    key("l");
    await waitForState(browser, "0 180 60 []", "l goes right");
    key("h");
    await waitForState(browser, "0 180 0 []", "h goes left");
    key("g");
    Assert.ok(pill().hasAttribute("pending"), "g waits for another");
    key("g");
    await waitForState(browser, "0 0 0 []", "gg goes to the top");
    Assert.ok(!pill().hasAttribute("pending"));
    key("G", { shiftKey: true });
    await TestUtils.waitForCondition(
      () => parseInt(browser.contentTitle.split(" ")[1]) > 2000,
      "G goes to the end"
    );
    key("g");
    key("g");
    await waitForState(browser, "0 0 0 []");
    key("d");
    await TestUtils.waitForCondition(
      () => parseInt(browser.contentTitle.split(" ")[1]) > 100,
      "d goes down by more"
    );
    key("u");
    await waitForState(browser, "0 0 0 []", "u goes back");
    key("J", { getModifierState: () => true });
    await waitForState(browser, "0 60 0 []", "Caps Lock doesn't matter");

    key("KEY_Escape");
    assertEnded("Escape ends it");
    key("j");
    await waitForState(browser, "0 60 0 [j]", "j is the page's again");
  });
});

add_task(async function test_other_keys_and_shortcut() {
  await withPage("", async browser => {
    await startNavigation(browser);
    key("z");
    await waitForState(browser, "0 0 0 [z]", "Other keys are the page's");
    key("n");
    key("j", { ctrlKey: true, altKey: true, shiftKey: true });
    key("j");
    await TestUtils.waitForCondition(
      () => browser.contentTitle.startsWith("0 60 0"),
      "The page moves by one"
    );
    Assert.ok(
      !browser.contentTitle.includes("[z n"),
      "n does nothing without a search"
    );
    Assert.ok(pill(), "It's still on");
    key(";", SHORTCUT);
    await TestUtils.waitForCondition(() => !pill(), "The shortcut ends it");
  });
});

add_task(async function test_clicked_element_scrolls() {
  await withPage("", async browser => {
    await clickIn(browser, 50, 50);
    await startNavigation(browser);
    key("j");
    await waitForState(browser, "60 0 0 []", "The clicked box scrolls");
    key("G", { shiftKey: true });
    let end = 60;
    await TestUtils.waitForCondition(() => {
      let last = end;
      end = parseInt(browser.contentTitle);
      return end > 60 && end === last;
    }, "To its end");
    key("j");
    await waitForState(browser, `${end} 60 0 []`, "Then the page around it");
    // The frame is higher up now.
    await clickIn(browser, 50, 65);
    Assert.ok(pill(), "A click doesn't end it");
    key("j");
    await waitForState(
      browser,
      `${end} 120 0 []`,
      "A frame that can't scroll leaves it to the page"
    );
    key("KEY_Escape");
  });
});

add_task(async function test_fields() {
  await withPage("", async browser => {
    await startNavigation(browser);
    await clickIn(browser, 50, 160);
    await TestUtils.waitForCondition(
      () => isEditing(browser),
      "The field has the focus"
    );
    key("j");
    await waitForState(browser, "0 0 0 [j]", "j is typed");
    assertEnded("A click in a text field ends it");

    // From there, by the shortcut: the field gives up the focus.
    await startNavigation(browser);
    key("j");
    await TestUtils.waitForCondition(
      () => browser.contentTitle.startsWith("0 60 0"),
      "The page scrolls"
    );
    await TestUtils.waitForCondition(() => !isEditing(browser), "No field");
    Assert.ok(pill(), "It stays on");
    key("k");
    await TestUtils.waitForCondition(
      () => browser.contentTitle.startsWith("0 0 0"),
      "Back"
    );
    gURLBar.focus();
    assertEnded("The URL bar ends it");
  });
});

add_task(async function test_click_in_field_at_once() {
  await withPage("", async browser => {
    // Navigation waits for every frame when it begins, and this one is busy.
    let src = getRootDirectory(gTestPath).replace(
      "chrome://mochitests/content",
      "https://example.org"
    );
    await SpecialPowers.spawn(browser, [src], async dir => {
      let frame = content.document.createElement("iframe");
      frame.style = "position: absolute; top: 300px";
      frame.src = `${dir}hints_frame.html`;
      let loaded = ContentTaskUtils.waitForEvent(frame, "load");
      content.document.body.append(frame);
      await loaded;
    });
    let slow = browser.browsingContext.children.at(-1);
    Assert.notEqual(
      slow.currentWindowGlobal.osPid,
      browser.browsingContext.currentWindowGlobal.osPid,
      "The frame has its own process"
    );
    await SpecialPowers.spawn(slow, [], () => {
      content.setTimeout(() => {
        let end = Date.now() + 2000;
        while (Date.now() < end) {
          // Busy.
        }
      }, 0);
    });
    await startNavigation(browser);
    await clickIn(browser, 50, 160);
    await TestUtils.waitForCondition(isEditing, "The field has the focus");
    key("j");
    await waitForState(browser, "0 0 0 [j]", "The field gets the first letter");
    assertEnded("The click ended it");
  });
});

add_task(async function test_select() {
  await withPage("", async browser => {
    await startNavigation(browser);
    key("j");
    await waitForState(browser, "0 60 0 []");
    // From the document to the frame, the field and the select.
    for (let i = 0; i < 6 && pill(); i++) {
      key("KEY_Tab");
      // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assertEnded("The focus in a field or select ends it");
  });
});

add_task(async function test_with_search() {
  await withPage("", async browser => {
    browser.focus();
    let bar = await openQuickFind("/", SHORTCUT);
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(() => !bar._foundMatches.hidden, "Found");
    Assert.ok(!pill(), "Not while typing");
    key("KEY_Enter");
    Assert.ok(pill(), "Enter begins navigation");
    Assert.ok(
      BrowserTestUtils.isHidden(bar.querySelector(".zen-find-hints")),
      "The find bar makes room for the pill"
    );
    let count = () => pill().querySelector(".zen-vim-count").textContent;
    Assert.equal(pill().querySelector(".zen-vim-query").textContent, "/needle");
    await TestUtils.waitForCondition(() => count() === "1/2", "Match 1");
    key("n");
    await TestUtils.waitForCondition(() => count() === "2/2", "Match 2");
    EventUtils.synthesizeMouseAtCenter(
      pill().querySelector('[data-command="previousMatch"]'),
      {},
      window
    );
    await TestUtils.waitForCondition(() => count() === "1/2", "N by mouse");
    Assert.ok(isPageFocused(browser), "The page keeps the focus");
    key("G", { shiftKey: true });
    await TestUtils.waitForCondition(
      () => browser.contentTitle !== "navigate",
      "It moves too"
    );

    bar = await openQuickFind("/");
    assertEnded("A new search takes over");
    Assert.equal(bar._findField.value, "", "From nothing");
    key("KEY_Enter");
    Assert.ok(pill(), "Enter without a search only navigates");
    Assert.ok(!pill().hasAttribute("search"));
    key("KEY_Escape");
    assertEnded("Escape ends it");
    Assert.ok(bar.hidden);
  });
});

add_task(async function test_escape_in_two_steps() {
  await withPage("", async browser => {
    browser.focus();
    let bar = await openQuickFind("/", SHORTCUT);
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(() => !bar._foundMatches.hidden, "Found");
    key("KEY_Enter");
    let shown = pill();
    Assert.ok(shown.hasAttribute("search"), "A search in navigation");
    key("KEY_Escape");
    Assert.ok(pill(), "Escape ends only the search");
    Assert.equal(pill(), shown, "The pill stays where it is");
    Assert.ok(!pill().hasAttribute("search"), "It shows no search");
    Assert.ok(bar.hidden, "The find bar is gone");
    key("j");
    // Gecko scrolls the box that the match was in.
    await TestUtils.waitForCondition(
      () => /^(60 0|0 60) 0 \[\]$/.test(browser.contentTitle),
      "It still scrolls"
    );

    // While a new one is typed, by "/" and by the shortcut.
    await openQuickFind("/");
    EventUtils.sendString("need", window);
    key("KEY_Escape");
    Assert.ok(bar.hidden && pill(), "Escape goes back to navigation");
    key("k");
    await waitForState(browser, "0 0 0 []", "which works");
    await openQuickFind("/", SHORTCUT);
    key("/", SHORTCUT);
    await TestUtils.waitForCondition(() => pill(), "So does the shortcut");

    key("KEY_Escape");
    assertEnded("The next Escape leaves");
    await openQuickFind("/", SHORTCUT);
    key("KEY_Escape");
    Assert.ok(bar.hidden && !pill(), "From the page it leads back there");
  });
});

add_task(async function test_shortcut_in_field() {
  await withPage("", async browser => {
    await clickIn(browser, 50, 160);
    await TestUtils.waitForCondition(() => isEditing(browser), "In the field");
    let bar = await openQuickFind("/", SHORTCUT);
    key("/", SHORTCUT);
    await TestUtils.waitForCondition(() => bar.hidden, "Again to close it");
    Assert.ok(isPageFocused(browser));

    await openQuickFind("/", SHORTCUT);
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(
      () => pill() || !bar._foundMatches.hidden,
      "Found"
    );
    key("KEY_Enter");
    // Not the text field's, which had the focus.
    await TestUtils.waitForCondition(() => !isEditing(browser), "No field");
    key("n");
    await TestUtils.waitForCondition(
      () => pill()?.querySelector(".zen-vim-count").textContent === "2/2",
      "n goes on"
    );
    key("KEY_Escape");
  });
});

add_task(async function test_navigation_and_tab_switch() {
  await withPage("", async browser => {
    await startNavigation(browser);
    await load(browser, "?again");
    await TestUtils.waitForCondition(() => !pill(), "A new page ends it");
    await startNavigation(browser);
    let other = await BrowserTestUtils.openNewForegroundTab(
      gBrowser,
      "about:blank"
    );
    await TestUtils.waitForCondition(() => !pill(), "Another tab ends it");
    BrowserTestUtils.removeTab(other);
  });
});

add_task(async function test_override_websites() {
  await withPage("#keep", async browser => {
    browser.focus();
    key("/");
    await waitForState(browser, "0 0 0 [/]", "The page has it");
    Assert.ok(!gFindBarInitialized || gFindBar.hidden, "No quick find");

    let bar = await openQuickFind("/", SHORTCUT);
    key("KEY_Escape");
    Assert.ok(bar.hidden);

    await SpecialPowers.pushPrefEnv({
      set: [["zen.find.override-websites", true]],
    });
    let before = browser.contentTitle;
    browser.focus();
    for (let name of ["/", "?"]) {
      await openQuickFind(name);
      Assert.equal(bar._findField.value, "", "Empty");
      EventUtils.sendString("needle", window);
      await TestUtils.waitForCondition(
        () => bar._findField.value === "needle",
        "The text goes there"
      );
      key("KEY_Escape");
      await TestUtils.waitForCondition(
        () => isPageFocused(browser),
        "Back in the page"
      );
    }
    Assert.equal(browser.contentTitle, before, "The page saw none of it");

    await clickIn(browser, 50, 160);
    await TestUtils.waitForCondition(() => isEditing(browser), "In the field");
    key("/");
    await TestUtils.waitForCondition(
      () => browser.contentTitle.endsWith("/]"),
      "A text field gets it"
    );
    Assert.ok(bar.hidden, "Without quick find");
    await SpecialPowers.popPrefEnv();
  });
});

add_task(async function test_off() {
  await SpecialPowers.pushPrefEnv({ set: [["zen.find.vim-mode", false]] });
  await withPage("", async browser => {
    browser.focus();
    key(";", SHORTCUT);
    let bar = await openQuickFind("/");
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(() => !bar._foundMatches.hidden, "Found");
    key("KEY_Enter");
    Assert.ok(!pill(), "No navigation");
    Assert.equal(bar.getAttribute("zen-vim-find"), "accepted");
    Assert.ok(
      BrowserTestUtils.isVisible(bar.querySelector(".zen-find-hints")),
      "The find bar stays"
    );
    key("j");
    await TestUtils.waitForCondition(
      () => browser.contentTitle.includes("j]"),
      "j is the page's"
    );
    key("KEY_Escape");
    await openQuickFind("/");
    key("KEY_Enter");
    Assert.ok(bar.hidden, "Enter in an empty field closes it");
  });
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_intro() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.find.vim-mode.intros-left", 1]],
  });
  await withPage("", async browser => {
    let isHelpShown = () =>
      BrowserTestUtils.isVisible(pill().querySelector(".zen-vim-help"));
    await startNavigation(browser);
    await TestUtils.waitForCondition(isHelpShown, "The keys, the first time");
    key("j");
    await TestUtils.waitForCondition(() => !isHelpShown(), "Until one is used");
    key("KEY_Escape");
    await startNavigation(browser);
    Assert.ok(!pill().hasAttribute("intro"), "Not again");
    await TestUtils.waitForCondition(
      () =>
        pill().querySelector("[role=toolbar]").ariaLabel === "Vim navigation",
      "It has a name"
    );
    Assert.ok(!isHelpShown());
    EventUtils.synthesizeMouseAtCenter(
      pill().querySelector(".zen-vim-name"),
      { type: "mousemove" },
      window
    );
    await TestUtils.waitForCondition(isHelpShown, "The pointer shows the keys");
    EventUtils.synthesizeMouse(browser, 5, 5, { type: "mousemove" }, window);
    await TestUtils.waitForCondition(() => !isHelpShown(), "Until it leaves");
    let leave = pill().querySelector('[data-command="leave"]');
    leave.focus();
    key("j");
    await waitForState(browser, "0 120 0 []", "The keys work in the pill");
    key("KEY_Enter");
    assertEnded("And its buttons by keyboard");
    Assert.ok(isPageFocused(browser), "Back in the page");
  });
  await SpecialPowers.popPrefEnv();
});
