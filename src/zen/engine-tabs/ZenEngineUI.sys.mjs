/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Browser UI for engine tabs: routes the engine's UI messages
 * (nsIZenEngineUIChannel; types in backends/cef/HOST_PROTOCOL.md, "Browser
 * UI") to the feature modules, which load on their first message.
 *
 * Messages with an "id" are requests: the page waits until
 * reply(browser, id, …) answers. A feature that throws refuses its request,
 * so a page never hangs on a bug here.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  watchCommands: "resource:///modules/zen/enginetabs/ZenEngineCommands.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

const MODULES = "resource:///modules/zen/enginetabs/";

/** Message type -> [module, exported object]. The object's method of the
 * same name gets (browser, message). */
const HANDLERS = {
  jsDialog: ["ZenEngineDialogs", "gZenEngineDialogs"],
  beforeUnload: ["ZenEngineDialogs", "gZenEngineDialogs"],
  closeChecked: ["ZenEngineDialogs", "gZenEngineDialogs"],
  fileDialog: ["ZenEngineFilePicker", "gZenEngineFilePicker"],
  findResult: ["ZenEngineFinder", "gZenEngineFinder"],
  selection: ["ZenEngineFinder", "gZenEngineFinder"],
  standIn: ["ZenEngineStandIns", "gZenEngineStandIns"],
  textInput: ["ZenEngineIME", "gZenEngineIME"],
  imeRange: ["ZenEngineIME", "gZenEngineIME"],
  keyUnhandled: ["ZenEngineKeys", "gZenEngineKeys"],
  keyUsed: ["ZenEngineKeys", "gZenEngineKeys"],
  navigateAnswer: ["ZenEngineKeys", "gZenEngineKeys"],
  navigateField: ["ZenEngineKeys", "gZenEngineKeys"],
  dragStart: ["ZenEngineDrag", "gZenEngineDrag"],
  dragCursor: ["ZenEngineDrag", "gZenEngineDrag"],
  tooltip: ["ZenEngineTooltip", "gZenEngineTooltip"],
  fullscreen: ["ZenEngineFullscreen", "gZenEngineFullscreen"],
  mediaAccess: ["ZenEnginePermissions", "gZenEnginePermissions"],
  notificationShow: ["ZenEngineNotifications", "gZenEngineNotifications"],
  notificationHide: ["ZenEngineNotifications", "gZenEngineNotifications"],
  pageSaved: ["ZenEnginePrint", "gZenEnginePrint"],
  printRequest: ["ZenEnginePrint", "gZenEnginePrint"],
  permission: ["ZenEnginePermissions", "gZenEnginePermissions"],
  mediaState: ["ZenEnginePermissions", "gZenEnginePermissions"],
  downloadStart: ["ZenEngineDownloads", "gZenEngineDownloads"],
  downloadState: ["ZenEngineDownloads", "gZenEngineDownloads"],
  extension: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionRemoved: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionFailed: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionAction: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionClicked: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionPopupSize: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionCreateTab: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionActivateTab: ["ZenEngineExtensions", "gZenEngineExtensions"],
  extensionCloseTab: ["ZenEngineExtensions", "gZenEngineExtensions"],
};

const EXTENSIONS_PREF = "zen.engines.blink.extensions.enabled";

const HOST_MESSAGE_TOPIC = "zen-engine-ui-message";
const HOST_GONE_TOPIC = "zen-engine-host-gone";

export const gZenEngineUI = {
  /** Feature objects in use, by name. */
  _loaded: new Map(),
  _started: false,
  /** The running engine process has the site permissions. */
  _hostKnows: false,

  /** For each new view: listens to the window's commands, and to messages
   * that belong to no view. */
  start(win) {
    lazy.watchCommands(win);
    this.listen();
    if (Services.prefs.getBoolPref(EXTENSIONS_PREF, false)) {
      this._load(HANDLERS.extension).viewCreated(win);
    }
  },

  /** For a host without a view, too. */
  listen() {
    if (Services.prefs.getBoolPref(EXTENSIONS_PREF, false)) {
      this._load(HANDLERS.extension); // to hear hostGone
    }
    if (!this._started) {
      this._started = true;
      Services.obs.addObserver(this, HOST_MESSAGE_TOPIC);
      Services.obs.addObserver(this, HOST_GONE_TOPIC);
    }
    if (!this._hostKnows) {
      this._hostKnows = true;
      this._load(HANDLERS.permission).hostStarted();
    }
  },

  observe(_subject, topic, data) {
    if (topic === HOST_GONE_TOPIC) {
      this._hostKnows = false;
      this._features = null;
      this._each("hostGone");
    } else {
      this.receive(null, data);
    }
  },

  /** What the engine's CEF can do ("features" in HOST_PROTOCOL.md). */
  async features() {
    this._features ??= Promise.withResolvers();
    this.sendToHost("features");
    return this._features.promise;
  },

  /** Sends a command that belongs to no view; false if it can't. */
  sendToHost(type, body = {}) {
    try {
      let channel = lazy.gZenEngineManager
        .getBackend("blink")
        .QueryInterface(Ci.nsIZenEngineUIChannel);
      channel.sendUIMessage(JSON.stringify({ ...body, type }));
      return true;
    } catch (e) {
      console.error(`ZenEngineUI: sendToHost(${type})`, e);
      return false;
    }
  },

  _load([file, name]) {
    let feature = this._loaded.get(name);
    if (!feature) {
      feature = ChromeUtils.importESModule(`${MODULES}${file}.sys.mjs`)[name];
      this._loaded.set(name, feature);
    }
    return feature;
  },

  receive(browser, json) {
    let message = JSON.parse(json);
    if (message.type === "requestClosed") {
      // The engine dropped the request (navigation, crash): hide its UI.
      this._each("requestClosed", browser, message.id);
      return;
    }
    if (message.type === "features") {
      this._features?.resolve(message);
      return;
    }
    if (message.type === "wheelZoom") {
      // The same steps, limits and per-site memory as Ctrl+plus and minus.
      let { FullZoom, gBrowser } = browser.documentGlobal;
      if (gBrowser?.selectedBrowser === browser) {
        FullZoom[message.in ? "enlarge" : "reduce"](browser);
      }
      return;
    }
    let handler = HANDLERS[message.type];
    if (!handler) {
      console.error(`ZenEngineUI: unknown message ${message.type}`);
      this.refuse(browser, message.id);
      return;
    }
    let failed = e => {
      console.error(`ZenEngineUI: ${message.type}`, e);
      this.refuse(browser, message.id);
    };
    try {
      this._load(handler)[message.type](browser, message)?.catch?.(failed);
    } catch (e) {
      failed(e);
    }
  },

  /** Answers a request. The first answer counts; later ones are ignored. */
  reply(browser, id, body = {}) {
    if (browser && id) {
      browser.sendUIMessage("reply", { ...body, id });
    }
  },

  refuse(browser, id) {
    this.reply(browser, id, { ok: false });
  },

  /** May the tab close? See ZenEngineDialogs.checkUnload. */
  checkUnload(browser, prompt) {
    return this._load(HANDLERS.closeChecked).checkUnload(browser, prompt);
  },

  /** The tab went to another document. */
  navigated(browser) {
    this._each("navigated", browser);
  },

  /** The view crashed or closed: features drop what they show for it. */
  viewGone(browser, reason) {
    this._each("viewGone", browser, reason);
  },

  _each(method, ...args) {
    for (let [name, feature] of this._loaded) {
      try {
        feature[method]?.(...args);
      } catch (e) {
        console.error(`ZenEngineUI: ${name}.${method}`, e);
      }
    }
  },
};
