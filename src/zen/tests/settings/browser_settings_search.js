/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_task(async function test_search_engines() {
  const win = await openSettingsWindow(() => ZenSettings.open("search"));
  const doc = win.document;
  const list = doc.getElementById("zen-settings-search-engines");
  const engines = await SearchService.getEngines();
  const defaultEngine = await SearchService.getDefault();
  await TestUtils.waitForCondition(
    () => list.children.length == engines.length,
    "Every search engine has a row"
  );
  const rowFor = engine => list.querySelector(`[data-id="${engine.id}"]`);
  ok(
    rowFor(defaultEngine).querySelector("moz-toggle").disabled,
    "The default engine can't be turned off"
  );

  const engine = engines.find(e => e != defaultEngine && !e.hidden);
  const originalAlias = engine.alias;
  registerCleanupFunction(() => {
    engine.hidden = false;
    engine.alias = originalAlias;
  });

  await clickToggle(rowFor(engine).querySelector("moz-toggle"));
  ok(engine.hidden, "Turning an engine off hides it");
  await TestUtils.waitForCondition(
    () => !rowFor(engine).querySelector("moz-toggle").pressed,
    "The row shows the engine as off"
  );
  const defaultList = doc.getElementById("zen-settings-search-engine");
  ok(
    ![...defaultList.menupopup.children].some(i => i.value == engine.id),
    "A hidden engine can't be picked as the default"
  );
  await clickToggle(rowFor(engine).querySelector("moz-toggle"));
  ok(!engine.hidden, "Turning it on again shows it");

  await TestUtils.waitForCondition(
    () => rowFor(engine).querySelector("moz-toggle").pressed,
    "The row shows the engine as on"
  );
  const openDialog = async row => {
    row.querySelector('[data-command="edit"]').click();
    return searchDialog(win);
  };
  let dialog = await openDialog(rowFor(engine));
  ok(
    dialog.document.getElementById("zen-site-search-url-field").hidden,
    "Only the shortcut of an engine that comes with the browser can change"
  );
  typeIn(dialog, "keywords", "zensettingstest");
  await acceptDialog(dialog);
  await TestUtils.waitForCondition(
    () => shortcutsOf(rowFor(engine)).includes("@zensettingstest"),
    "The new shortcut shows"
  );
  is(engine.alias, "@zensettingstest", "And was set on the engine");

  const other = engines.find(e => e != engine);
  dialog = await openDialog(rowFor(other));
  typeIn(dialog, "keywords", "zensettingstest");
  ok(isAcceptDisabled(dialog), "A shortcut another engine has is refused");
  await cancelDialog(dialog);

  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_site_search_key() {
  const pref = "zen.urlbar.site-search.space-key";
  const win = await openSettingsWindow(() => ZenSettings.open("search"));
  const group = win.document.getElementById("zen-settings-site-search-key");
  const [tab, tabOrSpace] = group.children;
  ok(tab.selected, "Tab alone is the default");

  EventUtils.synthesizeMouseAtCenter(tabOrSpace, {}, win);
  ok(Services.prefs.getBoolPref(pref), "Picking Tab or Space sets the pref");
  ok(tabOrSpace.selected, "And shows as picked");

  Services.prefs.clearUserPref(pref);
  await TestUtils.waitForCondition(
    () => tab.selected,
    "The radios follow the pref"
  );

  await BrowserTestUtils.closeWindow(win);
});
