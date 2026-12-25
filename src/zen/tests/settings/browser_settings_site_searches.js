/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);

const BANGS_PREF = "zen.urlbar.site-search.bangs";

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
  Services.prefs.clearUserPref(BANGS_PREF);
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

add_task(async function test_bangs_setting() {
  const win = await openSearchSettings();
  Assert.deepEqual(
    shortcutsOf(rowOf(win, "github")),
    ["@gh", "@github"],
    "Only @"
  );
  await clickToggle(toggleFor(win, BANGS_PREF));
  ok(Services.prefs.getBoolPref(BANGS_PREF), "The toggle sets the pref");
  await TestUtils.waitForCondition(
    () => shortcutsOf(rowOf(win, "github")).includes("!gh"),
    "The list shows the bangs"
  );
  await BrowserTestUtils.closeWindow(win);
});
