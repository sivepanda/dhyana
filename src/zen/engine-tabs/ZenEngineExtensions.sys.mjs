/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Chrome extensions in Blink tabs ("Extensions" in HOST_PROTOCOL.md). Which
 * ones there are, and what the user allowed each of them, is kept here, in
 * <profile>/zen-engine-extensions.json; Chromium installs, updates and removes
 * them to match. ZenEngineExtensionsUI has the prompt, the buttons and popups.
 *
 * Nothing is loaded or asked while zen.engines.blink.extensions.enabled is off.
 * The host takes the feature only when it starts.
 */

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";
import { JSONFile } from "resource://gre/modules/JSONFile.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenEngineData: "resource:///modules/zen/enginetabs/ZenEngineData.sys.mjs",
  gZenEngineExtensionsUI:
    "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEnginePrivacy:
    "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
  gZenEngineRouter:
    "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

export const EXTENSIONS_PREF = "zen.engines.blink.extensions.enabled";
/** Something in list() changed. Data: the extension's id, or "". */
export const EXTENSIONS_TOPIC = "zen-engine-extensions-changed";

// Only for tests, and only in builds that aren't releases; the host checks too.
const TEST_STORE_PREF = "zen.engines.blink.extensions.test-store";

const FILENAME = "zen-engine-extensions.json";
const ID = /^[a-p]{32}$/;
const STORE_HOSTS = new Set(["chromewebstore.google.com", "chrome.google.com"]);
const STORE_PATH = /\/detail\/(?:[^/]+\/)?([a-p]{32})(?:\/|$)/;
const ICON = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

const INSTALL_TIMEOUT_MS = 120000;
const REMOVE_TIMEOUT_MS = 30000;

// InstallStageTracker::FailureReason, as far as the user can tell them apart.
const FAILURES = {
  14: "network",
  15: "network",
  16: "unsupported",
  18: "blocked",
};

const TAB_EVENTS = [
  "TabOpen",
  "TabClose",
  "TabSelect",
  "TabMove",
  "TabPinned",
  "TabUnpinned",
  "ZenEngineChanged",
];

const windowIdOf = win => win.windowUtils.outerWindowID;
const isPrivateWindow = win => lazy.PrivateBrowsingUtils.isWindowPrivate(win);

/** One line of text from an extension, safe to show next to our own words. */
export function displayText(text, max = 80) {
  // Controls, line breaks and marks that change the direction of what follows.
  text = String(text ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** An error whose message is one of "zen-engine-extensions-error-<reason>". */
export class ExtensionError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

class nsZenEngineExtensions {
  QueryInterface = ChromeUtils.generateQI([
    "nsIObserver",
    "nsISupportsWeakReference",
  ]);

  #file = null;
  /** The running host was started with the feature. */
  #on = false;
  /** id -> userContextId -> the host's last `extension` event */
  #states = new Map();
  /** id -> reason it couldn't be installed, until the next try */
  #failures = new Map();
  /** id -> resolvers of those waiting for the host's next word on it */
  #waiting = new Map();
  /** browser -> id -> last `extensionAction` event */
  #actions = new WeakMap();
  /** browser -> what the host was told about its tab, for this view */
  #sentTabs = new WeakMap();
  #windows = new WeakSet();
  #scheduled = new WeakSet();
  /** Ids whose update asked for more; said once. */
  #announced = new Set();
  /** Changes of what is installed, one after the other. */
  #last = Promise.resolve();

  constructor() {
    Services.prefs.addObserver(EXTENSIONS_PREF, this, true);
  }

  /** What the user set. */
  get enabled() {
    return Services.prefs.getBoolPref(EXTENSIONS_PREF, false);
  }

  /** Whether the running host has the feature. */
  get isOn() {
    return this.#on;
  }

  get #stored() {
    if (!this.#file) {
      this.#file = new JSONFile({
        path: PathUtils.join(PathUtils.profileDir, FILENAME),
        dataPostProcessor: data => {
          let extensions = {};
          for (let [id, item] of Object.entries(data?.extensions || {})) {
            if (ID.test(id) && item && typeof item === "object") {
              extensions[id] = item;
            }
          }
          return { version: 1, extensions };
        },
      });
      // The policy is needed before the host starts, so there is no waiting.
      this.#file.ensureDataReady();
    }
    return this.#file.data.extensions;
  }

  #changed(id = "") {
    this.#file.saveSoon();
    Services.obs.notifyObservers(null, EXTENSIONS_TOPIC, id);
  }

  /** For tests: writes the file now. */
  async flush() {
    await this.#file?._save();
  }

  // The host
  // --------

  /** ZenEnginePrivacy: a host is about to start. */
  hostStarting() {
    this.#on = this.enabled;
  }

  /**
   * The "extensions" line for the host. Null: none, which keeps the feature off.
   * A running host must keep getting it, or it would remove them all.
   */
  policyLine() {
    if (!this.#on) {
      return null;
    }
    let store =
      !AppConstants.MOZILLA_OFFICIAL &&
      Services.prefs.getStringPref(TEST_STORE_PREF, "");
    let out = {};
    for (let [id, item] of Object.entries(this.#stored)) {
      out[id] = { enabled: !!item.enabled, private: !!item.private };
      if (Array.isArray(item.approved)) {
        out[id].approved = item.approved;
      }
      if (store) {
        out[id].testUpdateUrl = store;
      }
    }
    // One line of ASCII, whatever a permission is called.
    return `extensions=${JSON.stringify(out).replace(
      /[\u007f-\uffff]/g,
      c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
    )}`;
  }

  observe(_subject, topic) {
    if (topic === "nsPref:changed") {
      // The host takes it only when it starts: now if no tab needs this one.
      let manager = lazy.gZenEngineManager;
      if (
        this.enabled !== this.#on &&
        manager.isInitialized("blink") &&
        !manager.liveViewCount("blink")
      ) {
        manager.shutdown("blink");
      }
      Services.obs.notifyObservers(null, EXTENSIONS_TOPIC, "");
    }
  }

  /** ZenEnginePrivacy: Blink was shut down. After a crash the next host gets
   * the same policy as the last one instead. */
  hostStopped() {
    this.#on = false;
  }

  /** From ZenEngineUI. */
  hostGone() {
    this.#states.clear();
    this.#sentTabs = new WeakMap();
    this.#actions = new WeakMap();
    for (let waiting of [...this.#waiting.values()]) {
      waiting.forEach(done => done({ type: "hostGone" }));
    }
    Services.obs.notifyObservers(null, EXTENSIONS_TOPIC, "");
  }

  /**
   * Runs the host, without a tab if there is none, and calls `then` once it
   * installs extensions.
   */
  async #withHost(then) {
    if (!this.enabled) {
      throw new ExtensionError("off");
    }
    let manager = lazy.gZenEngineManager;
    if (!manager.isInitialized("blink")) {
      await lazy.gZenEngineData.hostGone();
      if (!manager.isInitialized("blink")) {
        await lazy.gZenEnginePrivacy.listsKnown();
      }
    }
    if (!manager.isAvailable("blink")) {
      throw new ExtensionError("engine");
    }
    if (manager.isInitialized("blink") && !this.#on) {
      if (manager.liveViewCount("blink")) {
        throw new ExtensionError("restart"); // started without the feature
      }
      manager.shutdown("blink");
      await lazy.gZenEngineData.hostGone();
    }
    manager.holdEngine("blink");
    try {
      manager.startHost("blink");
      lazy.gZenEngineUI.listen();
      let { extensions } = await lazy.gZenEngineUI.features();
      if (!extensions) {
        throw new ExtensionError("engine");
      }
      return await then();
    } finally {
      manager.releaseView("blink");
    }
  }

  /** The host's next message about an extension that `wanted` accepts. */
  #hear(id, wanted, timeout) {
    return new Promise((resolve, reject) => {
      let waiting = this.#waiting.get(id) || new Set();
      this.#waiting.set(id, waiting);
      let timer;
      let done = message => {
        if (message && message.type !== "hostGone" && !wanted(message)) {
          return;
        }
        lazy.clearTimeout(timer);
        waiting.delete(done);
        if (!waiting.size) {
          this.#waiting.delete(id);
        }
        if (!message || message.type === "hostGone") {
          reject(new ExtensionError(message ? "engine" : "network"));
        } else {
          resolve(message);
        }
      };
      timer = lazy.setTimeout(done, timeout);
      waiting.add(done);
    });
  }

  #tellWaiting(message) {
    this.#waiting.get(message.id)?.forEach(done => done(message));
  }

  #inTurn(job) {
    let run = this.#last.then(job);
    this.#last = run.catch(() => {});
    return run;
  }

  // What the user can do
  // --------------------

  /** The extension a store page or link is about, or an id as is. */
  idFrom(text) {
    text = String(text ?? "").trim();
    if (ID.test(text)) {
      return text;
    }
    let uri = URL.parse(text);
    if (uri?.protocol !== "https:" || !STORE_HOSTS.has(uri.hostname)) {
      return null;
    }
    return STORE_PATH.exec(uri.pathname)?.[1] ?? null;
  }

  has(id) {
    return id in this.#stored;
  }

  /** What is installed, for the UI; also while no host runs. */
  list() {
    return Object.entries(this.#stored)
      .map(([id, item]) => ({
        id,
        name: displayText(item.name) || id,
        version: displayText(item.version, 30),
        description: displayText(item.description, 200),
        icon: ICON.test(item.icon) ? item.icon : "",
        optionsUrl: this.#ownPage(id, item.optionsUrl) ? item.optionsUrl : "",
        enabled: !!item.enabled,
        private: !!item.private,
        needsApproval: !!item.needsApproval || !item.approved,
        isUpdate: !!item.approved,
        blocked: !!item.blocked,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id) {
    return this.list().find(item => item.id === id) ?? null;
  }

  /** [{id, reason}], reason as in ExtensionError. */
  get failures() {
    return [...this.#failures].map(([id, reason]) => ({ id, reason }));
  }

  dismissFailure(id) {
    if (this.#failures.delete(id)) {
      Services.obs.notifyObservers(null, EXTENSIONS_TOPIC, id);
    }
  }

  /**
   * Installs an extension from the Chrome Web Store and asks the user to
   * approve it. Only for something the user did in the browser's own UI.
   *
   * @param {string} id
   * @param {Window} win where to ask; a browser window
   * @returns {Promise<boolean>} whether the user agreed
   */
  install(id, win) {
    if (!ID.test(id)) {
      return Promise.reject(new ExtensionError("not-found"));
    }
    return this.#inTurn(async () => {
      if (this.has(id)) {
        return this.#approve(id, win);
      }
      this.#failures.delete(id);
      try {
        // Before anything reaches Google. Unanswered, so that no new host asks
        // for it, should this one go away.
        return await this.#withHost(async () => {
          this.#stored[id] = { enabled: true, private: false };
          this.#changed(id);
          let state = this.#hear(
            id,
            ({ type }) => type === "extension" || type === "extensionFailed",
            INSTALL_TIMEOUT_MS
          );
          state.catch(() => {}); // awaited below
          this.#pushPolicy();
          lazy.gZenEngineUI.sendToHost("extensionList");
          let message = await state;
          if (message.type === "extensionFailed") {
            throw new ExtensionError(FAILURES[message.reason] ?? "unknown");
          }
          return this.#ask(id, win);
        });
      } catch (e) {
        this.#forget(id);
        let reason = e.reason ?? "unknown";
        this.#failures.set(id, reason);
        Services.obs.notifyObservers(null, EXTENSIONS_TOPIC, id);
        throw e;
      }
    });
  }

  /** Asks again: about an update that wants more, or one never answered. */
  approve(id, win) {
    return this.#inTurn(() => this.#approve(id, win));
  }

  async #approve(id, win) {
    if (!this.has(id)) {
      return false;
    }
    return this.#withHost(async () => {
      if (!this.#stateOf(id)) {
        let state = this.#hear(
          id,
          m => m.type === "extension",
          INSTALL_TIMEOUT_MS
        );
        state.catch(() => {});
        lazy.gZenEngineUI.sendToHost("extensionList");
        await state;
      }
      return !this.#stateOf(id)?.needsApproval || this.#ask(id, win);
    });
  }

  async #ask(id, win) {
    // What the prompt shows is what gets approved, whatever arrives meanwhile.
    // The host compares it with what the installed version wants.
    let state = this.#stateOf(id);
    let permissions = state.permissions.map(String);
    let isUpdate = !!this.#stored[id].approved;
    let agreed = await lazy.gZenEngineExtensionsUI.prompt(win, {
      id,
      name: displayText(state.name) || id,
      permissions,
      warnings: state.warnings,
      isUpdate,
      isFirst: !Object.values(this.#stored).some(item => item.approved),
    });
    if (!this.has(id)) {
      return false;
    }
    if (agreed) {
      this.#stored[id].approved = permissions;
      this.#stored[id].enabled = true;
      this.#stored[id].needsApproval = false;
      this.#announced.delete(id);
      this.#pushPolicy();
      this.#changed(id);
    } else if (!isUpdate) {
      this.#forget(id); // Chromium deletes the package
    }
    return agreed;
  }

  setEnabled(id, enabled) {
    this.#set(id, "enabled", enabled);
  }

  setPrivate(id, allowed) {
    this.#set(id, "private", allowed);
  }

  #set(id, key, value) {
    if (this.has(id) && this.#stored[id][key] !== !!value) {
      this.#stored[id][key] = !!value;
      this.#pushPolicy();
      this.#changed(id);
    }
  }

  /**
   * Removes an extension and what it stored. In a container whose tabs aren't
   * open, Chromium does that the next time they are.
   */
  remove(id) {
    if (!this.has(id)) {
      return Promise.resolve();
    }
    let running = this.#on;
    this.#failures.delete(id);
    this.#forget(id); // a running host removes it now
    if (running || !this.enabled) {
      return Promise.resolve();
    }
    return this.#inTurn(() =>
      this.#withHost(async () => {
        let removed = this.#hear(
          id,
          m => m.type === "extensionRemoved",
          REMOVE_TIMEOUT_MS
        );
        lazy.gZenEngineUI.sendToHost("extensionList");
        await removed;
      })
    ).catch(e => {
      // Gone from the list; its files go when the host next starts.
      console.warn(`ZenEngineExtensions: removing ${id}`, e.reason ?? e);
    });
  }

  #forget(id) {
    delete this.#stored[id];
    this.#states.delete(id);
    this.#announced.delete(id);
    this.#pushPolicy();
    this.#changed(id);
  }

  #pushPolicy() {
    lazy.gZenEnginePrivacy.settingsChanged();
  }

  /** The default container's copy, else any. */
  #stateOf(id) {
    let states = this.#states.get(id);
    return states?.get(0) ?? states?.values().next().value ?? null;
  }

  // Messages from the host (see ZenEngineUI)
  // ----------------------------------------

  extension(_browser, message) {
    let { id, userContextId } = message;
    let item = this.#stored[id];
    if (!item) {
      return; // being removed
    }
    if (!this.#states.has(id)) {
      this.#states.set(id, new Map());
    }
    this.#states.get(id).set(userContextId, message);
    let state = this.#stateOf(id);
    let shown = {
      name: state.name,
      version: state.version,
      description: state.description,
      icon: state.icon,
      optionsUrl: state.optionsUrl,
      needsApproval: state.needsApproval,
      blocked: state.blockedByPolicy,
    };
    if (Object.keys(shown).some(key => item[key] !== shown[key])) {
      Object.assign(item, shown);
      this.#changed(id);
    }
    this.#tellWaiting(message);
    if (state.needsApproval && item.approved && item.enabled) {
      if (!this.#announced.has(id)) {
        this.#announced.add(id);
        lazy.gZenEngineExtensionsUI.announceUpdate(this.get(id));
      }
    }
  }

  extensionRemoved(_browser, message) {
    this.#states.get(message.id)?.delete(message.userContextId);
    this.#tellWaiting(message);
  }

  extensionFailed(_browser, message) {
    this.#tellWaiting(message);
  }

  extensionAction(browser, message) {
    if (!this.has(message.id)) {
      return;
    }
    let actions = this.#actions.get(browser);
    if (!actions) {
      this.#actions.set(browser, (actions = new Map()));
    }
    actions.set(message.id, message);
    lazy.gZenEngineExtensionsUI.buttonsChanged(browser);
  }

  extensionClicked(browser, message) {
    lazy.gZenEngineExtensionsUI.clicked(browser, message);
  }

  extensionPopupSize(browser, message) {
    lazy.gZenEngineExtensionsUI.popupSize(browser, message);
  }

  /**
   * The buttons for a tab: those that run in it, and those that wait for the
   * user (not in private windows, where they don't run either way).
   */
  buttonsFor(browser) {
    if (!this.#on || browser?.zenEngine !== "blink") {
      return [];
    }
    let actions = this.#actions.get(browser);
    return this.list()
      .filter(item => item.enabled && !item.blocked)
      .filter(
        item => !browser.isPrivate || (item.private && !item.needsApproval)
      )
      .map(item => ({ ...item, action: actions?.get(item.id) ?? null }))
      .filter(item => item.action || item.needsApproval);
  }

  // Tabs, as extensions see them
  // ----------------------------

  /** A Blink view was made in this window. */
  viewCreated(win) {
    if (!this.#on || !win.gBrowser) {
      return;
    }
    if (!this.#windows.has(win)) {
      this.#windows.add(win);
      for (let type of TAB_EVENTS) {
        win.addEventListener(type, () => this.#scheduleTabs(win));
      }
      win.addEventListener("activate", () => this.#sendFocus(win));
    }
    if (win === Services.focus.activeWindow) {
      this.#sendFocus(win);
    }
    this.#scheduleTabs(win);
  }

  #sendFocus(win) {
    if (this.#on) {
      lazy.gZenEngineUI.sendToHost("extensionWindow", {
        windowId: windowIdOf(win),
      });
    }
  }

  /** After the event: Zen sorts its tabs in listeners of its own. */
  #scheduleTabs(win) {
    if (!this.#on || this.#scheduled.has(win)) {
      return;
    }
    this.#scheduled.add(win);
    Services.tm.dispatchToMainThread(() => {
      this.#scheduled.delete(win);
      if (!win.closed) {
        this.#sendTabs(win);
      }
    });
  }

  #sendTabs(win) {
    let index = 0;
    let sendActive = null;
    for (let tab of win.gZenWorkspaces?.allStoredTabs ?? win.gBrowser.tabs) {
      let browser = tab.linkedBrowser;
      if (
        browser?.zenEngine !== "blink" ||
        !browser.engineView ||
        tab.closing
      ) {
        continue;
      }
      let body = {
        windowId: windowIdOf(win),
        index: index++,
        active: tab.selected,
        pinned: tab.pinned,
      };
      let text = JSON.stringify(body);
      let sent = this.#sentTabs.get(browser);
      if (sent?.view === browser.engineView && sent.text === text) {
        continue;
      }
      this.#sentTabs.set(browser, { view: browser.engineView, text });
      // The tab that is active now goes last, so there are never two.
      if (body.active) {
        sendActive = () => browser.sendUIMessage("extensionTab", body);
      } else {
        browser.sendUIMessage("extensionTab", body);
      }
    }
    sendActive?.();
  }

  #ownPage(id, url) {
    return String(url ?? "").startsWith(`chrome-extension://${id}/`);
  }

  /**
   * Whether the page in `browser` may have Gecko open this chrome-extension:
   * link. Chromium checks which pages of an extension a site may open, but not
   * for a tab that we open: to Chromium the user asked for that. So only the
   * extension itself may.
   */
  pageCanOpen(browser, url) {
    let id = /^chrome-extension:\/\/([a-p]{32})\//.exec(url)?.[1];
    return !!id && this.#ownPage(id, browser.currentURI?.spec);
  }

  /** Whether a Blink tab may show this chrome-extension: page. */
  canLoad(uri) {
    let id = /^chrome-extension:\/\/([a-p]{32})\//.exec(uri.spec)?.[1];
    return this.enabled && !!id && !!this.#stored[id]?.enabled;
  }

  extensionCreateTab(_browser, message) {
    let { request, id } = message;
    let browser = null;
    try {
      browser = this.#openTab(message);
    } catch (e) {
      console.error(e);
    }
    if (!browser?.sendUIMessage("extensionCreateTabReply", { request })) {
      console.warn(`Refused a tab for the extension ${id}`);
      lazy.gZenEngineUI.sendToHost("extensionCreateTabReply", { request });
    }
  }

  #openTab({ id, url, active, windowId, isPrivate, userContextId }) {
    let item = this.#stored[id];
    let uri = URL.parse(url);
    if (
      !item?.enabled ||
      !uri ||
      (isPrivate && !item.private) ||
      !(
        ["http:", "https:"].includes(uri.protocol) ||
        this.#ownPage(id, uri.href)
      )
    ) {
      return null;
    }
    // Never a private tab for a normal window's extension, nor the reverse.
    let win = [...Services.wm.getEnumerator("navigator:browser")].find(
      w => !w.closed && windowIdOf(w) === windowId
    );
    if (!win || isPrivateWindow(win) !== isPrivate) {
      win = lazy.BrowserWindowTracker.getTopWindow({ private: isPrivate });
    }
    if (!win) {
      return null;
    }
    return this.openPage(win, uri.href, {
      userContextId,
      inBackground: !active,
    });
  }

  /**
   * Opens a page for an extension, as any other page is opened.
   *
   * @returns {Element|null} its browser, if it is a Blink tab
   */
  openPage(win, url, { userContextId = 0, inBackground = false } = {}) {
    let options = {
      userContextId,
      inBackground,
      relatedToCurrent: true,
      triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
        userContextId,
      }),
    };
    let router = lazy.gZenEngineRouter;
    let isWeb = /^https?:/.test(url);
    let tab;
    if (
      isWeb &&
      (router.siteRuleEngine(Services.io.newURI(url)) === "gecko" ||
        !lazy.gZenEngineManager.isAvailable("blink", isPrivateWindow(win)))
    ) {
      tab = win.gBrowser.addTab(url, { ...options, skipRoute: true });
    } else {
      tab = router.openTab(win, url, "blink", options);
    }
    if (tab && !inBackground) {
      win.gBrowser.selectedTab = tab;
    }
    let browser = tab?.linkedBrowser;
    if (browser?.zenEngine !== "blink") {
      return null;
    }
    this.#sendTabs(win); // before the reply, so the extension sees a whole tab
    return browser;
  }

  extensionActivateTab(browser) {
    let tab = browser.engineTab;
    let win = browser.documentGlobal;
    if (tab && win.gBrowser.selectedTab !== tab) {
      if (win.gZenWorkspaces?.switchTabIfNeeded) {
        win.gZenWorkspaces.switchTabIfNeeded(tab);
      } else {
        win.gBrowser.selectedTab = tab;
      }
    }
  }

  extensionCloseTab(browser) {
    let tab = browser.engineTab;
    if (tab) {
      browser.documentGlobal.gBrowser.removeTab(tab, { animate: true });
    }
  }
}

export const gZenEngineExtensions = new nsZenEngineExtensions();
