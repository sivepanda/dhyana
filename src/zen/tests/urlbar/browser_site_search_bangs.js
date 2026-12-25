/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

ChromeUtils.defineESModuleGetters(this, {
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  SearchTestUtils: "resource://testing-common/SearchTestUtils.sys.mjs",
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
  UrlbarTestUtils: "resource://testing-common/UrlbarTestUtils.sys.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
});

const BANGS_PREF = "zen.urlbar.site-search.bangs";
const SOURCE = () => UrlbarShared.RESULT_SOURCE.ZEN_SITE_SEARCH;
let site;

async function type(value) {
  await UrlbarTestUtils.promiseAutocompleteResultPopup({
    window,
    waitForFocus: SimpleTest.waitForFocus,
    value,
    fireInputEvent: true,
  });
}

async function firstUrl(value) {
  await type(value);
  const { result } = await UrlbarTestUtils.getDetailsOfResultAt(window, 0);
  return result.source == SOURCE() ? result.payload.url : null;
}

async function offers() {
  const names = [];
  for (let i = 0; i < UrlbarTestUtils.getResultCount(window); i++) {
    const { result } = await UrlbarTestUtils.getDetailsOfResultAt(window, i);
    if (result.payload.providesSearchMode) {
      names.push(result.payload.engine);
    }
  }
  return names;
}

add_setup(async function () {
  SearchTestUtils.init(this);
  // A default engine that would be asked for suggestions.
  await SearchTestUtils.installSearchExtension(
    {
      name: "Default Engine",
      search_url: "https://default.example.com/search",
      suggest_url:
        "https://example.com/browser/browser/components/search/test/browser/searchSuggestionEngine.sjs",
      suggest_url_get_params: "query={searchTerms}",
      keyword: "de",
    },
    { setAsDefault: true }
  );
  site = ZenSiteSearch.save({
    name: "Example",
    keywords: "ex",
    searchUrl: "https://example.org/find?q={searchTerms}",
  });
  await SimpleTest.promiseFocus(window);
  document.getElementById("Browser:OpenLocation").doCommand();
  registerCleanupFunction(async () => {
    ZenSiteSearch.remove(site.id);
    Services.prefs.clearUserPref(BANGS_PREF);
    gURLBar.searchMode = null;
    gURLBar.handleRevert();
    await UrlbarTestUtils.promisePopupClose(window, () => gURLBar.blur());
  });
});

add_task(async function test_shortcut_and_query_at_once() {
  is(
    await firstUrl("@ex cute cats & dogs"),
    "https://example.org/find?q=cute%20cats%20%26%20dogs",
    "The site is searched for the query"
  );
  is(
    UrlbarTestUtils.getResultCount(window),
    1,
    "And nobody else gets the text"
  );
  is(await firstUrl("@unknown cats"), null, "An unknown shortcut is just text");
  is(await firstUrl("ex cats"), null, "So is one without @");
});

add_task(async function test_list_of_shortcuts() {
  await type("@");
  const names = await offers();
  ok(names.includes("Example"), "The user's own site is listed");
  ok(names.includes("YouTube"), "So are the built-in ones");

  await type("@ex");
  is((await offers())[0], "Example", "The shortcut that was typed comes first");

  EventUtils.synthesizeKey("KEY_Enter");
  is(gURLBar.searchMode?.zenSiteSearch, site.id, "Enter starts the search");
  is(gURLBar.value, "", "The shortcut was removed");

  gURLBar.searchMode = null;
  await type("@ex");
  EventUtils.synthesizeKey(" ");
  is(gURLBar.searchMode?.zenSiteSearch, site.id, "And so does Space");
  is(
    gURLBar.style.getPropertyValue("--zen-primary-color"),
    "",
    "The user's own sites keep the accent of the space"
  );
  gURLBar.searchMode = null;
});

add_task(async function test_picking_from_the_list() {
  await type("@yout");
  const row = await UrlbarTestUtils.waitForAutocompleteResultAt(window, 0);
  EventUtils.synthesizeMouseAtCenter(row, {});
  await TestUtils.waitForCondition(
    () => gURLBar.searchMode?.zenSiteSearch == "youtube",
    "A click starts the search"
  );
  ok(!gURLBar.searchMode.isPreview, "For real");
  await TestUtils.waitForCondition(
    () => gURLBar.value == "",
    "The bar is empty"
  );
  gURLBar.searchMode = null;
});

add_task(async function test_removed_while_searching() {
  const other = ZenSiteSearch.save({
    name: "Gone",
    keywords: "gone",
    searchUrl: "https://example.net/?q={searchTerms}",
  });
  await type("@gone");
  EventUtils.synthesizeKey(" ");
  is(gURLBar.searchMode?.zenSiteSearch, other.id, "The site is searched");
  ZenSiteSearch.remove(other.id);
  await TestUtils.waitForCondition(
    () => !gURLBar.searchMode,
    "Removing the site ends it, so the text goes nowhere else unnoticed"
  );
});

add_task(async function test_bangs_are_off_by_default() {
  ok(!Services.prefs.getBoolPref(BANGS_PREF), "Bangs are off");
  is(await firstUrl("!ex cats"), null, "A bang is text");
  is(await firstUrl("cats !ex"), null, "At the end too");
  await type("!ex");
  is((await offers()).length, 0, "Nothing is offered for it");
  EventUtils.synthesizeKey(" ");
  is(gURLBar.value, "!ex ", "And Space types a space");
});

add_task(async function test_bangs() {
  Services.prefs.setBoolPref(BANGS_PREF, true);
  const url = "https://example.org/find?q=cute%20cats";
  is(await firstUrl("!ex cute cats"), url, "At the start");
  is(UrlbarTestUtils.getResultCount(window), 1, "Only the site gets the text");
  is(await firstUrl("cute cats !ex"), url, "At the end");
  is(UrlbarTestUtils.getResultCount(window), 1, "Only the site gets the text");
  is(await firstUrl("cute cats !EX "), url, "In capitals");
  is(await firstUrl("cute !ex cats"), null, "Not in the middle");
  is(await firstUrl("cats!ex"), null, "Not as part of a word");
  is(
    await firstUrl("!w cats"),
    "https://en.wikipedia.org/w/index.php?search=cats",
    "!w is known"
  );

  for (const text of ["!nope cats", "cats !important", "wow!", "! cats"]) {
    await type(text);
    const { result, heuristic } = await UrlbarTestUtils.getDetailsOfResultAt(
      window,
      0
    );
    ok(heuristic, `"${text}" has a first result`);
    is(result.payload.engine, "Default Engine", "It's a normal search");
    is(result.payload.query, text, "For the text as it was typed");
  }

  await type("cats !de");
  const { result } = await UrlbarTestUtils.getDetailsOfResultAt(window, 0);
  is(result.payload.engine, "Default Engine", "Engines have bangs as well");
  is(result.payload.query, "cats", "Which aren't part of the query");

  await type("!ex");
  is((await offers())[0], "Example", "A bang alone offers its site");
  EventUtils.synthesizeKey(" ");
  is(gURLBar.searchMode?.zenSiteSearch, site.id, "And Space starts the search");
  gURLBar.searchMode = null;

  ZenSiteSearch.setEnabled(site.id, false);
  is(await firstUrl("!ex cats"), null, "A site that is off has no bang");
  ZenSiteSearch.setEnabled(site.id, true);
  Services.prefs.clearUserPref(BANGS_PREF);
});

add_task(async function test_bang_loads_the_site() {
  Services.prefs.setBoolPref(BANGS_PREF, true);
  const page =
    "https://example.com/browser/browser/base/content/test/general/dummy_page.html";
  const own = ZenSiteSearch.save({
    name: "Dummy",
    keywords: "dummy",
    searchUrl: `${page}?q={searchTerms}`,
  });
  await BrowserTestUtils.withNewTab("about:mozilla", async browser => {
    gURLBar.focus();
    // Typed and sent before any result could show.
    gURLBar.value = "";
    const loaded = BrowserTestUtils.waitForNewTab(
      gBrowser,
      `${page}?q=a%26b`,
      true
    ).catch(() => {});
    const loadedHere = BrowserTestUtils.browserLoaded(browser, false, url =>
      url.startsWith(page)
    );
    EventUtils.sendString("a&b !dummy");
    EventUtils.synthesizeKey("KEY_Enter");
    await Promise.race([loaded, loadedHere]);
    is(
      gBrowser.currentURI.spec,
      `${page}?q=a%26b`,
      "Enter goes to the site's results"
    );
  });
  ZenSiteSearch.remove(own.id);
  Services.prefs.clearUserPref(BANGS_PREF);
});
