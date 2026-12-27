/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Blink tabs follow Zen's privacy settings: what is sent to the host, when
// Blink must not be used at all, and that real pages see the difference.

ChromeUtils.defineESModuleGetters(this, {
  SafeBrowsing: "resource://gre/modules/SafeBrowsing.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

const ECHO = BLINK_BASE + "blink_privacy.sjs";
// This folder's browser.toml turns tracker blocking off.
const PRIVATE_REASON = "private-trackers-off";
const ALLOW_TRACKERS_PREF = "zen.engines.blink.allow-unblocked-trackers";

add_setup(setupBlink);

function policy() {
  return Object.fromEntries(
    gZenEnginePrivacy
      .computePolicy()
      .split("\n")
      .map(line => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ])
  );
}

/** Runs a check with some prefs set. */
async function withPrefs(set, check) {
  await SpecialPowers.pushPrefEnv({ set });
  try {
    await check();
  } finally {
    await SpecialPowers.popPrefEnv();
  }
}

/** The JSON a test page puts in its title. */
async function titleData(browser, what) {
  await TestUtils.waitForCondition(
    () => browser.contentTitle?.startsWith("{"),
    what,
    100,
    300
  );
  return JSON.parse(browser.contentTitle);
}

add_task(async function test_proxy_settings() {
  const MANUAL = [
    ["network.proxy.type", 1],
    ["network.proxy.http", "proxy.test"],
    ["network.proxy.http_port", 3128],
    ["network.proxy.ssl", ""],
    ["network.proxy.socks", "::1"],
    ["network.proxy.socks_port", 9050],
    ["network.proxy.socks_version", 5],
    ["network.proxy.no_proxies_on", "example.com, .dots.test 10.0.0.0/8 1.2.3.4"],
    ["network.proxy.allow_hijacking_localhost", false],
  ];
  await withPrefs(MANUAL, () => {
    let p = policy();
    Assert.equal(p["proxy.mode"], "fixed_servers");
    Assert.equal(
      p["proxy.server"],
      "http=http://proxy.test:3128;socks=socks5://[::1]:9050"
    );
    Assert.equal(
      p["proxy.bypass"],
      "<-loopback>;localhost;*.localhost;127.0.0.1/8;[::1];" +
        "example.com;.example.com;.dots.test;10.0.0.0/8;1.2.3.4"
    );
    Assert.equal(p.webrtc, "default_public_interface_only");
    Assert.equal(gZenEnginePrivacy.blockReason(), null, "Can be passed on");
  });
  await withPrefs([["network.proxy.type", 0]], () => {
    Assert.equal(policy()["proxy.mode"], "direct");
  });
  await withPrefs([["network.proxy.type", 5]], () => {
    Assert.equal(policy()["proxy.mode"], "system");
  });
  for (let set of [
    [...MANUAL, ["network.proxy.socks", "file:///run/tor.sock"]],
    [
      ...MANUAL,
      ["network.proxy.socks_version", 4],
      ["network.proxy.socks_remote_dns", true],
    ],
    [
      ["network.proxy.type", 2],
      ["network.proxy.autoconfig_url", "file:///tmp/a.pac"],
    ],
  ]) {
    await withPrefs(set, () => {
      Assert.ok(gZenEnginePrivacy.blockReason(), "No equivalent in Chromium");
      Assert.ok(!blinkAvailable(), "So Blink isn't available");
    });
  }
});

add_task(async function test_other_settings() {
  await withPrefs(
    [
      ["network.cookie.cookieBehavior", 5],
      ["network.cookie.cookieBehavior.pbmode", 0],
      ["dom.security.https_only_mode", false],
      ["dom.security.https_only_mode_pbm", true],
      ["privacy.globalprivacycontrol.enabled", true],
      ["browser.safebrowsing.malware.enabled", false],
      ["browser.safebrowsing.phishing.enabled", true],
      ["media.peerconnection.ice.proxy_only", true],
    ],
    () => {
      let p = policy();
      Assert.equal(p.cookies, "1", "Third-party cookies are blocked");
      Assert.equal(p["cookies.private"], "0", "Private has its own setting");
      Assert.equal(p["https-only"], "0");
      Assert.equal(p["https-only.private"], "1");
      Assert.equal(p.gpc, "1");
      Assert.equal(p["check-navigations"], "1");
      Assert.equal(p.webrtc, "disable_non_proxied_udp");
    }
  );
  await withPrefs(
    [
      ["network.trr.mode", 3],
      ["network.trr.uri", "https://doh.test/dns-query"],
    ],
    () => {
      Assert.equal(policy()["doh.mode"], "secure");
      Assert.equal(policy()["doh.templates"], "https://doh.test/dns-query");
    }
  );
  await withPrefs([["network.trr.mode", 5]], () => {
    Assert.equal(policy()["doh.mode"], "off");
  });
});

add_task(async function test_when_blink_must_not_be_used() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  Assert.ok(
    !gZenEngineManager.isAvailable("blink", true),
    "Private windows use Gecko while Blink doesn't block trackers"
  );
  Assert.equal(gZenEngineManager.blockReason("blink", true), PRIVATE_REASON);
  Assert.equal(gZenEngineManager.blockReason("blink"), null);
  await withPrefs(
    [["zen.engines.blink.allow-without", "private-trackers-off, nonsense"]],
    () => {
      let reason = gZenEngineManager.blockReason("blink", true);
      Assert.ok(
        [null, "private-fingerprinting"].includes(reason),
        `Only what was allowed (${reason})`
      );
    }
  );
  await withPrefs([[ALLOW_TRACKERS_PREF, true]], () => {
    Assert.ok(gZenEngineManager.isAvailable("blink", true), "Unless allowed");
  });
  for (let pref of [
    ["privacy.trackingprotection.enabled", true],
    ["privacy.resistFingerprinting", true],
    ["javascript.enabled", false],
    ["network.cookie.cookieBehavior", 2],
  ]) {
    await withPrefs([pref], () => {
      Assert.ok(!blinkAvailable(), `Not with ${pref.join(" = ")}`);
    });
  }

  let extension = ExtensionTestUtils.loadExtension({
    manifest: { permissions: ["proxy", "<all_urls>"] },
    background() {
      browser.proxy.onRequest.addListener(() => ({ type: "direct" }), {
        urls: ["<all_urls>"],
      });
      browser.test.sendMessage("ready");
    },
  });
  await extension.startup();
  await extension.awaitMessage("ready");
  await TestUtils.waitForCondition(
    () => !blinkAvailable(),
    "Not while an extension picks proxies"
  );
  await extension.unload();
  await TestUtils.waitForCondition(blinkAvailable, "Again without it");
});

add_task(async function test_private_window_says_why() {
  if (!blinkAvailable()) {
    return;
  }
  await gZenEngineRouter.ready;
  let rule = gZenEngineRouter.addRule({ match: "127.0.0.1", engine: "blink" });
  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  let tab = win.gBrowser.addTrustedTab(BLINK_PAGE_1);
  Assert.equal(gZenEngineRouter.engineOfTab(tab), "gecko", "Opened in Gecko");
  await TestUtils.waitForCondition(
    () =>
      win.document.querySelector(
        `[data-l10n-id="zen-engine-blink-blocked-${PRIVATE_REASON}"]`
      )?.textContent,
    "A toast gives the reason"
  );
  gZenEngineRouter.updateTabContextMenu(win, tab);
  let item = win.document.querySelector(
    '#context_zenReopenInEngine [data-engine="blink"]'
  );
  Assert.ok(
    !item.hidden && !item.disabled,
    "Blink is in the menu, to allow it"
  );
  await TestUtils.waitForCondition(
    () => item.getAttribute("label")?.startsWith("Chromium ("),
    "with the reason"
  );
  await BrowserTestUtils.closeWindow(win);
  gZenEngineRouter.removeRule(rule.id);
});

add_task(async function test_open_tab_leaves_blink() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  await waitForPage(tab.linkedBrowser, BLINK_PAGE_1, "Blink one");
  await withPrefs([["privacy.resistFingerprinting", true]], async () => {
    await TestUtils.waitForCondition(
      () =>
        gZenEngineRouter.engineOfTab(tab) === "gecko" &&
        tab.linkedBrowser.currentURI.spec === BLINK_PAGE_1,
      "The page is in Gecko now"
    );
    await TestUtils.waitForCondition(
      () => blinkBackend().hostPid === 0,
      "The host was stopped"
    );
  });
  await removeTab(tab);
});

add_task(async function test_cookies_and_gpc_in_a_page() {
  if (!blinkAvailable()) {
    return;
  }
  // The page is on 127.0.0.1, its frame on localhost: another site.
  let frame = encodeURIComponent(startOtherSite() + "blink_privacy.sjs?frame");
  let tab = await openBlinkTab(`${ECHO}?page&${frame}`);
  let data = await titleData(tab.linkedBrowser, "The frame reported");
  Assert.equal(data.gpc, "1", "Sec-GPC is sent");
  Assert.equal(data.jsGpc, true, "navigator.globalPrivacyControl is set");
  Assert.equal(data.cookie, "", "A third-party cookie isn't sent back");
  Assert.ok(
    !tab.linkedBrowser.securityUI.isSecureContext,
    "http isn't shown as secure"
  );
  await removeTab(tab);
});

add_task(async function test_proxy_is_used_and_followed() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  let { hostPid } = blinkBackend();
  // The test server is also a proxy. The name exists only through it.
  let url = "http://mochi.test:8888" + new URL(BLINK_PAGE_2).pathname;
  await withPrefs(
    [
      ["network.proxy.http", "127.0.0.1"],
      ["network.proxy.http_port", 8888],
      ["network.proxy.type", 1],
    ],
    async () => {
      // At once, while the old host may still be there.
      browser.fixupAndLoadURIString(url, {});
      await waitForPage(browser, url, "Blink two");
      Assert.notEqual(blinkBackend().hostPid, hostPid, "In a new host");
    }
  );
  // A dead proxy must mean no connection, even to a server that is there.
  await withPrefs(
    [
      ["network.proxy.http", "127.0.0.1"],
      ["network.proxy.http_port", 9],
      ["network.proxy.allow_hijacking_localhost", true],
      ["network.proxy.type", 1],
    ],
    async () => {
      let failed = BrowserTestUtils.waitForEvent(
        browser,
        "ZenEngineLoadingStateChanged",
        false,
        e => !e.detail.loading
      );
      browser.fixupAndLoadURIString(BLINK_PAGE_1 + "?direct", {});
      await failed;
      Assert.notEqual(browser.contentTitle, "Blink one", "Didn't connect");
    }
  );
  await removeTab(tab);
});

add_task(async function test_safe_browsing() {
  if (!blinkAvailable()) {
    return;
  }
  const BAD = "https://www.itisatrap.org/firefox/its-a-trap.html";
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.safebrowsing.phishing.enabled", true],
      ["urlclassifier.phishTable", "moztest-phish-simple"],
    ],
  });
  SafeBrowsing.init();
  let classifier = Cc["@mozilla.org/url-classifier/dbservice;1"].getService(
    Ci.nsIURIClassifier
  );
  let principal = Services.scriptSecurityManager.createContentPrincipal(
    Services.io.newURI(BAD),
    {}
  );
  await TestUtils.waitForCondition(
    () =>
      new Promise(resolve => {
        let asked = classifier.classify(principal, code =>
          resolve(code === Cr.NS_ERROR_PHISHING_URI)
        );
        if (!asked) {
          resolve(false);
        }
      }),
    "The test list is ready"
  );

  let tab = await openBlinkTab(BLINK_PAGE_1);
  let { checked } = gZenEnginePrivacy.stats;
  tab.linkedBrowser.fixupAndLoadURIString(BLINK_PAGE_2, {});
  await waitForPage(tab.linkedBrowser, BLINK_PAGE_2, "Blink two");
  Assert.greater(gZenEnginePrivacy.stats.checked, checked, "It was checked");

  tab.linkedBrowser.fixupAndLoadURIString(BAD, {});
  await TestUtils.waitForCondition(
    () => gZenEngineRouter.engineOfTab(tab) === "gecko",
    "The dangerous page goes to Gecko"
  );
  await TestUtils.waitForCondition(
    () =>
      tab.linkedBrowser.browsingContext?.currentWindowGlobal?.documentURI?.spec.startsWith(
        "about:blocked"
      ),
    "which shows Zen's warning"
  );
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_icons_stay_in_their_context() {
  let seen = [];
  let observer = {
    observe(channel) {
      channel.QueryInterface(Ci.nsIHttpChannel);
      if (channel.URI.spec.endsWith("?icon")) {
        channel.QueryInterface(Ci.nsIPrivateBrowsingChannel);
        let { userContextId, privateBrowsingId } =
          channel.loadInfo.originAttributes;
        seen.push([userContextId, privateBrowsingId, channel.isChannelPrivate]);
      }
    },
  };
  Services.obs.addObserver(observer, "http-on-modify-request");
  let page = { currentURI: Services.io.newURI(BLINK_PAGE_1) };
  for (let context of [
    { userContextId: 0, isPrivate: true },
    { userContextId: 3, isPrivate: false },
  ]) {
    let icon = await gZenEnginePrivacy.fetchIcon(
      { ...page, ...context },
      `${ECHO}?icon`
    );
    Assert.ok(icon?.startsWith("data:image/png;base64,"), "Got the icon");
  }
  Services.obs.removeObserver(observer, "http-on-modify-request");
  Assert.deepEqual(seen, [
    [0, 1, true],
    [3, 0, false],
  ]);
});
