/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// alert(), confirm(), prompt() and beforeunload of a Blink tab, in Firefox's
// tab-modal dialog (ZenEngineDialogs).

add_setup(setupBlink);

add_task(async function test_dialogs() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;

  await runAction(browser, "alert");
  let doc = await waitForTabDialog(browser);
  Assert.equal(
    doc.getElementById("infoBody").textContent,
    "Hello <b>there</b>",
    "The page's text, as text"
  );
  Assert.ok(
    doc.documentElement.getAttribute("headertitle").includes("127.0.0.1:8888"),
    "The dialog names the site"
  );
  Assert.notEqual(browser.contentTitle, "alerted", "The page waits");
  await answerTabDialog(browser);
  await waitForTitle(browser, "alerted");

  await runAction(browser, "confirm");
  await answerTabDialog(browser, true);
  await waitForTitle(browser, "confirm true");
  await runAction(browser, "confirm");
  await answerTabDialog(browser, false);
  await waitForTitle(browser, "confirm false");

  await runAction(browser, "prompt");
  doc = await waitForTabDialog(browser);
  let field = doc.getElementById("loginTextbox");
  Assert.equal(field.value, "Zoë", "The default value");
  field.value = "Søren 😀";
  await answerTabDialog(browser, true);
  await waitForTitle(browser, "prompt Søren 😀");
  await runAction(browser, "prompt");
  await answerTabDialog(browser, false);
  await waitForTitle(browser, "prompt null");
  await removeTab(tab);
});

add_task(async function test_dialog_spam() {
  if (!blinkAvailable()) {
    return;
  }
  // Test profiles set it to 0, which turns the offer off (as in Gecko tabs).
  await SpecialPowers.pushPrefEnv({
    set: [["dom.successive_dialog_time_limit", 3]],
  });
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "spam");
  let doc = await waitForTabDialog(browser);
  Assert.ok(
    doc.getElementById("checkboxContainer").hidden,
    "The first dialog doesn't offer to stop the page"
  );
  await answerTabDialog(browser);
  await TestUtils.waitForCondition(async () => {
    doc = await waitForTabDialog(browser);
    return doc.getElementById("infoBody").textContent === "spam 1";
  }, "The second dialog");
  Assert.ok(
    !doc.getElementById("checkboxContainer").hidden,
    "The next one offers to stop the page"
  );
  doc.getElementById("checkbox").click();
  await answerTabDialog(browser);
  await waitForTitle(browser, "spam over", "No further dialogs");

  await runAction(browser, "alert");
  await waitForTabDialog(browser);
  Assert.ok(true, "A new page may show dialogs again");
  // Navigating away takes the dialog down.
  browser.loadURI(BLINK_PAGE_1);
  await TestUtils.waitForCondition(() => !hasTabDialog(browser), "Dialog gone");
  await waitForPage(browser, BLINK_PAGE_1);
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_beforeunload() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "beforeunload");
  await waitForTitle(browser, "guarded");
  let guarded = browser.currentURI.spec;

  browser.loadURI(BLINK_PAGE_1);
  let doc = await waitForTabDialog(browser);
  Assert.ok(
    doc.getElementById("commonDialog").getButton("accept").label,
    "Has a Leave button"
  );
  await answerTabDialog(browser, false);
  await TestUtils.waitForTick();
  Assert.equal(browser.currentURI.spec, guarded, "Stayed on the page");

  // Closing the tab asks too. removeTab() waits for the answer.
  let answered = answerTabDialog(browser, false);
  gBrowser.removeTab(tab);
  await answered;
  Assert.ok(tab.isConnected && !tab.closing, "“Stay” keeps the tab");
  Assert.equal(browser.contentTitle, "guarded", "The page is still there");

  let closed = BrowserTestUtils.waitForEvent(tab, "TabClose");
  answered = answerTabDialog(browser, true);
  gBrowser.removeTab(tab);
  await answered;
  await closed;
  Assert.ok(!tab.isConnected || tab.closing, "“Leave” closes it");
});

// removeTab() waits for the engine in a nested event loop. An engine that
// hangs after "Leave page?" was answered must not keep it there.
add_task(async function test_beforeunload_host_hangs_after_answer() {
  if (!blinkAvailable()) {
    return;
  }
  let host = blinkBackend().hostPid;
  let resume = () => sh(`kill -CONT ${host} 2>/dev/null`);
  registerCleanupFunction(resume);
  for (let leave of [false, true]) {
    let tab = await openBlinkTab(BLINK_UI);
    let browser = tab.linkedBrowser;
    host = blinkBackend().hostPid;
    await runAction(browser, "beforeunload");
    await waitForTitle(browser, "guarded");

    let returned = false;
    executeSoon(() => {
      gBrowser.removeTab(tab);
      returned = true;
    });
    await waitForTabDialog(browser);
    await sh(`kill -STOP ${host}`);
    await answerTabDialog(browser, leave);
    await TestUtils.waitForCondition(
      () => returned,
      `removeTab() returns, though the host hangs (leave: ${leave})`
    );
    Assert.equal(
      !tab.isConnected || tab.closing,
      leave,
      `The tab does what the user said (leave: ${leave})`
    );
    await resume();
    if (!leave) {
      answerTabDialog(browser, true);
      await removeTab(tab);
    }
  }
});

add_task(async function test_close_without_handler() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  await runAction(tab.linkedBrowser, "confirm");
  await answerTabDialog(tab.linkedBrowser);
  await waitForTitle(tab.linkedBrowser, "confirm true");
  let start = ChromeUtils.now();
  await removeTab(tab);
  let ms = ChromeUtils.now() - start;
  info(`Closing a tab the user clicked in took ${ms.toFixed(0)} ms`);
  Assert.less(ms, 1500, "The page answered, not the timeout");
});

add_task(async function test_background_tab_dialog() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let other = await BrowserTestUtils.openNewForegroundTab(gBrowser, "about:blank");
  browser.loadURI(BLINK_UI + "?bg#now:alert");
  await TestUtils.waitForCondition(() => hasTabDialog(browser), "Dialog in the background");
  Assert.equal(gBrowser.selectedTab, other, "The page can't take the focus");
  Assert.ok(tab.hasAttribute("attention"), "Its tab asks for attention");
  gBrowser.selectedTab = tab;
  await answerTabDialog(browser);
  await waitForTitle(browser, "alerted");
  await removeTab(other);
  await removeTab(tab);
});
