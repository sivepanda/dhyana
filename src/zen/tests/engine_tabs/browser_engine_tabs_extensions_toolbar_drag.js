/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* import-globals-from head_extensions_toolbar.js */

// Dragging into, within and out of the extensions section of the toolbar, and
// from one extension onto another.

Services.scriptloader.loadSubScript(
  getRootDirectory(gTestPath) + "head_extensions_toolbar.js",
  this
);

const ONE = "drag-one@example.com";
const TWO = "drag-two@example.com";
const THREE = "drag-three@example.com";

let chrome;
let addons;

add_setup(async function () {
  chrome = await setupExtensionsToolbar();
  addons = [
    await loadAddon(ONE, "One"),
    await loadAddon(TWO, "Two"),
    await loadAddon(THREE, "Three"),
  ];
  chrome.add(CHROME_ONE, "Chrome One");
  registerCleanupFunction(closeExtensionsPanel);
});

async function placeAll(...ids) {
  gZenExtensionsToolbar.resetForTesting();
  ids.forEach(id => gZenExtensionsToolbar.place("gecko", id));
  await section().settled();
}

add_task(async function test_reorder() {
  await placeAll(ONE, TWO, THREE);
  await dragTo(tileButton("gecko", ONE), tileButton("gecko", THREE), 0.9);
  Assert.deepEqual(
    shownInSection(),
    [TWO, THREE, ONE].map(id => `gecko:${id}`),
    "The first is the last now"
  );
  Assert.ok(!section().tiles.querySelector("[zen-extension-dragged]"), "Clean");
});

add_task(async function test_from_the_panel() {
  await placeAll(ONE, TWO);
  await openExtensionsPanel();
  await dragTo(
    panelRow("gecko", THREE).querySelector(".zen-extensions-main"),
    tileButton("gecko", TWO),
    0.1,
    {
      during: () => {
        Assert.ok(
          section().tiles.querySelector(
            ".zen-extension-placeholder, [zen-extension-dragged]"
          ),
          "There is room for it while it is dragged"
        );
      },
    }
  );
  Assert.deepEqual(
    shownInSection(),
    [ONE, THREE, TWO].map(id => `gecko:${id}`),
    "It is between the two"
  );
  Assert.ok(
    !section().tiles.querySelector(".zen-extension-placeholder"),
    "The placeholder is gone"
  );
  await closeExtensionsPanel();
});

add_task(async function test_group_by_holding() {
  await placeAll(ONE, TWO);
  await openExtensionsPanel();
  let row = panelRow("blink", CHROME_ONE).querySelector(".zen-extensions-main");
  await dragTo(row, tileButton("gecko", TWO), 0.5, {
    hold: 600,
    during: () => {
      Assert.ok(
        tileOf("gecko", TWO).hasAttribute("zen-extension-merging"),
        "The tile shows that they would be one"
      );
    },
  });
  Assert.equal(
    gZenExtensionsToolbar.entryOf("gecko", TWO).blink,
    CHROME_ONE,
    "They share a button"
  );
  await closeExtensionsPanel();

  // Two of the same engine never do.
  await placeAll(ONE, TWO);
  await dragTo(tileButton("gecko", ONE), tileButton("gecko", TWO), 0.5, {
    hold: 600,
  });
  Assert.equal(gZenExtensionsToolbar.entries.length, 2, "Still two");
});

add_task(async function test_out_of_the_toolbar() {
  await placeAll(ONE, TWO);
  await dragTo(tileButton("gecko", ONE), tileButton("gecko", TWO), 0.9, {
    outside: true,
  });
  Assert.deepEqual(shownInSection(), [`gecko:${TWO}`], "It is out");
});

add_task(async function test_foreign_drags_do_nothing() {
  await placeAll(ONE, TWO);
  let dataTransfer = new DataTransfer();
  dataTransfer.setData("application/x-zen-extension", THREE);
  for (let type of ["dragover", "drop"]) {
    section().tiles.dispatchEvent(
      new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer })
    );
  }
  await section().settled();
  Assert.deepEqual(
    shownInSection(),
    [`gecko:${ONE}`, `gecko:${TWO}`],
    "What another page says it drags isn't taken"
  );
});

add_task(async function test_mouse_starts_a_drag() {
  await placeAll(ONE);
  await openExtensionsPanel();
  for (let source of [
    tileButton("gecko", ONE),
    panelRow("gecko", ONE).querySelector(".zen-extensions-main"),
  ]) {
    let started = BrowserTestUtils.waitForEvent(
      window,
      "dragstart",
      true,
      event => {
        event.preventDefault(); // no drag service here
        event.stopImmediatePropagation();
        return true;
      }
    );
    EventUtils.synthesizeMouse(source, 8, 8, { type: "mousedown" });
    EventUtils.synthesizeMouse(source, 12, 10, { type: "mousemove" });
    EventUtils.synthesizeMouse(source, 24, 12, { type: "mousemove" });
    await started;
    Assert.ok(true, "Moving the mouse with the button down drags it");
    EventUtils.synthesizeMouse(source, 24, 12, { type: "mouseup" });
  }
  await closeExtensionsPanel();
});

add_task(async function test_end() {
  for (let addon of addons) {
    await addon.unload();
  }
});
