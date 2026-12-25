/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Quick find marks its matches on the scrollbar of every frame, and a frame of
// another site can shrink to nothing meanwhile, as ads do.

const DIR = "/browser/zen/tests/find/";
const PAGE = `https://example.com${DIR}find_page.html`;
const FRAME = `https://example.org${DIR}find_frame.html`;

const key = name => EventUtils.synthesizeKey(name, {}, window);

const setFrameHeight = (browser, height) =>
  SpecialPowers.spawn(browser, [height], async value => {
    content.document.querySelector("iframe").style.height = value;
    await new Promise(resolve => content.requestAnimationFrame(resolve));
  });

const waitForFrameHeight = (frame, isWanted) =>
  TestUtils.waitForCondition(
    async () =>
      isWanted(await SpecialPowers.spawn(frame, [], () => content.innerHeight)),
    "The frame has its new size"
  );

/** How often the frame got marks, and how many it had last. */
const marksOf = frame =>
  SpecialPowers.spawn(frame, [], () => content.wrappedJSObject.marks.slice());

add_task(async function test_frame_shrinks_to_nothing() {
  let errors = [];
  let listener = message => {
    if (
      message instanceof Ci.nsIScriptError &&
      message.sourceName.includes("FinderHighlighter")
    ) {
      errors.push(message.errorMessage);
    }
  };
  Services.console.registerListener(listener);
  registerCleanupFunction(() => Services.console.unregisterListener(listener));

  await BrowserTestUtils.withNewTab(PAGE, async browser => {
    let frame = await SpecialPowers.spawn(browser, [FRAME], async url => {
      let iframe = content.document.createElement("iframe");
      iframe.style = "width: 300px; height: 300px; border: 0;";
      let loaded = new Promise(resolve => (iframe.onload = resolve));
      iframe.src = url;
      content.document.body.prepend(iframe);
      await loaded;
      return iframe.browsingContext;
    });
    Assert.ok(
      frame.currentWindowGlobal.isProcessRoot,
      "The frame has a process, and so a finder, of its own"
    );
    frame.currentWindowGlobal
      .getActor("Finder")
      .sendAsyncMessage("Finder:EnableMarkTesting", { enable: true });
    await SpecialPowers.spawn(frame, [], () => {
      content.wrappedJSObject.marks = Cu.cloneInto([], content);
      content.addEventListener("find-scrollmarks-changed", event => {
        content.wrappedJSObject.marks.push(event.detail.marks.length);
      });
    });

    await SimpleTest.promiseFocus(browser);
    key("/");
    let bar = await gFindBarPromise;
    await TestUtils.waitForCondition(
      () => !bar.hidden && document.activeElement === bar._findField,
      "Quick find is open"
    );
    EventUtils.sendString("needle", window);
    await TestUtils.waitForCondition(
      async () => (await marksOf(frame)).at(-1) === 2,
      "The frame's scrollbar has both matches"
    );

    await setFrameHeight(browser, "0");
    await waitForFrameHeight(frame, height => height === 0);
    await setFrameHeight(browser, "400px");
    await waitForFrameHeight(frame, height => height === 400);
    let before = (await marksOf(frame)).length;
    await setFrameHeight(browser, "500px");
    await waitForFrameHeight(frame, height => height === 500);
    await TestUtils.waitForCondition(async () => {
      let marks = await marksOf(frame);
      return marks.length > before && marks.at(-1) === 2;
    }, "The marks still follow the frame's size");
    Assert.deepEqual(errors, [], "No errors on the way");

    key("KEY_Escape");
    await TestUtils.waitForCondition(
      async () => (await marksOf(frame)).at(-1) === 0,
      "The marks go with the search"
    );
    before = (await marksOf(frame)).length;
    await setFrameHeight(browser, "0");
    await waitForFrameHeight(frame, height => height === 0);
    await setFrameHeight(browser, "300px");
    await waitForFrameHeight(frame, height => height === 300);
    Assert.equal(
      (await marksOf(frame)).length,
      before,
      "Nothing listens to the size any more"
    );
    Assert.deepEqual(errors, [], "And no errors after it");
  });
});
