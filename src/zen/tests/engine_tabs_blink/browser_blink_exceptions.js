/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Sites with less protection, in both engines: where the user turned the shield
// off, and Mozilla's lists. And third-party cookies elsewhere, which Gecko
// keeps apart for each site; Blink too with the partition-cookies preference
// (cef-partitioned-cookies.diff), and otherwise it blocks them.
//
// Each run has hosts of its own, "NAME-RUN.localhost", so it starts without
// cookies.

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
frame.src = "http://" + location.host.replace(/^[^-]+/, "login") + "/embed";
document.body.append(frame);
</script>`;

const TOP = `<!DOCTYPE html><title>loading</title><body><script>
onmessage = e => { document.title = e.data; };
const frame = document.createElement("iframe");
frame.src = "http://" + location.host.replace(/^[^-]+/, "third") + "/frame";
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

const PARTITION_PREF = "zen.engines.blink.partition-cookies";
const RUNS = [
  { name: "gecko", engine: "gecko", partitions: true },
  { name: "apart", engine: "blink", partitions: true },
  { name: "blocked", engine: "blink", partitions: false },
];

/** Prepares a run; false if this build can't do it. */
async function startRun({ name, engine, partitions }) {
  info(`Run: ${name}`);
  if (engine === "gecko") {
    return true;
  }
  let { canPartitionCookies } = gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefPrivacy);
  if (partitions && !canPartitionCookies) {
    info("SKIPPED: this CEF can't keep third-party cookies apart");
    return false;
  }
  // The host only reads this when it starts.
  gZenEngineManager.shutdown("blink");
  await SpecialPowers.pushPrefEnv({ set: [[PARTITION_PREF, partitions]] });
  await removeTab(await openBlinkTab(BLINK_PAGE_1));
  Assert.equal(
    policyLine("partition-cookies"),
    partitions ? "partition-cookies=1" : undefined,
    `${name}: the host knows whether to keep cookies apart`
  );
  return true;
}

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

function setShield(host, on) {
  if (on) {
    Services.perms.removeFromPrincipal(shieldKey(host), "trackingprotection");
  } else {
    Services.perms.addFromPrincipal(
      shieldKey(host),
      "trackingprotection",
      Services.perms.ALLOW_ACTION
    );
  }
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
    node.textContent.includes("login-") ||
      node.getAttribute("name")?.includes("login-"),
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
    for (let { name } of RUNS) {
      server.identity.add("http", `${host}-${name}.localhost`, gPort);
    }
  }
  registerCleanupFunction(() => new Promise(done => server.stop(done)));
  await SpecialPowers.pushPrefEnv({
    set: [
      [
        "network.cookie.cookieBehavior",
        Ci.nsICookieService.BEHAVIOR_PARTITION_FOREIGN,
      ],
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

  setShield("off-gecko", false);
  Assert.equal(policyLine("unprotected"), "unprotected=off-gecko.localhost");
  Assert.equal(policyLine("unprotected.private"), "unprotected.private=");
  Assert.stringContains(policyLine("bounce-exceptions"), "off-gecko.localhost");
  Assert.stringContains(
    policyLine("noise-exceptions"),
    "canvas@off-gecko.localhost"
  );
  setShield("off-gecko", true);
  Assert.equal(policyLine("unprotected"), "unprotected=");
});

add_task(async function test_third_party_cookies() {
  if (!blinkAvailable()) {
    return;
  }
  registerCleanupFunction(() =>
    RUNS.forEach(({ name }) => setShield(`off-${name}`, true))
  );
  const NONE = "cookies none none";
  const NEW = "cookies http=1 http=1+js=1";
  const KEPT = "cookies http=1+js=1 http=1+js=1";
  for (let run of RUNS) {
    if (!(await startRun(run))) {
      continue;
    }
    let { name, engine, partitions } = run;
    let check = async (host, expected, what, path) =>
      Assert.equal(
        await cookiesOn(engine, `${host}-${name}`, path),
        expected,
        `${name}: ${what}`
      );
    if (partitions) {
      await check("one", NEW, "a third party has cookies");
      await check("one", KEPT, "they are kept");
      await check("two", NEW, "but not for another site");
    } else {
      await check("one", NONE, "a third party has no cookies");
      await check("one", NONE, "nor the next time");
    }
    await check("third", NEW, "its own pages see none of those", "/frame");
    setShield(`off-${name}`, false);
    await check("off", KEPT, "with the shield off, it has its real cookies");
    setShield(`off-${name}`, true);
    await check(
      "off",
      partitions ? NEW : NONE,
      "with the shield on again, it doesn't"
    );
  }
});

// A login in an embed: anonymous there until the user agrees, then the user's
// own session, and never both at once.
add_task(async function test_embedded_login() {
  if (!blinkAvailable()) {
    return;
  }
  registerCleanupFunction(forgetStorageAccess);
  for (let run of RUNS) {
    if (!(await startRun(run))) {
      continue;
    }
    let { name, engine, partitions } = run;
    let tab, browser;
    let open = async (host, path) => {
      let url = `http://${host}-${name}.localhost:${gPort}${path}`;
      tab =
        engine === "blink"
          ? await openBlinkTab(url)
          : await BrowserTestUtils.openNewForegroundTab(gBrowser, url);
      browser = tab.linkedBrowser;
    };
    let says = title => untilTitle(browser, title, name);
    let click = () => clickContent(engine, browser);
    let anonymous = partitions ? "session=anonymous" : "";

    try {
      await open("login", "/login");
      await says("ready");
      await click();
      await says("logged in session=user");
      let asks = engine === "gecko" || (await blinkAsksForPermissions());
      await removeTab(tab);
      if (!asks) {
        continue;
      }

      await open("one", "/embedder");
      await says(`embed sent[] page[${anonymous}]`);
      await click();
      await answerPrompt(true);
      await says("granted page[session=user]");
      await click();
      await says("embed sent[session=user] page[session=user]");
      await removeTab(tab);

      await open("two", "/embedder");
      await says(`embed sent[] page[${anonymous}]`);
      await click();
      await answerPrompt(false);
      await says(`refused page[${anonymous}]`);
    } catch (e) {
      // The other runs still say something.
      Assert.ok(false, `${name}: ${e}`);
    }
    await removeTab(tab);
    forgetStorageAccess();
  }
});
