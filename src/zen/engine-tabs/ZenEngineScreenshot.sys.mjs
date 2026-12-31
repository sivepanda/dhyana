/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Screenshots of engine tabs, with Firefox's own buttons ("Save visible",
 * "Save full page") and preview (copy, download).
 *
 * Firefox also picks an area with an overlay inside the page, which an
 * engine's page can't have. What is shown is drawn from the window, the whole
 * page by the engine.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  gZenEnginePrint: "resource:///modules/zen/enginetabs/ZenEnginePrint.sys.mjs",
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
    return lazy.ScreenshotsUtils.toggle(browser, "ToolbarButton");
  },

  /**
   * @param {Element} browser
   * @param {object} [region] What actorFor() answered.
   * @returns {Promise<OffscreenCanvas>}
   */
  async draw(browser, region) {
    let win = browser.documentGlobal;
    let snapshot;
    if (region?.isFullPage) {
      let file = await lazy.gZenEnginePrint.fullPagePicture(browser);
      snapshot = file && (await win.createImageBitmap(file));
    }
    // An engine that can't: better the visible part than nothing.
    snapshot ||= await browser.drawPage(win.devicePixelRatio);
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
        switch (name) {
          case "Screenshots:getDocumentTitle":
            return browser.contentTitle || "";
          case "Screenshots:getFullPageBounds":
            return { isFullPage: true };
          default:
            return {};
        }
      },
    };
  },
};
