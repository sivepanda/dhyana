/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { PlacesTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/PlacesTestUtils.sys.mjs"
);
const { SearchService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/search/SearchService.sys.mjs"
);
const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);
const { ZenSiteSearchUI } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearchUI.sys.mjs"
);

const FOLDER = "https://example.com/browser/zen/tests/urlbar/";
const RESULTS = `${FOLDER}site_search_form.html?q=`;
const OFFER_PREF = "zen.urlbar.site-search.offer";

const own = () => ZenSiteSearch.getAll().filter(site => !site.builtIn);
const offerButton = (win = window) =>
  win.document.getElementById("zen-add-site-search-button");
const toast = id =>
  [...document.querySelectorAll("#zen-toast-container > *")].find(
    element => element._messageId == id
  );
const standsOut = () => offerButton().hasAttribute("showing");

const isOffered = (expected, message, win = window) =>
  TestUtils.waitForCondition(
    () => offerButton(win) && offerButton(win).hidden != expected,
    message
  );

async function load(url, win = window) {
  const browser = win.gBrowser.selectedBrowser;
  const loaded = BrowserTestUtils.browserLoaded(browser, false, url);
  BrowserTestUtils.startLoadingURIString(browser, url);
  await loaded;
}

// Longer than a page has to stay before it counts as a search.
// eslint-disable-next-line mozilla/no-arbitrary-setTimeout
const settle = () => new Promise(resolve => setTimeout(resolve, 1500));

async function forget() {
  own().forEach(site => ZenSiteSearch.remove(site.id));
  gZenUIManager.hideToast("zen-site-search-saved-toast");
  await new Promise(resolve =>
    Cc["@mozilla.org/content-pref/service;1"]
      .getService(Ci.nsIContentPrefService2)
      .removeAllDomains(null, { handleCompletion: resolve })
  );
}

registerCleanupFunction(async () => {
  await forget();
  await PlacesUtils.history.clear();
});

add_task(async function test_button_adds_in_one_click() {
  await BrowserTestUtils.withNewTab("about:blank", async () => {
    await load(`${FOLDER}site_search_form.html`);
    await settle();
    ok(offerButton().hidden, "A page that isn't about a search offers nothing");

    await load(`${RESULTS}cute+cats`);
    await isOffered(true, "A results page offers it");
    is(own().length, 0, "Nothing is saved by itself");
    offerButton().click();
    await TestUtils.waitForCondition(() => own().length, "It's saved");
    const [site] = own();
    is(site.searchUrl, `${RESULTS}{searchTerms}`);
    is(site.name, "Example");
    Assert.deepEqual(site.keywords, ["example"]);
    await isOffered(false, "It isn't offered again");
    await TestUtils.waitForCondition(
      () =>
        toast("zen-site-search-saved-toast")
          ?.querySelector(".description")
          ?.textContent.includes("@example"),
      "A toast says how to use it"
    );

    ZenSiteSearch.setEnabled(site.id, false);
    await settle();
    ok(offerButton().hidden, "Not even when the user has turned it off");
    ZenSiteSearch.remove(site.id);
    await isOffered(true, "But again when it was removed");
  });
  await isOffered(false, "The button belongs to the tab");
  await forget();
});

add_task(async function test_second_search_stands_out() {
  await BrowserTestUtils.withNewTab("about:blank", async () => {
    await load(`${RESULTS}cute+cats`);
    await settle();
    ok(!offerButton().hidden, "The button is there");
    ok(!standsOut(), "It's quiet for one search");
    await load(`${RESULTS}cute+cats+sleeping`);
    await settle();
    ok(!standsOut(), "More of the same words is the same search");
    await load(`${RESULTS}bread`);
    await TestUtils.waitForCondition(standsOut, "It stands out for the second");
    await TestUtils.waitForCondition(
      () => getComputedStyle(offerButton()).visibility == "visible",
      "And shows without the pointer there"
    );
    offerButton().click();
    await TestUtils.waitForCondition(() => own().length, "It adds the site");
    ok(!standsOut(), "And is done");

    ZenSiteSearch.remove(own()[0].id);
    await load(`${RESULTS}butter`);
    await isOffered(true, "The button is there again");
    await settle();
    ok(!standsOut(), "A site stands out only once");
  });
  await forget();
});

add_task(async function test_turned_off() {
  await SpecialPowers.pushPrefEnv({ set: [[OFFER_PREF, false]] });
  await BrowserTestUtils.withNewTab(`${RESULTS}cats`, async () => {
    await settle();
    ok(offerButton().hidden, "Nothing is offered");
    await SpecialPowers.popPrefEnv();
    await isOffered(true, "Until it's turned on");
  });
});

add_task(async function test_private_window() {
  const win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  await TestUtils.waitForCondition(() => offerButton(win), "It has started");
  await load(`${RESULTS}cats`, win);
  await settle();
  ok(offerButton(win).hidden, "Nothing is offered in a private window");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_engine_of_the_page() {
  await BrowserTestUtils.withNewTab(
    `${FOLDER}site_search_engine.html`,
    async () => {
      await isOffered(true, "A page that names an engine offers it");
      offerButton().click();
      let engine;
      await TestUtils.waitForCondition(() => {
        engine = SearchService.getEngineByName("Offered Engine");
        return engine && ZenSiteSearch.getEngineShortcut(engine);
      }, "The engine is added, with a shortcut");
      is(ZenSiteSearch.getEngineShortcut(engine), "example");
      await isOffered(false, "It isn't offered again");
      ok(ZenSiteSearch.isCovered("www.example.com"), "Its site has a search");
      ok(!ZenSiteSearch.isCovered("example.org"), "Another one hasn't");
      await SearchService.removeEngine(
        engine,
        SearchService.CHANGE_REASON.UNKNOWN
      );
    }
  );
});

add_task(async function test_history() {
  await PlacesUtils.history.clear();
  await PlacesTestUtils.addVisits([
    "https://www.example.org/find?q=cats&session=a1b2c3",
    "https://www.example.org/find?q=dogs",
    "https://example.net/search?q=only+once",
    "https://www.youtube.com/results?search_query=cats",
    "https://www.youtube.com/results?search_query=dogs",
    "https://shop.example.org/",
  ]);
  const found = await ZenSiteSearchUI.findInHistory();
  Assert.deepEqual(
    found.map(({ host, template }) => [host, template]),
    [["example.org", "https://www.example.org/find?q={searchTerms}"]],
    "Sites that were searched twice and have no search"
  );
  const [once] = await ZenSiteSearchUI.findInHistory("www.example.net");
  is(
    once.template,
    "https://example.net/search?q={searchTerms}",
    "Once is enough for a site the user names"
  );
  Assert.deepEqual(await ZenSiteSearchUI.findInHistory("example.invalid"), []);
});

add_task(async function test_what_has_a_search_already() {
  await ZenSiteSearch.promiseEngines();
  for (const host of ["youtube.com", "m.youtube.com", "www.google.de"]) {
    ok(ZenSiteSearch.isCovered(host), `${host} has one`);
  }
  for (const host of ["notyoutube.com", "localhost", "com"]) {
    ok(!ZenSiteSearch.isCovered(host), `${host} has none`);
  }
});
