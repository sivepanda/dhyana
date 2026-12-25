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

const SYMBOL_PREF = "zen.urlbar.site-search.symbol";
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
    Services.prefs.clearUserPref(SYMBOL_PREF);
    gURLBar.searchMode = null;
    gURLBar.handleRevert();
    await UrlbarTestUtils.promisePopupClose(window, () => gURLBar.blur());
  });
});

// Everything works the same with either symbol.
async function withSymbols(task) {
  for (const symbol of ["@", "!"]) {
    info(`Shortcuts start with ${symbol}`);
    Services.prefs.setStringPref(
      SYMBOL_PREF,
      symbol == "@" ? "at" : "exclamation"
    );
    await task(symbol, symbol == "@" ? "!" : "@");
    gURLBar.searchMode = null;
  }
  Services.prefs.clearUserPref(SYMBOL_PREF);
}

async function isPlainSearch(text) {
  await type(text);
  const { result, heuristic } = await UrlbarTestUtils.getDetailsOfResultAt(
    window,
    0
  );
  ok(heuristic, `"${text}" has a first result`);
  is(result.payload.engine, "Default Engine", "It's a normal search");
  is(result.payload.query, text, "For the text as it was typed");
}

add_task(async function test_symbol_pref() {
  is(ZenSiteSearch.symbol, "@", "It's @ by default");
  for (const [value, symbol] of [
    ["exclamation", "!"],
    ["at", "@"],
    ["!", "@"],
    ["", "@"],
    ["hash", "@"],
  ]) {
    Services.prefs.setStringPref(SYMBOL_PREF, value);
    is(ZenSiteSearch.symbol, symbol, `"${value}" means ${symbol}`);
  }
  Services.prefs.clearUserPref(SYMBOL_PREF);
});

add_task(async function test_shortcut_and_query_at_once() {
  await withSymbols(async (symbol, other) => {
    const url = "https://example.org/find?q=cute%20cats%20%26%20dogs";
    is(await firstUrl(`${symbol}ex cute cats & dogs`), url, "At the start");
    is(UrlbarTestUtils.getResultCount(window), 1, "Nobody else gets the text");
    is(await firstUrl(`cute cats & dogs ${symbol}ex`), url, "At the end");
    is(UrlbarTestUtils.getResultCount(window), 1, "Nobody else gets the text");
    is(await firstUrl(`cute cats & dogs ${symbol}EX `), url, "In capitals");
    is(await firstUrl("ex cats"), null, "Not without the symbol");
    is(await firstUrl(`cute ${symbol}ex cats`), null, "Not in the middle");
    is(await firstUrl(`cats${symbol}ex`), null, "Not as part of a word");
    is(await firstUrl(`${other}ex cats`), null, `${other} is just text`);
    is(await firstUrl(`cats ${other}ex`), null, "At the end too");
    is(
      await firstUrl(`${symbol}w cats`),
      "https://en.wikipedia.org/w/index.php?search=cats",
      "Wikipedia has the short one as well"
    );

    ZenSiteSearch.setEnabled(site.id, false);
    is(await firstUrl(`cats ${symbol}ex`), null, "A site that is off has none");
    ZenSiteSearch.setEnabled(site.id, true);
  });
});

add_task(async function test_other_text_is_searched_as_typed() {
  await withSymbols(async (symbol, other) => {
    for (const text of [
      `${symbol}nope cats`,
      `cats ${symbol}nope`,
      `cats ${symbol}`,
      `${symbol} cats`,
      `cats ${symbol}example.com`,
      `cats ${symbol}ex.`,
      `cats ${symbol}Default Engine`,
      `wow${symbol} cats`,
      "mail for someone@ex",
      "mail for someone@example.com",
      `cats ${other}ex`,
      `${other}de cats`,
      `${other}ex cats`,
    ]) {
      await isPlainSearch(text);
    }
  });
});

add_task(async function test_engines() {
  await withSymbols(async symbol => {
    for (const text of [`cats ${symbol}de`, `${symbol}de cats`]) {
      await type(text);
      const { result } = await UrlbarTestUtils.getDetailsOfResultAt(window, 0);
      is(result.payload.engine, "Default Engine", "Engines have shortcuts too");
      is(result.payload.query, "cats", "Which aren't part of the query");
    }
  });
});

add_task(async function test_row_says_what_happens() {
  await type("@ex cats");
  const row = await UrlbarTestUtils.waitForAutocompleteResultAt(window, 0);
  const action = row.querySelector(".urlbarView-action");
  await TestUtils.waitForCondition(
    () => action.textContent,
    "It has an action"
  );
  Assert.deepEqual(
    document.l10n.getAttributes(action),
    {
      id: "urlbar-result-action-search-w-engine",
      args: { engine: "Example" },
    },
    "The row says which site is searched, like it does for engines"
  );
  is(
    row.querySelector(".urlbarView-title").textContent,
    "cats",
    "And what for"
  );
});

add_task(async function test_list_of_shortcuts() {
  await withSymbols(async (symbol, other) => {
    await type(symbol);
    const names = await offers();
    for (const name of ["Example", "YouTube", "Default Engine"]) {
      is(names.filter(n => n == name).length, 1, `${name} is listed once`);
    }
    const rows = [];
    for (let i = 0; i < UrlbarTestUtils.getResultCount(window); i++) {
      rows.push(await UrlbarTestUtils.waitForAutocompleteResultAt(window, i));
    }
    await TestUtils.waitForCondition(
      () => rows.every(row => row.textContent.trim()),
      "The rows have their text"
    );
    for (const row of rows) {
      const { textContent } = row.querySelector(".urlbarView-title");
      ok(textContent.startsWith(symbol), `"${textContent}" shows the shortcut`);
      ok(!textContent.includes(other), "Only with the symbol that works");
    }
    ok(
      rows.some(row => row.result.type == UrlbarShared.RESULT_TYPE.RESTRICT),
      "Firefox's own keywords are in the same list"
    );

    await type(`${symbol}ex`);
    is((await offers())[0], "Example", "What was typed comes first");
    EventUtils.synthesizeKey("KEY_Enter");
    is(gURLBar.searchMode?.zenSiteSearch, site.id, "Enter starts the search");
    is(gURLBar.value, "", "The shortcut was removed");

    gURLBar.searchMode = null;
    for (const key of [" ", "KEY_Tab"]) {
      await type(`${symbol}ex`);
      EventUtils.synthesizeKey(key);
      is(gURLBar.searchMode?.zenSiteSearch, site.id, `So does "${key}"`);
      gURLBar.searchMode = null;
    }

    await type(`${other}ex`);
    is((await offers()).length, 0, `Nothing is offered for ${other}`);
    EventUtils.synthesizeKey(" ");
    is(gURLBar.value, `${other}ex `, "And Space types a space");
    ok(!gURLBar.searchMode, "Without starting a search");
  });
});

add_task(async function test_firefox_keywords() {
  await withSymbols(async (symbol, other) => {
    await type(`${symbol}hist`);
    is(gURLBar.value, `${symbol}history `, "The keyword is completed");
    await type(`${other}hist`);
    is(gURLBar.value, `${other}hist`, `Not with ${other}`);

    await type(`${symbol}history `);
    await TestUtils.waitForCondition(
      () => gURLBar.searchMode?.source == UrlbarShared.RESULT_SOURCE.HISTORY,
      "It searches the history"
    );
    gURLBar.searchMode = null;
    await type(`${other}history `);
    ok(!gURLBar.searchMode, `Not with ${other}`);
  });
});

add_task(async function test_picking_from_the_list() {
  await withSymbols(async symbol => {
    await type(`${symbol}yout`);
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

add_task(async function test_enter_loads_the_site() {
  const page =
    "https://example.com/browser/browser/base/content/test/general/dummy_page.html";
  const own = ZenSiteSearch.save({
    name: "Dummy",
    keywords: "dummy",
    searchUrl: `${page}?q={searchTerms}`,
  });
  await withSymbols(async symbol => {
    await BrowserTestUtils.withNewTab("about:mozilla", async browser => {
      gURLBar.focus();
      // Typed and sent before any result could show.
      gURLBar.value = "";
      const loaded = BrowserTestUtils.browserLoaded(browser, false, url =>
        url.startsWith(page)
      );
      EventUtils.sendString(`a&b ${symbol}dummy`);
      EventUtils.synthesizeKey("KEY_Enter");
      await loaded;
      is(
        gBrowser.currentURI.spec,
        `${page}?q=a%26b`,
        "Enter goes to the site's results"
      );

      const search = async (query, start) => {
        const results = BrowserTestUtils.browserLoaded(
          browser,
          false,
          `${page}?q=${query}`
        );
        gURLBar.focus();
        start();
        EventUtils.synthesizeKey("KEY_Enter");
        await results;
        ok(true, `"${query}" goes to the site, not to the default engine`);
      };
      // The view is closed, like after "Paste and Go".
      await search("pasted", () => {
        gURLBar.value = `pasted ${symbol}dummy`;
      });
      await search("mode", () => {
        gURLBar.searchMode = {
          source: SOURCE(),
          zenSiteSearch: own.id,
          isPreview: false,
        };
        gURLBar.value = "mode";
      });
    });
  });
  ZenSiteSearch.remove(own.id);
});

add_task(async function test_short_shortcuts_of_engines() {
  const engine = (await SearchService.getEngines()).find(
    ({ id }) => id == "google"
  );
  ok(engine, "The browser comes with Google");
  const search = keyword => ZenSiteSearch.findByKeyword(keyword);
  is(search("g")?.engineName, engine.name, "g searches Google");
  is(ZenSiteSearch.match("g", ""), null, "But not without the symbol");
  is(ZenSiteSearch.keywordOwner("g"), null, "It can be taken");

  const own = ZenSiteSearch.save({
    name: "Mine",
    keywords: "g",
    searchUrl: "https://example.org/g?q={searchTerms}",
  });
  is(search("g")?.id, own.id, "The user's own search wins");
  ok(
    !ZenSiteSearch.getEngineKeywords(engine).includes("g"),
    "And the engine no longer shows it"
  );
  ZenSiteSearch.remove(own.id);
  is(search("g")?.engineName, engine.name, "Until it's gone");
});
