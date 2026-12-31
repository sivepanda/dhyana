/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Sites with less protection, in both engines: where the user turned the shield
// off, and Mozilla's lists. And third-party cookies elsewhere, which Gecko
// keeps apart for each site; Blink too, with cef-partitioned-cookies.diff.

ChromeUtils.defineESModuleGetters(this, {
  HttpServer: "resource://testing-common/httpd.sys.mjs",
  RemoteSettings: "resource://services-settings/remote-settings.sys.mjs",
  gZenEnginePrivacy:
    "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

// The third party's site: logs in on a page of its own, and in an embed asks for
// its cookies when clicked. Shows the cookies that the server and the page see.
const LOGIN = `<!DOCTYPE html><title>loading</title><body style="height: 100vh">
<script>
document.cookie = "session=user; SameSite=None; Secure; Max-Age=600";
onclick = () => { document.title = "logged in " + document.cookie; };
document.title = "ready";
</script>`;
const embed = sent => `<!DOCTYPE html><body style="height: 100vh"><script>
const say = text => parent.postMessage(text, "*");
if (!document.cookie) {
  document.cookie = "session=anonymous; SameSite=None; Secure; Max-Age=600";
}
say("embed sent[${sent}] page[" + document.cookie + "]");
onclick = async () => {
  try {
    await document.requestStorageAccess();
  } catch (e) {
    say("refused page[" + document.cookie + "]");
    return;
  }
  say("granted page[" + document.cookie + "]");
  onclick = () => location.reload();
};
</script>`;
const EMBEDDER = `<!DOCTYPE html><title>loading</title><body style="margin: 0">
<script>
onmessage = e => { document.title = e.data; };
const frame = document.createElement("iframe");
frame.style = "border: 0; width: 100vw; height: 90vh";
frame.src = "http://login.localhost:" + location.port + "/embed";
document.body.append(frame);
</script>`;

const TOP = `<!DOCTYPE html><title>loading</title><body><script>
onmessage = e => { document.title = e.data; };
const frame = document.createElement("iframe");
frame.src = "http://third.localhost:" + location.port + "/frame";
document.body.append(frame);
</script>`;
const FRAME = `<!DOCTYPE html><script>
const sorted = () => document.cookie.split("; ").sort().join("+") || "none";
const before = sorted();
document.cookie = "js=1; SameSite=None; Secure";
const told = "cookies " + [before, sorted()].join(" ");
if (parent == self) {
  document.title = told;
} else {
  parent.postMessage(told, "*");
}
</script>`;

let gPort;

/** What the third party's page sees: "cookies BEFORE AFTER". */
async function cookiesOn(engine, host, path = "/top") {
  let url = `http://${host}.localhost:${gPort}${path}`;
  let tab =
    engine === "blink"
      ? await openBlinkTab(url)
      : await BrowserTestUtils.openNewForegroundTab(gBrowser, url);
  let title = () => tab.linkedBrowser.contentTitle;
  await TestUtils.waitForCondition(
    () => title().startsWith("cookies "),
    `${engine}: the page on ${host} is done`,
    100,
    200
  );
  let result = title();
  await removeTab(tab);
  return result;
}

function shieldKey(host) {
  let principal = Services.scriptSecurityManager.createContentPrincipal(
    Services.io.newURI(`http://${host}.localhost:${gPort}/`),
    {}
  );
  return Cc["@mozilla.org/content-blocking-allow-list;1"]
    .getService(Ci.nsIContentBlockingAllowList)
    .computeContentBlockingAllowListPrincipal(principal);
}

const policyLine = key =>
  gZenEnginePrivacy
    .computePolicy()
    .split("\n")
    .find(line => line.startsWith(`${key}=`));

async function untilTitle(browser, title, what) {
  await TestUtils.waitForCondition(
    () => browser.contentTitle === title,
    `${what}: ${title}`,
    100,
    150
  ).catch(e => {
    info(`Last title: ${browser.contentTitle}`);
    throw e;
  });
}

function clickContent(engine, browser) {
  if (engine === "blink") {
    clickPage(browser, 50, 50);
    return undefined;
  }
  let context = browser.browsingContext;
  return BrowserTestUtils.synthesizeMouseAtPoint(
    50,
    50,
    {},
    context.children[0] ?? context
  );
}

async function answerPrompt(allow) {
  await TestUtils.waitForCondition(
    () =>
      PopupNotifications.panel.state === "open" &&
      PopupNotifications.panel.querySelector("popupnotification"),
    "The browser asks",
    100,
    150
  );
  let node = PopupNotifications.panel.querySelector("popupnotification");
  Assert.ok(
    node.textContent.includes("login.localhost") ||
      node.getAttribute("name")?.includes("login.localhost"),
    "The prompt names the embedded site"
  );
  let hidden = BrowserTestUtils.waitForEvent(
    PopupNotifications.panel,
    "popuphidden"
  );
  (allow ? node.button : node.secondaryButton).click();
  await hidden;
}

function forgetStorageAccess() {
  for (let { principal, type } of Services.perms.all) {
    if (
      type.startsWith("3rdPartyStorage") ||
      type.startsWith("3rdPartyFrameStorage") ||
      type === "storageAccessAPI"
    ) {
      Services.perms.removeFromPrincipal(principal, type);
    }
  }
}

add_setup(async function () {
  await setupBlink();
  let server = new HttpServer();
  server.registerPrefixHandler("/", (request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.setHeader("Cache-Control", "no-store");
    if (request.path === "/frame") {
      response.setHeader("Set-Cookie", "http=1; SameSite=None; Secure");
    }
    let sent = request.hasHeader("Cookie") ? request.getHeader("Cookie") : "";
    let pages = {
      "/frame": FRAME,
      "/login": LOGIN,
      "/embed": embed(sent),
      "/embedder": EMBEDDER,
    };
    response.write(pages[request.path] ?? TOP);
  });
  server.start(-1);
  gPort = server.identity.primaryPort;
  for (let host of ["one", "two", "off", "third", "login"]) {
    server.identity.add("http", `${host}.localhost`, gPort);
  }
  registerCleanupFunction(() => new Promise(done => server.stop(done)));
  await SpecialPowers.pushPrefEnv({
    set: [
      [
        "network.cookie.cookieBehavior",
        Ci.nsICookieService.BEHAVIOR_REJECT_TRACKER_AND_PARTITION_FOREIGN,
      ],
      ["zen.engines.blink.partition-cookies", true],
      // Always ask, also in Gecko.
      ["dom.storage_access.auto_grants", false],
      ["security.notification_enable_delay", 0],
    ],
  });
});

add_task(async function test_lists() {
  if (!blinkAvailable()) {
    Assert.ok(true, "SKIPPED: Blink isn't built in");
    return;
  }
  // The lists are read when the host starts.
  await removeTab(await openBlinkTab(BLINK_PAGE_1));
  let lists = {
    "bounce-tracking-protection-exceptions": [
      { id: "1", siteHost: "bounce.example" },
      { id: "2", siteHost: "no\nline.example" },
    ],
    "fingerprinting-protection-overrides": [
      {
        id: "1",
        firstPartyDomain: "canvas.example",
        overrides: "-CanvasRandomization,-FontVisibilityLangPack",
      },
      { id: "2", firstPartyDomain: "all.example", overrides: "-AllTargets" },
      {
        id: "3",
        firstPartyDomain: "but.example",
        overrides:
          "-AllTargets,+CanvasRandomization,+EfficientCanvasRandomization",
      },
      {
        id: "4",
        firstPartyDomain: "a.example",
        thirdPartyDomain: "b.example",
        overrides: "-AllTargets",
      },
    ],
  };
  for (let [name, entries] of Object.entries(lists)) {
    let client = RemoteSettings(name);
    let old = await client.db.list().catch(() => []);
    await client.db.importChanges({}, Date.now(), entries, { clear: true });
    await client.emit("sync", { data: { current: entries } });
    registerCleanupFunction(async () => {
      await client.db.importChanges({}, Date.now(), old, { clear: true });
      await client.emit("sync", { data: { current: old } });
    });
  }
  await TestUtils.waitForCondition(
    () =>
      policyLine("bounce-exceptions") === "bounce-exceptions=bounce.example",
    "Mozilla's exceptions from bounce tracking protection reach the policy"
  );
  Assert.equal(
    policyLine("noise-exceptions"),
    "noise-exceptions=canvas@all.example,canvas@canvas.example," +
      "processors@all.example,processors@but.example",
    "And those from fingerprinting protection that Blink has"
  );

  Services.perms.addFromPrincipal(
    shieldKey("off"),
    "trackingprotection",
    Services.perms.ALLOW_ACTION
  );
  Assert.equal(policyLine("unprotected"), "unprotected=off.localhost");
  Assert.equal(policyLine("unprotected.private"), "unprotected.private=");
  Assert.stringContains(policyLine("bounce-exceptions"), "off.localhost");
  Assert.stringContains(policyLine("noise-exceptions"), "canvas@off.localhost");
  Services.perms.removeFromPrincipal(shieldKey("off"), "trackingprotection");
  Assert.equal(policyLine("unprotected"), "unprotected=");
});

add_task(async function test_third_party_cookies() {
  if (!blinkAvailable()) {
    return;
  }
  let { canPartitionCookies } = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  Services.perms.addFromPrincipal(
    shieldKey("off"),
    "trackingprotection",
    Services.perms.ALLOW_ACTION
  );
  registerCleanupFunction(() =>
    Services.perms.removeFromPrincipal(shieldKey("off"), "trackingprotection")
  );

  const NEW = "cookies http=1 http=1+js=1";
  const KEPT = "cookies http=1+js=1 http=1+js=1";
  for (let engine of ["gecko", "blink"]) {
    if (engine === "gecko" || canPartitionCookies) {
      Assert.equal(await cookiesOn(engine, "one"), NEW, `${engine}: some`);
      Assert.equal(await cookiesOn(engine, "one"), KEPT, `${engine}: kept`);
      Assert.equal(await cookiesOn(engine, "two"), NEW, `${engine}: apart`);
    } else {
      Assert.equal(
        await cookiesOn(engine, "one"),
        "cookies none none",
        "Blocked"
      );
      info("SKIPPED: this CEF can't keep third-party cookies apart");
    }
    Assert.equal(
      await cookiesOn(engine, "third", "/frame"),
      NEW,
      `${engine}: its own pages don't see those`
    );
    Assert.equal(
      await cookiesOn(engine, "off"),
      KEPT,
      `${engine}: with the shield off, a third party has its real cookies`
    );
    if (engine === "gecko") {
      Services.cookies.removeAll();
    }
  }

  Services.perms.removeFromPrincipal(shieldKey("off"), "trackingprotection");
  Assert.equal(
    await cookiesOn("blink", "off"),
    canPartitionCookies ? NEW : "cookies none none",
    "Shield on again: they are gone"
  );
});

// A login in an embed: anonymous there until the user agrees, then the user's
// own session, and never both at once.
add_task(async function test_embedded_login() {
  if (!blinkAvailable()) {
    return;
  }
  let { canPartitionCookies } = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  registerCleanupFunction(forgetStorageAccess);
  for (let engine of ["gecko", "blink"]) {
    let open = async (host, path) => {
      let url = `http://${host}.localhost:${gPort}${path}`;
      let tab =
        engine === "blink"
          ? await openBlinkTab(url)
          : await BrowserTestUtils.openNewForegroundTab(gBrowser, url);
      return [tab, tab.linkedBrowser];
    };
    let says = (browser, title) => untilTitle(browser, title, engine);

    let [tab, browser] = await open("login", "/login");
    await says(browser, "ready");
    await clickContent(engine, browser);
    await says(browser, "logged in session=user");
    await removeTab(tab);
    if (engine === "blink" && !(await blinkAsksForPermissions())) {
      return;
    }

    let anonymous =
      engine === "gecko" || canPartitionCookies ? "session=anonymous" : "";
    [tab, browser] = await open("one", "/embedder");
    await says(browser, `embed sent[] page[${anonymous}]`);
    await clickContent(engine, browser);
    await answerPrompt(true);
    await says(browser, "granted page[session=user]");
    await clickContent(engine, browser);
    await says(browser, "embed sent[session=user] page[session=user]");
    await removeTab(tab);

    [tab, browser] = await open("two", "/embedder");
    await says(browser, `embed sent[] page[${anonymous}]`);
    await clickContent(engine, browser);
    await answerPrompt(false);
    await says(browser, `refused page[${anonymous}]`);
    await removeTab(tab);
    forgetStorageAccess();
  }
});
