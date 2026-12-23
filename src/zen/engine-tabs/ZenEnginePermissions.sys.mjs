/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Permission prompts of engine tabs, in Firefox's doorhangers and with
 * Firefox's permission store, so that the site information panel lists and
 * resets them and Gecko tabs of the site share them.
 *
 * Chromium remembers its own answers as well. This module keeps those equal
 * to Firefox's store ("siteSettings"): when the engine starts, when a
 * permission changes, and when a temporary one ends with its tab.
 */

import { PermissionUI } from "resource:///modules/PermissionUI.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  JSONFile: "resource://gre/modules/JSONFile.sys.mjs",
  SitePermissions: "resource:///modules/SitePermissions.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
  principalForURL:
    "resource:///modules/zen/enginetabs/ZenEngineDialogs.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});
ChromeUtils.defineLazyGetter(lazy, "strings", () =>
  Services.strings.createBundle("chrome://browser/locale/browser.properties")
);
ChromeUtils.defineLazyGetter(
  lazy,
  "l10n",
  () =>
    new Localization(
      [
        "branding/brand.ftl",
        "browser/webrtcIndicator.ftl",
        "browser/permissions.ftl",
        "browser/zen-engine-tabs.ftl",
      ],
      true
    )
);

// cef_content_setting_values_t
const VALUE_DEFAULT = 0;
const VALUE_ALLOW = 1;
const VALUE_BLOCK = 2;

// Longest gap between a click and what the page asks for because of it.
const GESTURE_MS = 5000;

const EXPIRY_PREF = "privacy.temporary_permission_expire_time_ms";

const l10nAttr = (id, attr) =>
  lazy.l10n.formatMessagesSync([{ id }])[0].attributes.find(a => a.name === attr)
    ?.value;
const string = name => lazy.strings.GetStringFromName(name);
const action = (prefix, name) => ({
  label: string(`${prefix}.${name}`),
  accessKey: string(`${prefix}.${name}.accesskey`),
});

/**
 * What a page can ask for. bit: cef_permission_request_types_t; setting:
 * cef_content_setting_types_t (SETTINGS below); key: Firefox's permission,
 * none for what is asked every time. Anything not listed is refused, as
 * Firefox doesn't have it.
 */
const TYPES = [
  {
    bit: 1 << 8,
    name: "geolocation",
    key: "geo",
    anchor: "geo-notification-icon",
    message: () =>
      lazy.strings.formatStringFromName("geolocation.shareWithSite4", ["<>"]),
    allow: () => action("geolocation", "allow"),
    block: () => action("geolocation", "block"),
    remember: () => string("geolocation.remember"),
  },
  {
    bit: 1 << 15,
    name: "web-notifications",
    key: "desktop-notification",
    anchor: "web-notifications-notification-icon",
    message: () =>
      lazy.strings.formatStringFromName("webNotifications.receiveFromSite3", [
        "<>",
      ]),
    allow: () => action("webNotifications", "allow2"),
    block: () => action("webNotifications", "alwaysBlock"),
    alwaysPersistent: true,
    gesturePref: "dom.webnotifications.requireuserinteraction",
  },
  {
    bit: 1 << 6,
    name: "persistent-storage",
    key: "persistent-storage",
    anchor: "persistent-storage-notification-icon",
    message: () =>
      lazy.strings.formatStringFromName("persistentStorage.allowWithSite2", [
        "<>",
      ]),
    allow: () => action("persistentStorage", "allow"),
    block: () => ({
      label: string("persistentStorage.block.label"),
      accessKey: string("persistentStorage.block.accesskey"),
    }),
    remember: () => lazy.l10n.formatValueSync("perm-persistent-storage-remember"),
  },
  {
    bit: 1 << 26,
    name: "local-network",
    key: "local-network",
    anchor: "local-network-notification-icon",
    text: "zen-engine-permission-local-network",
  },
  {
    bit: 1 << 27,
    name: "loopback-network",
    key: "loopback-network",
    anchor: "loopback-network-notification-icon",
    text: "zen-engine-permission-loopback-network",
  },
  {
    bit: 1 << 13,
    name: "midi",
    key: "midi-sysex",
    anchor: "midi-notification-icon",
    text: "zen-engine-permission-midi",
  },
  { bit: 1 << 4, name: "clipboard", text: "zen-engine-permission-clipboard" },
  {
    // Storage access, from a frame (20) or for the top level (5).
    bit: (1 << 20) | (1 << 5),
    name: "storage-access",
    anchor: "storage-access-notification-icon",
    text: "zen-engine-permission-storage",
  },
  { bit: 1 << 24, name: "file-system", text: "zen-engine-permission-files" },
  // Firefox lets pages do these without asking.
  { bit: 1 << 14, name: "multiple-downloads", always: true },
  { bit: 1 << 17, name: "pointer-lock", always: true },
];

/** Firefox permission -> Chromium's content settings. */
const SETTINGS = {
  geo: [4, 123],
  "desktop-notification": [5],
  "midi-sysex": [13],
  "local-network": [127],
  "loopback-network": [128],
};
/** Settings of types that are asked every time. */
const EACH_TIME = { clipboard: [51] };
/** How long a page waits for its first position. */
const FIRST_POSITION_MS = 10_000;

class EnginePermissionPrompt extends PermissionUI.PermissionPromptForRequest {
  // What the base class reads from a Gecko request.
  request = {};
  #browser;
  #principal;
  #type;
  #resolve;

  /** Resolves with whether it was allowed. */
  constructor(browser, principal, type, resolve) {
    super();
    this.#browser = browser;
    this.#principal = principal;
    this.#type = type;
    this.#resolve = resolve;
    this.request.hasValidTransientUserGestureActivation =
      ChromeUtils.now() - browser.lastInteraction < GESTURE_MS;
  }
  get browser() {
    return this.#browser;
  }
  get principal() {
    return this.#principal;
  }
  get type() {
    return this.#type.name;
  }
  get permissionKey() {
    return this.#type.key;
  }
  get requiresUserInput() {
    let { gesturePref } = this.#type;
    return !!gesturePref && Services.prefs.getBoolPref(gesturePref, false);
  }
  get postPromptEnabled() {
    return this.requiresUserInput;
  }
  get notificationID() {
    return this.#type.name;
  }
  get anchorID() {
    return this.#type.anchor || "default-notification-icon";
  }
  get message() {
    let { message, text } = this.#type;
    return message ? message() : lazy.l10n.formatValueSync(text, { host: "<>" });
  }
  get popupOptions() {
    let { key, remember, alwaysPersistent } = this.#type;
    let options = { displayURI: false, name: this.getPrincipalName() };
    if (key && !alwaysPersistent && !this.#browser.isPrivate) {
      options.checkbox = {
        show: true,
        label: remember
          ? remember()
          : lazy.l10n.formatValueSync("webrtc-remember-allow-checkbox"),
      };
    }
    return options;
  }
  get promptActions() {
    let { allow, block, alwaysPersistent } = this.#type;
    let button = id => ({
      label: l10nAttr(id, "label"),
      accessKey: l10nAttr(id, "accesskey"),
    });
    let scope = alwaysPersistent
      ? { scope: lazy.SitePermissions.SCOPE_PERSISTENT }
      : {};
    return [
      {
        ...(allow ? allow() : button("webrtc-action-allow")),
        ...scope,
        action: lazy.SitePermissions.ALLOW,
        callback: this.permissionKey ? undefined : () => this.allow(),
      },
      {
        ...(block ? block() : button("webrtc-action-block")),
        ...scope,
        action: lazy.SitePermissions.BLOCK,
        callback: this.permissionKey ? undefined : () => this.cancel(),
      },
    ];
  }
  get postPromptActions() {
    return this.promptActions;
  }
  allow() {
    this.#resolve(true);
  }
  cancel() {
    this.#resolve(false);
  }
}

export const gZenEnginePermissions = {
  /** browser -> Map(request id -> {name, resolve}) */
  _open: new WeakMap(),
  /** Temporary grants Chromium knows: {browser, key, principal, timer} */
  _temporary: new Set(),
  /** browser -> {screen, camera, microphone} it was granted */
  _granted: new WeakMap(),
  /** browser -> watchPosition id */
  _positions: new Map(),
  _ledger: null,

  /** Runs one prompt; the page's request closing it counts as "no". */
  async _prompt(browser, id, name, show) {
    let open = this._open.getOrInsertComputed(browser, () => new Map());
    let { promise, resolve } = Promise.withResolvers();
    open.set(id, { name, resolve });
    try {
      show(resolve);
      return await promise;
    } finally {
      open.delete(id);
    }
  },

  async permission(browser, { id, url, types }) {
    let principal = lazy.principalForURL(browser, url);
    let ok = principal.isContentPrincipal;
    let known = 0;
    for (let type of TYPES) {
      if (!ok || !(types & type.bit)) {
        continue;
      }
      known |= type.bit;
      if (type.always) {
        continue;
      }
      ok = await this._prompt(browser, id, type.name, resolve =>
        new EnginePermissionPrompt(browser, principal, type, resolve)
          .prompt()
          .catch(e => {
            console.error(e);
            resolve(false);
          })
      );
      if (ok && type.key === "geo") {
        // The page asks for the position as soon as it gets the answer.
        await this._sharePosition(browser);
      }
    }
    // Camera and microphone through <permission> or permissions.request().
    let camera = !!(types & (1 << 2));
    let microphone = !!(types & (1 << 12));
    if (ok && (camera || microphone)) {
      known |= (1 << 2) | (1 << 12);
      ok = await this._askMedia(browser, id, principal, { camera, microphone });
    }
    ok &&= types === (types & known);
    lazy.gZenEngineUI.reply(browser, id, { ok });

    // Chromium has remembered the answer. Bring it back to Firefox's store.
    for (let type of TYPES.filter(t => types & t.bit)) {
      if (type.key in SETTINGS) {
        this._keepTemporary(browser, principal, type.key);
        this._sync(principal, type.key);
      } else if (type.name in EACH_TIME) {
        this._send(principal, EACH_TIME[type.name], VALUE_DEFAULT);
      }
    }
  },

  // --- Camera, microphone, screen

  async mediaAccess(browser, { id, url, ...wants }) {
    let principal = lazy.principalForURL(browser, url);
    let ok =
      principal.isContentPrincipal &&
      (await this._askMedia(browser, id, principal, wants));
    if (ok) {
      let granted = this._granted.getOrInsertComputed(browser, () => ({}));
      for (let kind of ["camera", "microphone", "screen"]) {
        granted[kind] ||= !!wants[kind];
      }
    }
    lazy.gZenEngineUI.reply(browser, id, { ok });
  },

  async _askMedia(browser, id, principal, { camera, microphone, screen }) {
    let keys = Object.entries({ camera, microphone, screen })
      .filter(([, wanted]) => wanted)
      .map(([key]) => key);
    let { SitePermissions } = lazy;
    let states = keys.map(
      key => SitePermissions.getForPrincipal(principal, key, browser).state
    );
    if (!keys.length || states.includes(SitePermissions.BLOCK)) {
      return false;
    }
    // Screens are asked for every time.
    if (!screen && states.every(s => s === SitePermissions.ALLOW)) {
      return true;
    }
    let win = browser.documentGlobal;
    let what =
      camera && microphone
        ? "camera-and-microphone"
        : screen && microphone
          ? "screen-and-microphone"
          : keys[0];
    let store = (state, remember) => {
      for (let key of keys) {
        let scope = SitePermissions.SCOPE_TEMPORARY;
        if (remember) {
          scope = browser.isPrivate
            ? SitePermissions.SCOPE_SESSION
            : SitePermissions.SCOPE_PERSISTENT;
        }
        // As in Firefox, a frame's own origin gets no temporary entry.
        if (remember || browser.contentPrincipal.equals(principal)) {
          SitePermissions.setForPrincipal(principal, key, state, scope, browser);
        }
      }
    };
    let button = (id, callback) => ({
      label: l10nAttr(id, "label"),
      accessKey: l10nAttr(id, "accesskey"),
      callback,
    });
    return this._prompt(browser, id, "zen-engine-media", resolve =>
      win.PopupNotifications.show(
        browser,
        "zen-engine-media",
        lazy.l10n.formatValueSync(`webrtc-allow-share-${what}`, {
          origin: "<>",
        }),
        screen
          ? "webRTC-shareScreen-notification-icon"
          : camera
            ? "webRTC-shareDevices-notification-icon"
            : "webRTC-shareMicrophone-notification-icon",
        button("webrtc-action-allow", state => {
          // A screen is never remembered, not even for this tab.
          if (!screen) {
            store(SitePermissions.ALLOW, !!state?.checkboxChecked);
          }
          resolve(true);
        }),
        [
          {
            ...button("webrtc-action-block", state => {
              store(SitePermissions.BLOCK, !!state?.checkboxChecked);
              resolve(false);
            }),
            disableSecurityDelay: true,
          },
        ],
        {
          name: principal.hostPort,
          persistent: true,
          hideClose: true,
          hintText: screen
            ? lazy.l10n.formatValueSync("zen-engine-permission-screen-warning")
            : undefined,
          checkbox:
            screen || browser.isPrivate
              ? undefined
              : {
                  show: true,
                  label: lazy.l10n.formatValueSync(
                    "webrtc-remember-allow-checkbox"
                  ),
                },
          eventCallback: (topic, _reason, withoutUserResponse) => {
            if (topic === "removed" && withoutUserResponse) {
              resolve(false);
            }
            return topic === "swapping";
          },
        }
      )
    );
  },

  /** What the page captures now: the tab's and the URL bar's indicators. */
  mediaState(browser, { video, audio }) {
    let granted = this._granted.get(browser) || {};
    let capturing = Ci.nsIMediaManagerService.STATE_CAPTURE_ENABLED;
    let state = {};
    if (video && granted.screen) {
      state.screen = "Screen";
      state.sharing = "screen";
    }
    if (video && granted.camera) {
      state.camera = capturing;
      state.sharing ||= "camera";
    }
    if (audio && granted.microphone) {
      state.microphone = capturing;
      state.sharing ||= "microphone";
    }
    if (!video && !audio) {
      this._granted.delete(browser);
    }
    browser.documentGlobal.gBrowser.updateBrowserSharing(browser, {
      webRTC: state.sharing ? state : null,
    });
  },

  // --- Position

  /**
   * Chromium has no location service here, so the page gets the positions of
   * Firefox's, from the grant until it goes away.
   *
   * @returns {Promise<void>} settles once there is a position or an error, or
   *   when that takes too long
   */
  _sharePosition(browser) {
    let win = browser.documentGlobal;
    win.gBrowser.updateBrowserSharing(browser, { geo: true });
    if (this._positions.has(browser)) {
      return Promise.resolve();
    }
    let { promise, resolve } = Promise.withResolvers();
    let timer = lazy.setTimeout(resolve, FIRST_POSITION_MS);
    // Not the window's own, which would ask for a permission again.
    let geolocation = Cc["@mozilla.org/geolocation;1"].getService(
      Ci.nsISupports
    );
    let watch = geolocation.watchPosition(
      ({ coords: { latitude, longitude, accuracy } }) => {
        browser.sendUIMessage("setGeolocation", {
          latitude,
          longitude,
          accuracy,
        });
        resolve();
      },
      () => {
        browser.sendUIMessage("setGeolocation");
        resolve();
      },
      { enableHighAccuracy: true }
    );
    this._positions.set(browser, () => {
      geolocation.clearWatch(watch);
      resolve();
    });
    return promise.finally(() => lazy.clearTimeout(timer));
  },

  _stopPosition(browser) {
    let stop = this._positions.get(browser);
    if (stop) {
      this._positions.delete(browser);
      stop();
      browser.sendUIMessage("setGeolocation", { clear: true });
      browser.documentGlobal?.gBrowser?.updateBrowserSharing(browser, {
        geo: false,
      });
    }
  },

  // --- Chromium's copy

  /** The engine process is new: send it what Firefox knows. */
  hostStarted() {
    if (!this._observing) {
      this._observing = true;
      Services.obs.addObserver(this, "perm-changed");
      Services.obs.addObserver(this, "browser-perm-changed");
    }
    // What Chromium was ever told, so that permissions removed while it
    // wasn't running are removed there too.
    this._ledger ||= new lazy.JSONFile({
      path: PathUtils.join(
        lazy.gZenEngineManager.engineRootDir("blink"),
        "site-settings.json"
      ),
    });
    this._ledger.ensureDataReady();
    let sites = new Map();
    for (let entry of this._ledger.data.sites || []) {
      sites.set(entry.join(" "), entry);
    }
    for (let { principal, type } of Services.perms.getAllByTypes(
      Object.keys(SETTINGS)
    )) {
      if (!principal.privateBrowsingId) {
        let entry = [principal.originNoSuffix, type];
        sites.set(entry.join(" "), entry);
      }
    }
    let settings = [];
    for (let [origin, key] of sites.values()) {
      let principal =
        Services.scriptSecurityManager.createContentPrincipalFromOrigin(origin);
      settings.push(...this._settings(principal, key));
    }
    this._sendSettings(settings);
  },

  _value(principal, key) {
    let { SitePermissions } = lazy;
    let { state } = SitePermissions.getForPrincipal(principal, key);
    if (state === SitePermissions.BLOCK) {
      return VALUE_BLOCK;
    }
    if (key === "geo") {
      // Chromium must ask, so that Firefox starts watching the position. It
      // may keep the answer while the page that asked is there.
      return this._positions.size &&
        [...this._positions.keys()].some(b =>
          b.contentPrincipal.equals(principal)
        )
        ? VALUE_ALLOW
        : VALUE_DEFAULT;
    }
    let temporary = [...this._temporary].some(
      t => t.key === key && t.principal.equals(principal)
    );
    return state === SitePermissions.ALLOW || temporary
      ? VALUE_ALLOW
      : VALUE_DEFAULT;
  },

  _settings(principal, key, value = this._value(principal, key)) {
    return SETTINGS[key].map(setting => ({
      url: principal.originNoSuffix,
      isPrivate: !!principal.privateBrowsingId,
      setting,
      value,
    }));
  },

  _sync(principal, key) {
    if (!principal.isContentPrincipal) {
      return;
    }
    let settings = this._settings(principal, key);
    this._sendSettings(settings);
    if (!principal.privateBrowsingId && this._ledger) {
      let { data } = this._ledger;
      let origin = principal.originNoSuffix;
      data.sites ||= [];
      if (!data.sites.some(([o, k]) => o === origin && k === key)) {
        data.sites.push([origin, key]);
        this._ledger.saveSoon();
      }
    }
  },

  _send(principal, settingTypes, value) {
    this._sendSettings(
      settingTypes.map(setting => ({
        url: principal.originNoSuffix,
        isPrivate: !!principal.privateBrowsingId,
        setting,
        value,
      }))
    );
  },

  _sendSettings(settings) {
    if (settings.length && lazy.gZenEngineManager.isInitialized("blink")) {
      lazy.gZenEngineUI.sendToHost("siteSettings", { settings });
    }
  },

  /** Notes a grant that ends with the tab or after a while. */
  _keepTemporary(browser, principal, key) {
    let { SitePermissions } = lazy;
    let { state, scope } = SitePermissions.getForPrincipal(
      principal,
      key,
      browser
    );
    if (
      state !== SitePermissions.ALLOW ||
      scope !== SitePermissions.SCOPE_TEMPORARY
    ) {
      return;
    }
    let grant = { browser, key, principal };
    grant.timer = lazy.setTimeout(
      () => this._endTemporary(grant),
      Services.prefs.getIntPref(EXPIRY_PREF, 3600000) + 100
    );
    this._temporary.add(grant);
  },

  _endTemporary(grant) {
    lazy.clearTimeout(grant.timer);
    if (this._temporary.delete(grant)) {
      this._sync(grant.principal, grant.key);
    }
  },

  observe(subject, topic, data) {
    if (topic === "browser-perm-changed") {
      // A tab's temporary permission changed.
      let gone = [...this._temporary].filter(
        ({ browser, key, principal }) =>
          lazy.SitePermissions.getForPrincipal(principal, key, browser)
            .state !== lazy.SitePermissions.ALLOW
      );
      gone.forEach(grant => this._endTemporary(grant));
      this._checkSharing();
      for (let browser of this._browsers()) {
        browser.dispatchEvent(
          new browser.documentGlobal.CustomEvent("PermissionStateChange")
        );
      }
      return;
    }
    if (data === "cleared" || !subject) {
      this.hostStarted();
    } else {
      let { principal, type } = subject.QueryInterface(Ci.nsIPermission);
      if (type in SETTINGS) {
        this._sync(principal, type);
      }
    }
    this._checkSharing();
  },

  *_browsers() {
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      for (let browser of win.gBrowser?.browsers || []) {
        if (browser.uiSupported) {
          yield browser;
        }
      }
    }
  },

  /**
   * A permission that was taken back stops what it allowed. Chromium can't
   * be told to stop a capture, so the page is loaded again.
   */
  _checkSharing() {
    let { SitePermissions } = lazy;
    for (let browser of this._browsers()) {
      let allowed = key =>
        SitePermissions.getForPrincipal(browser.contentPrincipal, key, browser)
          .state === SitePermissions.ALLOW;
      if (this._positions.has(browser) && !allowed("geo")) {
        this._stopPosition(browser);
        this._sync(browser.contentPrincipal, "geo");
      }
      let { camera, microphone } = browser._sharingState?.webRTC || {};
      if (
        (camera && !allowed("camera")) ||
        (microphone && !allowed("microphone"))
      ) {
        browser.reload();
      }
    }
  },

  // --- The page or the engine goes away

  navigated(browser) {
    let principals = this._positions.has(browser)
      ? [...this._temporary].filter(t => t.browser === browser)
      : [];
    this._stopPosition(browser);
    for (let { principal, key } of principals) {
      if (key === "geo") {
        this._sync(principal, key);
      }
    }
  },

  requestClosed(browser, id) {
    let request = this._open.get(browser)?.get(id);
    if (request) {
      let { PopupNotifications } = browser.documentGlobal;
      let shown = PopupNotifications.getNotification(request.name, browser);
      if (shown) {
        PopupNotifications.remove(shown);
      }
      request.resolve(false);
    }
  },

  viewGone(browser) {
    for (let id of [...(this._open.get(browser)?.keys() || [])]) {
      this.requestClosed(browser, id);
    }
    this._stopPosition(browser);
    this._granted.delete(browser);
    if (browser._sharingState?.webRTC) {
      browser.documentGlobal?.gBrowser?.updateBrowserSharing(browser, {
        webRTC: null,
      });
    }
    for (let grant of [...this._temporary]) {
      if (grant.browser === browser) {
        this._endTemporary(grant);
      }
    }
  },
};
