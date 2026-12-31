/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// At a fractional scale a tab can end within a pixel. Its frames still have
// to be shown pixel by pixel: stretched, all text and lines are blurred.

add_setup(setupBlink);

async function greyShare(browser) {
  let box = placeholderOf(browser).getBoundingClientRect();
  let bitmap = await browser.drawPage(devicePixelRatio);
  let canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  let ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  let width = Math.floor(box.width * devicePixelRatio) - 8;
  let { data } = ctx.getImageData(4, 100, width, 1);
  let grey = 0;
  let black = 0;
  for (let i = 0; i < data.length; i += 4) {
    grey += data[i] > 40 && data[i] < 215;
    black += data[i] <= 40;
  }
  return { grey: grey / width, black: black / width };
}

add_task(async function test_lines_of_one_pixel() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  for (let scale of ["1.25", "1.3333", "1.6", "1.75"]) {
    await SpecialPowers.pushPrefEnv({
      set: [["layout.css.devPixelsPerPx", scale]],
    });
    let tab = await openBlinkTab(BLINK_BASE + "blink_sharp.html");
    let browser = tab.linkedBrowser;
    // Whatever the window's size: within a pixel, from a whole one.
    let content = placeholderOf(browser);
    let left = content.getBoundingClientRect().left * devicePixelRatio;
    content.style.marginInlineStart = `${(Math.ceil(left) - left) / devicePixelRatio}px`;
    let width = Math.floor(content.getBoundingClientRect().width) - 20;
    content.style.flex = "none";
    content.style.width = `${(Math.floor(width * devicePixelRatio) + 0.4) / devicePixelRatio}px`;
    let share;
    await TestUtils.waitForCondition(async () => {
      share = await greyShare(browser);
      return share.black > 0.4 && share.grey < 0.01;
    }, `Every line is as sharp as drawn, at ${scale}`).catch(() => {});
    Assert.less(share.grey, 0.01, `No blurred pixels at ${scale}`);
    Assert.greater(share.black, 0.4, "The lines are there");
    await removeTab(tab);
    await SpecialPowers.popPrefEnv();
  }
});
