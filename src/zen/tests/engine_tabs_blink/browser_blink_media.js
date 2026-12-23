/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Media in a Blink tab uses Gecko's media controls: the tab's sound icon and
// mute, a MediaController (and so MPRIS and the media keys) and Zen's media
// card. And its videos pop out into a window of the browser.
// Needs a CEF with our media patches; without them there is nothing to test.

const MEDIA_PAGE = BLINK_BASE + "blink_media.html";

add_setup(setupBlink);

function click(browser, x, y) {
  EventUtils.synthesizeMouse(placeholderOf(browser), x, y, {}, window);
}

function waitForTitle(browser, title) {
  return TestUtils.waitForCondition(
    () => browser.contentTitle === title,
    `The page says "${title}"`,
    100,
    100
  ).catch(e => {
    info(`It says "${browser.contentTitle}"`);
    throw e;
  });
}

async function openMediaTab() {
  let tab = await openBlinkTab(MEDIA_PAGE);
  await waitForPage(tab.linkedBrowser, MEDIA_PAGE, "media-ready");
  return tab;
}

function skip(browser, what) {
  let media = browser.engineView.QueryInterface(Ci.nsIZenEngineMedia);
  if (media[what]) {
    return false;
  }
  todo(false, `This CEF has no ${what}: skipped`);
  return true;
}

add_task(async function test_media_controls() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  let first = gBrowser.selectedTab;
  let tab = await openMediaTab();
  let browser = tab.linkedBrowser;
  Assert.equal(browser.zenMediaController, null, "No controller without media");
  if (skip(browser, "mediaSessionSupported")) {
    await removeTab(tab);
    return;
  }

  click(browser, 100, 250);
  await waitForTitle(browser, "playing");
  await TestUtils.waitForCondition(
    () => browser.zenMediaController?.isActive,
    "The tab has an active media controller"
  );
  let controller = browser.zenMediaController;
  await TestUtils.waitForCondition(
    () => controller.getMetadata().title === "Tone",
    "With the page's metadata"
  );
  Assert.equal(controller.getMetadata().artist, "Dhyana", "And artist");
  Assert.ok(controller.isPlaying, "It is playing");
  await TestUtils.waitForCondition(
    () => Math.round(controller.getPositionState().duration) === 30,
    "It knows the duration"
  );
  await TestUtils.waitForCondition(
    () => controller.supportedKeys.includes("nexttrack"),
    "And the supported actions"
  );

  await TestUtils.waitForCondition(
    () => tab.hasAttribute("soundplaying"),
    "The tab shows its sound icon"
  );
  tab.toggleMuteAudio();
  Assert.ok(tab.hasAttribute("muted"), "The tab can be muted");
  Assert.ok(controller.isPlaying, "Muting doesn't stop the media");
  tab.toggleMuteAudio();

  // Zen's card shows once another tab is selected.
  let card = () => gZenMediaController.frontCard;
  gBrowser.selectedTab = first;
  await TestUtils.waitForCondition(
    () => card()?.browser === browser,
    "Zen's media card shows for the Blink tab"
  );
  let element = card().element;
  Assert.equal(
    element.querySelector(".zen-media-title").textContent,
    "Tone",
    "With the title"
  );
  let button = name =>
    element
      .querySelector(`.zen-media-${name}-button`)
      .dispatchEvent(new Event("command", { bubbles: true }));

  button("nexttrack");
  await waitForTitle(browser, "next");
  await TestUtils.waitForCondition(
    () => element.querySelector(".zen-media-title").textContent === "Tone two",
    "The card follows the new metadata"
  );
  controller.seekTo(12);
  await waitForTitle(browser, "seek:12");
  button("playpause");
  await waitForTitle(browser, "paused");
  await TestUtils.waitForCondition(
    () => !controller.isPlaying,
    "The controller knows it is paused"
  );
  button("playpause");
  await waitForTitle(browser, "playing");

  button("focus");
  await TestUtils.waitForCondition(
    () => gBrowser.selectedTab === tab,
    "The card goes to its tab"
  );

  let deactivated = BrowserTestUtils.waitForEvent(controller, "deactivated");
  await removeTab(tab);
  await deactivated;
  Assert.ok(!controller.isActive, "Closing the tab ends its media session");
  await TestUtils.waitForCondition(() => !card(), "And its card");
});

add_task(async function test_two_blink_tabs_have_their_own_cards() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  let first = gBrowser.selectedTab;
  let tabs = [];
  for (let i = 0; i < 2; i++) {
    let tab = await openMediaTab();
    tabs.push(tab);
    if (skip(tab.linkedBrowser, "mediaSessionSupported")) {
      break;
    }
    click(tab.linkedBrowser, 100, 250);
    await waitForTitle(tab.linkedBrowser, "playing");
  }
  if (tabs.length === 2) {
    gBrowser.selectedTab = first;
    await TestUtils.waitForCondition(
      () =>
        document.querySelectorAll(
          "#zen-media-controls-toolbar .zen-media-card:not([hidden])"
        ).length === 2,
      "Each playing tab has a card (engine tabs all have browserId 0)"
    );
    await removeTab(tabs.pop());
    await TestUtils.waitForCondition(
      () => gZenMediaController.frontCard?.browser === tabs[0].linkedBrowser,
      "Closing one leaves the other's card"
    );
  }
  for (let tab of tabs) {
    await removeTab(tab);
  }
});

add_task(async function test_picture_in_picture() {
  if (!blinkAvailable()) {
    ok(true, "No Blink backend in this build");
    return;
  }
  const { gZenEnginePip } = ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEnginePip.sys.mjs"
  );
  let tab = await openMediaTab();
  let browser = tab.linkedBrowser;
  if (skip(browser, "pictureInPictureSupported")) {
    await removeTab(tab);
    return;
  }

  async function popOut() {
    browser.enterPictureInPicture(100, 90);
    await waitForTitle(browser, "pip-in");
    await TestUtils.waitForCondition(
      () => gZenEnginePip.windowFor(browser)?.document.readyState === "complete",
      "The picture-in-picture window opens"
    );
    return gZenEnginePip.windowFor(browser);
  }

  click(browser, 100, 90);
  await waitForTitle(browser, "video-playing");
  let win = await popOut();
  let canvas = win.document.getElementById("video");
  await TestUtils.waitForCondition(
    () => canvas.width > 100 && Math.abs(canvas.width / canvas.height - 16 / 9) < 0.05,
    "Frames of the video's shape arrive"
  );
  let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  copy.width = copy.height = 1;
  let ctx = copy.getContext("2d");
  await TestUtils.waitForCondition(() => {
    ctx.drawImage(canvas, 20, 20, 1, 1, 0, 0, 1, 1);
    let [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return r > 230 && Math.abs(g - 136) < 25 && b < 30;
  }, "They show the video");

  win.document.getElementById("playpause").click();
  await waitForTitle(browser, "video-paused");
  await TestUtils.waitForCondition(
    () => !win.document.getElementById("controls").classList.contains("playing"),
    "The button turns to play"
  );
  win.document.getElementById("playpause").click();
  await waitForTitle(browser, "video-playing");
  win.document.getElementById("audio").click();
  Assert.ok(tab.hasAttribute("muted"), "The window mutes the tab");
  tab.toggleMuteAudio();

  let closed = BrowserTestUtils.windowClosed(win);
  win.document.getElementById("unpip").click();
  await waitForTitle(browser, "pip-out");
  await closed;
  Assert.equal(gZenEnginePip.windowFor(browser), null, "No window left");

  win = await popOut();
  closed = BrowserTestUtils.windowClosed(win);
  await removeTab(tab);
  await closed;
  ok(true, "Closing the tab closes the window");
});
