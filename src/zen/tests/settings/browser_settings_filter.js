/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSettingsIndex } = ChromeUtils.importESModule(
  "resource:///modules/zen/settings/ZenSettingsIndex.sys.mjs"
);

async function filter(win, text) {
  const input = win.document.getElementById("zen-settings-filter");
  input.focus();
  input.select();
  if (text) {
    EventUtils.sendString(text, win);
  } else {
    EventUtils.synthesizeKey("KEY_Backspace", {}, win);
  }
}

const firefoxGroup = win =>
  win.document.getElementById("zen-settings-filter-firefox");
const firefoxRow = (win, id) =>
  firefoxGroup(win).querySelector(`[data-setting="${id}"]`);

/** Waits until the page lights up a setting, and returns it. */
async function litUp(browser) {
  let element;
  await TestUtils.waitForCondition(() => {
    element = browser.contentDocument?.querySelector(".spotlight");
    return element;
  }, "The setting is pointed out");
  return element;
}

add_task(async function test_lists_firefox_settings() {
  const win = await openSettingsWindow();
  const doc = win.document;
  const empty = doc.getElementById("zen-settings-filter-empty");
  ok(firefoxGroup(win).hidden, "Nothing is listed before a search");

  await filter(win, "camera");
  await TestUtils.waitForCondition(
    () => firefoxRow(win, "permissions-camera2"),
    "A setting of Firefox is listed"
  );
  const row = firefoxRow(win, "permissions-camera2");
  ok(row.checkVisibility(), "And shown");
  ok(row.textContent.includes("Permissions"), "With the page it is on");
  ok(empty.hidden, "So it doesn't say that nothing was found");

  await filter(win, "scrolling");
  await TestUtils.waitForCondition(
    () => firefoxGroup(win).hidden,
    "Only Zen's own has this"
  );
  ok(isPaneShown(win, "advanced"), "And shows it");
  ok(empty.hidden, "That is something");

  await filter(win, "qqzz");
  await TestUtils.waitForCondition(() => !empty.hidden, "Nothing is found");
  ok(firefoxGroup(win).hidden, "In neither");

  await filter(win, "e");
  await TestUtils.waitForCondition(
    () => !firefoxGroup(win).hidden,
    "Many are found"
  );
  is(
    firefoxGroup(win).querySelectorAll("button").length,
    10,
    "They don't fill the window"
  );

  await filter(win, "");
  ok(firefoxGroup(win).hidden, "Without a search they are gone");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_opens_the_setting() {
  for (const [text, id, pane] of [
    ["camera", "permissions-camera2", "panePermissionsData"],
    ["proxy", "network-proxy-connection-settings2", "paneConnectionSecurity"],
  ]) {
    const win = await openSettingsWindow();
    await filter(win, text);
    await TestUtils.waitForCondition(
      () => firefoxRow(win, id),
      `"${text}" finds it`
    );
    const closed = BrowserTestUtils.domWindowClosed(win);
    await expectFirefoxSettingsTab(async () => {
      EventUtils.synthesizeMouseAtCenter(firefoxRow(win, id), {}, win);
      await closed;
      const browser = await TestUtils.waitForCondition(
        () =>
          gBrowser.selectedBrowser.currentURI.spec.startsWith(
            "about:preferences"
          ) && gBrowser.selectedBrowser,
        "The page opens"
      );
      const setting = await litUp(browser);
      ok(setting.querySelector(`[data-l10n-id="${id}"]`), "The right one");
      is(browser.contentWindow.gLastCategory.category, pane, `On ${pane}`);
      const { top, bottom } = setting.getBoundingClientRect();
      ok(
        top >= 0 && bottom <= browser.contentWindow.innerHeight,
        "And it's in view"
      );
    });
  }
});

add_task(async function test_page_that_is_open_already() {
  await BrowserTestUtils.withNewTab("about:preferences", async browser => {
    await TestUtils.waitForCondition(
      () => browser.contentWindow.gLastCategory?.category == "paneSync",
      "The page is on another pane"
    );
    const tabs = gBrowser.tabs.length;
    await ZenSettings.openEntry({
      place: "firefox",
      pane: "panePrivacy",
      id: "sitedata-delete-on-close2",
    });
    is(gBrowser.tabs.length, tabs, "No other tab is opened");
    const setting = await litUp(browser);
    ok(
      setting.querySelector('[data-l10n-id="sitedata-delete-on-close2"]'),
      "The setting is pointed out"
    );
  });
});

add_task(async function test_points_out_a_setting_in_the_window() {
  const id = "zen-settings-window-pip-auto";
  const entry = { place: "zen", pane: "advanced", id };
  const win = await openSettingsWindow(() => ZenSettings.openEntry(entry));
  ok(isPaneShown(win, "advanced"), "The window opens on its pane");
  const lit = () => win.document.querySelector("[data-found]");
  const isInView = () => {
    const { top, bottom } = lit().getBoundingClientRect();
    return top >= 0 && bottom <= win.innerHeight;
  };
  await TestUtils.waitForCondition(lit, "The setting is pointed out");
  ok(lit().querySelector(`[data-l10n-id="${id}"]`), "The right one");
  ok(isInView(), "It's in view");
  await TestUtils.waitForCondition(() => !lit(), "Only for a moment");

  await ZenSettings.openEntry({
    place: "zen",
    pane: "search",
    id: "zen-settings-window-search-suggestions-private",
  });
  is(countSettingsWindows(), 1, "An open window is used");
  await TestUtils.waitForCondition(lit, "Another one is pointed out");
  ok(isPaneShown(win, "search"), "On its own pane");
  ok(isInView(), "It's in view");

  // Its row is only on the pane once the list of shortcuts is made.
  const [vim] = await ZenSettingsIndex.search("vim keys for find", "zen");
  await ZenSettings.openEntry(vim);
  await TestUtils.waitForCondition(
    () => lit()?.querySelector(`[data-l10n-id="${vim.id}"]`),
    `${vim.label} is pointed out on ${vim.pane}`
  );
  ok(isInView(), "It's in view");
  await BrowserTestUtils.closeWindow(win);
});
