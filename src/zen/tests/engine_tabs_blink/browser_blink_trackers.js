/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Trackers in Blink tabs: Zen's lists, settings and exceptions decide, and the
// server sees what got through. Needs a CEF with cef-request-checks.diff; with
// another one only the first task has something to check.

ChromeUtils.defineESModuleGetters(this, {
  HttpServer: "resource://testing-common/httpd.sys.mjs",
  UrlClassifierTestUtils:
    "resource://testing-common/UrlClassifierTestUtils.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

const BLOCK_TRACKERS_PREF = "zen.engines.blink.block-trackers";
const ALLOW_TRACKERS_PREF = "zen.engines.blink.allow-unblocked-trackers";

// Every name under .localhost is this machine in both engines, and a site of
// its own.
const HOSTS = ["top", "company", "clean", "tracker"].map(h => `${h}.localhost`);
const TRACKERS = "mochitest2-track-simple";
const ENTITIES = "mochitest2-trackwhite-simple";

const FEATURES = {
  emailtracking: ["blocklistTables", "allowlistTables"],
  cryptomining: ["blacklistTables", "whitelistTables"],
  fingerprinting: ["blacklistTables", "whitelistTables"],
  socialtracking: ["blacklistTables", "whitelistTables"],
  "consentmanager.annotate": ["blocklistTables", "allowlistTables"],
  "antifraud.annotate": ["blocklistTables", "allowlistTables"],
};
/** Only the tracker lists of this test, and only one feature. */
const LISTS = [
  [BLOCK_TRACKERS_PREF, true],
  [ALLOW_TRACKERS_PREF, true], // for trackingprotection.enabled
  ["urlclassifier.trackingTable", TRACKERS],
  ["urlclassifier.trackingWhitelistTable", ENTITIES],
  ...Object.entries(FEATURES).flatMap(([name, [block, entity]]) => [
    [`urlclassifier.features.${name}.${block}`, TRACKERS],
    [`urlclassifier.features.${name}.${entity}`, ENTITIES],
  ]),
  ["privacy.trackingprotection.cryptomining.enabled", false],
  ["privacy.trackingprotection.fingerprinting.enabled", false],
  ["privacy.trackingprotection.socialtracking.enabled", false],
  ["privacy.trackingprotection.emailtracking.enabled", false],
];
const TRACKING_ON = ["privacy.trackingprotection.enabled", true];

let gServer;
let gPort;
/** @type {Map<string, number>} requests by path */
let gHits = new Map();
let gRun = 0;

const PAGE = `<!DOCTYPE html><title>loading</title><body><script>
const run = location.search.slice(1);
const at = (host, what) =>
  "http://" + host + ".localhost:" + location.port + "/" + run + "/" + what;
const settle = promise => Promise.race([
  promise.catch(() => {}),
  new Promise(done => setTimeout(done, 5000)),
]);
const load = (tag, set) => settle(new Promise(done => {
  const element = Object.assign(document.createElement(tag), set);
  element.onload = element.onerror = done;
  document.body.append(element);
}));
const get = url => settle(fetch(url, { mode: "no-cors" }));
const answer = target => settle(new Promise(done => { target.onmessage = done; }));
(async () => {
  await Promise.all([
    get(at("clean", "clean")),
    get(at("tracker", "fetch")),
    get(at("tracker", "allowed/fetch")),
    get(at("clean", "redirect")),
    load("img", { src: at("tracker", "image") }),
    load("script", { src: at("tracker", "script") }),
    load("iframe", { src: at("tracker", "frame") }),
    load("link", { rel: "prefetch", href: at("tracker", "prefetch") }),
    settle(new Promise(done => {
      const socket = new WebSocket(at("tracker", "socket").replace("http", "ws"));
      socket.onopen = socket.onerror = socket.onclose = done;
    })),
    answer(new Worker("/worker.js?" + run)),
    answer(new SharedWorker("/worker.js?" + run).port),
    settle((async () => {
      const { serviceWorker } = navigator;
      const reg = await serviceWorker.register("/worker.js?" + run);
      const reply = answer(serviceWorker);
      (reg.installing || reg.waiting || reg.active).postMessage("go");
      await reply;
    })()),
  ]);
  navigator.sendBeacon(at("tracker", "beacon"), "x");
  await get(at("clean", "last"));
  document.title = "done";
})();
</script>`;

const WORKER = `
const go = async (name, reply) => {
  const url = "http://tracker.localhost:" + location.port + "/" +
    location.search.slice(1) + "/" + name;
  await fetch(url, { mode: "no-cors" }).catch(() => {});
  reply("done");
};
if (self.clients) {
  onmessage = e => e.waitUntil(go("service", m => e.source.postMessage(m)));
} else if (self.SharedWorkerGlobalScope) {
  onconnect = e => go("shared", m => e.ports[0].postMessage(m));
} else {
  go("dedicated", m => postMessage(m));
}`;

const EVERY_KIND = [
  "fetch",
  "redirected",
  "image",
  "script",
  "frame",
  "prefetch",
  "socket",
  "dedicated",
  "shared",
  "service",
  "beacon",
];

function handle(request, response) {
  let path = request.path;
  gHits.set(path, (gHits.get(path) ?? 0) + 1);
  response.setHeader("Cache-Control", "no-store");
  if (path === "/page") {
    response.setHeader("Content-Type", "text/html");
    response.write(PAGE);
  } else if (path === "/worker.js") {
    response.setHeader("Content-Type", "text/javascript");
    response.write(WORKER);
  } else if (path.endsWith("/redirect")) {
    response.setStatusLine(request.httpVersion, 302, "Found");
    response.setHeader(
      "Location",
      `http://tracker.localhost:${gPort}${path}ed`
    );
  }
}

/** Loads the page in an engine; returns the kinds that reached the server. */
async function kindsLoaded(engine, { top = "top", tab } = {}) {
  let run = `r${++gRun}`;
  let url = `http://${top}.localhost:${gPort}/page?${run}`;
  let opened = tab;
  if (tab) {
    tab.linkedBrowser.loadURI(url);
  } else if (engine === "blink") {
    opened = await openBlinkTab(url);
  } else {
    opened = await BrowserTestUtils.openNewForegroundTab(gBrowser, url);
  }
  await TestUtils.waitForCondition(
    () =>
      opened.linkedBrowser.currentURI.spec === url &&
      opened.linkedBrowser.contentTitle === "done",
    `The page finished in ${engine}`,
    100,
    300
  );
  await TestUtils.waitForTick();
  if (!tab) {
    await removeTab(opened);
  }
  let start = `/${run}/`;
  let loaded = [...gHits.keys()]
    .filter(path => path.startsWith(start))
    .map(path => path.slice(start.length));
  Assert.ok(loaded.includes("clean"), "What isn't a tracker is loaded");
  return new Set(loaded);
}

async function withPrefs(set, check) {
  await SpecialPowers.pushPrefEnv({ set });
  try {
    await check();
  } finally {
    await SpecialPowers.popPrefEnv();
  }
}

function addList(name, urls) {
  let entries = urls.map((url, i) => `a:${i + 1}:32:${url.length}\n${url}\n`);
  let pref = `test.zen.${name}`; // useTestDatabase sets one
  registerCleanupFunction(() => Services.prefs.clearUserPref(pref));
  return UrlClassifierTestUtils.useTestDatabase({
    pref,
    name,
    update: `n:1000\ni:${name}\nad:${urls.length}\n${entries.join("")}`,
  });
}

let gCanCheck = false;

add_setup(async function () {
  await setupBlink();
  gCanCheck =
    blinkAvailable() &&
    gZenEngineManager
      .getBackend("blink")
      .QueryInterface(Ci.nsIZenCefPrivacy).canCheckRequests;
  gServer = new HttpServer();
  gServer.registerPrefixHandler("/", handle);
  gServer.start(-1);
  gPort = gServer.identity.primaryPort;
  HOSTS.forEach(host => gServer.identity.add("http", host, gPort));
  registerCleanupFunction(() => new Promise(done => gServer.stop(done)));
});

add_task(async function test_default() {
  Assert.ok(
    Services.prefs.getDefaultBranch("").getBoolPref(BLOCK_TRACKERS_PREF),
    "On by default (this folder's browser.toml turns it off)"
  );
  let lines = () => gZenEnginePrivacy.computePolicy().split("\n");
  Assert.ok(lines().includes("check-trackers=0"), "Nothing is asked while it is off");
  await withPrefs([[BLOCK_TRACKERS_PREF, true]], () => {
    Assert.ok(
      lines().includes(`check-trackers=${gCanCheck ? 1 : 0}`),
      "Only asked if this CEF can do it: its host refuses to start otherwise"
    );
    if (blinkAvailable()) {
      Assert.equal(
        gZenEngineManager.blockReason("blink", true),
        "private-window",
        "Private windows stay in Gecko"
      );
    }
  });
  if (!gCanCheck) {
    info("SKIPPED the rest: no Blink, or its CEF can't check for trackers");
  }
});

add_task(async function test_missing_lists() {
  if (!gCanCheck) {
    return;
  }
  await withPrefs(
    [...LISTS, TRACKING_ON, ["urlclassifier.trackingTable", "zen-no-such-list"]],
    async () => {
      let tab = gZenEngineRouter.openTab(window, BLINK_PAGE_1, "blink", {});
      gBrowser.selectedTab = tab;
      await TestUtils.waitForCondition(
        () => gZenEngineRouter.engineOfTab(tab) === "gecko",
        "Without a list the page opens in Gecko"
      );
      Assert.equal(gZenEngineManager.blockReason("blink"), "tracker-lists");
      await removeTab(tab);
    }
  );
  await addList(TRACKERS, ["tracker.localhost/"]);
  await addList(ENTITIES, ["company.localhost/?resource=tracker.localhost"]);
  await withPrefs([...LISTS, TRACKING_ON], async () => {
    Services.obs.notifyObservers(null, "safebrowsing-update-finished", "test");
    await TestUtils.waitForCondition(
      () => blinkAvailable(),
      "Blink is back once the lists are there"
    );
  });
});

add_task(async function test_blocked_and_allowed() {
  if (!gCanCheck) {
    return;
  }
  await withPrefs(LISTS, async () => {
    let loaded = await kindsLoaded("blink");
    for (let kind of EVERY_KIND) {
      Assert.ok(loaded.has(kind), `Protection off: ${kind} is loaded`);
    }
  });
  await withPrefs([...LISTS, TRACKING_ON], async () => {
    let loaded = await kindsLoaded("blink");
    for (let kind of EVERY_KIND) {
      Assert.ok(!loaded.has(kind), `Tracking list: ${kind} is blocked`);
    }
    let gecko = await kindsLoaded("gecko");
    for (let kind of ["fetch", "redirected", "image", "script", "frame"]) {
      Assert.equal(loaded.has(kind), gecko.has(kind), `As in Gecko: ${kind}`);
    }

    loaded = await kindsLoaded("blink", { top: "company" });
    gecko = await kindsLoaded("gecko", { top: "company" });
    Assert.ok(
      loaded.has("fetch") && loaded.has("frame") && gecko.has("fetch"),
      "A company's own sites are allowed, as in Gecko"
    );
  });
});

add_task(async function test_exceptions() {
  if (!gCanCheck) {
    return;
  }
  await withPrefs([...LISTS, TRACKING_ON], async () => {
    let tab = await openBlinkTab(BLINK_PAGE_1);
    await withPrefs(
      [
        [
          "urlclassifier.trackingSkipURLs",
          "*://tracker.localhost/*/allowed/*",
        ],
      ],
      async () => {
        let loaded = await kindsLoaded("blink", { tab });
        Assert.ok(loaded.has("allowed/fetch"), "One path is excepted");
        Assert.ok(!loaded.has("fetch"), "The rest of the host isn't");
      }
    );

    let uri = Services.io.newURI(`http://top.localhost:${gPort}/`);
    let principal = Services.scriptSecurityManager.createContentPrincipal(uri, {});
    let key = Cc["@mozilla.org/content-blocking-allow-list;1"]
      .getService(Ci.nsIContentBlockingAllowList)
      .computeContentBlockingAllowListPrincipal(principal);
    Services.perms.addFromPrincipal(
      key,
      "trackingprotection",
      Services.perms.ALLOW_ACTION
    );
    Assert.ok(
      (await kindsLoaded("blink", { tab })).has("fetch"),
      "Protection turned off for the site"
    );
    Services.perms.removeFromPrincipal(key, "trackingprotection");
    Assert.ok(
      !(await kindsLoaded("blink", { tab })).has("fetch"),
      "Turned on again: the host forgot its verdicts"
    );

    await withPrefs(
      [["privacy.trackingprotection.enabled", false]],
      async () => {
        Assert.ok(
          (await kindsLoaded("blink", { tab })).has("fetch"),
          "An open tab follows the setting"
        );
      }
    );
    await removeTab(tab);
  });
});

add_task(async function test_fingerprinting_spares_images() {
  if (!gCanCheck) {
    return;
  }
  await withPrefs(
    [...LISTS, ["privacy.trackingprotection.fingerprinting.enabled", true]],
    async () => {
      let loaded = await kindsLoaded("blink");
      Assert.ok(!loaded.has("script"), "A fingerprinting script is blocked");
      Assert.ok(loaded.has("image"), "An image can't fingerprint");
    }
  );
});
