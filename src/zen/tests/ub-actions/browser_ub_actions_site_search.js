/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

ChromeUtils.defineESModuleGetters(this, {
  globalActions: "resource:///modules/ZenUBGlobalActions.sys.mjs",
  UrlbarTestUtils: "resource://testing-common/UrlbarTestUtils.sys.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
});

const PAGE = "https://example.com/?search=cute+cats";

const action = id => globalActions.find(({ l10nId }) => l10nId == id);
const ADD = action("zen-action-add-site-search");
const EDIT = action("zen-action-edit-site-search");

async function runAction({ label }) {
  await UrlbarTestUtils.promiseAutocompleteResultPopup({
    window,
    waitForFocus,
    value: label,
  });
  let row;
  await TestUtils.waitForCondition(() => {
    row = [...gURLBar.view.panel.querySelectorAll(".urlbarView-row")].find(
      ({ result }) =>
        result?.providerName == "ZenUrlbarProviderGlobalActions" &&
        result.payload.title == label
    );
    return !!row && BrowserTestUtils.isVisible(row);
  }, `"${label}" is in the list`);
  EventUtils.synthesizeMouseAtCenter(row, {});

  let dialog;
  await TestUtils.waitForCondition(() => {
    dialog = [...document.querySelectorAll(".dialogFrame")]
      .map(frame => frame.contentWindow)
      .find(frame =>
        frame?.location.href.endsWith("zen-site-search-dialog.xhtml")
      );
    return !!dialog?.document.mozSubdialogReady;
  }, "The dialog opens");
  await dialog.document.mozSubdialogReady;
  return dialog;
}

const field = (dialog, name) =>
  dialog.document.getElementById(`zen-site-search-${name}`);

async function accept(dialog) {
  const closed = BrowserTestUtils.waitForEvent(dialog, "unload");
  field(dialog, "dialog").getButton("accept").click();
  await closed;
  await TestUtils.waitForCondition(
    () => !gDialogBox.isOpen,
    "The window can be used again"
  );
}

registerCleanupFunction(() => {
  for (const site of ZenSiteSearch.getAll()) {
    if (!site.builtIn) {
      ZenSiteSearch.remove(site.id);
    }
  }
});

add_task(async function test_add_and_edit_the_search_of_a_page() {
  await BrowserTestUtils.withNewTab("about:mozilla", () => {
    ok(!ADD.isAvailable(window), "A page of the browser has no search to add");
    ok(!EDIT.isAvailable(window), "Or to edit");
  });

  await BrowserTestUtils.withNewTab(PAGE, async () => {
    ok(ADD.isAvailable(window), "The site can get a search");
    ok(!EDIT.isAvailable(window), "It has none yet");
    let dialog = await runAction(ADD);
    is(
      field(dialog, "url").value,
      "https://example.com/?search=cute+cats",
      "The address of the results page is filled in"
    );
    await accept(dialog);
    is(
      ZenSiteSearch.getForHost("example.com")?.searchUrl,
      "https://example.com/?search={searchTerms}",
      "The search is saved"
    );

    ok(!ADD.isAvailable(window), "There's no second one to add");
    ok(EDIT.isAvailable(window), "Only the first to change");
    dialog = await runAction(EDIT);
    is(field(dialog, "name").value, "Example", "The dialog shows it");
    field(dialog, "name").value = "Changed";
    field(dialog, "name").dispatchEvent(
      new dialog.InputEvent("input", { bubbles: true })
    );
    await accept(dialog);
    is(
      ZenSiteSearch.getForHost("example.com")?.name,
      "Changed",
      "The change is saved"
    );
  });
});
