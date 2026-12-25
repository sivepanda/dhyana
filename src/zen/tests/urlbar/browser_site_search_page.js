/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);
const { ZenSiteSearchUI } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearchUI.sys.mjs"
);

const FORM_PAGE =
  "https://example.com/browser/zen/tests/urlbar/site_search_form.html";

const own = () => ZenSiteSearch.getAll().filter(site => !site.builtIn);

async function searchDialog(win = window) {
  let dialog;
  await TestUtils.waitForCondition(() => {
    // There is one more frame, made ahead for the next dialog.
    dialog = [...win.document.querySelectorAll(".dialogFrame")]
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

async function press(dialog, button) {
  const closed = BrowserTestUtils.waitForEvent(dialog, "unload");
  field(dialog, "dialog").getButton(button).click();
  await closed;
}

async function openFieldMenu(win = window) {
  const menu = win.document.getElementById("contentAreaContextMenu");
  const shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  await BrowserTestUtils.synthesizeMouseAtCenter(
    "#search",
    { type: "contextmenu", button: 2 },
    win.gBrowser.selectedBrowser
  );
  await shown;
  return menu;
}

registerCleanupFunction(() =>
  own().forEach(site => ZenSiteSearch.remove(site.id))
);

add_task(async function test_search_field_menu() {
  await BrowserTestUtils.withNewTab(FORM_PAGE, async () => {
    const menu = await openFieldMenu();
    const item = document.getElementById("context-add-engine");
    ok(!item.hidden, "The menu of a search field offers it");
    is(item.dataset.l10nId, "zen-context-add-site-search");
    menu.activateItem(item);

    const dialog = await searchDialog();
    is(
      field(dialog, "url").value,
      "https://example.org/find?lang=en&q=%s",
      "The form says where the site is searched"
    );
    is(own().length, 0, "Nothing is saved before the user says so");
    field(dialog, "keywords").value = "formtest";
    field(dialog, "keywords").dispatchEvent(
      new dialog.InputEvent("input", { bubbles: true })
    );
    await press(dialog, "accept");
    is(
      own()[0].searchUrl,
      "https://example.org/find?lang=en&q={searchTerms}",
      "It was saved"
    );
    await TestUtils.waitForCondition(
      () =>
        document
          .querySelector("#zen-toast-container .description")
          ?.textContent.includes("@formtest"),
      "A toast says how to use it"
    );
  });
  ZenSiteSearch.remove(own()[0].id);
});

add_task(async function test_private_window() {
  const win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  await BrowserTestUtils.openNewForegroundTab(win.gBrowser, FORM_PAGE);
  const opened = ZenSiteSearchUI.openForPage(win);
  await press(await searchDialog(win), "cancel");
  await opened;
  is(own().length, 0, "Nothing is kept from a private window");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_forms_that_are_not_site_searches() {
  for (const form of [
    { method: "POST" },
    { charset: "windows-1252" },
    { url: "javascript:alert(1)" },
    { url: "https://user:pass@example.org/" },
    { formData: [["q", "nothing"]] },
  ]) {
    ok(
      !(await ZenSiteSearchUI.openForForm(window, {
        url: "https://example.org/",
        formData: [["q", "{searchTerms}"]],
        charset: "UTF-8",
        method: "GET",
        ...form,
      })),
      `${JSON.stringify(form)} isn't taken`
    );
  }
});

add_task(async function test_results_page_and_existing_search() {
  await BrowserTestUtils.withNewTab(`${FORM_PAGE}?q=cute+cats`, async () => {
    is(ZenSiteSearchUI.getPageAction(window).edits, false, "It can be added");
    let opened = ZenSiteSearchUI.openForPage(window);
    let dialog = await searchDialog();
    is(field(dialog, "url").value, `${FORM_PAGE}?q=cute+cats`);
    is(
      field(dialog, "name").value,
      "Example",
      "All that is left to do is to save"
    );
    await press(dialog, "accept");
    await opened;
    is(own()[0].searchUrl, `${FORM_PAGE}?q={searchTerms}`, "It was worked out");

    is(ZenSiteSearchUI.getPageAction(window).edits, true, "Now it's changed");
    opened = ZenSiteSearchUI.openForPage(window);
    dialog = await searchDialog();
    is(field(dialog, "url").value, `${FORM_PAGE}?q=%s`, "What is there shows");
    await press(dialog, "cancel");
    await opened;
  });
  await BrowserTestUtils.withNewTab("about:mozilla", () => {
    is(ZenSiteSearchUI.getPageAction(window), null, "Not for about: pages");
  });
});
