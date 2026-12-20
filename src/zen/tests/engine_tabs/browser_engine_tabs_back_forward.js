/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

function backDisabled() {
  return document.getElementById("Browser:Back").hasAttribute("disabled");
}

function forwardDisabled() {
  return document.getElementById("Browser:Forward").hasAttribute("disabled");
}

add_task(async function test_back_and_forward() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  Assert.ok(!browser.canGoBack, "Nothing to go back to yet");
  Assert.ok(backDisabled(), "Back is disabled");

  let loaded = waitForEngineLoad(browser, MOCK_URL_2);
  browser.fixupAndLoadURIString(MOCK_URL_2, {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await loaded;
  Assert.ok(browser.canGoBack, "canGoBack after a second load");
  Assert.ok(!browser.canGoForward, "Nothing ahead yet");
  await TestUtils.waitForCondition(() => !backDisabled(), "Back enabled");
  Assert.ok(forwardDisabled(), "Forward is disabled");
  Assert.ok(gBrowser.webNavigation.canGoBack, "gBrowser.webNavigation agrees");

  loaded = waitForEngineLoad(browser, MOCK_URL_1);
  gBrowser.goBack();
  await loaded;
  Assert.equal(browser.currentURI.spec, MOCK_URL_1, "Went back");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_1, "URL bar went back too");
  Assert.ok(browser.canGoForward, "canGoForward after going back");
  await TestUtils.waitForCondition(() => !forwardDisabled(), "Forward enabled");

  loaded = waitForEngineLoad(browser, MOCK_URL_2);
  // The toolbar command, as a click on the forward button would.
  document.getElementById("Browser:Forward").doCommand();
  await loaded;
  Assert.equal(browser.currentURI.spec, MOCK_URL_2, "Went forward");
  Assert.equal(gURLBar.untrimmedValue, MOCK_URL_2, "URL bar went forward too");
  Assert.ok(!browser.canGoForward, "At the end of history");

  let history = browser.engineHistory;
  Assert.deepEqual(
    history.entries.map(e => e.url),
    [MOCK_URL_1, MOCK_URL_2],
    "The engine's history list"
  );
  Assert.equal(history.index, 1, "History index");

  await removeTab(tab);
});

add_task(async function test_reload_goes_to_the_engine() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  let loaded = waitForEngineLoad(browser, MOCK_URL_1);
  // BrowserCommands.reload → gBrowser.reloadWithFlags, which must not try to
  // change the engine browser's process.
  document.getElementById("Browser:Reload").doCommand();
  await loaded;
  Assert.equal(tab.linkedBrowser, browser, "Reload kept the engine browser");
  await removeTab(tab);
});
