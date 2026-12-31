/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Screenshots of engine tabs, with Firefox's own preview (copy, download).
 *
 * Firefox picks an area with an overlay inside the page, which an engine's
 * page can't have: the picture is the part of the page that is shown.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  ScreenshotsUtils:
    "moz-src:///browser/components/screenshots/ScreenshotsUtils.sys.mjs",
});

export const gZenEngineScreenshot = {
  take(browser) {
    if (
      !Services.prefs.getBoolPref("screenshots.browser.component.enabled", true)
    ) {
      return undefined;
    }
    if (lazy.ScreenshotsUtils.getDialog(browser)) {
      lazy.ScreenshotsUtils.closeDialogBox(browser);
      return undefined;
    }
    return lazy.ScreenshotsUtils.takeScreenshot(browser, "Visible");
  },

  async draw(browser) {
    let snapshot = await browser.drawPage(
      browser.documentGlobal.devicePixelRatio
    );
    let canvas = new OffscreenCanvas(snapshot.width, snapshot.height);
    canvas.getContext("2d").drawImage(snapshot, 0, 0);
    snapshot.close();
    return canvas;
  },

  /** Answers what ScreenshotsUtils asks the page of a Firefox tab. */
  actorFor(browser) {
    return {
      sendAsyncMessage() {},
      async sendQuery(name) {
        return name === "Screenshots:getDocumentTitle"
          ? browser.contentTitle || ""
          : {};
      },
    };
  },
};
