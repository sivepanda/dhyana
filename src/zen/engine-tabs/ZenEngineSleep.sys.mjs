/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Unloads Blink tabs nobody has looked at for a while. Each keeps a renderer
 * process, around 90 MB for an ordinary page, for as long as it is open. The
 * tab stays, and loads again when it is shown.
 *
 * ZenEngineManager starts this with the first view; it stops with the last.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  engineDevToolsDock:
    "resource:///modules/zen/enginetabs/ZenEngineDevTools.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

const PREF_MINUTES = "zen.engines.blink.sleep-after-minutes";
const CHECK_MS = 5 * 60 * 1000;

export const gZenEngineSleep = {
  _timer: null,
  _checking: null,

  start() {
    if (this._timer) {
      return;
    }
    this._timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    this._timer.initWithCallback(
      () => {
        if (!lazy.gZenEngineManager.liveViewCount("blink")) {
          this.stop();
          return;
        }
        this.check().catch(console.error);
      },
      CHECK_MS,
      Ci.nsITimer.TYPE_REPEATING_SLACK_LOW_PRIORITY
    );
  },

  stop() {
    this._timer?.cancel();
    this._timer = null;
  },

  /** Unloads the tabs whose time has come. */
  check(now = Date.now()) {
    this._checking ||= this._check(now).finally(() => {
      this._checking = null;
    });
    return this._checking;
  },

  async _check(now) {
    let minutes = Services.prefs.getIntPref(PREF_MINUTES, 0);
    if (minutes <= 0) {
      return;
    }
    let before = now - minutes * 60 * 1000;
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      if (win.closed || lazy.PrivateBrowsingUtils.isWindowPrivate(win)) {
        // What a private page keeps ends with the last private view.
        continue;
      }
      let tabs = win.gZenWorkspaces?.allStoredTabs ?? win.gBrowser.tabs;
      for (let tab of [...tabs]) {
        if (!this.maySleep(tab, before)) {
          continue;
        }
        // The page may want to keep the user, or the user may come back
        // while it is asked.
        let { permitUnload } =
          await tab.linkedBrowser.asyncPermitUnload("dontUnload");
        if (permitUnload && this.maySleep(tab, before)) {
          win.gBrowser.discardBrowser(tab);
        }
      }
    }
  },

  /** Whether nobody would miss the tab's page. */
  maySleep(tab, before) {
    let browser = tab?.linkedBrowser;
    if (
      browser?.zenEngine !== "blink" ||
      !browser.engineView ||
      !tab.isConnected ||
      tab.closing ||
      tab.lastAccessed > before
    ) {
      return false;
    }
    return !(
      tab.selected ||
      // Shown in a split view or Glance.
      browser.docShellIsActive ||
      // Kept at hand on purpose.
      tab.pinned ||
      tab.undiscardable ||
      tab.hasAttribute("busy") ||
      // A sound, a call, a video in its own window, or one that is paused in
      // the media controls.
      tab.hasAttribute("soundplaying") ||
      tab.hasAttribute("pictureinpicture") ||
      tab.hasAttribute("sharing") ||
      browser._sharingState?.webRTC ||
      browser.zenMediaController?.isActive ||
      // Text that would be lost.
      browser.userTypedInPage ||
      lazy.engineDevToolsDock(browser) ||
      this._mayNotify(browser)
    );
  },

  /** Chats and mail stay awake to tell about new messages. */
  _mayNotify(browser) {
    return (
      Services.perms.testPermissionFromPrincipal(
        browser.contentPrincipal,
        "desktop-notification"
      ) === Services.perms.ALLOW_ACTION
    );
  },
};
