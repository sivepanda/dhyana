/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSettings } = ChromeUtils.importESModule(
  "resource:///modules/zen/settings/ZenSettings.sys.mjs"
);
const { PromptTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/PromptTestUtils.sys.mjs"
);

async function openSettings() {
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded(
    null,
    win => win.location.href == ZenSettings.windowURL
  );
  openPreferences();
  const win = await opened;
  await win.document.l10n.ready;
  return win;
}

const part = (win, id) =>
  win.document.getElementById(`zen-settings-import-${id}`);

const click = (win, action) =>
  win.document.querySelector(`[data-action="${action}"]`).click();

async function openDialog(win) {
  click(win, "import-open-dialog");
  ok(part(win, "dialog").open, "The dialog opens");
  await TestUtils.waitForCondition(
    () =>
      !part(win, "none").hidden || part(win, "profiles").childElementCount > 0,
    "It has looked for profiles"
  );
}

add_task(async function test_no_profiles() {
  ZenProfileImport.rootsForTesting = [];
  const win = await openSettings();
  await openDialog(win);
  ok(!part(win, "none").hidden, "It says that none was found");
  ok(part(win, "start").disabled, "There is nothing to import");
  EventUtils.synthesizeKey("KEY_Escape", {}, win);
  await TestUtils.waitForCondition(
    () => !part(win, "dialog").open,
    "Escape closes it"
  );
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_import_and_go_back() {
  const source = await makeZenProfile("root/one");
  await makeZenProfile("root/two");
  const root = PathUtils.join(gTempDir, "root");
  await write(
    root,
    "profiles.ini",
    [0, 1]
      .map(
        i =>
          `[Profile${i}]\nName=${["One", "Two"][i]}\nIsRelative=1\n` +
          `Path=${["one", "two"][i]}\n\n`
      )
      .join("")
  );
  await IOUtils.setModificationTime(
    PathUtils.join(root, "two", "prefs.js"),
    Date.now() - 1000000
  );
  ZenProfileImport.rootsForTesting = [root];
  let restarts = 0;
  ZenProfileImport.restart = () => restarts++;

  const win = await openSettings();
  ok(part(win, "previous").hidden, "There is nothing to go back to");
  await openDialog(win);
  const radios = part(win, "profiles").querySelectorAll("input");
  Assert.equal(radios.length, 2, "Both profiles are listed");
  ok(radios[0].checked, "The last used one is selected");
  Assert.equal(
    part(win, "profiles").querySelector(".zen-settings-import-path")
      .textContent,
    source,
    "It says where it is"
  );
  ok(!part(win, "start").disabled, "It can be imported");
  Assert.equal(
    part(win, "start").dataset.l10nId,
    "zen-settings-import-start",
    "Replacing restarts the browser, and the button says so"
  );
  const targets = win.document.getElementsByName("zen-settings-import-target");
  targets[1].click();
  Assert.equal(
    part(win, "start").dataset.l10nId,
    "zen-settings-import-start-new",
    "A new profile needs no restart"
  );
  targets[0].click();

  click(win, "import-start");
  Assert.equal(part(win, "dialog").dataset.step, "progress", "Shows progress");
  await TestUtils.waitForCondition(() => restarts == 1, "The browser restarts");
  Assert.equal(
    part(win, "status").dataset.l10nId,
    "zen-import-progress-restarting",
    "It says that it restarts"
  );
  ok(await isReady(), "The next startup puts it in place");
  click(win, "import-close-dialog");
  await clearImport();

  // What the restarted browser finds.
  await write(IMPORT_DIR, "info.json", { date: Date.now() });
  await write(IMPORT_DIR, "applied", "");
  await write(IMPORT_DIR, "previous/prefs.js", "old");
  await ZenProfileImport.onFirstWindow();
  await TestUtils.waitForCondition(
    () => !part(win, "previous").hidden,
    "The way back is offered"
  );
  const confirmed = PromptTestUtils.handleNextPrompt(
    win,
    { modalType: Services.prompt.MODAL_TYPE_WINDOW },
    { buttonNumClick: 0 }
  );
  click(win, "import-go-back");
  await confirmed;
  await TestUtils.waitForCondition(
    () => restarts == 2,
    "Going back restarts the browser"
  );
  ok(await isReady(), "The next startup puts the old setup in place");
  await BrowserTestUtils.closeWindow(win);
  await clearImport();
});

add_task(async function test_error() {
  const root = PathUtils.join(gTempDir, "root");
  await makeZenProfile("root/one", { "zen.ui.migration.version": 1000 });
  ZenProfileImport.rootsForTesting = [root];
  const win = await openSettings();
  await openDialog(win);
  click(win, "import-start");
  await TestUtils.waitForCondition(
    () => !part(win, "error").hidden,
    "The problem is shown"
  );
  Assert.equal(
    part(win, "error").dataset.l10nId,
    "zen-import-error-newer",
    "It says what is wrong"
  );
  Assert.equal(
    part(win, "dialog").dataset.step,
    "choose",
    "Another profile can be chosen"
  );
  await BrowserTestUtils.closeWindow(win);
});
