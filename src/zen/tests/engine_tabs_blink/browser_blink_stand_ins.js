/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// What blocked trackers get instead, in both engines: the files of Firefox's
// webcompat extension, and placeholders for embeds. Local servers only.
// Needs a CEF with cef-request-checks.diff.

ChromeUtils.defineESModuleGetters(this, {
  HttpServer: "resource://testing-common/httpd.sys.mjs",
  UrlClassifierTestUtils:
    "resource://testing-common/UrlClassifierTestUtils.sys.mjs",
  gZenEngineStandIns:
    "resource:///modules/zen/enginetabs/ZenEngineStandIns.sys.mjs",
});

const LIST = "mochitest1-track-simple";
const NO_LIST = "mochitest1-trackwhite-simple";
const TEST_SHIMS_PREF = "extensions.webcompat.test_shims";
const PREFS = [
  ["zen.engines.blink.block-trackers", true],
  ["zen.engines.blink.allow-unblocked-trackers", true],
  ["privacy.trackingprotection.enabled", true],
  ["privacy.antitracking.enableWebcompat", true],
  ["extensions.webcompat.enable_shims", true],
  ["extensions.webcompat.smartblockEmbeds.enabled", true],
  ["extensions.background.idle.timeout", 300000],
  ["security.notification_enable_delay", 0],
  ["urlclassifier.trackingTable", LIST],
  ["urlclassifier.trackingWhitelistTable", NO_LIST],
  ...[
    ["emailtracking", "blocklistTables", "allowlistTables"],
    ["cryptomining", "blacklistTables", "whitelistTables"],
    ["fingerprinting", "blacklistTables", "whitelistTables"],
    ["socialtracking", "blacklistTables", "whitelistTables"],
    ["consentmanager.annotate", "blocklistTables", "allowlistTables"],
    ["antifraud.annotate", "blocklistTables", "allowlistTables"],
  ].flatMap(([name, block, allow]) => [
    [`urlclassifier.features.${name}.${block}`, LIST],
    [`urlclassifier.features.${name}.${allow}`, NO_LIST],
  ]),
  // The embed's own address is https and not of this test. Nothing goes there.
  ["network.proxy.type", 1],
  ["network.proxy.ssl", "127.0.0.1"],
  ["network.proxy.ssl_port", 9],
];

const tracker = path => `*://tracker.localhost/${path}`;
const SHIMS = [
  {
    id: "TestAnalytics",
    platform: "all",
    name: "Test analytics",
    bug: "1",
    file: "google-analytics-legacy.js",
    matches: [
      tracker("analytics.js*"),
      {
        patterns: [tracker("pixel*")],
        types: ["image"],
        target: "tracking-pixel.png",
      },
      {
        patterns: [tracker("ads*")],
        types: ["xmlhttprequest"],
        target: "vast2.xml",
      },
      {
        patterns: [tracker("frame*")],
        types: ["sub_frame"],
        target: "empty-page.html",
      },
    ],
    onlyIfBlockedByETP: true,
  },
  {
    id: "TestElsewhere",
    platform: "all",
    name: "Not on this site",
    bug: "1",
    file: "empty-script.js",
    notHosts: ["top.localhost"],
    matches: [tracker("elsewhere.js*")],
    onlyIfBlockedByETP: true,
  },
  {
    id: "TestAndroid",
    platform: "android",
    name: "Not on desktops",
    bug: "1",
    file: "empty-script.js",
    matches: [tracker("android.js*")],
    onlyIfBlockedByETP: true,
  },
  {
    id: "EmbedTestShim",
    platform: "desktop",
    name: "Test embed",
    bug: "1",
    runFirst: "embed-test-shim.js",
    file: "empty-script.js",
    matches: [tracker("embed.js*")],
    logos: ["instagram.svg"],
    needsShimHelpers: [
      "embedClicked",
      "smartblockGetFluentString",
      "shouldShowEmbedContentInPlaceholders",
    ],
    isSmartblockEmbedShim: true,
    onlyIfBlockedByETP: true,
    unblocksOnOptIn: [tracker("embed*")],
  },
];

const PAGE = `<!DOCTYPE html><title>loading</title><body><script>
const at = what => "http://tracker.localhost:" + location.port + "/" + what;
const load = (tag, set) => new Promise(done => {
  const element = document.createElement(tag);
  for (const name in set) {
    element.setAttribute(name, set[name]);
  }
  element.onload = () => done(element);
  element.onerror = () => done(null);
  document.body.append(element);
});
(async () => {
  const script = async (name, set) =>
    !!(await load("script", { src: at(name), ...set }));
  const out = {};
  out.script = await script("analytics.js?1");
  out.works = typeof window._gaq;
  out.cors = await script("analytics.js?2", { crossorigin: "anonymous" });
  out.integrity = await script("analytics.js?3", {
    crossorigin: "anonymous",
    integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  });
  out.module = await script("analytics.js?4", { type: "module" });
  out.elsewhere = await script("elsewhere.js");
  out.android = await script("android.js");
  out.other = await script("other.js");
  const image = await load("img", { src: at("pixel.gif") });
  out.image = image && image.naturalWidth;
  out.ads = await fetch(at("ads")).then(
    async r => r.status + " " + (await r.text()).includes("VAST"),
    () => "failed"
  );
  await load("iframe", { src: at("frame") });
  document.title = JSON.stringify(out);
})();
</script>`;

const EMBED_PAGE = `<!DOCTYPE html><title>loading</title>
<body style="margin: 0"><div class="broken-embed-content">
<a href="https://example.com/post">A post</a></div><script>
const at = what => "http://tracker.localhost:" + location.port + "/" + what;
const state = () => {
  const placeholder = document.querySelector(".shimmed-embedded-content");
  document.title = !placeholder
    ? "embed"
    : placeholder.offsetHeight > 100 && !placeholder.shadowRoot
      ? "placeholder"
      : "loading";
};
new MutationObserver(state).observe(document.body, { childList: true, subtree: true });
onresize = state;
onkeydown = () => fetch(at("embed-data"), { mode: "no-cors" }).catch(() => {});
const s = document.createElement("script");
s.src = at("embed.js");
document.body.append(s);
</script>`;

let gServer;
let gPort;
let gHits = [];
let gCanCheck = false;

function handle(request, response) {
  gHits.push(request.path);
  response.setHeader("Cache-Control", "no-store");
  if (request.path.startsWith("/page") || request.path === "/post") {
    response.setHeader("Content-Type", "text/html");
    response.write(request.path === "/post" ? EMBED_PAGE : PAGE);
  }
}

const trackerHits = () =>
  gHits.filter(path => !["/page", "/post", "/favicon.ico"].includes(path));

async function inExtension(args, command) {
  let { extension } = WebExtensionPolicy.getByID("webcompat@mozilla.org");
  await extension.promiseBackgroundStarted();
  return SpecialPowers.spawn(
    extension.backgroundContext.xulBrowser,
    args,
    command
  );
}

async function open(engine, path, isDone) {
  let url = `http://top.localhost:${gPort}${path}`;
  let tab =
    engine === "blink"
      ? await openBlinkTab(url)
      : await BrowserTestUtils.openNewForegroundTab(gBrowser, url);
  await waitForTitle(tab, isDone);
  return tab;
}

function waitForTitle(tab, isDone) {
  return TestUtils.waitForCondition(
    () => isDone(tab.linkedBrowser.contentTitle),
    `The page is done (${tab.linkedBrowser.contentTitle})`,
    100,
    200
  );
}

function addList(name, urls) {
  let entries = urls.map((url, i) => `a:${i + 1}:32:${url.length}\n${url}\n`);
  let pref = `test.zen.${name}`;
  registerCleanupFunction(() => Services.prefs.clearUserPref(pref));
  return UrlClassifierTestUtils.useTestDatabase({
    pref,
    name,
    update: `n:1000\ni:${name}\nad:${urls.length}\n${entries.join("")}`,
  });
}

add_setup(async function () {
  await setupBlink();
  gCanCheck =
    blinkAvailable() &&
    gZenEngineManager.getBackend("blink").QueryInterface(Ci.nsIZenCefPrivacy)
      .canCheckRequests;
  if (!gCanCheck) {
    Assert.ok(true, "SKIPPED: no Blink, or its CEF can't check for trackers");
    return;
  }
  gServer = new HttpServer();
  gServer.registerPrefixHandler("/", handle);
  gServer.start(-1);
  gPort = gServer.identity.primaryPort;
  for (let host of ["top", "tracker"]) {
    gServer.identity.add("http", `${host}.localhost`, gPort);
  }
  registerCleanupFunction(() => new Promise(done => gServer.stop(done)));
  await addList(LIST, ["tracker.localhost/"]);
  await addList(NO_LIST, ["nobody.localhost/?resource=nothing.localhost"]);
  await SpecialPowers.pushPrefEnv({ set: PREFS });
  Services.obs.notifyObservers(null, "safebrowsing-update-finished", "test");
  await TestUtils.waitForCondition(
    () => blinkAvailable(),
    "Blink is available"
  );
});

add_task(async function test_shipped_list() {
  if (!gCanCheck) {
    return;
  }
  let ask = (url, kind, topHost = "a.test") =>
    gZenEngineStandIns.standInFor({ url, kind, topHost, isPrivate: false });
  let script = await ask("https://www.google-analytics.com/analytics.js", 1);
  let file = await (
    await fetch("resource://webcompat/shims/google-analytics-legacy.js").catch(
      () => null
    )
  )?.text();
  Assert.ok(
    script?.startsWith("text/javascript\n"),
    "A script Firefox replaces"
  );
  if (file) {
    Assert.ok(script.endsWith(file), "With the extension's own file");
  }
  Assert.equal(
    await ask("https://www.google-analytics.com/analytics.js", 4),
    null,
    "Not as a picture"
  );
  let pixel = await ask("https://ads.stickyadstv.com/auto-user-sync?1", 4);
  Assert.ok(
    pixel?.startsWith("image/png;base64\n"),
    "A target that is an address of another entry"
  );
  Assert.equal(
    await ask("https://unknown.test/x.js", 1),
    null,
    "Not in the list"
  );
  let embed = await ask("https://www.instagram.com/embed.js", 1);
  Assert.ok(
    embed?.includes("embedHelperLib") &&
      !embed.includes("smartblock.firefox.etp"),
    "An embed brings its scripts and its logo"
  );
  Assert.less(embed.length, 60000, "They fit into a message to the host");
  await SpecialPowers.pushPrefEnv({
    set: [["extensions.webcompat.disabled_shims.InstagramEmbed", true]],
  });
  Assert.equal(
    await ask("https://www.instagram.com/embed.js", 1),
    null,
    "Firefox's setting for one of them counts"
  );
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_as_in_gecko() {
  if (!gCanCheck) {
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [[TEST_SHIMS_PREF, JSON.stringify(SHIMS)]],
  });
  await inExtension([SHIMS], async shims => {
    await content.wrappedJSObject.shims.ready();
    await content.wrappedJSObject.shims._updateShims(
      Cu.cloneInto(shims, content)
    );
  });
  registerCleanupFunction(() =>
    inExtension([], () => content.wrappedJSObject._downgradeForTesting())
  );

  let results = {};
  for (let engine of ["gecko", "blink"]) {
    gHits = [];
    let tab = await open(engine, "/page", title => title.startsWith("{"));
    results[engine] = JSON.parse(tab.linkedBrowser.contentTitle);
    Assert.deepEqual(trackerHits(), [], `${engine}: the tracker hears nothing`);
    await removeTab(tab);
  }
  Assert.deepEqual(results.blink, results.gecko, "The same in both engines");
  Assert.deepEqual(
    results.blink,
    {
      script: true,
      works: "object",
      cors: true,
      integrity: false,
      module: true,
      elsewhere: false,
      android: false,
      other: false,
      image: 1,
      ads: "200 true",
    },
    "Stand-ins where there are any, and blocked where not"
  );
});

add_task(async function test_embed() {
  if (!gCanCheck) {
    return;
  }
  let gecko = await open("gecko", "/post", title => title === "placeholder");
  await removeTab(gecko);

  gHits = [];
  let tab = await open("blink", "/post", title => title === "placeholder");
  let browser = tab.linkedBrowser;
  Assert.ok(true, "A placeholder in both engines, closed to the page");
  Assert.deepEqual(trackerHits(), [], "The tracker hears nothing");

  // The button is somewhere in the middle of the placeholder.
  let shown = () =>
    PopupNotifications.getNotification("zen-engine-embed", browser);
  for (let y = 60; y < 230 && !shown(); y += 12) {
    EventUtils.synthesizeMouse(browser, 200, y, {}, window);
    await TestUtils.waitForCondition(shown, "", 50, 6).catch(() => {});
  }
  let notification = shown();
  Assert.ok(notification, "A click on it asks, outside the page");
  Assert.equal(browser.contentTitle, "placeholder", "Nothing has changed yet");
  Assert.stringContains(notification.message, "Test", "It says who");
  Assert.equal(notification.options.name, "top.localhost", "And where");

  notification.mainAction.callback();
  notification.remove();
  await waitForTitle(tab, title => title === "embed");
  Assert.ok(true, "The page has its own content back");
  browser.focus();
  await TestUtils.waitForCondition(() => {
    EventUtils.synthesizeKey("a", {}, window);
    return gHits.includes("/embed-data");
  }, "What the embed needs is let through now");
  await removeTab(tab);

  tab = await open("blink", "/post", title => title !== "loading");
  await TestUtils.waitForCondition(
    () => gHits.includes("/embed.js"),
    "Also when the page is loaded again"
  );
  await removeTab(tab);
});
