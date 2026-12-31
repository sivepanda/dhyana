/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// A page goes on after the canvas of a worker stops drawing
// (cef-osr-worker-canvas.diff). Google Maps stayed half loaded without it.

add_setup(setupBlink);

add_task(async function test_frames_after_a_worker_stops_drawing() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_BASE + "blink_worker_canvas.html");
  await TestUtils.waitForCondition(
    () => tab.label === "frames 10",
    "The page still gets its frames"
  );
  await removeTab(tab);
});
