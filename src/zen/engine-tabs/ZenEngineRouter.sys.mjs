/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Decides which engine a tab uses, and switches engines in place.
 *
 * Cost when unused: nothing imports this module until a routing rule exists
 * (Tabbrowser's hook checks the pref `zen.engines.routing.enabled` first) or
 * the tab context menu opens. The rules file is read at idle after the
 * module loads, never on the tab-opening path.
 *
 * Rules live in <profile>/zen-engine-routing.json: { id, match, engine },
 * where `match` is one of
 *   a glob     "https://*.qmk.fm/*"   (scheme may be "*": http or https)
 *   an origin  "https://example.com"
 *   a host     "qmk.fm"               (that host and its subdomains)
 *   a regex    "/^https:\/\/x\.com\//i"
 * The first matching rule wins.
 *
 * An engine tab is a normal tab whose <browser> was swapped for a
 * <zen-engine-browser>. Tabs open in Gecko without loading, and the swap
 * happens on TabOpen, so tabbrowser needs no engine-specific creation code.
 */

import { JSONFile } from "resource://gre/modules/JSONFile.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  GECKO: "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  KNOWN_ENGINES: "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  ENGINE_TAB_VALUE: "resource:///modules/zen/enginetabs/ZenEngineHistory.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  SessionStore: "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  TabStateCache:
    "moz-src:///browser/components/sessionstore/TabStateCache.sys.mjs",
  historyFromTabData:
    "resource:///modules/zen/enginetabs/ZenEngineHistory.sys.mjs",
  gZenEngineDrm: "resource:///modules/zen/enginetabs/ZenEngineDrm.sys.mjs", // dhyana
  UrlbarProviderOpenTabs:
    "moz-src:///browser/components/urlbar/UrlbarProviderOpenTabs.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

const RULES_FILENAME = "zen-engine-routing.json";
const ROUTING_PREF = "zen.engines.routing.enabled";
const BADGE_PREF = "zen.engines.show-tab-badge";
const ELEMENT_MODULE =
  "resource:///modules/zen/enginetabs/ZenEngineBrowser.mjs";
const STYLESHEET = "resource:///modules/zen/enginetabs/zen-engine-tabs.css";
const MENU_ID = "context_zenReopenInEngine";
const ALWAYS_ID = "context_zenAlwaysOpenInEngine";
const ROUTABLE_SCHEMES = new Set(["http", "https"]);

/**
 * Compiles a rule's `match` into a predicate over nsIURI, or null when it
 * can't be parsed.
 *
 * @param {string} match
 * @returns {((uri: nsIURI) => boolean)|null}
 */
export function compileMatch(match) {
  if (typeof match !== "string" || !match.trim()) {
    return null;
  }
  match = match.trim();

  // Regex: /source/flags
  let regex = /^\/(.+)\/([a-z]*)$/.exec(match);
  if (regex) {
    try {
      let re = new RegExp(regex[1], regex[2]);
      return uri => re.test(uri.spec);
    } catch (e) {
      return null;
    }
  }

  // Bare host: that host and its subdomains, any path, http or https.
  if (!match.includes("://")) {
    let host = match.replace(/^\*\./, "").replace(/\/.*$/, "").toLowerCase();
    if (!host) {
      return null;
    }
    return uri => hostMatches(uri, host, true);
  }

  let parts = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(match);
  if (!parts) {
    return null;
  }
  let [, scheme, hostPattern, path] = parts;
  scheme = scheme.toLowerCase();
  hostPattern = hostPattern.toLowerCase();

  // An origin (no path, no wildcard) matches every page on that origin.
  let isOrigin = !path && !hostPattern.includes("*") && scheme !== "*";
  let pathRe = null;
  if (!isOrigin) {
    let source = (path || "/*")
      .split("*")
      .map(s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    pathRe = new RegExp(`^${source}$`);
  }

  return uri => {
    if (scheme === "*" ? !ROUTABLE_SCHEMES.has(uri.scheme) : uri.scheme !== scheme) {
      return false;
    }
    if (isOrigin) {
      return uri.prePath.toLowerCase() === `${scheme}://${hostPattern}`;
    }
    let [host, port] = hostPattern.split(":");
    if (port && String(uri.port) !== port) {
      return false;
    }
    if (host !== "*") {
      let subdomains = host.startsWith("*.");
      if (!hostMatches(uri, subdomains ? host.slice(2) : host, subdomains)) {
        return false;
      }
    }
    return pathRe.test(uri.pathQueryRef);
  };
}

function hostMatches(uri, host, allowSubdomains) {
  let uriHost;
  try {
    uriHost = uri.asciiHost.toLowerCase();
  } catch (e) {
    return false;
  }
  return uriHost === host || (allowSubdomains && uriHost.endsWith(`.${host}`));
}

/** dhyana: true if a rule that matches `uri` would match any other host too. */
function matchesAnyHost(matcher, uri) {
  try {
    return matcher(uri.mutate().setHost("zen-any-host.invalid").finalize());
  } catch (e) {
    return false;
  }
}

function toURI(spec) {
  try {
    return Services.io.newURI(spec);
  } catch (e) {
    return null;
  }
}

class nsZenEngineRouter {
  #file = null;
  #loadPromise = null;
  #compiled = new Map();
  #windows = new WeakSet();
  /** @type {WeakMap<Window, {engine: string, url: string}>} */
  #pendingTabs = new WeakMap();
  /** Window -> the engine picked for its next tab */
  #nextEngines = new Map();

  /** Counters for tests: work the router did on the tab-opening path. */
  stats = { hookCalls: 0, routedTabs: 0 };

  constructor() {
    // Read the rules in the background, once; never on the tab path.
    ChromeUtils.idleDispatch(() => this.#load());
  }

  #load() {
    if (!this.#loadPromise) {
      this.#file = new JSONFile({
        path: PathUtils.join(PathUtils.profileDir, RULES_FILENAME),
        dataPostProcessor: data => {
          if (!data || typeof data !== "object") {
            data = {};
          }
          if (!Array.isArray(data.rules)) {
            data.rules = [];
          }
          data.version = 1;
          return data;
        },
      });
      this.#loadPromise = this.#file.load().then(
        () => this.#updateRoutingPref(),
        e => console.error(e)
      );
    }
    return this.#loadPromise;
  }

  /** Resolves once the rules file has been read. */
  get ready() {
    return this.#load();
  }

  get #rules() {
    return this.#file?.dataReady ? this.#file.data.rules : null;
  }

  #requireRules() {
    let rules = this.#rules;
    if (!rules) {
      throw new Error("Engine rules aren't loaded yet; await ready first");
    }
    return rules;
  }

  // The pref is what lets Tabbrowser skip this module entirely.
  #updateRoutingPref() {
    if (this.#rules?.length || this.#nextEngines.size) {
      Services.prefs.setBoolPref(ROUTING_PREF, true);
    } else if (!this.#rules) {
      // Not read yet; this runs again then.
    } else {
      Services.prefs.clearUserPref(ROUTING_PREF);
    }
  }

  #changed() {
    this.#compiled.clear();
    this.#updateRoutingPref();
    this.#file.saveSoon();
  }

  /** Writes pending rule changes to disk now. */
  async flush() {
    await this.#load();
    await this.#file._save();
  }

  getRules() {
    return this.#requireRules().map(rule => ({ ...rule }));
  }

  /**
   * @param {object} rule
   * @param {string} rule.match
   * @param {string} rule.engine
   * @returns {object} the stored rule, with its id
   */
  addRule({ match, engine }) {
    if (!lazy.gZenEngineManager.isKnown(engine)) {
      throw new Error(`Unknown engine "${engine}"`);
    }
    if (!compileMatch(match)) {
      throw new Error(`Can't parse engine rule "${match}"`);
    }
    let rule = { id: Services.uuid.generateUUID().toString(), match, engine };
    this.#requireRules().push(rule);
    this.#changed();
    return { ...rule };
  }

  updateRule(rule) {
    let stored = this.#requireRules().find(r => r.id === rule.id);
    if (!stored) {
      throw new Error(`No engine rule with id ${rule.id}`);
    }
    if (rule.engine !== undefined) {
      if (!lazy.gZenEngineManager.isKnown(rule.engine)) {
        throw new Error(`Unknown engine "${rule.engine}"`);
      }
      stored.engine = rule.engine;
    }
    if (rule.match !== undefined) {
      if (!compileMatch(rule.match)) {
        throw new Error(`Can't parse engine rule "${rule.match}"`);
      }
      stored.match = rule.match;
    }
    this.#changed();
    return { ...stored };
  }

  removeRule(id) {
    let rules = this.#requireRules();
    let index = rules.findIndex(r => r.id === id);
    if (index !== -1) {
      rules.splice(index, 1);
      this.#changed();
    }
  }

  clearRules() {
    this.#requireRules().length = 0;
    this.#changed();
  }

  #ruleFor(uri) {
    for (let rule of this.#rules || []) {
      let matcher = this.#compiled.get(rule.match);
      if (matcher === undefined) {
        matcher = compileMatch(rule.match);
        this.#compiled.set(rule.match, matcher);
      }
      if (matcher?.(uri)) {
        // dhyana: a site that needs DRM stays in Gecko under a catch-all rule.
        if (
          lazy.gZenEngineDrm.isListed(uri, rule.engine) &&
          matchesAnyHost(matcher, uri)
        ) {
          continue;
        }
        return rule;
      }
    }
    return null;
  }

  /** dhyana: the engine of the first rule about this site, catch-all rules
   * left out; null if there is none. */
  siteRuleEngine(uri) {
    for (let rule of this.#rules || []) {
      let matcher = this.#compiled.get(rule.match) ?? compileMatch(rule.match);
      if (matcher?.(uri) && !matchesAnyHost(matcher, uri)) {
        return rule.engine;
      }
    }
    return null;
  }

  /**
   * The engine the rules pick for a URL, or null if no rule matches (or the
   * rules aren't loaded yet).
   *
   * @param {string|nsIURI} uriOrString
   */
  engineForURI(uriOrString) {
    let uri = typeof uriOrString === "string" ? toURI(uriOrString) : uriOrString;
    if (!uri || !ROUTABLE_SCHEMES.has(uri.scheme)) {
      return null;
    }
    return this.#ruleFor(uri)?.engine ?? null;
  }

  /**
   * The user picked an engine for the next tab opened in a window: it goes
   * before the rules, once. Null takes it back.
   *
   * @param {Window} win
   * @param {string|null} engine
   */
  setNextTabEngine(win, engine) {
    if (engine) {
      this.#nextEngines.set(win, engine);
    } else {
      this.#nextEngines.delete(win);
    }
    this.#updateRoutingPref();
  }

  /**
   * Tabbrowser.addTab calls this right after space routing, only while
   * rules or an engine for the next tab exist. Returning true makes addTab skip the Gecko load; the tab is
   * switched to the engine when it fires TabOpen.
   */
  onBeforeAddTab(uriString, options, win) {
    this.stats.hookCalls++;
    let { skipRoute, createLazyBrowser, insertTab = true, _forZenEmptyTab } =
      options || {};
    if (skipRoute || createLazyBrowser || !insertTab || _forZenEmptyTab) {
      return false;
    }
    let engine = this.engineForURI(uriString);
    if (
      this.#nextEngines.has(win) &&
      ROUTABLE_SCHEMES.has(toURI(uriString)?.scheme)
    ) {
      engine = this.#nextEngines.get(win);
      this.setNextTabEngine(win, null);
    }
    if (!engine || engine === lazy.GECKO) {
      return false;
    }
    if (!this.#available(engine, win)) {
      let reason = this.#blockReason(engine, win);
      if (reason) {
        let tabs = [];
        win.addEventListener("TabOpen", event => tabs.push(event.target), {
          once: true,
          capture: true,
        });
        lazy.gZenEnginePrivacy.explain(win, reason, () => tabs, uriString);
      }
      return false;
    }
    this.#pendingTabs.set(win, { engine, url: uriString });
    win.addEventListener(
      "TabOpen",
      event => {
        let pending = this.#pendingTabs.get(win);
        this.#pendingTabs.delete(win);
        if (pending) {
          this.stats.routedTabs++;
          this.#switchTab(event.target, pending.engine, pending.url);
        }
      },
      { once: true, capture: true }
    );
    return true;
  }

  #available(engine, win) {
    return lazy.gZenEngineManager.isAvailable(
      engine,
      lazy.PrivateBrowsingUtils.isWindowPrivate(win)
    );
  }

  #blockReason(engine, win) {
    return lazy.gZenEngineManager.blockReason(
      engine,
      lazy.PrivateBrowsingUtils.isWindowPrivate(win)
    );
  }

  /**
   * Opens a new tab in an engine, e.g. for a popup from an engine tab.
   *
   * @param {Window} win
   * @param {string} url
   * @param {string} engine
   * @param {object} options passed to gBrowser.addTab
   */
  openTab(win, url, engine, options = {}) {
    // dhyana: DRM sites open in Gecko.
    let uri = toURI(url);
    if (uri && lazy.gZenEngineDrm.needsGecko(uri, engine)) {
      return win.gBrowser.addTab(url, {
        triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
          userContextId: options.userContextId || 0,
        }),
        ...options,
        skipRoute: true,
      });
    }
    let tab = win.gBrowser.addTab(url, {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      ...options,
      skipLoad: true,
      skipRoute: true,
    });
    if (tab) {
      this.#switchTab(tab, engine, url);
    }
    return tab;
  }

  /** The engine a tab currently uses. */
  engineOfTab(tab) {
    return tab?.linkedBrowser?.zenEngine || lazy.GECKO;
  }

  /**
   * Reloads a tab's page in another engine, in the same tab element, so its
   * position, space, folder, pin and essential state stay as they are. Page
   * state (scripts, forms, scroll position) is lost.
   *
   * @param {Element} tab
   * @param {string} engine
   * @param {object} [options] dhyana
   * @param {string} [options.url] load this instead of the current page
   * @param {boolean} [options.automatic] not the user's doing
   * @returns {Element|null} the tab's new browser, or null if nothing changed
   */
  reopenIn(tab, engine, { url: newURL, automatic = false } = {}) {
    if (!this.#available(engine, tab.documentGlobal)) {
      throw new Error(`Engine "${engine}" is not available`);
    }
    if (this.engineOfTab(tab) === engine) {
      return null;
    }
    tab.documentGlobal.gBrowser.insertBrowser(tab);
    let url = newURL || tab.linkedBrowser.currentURI?.spec || "about:blank";
    if (!automatic) {
      lazy.gZenEngineDrm.noteUserChoice(tab, toURI(url), engine); // dhyana
    }
    let history = this.#historyOf(tab.linkedBrowser, url);
    if (newURL && history.entries[history.index]?.url !== newURL) {
      // A navigation: it goes after the current entry and drops what follows.
      let entries = history.entries.slice(0, history.index + 1);
      entries.push({ url: newURL, title: "" });
      history = { entries, index: entries.length - 1 };
    }
    return this.#switchTab(tab, engine, url, history);
  }

  /**
   * dhyana: reopens the tab's page in the other engine, and offers to always
   * do so for the site. If that engine can't open it now, says why.
   *
   * @param {Element} tab
   * @returns {boolean} Whether the tab has changed its engine.
   */
  switchEngine(tab) {
    let win = tab?.documentGlobal;
    let uri = tab?.linkedBrowser?.currentURI;
    if (!uri || !ROUTABLE_SCHEMES.has(uri.scheme)) {
      return false;
    }
    let engine =
      this.engineOfTab(tab) === lazy.GECKO
        ? lazy.KNOWN_ENGINES.find(
            known => known !== lazy.GECKO && this.#available(known, win)
          ) || "blink"
        : lazy.GECKO;
    let reason = this.#blockReason(engine, win);
    if (reason) {
      lazy.gZenEnginePrivacy.explain(win, reason, () => [tab]);
      return false;
    }
    if (!this.#available(engine, win) || !this.reopenIn(tab, engine)) {
      return false;
    }
    const TOAST = `zen-engine-switched-to-${engine === lazy.GECKO ? "gecko" : "blink"}`;
    win.MozXULElement.insertFTLIfNeeded("browser/zen-engine-tabs.ftl");
    // Not in private windows: the rule would keep the site's name.
    let canKeep =
      this.#rules &&
      uri.asciiHost &&
      !lazy.PrivateBrowsingUtils.isWindowPrivate(win) &&
      this.siteDefault(uri) !== engine;
    win.gZenUIManager?.showToast(TOAST, {
      l10nArgs: {},
      timeout: canKeep ? 6000 : 2000,
      ...(canKeep && {
        button: {
          id: "zen-engine-always-button",
          l10nId: "zen-engine-always-button",
          command: () => {
            this.setSiteDefault(uri, engine);
            win.gZenUIManager.hideToast(TOAST);
          },
        },
      }),
    });
    return true;
  }

  /** A browser's history as { entries: [{url, title}], index }. */
  #historyOf(browser, url) {
    let history = browser.zenEngine
      ? browser.engineHistory
      : lazy.historyFromTabData(
          lazy.TabStateCache.get(browser.permanentKey)?.history
        );
    if (!history.entries.length && url && url !== "about:blank") {
      history = { entries: [{ url, title: "" }], index: 0 };
    }
    return history;
  }

  /**
   * Tabbrowser.discardBrowser calls this for engine tabs, after its own
   * checks. The tab keeps its browser and panel; only the engine view is
   * closed, and it comes back when the tab is shown. (A lazy tab would have
   * to swap browsers in the middle of a tab switch.)
   */
  discardTab(tab, { renderDiscarded = false, skipOnClose = false } = {}) {
    let browser = tab.linkedBrowser;
    if (!browser.zenUnload?.()) {
      return false;
    }
    let win = tab.documentGlobal;
    let attrs = ["busy", "progress", "soundplaying"].filter(a => tab.hasAttribute(a));
    for (let attr of attrs) {
      tab.removeAttribute(attr);
    }
    tab.setAttribute("pending", "true");
    tab.toggleAttribute("discarded", renderDiscarded);
    tab.toggleAttribute("discarded-skip-on-close", skipOnClose);
    win.gBrowser._tabAttrModified(tab, ["pending", ...attrs]);
    tab.dispatchEvent(new win.CustomEvent("TabBrowserDiscarded", { bubbles: true }));
    return true;
  }

  /**
   * SessionStore's #restoreTab calls this for a tab saved as an engine tab
   * (custom tab value "zen-engine"), once the tab has a browser. The tab gets
   * an engine browser with the saved history, but no view: the engine starts
   * when the tab is shown. Returns false to let session store restore the
   * tab in Gecko, e.g. when the engine isn't available.
   */
  restoreTab(tab, tabData) {
    let engine = tabData?.extData?.[lazy.ENGINE_TAB_VALUE];
    if (
      !engine ||
      engine === lazy.GECKO ||
      !this.#available(engine, tab.documentGlobal)
    ) {
      return false;
    }
    let { entries, index } = lazy.historyFromTabData(tabData);
    if (!entries.length) {
      return false;
    }
    let current = toURI(entries[index]?.url);
    if (current && lazy.gZenEngineDrm.needsGecko(current, engine)) {
      // It is a Gecko tab from now on, also after the next restart.
      try {
        lazy.SessionStore.deleteCustomTabValue(tab, lazy.ENGINE_TAB_VALUE);
      } catch (e) {}
      return false;
    }
    let win = tab.documentGlobal;
    let browser = this.#createEngineBrowser(win, engine, tab.userContextId);
    browser.zenRestoreHistory(entries, index, { whenShown: true });
    this.#swapBrowser(tab, browser);
    // SessionStore restores attributes, pin and space after this returns.
    Promise.resolve().then(() => {
      if (!tab.isConnected) {
        return;
      }
      if (tab.linkedBrowser == browser) {
        win.gBrowser.setTabTitle(tab);
      }
      for (let type of ["SSTabRestoring", "SSTabRestored"]) {
        let event = win.document.createEvent("Events");
        event.initEvent(type, true, false);
        tab.dispatchEvent(event);
      }
    });
    return true;
  }

  #switchTab(tab, engine, url, history = null) {
    let win = tab.documentGlobal;
    let newBrowser =
      engine === lazy.GECKO
        ? this.#createGeckoBrowser(win, url, tab.userContextId)
        : this.#createEngineBrowser(win, engine, tab.userContextId);
    if (engine === lazy.GECKO) {
      // No longer an engine tab for session restore.
      try {
        lazy.SessionStore.deleteCustomTabValue(tab, lazy.ENGINE_TAB_VALUE);
      } catch (e) {}
    } else if (history?.entries.length) {
      // The new engine gets the history; it loads the current entry, also in a
      // background tab.
      newBrowser.zenRestoreHistory(history.entries, history.index);
      url = null;
    }
    this.#swapBrowser(tab, newBrowser);
    if (url && url !== "about:blank") {
      newBrowser.fixupAndLoadURIString(url, {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_NONE,
      });
    }
    tab.dispatchEvent(
      new win.CustomEvent("ZenEngineChanged", { bubbles: true, detail: { engine } })
    );
    return newBrowser;
  }

  #createEngineBrowser(win, engine, userContextId) {
    this.#initWindow(win);
    let browser = win.document.createXULElement("zen-engine-browser");
    browser.setAttribute("engine", engine);
    if (userContextId) {
      browser.setAttribute("usercontextid", userContextId);
    }
    return browser;
  }

  #createGeckoBrowser(win, url, userContextId) {
    let remoteType = ChromeUtils.predictRemoteTypeForURI(url, {
      window: win,
      userContextId,
    });
    // createBrowser wraps the browser in a stack; the swap moves it out.
    return win.gBrowser.createBrowser({
      remoteType,
      userContextId,
      uriIsAboutBlank: false,
      skipLoad: true,
    });
  }

  /**
   * Puts newBrowser where the tab's browser is (same stack and panel),
   * moves the tab's progress listener over and keeps its session key.
   */
  #swapBrowser(tab, newBrowser) {
    let win = tab.documentGlobal;
    let gBrowser = win.gBrowser;
    let oldBrowser = tab.linkedBrowser;
    let notifyAll = Ci.nsIWebProgress.NOTIFY_ALL;

    let filter = gBrowser.zenGetTabProgressFilter(tab);
    let listener = gBrowser.zenGetTabProgressListener(tab);
    if (filter) {
      oldBrowser.webProgress.removeProgressListener(filter);
      filter.removeProgressListener(listener);
    }
    if (listener) {
      // Only engine browsers have the listener attached directly.
      if (oldBrowser.zenEngine) {
        oldBrowser.webProgress.removeProgressListener(listener);
      }
      listener.destroy();
    }

    if (oldBrowser.registeredOpenURI) {
      lazy.UrlbarProviderOpenTabs.unregisterOpenTab(
        oldBrowser.registeredOpenURI.spec,
        oldBrowser.getAttribute("usercontextid") || 0,
        tab.group?.id,
        lazy.PrivateBrowsingUtils.isWindowPrivate(win)
      );
      delete oldBrowser.registeredOpenURI;
    }

    newBrowser.permanentKey = oldBrowser.permanentKey;
    newBrowser.droppedLinkHandler = oldBrowser.droppedLinkHandler;
    let wasPrimary = oldBrowser.hasAttribute("primary");
    oldBrowser.destroy();
    // Before the new browser connects, so it can find its tab.
    gBrowser.zenSetTabBrowser(tab, newBrowser);
    oldBrowser.replaceWith(newBrowser);
    newBrowser.toggleAttribute("primary", wasPrimary);

    let newListener = new gBrowser.zenTabProgressListener(tab, newBrowser, true, false);
    gBrowser.zenSetTabProgressListener(tab, newListener);
    if (newBrowser.zenEngine) {
      // nsIWebProgress is a builtin interface, so the engine browser's JS
      // web progress can't go through the native status filter. Tabbrowser's
      // listener is JS too, and takes the notifications directly.
      newBrowser.webProgress.addProgressListener(newListener, notifyAll);
      filter?.addProgressListener(newListener, notifyAll);
    } else if (filter) {
      filter.addProgressListener(newListener, notifyAll);
      newBrowser.webProgress.addProgressListener(filter, notifyAll);
    }
    if (newBrowser.browsingContext) {
      newBrowser.browsingContext.isAppTab = tab.pinned;
      newBrowser.browsingContext.hasSiblings = gBrowser.tabs.length > 1;
    }
    newBrowser.docShellIsActive = tab.selected;
    if (gBrowser.isFindBarInitialized(tab)) {
      gBrowser.getCachedFindBar(tab).browser = newBrowser;
    }

    let engine = newBrowser.zenEngine;
    tab.toggleAttribute("zen-engine", !!engine);
    if (engine) {
      tab.setAttribute("zen-engine", engine);
    }
    tab.toggleAttribute(
      "zen-engine-badge",
      !!engine && Services.prefs.getBoolPref(BADGE_PREF, true)
    );

    let event = win.document.createEvent("Events");
    event.initEvent("TabRemotenessChange", true, false);
    tab.dispatchEvent(event);
  }

  // Per-window setup, done on first use
  // -----------------------------------

  #initWindow(win) {
    if (this.#windows.has(win)) {
      return;
    }
    this.#windows.add(win);
    if (!win.customElements.get("zen-engine-browser")) {
      win.ChromeUtils.importESModule(ELEMENT_MODULE, { global: "current" });
    }
    try {
      win.windowUtils.loadSheetUsingURIString(
        STYLESHEET,
        win.windowUtils.AUTHOR_SHEET
      );
    } catch (e) {
      // Optional: only the badge and placeholder cosmetics live there.
    }
  }

  // Tab context menu
  // ----------------

  /**
   * Called by TabContextMenu.updateContextMenu each time the menu opens.
   * The menu items are created the first time.
   */
  updateTabContextMenu(win, tab) {
    let doc = win.document;
    let menu = doc.getElementById(MENU_ID) || this.#createMenu(win);
    let always = doc.getElementById(ALWAYS_ID);
    let available = lazy.gZenEngineManager.availableEnginesFor(
      lazy.PrivateBrowsingUtils.isWindowPrivate(win)
    );
    let multiselected = win.TabContextMenu?.multiselected;
    let reasons = new Map(
      lazy.KNOWN_ENGINES.map(engine => [engine, this.#blockReason(engine, win)])
    );
    let choices = lazy.KNOWN_ENGINES.filter(
      engine => available.includes(engine) || reasons.get(engine)
    );
    let hidden = !tab || multiselected || choices.length < 2;
    menu.hidden = hidden;
    always.hidden = true;
    if (hidden) {
      return;
    }
    let current = this.engineOfTab(tab);
    for (let item of menu.menupopup.children) {
      let engine = item.dataset.engine;
      let reason = reasons.get(engine);
      item.hidden = !choices.includes(engine);
      // Stays in the menu with the reason next to its name: turned off, or
      // asking first if the user may allow it.
      if (reason) {
        win.MozXULElement.insertFTLIfNeeded("browser/zen-engine-tabs.ftl");
        doc.l10n.setAttributes(item, `zen-engine-blink-blocked-menu-${reason}`);
      } else {
        item.removeAttribute("data-l10n-id");
        item.setAttribute("label", lazy.gZenEngineManager.displayName(engine));
      }
      item.toggleAttribute("checked", engine === current);
      item.disabled =
        engine === current ||
        (!!reason && !lazy.gZenEnginePrivacy.canAllow(reason));
    }

    // "Always open <host> in <engine>": offered when the rules would open
    // this site in another engine than the one it is in now.
    // Not in private windows: the rule would keep the site's name.
    let uri = tab.linkedBrowser.currentURI;
    if (
      uri &&
      ROUTABLE_SCHEMES.has(uri.scheme) &&
      this.#rules &&
      !lazy.PrivateBrowsingUtils.isWindowPrivate(win)
    ) {
      let ruled = this.engineForURI(uri) || lazy.GECKO;
      if (ruled !== current) {
        always.hidden = false;
        always.setAttribute(
          "label",
          `Always open ${uri.host} in ${lazy.gZenEngineManager.displayName(current)}`
        );
      }
    }
  }

  /** Makes future visits to the tab's site open in the tab's engine. */
  alwaysOpenSiteIn(uri, engine) {
    let rules = this.#requireRules();
    // Drop rules that would send this site elsewhere, then add a host rule
    // unless Gecko is what's wanted (Gecko needs no rule).
    for (let i = rules.length - 1; i >= 0; i--) {
      if (compileMatch(rules[i].match)?.(uri) && rules[i].engine !== engine) {
        rules.splice(i, 1);
      }
    }
    this.#changed();
    if (engine !== lazy.GECKO && this.engineForURI(uri) !== engine) {
      this.addRule({ match: uri.host, engine });
    }
  }

  /**
   * dhyana: makes `engine` the default for the host of `uri`, by a rule for
   * that host in front of the others, which stay as they are (alwaysOpenSiteIn
   * drops them, a catch-all rule too). No rule if the others say so anyway.
   */
  setSiteDefault(uri, engine) {
    if (!lazy.gZenEngineManager.isKnown(engine) || !uri.asciiHost) {
      return;
    }
    let rules = this.#requireRules();
    let match = uri.asciiHost.toLowerCase();
    let others = rules.filter(rule => rule.match.toLowerCase() !== match);
    rules.splice(0, rules.length, ...others);
    this.#changed();
    if ((this.engineForURI(uri) ?? lazy.GECKO) !== engine) {
      rules.unshift(this.addRule({ match, engine }));
      rules.pop();
      this.#changed();
    }
  }

  /** dhyana: the engine the rules give a site. */
  siteDefault(uri) {
    return this.engineForURI(uri) ?? lazy.GECKO;
  }

  #createMenu(win) {
    let doc = win.document;
    let tabMenu = doc.getElementById("tabContextMenu");
    let menu = doc.createXULElement("menu");
    menu.id = MENU_ID;
    menu.setAttribute("label", "Reopen in");
    let popup = doc.createXULElement("menupopup");
    for (let engine of lazy.KNOWN_ENGINES) {
      let item = doc.createXULElement("menuitem");
      item.setAttribute("type", "radio");
      item.setAttribute("label", lazy.gZenEngineManager.displayName(engine));
      item.dataset.engine = engine;
      popup.appendChild(item);
    }
    menu.appendChild(popup);
    popup.addEventListener("command", event => {
      let engine = event.target.dataset?.engine;
      let tab = win.TabContextMenu?.contextTab;
      if (engine && tab) {
        try {
          let reason = this.#blockReason(engine, win);
          if (reason) {
            lazy.gZenEnginePrivacy.explain(win, reason, () => [tab]);
          } else {
            this.reopenIn(tab, engine);
          }
        } catch (e) {
          console.error(e);
        }
      }
    });

    let always = doc.createXULElement("menuitem");
    always.id = ALWAYS_ID;
    always.hidden = true;
    always.addEventListener("command", () => {
      let tab = win.TabContextMenu?.contextTab;
      if (tab) {
        this.alwaysOpenSiteIn(tab.linkedBrowser.currentURI, this.engineOfTab(tab));
      }
    });

    let anchor =
      doc.getElementById("context_reopenInContainer") ||
      doc.getElementById("context_duplicateTab");
    if (anchor?.parentNode === tabMenu) {
      anchor.after(menu, always);
    } else {
      tabMenu.append(menu, always);
    }
    return menu;
  }
}

export const gZenEngineRouter = new nsZenEngineRouter();
