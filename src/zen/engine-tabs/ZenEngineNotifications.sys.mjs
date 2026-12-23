/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Notifications of pages and service workers in engine tabs, shown through
 * Gecko's alerts service like those of Gecko tabs, so the desktop's or
 * Firefox's own style, "do not disturb" and the settings menu apply. There is
 * no push service: a site only notifies while its engine runs.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
});

const NOTIFICATION = "desktop-notification";

function alerts() {
  return Cc["@mozilla.org/alerts-service;1"].getService(Ci.nsIAlertsService);
}

class Shown {
  constructor(message) {
    this.message = message;
    this.key = message.key;
    // Unique among all alerts, and the same for a replacement.
    this.name = `zen-engine:${message.isPrivate ? "p" : ""}${message.name}`;
    this.principal =
      Services.scriptSecurityManager.createContentPrincipalFromOrigin(
        message.origin +
          ChromeUtils.originAttributesToSuffix({
            userContextId: message.userContextId,
            privateBrowsingId: message.isPrivate ? 1 : 0,
          })
      );
  }

  async show() {
    let { message, principal, name } = this;
    let image = null;
    if (message.icon) {
      try {
        let uri = Services.io.newURI(message.icon);
        let channel = lazy.NetUtil.newChannel({
          uri,
          loadUsingSystemPrincipal: true,
          contentPolicyType: Ci.nsIContentPolicy.TYPE_INTERNAL_IMAGE,
        });
        image = await ChromeUtils.fetchDecodedImage(uri, channel);
      } catch (e) {
        console.warn("ZenEngineNotifications: no icon", e);
      }
    }
    if (gZenEngineNotifications._shown.get(this.key) !== this) {
      return; // closed meanwhile
    }
    let alert = Cc["@mozilla.org/alert-notification;1"].createInstance(
      Ci.nsIAlertNotification
    );
    alert.init(
      name,
      "",
      message.title,
      message.text,
      /* textClickable */ true,
      /* cookie */ String(this.key),
      "auto",
      "",
      "",
      principal,
      message.isPrivate,
      message.requireInteraction,
      message.silent,
      []
    );
    if (image) {
      alert.image = image;
    }
    if (message.actions.length) {
      alert.actions = message.actions.map((title, i) => ({
        QueryInterface: ChromeUtils.generateQI(["nsIAlertAction"]),
        action: String(i),
        title,
        iconURL: "",
        navigate: null,
        windowsSystemActivationType: false,
        opaqueRelaunchData: "",
      }));
    }
    alerts().showAlertWithCallbacks(alert, this);
  }

  // nsIAlertCallbacks

  QueryInterface = ChromeUtils.generateQI(["nsIAlertCallbacks"]);

  onAlertShow() {}

  onAlertClick(action) {
    if (action) {
      lazy.gZenEngineUI.sendToHost("notificationClick", {
        key: this.key,
        action: Number(action.action),
      });
      return;
    }
    gZenEngineNotifications._focusPage(this.message);
    lazy.gZenEngineUI.sendToHost("notificationClick", { key: this.key });
  }

  onAlertDismissedFromForeground() {}

  onAlertClosed() {}

  onAlertFinished() {
    if (gZenEngineNotifications._shown.get(this.key) === this) {
      gZenEngineNotifications._shown.delete(this.key);
      lazy.gZenEngineUI.sendToHost("notificationClosed", {
        key: this.key,
        byUser: true,
      });
    }
  }

  onAlertSettings() {
    let win = lazy.BrowserWindowTracker.getTopWindow();
    win?.openPreferences("privacy-permissions");
  }

  onAlertDisable() {
    // ZenEnginePermissions tells the engine.
    Services.perms.addFromPrincipal(
      this.principal,
      NOTIFICATION,
      Services.perms.DENY_ACTION,
      this.message.isPrivate
        ? Services.perms.EXPIRE_SESSION
        : Services.perms.EXPIRE_NEVER
    );
  }
}

export const gZenEngineNotifications = {
  /** key -> Shown */
  _shown: new Map(),

  async notificationShow(_browser, message) {
    let shown;
    try {
      shown = new Shown(message);
      for (let [key, old] of this._shown) {
        if (old.name === shown.name) {
          this._shown.delete(key);
        }
      }
      this._shown.set(shown.key, shown);
      await shown.show();
    } catch (e) {
      console.error("ZenEngineNotifications", e);
      this._shown.delete(message.key);
      lazy.gZenEngineUI.sendToHost("notificationClosed", {
        key: message.key,
        byUser: false,
      });
    }
  },

  notificationHide(_browser, { key }) {
    let shown = this._shown.get(key);
    this._shown.delete(key);
    if (shown) {
      alerts().closeAlert(shown.name, /* contextClosed */ false);
    }
  },

  hostGone() {
    for (let key of [...this._shown.keys()]) {
      this.notificationHide(null, { key });
    }
  },

  /** A click brings the page's tab forward, as in Firefox. */
  _focusPage({ pageUrl, origin, userContextId, isPrivate }) {
    let sameOrigin = null;
    for (let win of lazy.BrowserWindowTracker.orderedWindows) {
      for (let tab of win.gBrowser.tabs) {
        let browser = tab.linkedBrowser;
        if (
          !browser?.isZenEngineBrowser ||
          browser.zenEngine !== "blink" ||
          browser.isPrivate !== isPrivate ||
          browser.userContextId !== userContextId
        ) {
          continue;
        }
        if (browser.currentURI.specIgnoringRef === pageUrl.split("#")[0]) {
          this._select(win, tab);
          return;
        }
        if (browser.currentURI.prePath === origin) {
          sameOrigin ??= [win, tab];
        }
      }
    }
    if (sameOrigin) {
      this._select(...sameOrigin);
    }
  },

  _select(win, tab) {
    win.gBrowser.selectedTab = tab;
    win.focus();
  },
};
