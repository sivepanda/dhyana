/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Composed text in a Blink tab (ZenEngineIME).

add_setup(setupBlink);

add_task(async function test_ime() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "field");
  await waitForTitle(browser, "field");
  Assert.ok(!browser.imeTarget, "No IME without a text field");
  clickPage(browser, 60, 60);
  await TestUtils.waitForCondition(
    () => browser.imeTarget && document.activeElement === browser.imeTarget,
    "The IME field has the focus"
  );

  // Plain keys still go to the page as keys.
  EventUtils.synthesizeKey("a", {}, window);
  await waitForTitle(browser, "value a");

  EventUtils.synthesizeCompositionChange(
    {
      composition: {
        string: "にほ",
        clauses: [{ length: 2, attr: Ci.nsITextInputProcessor.ATTR_RAW_CLAUSE }],
      },
      caret: { start: 2, length: 0 },
    },
    window
  );
  await waitForTitle(browser, "value aにほ");
  await TestUtils.waitForCondition(
    () => parseFloat(browser.imeTarget.style.left) > 0,
    "The IME field is at the composed text"
  );
  EventUtils.synthesizeComposition(
    { type: "compositioncommit", data: "日本" },
    window
  );
  await waitForTitle(browser, "value a日本");
  Assert.equal(browser.imeTarget.value, "", "Nothing stays in Gecko");

  // Focus comes back to the field, not to the page around it.
  gURLBar.focus();
  browser.focus();
  Assert.equal(document.activeElement, browser.imeTarget);

  await loadAction(browser, "field");
  await TestUtils.waitForCondition(
    () => !browser.imeTarget && document.activeElement === placeholderOf(browser),
    "Another page, without a text field"
  );
  await removeTab(tab);
});
