/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Drag and drop with a Blink tab (ZenEngineDrag). A real drag needs a real
// pointer, so the events are made here; see the laptop checklist.

const { gZenEngineDrag } = ChromeUtils.importESModule(
  "resource:///modules/zen/enginetabs/ZenEngineDrag.sys.mjs"
);

add_setup(setupBlink);

function drag(browser, type, dataTransfer) {
  let page = placeholderOf(browser);
  let { left, top } = page.getBoundingClientRect();
  let event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: left + 40,
    clientY: top + 40,
    dataTransfer,
  });
  page.dispatchEvent(event);
  return event;
}

function transfer(items) {
  let data = new DataTransfer();
  data.effectAllowed = "all";
  for (let [type, value] of Object.entries(items)) {
    data.mozSetDataAt(type, value, 0);
  }
  return data;
}

async function dropOn(browser, data) {
  drag(browser, "dragenter", data);
  await TestUtils.waitForCondition(() => {
    drag(browser, "dragover", data);
    return data.dropEffect !== "none";
  }, "The page takes it");
  drag(browser, "drop", data);
}

add_task(async function test_drop() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "dropzone");
  await waitForTitle(browser, "dropzone");

  await dropOn(browser, transfer({ "text/plain": "some text" }));
  await waitForTitle(browser, "dropped some text");

  let path = await IOUtils.createUniqueFile(PathUtils.tempDir, "zen-drop.txt");
  await IOUtils.writeUTF8(path, "file text");
  let file = await IOUtils.getFile(path);
  await dropOn(browser, transfer({ "application/x-moz-file": file }));
  await waitForTitle(browser, `dropped ${file.leafName}: file text`);
  await IOUtils.remove(path);

  let data = transfer({ "text/plain": "other" });
  drag(browser, "dragenter", data);
  drag(browser, "dragleave", data);
  await waitForTitle(browser, "left");

  // Tabs dragged over the page are Zen's.
  let tabs = transfer({ "application/x-moz-tabbrowser-tab": "tab" });
  Assert.ok(!drag(browser, "dragover", tabs).defaultPrevented);
  await removeTab(tab);
});

add_task(async function test_drag_out() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  await runAction(browser, "draggable");
  await waitForTitle(browser, "draggable");

  let start = gZenEngineDrag._start;
  registerCleanupFunction(() => (gZenEngineDrag._start = start));
  let started = new Promise(resolve => {
    gZenEngineDrag._start = (...args) => resolve(args);
  });

  let page = placeholderOf(browser);
  let mouse = (type, x) =>
    EventUtils.synthesizeMouse(page, x, 40, { type, button: 0, buttons: 1 }, window);
  mouse("mousedown", 40);
  for (let x = 45; x < 90; x += 5) {
    mouse("mousemove", x);
  }
  let [source, principal, data] = await started;
  Assert.equal(source, page, "Its dragend comes back here");
  Assert.equal(principal.originNoSuffix, browser.currentURI.prePath);
  Assert.equal(data.getData("text/plain"), "from the page");

  let end = transfer({});
  end.dropEffect = "copy";
  drag(browser, "dragend", end);
  await waitForTitle(browser, "dragend copy");
  await removeTab(tab);
});
