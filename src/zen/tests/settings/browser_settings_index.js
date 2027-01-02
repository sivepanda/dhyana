/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSettingsIndex } = ChromeUtils.importESModule(
  "resource:///modules/zen/settings/ZenSettingsIndex.sys.mjs"
);
const { FIREFOX_PANES } = ChromeUtils.importESModule(
  "resource:///modules/zen/settings/ZenFirefoxSettings.sys.mjs"
);

const idsOf = entries => entries.map(entry => entry.id);

async function allSettings() {
  const entries = new Set();
  // Every name has one of these.
  for (const letter of "aeiou") {
    for (const entry of await ZenSettingsIndex.search(letter)) {
      entries.add(entry);
    }
  }
  return [...entries];
}

add_task(async function test_firefox_settings_are_where_the_list_says() {
  await BrowserTestUtils.withNewTab("about:preferences", async browser => {
    const { contentWindow, contentDocument } = browser;
    await TestUtils.waitForCondition(
      () => contentWindow.gSearchResultsPane?.inited,
      "The page is ready"
    );
    for (const { pane, l10nId, ids } of FIREFOX_PANES) {
      await contentWindow.gotoPref(pane);
      is(contentWindow.gLastCategory.category, pane, `${pane} can be opened`);
      if (!ids.length) {
        continue;
      }
      const section = [
        ...contentDocument.querySelectorAll("setting-pane"),
      ].find(({ name }) => name == pane);
      is(section.config.l10nId, l10nId, `${pane} has that title`);
      for (const id of ids) {
        const isShown = () =>
          [...section.querySelectorAll(`[data-l10n-id="${id}"]`)].some(
            element => element.checkVisibility()
          );
        // Some are filled in late. This throws if it never comes.
        await TestUtils.waitForCondition(isShown, `${id} is on ${pane}`);
      }
    }
  });
});

add_task(async function test_names() {
  const panes = await ZenSettingsIndex.getPanes();
  for (const { pane } of FIREFOX_PANES) {
    const entry = panes.find(p => p.place == "firefox" && p.pane == pane);
    ok(entry?.label, `${pane} is called "${entry?.label}"`);
  }
  const entries = await allSettings();
  const zenNames = new Set(
    entries.filter(e => e.place == "zen" && e.id).map(e => e.label)
  );
  for (const { pane, ids } of FIREFOX_PANES) {
    for (const id of ids) {
      const entry = entries.find(
        e => e.place == "firefox" && e.pane == pane && e.id == id
      );
      ok(entry, `${id} has a name: ${entry?.label}`);
      ok(!/[{<]/.test(entry?.label), "Which is finished");
      ok(!zenNames.has(entry?.label), "And is not in Zen's window too");
    }
  }
});

add_task(async function test_every_row_of_the_window_is_found() {
  const win = await openSettingsWindow();
  const doc = win.document;
  await doc.l10n.ready;
  const targets = (await allSettings())
    .filter(({ place }) => place == "zen")
    .map(({ pane, target }) => `${pane} ${target}`);
  const missed = [];
  for (const category of doc.querySelectorAll(
    ".zen-settings-category[data-pane]:not([hidden])"
  )) {
    const { pane } = category.dataset;
    category.click();
    for (const row of doc.querySelectorAll(
      `#zen-settings-pane-${pane} .zen-settings-toggle-row`
    )) {
      const text = row.querySelector(".zen-settings-row-text");
      const label = text.firstElementChild ?? text;
      const id = label.id || label.dataset.l10nId || label.dataset.labelFrom;
      // Without an id it was made by the window, such as a search engine.
      if (id && row.checkVisibility() && !targets.includes(`${pane} ${id}`)) {
        missed.push(id);
      }
    }
  }
  Assert.deepEqual(missed, [], "All that can be switched is found");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_matching() {
  const top = async query => (await ZenSettingsIndex.search(query))[0];
  is(
    (await top("smooth scroll"))?.id,
    "zen-settings-window-smooth-scroll",
    "A setting is found by part of its name"
  );
  is(
    (await top("SCROLLING  smooth"))?.id,
    "zen-settings-window-smooth-scroll",
    "In any order and case"
  );
  is((await top("camera"))?.id, "permissions-camera2", "In Firefox's page too");
  const privacy = await top("privacy & security");
  is(privacy.pane, "panePrivacy", "A pane is found by its name");
  is(privacy.id, null, "And comes before what is on it");
  is((await ZenSettingsIndex.search("qqzz")).length, 0, "Nonsense isn't");
  is((await ZenSettingsIndex.search("  ")).length, 0, "Nor is nothing");
});

add_task(async function test_what_is_not_there_is_not_found() {
  const find = async (query, id) =>
    idsOf(await ZenSettingsIndex.search(query)).includes(id);
  const hidden = [
    "hardware acceleration",
    "performance-allow-hw-accel",
    "browser.preferences.defaultPerformanceSettings.enabled",
  ];
  await SpecialPowers.pushPrefEnv({ set: [[hidden[2], true]] });
  ok(!(await find(...hidden)), "It's hidden with the recommended settings");
  await SpecialPowers.pushPrefEnv({ set: [[hidden[2], false]] });
  ok(await find(...hidden), "And there without them");
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();

  await SpecialPowers.pushPrefEnv({
    set: [["privacy.userContext.enabled", false]],
  });
  const panes = (await ZenSettingsIndex.getPanes()).filter(
    ({ place }) => place == "zen"
  );
  ok(panes.length, "There are panes");
  ok(
    !panes.some(({ pane }) => pane == "containers"),
    "But not the one that is off"
  );
  await SpecialPowers.popPrefEnv();
});
