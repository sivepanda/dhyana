/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The toolbar's extensions section with a real Chrome extension: the host
// test's, from a store on this machine (see browser_blink_extensions.js).

const { HttpServer } = ChromeUtils.importESModule(
  "resource://testing-common/httpd.sys.mjs"
);
const { gZenEngineExtensions } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs"
);
const { gZenEngineExtensionsUI } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs"
);
const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs"
);

const { gZenExtensionsToolbar } = ChromeUtils.importESModule(
  "resource:///modules/zen/extensionstoolbar/ZenExtensionsToolbar.sys.mjs"
);

const PREF = "zen.engines.blink.extensions.enabled";
const STORE_PREF = "zen.engines.blink.extensions.test-store";
const TEST_ENV = "DHYANA_CEF_HOST_TEST_EXTENSIONS";
const COMMON_DIALOG = "chrome://global/content/commonDialog.xhtml";
const VERSION = "1.0";
const ADDON = "toolbar-blink@example.com";

let ID;
let gSkip = false;

add_setup(async function () {
  await setupBlink();
  if (!blinkAvailable() || AppConstants.MOZILLA_OFFICIAL) {
    gSkip = true;
    ok(true, "SKIPPED: no Blink, or a release build");
    return;
  }
  let dir = getChromeDir(getResolvedURI(gTestPath)).path;
  ID = (await IOUtils.readJSON(PathUtils.join(dir, "blink_extension.json"))).id;

  let server = new HttpServer();
  let bytes = await IOUtils.read(PathUtils.join(dir, "blink_extension1.crx"));
  server.registerPathHandler("/1.crx", (_request, response) => {
    response.setHeader("Content-Type", "application/x-chrome-extension");
    let out = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(
      Ci.nsIBinaryOutputStream
    );
    out.setOutputStream(response.bodyOutputStream);
    out.writeByteArray([...bytes]);
  });
  server.registerPathHandler("/update.xml", (_request, response) => {
    response.setHeader("Content-Type", "text/xml");
    response.write(
      `<?xml version='1.0'?><gupdate protocol='2.0'
        xmlns='http://www.google.com/update2/response'><app appid='${ID}'>
        <updatecheck codebase='http://127.0.0.1:${server.identity.primaryPort}/1.crx'
        version='${VERSION}'/></app></gupdate>`
    );
  });
  server.start(-1);

  // The last test's host may still run without the feature.
  gZenEngineManager.shutdown("blink");
  Services.env.set(TEST_ENV, "1");
  await SpecialPowers.pushPrefEnv({
    set: [
      [
        STORE_PREF,
        `http://127.0.0.1:${server.identity.primaryPort}/update.xml`,
      ],
      [PREF, true],
    ],
  });
  registerCleanupFunction(async () => {
    gZenExtensionsToolbar.resetForTesting();
    await gZenExtensionsToolbar.flush();
    await gZenEngineExtensions.remove(ID);
    await gZenEngineExtensions.flush();
    gZenEngineManager.shutdown("blink");
    Services.env.set(TEST_ENV, "");
    await new Promise(done => server.stop(done));
  });
  if (!(await supportsExtensions())) {
    gSkip = true;
    ok(true, "SKIPPED: this CEF has no extension support");
  }
});

async function supportsExtensions() {
  gZenEngineManager.startHost("blink");
  gZenEngineUI.listen();
  return (await gZenEngineUI.features()).extensions;
}

const section = () => window.gZenExtensionsSection;

function shown() {
  return section().visibleItems.map(({ side, id }) => `${side}:${id}`);
}

function tileButton() {
  return section()
    .visibleItems.find(item => item.id === ID)
    ?.tile.querySelector(".unified-extensions-item-action-button");
}

async function acceptPrompt() {
  await BrowserTestUtils.promiseAlertDialog(null, COMMON_DIALOG, {
    isSubDialog: true,
    async callback(win) {
      let dialog = win.document.getElementById("commonDialog");
      await TestUtils.waitForCondition(
        () => !dialog.getButton("accept").disabled,
        "The prompt takes an answer"
      );
      dialog.acceptDialog();
    },
  });
}

add_task(async function test_the_section_with_a_real_extension() {
  if (gSkip) {
    return;
  }
  await gZenExtensionsToolbar.load();
  gZenExtensionsToolbar.resetForTesting();
  let addon = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      name: "Toolbar add-on",
      browser_specific_settings: { gecko: { id: ADDON } },
      browser_action: { default_title: "Toolbar add-on" },
    },
  });
  await addon.startup();

  let geckoTab = gBrowser.selectedTab;
  let tab = await openBlinkTab(BLINK_PAGE_1);
  let accepted = acceptPrompt();
  Assert.ok(await gZenEngineExtensionsUI.install(window, ID), "Added");
  await accepted;
  Assert.ok(
    !gZenExtensionsToolbar.isPlaced("blink", ID),
    "Adding an extension doesn't put it in the toolbar"
  );

  gZenExtensionsToolbar.place("blink", ID);
  gZenExtensionsToolbar.place("gecko", ADDON);
  await section().settled();
  Assert.deepEqual(shown(), [`blink:${ID}`], "Only its tile in a Blink tab");
  await TestUtils.waitForCondition(
    () => tileButton()?.getAttribute("badge") === VERSION,
    "The tile has the badge of the extension",
    100,
    300
  );

  EventUtils.synthesizeMouseAtCenter(tileButton(), {});
  let popup = await TestUtils.waitForCondition(
    () => {
      let browser = gZenEngineExtensionsUI.popupBrowser(window);
      return browser?.contentTitle.includes("=") && browser;
    },
    "A click on the tile opens the popup",
    100,
    200
  );
  Assert.equal(
    popup.closest("panel").anchorNode,
    tileButton(),
    "The popup hangs on the tile"
  );
  let forward = document.getElementById("cmd_zenWorkspaceForward");
  let ran = BrowserTestUtils.waitForEvent(forward, "command", true, e => {
    e.stopImmediatePropagation();
    return true;
  });
  EventUtils.synthesizeKey("KEY_ArrowRight", { accelKey: true, altKey: true });
  await ran;
  Assert.ok(true, "Zen's shortcuts work in the popup");
  EventUtils.synthesizeKey("KEY_Escape");
  await TestUtils.waitForCondition(
    () => !gZenEngineExtensionsUI.popupBrowser(window),
    "The popup closed"
  );

  gBrowser.selectedTab = geckoTab;
  await section().settled();
  Assert.deepEqual(shown(), [`gecko:${ADDON}`], "The add-on in a Gecko tab");

  gZenExtensionsToolbar.group(ADDON, ID);
  gBrowser.selectedTab = tab;
  await section().settled();
  Assert.deepEqual(shown(), [`blink:${ID}`], "A group follows the engine");

  await gZenEngineExtensions.remove(ID);
  await section().settled();
  Assert.deepEqual(shown(), [], "A removed extension has no tile");
  await removeTab(tab);
  await addon.unload();
});
