/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tooltips of pages in engine tabs (title="…"), in Firefox's own tooltip for
 * web pages. The engine reports the text under the mouse at once; the delay is
 * Gecko's.
 */

const HIDE_ON = ["mousedown", "mouseout", "wheel", "keydown"];

export const gZenEngineTooltip = {
  _browser: null,
  _timer: null,

  tooltip(browser, { text }) {
    this._hide();
    let win = browser.documentGlobal;
    if (!text || win.gBrowser?.selectedBrowser !== browser) {
      return;
    }
    this._browser = browser;
    for (let type of HIDE_ON) {
      browser.addEventListener(type, this, true);
    }
    this._timer = win.setTimeout(
      () => {
        this._timer = null;
        let [x, y] = browser.lastMouseScreenPoint;
        let dpr = win.devicePixelRatio;
        win.XULBrowserWindow.showTooltip(x * dpr, y * dpr, text, "ltr", browser);
      },
      Services.prefs.getIntPref("ui.tooltip.delay_ms", 500)
    );
  },

  handleEvent() {
    this._hide();
  },

  _hide() {
    let browser = this._browser;
    if (!browser) {
      return;
    }
    this._browser = null;
    for (let type of HIDE_ON) {
      browser.removeEventListener(type, this, true);
    }
    let win = browser.documentGlobal;
    win.clearTimeout(this._timer);
    this._timer = null;
    if (!win.closed) {
      win.XULBrowserWindow?.hideTooltip();
    }
  },

  navigated(browser) {
    this.viewGone(browser);
  },

  viewGone(browser) {
    if (browser === this._browser) {
      this._hide();
    }
  },
};
