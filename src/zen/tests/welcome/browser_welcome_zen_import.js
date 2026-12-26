/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenProfileImport } = ChromeUtils.importESModule(
  "resource:///modules/zen/ZenProfileImport.sys.mjs"
);

let gWelcomeDocument;

const currentPage = () =>
  gWelcomeDocument.querySelector(
    "#zen-welcome-page-content > .zen-welcome-page:not([exiting])"
  );

const button = l10nId =>
  gWelcomeDocument.querySelector(
    `#zen-welcome-page-sidebar-buttons button[data-l10n-id="${l10nId}"]`
  );

async function makeProfile(root, name, prefs) {
  const dir = PathUtils.join(root, name);
  await IOUtils.makeDirectory(dir);
  await IOUtils.writeUTF8(PathUtils.join(dir, "prefs.js"), prefs);
  return dir;
}

add_task(async function test_import_from_zen() {
  const root = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "zen-welcome-test"
  );
  const importDir = PathUtils.join(PathUtils.profileDir, "zen-import");
  let restarts = 0;
  ZenProfileImport.restart = () => restarts++;
  registerCleanupFunction(async () => {
    delete ZenProfileImport.restart;
    ZenProfileImport.rootsForTesting = [];
    await IOUtils.remove(root, { recursive: true });
    await IOUtils.remove(importDir, { recursive: true, ignoreAbsent: true });
  });
  await makeProfile(root, "good", 'user_pref("zen.a", 1);\n');
  await makeProfile(
    root,
    "bad",
    'user_pref("zen.ui.migration.version", 999);\n'
  );
  await IOUtils.writeUTF8(
    PathUtils.join(root, "profiles.ini"),
    "[Profile0]\nName=Good\nIsRelative=1\nPath=good\n\n" +
      "[Profile1]\nName=Bad\nIsRelative=1\nPath=bad\n"
  );
  await IOUtils.setModificationTime(
    PathUtils.join(root, "good", "prefs.js"),
    Date.now() - 1000000
  );
  ZenProfileImport.rootsForTesting = [root];

  // The browser only shows the welcome screen once, and never when headless.
  const tabs = new Set(gBrowser.tabs);
  const win = await BrowserTestUtils.openNewBrowserWindow();
  gWelcomeDocument = win.document;
  Services.scriptloader.loadSubScript(
    "chrome://browser/content/zen-components/ZenWelcome.mjs",
    win
  );
  await TestUtils.waitForCondition(() => {
    gWelcomeDocument.getElementById("zen-welcome-start-button")?.click();
    return !!currentPage()?.importSources;
  }, "The import page lists the browsers");

  const page = currentPage();
  const zen = page.querySelector(".zen-welcome-import-source");
  Assert.equal(page.firstElementChild, zen, "Zen is the first entry");
  Assert.equal(
    zen.querySelector(".zen-welcome-option-label").dataset.l10nId,
    "zen-import-source",
    "It says that everything comes along"
  );
  ok(
    page.querySelector("#zen-welcome-import-no").checked,
    "Starting fresh stays the default"
  );
  zen.querySelector(".zen-welcome-option").click();
  ok(zen.hasAttribute("expanded"), "Its profiles are shown");
  Assert.deepEqual(
    [...zen.querySelectorAll(".zen-welcome-import-profile-name")].map(
      name => name.textContent
    ),
    ["Bad", "Good"],
    "The last used profile is first"
  );
  ok(
    zen.querySelector(".zen-welcome-import-choose-folder"),
    "Another folder can be chosen"
  );

  button("zen-generic-next").click();
  await TestUtils.waitForCondition(
    () => currentPage()?.hasAttribute("failed"),
    "A profile that can't be imported is refused"
  );
  Assert.equal(
    currentPage().querySelector(".zen-welcome-zen-import-status").dataset
      .l10nId,
    "zen-import-error-newer",
    "It says why"
  );
  await TestUtils.waitForCondition(
    () => button("zen-import-try-again"),
    "It can be tried again"
  );
  button("zen-import-cancel").click();
  await TestUtils.waitForCondition(
    () => currentPage()?.importSources,
    "Cancelling goes back to the list"
  );

  const again = currentPage().querySelector(".zen-welcome-import-source");
  again.querySelector(".zen-welcome-option").click();
  again.querySelectorAll(".zen-welcome-import-profile")[1].click();
  button("zen-generic-next").click();
  await TestUtils.waitForCondition(() => restarts == 1, "The browser restarts");
  Assert.equal(currentPage().getAttribute("page"), "zen-import", "One page");
  ok(
    await IOUtils.exists(PathUtils.join(importDir, "ready")),
    "The next startup puts the profile in place"
  );
  const info = await IOUtils.readJSON(PathUtils.join(importDir, "info.json"));
  Assert.equal(info.name, "Good", "The chosen profile was imported");
  ok(info.isFresh, "There was nothing here to keep");
  await BrowserTestUtils.closeWindow(win);
  // Its tab was synced to this window.
  for (const tab of [...gBrowser.tabs].filter(tab => !tabs.has(tab))) {
    BrowserTestUtils.removeTab(tab);
  }
});
