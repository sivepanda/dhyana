/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

ChromeUtils.defineESModuleGetters(this, {
  SearchTestUtils: "resource://testing-common/SearchTestUtils.sys.mjs",
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
  UrlbarTestUtils: "resource://testing-common/UrlbarTestUtils.sys.mjs",
  ZenSettings: "resource:///modules/zen/settings/ZenSettings.sys.mjs",
});

async function type(value) {
  await UrlbarTestUtils.promiseAutocompleteResultPopup({
    window,
    waitForFocus: SimpleTest.waitForFocus,
    value,
    fireInputEvent: true,
  });
}

async function searchSettings(query) {
  gURLBar.searchMode = {
    source: UrlbarShared.RESULT_SOURCE.SETTINGS,
    isPreview: false,
  };
  await type(query);
}

async function results() {
  const found = [];
  for (let i = 0; i < UrlbarTestUtils.getResultCount(window); i++) {
    found.push((await UrlbarTestUtils.getDetailsOfResultAt(window, i)).result);
  }
  return found;
}

async function leave() {
  gURLBar.searchMode = null;
  await UrlbarTestUtils.promisePopupClose(window);
  gURLBar.handleRevert();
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
    },
    { setAsDefault: true }
  );
  await SpecialPowers.pushPrefEnv({
    set: [["browser.search.suggest.enabled", true]],
  });
});

add_task(async function test_keyword() {
  for (const [name, symbol] of [
    ["at", "@"],
    ["exclamation", "!"],
  ]) {
    await SpecialPowers.pushPrefEnv({
      set: [["zen.urlbar.site-search.symbol", name]],
    });
    await type(symbol);
    const offer = (await results()).find(
      ({ payload }) => payload.keyword == UrlbarShared.RESTRICT_TOKENS.SETTINGS
    );
    Assert.deepEqual(
      offer?.payload.l10nRestrictKeywords,
      ["Settings"],
      `${symbol} lists it`
    );

    await type(`${symbol}settings `);
    await TestUtils.waitForCondition(
      () => gURLBar.searchMode?.source == UrlbarShared.RESULT_SOURCE.SETTINGS,
      `${symbol}settings searches them`
    );
    is(gURLBar.value, "", "The keyword is gone");
    const indicator = document.getElementById(
      "urlbar-search-mode-indicator-title"
    );
    await TestUtils.waitForCondition(
      () => indicator.textContent == "Settings",
      "And it says what is searched"
    );
    await leave();
    await SpecialPowers.popPrefEnv();
  }
});

add_task(async function test_without_text_lists_the_panes() {
  await searchSettings("");
  const found = (await results()).map(({ payload }) => payload.setting);
  ok(
    found.every(({ id }) => !id),
    "Only panes"
  );
  ok(
    found.some(({ place, pane }) => place == "zen" && pane == "tabs"),
    "Of Zen's window"
  );
  ok(
    found.some(
      ({ place, pane }) => place == "firefox" && pane == "panePrivacy"
    ),
    "And of Firefox's page"
  );
  await leave();
});

add_task(async function test_finds_only_settings() {
  await searchSettings("download");
  const found = await results();
  Assert.greater(found.length, 1, "There are results");
  ok(
    found.every(
      ({ source, providerName }) =>
        source == UrlbarShared.RESULT_SOURCE.SETTINGS &&
        providerName == "ZenUrlbarProviderSettings"
    ),
    "Nothing else is listed: no search, no suggestions"
  );
  const places = new Set(found.map(({ payload }) => payload.setting.place));
  is(places.size, 2, "Both places are searched");

  await searchSettings("qqzz");
  is(UrlbarTestUtils.getResultCount(window), 0, "Nonsense finds nothing");
  const { spec } = gBrowser.currentURI;
  EventUtils.synthesizeKey("KEY_Enter");
  is(gBrowser.currentURI.spec, spec, "And Enter doesn't search the web");
  ok(!gBrowser.selectedBrowser.webProgress.isLoadingDocument, "Nor later");
  await leave();

  await type("download");
  ok(
    (await results()).every(
      ({ providerName }) => providerName != "ZenUrlbarProviderSettings"
    ),
    "Any other search has no settings in it"
  );
  await leave();
});

add_task(async function test_enter_opens_zens_window() {
  const id = "zen-settings-window-smooth-scroll";
  await searchSettings("smooth scroll");
  is((await results())[0].payload.setting.id, id, "The setting is first");
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded(
    null,
    win => win.location.href == ZenSettings.windowURL
  );
  EventUtils.synthesizeKey("KEY_Enter");
  const win = await opened;
  const found = await TestUtils.waitForCondition(
    () => win.document.querySelector("[data-found]"),
    "The setting is pointed out"
  );
  ok(found.querySelector(`[data-l10n-id="${id}"]`), "The right one");
  await BrowserTestUtils.closeWindow(win);
  await SimpleTest.promiseFocus(window);
  await leave();
});

add_task(async function test_enter_opens_firefoxs_page() {
  // A page that is not replaced.
  await BrowserTestUtils.withNewTab("about:mozilla", async () => {
    const id = "permissions-camera2";
    await searchSettings("camera");
    is((await results())[0].payload.setting.id, id, "The setting is first");
    const tabOpened = BrowserTestUtils.waitForNewTab(
      gBrowser,
      url => url.startsWith("about:preferences"),
      true
    );
    EventUtils.synthesizeKey("KEY_Enter");
    const tab = await tabOpened;
    const found = await TestUtils.waitForCondition(
      () => tab.linkedBrowser.contentDocument.querySelector(".spotlight"),
      "The setting is pointed out"
    );
    ok(found.querySelector(`[data-l10n-id="${id}"]`), "The right one");
    BrowserTestUtils.removeTab(tab);
    await leave();
  });
});
