/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Keeps Blink tabs as private and as safe as Zen's own tabs:
 *
 * - passes Zen's settings (proxy, DNS over HTTPS, cookies, HTTPS-only, Global
 *   Privacy Control, WebRTC) to the Blink host, before it starts and whenever
 *   they change;
 * - says when a setting can't be passed on. Blink is unavailable then, and
 *   open Blink tabs move to Gecko;
 * - checks each navigation against Zen's Safe Browsing lists;
 * - knows how each page was really loaded, for the padlock.
 *
 * Clearing data is in ZenEngineData.sys.mjs. The messages are described in
 * src/zen/engines/backends/cef/HOST_PROTOCOL.md, "Privacy".
 *
 * Loaded by ZenEngineManager when Blink is built in and something asks for it.
 * The observers only exist while the engine is initialized.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  gZenEngineData: "resource:///modules/zen/enginetabs/ZenEngineData.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

// DHANYA_MSG_* (DhanyaHostProtocol.h)
const CLEAR_DATA = 0x201;
const NAVIGATION_VERDICT = 0x202;
const CHECK_NAVIGATION = 0x210;
const CLEAR_DATA_DONE = 0x211;
const SECURITY_STATE = 0x212;

// DHANYA_SECURITY_*
const SECURITY_HTTPS = 1;
const SECURITY_CERT_ERROR = 2;
const SECURITY_MIXED = 4;

// Blink can't block trackers yet. On: allow it anyway where Zen would block
// them (private windows, and all windows with strict tracking protection).
const ALLOW_TRACKERS_PREF = "zen.engines.blink.allow-unblocked-trackers";

const PROXY_FILTER_MODULE = "resource://gre/modules/ProxyChannelFilter.sys.mjs";
const PROXY_FILTERS_TOPIC = "zen-proxy-filters-changed";
const TOPICS = [
  "network:trr-mode-changed",
  "network:trr-uri-changed",
  PROXY_FILTERS_TOPIC,
];
const PREFS = [
  ALLOW_TRACKERS_PREF,
  "browser.safebrowsing.malware.enabled",
  "browser.safebrowsing.phishing.enabled",
  "dom.security.https_only_mode",
  "javascript.enabled",
  "media.peerconnection.",
  "network.cookie.cookieBehavior",
  "network.proxy.",
  "privacy.donottrackheader.enabled",
  "privacy.globalprivacycontrol.",
  "privacy.resistFingerprinting",
  "privacy.trackingprotection.enabled",
];

// For a host that only clears data: every request goes to a proxy that isn't
// there (port 9, "discard"), so Chromium's own background requests fail too.
const OFFLINE_POLICY = [
  "proxy.mode=fixed_servers",
  "proxy.server=127.0.0.1:9",
  "proxy.bypass=<-loopback>",
  "doh.mode=off",
  "cookies=1",
  "webrtc=disable_non_proxied_udp",
].join("\n");

const FTL = "browser/zen-engine-tabs.ftl";

const CLEAR_TIMEOUT_MS = 15000;

const BLOCKED = new Set([
  Cr.NS_ERROR_MALWARE_URI,
  Cr.NS_ERROR_PHISHING_URI,
  Cr.NS_ERROR_UNWANTED_URI,
  Cr.NS_ERROR_HARMFUL_URI,
]);

const bool = (pref, fallback = false) =>
  Services.prefs.getBoolPref(pref, fallback);
const int = (pref, fallback = 0) => Services.prefs.getIntPref(pref, fallback);
const string = pref => Services.prefs.getStringPref(pref, "").trim();

/** Extensions' proxy.onRequest listeners. The count is our marked line there. */
function activeProxyFilters() {
  return Cu.isESModuleLoaded(PROXY_FILTER_MODULE)
    ? ChromeUtils.importESModule(PROXY_FILTER_MODULE).ProxyChannelFilter
        .zenActiveCount
    : 0;
}

const proxyPart = policy =>
  policy
    .split("\n")
    .filter(line => line.startsWith("proxy."))
    .join("\n");

/** One proxy server for Chromium, e.g. "socks5://127.0.0.1:9050", or "". */
function proxyServer(kind, scheme) {
  let host = string(`network.proxy.${kind}`);
  let port = int(`network.proxy.${kind}_port`);
  if (!host || !port) {
    return "";
  }
  if (host.includes(":") && !host.startsWith("[")) {
    host = `[${host}]`;
  }
  return `${scheme}://${host}:${port}`;
}

/**
 * Zen's proxy settings for Chromium, or null when it has no equivalent.
 *
 * @returns {{mode: string, server?: string, bypass?: string, pac?: string}|null}
 */
function proxyPolicy() {
  const PPS = Ci.nsIProtocolProxyService;
  switch (int("network.proxy.type", PPS.PROXYCONFIG_SYSTEM)) {
    case PPS.PROXYCONFIG_DIRECT:
      return { mode: "direct" };
    case PPS.PROXYCONFIG_SYSTEM:
      return { mode: "system" };
    case PPS.PROXYCONFIG_WPAD:
      return { mode: "auto_detect" };
    case PPS.PROXYCONFIG_PAC: {
      let pac = string("network.proxy.autoconfig_url");
      // Chromium doesn't load PAC files from file:.
      return /^(https?|data):[^\n]+$/.test(pac)
        ? { mode: "pac_script", pac }
        : null;
    }
    case PPS.PROXYCONFIG_MANUAL:
      break;
    default:
      return null;
  }

  let socksHost = string("network.proxy.socks");
  if (socksHost.includes("/")) {
    return null; // a Unix socket
  }
  let v4 = int("network.proxy.socks_version", 5) === 4;
  if (socksHost && v4 && bool("network.proxy.socks_remote_dns")) {
    return null; // Chromium looks names up locally with SOCKS 4
  }
  let servers = [
    ["http", proxyServer("http", "http")],
    ["https", proxyServer("ssl", "http")],
    ["socks", proxyServer("socks", v4 ? "socks4" : "socks5")],
  ].filter(([, server]) => server);
  if (!servers.length) {
    return { mode: "direct" };
  }

  // "<-loopback>" drops Chromium's own exceptions, which include link-local
  // addresses that Zen does send through the proxy.
  let bypass = ["<-loopback>"];
  if (!bool("network.proxy.allow_hijacking_localhost")) {
    bypass.push("localhost", "*.localhost", "127.0.0.1/8", "[::1]");
  }
  for (let entry of string("network.proxy.no_proxies_on").split(/[\s,]+/)) {
    if (!entry || /[;=]/.test(entry)) {
      continue;
    }
    if (entry.startsWith("*.")) {
      entry = entry.slice(1);
    }
    bypass.push(entry);
    // In Zen "example.com" covers its subdomains too.
    if (/^[^.<\[*][^/]*$/.test(entry) && !/^[\d.]+(:\d+)?$/.test(entry)) {
      bypass.push(`.${entry}`);
    }
  }
  return {
    mode: "fixed_servers",
    server: servers.map(([scheme, server]) => `${scheme}=${server}`).join(";"),
    bypass: bypass.join(";"),
  };
}

function cookiePolicy(behavior) {
  // Everything but "accept all": Chromium blocks third-party cookies. Zen
  // partitions them; blocking is the stricter of the two.
  return behavior === Ci.nsICookieService.BEHAVIOR_ACCEPT ? 0 : 1;
}

function webrtcPolicy(proxy, isPrivate) {
  const ICE = "media.peerconnection.ice.";
  if (
    !bool("media.peerconnection.enabled", true) ||
    bool(`${ICE}proxy_only`) ||
    (isPrivate && bool(`${ICE}proxy_only_if_pbmode`)) ||
    (bool(`${ICE}proxy_only_if_behind_proxy`) && proxy.mode !== "direct")
  ) {
    return "disable_non_proxied_udp";
  }
  if (
    bool(`${ICE}default_address_only`) ||
    bool(`${ICE}no_host`) ||
    !["direct", "system"].includes(proxy.mode)
  ) {
    return "default_public_interface_only";
  }
  return "default";
}

class nsZenEnginePrivacy {
  QueryInterface = ChromeUtils.generateQI([
    "nsIObserver",
    "nsIZenCefPrivacyDelegate",
  ]);

  #cef = null;
  #observing = false;
  #policy = null;
  #offline = false;
  /** @type {Map<number, Function>} clear requests waiting for the host */
  #clears = new Map();
  #nextClear = 0;

  /** For tests. */
  stats = { checked: 0, blocked: 0 };

  /**
   * Why Blink can't be used right now without losing something Zen protects,
   * or null. Cheap: a few pref reads. The reason ends a Fluent id,
   * "zen-engine-blink-blocked-<reason>".
   *
   * @param {boolean} isPrivate for a private window
   */
  blockReason(isPrivate = false) {
    let suffix = isPrivate ? ".pbmode" : "";
    if (this.#offline) {
      return "clearing";
    }
    if (activeProxyFilters()) {
      return "proxy-extension";
    }
    if (!proxyPolicy()) {
      return "proxy";
    }
    if (
      bool("privacy.resistFingerprinting") ||
      (isPrivate && bool("privacy.resistFingerprinting.pbmode"))
    ) {
      return "fingerprinting";
    }
    if (!bool("javascript.enabled", true)) {
      return "javascript";
    }
    if (
      int(`network.cookie.cookieBehavior${suffix}`) ===
      Ci.nsICookieService.BEHAVIOR_REJECT
    ) {
      return "cookies";
    }
    if (
      (isPrivate || bool("privacy.trackingprotection.enabled")) &&
      !bool(ALLOW_TRACKERS_PREF)
    ) {
      return isPrivate ? "private-window" : "trackers";
    }
    return null;
  }

  /** Zen's settings as the host's "key=value" lines. */
  computePolicy() {
    let proxy = proxyPolicy();
    let lines = [`proxy.mode=${proxy.mode}`];
    for (let key of ["server", "bypass", "pac"]) {
      if (proxy[key]) {
        lines.push(`proxy.${key}=${proxy[key]}`);
      }
    }

    let { currentTrrMode: mode, currentTrrURI: uri } = Services.dns;
    let doh = "off";
    if (/^https:[^\s]+$/.test(uri)) {
      if (mode === Ci.nsIDNSService.MODE_TRRONLY) {
        doh = "secure";
      } else if (mode === Ci.nsIDNSService.MODE_TRRFIRST) {
        doh = "automatic";
      }
    } else if (mode === Ci.nsIDNSService.MODE_TRRONLY) {
      doh = "secure"; // without a server: nothing resolves, as in Zen
    }
    lines.push(`doh.mode=${doh}`);
    if (doh !== "off" && uri) {
      lines.push(`doh.templates=${uri}`);
    }

    const COOKIES = "network.cookie.cookieBehavior";
    const HTTPS = "dom.security.https_only_mode";
    const GPC = "privacy.globalprivacycontrol";
    let gpcWorks = bool(`${GPC}.functionality.enabled`);
    let gpc = gpcWorks && bool(`${GPC}.enabled`);
    let flag = value => (value ? 1 : 0);
    lines.push(
      `cookies=${cookiePolicy(int(COOKIES))}`,
      `cookies.private=${cookiePolicy(int(`${COOKIES}.pbmode`))}`,
      `https-only=${flag(bool(HTTPS))}`,
      `https-only.private=${flag(bool(HTTPS) || bool(`${HTTPS}_pbm`))}`,
      `gpc=${flag(gpc)}`,
      `gpc.private=${flag(gpc || (gpcWorks && bool(`${GPC}.pbmode.enabled`)))}`,
      `dnt=${flag(bool("privacy.donottrackheader.enabled"))}`,
      `webrtc=${webrtcPolicy(proxy, false)}`,
      `webrtc.private=${webrtcPolicy(proxy, true)}`,
      `check-navigations=${flag(
        bool("browser.safebrowsing.malware.enabled") ||
          bool("browser.safebrowsing.phishing.enabled")
      )}`
    );
    return lines.join("\n");
  }

  /** The Blink backend was initialized; its host hasn't started yet. */
  start(backend) {
    if (!Ci.nsIZenCefPrivacy || !(backend instanceof Ci.nsIZenCefPrivacy)) {
      return;
    }
    this.#cef = backend;
    this.#cef.privacyDelegate = this;
    if (!this.#observing) {
      this.#observing = true;
      PREFS.forEach(pref => Services.prefs.addObserver(pref, this));
      TOPICS.forEach(topic => Services.obs.addObserver(this, topic));
    }
    this.#policy = null;
    this.#update();
  }

  /**
   * Whether the host may only clear data, without network, because it may not
   * be used otherwise. Set it before the host starts; stop() ends it.
   */
  setOffline(offline) {
    if (this.#offline !== offline) {
      this.#offline = offline;
      this.#update();
    }
  }

  stop() {
    this.#offline = false;
    if (this.#observing) {
      this.#observing = false;
      PREFS.forEach(pref => Services.prefs.removeObserver(pref, this));
      TOPICS.forEach(topic => Services.obs.removeObserver(this, topic));
    }
    if (this.#cef) {
      this.#cef.privacyDelegate = null;
      this.#cef.privacyPolicy = null;
      this.#cef = null;
    }
    for (let done of [...this.#clears.values()]) {
      done(0);
    }
  }

  observe() {
    this.#update();
  }

  #update() {
    if (!this.#cef) {
      return;
    }
    let reason = !this.#offline && this.blockReason();
    if (reason) {
      // Not even for background requests: they'd ignore the setting too.
      this.#policy = null;
      this.#cef.privacyPolicy = null;
      this.#leaveBlink(reason);
      return;
    }
    let policy = this.#offline ? OFFLINE_POLICY : this.computePolicy();
    if (policy !== this.#policy) {
      if (this.#policy && proxyPart(policy) !== proxyPart(this.#policy)) {
        // Chromium takes the proxy only when it starts.
        this.#restart();
        return;
      }
      this.#policy = policy;
      this.#cef.privacyPolicy = policy;
    }
    if (this.blockReason(true)) {
      this.#moveTabsToGecko(true);
    }
  }

  /** Stops the host now, and loads its tabs again in a new one. */
  #restart() {
    let browsers = [];
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      for (let browser of win.document.querySelectorAll("zen-engine-browser")) {
        if (browser.zenEngine === "blink" && browser.engineView) {
          browsers.push(browser);
          browser.onCrashed("restart");
        }
      }
    }
    lazy.gZenEngineManager.shutdown("blink");
    lazy.gZenEngineData.hostGone().then(() => {
      for (let browser of browsers) {
        if (!browser.isConnected || !browser.engineTab) {
          continue;
        }
        if (this.blockReason(browser.isPrivate)) {
          lazy.gZenEngineRouter.reopenIn(browser.engineTab, "gecko");
        } else {
          browser.reload();
        }
      }
    });
  }

  /** Stops the host and reopens its tabs in Gecko. */
  #leaveBlink(reason) {
    console.warn(`Blink tabs are off: ${reason}`);
    this.#moveTabsToGecko(false);
    Services.tm.dispatchToMainThread(() => {
      if (this.#cef && !this.#offline && this.blockReason()) {
        lazy.gZenEngineManager.shutdown("blink");
      }
    });
  }

  #moveTabsToGecko(onlyPrivate) {
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      if (
        win.closed ||
        !win.gBrowser ||
        (onlyPrivate && !lazy.PrivateBrowsingUtils.isWindowPrivate(win))
      ) {
        continue;
      }
      let reason = this.blockReason(
        lazy.PrivateBrowsingUtils.isWindowPrivate(win)
      );
      let moved = false;
      let tabs = win.gZenWorkspaces?.allStoredTabs ?? win.gBrowser.tabs;
      for (let tab of [...tabs]) {
        if (lazy.gZenEngineRouter.engineOfTab(tab) === "blink") {
          try {
            lazy.gZenEngineRouter.reopenIn(tab, "gecko");
            moved = true;
          } catch (e) {
            console.error(e);
          }
        }
      }
      if (moved && reason) {
        this.explain(win, reason);
      }
    }
  }

  /** Says why a page meant for Blink is in Gecko. */
  explain(win, reason) {
    win.MozXULElement.insertFTLIfNeeded(FTL);
    win.gZenUIManager?.showToast("zen-engine-blink-blocked-toast", {
      descriptionId: `zen-engine-blink-blocked-${reason}`,
      timeout: 5000,
    });
  }

  // Messages from the host
  // ----------------------

  onPrivacyMessage(type, view, requestId, value, text) {
    switch (type) {
      case CHECK_NAVIGATION:
        this.#checkNavigation(view, requestId, !!value, text);
        break;
      case CLEAR_DATA_DONE:
        this.#clears.get(requestId)?.(value);
        break;
      case SECURITY_STATE:
        this.#browserFor(view)?.zenSetSecurityState(this.#toState(value));
        break;
    }
  }

  #browserFor(view) {
    if (!view) {
      return null;
    }
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      for (let browser of win.document.querySelectorAll("zen-engine-browser")) {
        if (browser.engineView === view) {
          return browser;
        }
      }
    }
    return null;
  }

  #toState(value) {
    const L = Ci.nsIWebProgressListener;
    if (!(value & SECURITY_HTTPS) || value & SECURITY_CERT_ERROR) {
      return L.STATE_IS_INSECURE;
    }
    return value & SECURITY_MIXED
      ? L.STATE_IS_BROKEN | L.STATE_LOADED_MIXED_DISPLAY_CONTENT
      : L.STATE_IS_SECURE;
  }

  #checkNavigation(view, requestId, isMainFrame, url) {
    let cef = this.#cef;
    let answer = allow =>
      cef?.sendPrivacyMessage(NAVIGATION_VERDICT, requestId, allow ? 1 : 0, "");
    let onResult = errorCode => {
      let blocked = BLOCKED.has(errorCode);
      this.stats.checked++;
      this.stats.blocked += blocked ? 1 : 0;
      answer(!blocked);
      if (blocked && isMainFrame) {
        // Zen's warning page belongs to Gecko, so show the page there.
        let tab = this.#browserFor(view)?.engineTab;
        if (tab) {
          lazy.gZenEngineRouter.reopenIn(tab, "gecko", { url });
        }
      }
    };
    try {
      let principal = Services.scriptSecurityManager.createContentPrincipal(
        Services.io.newURI(url),
        {}
      );
      let classifier = Cc[
        "@mozilla.org/url-classifier/dbservice;1"
      ].getService(Ci.nsIURIClassifier);
      // False: nothing to check, or the user chose to ignore the warning.
      if (!classifier.classify(principal, onResult)) {
        onResult(Cr.NS_OK);
      }
    } catch (e) {
      // As in Gecko, no answer from the lists doesn't stop a page.
      console.error(e);
      answer(true);
    }
  }

  // Used by ZenEngineData
  // ---------------------

  /**
   * Clears data in the running host.
   *
   * @param {string} text "key=value" lines, see HOST_PROTOCOL.md
   * @returns {Promise<number>} DHANYA_CLEAR_*: 0 failed, 1 done, 2 partly
   */
  clearInHost(text) {
    return new Promise(resolve => {
      if (!this.#cef) {
        resolve(0);
        return;
      }
      let id = ++this.#nextClear;
      let timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      let done = result => {
        timer.cancel();
        this.#clears.delete(id);
        resolve(result);
      };
      this.#clears.set(id, done);
      timer.initWithCallback(
        () => done(0),
        CLEAR_TIMEOUT_MS,
        Ci.nsITimer.TYPE_ONE_SHOT
      );
      this.#cef.sendPrivacyMessage(CLEAR_DATA, id, 0, text);
    });
  }

  // Used by <zen-engine-browser>
  // ----------------------------

  /**
   * Fetches a tab's icon the way its own page would: in its container, and
   * without touching the disk in a private window.
   *
   * @returns {Promise<string|null>} a data: URL
   */
  fetchIcon(browser, url) {
    let uri = Services.io.newURI(url);
    let { userContextId, isPrivate } = browser;
    let principal = Services.scriptSecurityManager.createContentPrincipal(
      browser.currentURI,
      { userContextId, privateBrowsingId: isPrivate ? 1 : 0 }
    );
    let channel = Services.io.newChannelFromURI(
      uri,
      null,
      principal,
      principal,
      Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
      Ci.nsIContentPolicy.TYPE_INTERNAL_IMAGE_FAVICON
    );
    channel.loadFlags |= Ci.nsIRequest.LOAD_ANONYMOUS;
    if (isPrivate && channel instanceof Ci.nsIPrivateBrowsingChannel) {
      channel.setPrivate(true);
    }
    return new Promise(resolve => {
      lazy.NetUtil.asyncFetch(channel, (stream, status, request) => {
        try {
          let size = Components.isSuccessCode(status) ? stream.available() : 0;
          let type = request.QueryInterface(Ci.nsIChannel).contentType;
          if (
            !size ||
            size > 256 * 1024 ||
            !type.startsWith("image/") ||
            (request instanceof Ci.nsIHttpChannel && !request.requestSucceeded)
          ) {
            resolve(null);
            return;
          }
          let bytes = lazy.NetUtil.readInputStreamToString(stream, size);
          resolve(`data:${type};base64,${btoa(bytes)}`);
        } catch (e) {
          resolve(null); // an empty body throws in available()
        }
      });
    });
  }
}

export const gZenEnginePrivacy = new nsZenEnginePrivacy();
