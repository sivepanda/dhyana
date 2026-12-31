/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Settings, Vim Keys: the keys and the websites without them.

const { gZenVimKeymap } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimKeymap.sys.mjs"
);
const { gZenVimSites } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimSites.sys.mjs"
);

registerCleanupFunction(() => {
  gZenVimKeymap.resetAll();
  Services.prefs.clearUserPref(gZenVimSites.PREF);
});

const openPane = () => openSettingsWindow(() => ZenSettings.open("vim"));

/** What a row is about: {row, caps, warning, click} */
function rowOf(win, command) {
  let row = win.document.querySelector(
    `.zen-settings-vim-key[data-command="${command}"]`
  );
  return {
    row,
    caps: [...row.querySelectorAll(".zen-settings-keycap")].map(
      cap => cap.textContent
    ),
    warning: row.querySelector("[data-warning]"),
    async click(selector) {
      let button = row.querySelector(selector);
      button.scrollIntoView({ block: "center", behavior: "instant" });
      await new Promise(resolve => win.requestAnimationFrame(resolve));
      EventUtils.synthesizeMouseAtCenter(button, {}, win);
    },
  };
}

const CAP = ".zen-settings-keycap";
const ADD = '[data-action="add"]';
const RESET = '[data-action="reset"]';

/** Answers the questions of the window, which it returns. */
function answer(win, value) {
  let asked = [];
  win.gZenSettingsWindow.confirm = (title, body) => {
    asked.push(body);
    return value;
  };
  return asked;
}

add_task(async function test_keys() {
  let win = await openPane();
  let doc = win.document;
  let press = (key, opts = {}) => EventUtils.synthesizeKey(key, opts, win);
  await doc.l10n.translateFragment(doc.getElementById("zen-settings-pane-vim"));
  for (let [, commands] of gZenVimKeymap.groups) {
    for (let [command, keys] of commands) {
      let { row, caps } = rowOf(win, command);
      Assert.deepEqual(
        caps,
        keys.map(k => gZenVimKeymap.display(k))
      );
      Assert.ok(
        row.querySelector(".zen-settings-row-text").textContent,
        `${command} has a name`
      );
    }
  }
  Assert.ok(
    rowOf(win, "leave").row.querySelector(CAP).disabled,
    "Escape stays"
  );
  Assert.ok(!rowOf(win, "down").row.querySelector(RESET));
  let resetAll = doc.getElementById("zen-settings-vim-reset-all");
  Assert.ok(resetAll.disabled);

  await rowOf(win, "down").click(CAP);
  Assert.ok(rowOf(win, "down").row.querySelector("[data-recording]"));
  press("KEY_Escape");
  Assert.deepEqual(rowOf(win, "down").caps, ["j"], "Escape changes nothing");
  Assert.ok(!win.closed);

  await rowOf(win, "down").click(CAP);
  press("m");
  Assert.deepEqual(rowOf(win, "down").caps, ["m"], "Shown at once");
  await TestUtils.waitForCondition(
    () => rowOf(win, "down").row.querySelector(RESET),
    "One key is enough after a while"
  );
  Assert.deepEqual(gZenVimKeymap.keysOf("down"), ["m"]);
  Assert.ok(!resetAll.disabled);

  await rowOf(win, "down").click(ADD);
  press("z");
  press("z");
  press("KEY_Enter");
  await TestUtils.waitForCondition(
    () => gZenVimKeymap.keysOf("down").length === 2,
    "Enter ends it, too"
  );
  Assert.deepEqual(rowOf(win, "down").caps, ["m", "zz"]);

  await rowOf(win, "down").click(ADD);
  press("z");
  press("KEY_Enter");
  await TestUtils.waitForCondition(
    () => rowOf(win, "down").warning,
    "z can't be there with zz"
  );
  Assert.deepEqual(gZenVimKeymap.keysOf("down"), ["m", "zz"]);

  await rowOf(win, "down").click(CAP);
  press("x", { ctrlKey: true });
  await TestUtils.waitForCondition(
    () => rowOf(win, "down").warning,
    "Only single keys"
  );
  await rowOf(win, "down").click(CAP);
  press("KEY_Delete");
  await TestUtils.waitForCondition(
    () => gZenVimKeymap.keysOf("down").length === 1,
    "Delete removes one"
  );

  // g is the beginning of gg and others.
  let asked = answer(win, false);
  await rowOf(win, "reload").click(CAP);
  press("g");
  press("KEY_Enter");
  await TestUtils.waitForCondition(() => asked.length, "It asks");
  Assert.ok(asked[0].includes("gg") && asked[0].includes("top"), asked[0]);
  await TestUtils.waitForCondition(() => rowOf(win, "reload").caps[0] === "r");
  Assert.deepEqual(gZenVimKeymap.keysOf("top"), ["gg"], "Nothing changed");

  asked = answer(win, true);
  await rowOf(win, "reload").click(CAP);
  press("k");
  press("KEY_Enter");
  await TestUtils.waitForCondition(
    () => gZenVimKeymap.keysOf("reload")[0] === "k",
    "The user wants it"
  );
  Assert.ok(asked[0].includes("Scroll up"), asked[0]);
  await TestUtils.waitForCondition(() => !rowOf(win, "up").caps.length);

  await rowOf(win, "up").click(RESET);
  await TestUtils.waitForCondition(
    () => rowOf(win, "up").caps[0] === "k",
    "Back, after asking"
  );
  Assert.equal(asked.length, 2);
  Assert.deepEqual(rowOf(win, "reload").caps, []);

  resetAll.scrollIntoView({ block: "center", behavior: "instant" });
  EventUtils.synthesizeMouseAtCenter(resetAll, {}, win);
  await TestUtils.waitForCondition(() => resetAll.disabled, "All defaults");
  Assert.ok(!Services.prefs.prefHasUserValue(gZenVimKeymap.PREF));
  Assert.deepEqual(rowOf(win, "down").caps, ["j"]);
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_sites() {
  await BrowserTestUtils.withNewTab("https://example.com/", async () => {
    let win = await openPane();
    let byId = id => win.document.getElementById(`zen-settings-vim-${id}`);
    let sites = () =>
      [...byId("sites").children].map(row => row.textContent.trim());
    let current = byId("site-current");
    Assert.ok(!current.hidden);
    EventUtils.synthesizeMouseAtCenter(current, {}, win);
    Assert.deepEqual(sites(), ["example.com"], "The site of the tab");
    Assert.ok(current.hidden, "It is there already");

    byId("site").focus();
    EventUtils.sendString("https://www.mozilla.org/en", win);
    EventUtils.synthesizeKey("KEY_Enter", {}, win);
    await TestUtils.waitForCondition(() => sites().length === 2);
    Assert.deepEqual(gZenVimSites.all, ["example.com", "mozilla.org"]);
    Assert.equal(byId("site").value, "");

    EventUtils.sendString("no site", win);
    EventUtils.synthesizeKey("KEY_Enter", {}, win);
    await TestUtils.waitForCondition(
      () => byId("site").validationMessage,
      "It says that this isn't one"
    );
    Assert.equal(sites().length, 2);

    EventUtils.synthesizeMouseAtCenter(
      byId("sites").firstElementChild.querySelector("button"),
      {},
      win
    );
    Assert.deepEqual(sites(), ["mozilla.org"]);
    Assert.ok(!current.hidden);
    await BrowserTestUtils.closeWindow(win);
  });
});
