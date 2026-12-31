/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Which one runs when several of the browser's own shortcuts have the same
// keys (ZenBlockedShortcuts::RankOf): here for Gecko's own way to run them, and
// for Services.zen.findShortcut(), which engine tabs use.

add_setup(async function () {
  // DevTools adds its own.
  Services.obs.notifyObservers(window, "customkeys-ui-showing");
  await TestUtils.waitForCondition(
    () => document.getElementById("key_webconsole"),
    "DevTools' shortcuts are there"
  );
  await document.l10n.ready;
  // The URL bar has editing keys of its own.
  gURLBar.blur();
  document.activeElement?.blur();
});

/** @returns {Promise<{ran: string[], found: string}>} The ids of the <key>s. */
async function press(key, options) {
  let ran = [];
  let found = null;
  let onCommand = event => {
    event.stopImmediatePropagation();
    event.preventDefault();
    ran.push((event.sourceEvent?.target ?? event.target).id);
  };
  let onKeydown = event => {
    if (!["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
      found = Services.zen.findShortcut(event)?.id;
    }
  };
  window.addEventListener("command", onCommand, true);
  window.addEventListener("keydown", onKeydown, true);
  try {
    EventUtils.synthesizeKey(key, options, window);
    await TestUtils.waitForTick();
  } finally {
    window.removeEventListener("command", onCommand, true);
    window.removeEventListener("keydown", onKeydown, true);
  }
  return { ran, found };
}

async function checkWinner(winner, key, options, message) {
  let { ran, found } = await press(key, options);
  Assert.deepEqual(ran, [winner], message);
  Assert.equal(found, winner, `${message} (engine tabs)`);
}

const CTRL_SHIFT = { accelKey: true, shiftKey: true };

add_task(async function test_defaults() {
  if (AppConstants.platform !== "linux") {
    ok(true, "The clashes are other ones");
    return;
  }
  await checkWinner(
    "zen-close-all-unpinned-tabs",
    "K",
    CTRL_SHIFT,
    "Zen's comes before DevTools'"
  );
  await checkWinner(
    "key_closeWindow",
    "W",
    CTRL_SHIFT,
    "Firefox's comes before DevTools'"
  );
  for (let i = 1; i <= 9; i++) {
    await checkWinner(
      i === 9 ? "key_selectLastTab" : `key_selectTab${i}`,
      `${i}`,
      { altKey: true },
      `Alt+${i} picks a tab`
    );
  }
});

add_task(async function test_assigned_by_user() {
  let cleanUp = () => {
    CustomKeys.resetKey("zen-compact-mode-toggle");
    CustomKeys.resetKey("key_gotoHistory");
    CustomKeys.resetKey("zen-workspace-switch-2");
    CustomKeys.resetKey("key_webconsole");
  };
  registerCleanupFunction(cleanUp);

  // Zen's before Firefox's, which comes first in the document.
  CustomKeys.changeKey("zen-compact-mode-toggle", {
    modifiers: "accel",
    key: "T",
  });
  await checkWinner(
    "zen-compact-mode-toggle",
    "t",
    { accelKey: true },
    "Zen's, assigned by the user"
  );
  // And the other way round: Firefox's before Zen's default.
  CustomKeys.changeKey("key_gotoHistory", {
    modifiers: "accel,shift",
    key: "D",
  });
  await checkWinner(
    "key_gotoHistory",
    "D",
    CTRL_SHIFT,
    "Firefox's, assigned by the user"
  );
  if (AppConstants.platform === "linux") {
    CustomKeys.changeKey("zen-workspace-switch-2", {
      modifiers: "alt",
      key: "3",
    });
    await checkWinner(
      "zen-workspace-switch-2",
      "3",
      { altKey: true },
      "Also with Alt and a number"
    );
  }
  // The choice between the browser and websites isn't an assignment.
  let key = document.getElementById("zen-toggle-pin-tab");
  CustomKeys.changeKey("key_webconsole", { modifiers: "accel", key: "L" });
  await checkWinner(
    "key_webconsole",
    "l",
    { accelKey: true },
    "DevTools', assigned by the user"
  );
  Assert.ok(!key.hasAttribute("zen-user-assigned"));

  cleanUp();
  await checkWinner(
    "key_newNavigatorTab",
    "t",
    { accelKey: true },
    "Everything is as before"
  );
});

add_task(async function test_no_default_is_lost() {
  let lost = [];
  for (let key of document.querySelectorAll("#mainKeyset > key[id]")) {
    let name = key.getAttribute("key");
    let command = document.getElementById(key.getAttribute("command"));
    if (
      !/^[a-z]$/i.test(name) ||
      key.getAttribute("internal") === "true" ||
      [key, command].some(el => el?.getAttribute("disabled") === "true")
    ) {
      continue;
    }
    let modifiers = (key.getAttribute("modifiers") ?? "").split(/[ ,]+/);
    let isShift = modifiers.includes("shift");
    let { ran } = await press(
      isShift ? name.toUpperCase() : name.toLowerCase(),
      {
        accelKey: modifiers.includes("accel"),
        ctrlKey: modifiers.includes("control"),
        altKey: modifiers.includes("alt"),
        shiftKey: isShift,
      }
    );
    if (ran.join() !== key.id) {
      lost.push(`${key.id}: ${ran}`);
    }
  }
  Assert.deepEqual(lost, []);
});
