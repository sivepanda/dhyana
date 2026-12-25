/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);

async function openActions() {
  await openSiteDataPanel();
  const menu = document.getElementById("zenSiteDataActions");
  const shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  EventUtils.synthesizeMouseAtCenter(
    document.getElementById("zen-site-data-actions"),
    {}
  );
  await shown;
  return menu;
}

add_task(async function test_site_search_item() {
  await BrowserTestUtils.withNewTab(HTTPS_PAGE, async () => {
    const item = document.getElementById("context_zenSiteSearch");
    let menu = await openActions();
    ok(!item.hidden, "A website can get a search");
    is(item.dataset.l10nId, "zen-site-data-add-search");
    menu.activateItem(item);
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
    const closed = BrowserTestUtils.waitForEvent(dialog, "unload");
    dialog.close();
    await closed;

    const { id } = ZenSiteSearch.save({
      name: "Example",
      keywords: "example",
      searchUrl: `${HTTPS_PAGE}?q={searchTerms}`,
    });
    menu = await openActions();
    is(item.dataset.l10nId, "zen-site-data-edit-search", "Or change its own");
    menu.hidePopup();
    await closeSiteDataPanel();
    ZenSiteSearch.remove(id);
  });
});
