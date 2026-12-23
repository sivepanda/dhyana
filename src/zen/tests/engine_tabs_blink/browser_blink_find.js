/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The find bar on a Blink tab (ZenEngineFinder).

add_setup(setupBlink);

const matches = bar => {
  let args = document.l10n.getAttributes(bar._foundMatches).args;
  return bar._foundMatches.hidden ? "none" : `${args.current}/${args.total}`;
};

add_task(async function test_find() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "text");
  await waitForTitle(browser, "text");

  document.getElementById("cmd_find").doCommand();
  let bar = await gFindBarPromise;
  await TestUtils.waitForCondition(
    () => !bar.hidden && document.activeElement === bar._findField,
    "The find bar is open and focused"
  );
  for (let name of ["highlight", "find-match-diacritics", "find-entire-word"]) {
    Assert.ok(BrowserTestUtils.isHidden(bar.getElement(name)), `No ${name}`);
  }
  bar.getElement("find-case-sensitive").checked = false;
  bar._setCaseSensitivity(0);

  let waitForMatches = async expected => {
    await TestUtils.waitForCondition(
      () => matches(bar) === expected,
      `Matches ${expected}`
    ).catch(e => {
      info(`Last: ${matches(bar)}`);
      throw e;
    });
  };
  EventUtils.sendString("needle", window);
  await waitForMatches("1/3");
  bar.onFindAgainCommand(false);
  await waitForMatches("2/3");
  bar.onFindAgainCommand(false);
  await waitForMatches("3/3");
  bar.onFindAgainCommand(false);
  await waitForMatches("1/3");
  Assert.equal(bar._findStatusIcon.getAttribute("status"), "wrapped");
  bar.onFindAgainCommand(true);
  await waitForMatches("3/3");

  // cef-find-scroll.diff, which comes with this other patch.
  if ((await gZenEngineUI.features()).windowlessDialogs) {
    await waitForTitle(browser, "scrolled", "the page scrolled to the match");
  }

  bar._setCaseSensitivity(1);
  await waitForMatches("1/2");
  bar._setCaseSensitivity(0);

  bar._findField.select();
  EventUtils.sendString("nowhere", window);
  await TestUtils.waitForCondition(
    () => bar._findField.getAttribute("status") === "notfound",
    "Not found"
  );

  EventUtils.synthesizeKey("KEY_Escape", {}, window);
  Assert.ok(bar.hidden, "Escape closes it");
  Assert.ok(
    browser.contains(document.activeElement),
    "The page has the focus again"
  );

  await runAction(browser, "select");
  await waitForTitle(browser, "selected");
  document.getElementById("cmd_find").doCommand();
  await TestUtils.waitForCondition(
    () => bar._findField.value === "select me",
    "The selection is filled in"
  );
  bar.close(true);

  let other = await BrowserTestUtils.openNewForegroundTab(gBrowser, "about:blank");
  document.getElementById("cmd_find").doCommand();
  let otherBar = await gFindBarPromise;
  await TestUtils.waitForCondition(() => !otherBar.hidden, "Gecko's bar");
  Assert.ok(
    BrowserTestUtils.isVisible(otherBar.getElement("find-entire-word")),
    "Gecko tabs keep every option"
  );
  otherBar.close(true);
  BrowserTestUtils.removeTab(other);
  await removeTab(tab);
});
