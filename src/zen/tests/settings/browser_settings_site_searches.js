/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);

const SYMBOL_PREF = "zen.urlbar.site-search.symbol";

const own = () => ZenSiteSearch.getAll().filter(site => !site.builtIn);
const get = id => ZenSiteSearch.getAll().find(site => site.id == id);
const rowOf = (win, id) =>
  win.document.querySelector(`.zen-settings-search[data-id="${id}"]`);
const button = (win, id, command) =>
  rowOf(win, id)?.querySelector(`[data-command="${command}"]`);
const value = (dialog, field) =>
  dialog.document.getElementById(`zen-site-search-${field}`).value;
const status = (dialog, field) =>
  dialog.document.getElementById(`zen-site-search-${field}-status`);

async function openSearchSettings() {
  const win = await openSettingsWindow(() => ZenSettings.open("search"));
  await TestUtils.waitForCondition(
    () => rowOf(win, "youtube"),
    "The sites are listed"
  );
  return win;
}

registerCleanupFunction(() => {
  own().forEach(site => ZenSiteSearch.remove(site.id));
  ZenSiteSearch.resetAll();
  Services.prefs.clearUserPref(SYMBOL_PREF);
});

add_task(async function test_add_from_a_results_page() {
  const win = await openSearchSettings();
  win.document.getElementById("zen-settings-search-add").click();
  const dialog = await searchDialog(win);
  is(
    dialog.document.activeElement.id,
    "zen-site-search-url",
    "The address comes first"
  );
  ok(isAcceptDisabled(dialog), "There's nothing to save yet");
  ok(!status(dialog, "name").hasAttribute("data-error"), "And no complaints");

  typeIn(
    dialog,
    "url",
    "https://www.example.org/results?search_query=cute+cats&page=2",
    "insertFromPaste"
  );
  is(value(dialog, "name"), "Example", "The name is suggested");
  is(value(dialog, "keywords"), "example", "So is the shortcut");
  const checked = dialog.document.querySelector(
    ".zen-site-search-part input:checked"
  );
  ok(
    checked.parentNode.textContent.includes("cute cats"),
    "The part that is the query is found, and can be checked"
  );
  ok(!isAcceptDisabled(dialog), "It can be saved right away");
  typeIn(dialog, "keywords", "ex, sample");
  await acceptDialog(dialog);

  const [site] = own();
  is(
    site.searchUrl,
    "https://www.example.org/results?search_query={searchTerms}",
    "The address was worked out"
  );
  await TestUtils.waitForCondition(() => rowOf(win, site.id), "It's listed");
  Assert.deepEqual(
    shortcutsOf(rowOf(win, site.id)),
    ["@ex", "@sample"],
    "With its shortcuts"
  );

  button(win, site.id, "edit").click();
  const edit = await searchDialog(win);
  is(
    value(edit, "url"),
    "https://www.example.org/results?search_query=%s",
    "Editing starts with what was saved"
  );
  typeIn(edit, "name", "<img src=x onerror=alert(1)>");
  await acceptDialog(edit);
  await TestUtils.waitForCondition(
    () => rowOf(win, site.id)?.textContent.includes("<img src=x"),
    "The new name shows as text"
  );
  is(rowOf(win, site.id).querySelector("[onerror]"), null, "And only that");

  button(win, site.id, "remove").click();
  await TestUtils.waitForCondition(
    () => !rowOf(win, site.id),
    "Removing it takes it off the list"
  );
  is(own().length, 0, "And away for good");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_problems_in_the_dialog() {
  const win = await openSearchSettings();
  win.document.getElementById("zen-settings-search-add").click();
  const dialog = await searchDialog(win);

  typeIn(dialog, "url", "javascript:alert('%s')", "insertFromPaste");
  ok(status(dialog, "url").hasAttribute("data-error"), "Only websites do");
  ok(isAcceptDisabled(dialog), "It can't be saved");

  typeIn(dialog, "url", "https://example.org/watch?v=abc", "insertFromPaste");
  ok(isAcceptDisabled(dialog), "Nor can a page without a query");
  const part = dialog.document.querySelector(
    '.zen-site-search-part input[value="1"]'
  );
  part.click();
  ok(!isAcceptDisabled(dialog), "Until the user says which part it is");

  typeIn(dialog, "keywords", "yt");
  ok(
    status(dialog, "keywords").hasAttribute("data-error"),
    "A shortcut that is taken is reported while typing"
  );
  await dialog.document.l10n.translateElements([status(dialog, "keywords")]);
  ok(
    status(dialog, "keywords").textContent.includes("YouTube"),
    "With who has it"
  );
  ok(isAcceptDisabled(dialog), "And can't be saved");
  typeIn(dialog, "keywords", "a/b");
  ok(isAcceptDisabled(dialog), "Neither can one that can't work");
  await cancelDialog(dialog);
  is(own().length, 0, "Cancel saves nothing");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_built_in_sites() {
  const win = await openSearchSettings();
  const toggle = rowOf(win, "youtube").querySelector("moz-toggle");
  await clickToggle(toggle);
  ok(!get("youtube").enabled, "A site can be turned off");
  await TestUtils.waitForCondition(
    () => rowOf(win, "youtube").hasAttribute("data-off"),
    "The row shows it"
  );
  is(
    rowOf(win, "youtube").querySelector("moz-toggle"),
    toggle,
    "The toggle is still the same, so it keeps the focus and its animation"
  );
  await clickToggle(toggle);
  ok(get("youtube").enabled, "And on again");

  is(button(win, "youtube", "reset"), null, "There's nothing to reset");
  button(win, "youtube", "edit").click();
  const dialog = await searchDialog(win);
  typeIn(dialog, "keywords", "tube");
  await acceptDialog(dialog);
  await TestUtils.waitForCondition(
    () => button(win, "youtube", "reset"),
    "A changed site can be reset"
  );
  Assert.deepEqual(shortcutsOf(rowOf(win, "youtube")), ["@tube"]);

  button(win, "youtube", "edit").focus();
  button(win, "youtube", "reset").click();
  await TestUtils.waitForCondition(
    () => !button(win, "youtube", "reset"),
    "It's as it came"
  );
  ok(!get("youtube").modified, "Also in the store");
  is(
    win.document.activeElement,
    button(win, "youtube", "edit"),
    "The focus stays in the row"
  );
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_add_as_search_engine() {
  const win = await openSearchSettings();
  win.document.getElementById("zen-settings-search-add").click();
  const dialog = await searchDialog(win);
  typeIn(dialog, "url", "https://example.org/?q=%s");
  typeIn(dialog, "name", "Zen Test Engine");
  typeIn(dialog, "keywords", "zte");
  dialog.document.getElementById("zen-site-search-engine").click();
  await acceptDialog(dialog);
  const engine = SearchService.getEngineByName("Zen Test Engine");
  ok(engine, "It's a search engine");
  is(engine.alias, "@zte", "With the shortcut");
  is(own().length, 0, "And not on the list twice");
  is(
    engine.getSubmission("a b").uri.spec,
    "https://example.org/?q=a+b",
    "It searches the address"
  );
  await TestUtils.waitForCondition(
    () => button(win, engine.id, "remove"),
    "It's listed and can be removed"
  );

  button(win, engine.id, "edit").click();
  const edit = await searchDialog(win);
  is(value(edit, "url"), "https://example.org/?q=%s", "Its address shows");
  is(value(edit, "keywords"), "zte", "And its shortcut");
  typeIn(edit, "url", "https://example.org/find?s=%s");
  typeIn(edit, "keywords", "zte2");
  await acceptDialog(edit);
  await TestUtils.waitForCondition(
    () => shortcutsOf(rowOf(win, engine.id)).includes("@zte2"),
    "The change shows"
  );
  is(
    engine.getSubmission("cats").uri.spec,
    "https://example.org/find?s=cats",
    "The engine searches the new address"
  );

  button(win, engine.id, "remove").click();
  await TestUtils.waitForCondition(
    () => !SearchService.getEngineByName("Zen Test Engine"),
    "Which removes the engine"
  );
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_symbol_setting() {
  const win = await openSearchSettings();
  const { document: doc } = win;
  const group = doc.getElementById("zen-settings-site-search-symbol");
  const argsOf = id => doc.l10n.getAttributes(doc.getElementById(id)).args;
  is(group.value, "at", "It's @ by default");
  Assert.deepEqual(shortcutsOf(rowOf(win, "github")), ["@gh", "@github"]);

  group.scrollIntoView();
  EventUtils.synthesizeMouseAtCenter(
    group.querySelector('radio[value="exclamation"]'),
    {},
    win
  );
  is(
    Services.prefs.getStringPref(SYMBOL_PREF),
    "exclamation",
    "The choice is stored"
  );
  await TestUtils.waitForCondition(
    () => shortcutsOf(rowOf(win, "github"))[0] == "!gh",
    "The list follows"
  );
  Assert.deepEqual(
    [...doc.querySelectorAll(".zen-settings-search-shortcuts kbd")]
      .map(shortcut => shortcut.textContent)
      .filter(text => !text.startsWith("!")),
    [],
    "Everywhere, and in one way only"
  );
  is(
    argsOf("zen-settings-site-search-symbol-description").shortcut,
    "\u2066!yt\u2069",
    "So does the example"
  );
  is(
    argsOf("zen-settings-site-search-key-description").symbol,
    "!",
    "And this"
  );
  is(argsOf("zen-settings-searches-description").symbol, "!", "And that");

  button(win, "github", "edit").click();
  const dialog = await searchDialog(win);
  is(
    dialog.document.getElementById("zen-site-search-symbol").textContent,
    "!",
    "The dialog shows the symbol in front of the shortcut"
  );
  is(
    dialog.document.l10n.getAttributes(status(dialog, "keywords")).args.keyword,
    "\u2066!gh\u2069",
    "And in its example"
  );
  await cancelDialog(dialog);

  Services.prefs.setStringPref(SYMBOL_PREF, "!");
  await TestUtils.waitForCondition(
    () => shortcutsOf(rowOf(win, "github"))[0] == "@gh",
    "Anything else means @"
  );
  is(group.value, "at", "And shows as that");
  Services.prefs.clearUserPref(SYMBOL_PREF);
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_short_shortcut_of_an_engine() {
  const engine = (await SearchService.getEngines()).find(
    ({ id }) => id == "google"
  );
  ok(engine, "The browser comes with Google");
  const win = await openSearchSettings();
  const waitForShortcuts = (expected, message) =>
    TestUtils.waitForCondition(
      () => shortcutsOf(rowOf(win, engine.id)).join() == expected,
      message
    );
  const edit = async keyword => {
    button(win, engine.id, "edit").click();
    const dialog = await searchDialog(win);
    const shown = value(dialog, "keywords");
    typeIn(dialog, "keywords", keyword);
    ok(!isAcceptDisabled(dialog), `"${keyword}" can be saved`);
    await acceptDialog(dialog);
    return shown;
  };

  await waitForShortcuts("@g,@google", "The short one is listed");
  is(await edit("goo"), "g", "And can be changed");
  await waitForShortcuts("@goo,@google", "The new one replaces it");
  is(engine.alias, "@goo", "The engine has it");
  is(await edit(""), "goo", "It can be taken away");
  await waitForShortcuts("@google", "None comes back");
  is(await edit("g"), "", "Or be given again");
  await waitForShortcuts("@g,@google", "It works like before");
  is(engine.alias, "", "Without an alias");

  const site = ZenSiteSearch.save({
    name: "Mine",
    keywords: "g",
    searchUrl: "https://example.org/g?q={searchTerms}",
  });
  await waitForShortcuts("@google", "The user's own search takes it");
  ok(
    !rowOf(win, engine.id).querySelector("[data-warning]"),
    "Which is nothing to warn about"
  );
  ZenSiteSearch.remove(site.id);
  await waitForShortcuts("@g,@google", "Until it's gone");

  is(await edit(""), "g", "Taken away once more");
  await waitForShortcuts("@google", "It's gone");
  ZenSiteSearch.resetAll();
  await waitForShortcuts("@g,@google", "Restoring the defaults brings it back");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_searches_of_the_browser_are_listed() {
  const win = await openSearchSettings();
  const list = win.document.getElementById("zen-settings-local-searches");
  await TestUtils.waitForCondition(() => list.children.length, "They show");
  const shortcuts = [...list.children].flatMap(shortcutsOf);
  for (const shortcut of ["@history", "@bookmarks", "@tabs", "@actions"]) {
    ok(shortcuts.includes(shortcut), `${shortcut} is in the list`);
  }
  ok(!list.querySelector("button, moz-toggle"), "There's nothing to change");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_sites_from_the_history() {
  const { PlacesTestUtils } = ChromeUtils.importESModule(
    "resource://testing-common/PlacesTestUtils.sys.mjs"
  );
  registerCleanupFunction(() => PlacesUtils.history.clear());
  await PlacesTestUtils.addVisits([
    "https://www.example.org/find?q=cats",
    "https://www.example.org/find?q=dogs",
    "https://www.example.net/find?q=dogs",
  ]);
  const win = await openSearchSettings();
  const group = win.document.getElementById("zen-settings-suggested-searches");
  await TestUtils.waitForCondition(() => !group.hidden, "They are suggested");
  const rows = group.querySelectorAll(".zen-settings-search");
  is(rows.length, 1, "Only what was searched more than once");
  rows[0].querySelector("button").click();
  await TestUtils.waitForCondition(() => group.hidden, "Nothing is left");
  const [site] = own();
  is(site.searchUrl, "https://www.example.org/find?q={searchTerms}");
  await TestUtils.waitForCondition(() => rowOf(win, site.id), "It's listed");
  ZenSiteSearch.remove(site.id);

  win.document.getElementById("zen-settings-search-add").click();
  const dialog = await searchDialog(win);
  typeIn(dialog, "url", "example.net");
  await TestUtils.waitForCondition(
    () => !isAcceptDisabled(dialog),
    "The name of a site is enough when it was searched before"
  );
  is(value(dialog, "name"), "Example");
  await acceptDialog(dialog);
  is(own()[0].searchUrl, "https://www.example.net/find?q={searchTerms}");
  ZenSiteSearch.remove(own()[0].id);

  win.document.getElementById("zen-settings-search-add").click();
  const other = await searchDialog(win);
  typeIn(other, "url", "example.invalid", "insertFromPaste");
  await TestUtils.waitForCondition(
    () =>
      status(other, "url").dataset.l10nId ==
      "zen-site-search-dialog-url-not-found",
    "Otherwise it says what to do"
  );
  ok(isAcceptDisabled(other), "And can't be saved");
  await cancelDialog(other);
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_the_page_of_firefox_opens_the_list() {
  await BrowserTestUtils.withNewTab("about:preferences#search", async tab => {
    const doc = tab.contentDocument;
    let button;
    await TestUtils.waitForCondition(() => {
      button = doc.getElementById("zenSearchShortcuts");
      return button && BrowserTestUtils.isVisible(button);
    }, "It has a button instead of a list of its own");
    ok(!doc.getElementById("engineList"), "The other list is gone");
    const win = await openSettingsWindow(() => button.click());
    await TestUtils.waitForCondition(
      () => rowOf(win, "youtube"),
      "The one list opens"
    );
    await BrowserTestUtils.closeWindow(win);
  });
});
