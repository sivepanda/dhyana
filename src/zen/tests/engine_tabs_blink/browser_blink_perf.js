/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Frame delivery numbers of a Blink tab while scrolling a long page. Prints
// "PERF" lines to compare builds with; asserts only that frames arrive.
//
//   dhyana-build test <tree> engine_tabs_blink/browser_blink_perf.js
//
// DHYANA_BLINK_PERF_SECONDS sets the scroll time (default 4).
//
// GPU frames (the dmabuf path; needs a real display and GPU, e.g. the
// laptop): DHYANA_BLINK_DMABUF=1 turns zen.engines.blink.gpu-frames on and
// checks that frames really come as dmabufs and show the page.
const GPU = Services.env.get("DHYANA_BLINK_DMABUF") === "1";

async function maybeUseGpuFrames() {
  if (GPU) {
    await SpecialPowers.pushPrefEnv({
      set: [["zen.engines.blink.gpu-frames", true]],
    });
  }
}

function checkFramePath(label, stats) {
  info(
    `PERF ${label}: ${GPU ? "GPU (dmabuf) run" : "CPU (shm) run"}, ` +
      `${stats.dmabufFrames} of ${stats.frames} frames were dmabufs`
  );
  if (GPU) {
    Assert.greater(
      stats.dmabufFrames,
      0,
      "Frames come as dmabufs (if not, look for \"dmabuf frames don't work\" " +
        "or \"can't import dmabuf\" with MOZ_LOG=ZenCefHost:5)"
    );
  }
}

const LONG_PAGE = BLINK_BASE + "blink_long.html";
const ANIM_PAGE = BLINK_BASE + "blink_anim.html";

add_task(async function test_blink_frame_delivery() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  await maybeUseGpuFrames();
  let seconds = Number(Services.env.get("DHYANA_BLINK_PERF_SECONDS")) || 4;
  let tab = await openBlinkTab(LONG_PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, LONG_PAGE, "Blink long");
  let surface = surfaceOf(browser);
  let rect = browser.getBoundingClientRect();
  info(`PERF view: ${rect.width}x${rect.height} CSS px, dpr ${window.devicePixelRatio}`);
  let hostPid = blinkBackend().hostPid;

  // Let the first paints settle.
  await new Promise(r => setTimeout(r, 1000));

  info("Idle: no input");
  surface.resetFrameStats();
  let cpu0 = await cpuSnapshot(hostPid);
  await new Promise(r => setTimeout(r, 1000));
  report("idle", surface.frameStats, diff(cpu0, await cpuSnapshot(hostPid)), 1);

  info("Scrolling: a wheel event every 16 ms");
  surface.resetFrameStats();
  cpu0 = await cpuSnapshot(hostPid);
  let target = placeholderOf(browser);
  let end = Date.now() + seconds * 1000;
  let direction = 1;
  let sent = 0;
  while (Date.now() < end) {
    EventUtils.synthesizeWheel(
      target,
      rect.width / 2,
      rect.height / 2,
      { deltaY: 40 * direction, deltaMode: WheelEvent.DOM_DELTA_PIXEL },
      window
    );
    if (++sent % 150 === 0) {
      direction = -direction; // stay inside the page
    }
    await new Promise(r => setTimeout(r, 16));
  }
  // The last frames.
  await new Promise(r => setTimeout(r, 200));
  let stats = surface.frameStats;
  report("scroll", stats, diff(cpu0, await cpuSnapshot(hostPid)), seconds);
  info(`PERF scroll: ${sent} wheel events`);
  checkFramePath("scroll", stats);
  // The page's margin is white: a black or garbled frame (a bad import)
  // fails here.
  let px = framePixel(browser, 8, 8);
  info(`PERF scroll: pixel at 8,8 is ${JSON.stringify(px)}`);
  Assert.ok(px.r > 230 && px.g > 230 && px.b > 230, "The frame shows the page");
  Assert.greater(stats.frames, seconds * 10, "Frames kept coming while scrolling");
  // The page sets its title on scrollend, a moment after the last wheel.
  await TestUtils.waitForCondition(
    () => browser.contentTitle.startsWith("scrolled:"),
    "The page scrolled"
  );

  await removeTab(tab);
});

add_task(async function test_blink_small_animation() {
  if (!blinkAvailable()) {
    Assert.ok(true, "Blink isn't in this build; nothing to test");
    return;
  }
  await setupBlink();
  await maybeUseGpuFrames();
  let seconds = Number(Services.env.get("DHYANA_BLINK_PERF_SECONDS")) || 4;
  let tab = await openBlinkTab(ANIM_PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, ANIM_PAGE, "Blink anim");
  let surface = surfaceOf(browser);
  let hostPid = blinkBackend().hostPid;
  await new Promise(r => setTimeout(r, 1000));

  info("A small CSS animation, no input");
  surface.resetFrameStats();
  let cpu0 = await cpuSnapshot(hostPid);
  await new Promise(r => setTimeout(r, seconds * 1000));
  let stats = surface.frameStats;
  report("spinner", stats, diff(cpu0, await cpuSnapshot(hostPid)), seconds);
  checkFramePath("spinner", stats);
  Assert.greater(stats.frames, seconds * 10, "The animation kept painting");
  await removeTab(tab);
});
