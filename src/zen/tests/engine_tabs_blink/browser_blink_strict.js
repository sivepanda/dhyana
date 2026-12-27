/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Strict tracking protection: Blink tabs work with it, take the same tracking
// parameters off links as Gecko tabs, and say what is missing if they can't
// be used, with a button that allows them.

ChromeUtils.defineESModuleGetters(this, {
  HttpServer: "resource://testing-common/httpd.sys.mjs",
  PermissionTestUtils: "resource://testing-common/PermissionTestUtils.sys.mjs",
  gZenEnginePrivacy:
    "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

const BLOCK_TRACKERS_PREF = "zen.engines.blink.block-trackers";
const ALLOW_PREF = "zen.engines.blink.allow-without";
const CATEGORY_PREF = "browser.contentblocking.category";
const TOAST_BUTTON = "zen-engine-blink-allow-button";
const PARAMETER = "zenclid";

/** Every list the features use, as ones that are built in, so never missing. */
const BUILT_IN_LISTS = [
  "trackingTable",
  "trackingWhitelistTable",
  "features.emailtracking.blocklistTables",
  "features.emailtracking.allowlistTables",
  "features.cryptomining.blacklistTables",
  "features.cryptomining.whitelistTables",
  "features.fingerprinting.blacklistTables",
  "features.fingerprinting.whitelistTables",
  "features.socialtracking.blacklistTables",
  "features.socialtracking.whitelistTables",
  "features.consentmanager.annotate.blocklistTables",
  "features.consentmanager.annotate.allowlistTables",
  "features.antifraud.annotate.blocklistTables",
  "features.antifraud.annotate.allowlistTables",
].map(name => [
  `urlclassifier.${name}`,
  /white|allow|entity/i.test(name)
    ? "moztest-trackwhite-simple"
    : "moztest-track-simple",
]);

let gPort;
let gCanCheck = false;
/** @type {string[]} "host/path?query" of each request */
let gSeen = [];

const at = (host, path) => `http://${host}.localhost:${gPort}${path}`;

function handle(request, response) {
  let query = request.queryString;
  gSeen.push(`${request.host}${request.path}?${query}`);
  response.setHeader("Cache-Control", "no-store");
  if (request.path === "/redirect") {
    response.setStatusLine(request.httpVersion, 302, "Found");
    response.setHeader("Location", decodeURIComponent(query));
    return;
  }
  response.setHeader("Content-Type", "text/html");
  response.write(
    request.path === "/go"
      ? `<!DOCTYPE html><title>going</title><script>
           onload = () => setTimeout(() => {
             location.href = decodeURIComponent(location.search.slice(1));
           });
         </script>`
      : "<!DOCTYPE html><title>landed</title>"
  );
}

add_setup(async function () {
  await setupBlink();
  gCanCheck =
    blinkAvailable() &&
    gZenEngineManager.getBackend("blink").QueryInterface(Ci.nsIZenCefPrivacy)
      .canCheckRequests;
  let server = new HttpServer();
  server.registerPrefixHandler("/", handle);
  server.start(-1);
  gPort = server.identity.primaryPort;
  for (let host of ["one", "sub.one", "two", "excepted"]) {
    server.identity.add("http", `${host}.localhost`, gPort);
  }
  registerCleanupFunction(async () => {
    Services.prefs.clearUserPref(CATEGORY_PREF);
    await new Promise(done => server.stop(done));
  });
});

/** Runs a check with strict protection, turned on as the user does. */
async function withStrict(prefs, check) {
  await SpecialPowers.pushPrefEnv({ set: [...BUILT_IN_LISTS, ...prefs] });
  Services.prefs.setStringPref(CATEGORY_PREF, "strict");
  await TestUtils.waitForCondition(
    () =>
      Services.prefs.getBoolPref("privacy.trackingprotection.enabled") &&
      Services.prefs.getBoolPref("privacy.query_stripping.enabled"),
    "Strict protection is on"
  );
  try {
    await check();
  } finally {
    Services.prefs.setStringPref(CATEGORY_PREF, "standard");
    await TestUtils.waitForCondition(
      () => !Services.prefs.getBoolPref("privacy.trackingprotection.enabled"),
      "Strict protection is off"
    );
    await SpecialPowers.popPrefEnv();
  }
}

/** Where a tab of an engine ends up. */
async function landing(engine, url) {
  gSeen = [];
  let tab = gZenEngineRouter.openTab(window, url, engine, {});
  gBrowser.selectedTab = tab;
  if (engine === "gecko") {
    tab.linkedBrowser.fixupAndLoadURIString(url, {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
  }
  await TestUtils.waitForCondition(
    () => tab.linkedBrowser.contentTitle === "landed",
    `${url} landed in ${engine}`,
    100,
    300
  );
  Assert.equal(gZenEngineRouter.engineOfTab(tab), engine, `Still in ${engine}`);
  let { spec } = tab.linkedBrowser.currentURI;
  await removeTab(tab);
  Assert.ok(
    gSeen.includes(spec.replace("http://", "").replace(`:${gPort}`, "")),
    "The server saw the URL in the address bar"
  );
  return spec;
}

add_task(async function test_strict_can_use_blink() {
  if (!gCanCheck) {
    ok(true, "No Blink, or its CEF can't check for trackers");
    return;
  }
  await withStrict([[BLOCK_TRACKERS_PREF, true]], () => {
    Assert.equal(gZenEngineManager.blockReason("blink"), null, "Not blocked");
    let lines = gZenEnginePrivacy.computePolicy().split("\n");
    Assert.ok(lines.includes("check-trackers=1"), "Trackers are blocked");
    Assert.ok(lines.includes("strip-queries=1"), "Links are cleaned");
    Assert.ok(lines.includes("strip-queries.private=1"), "in private too");
    let { canProtectNormalWindows } = gZenEngineManager
      .getBackend("blink")
      .QueryInterface(Ci.nsIZenCefPrivacy);
    Assert.equal(
      lines.includes("fingerprinting=1"),
      canProtectNormalWindows,
      "Fingerprinting protection, if this CEF has it"
    );
  });
  let lines = gZenEnginePrivacy.computePolicy().split("\n");
  Assert.ok(lines.includes("strip-queries=0"), "Not with standard protection");
  Assert.ok(!lines.includes("fingerprinting=1"), "nor that");
});

add_task(async function test_same_links_as_gecko() {
  if (!gCanCheck) {
    return;
  }
  const PREFS = [
    [BLOCK_TRACKERS_PREF, true],
    ["privacy.query_stripping.strip_list", PARAMETER],
    ["privacy.query_stripping.allow_list", "excepted.localhost"],
  ];
  const DIRTY = `/page?a=1&${PARAMETER}=x&b`;
  const CLEAN = "/page?a=1&b";
  let to = (path, url) => `${path}?${encodeURIComponent(url)}`;
  await withStrict(PREFS, async () => {
    for (let [what, url, expected] of [
      ["an address", at("one", DIRTY), at("one", CLEAN)],
      ["an excepted site", at("excepted", DIRTY), at("excepted", DIRTY)],
      [
        "a page's link to another site",
        at("one", to("/go", at("two", DIRTY))),
        at("two", CLEAN),
      ],
      [
        "a page's link to its own site",
        at("sub.one", to("/go", at("one", DIRTY))),
        at("one", DIRTY),
      ],
      [
        "a redirect to another site",
        at("one", to("/redirect", at("two", DIRTY))),
        at("two", CLEAN),
      ],
      [
        "a redirect in the same site",
        at("sub.one", to("/redirect", at("one", DIRTY))),
        at("one", DIRTY),
      ],
    ]) {
      Assert.equal(await landing("gecko", url), expected, `Gecko: ${what}`);
      Assert.equal(await landing("blink", url), expected, `Blink: ${what}`);
    }

    // As the switch in the site panel does.
    let principal = Cc["@mozilla.org/content-blocking-allow-list;1"]
      .getService(Ci.nsIContentBlockingAllowList)
      .computeContentBlockingAllowListPrincipal(
        Services.scriptSecurityManager.createContentPrincipal(
          Services.io.newURI(at("two", "/")),
          {}
        )
      );
    PermissionTestUtils.add(
      principal,
      "trackingprotection",
      Services.perms.ALLOW_ACTION
    );
    for (let engine of ["gecko", "blink"]) {
      for (let url of [
        at("two", DIRTY),
        at("one", to("/go", at("two", DIRTY))),
        at("one", to("/redirect", at("two", DIRTY))),
      ]) {
        Assert.equal(
          await landing(engine, url),
          at("two", DIRTY),
          `Protection is off for the site in ${engine}: ${url}`
        );
      }
    }
    PermissionTestUtils.remove(principal, "trackingprotection");
  });
  Assert.equal(
    await landing("blink", at("one", DIRTY)),
    at("one", DIRTY),
    "Nothing changes with standard protection"
  );
});

add_task(async function test_button_allows_what_is_missing() {
  if (!blinkAvailable()) {
    return;
  }
  // As in this folder's browser.toml, trackers aren't blocked.
  await withStrict([[ALLOW_PREF, ""]], async () => {
    let reason = gCanCheck ? "trackers-off" : "trackers";
    Assert.equal(gZenEngineManager.blockReason("blink"), reason);
    let rule = gZenEngineRouter.addRule({
      match: "127.0.0.1",
      engine: "blink",
    });
    let tab = gBrowser.addTrustedTab(BLINK_PAGE_1);
    gBrowser.selectedTab = tab;
    Assert.equal(gZenEngineRouter.engineOfTab(tab), "gecko", "In Gecko");
    let button = await TestUtils.waitForCondition(
      () => document.getElementById(TOAST_BUTTON),
      "The message has a button"
    );
    let toast = button.closest(".zen-toast");
    await document.l10n.translateFragment(toast);
    Assert.equal(
      toast.querySelector(".description").dataset.l10nId,
      `zen-engine-blink-blocked-${reason}`,
      "It says what is missing"
    );
    Assert.ok(toast.querySelector(".description").textContent, "in words");
    let text = button.querySelector(".toolbarbutton-text");
    Assert.ok(BrowserTestUtils.isVisible(text), "The button's text is shown");
    let { right, left } = toast.getBoundingClientRect();
    Assert.ok(left >= 0 && right <= window.innerWidth, "It all fits");

    gZenEngineRouter.updateTabContextMenu(window, tab);
    let item = document.querySelector(
      '#context_zenReopenInEngine [data-engine="blink"]'
    );
    Assert.ok(!item.hidden && !item.disabled, "The menu offers it too");

    button.doCommand();
    await waitForPage(tab.linkedBrowser, BLINK_PAGE_1, "Blink one");
    Assert.equal(gZenEngineRouter.engineOfTab(tab), "blink", "Moved to Blink");
    Assert.equal(Services.prefs.getStringPref(ALLOW_PREF), reason);
    Assert.equal(
      gZenEngineManager.blockReason("blink", true),
      `private-${reason}`,
      "Private windows aren't included"
    );

    Services.prefs.setStringPref(ALLOW_PREF, "");
    await TestUtils.waitForCondition(
      () => gZenEngineRouter.engineOfTab(tab) === "gecko",
      "Taking it back moves the tab to Gecko"
    );
    gZenEngineRouter.removeRule(rule.id);
    await removeTab(tab);
  });
});
