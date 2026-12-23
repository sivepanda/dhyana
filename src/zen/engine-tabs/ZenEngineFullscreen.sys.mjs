/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Element fullscreen (video players, requestFullscreen()) of engine tabs.
 *
 * FullScreen.enterDomFullscreen() works through content actors, which engine
 * tabs don't have. This puts the window in the same state: fullscreen, with
 * the attributes that hide everything but the page, and Firefox's notice with
 * the site's name and how to leave. The user can always leave with Escape,
 * the notice's button, F11 or by switching tabs; the page can't prevent it.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  principalForURL:
    "resource:///modules/zen/enginetabs/ZenEngineDialogs.sys.mjs",
});

class Session {
  constructor(browser) {
    this.browser = browser;
    this.win = browser.documentGlobal;
  }

  enter() {
    let { win, browser } = this;
    let { gBrowser, FullScreen, PopupNotifications } = win;
    let root = win.document.documentElement;
    // Firefox drops open permission prompts, which would float over the page.
    let prompts = [...PopupNotifications._currentNotifications].filter(
      n => n.options.persistent && !n.dismissed
    );
    if (prompts.length && !FullScreen.permissionsFullScreenAllowed) {
      PopupNotifications.remove(prompts, /* withoutUserResponse */ true);
    }
    this.wasFullScreen = win.fullScreen;
    root.setAttribute("inDOMFullscreen", true);
    root.toggleAttribute("fullscreenNavToolboxHidden", true);
    win.XULBrowserWindow.onEnterDOMFullscreen();
    if (win.gFindBarInitialized) {
      win.gFindBar.close(true);
    }
    win.fullScreen = true;

    win.addEventListener("keydown", this, true);
    win.addEventListener("keypress", this, true);
    win.addEventListener("fullscreen", this);
    gBrowser.tabContainer.addEventListener("TabSelect", this);
    PopupNotifications.panel.addEventListener("popupshowing", this, true);
    win.document
      .getElementById("fullscreen-exit-button")
      ?.addEventListener("click", this, true);

    let principal = lazy.principalForURL(browser, browser.documentURI.spec);
    win.PointerlockFsWarning.show(
      principal.isContentPrincipal ? principal.originNoSuffix : "about:blank",
      "fullscreen-warning",
      Services.prefs.getIntPref("full-screen-api.warning.timeout"),
      Services.prefs.getIntPref("full-screen-api.warning.delay"),
      false
    );
  }

  leave() {
    let { win } = this;
    if (win.closed) {
      return;
    }
    let { gBrowser, PopupNotifications } = win;
    win.removeEventListener("keydown", this, true);
    win.removeEventListener("keypress", this, true);
    win.removeEventListener("fullscreen", this);
    gBrowser.tabContainer.removeEventListener("TabSelect", this);
    PopupNotifications.panel.removeEventListener("popupshowing", this, true);
    win.document
      .getElementById("fullscreen-exit-button")
      ?.removeEventListener("click", this, true);
    win.PointerlockFsWarning.close("fullscreen-warning");
    let root = win.document.documentElement;
    root.removeAttribute("inDOMFullscreen");
    if (win.fullScreen && !this.wasFullScreen) {
      win.fullScreen = false;
    }
    // Back in F11 fullscreen, the toolbox may still be collapsed.
    root.toggleAttribute(
      "fullscreenNavToolboxHidden",
      win.fullScreen && win.FullScreen._isChromeCollapsed
    );
  }

  handleEvent(event) {
    switch (event.type) {
      case "keydown":
      case "keypress":
        if (event.key !== "Escape") {
          return;
        }
        // Not for the page, and not for Zen's own Escape handling.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type === "keypress") {
          return;
        }
        break;
      case "click":
        // Its own handler calls document.exitFullscreen().
        event.stopImmediatePropagation();
        break;
      case "fullscreen":
        if (this.win.fullScreen) {
          return;
        }
        break;
      case "popupshowing":
        if (this.win.FullScreen.permissionsFullScreenAllowed) {
          return;
        }
        break;
    }
    gZenEngineFullscreen.exit(this.browser);
  }
}

export const gZenEngineFullscreen = {
  /** browser -> Session */
  _sessions: new Map(),

  fullscreen(browser, { on }) {
    if (!on) {
      this._leave(browser);
      return;
    }
    let win = browser.documentGlobal;
    if (
      win.gBrowser.selectedBrowser !== browser ||
      Services.focus.activeWindow !== win ||
      !Services.prefs.getBoolPref("full-screen-api.enabled", true)
    ) {
      // As in Firefox: only the page the user is looking at.
      browser.sendUIMessage("exitFullscreen");
      return;
    }
    if (!this._sessions.has(browser)) {
      let session = new Session(browser);
      this._sessions.set(browser, session);
      session.enter();
    }
  },

  /** Leaves fullscreen and tells the page. */
  exit(browser) {
    if (this._leave(browser)) {
      browser.sendUIMessage("exitFullscreen");
    }
  },

  _leave(browser) {
    let session = this._sessions.get(browser);
    this._sessions.delete(browser);
    session?.leave();
    return !!session;
  },

  navigated(browser) {
    this._leave(browser);
  },

  viewGone(browser) {
    this._leave(browser);
  },
};
