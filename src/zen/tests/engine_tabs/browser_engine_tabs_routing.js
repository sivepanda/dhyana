/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

add_task(function test_match_patterns() {
  let uri = spec => Services.io.newURI(spec);
  let cases = [
    ["https://*.qmk.fm/*", "https://config.qmk.fm/#/test", true],
    ["https://*.qmk.fm/*", "https://qmk.fm/", true],
    ["https://*.qmk.fm/*", "http://config.qmk.fm/", false],
    ["https://*.qmk.fm/*", "https://notqmk.fm/", false],
    ["*://example.com/app/*", "http://example.com/app/x", true],
    ["*://example.com/app/*", "https://example.com/other", false],
    ["https://example.com", "https://example.com/any/path?q=1", true],
    ["https://example.com", "https://www.example.com/", false],
    ["qmk.fm", "https://usevia.qmk.fm/", true],
    ["qmk.fm", "https://qmk.fm.evil.test/", false],
    ["/^https:\\/\\/flash\\.android\\.com\\//", "https://flash.android.com/x", true],
    ["/^https:\\/\\/flash\\.android\\.com\\//", "https://android.com/", false],
  ];
  for (let [match, spec, expected] of cases) {
    let fn = compileMatch(match);
    Assert.ok(fn, `"${match}" parses`);
    Assert.equal(fn(uri(spec)), expected, `"${match}" vs ${spec}`);
  }
  Assert.equal(compileMatch(""), null, "An empty rule doesn't parse");
  Assert.equal(compileMatch("/(unclosed/"), null, "A bad regex doesn't parse");
});

add_task(async function test_rules_crud_and_persistence() {
  let rule = gZenEngineRouter.addRule({
    match: "https://*.example.org/*",
    engine: "mock",
  });
  Assert.ok(rule.id, "A new rule gets an id");
  Assert.equal(gZenEngineRouter.getRules().length, 1, "One rule stored");
  Assert.equal(gZenEngineRouter.engineForURI(MOCK_URL_1), "mock");
  Assert.equal(gZenEngineRouter.engineForURI("https://example.com/"), null);
  Assert.equal(
    gZenEngineRouter.engineForURI("about:blank"),
    null,
    "Only http(s) pages are routed"
  );

  gZenEngineRouter.updateRule({ id: rule.id, engine: "gecko" });
  Assert.equal(gZenEngineRouter.engineForURI(MOCK_URL_1), "gecko");

  Assert.throws(
    () => gZenEngineRouter.addRule({ match: "https://x.test/*", engine: "netscape" }),
    /Unknown engine/,
    "Unknown engines are rejected"
  );
  Assert.throws(
    () => gZenEngineRouter.addRule({ match: "/(/", engine: "mock" }),
    /parse/,
    "Unparseable rules are rejected"
  );

  await gZenEngineRouter.flush();
  let path = PathUtils.join(PathUtils.profileDir, "zen-engine-routing.json");
  let saved = await IOUtils.readJSON(path);
  Assert.equal(saved.rules.length, 1, "The rule was written to disk");
  Assert.equal(saved.rules[0].match, "https://*.example.org/*");
  Assert.equal(saved.rules[0].engine, "gecko");

  gZenEngineRouter.removeRule(rule.id);
  Assert.equal(gZenEngineRouter.getRules().length, 0, "The rule was removed");
});

add_task(async function test_rule_opens_mock_tab() {
  let rule = gZenEngineRouter.addRule({
    match: "https://*.example.org/*",
    engine: "mock",
  });

  Assert.ok(
    Services.prefs.getBoolPref("zen.engines.routing.enabled", false),
    "A rule turns the Tabbrowser hook on"
  );
  let routedBefore = gZenEngineRouter.stats.routedTabs;
  let tab = BrowserTestUtils.addTab(gBrowser, MOCK_URL_1);
  let browser = tab.linkedBrowser;
  Assert.ok(isEngineBrowser(browser), "The routed tab has an engine browser");
  Assert.equal(gZenEngineRouter.stats.routedTabs, routedBefore + 1, "Routed once");
  Assert.equal(browser.getAttribute("engine"), "mock", "engine attribute");
  Assert.equal(tab.getAttribute("zen-engine"), "mock", "The tab is marked");
  Assert.strictEqual(browser.browsingContext, null, "No browsing context");
  Assert.equal(gBrowser.getTabForBrowser(browser), tab, "Tab lookup works");
  await waitForEngineLoad(browser, MOCK_URL_1);
  Assert.equal(browser.currentURI.spec, MOCK_URL_1, "The mock loaded the URL");

  let geckoTab = BrowserTestUtils.addTab(gBrowser, "https://example.com/");
  Assert.ok(
    !isEngineBrowser(geckoTab.linkedBrowser),
    "A tab no rule matches stays in Gecko"
  );
  Assert.ok(!geckoTab.hasAttribute("zen-engine"), "Gecko tabs aren't marked");

  gZenEngineRouter.removeRule(rule.id);
  Assert.ok(
    !Services.prefs.prefHasUserValue("zen.engines.routing.enabled"),
    "Without rules the hook is off again"
  );
  let unrouted = BrowserTestUtils.addTab(gBrowser, MOCK_URL_2);
  Assert.ok(
    !isEngineBrowser(unrouted.linkedBrowser),
    "Without the rule the same site opens in Gecko"
  );

  await removeTab(tab);
  await removeTab(geckoTab);
  await removeTab(unrouted);
});

add_task(async function test_unavailable_engine_falls_back_to_gecko() {
  gZenEngineRouter.addRule({ match: "example.org", engine: "mock" });
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.mock.enabled", false]],
  });
  Assert.ok(!gZenEngineManager.isAvailable("mock"), "Mock is now disabled");
  let tab = BrowserTestUtils.addTab(gBrowser, MOCK_URL_1);
  Assert.ok(
    !isEngineBrowser(tab.linkedBrowser),
    "A rule for a disabled engine opens the tab in Gecko"
  );
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
  gZenEngineRouter.clearRules();
});

add_task(async function test_skip_route_and_explicit_engine() {
  gZenEngineRouter.addRule({ match: "example.org", engine: "mock" });
  let skipped = gBrowser.addTab(MOCK_URL_1, {
    skipRoute: true,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  Assert.ok(
    !isEngineBrowser(skipped.linkedBrowser),
    "skipRoute skips engine routing too"
  );
  gZenEngineRouter.clearRules();

  let explicit = await openMockTab(MOCK_URL_2, { select: false });
  Assert.ok(
    isEngineBrowser(explicit.linkedBrowser),
    "openTab opens an engine tab without any rule"
  );
  await removeTab(skipped);
  await removeTab(explicit);
});
