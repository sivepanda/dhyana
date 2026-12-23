/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The Gecko side of the comparison: the same long page and wheel input as
// browser_blink_perf.js, in a normal Gecko tab. Prints PERF lines:
// - frame time: intervals between the content's requestAnimationFrame
//   callbacks while scrolling (p50/p90/p99).
// - input->frame: from the wheel event reaching the page to the next frame
//   that shows the new scroll position (content-side; Blink's number
//   counts from Gecko sending the event to the frame being presented).
// - CPU per process group, as for Blink.
// Useful with and without the native compositor (see gpu-check.sh).

const LONG_PAGE = BLINK_BASE + "blink_long.html";

add_task(async function test_gecko_tab_scroll() {
  let seconds = Number(Services.env.get("DHYANA_BLINK_PERF_SECONDS")) || 4;
  let tab = await BrowserTestUtils.openNewForegroundTab(gBrowser, LONG_PAGE);
  let browser = tab.linkedBrowser;
  Assert.equal(browser.localName, "browser", "A Gecko tab");
  await new Promise(r => setTimeout(r, 1000));

  await SpecialPowers.spawn(browser, [], () => {
    let w = content.wrappedJSObject;
    w.__perf = { wheels: [], frames: [] };
    content.addEventListener(
      "wheel",
      e => w.__perf.wheels.push(e.timeStamp),
      { passive: true }
    );
    let tick = t => {
      w.__perf.frames.push([t, content.scrollY]);
      content.requestAnimationFrame(tick);
    };
    content.requestAnimationFrame(tick);
  });

  let cpu0 = await cpuSnapshot(0);
  let rect = browser.getBoundingClientRect();
  let end = Date.now() + seconds * 1000;
  let direction = 1;
  let sent = 0;
  while (Date.now() < end) {
    EventUtils.synthesizeWheel(
      browser,
      rect.width / 2,
      rect.height / 2,
      { deltaY: 40 * direction, deltaMode: WheelEvent.DOM_DELTA_PIXEL },
      window
    );
    if (++sent % 150 === 0) {
      direction = -direction;
    }
    await new Promise(r => setTimeout(r, 16));
  }
  await new Promise(r => setTimeout(r, 200));
  let cpu = diff(cpu0, await cpuSnapshot(0));

  let { wheels, frames } = await SpecialPowers.spawn(browser, [], () => {
    let p = content.wrappedJSObject.__perf;
    return { wheels: [...p.wheels], frames: p.frames.map(f => [...f]) };
  });
  let intervals = [];
  for (let i = 1; i < frames.length; i++) {
    intervals.push(frames[i][0] - frames[i - 1][0]);
  }
  let latency = [];
  for (let t of wheels) {
    let i = frames.findIndex(([ft]) => ft >= t);
    if (i < 1) {
      continue;
    }
    let before = frames[i - 1][1];
    let j = frames.findIndex(([ft, y], k) => k >= i && y !== before);
    if (j >= 0) {
      latency.push(frames[j][0] - t);
    }
  }
  let f = n => n.toFixed(2);
  info(`PERF gecko-scroll: ${frames.length} frames in ${seconds}s, ${wheels.length} wheel events`);
  info(
    `PERF gecko-scroll: frame time p50 ${f(percentile(intervals, 50))} ` +
      `p90 ${f(percentile(intervals, 90))} p99 ${f(percentile(intervals, 99))} ms`
  );
  info(
    `PERF gecko-scroll: input->frame p50 ${f(percentile(latency, 50))} ` +
      `p90 ${f(percentile(latency, 90))} p99 ${f(percentile(latency, 99))} ms ` +
      `(${latency.length} samples)`
  );
  info(
    `PERF gecko-scroll: CPU ms/s: gecko ${f(cpu.gecko / seconds)} ` +
      `main ${f(cpu.main / seconds)} webrender ${f(cpu.renderer / seconds)} ` +
      `gecko-children ${f(cpu.children / seconds)}`
  );
  Assert.greater(frames.length, seconds * 10, "Frames kept coming while scrolling");
  Assert.greater(wheels.length, 0, "Wheel events reached the page");
  BrowserTestUtils.removeTab(tab);
});
