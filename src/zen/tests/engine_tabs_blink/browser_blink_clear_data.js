/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Zen's data clearing reaches Blink: in a running host, for one site, for
// everything, and for a container; on disk once no Blink tab is open; and when
// the browser quits.

const { Sanitizer } = ChromeUtils.importESModule(
  "resource:///modules/Sanitizer.sys.mjs"
);
const DATA = BLINK_BASE + "blink_privacy.sjs?data";
const OTHER_BASE = startOtherSite();
const OTHER_SITE = OTHER_BASE + "blink_privacy.sjs?data";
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

/** What the Sanitizer does at quit. No Blink tab may be open. */
async function quitClearing(...items) {
  let set = Object.keys(Sanitizer.items).map(item => [
    `privacy.clearOnShutdown_v2.${item}`,
    items.includes(item),
  ]);
  set.push(["privacy.sanitize.sanitizeOnShutdown", true]);
  await SpecialPowers.pushPrefEnv({ set });
  await Sanitizer.runSanitizeOnShutdown();
  await SpecialPowers.popPrefEnv();
  Assert.equal(blinkBackend().hostPid, 0, "No host is left running");
  Assert.ok(
    !(await IOUtils.exists(blinkFile("clear-on-stop.json"))),
    "Nothing is left to delete"
  );
}

// The sites are only known to Blink: Gecko never opened them.
add_task(async function test_clear_at_quit() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  await visit(tab.linkedBrowser, DATA);
  await visit(tab.linkedBrowser, OTHER_SITE);
  await removeTab(tab);
  await quitClearing("cookiesAndStorage");

  tab = await openBlinkTab(BLINK_PAGE_1);
  Assert.deepEqual(await visit(tab.linkedBrowser, DATA), NOTHING, "Cleared");
  Assert.deepEqual(await visit(tab.linkedBrowser, OTHER_SITE), NOTHING, "Both");
  await removeTab(tab);

  const principal =
    Services.scriptSecurityManager.createContentPrincipalFromOrigin(
      new URL(OTHER_BASE).origin
    );
  const EXCEPTION = "persist-data-on-shutdown";
  Services.perms.addFromPrincipal(
    principal,
    EXCEPTION,
    Ci.nsIPermissionManager.ALLOW_ACTION
  );
  registerCleanupFunction(() =>
    Services.perms.removeFromPrincipal(principal, EXCEPTION)
  );
  await quitClearing("cookiesAndStorage");
  Services.perms.removeFromPrincipal(principal, EXCEPTION);
  tab = await openBlinkTab(BLINK_PAGE_1);
  Assert.deepEqual(await visit(tab.linkedBrowser, DATA), NOTHING, "Cleared");
  Assert.equal(
    (await visit(tab.linkedBrowser, OTHER_SITE)).cookie,
    KEPT.cookie,
    "An excepted site keeps its cookies"
  );
  await removeTab(tab);
});

add_task(async function test_segmentation_platform() {
  if (!blinkAvailable()) {
    return;
  }
  // Our host turns it off, so an earlier version's data stands in for it.
  let tab = await openBlinkTab(BLINK_PAGE_1);
  Assert.ok(
    !(await IOUtils.exists(blinkFile("segmentation_platform", "ukm_db"))),
    "Chromium doesn't write page URLs there"
  );
  await removeTab(tab);
  gZenEngineManager.shutdown("blink");
  await hostGone();
  let file = blinkFile("segmentation_platform", "ukm_db");
  let write = async () => {
    await IOUtils.makeDirectory(PathUtils.parent(file));
    await IOUtils.writeUTF8(file, "https://example.com/");
  };

  await write();
  // (Clearing cookies may delete it too: Firefox then also clears the new tab
  // page's container, and the database isn't per container.)
  await quitClearing("browsingHistoryAndDownloads");
  Assert.ok(!(await IOUtils.exists(file)), "Clearing history at quit deletes it");

  await write();
  Assert.equal(await clear("deleteData"), 0);
  Assert.ok(!(await IOUtils.exists(file)), "Clearing everything deletes it");
});
