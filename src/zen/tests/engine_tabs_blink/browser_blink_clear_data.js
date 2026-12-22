/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Zen's data clearing reaches Blink: in a running host, for one site, for
// everything, and for a container; and on disk once no Blink tab is open.

const DATA = BLINK_BASE + "blink_privacy.sjs?data";
const OTHER_SITE = DATA.replace("127.0.0.1", "localhost");
const KEPT = { cookie: "zen=kept", ls: "kept" };
const NOTHING = { cookie: "", ls: null };
const { CLEAR_COOKIES_AND_SITE_DATA, CLEAR_HISTORY, CLEAR_ALL_CACHES } =
  Ci.nsIClearDataService;
const FLAGS = CLEAR_COOKIES_AND_SITE_DATA | CLEAR_HISTORY | CLEAR_ALL_CACHES;

add_setup(setupBlink);

let visits = 0;
/** What the page finds stored. It then stores it (again). */
async function visit(browser, url) {
  let spec = `${url}&${++visits}`;
  browser.fixupAndLoadURIString(spec, {});
  await TestUtils.waitForCondition(
    () =>
      browser.currentURI.spec === spec && browser.contentTitle.startsWith("{"),
    `Visited ${spec}`,
    100,
    300
  );
  return JSON.parse(browser.contentTitle);
}

function clear(method, ...args) {
  return new Promise(resolve =>
    Services.clearData[method](...args, FLAGS, {
      onDataDeleted: resolve,
    })
  );
}

function blinkFile(...names) {
  return PathUtils.join(PathUtils.profileDir, "engines", "blink", ...names);
}

async function hostGone() {
  await TestUtils.waitForCondition(
    () => blinkBackend().hostPid === 0,
    "The host was stopped"
  );
}

add_task(async function test_clear_with_a_tab_open() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  await visit(browser, DATA);
  await visit(browser, OTHER_SITE);
  Assert.deepEqual(await visit(browser, DATA), KEPT, "Blink stores data");

  Assert.equal(await clear("deleteDataFromSite", "127.0.0.1", {}, true), 0);
  Assert.deepEqual(await visit(browser, DATA), NOTHING, "The site was forgotten");
  Assert.deepEqual(await visit(browser, OTHER_SITE), KEPT, "The other wasn't");

  let hourAgo = (Date.now() - 3600 * 1000) * 1000;
  Assert.equal(
    await clear("deleteDataInTimeRange", hourAgo, Date.now() * 1000, true),
    0
  );
  Assert.deepEqual(await visit(browser, DATA), NOTHING, "The last hour is gone");

  Assert.equal(await clear("deleteData"), 0);
  Assert.deepEqual(await visit(browser, OTHER_SITE), NOTHING, "All is gone");
  Assert.greater(blinkBackend().hostPid, 0, "The tab stayed open");
  await removeTab(tab);
});

add_task(async function test_clear_without_tabs() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  await visit(tab.linkedBrowser, DATA);
  await removeTab(tab);
  Assert.equal(await clear("deleteData"), 0);
  await hostGone();
  for (let name of ["Local Storage", "Cookies", "History", "Cache"]) {
    for (let dir of ["Default", "ctx-0"]) {
      Assert.ok(!(await IOUtils.exists(blinkFile(dir, name))), `No ${dir}/${name}`);
    }
  }

  // One site, with the host not running: it starts, clears and stops.
  tab = await openBlinkTab(BLINK_PAGE_1);
  await visit(tab.linkedBrowser, DATA);
  await visit(tab.linkedBrowser, OTHER_SITE);
  await removeTab(tab);
  gZenEngineManager.shutdown("blink");
  Assert.equal(await clear("deleteDataFromSite", "127.0.0.1", {}, false), 0);
  await hostGone();
  Assert.equal(await clear("deleteDataFromSite", "127.0.0.1", {}, true), 0);
  await hostGone();
  tab = await openBlinkTab(BLINK_PAGE_1);
  Assert.deepEqual(await visit(tab.linkedBrowser, DATA), NOTHING, "Forgotten");
  Assert.deepEqual(await visit(tab.linkedBrowser, OTHER_SITE), KEPT, "Kept");
  await removeTab(tab);
});

add_task(async function test_removed_container() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = gZenEngineRouter.openTab(window, BLINK_PAGE_1, "blink", {
    userContextId: 4,
  });
  gBrowser.selectedTab = tab;
  await waitForPage(tab.linkedBrowser, BLINK_PAGE_1, "Blink one");
  await visit(tab.linkedBrowser, DATA);
  await removeTab(tab);
  Assert.ok(await IOUtils.exists(blinkFile("ctx-4", "Local Storage")), "Stored");
  await new Promise(resolve =>
    Services.clearData.deleteDataFromOriginAttributesPattern(
      { userContextId: 4 },
      { onDataDeleted: resolve }
    )
  );
  Assert.ok(!(await IOUtils.exists(blinkFile("ctx-4", "Local Storage"))), "Gone");
});
