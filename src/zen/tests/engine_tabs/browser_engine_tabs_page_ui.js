/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// What Firefox shows about the page around it: engine tabs have no
// browsingContext and no certificate for it to ask.

const { ContentBlockingAllowList } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/antitracking/ContentBlockingAllowList.sys.mjs"
);
const { PageThumbs } = ChromeUtils.importESModule(
  "resource://gre/modules/PageThumbs.sys.mjs"
);

const GECKO_URL = "https://example.com/";

/** The errors that `task` leaves in the console. */
async function errorsDuring(task) {
  let stop = TestUtils.listenForConsoleMessages();
  await task();
  return (await stop())
    .map(message => message.wrappedJSObject ?? message)
    .filter(({ level }) => level === "error")
    .map(({ arguments: args }) => args.map(String).join(" "));
}

add_setup(setupEngineTabs);

add_task(async function test_no_errors() {
  await BrowserTestUtils.withNewTab(GECKO_URL, async () => {
    let geckoTab = gBrowser.selectedTab;
    let tab = await openMockTab(MOCK_URL_1, { select: false });
    let browser = tab.linkedBrowser;
    let errors = await errorsDuring(async () => {
      await BrowserTestUtils.switchTab(gBrowser, tab);
      let loaded = waitForEngineLoad(browser, MOCK_URL_2);
      browser.loadURI(Services.io.newURI(MOCK_URL_2));
      await loaded;
      await BrowserTestUtils.switchTab(gBrowser, geckoTab);
      await BrowserTestUtils.switchTab(gBrowser, tab);
    });
    Assert.deepEqual(errors, [], "Nothing asks for what isn't there");

    await removeTab(tab);
  });
});

add_task(async function test_site_identity() {
  await BrowserTestUtils.withNewTab(GECKO_URL, async () => {
    let icon = document.getElementById("identity-icon");
    let box = document.getElementById("identity-box");
    Assert.ok(icon.getAttribute("tooltiptext"), "Gecko names the verifier");

    let tab = await openMockTab(MOCK_URL_1);
    Assert.ok(box.classList.contains("verifiedDomain"), "A secure page");
    Assert.equal(
      icon.getAttribute("tooltiptext"),
      "",
      "Without a certificate, no verifier, and nothing left from before"
    );
    await removeTab(tab);
    Assert.ok(icon.getAttribute("tooltiptext"), "Gecko's is back");
  });
});

add_task(async function test_buttons_of_the_tab_before() {
  await BrowserTestUtils.withNewTab(GECKO_URL, async () => {
    let geckoTab = gBrowser.selectedTab;
    let ids = [
      "reader-mode-button",
      "menu_readerModeItem",
      "picture-in-picture-button",
      "translations-button",
    ];
    let show = () => {
      for (let id of ids) {
        document.getElementById(id).hidden = false;
      }
      document
        .getElementById("key_toggleReaderMode")
        .removeAttribute("disabled");
    };
    let check = () => {
      for (let id of ids) {
        Assert.ok(document.getElementById(id).hidden, `${id} is hidden`);
      }
      Assert.ok(
        document
          .getElementById("key_toggleReaderMode")
          .hasAttribute("disabled"),
        "The reader's shortcut is off"
      );
    };

    show();
    let tab = await openMockTab(MOCK_URL_1);
    check();

    await BrowserTestUtils.switchTab(gBrowser, geckoTab);
    show();
    await BrowserTestUtils.switchTab(gBrowser, tab);
    check();

    // The tab before finds out its language only now.
    await FullPageTranslationsPanel.handleEvent({
      type: "TranslationsParent:LanguageState",
      target: document.documentElement,
      detail: { actor: { innerWindowId: 1, languageState: {} }, reason: "" },
    });
    check();
    await removeTab(tab);

    show();
    let browserTab = await BrowserTestUtils.openNewForegroundTab(
      gBrowser,
      GECKO_URL
    );
    show();
    gZenEngineRouter.reopenIn(browserTab, "mock");
    await TestUtils.waitForCondition(
      () => browserTab.linkedBrowser.currentURI?.spec === GECKO_URL,
      "Reopened in the other engine"
    );
    check();
    await removeTab(browserTab);
  });
});

add_task(async function test_thumbnails_and_protections() {
  let tab = await openMockTab(MOCK_URL_1);
  let browser = tab.linkedBrowser;
  Assert.equal(
    await PageThumbs.shouldStoreThumbnail(browser),
    false,
    "Gecko can't take its picture"
  );
  Assert.ok(
    !ContentBlockingAllowList.canHandle(browser),
    "Gecko's tracking protection has no say in it"
  );
  await removeTab(tab);
});
