/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Session restore for Blink tabs: what session store saves, restoring
// after a restart or a crash (from the recovery file), a host crash, undo
// close tab, a missing engine, and private windows.

const { SessionSaver } = ChromeUtils.importESModule(
  "moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs"
);
const { TabStateFlusher } = ChromeUtils.importESModule(
  "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs"
);

add_setup(setupBlink);

const SYSTEM = Services.scriptSecurityManager.getSystemPrincipal();

/** A Blink tab that visited page 1, then page 2. */
async function blinkTabWithHistory() {
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  browser.loadURI(Services.io.newURI(BLINK_PAGE_2), {
    triggeringPrincipal: SYSTEM,
  });
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  await TestUtils.waitForCondition(
    () => browser.engineHistory.entries.length == 2,
    "The engine reported both entries"
  );
  return tab;
}

function assertSavedHistory(state, what) {
  Assert.equal(state.extData?.["zen-engine"], "blink", `${what}: engine saved`);
  Assert.deepEqual(
    state.entries.map(e => e.url),
    [BLINK_PAGE_1, BLINK_PAGE_2],
    `${what}: both entries saved`
  );
  Assert.equal(state.index, 2, `${what}: the second entry is current`);
  Assert.equal(state.entries[1].title, "Blink two", `${what}: titles saved`);
}

/** Closes every Blink tab and stops the host. */
async function stopBlink() {
  for (let tab of [...gBrowser.tabs]) {
    if (tab.linkedBrowser?.zenEngine) {
      await removeTab(tab);
    }
  }
  gZenEngineManager.shutdown("blink");
  await TestUtils.waitForCondition(
    () => blinkBackend().hostPid === 0,
    "dhyana-cef-host stopped"
  );
}

/** Checks a restored, not yet shown Blink tab, then shows it. */
async function checkRestoredTab(tab, what) {
  let browser = tab.linkedBrowser;
  Assert.equal(browser.localName, "zen-engine-browser", `${what}: Blink tab`);
  Assert.equal(browser.zenEngine, "blink", `${what}: in Blink`);
  if (!tab.selected) {
    Assert.ok(!browser.engineView, `${what}: no view before it is shown`);
    Assert.equal(blinkBackend().hostPid, 0, `${what}: the host isn't started`);
    Assert.ok(tab.hasAttribute("pending"), `${what}: the tab is pending`);
    await TestUtils.waitForCondition(
      () => tab.label == "Blink two",
      `${what}: the tab shows its title`
    ).catch(e => {
      info(`${what}: the tab's label is “${tab.label}”`);
      throw e;
    });
    Assert.ok(browser.canGoBack, `${what}: back works before loading`);
    await BrowserTestUtils.switchTab(gBrowser, tab);
  }
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  Assert.greater(blinkBackend().hostPid, 0, `${what}: the host started`);
  Assert.ok(!tab.hasAttribute("pending"), `${what}: no longer pending`);
  Assert.ok(browser.canGoBack, `${what}: can go back`);
  Assert.ok(!browser.canGoForward, `${what}: nothing ahead`);
  browser.goBack();
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  Assert.ok(browser.canGoForward, `${what}: can go forward again`);
  browser.goForward();
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  Assert.deepEqual(
    browser.engineHistory.entries.map(e => e.url),
    [BLINK_PAGE_1, BLINK_PAGE_2],
    `${what}: the history list is unchanged (engine: ${JSON.stringify(
      Array.from(browser.engineView.historyEntries, e => e.url.split("/").pop())
    )} at ${browser.engineView.historyIndex}, ${JSON.stringify(
      browser.zenHistoryDebug
    )}, same browser: ${tab.linkedBrowser == browser})`
  );
}

add_task(async function test_session_store_saves_blink_tabs() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await blinkTabWithHistory();
  // No flush first: engine tabs write their state on every change.
  assertSavedHistory(JSON.parse(SessionStore.getTabState(tab)), "Unflushed");
  await TabStateFlusher.flush(tab.linkedBrowser);
  assertSavedHistory(JSON.parse(SessionStore.getTabState(tab)), "Flushed");
  await removeTab(tab);
});

add_task(async function test_restore_after_restart_or_crash() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await blinkTabWithHistory();
  let workspace = tab.getAttribute("zen-workspace-id");
  // What a crash leaves: the last periodic save, with no close and no flush.
  await SessionSaver.run();
  let recovery = await IOUtils.readJSON(
    PathUtils.join(PathUtils.profileDir, "sessionstore-backups", "recovery.jsonlz4"),
    { decompress: true }
  );
  let saved = recovery.windows
    .flatMap(w => w.tabs)
    .find(t => t.extData?.["zen-engine"] && t.entries.at(-1)?.url == BLINK_PAGE_2);
  Assert.ok(saved, "The recovery file has the Blink tab");
  assertSavedHistory(saved, "Recovery file");
  Assert.equal(saved.zenWorkspace, workspace, "Its space is saved");

  // Restore it the way startup does, with no Blink running.
  await stopBlink();
  let restored = BrowserTestUtils.addTab(gBrowser, "about:blank");
  SessionStore.setTabState(restored, JSON.stringify(saved));
  await checkRestoredTab(restored, "Restored");
  Assert.equal(
    restored.getAttribute("zen-workspace-id"),
    workspace,
    "Restored into its space"
  );
  await removeTab(restored);
});

add_task(async function test_host_crash_keeps_history() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await blinkTabWithHistory();
  let browser = tab.linkedBrowser;
  let crashed = BrowserTestUtils.waitForEvent(browser, "ZenEngineCrashed");
  blinkBackend().killHostForTesting();
  await crashed;
  assertSavedHistory(JSON.parse(SessionStore.getTabState(tab)), "Crashed tab");
  browser.reload();
  await waitForPage(browser, BLINK_PAGE_2, "Blink two");
  Assert.ok(browser.canGoBack, "The reloaded tab can go back");
  browser.goBack();
  await waitForPage(browser, BLINK_PAGE_1, "Blink one");
  await removeTab(tab);
});

add_task(async function test_undo_close_tab() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await blinkTabWithHistory();
  let workspace = tab.getAttribute("zen-workspace-id");
  await removeTab(tab);
  let reopened = SessionStore.undoCloseTab(window, 0);
  Assert.ok(reopened, "Undo close tab reopened it");
  Assert.equal(gBrowser.selectedTab, reopened, "It is selected");
  Assert.equal(
    reopened.getAttribute("zen-workspace-id"),
    workspace,
    "It is back in its space"
  );
  await checkRestoredTab(reopened, "Undo close");
  await removeTab(reopened);
});

add_task(async function test_missing_engine_restores_in_gecko() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await blinkTabWithHistory();
  let state = SessionStore.getTabState(tab);
  await stopBlink();
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.enabled", false]],
  });
  Assert.ok(!blinkAvailable(), "Blink is now unavailable");
  let restored = BrowserTestUtils.addTab(gBrowser, "about:blank");
  let loaded = BrowserTestUtils.browserLoaded(
    restored.linkedBrowser,
    false,
    BLINK_PAGE_2
  );
  SessionStore.setTabState(restored, state);
  await BrowserTestUtils.switchTab(gBrowser, restored);
  await loaded;
  let browser = restored.linkedBrowser;
  Assert.equal(browser.localName, "browser", "Restored in Gecko");
  Assert.ok(browser.canGoBack, "With its history");
  let back = BrowserTestUtils.waitForLocationChange(gBrowser, BLINK_PAGE_1);
  browser.goBack();
  await back;
  await removeTab(restored);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_private_blink_tabs_stay_off_disk() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  // Without tracker blocking (browser.toml), private windows use Gecko.
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.allow-unblocked-trackers", true]],
  });
  let marker = `private-${Date.now()}`;
  let url1 = `${BLINK_PAGE_1}?${marker}`;
  let url2 = `${BLINK_PAGE_2}?${marker}`;
  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  let tab = gZenEngineRouter.openTab(win, url1, "blink", {});
  win.gBrowser.selectedTab = tab;
  let browser = tab.linkedBrowser;
  Assert.ok(browser.isPrivate, "A private Blink tab");
  await waitForPage(browser, url1);
  browser.loadURI(Services.io.newURI(url2), { triggeringPrincipal: SYSTEM });
  await waitForPage(browser, url2);

  await SessionSaver.run();
  let files = [
    PathUtils.join(PathUtils.profileDir, "sessionstore-backups", "recovery.jsonlz4"),
    PathUtils.join(PathUtils.profileDir, "zen-sessions.jsonlz4"),
  ];
  for (let path of files) {
    if (!(await IOUtils.exists(path))) {
      info(`${path} doesn't exist`);
      continue;
    }
    let text = JSON.stringify(await IOUtils.readJSON(path, { decompress: true }));
    Assert.ok(!text.includes(marker), `${PathUtils.filename(path)}: no private URL`);
  }
  let closed = BrowserTestUtils.waitForEvent(tab, "TabClose");
  win.gBrowser.removeTab(tab);
  await closed;
  await BrowserTestUtils.closeWindow(win);
  await SessionSaver.run();
  let text = JSON.stringify(
    await IOUtils.readJSON(files[0], { decompress: true })
  );
  Assert.ok(!text.includes(marker), "No private URL after closing the window");
  await SpecialPowers.popPrefEnv();
});
