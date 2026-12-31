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
 * - checks each navigation against Zen's Safe Browsing lists, and takes link
 *   tracking parameters off pages' URLs where Gecko does;
 * - decides which third-party requests are trackers, with Zen's own lists,
 *   settings and exceptions, and what they get instead (ZenEngineStandIns);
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
  gZenEngineExceptions:
    "resource:///modules/zen/enginetabs/ZenEngineExceptions.sys.mjs",
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineStandIns:
    "resource:///modules/zen/enginetabs/ZenEngineStandIns.sys.mjs",
  gZenEngineRouter:
    "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

// DHYANA_MSG_* (DhyanaHostProtocol.h)
const CLEAR_DATA = 0x201;
const NAVIGATION_VERDICT = 0x202;
const TRACKER_VERDICT = 0x203;
const CHECK_NAVIGATION = 0x210;
const CLEAR_DATA_DONE = 0x211;
const SECURITY_STATE = 0x212;
const CHECK_TRACKER = 0x213;

// DHYANA_SECURITY_*
const SECURITY_HTTPS = 1;
const SECURITY_CERT_ERROR = 2;
const SECURITY_MIXED = 4;

// DHYANA_NAVIGATION_*
const NAVIGATION_MAIN_FRAME = 1;
const NAVIGATION_PRIVATE = 2;
const NAVIGATION_STRIP = 4;
const NAVIGATION_CONTAINER_SHIFT = 8;

// Characters; a message to the host has 64 KiB.
const MAX_STAND_IN = 60000;

// DHYANA_TRACKER_*
const TRACKER_IMAGE_OR_MEDIA = 1;
const TRACKER_PRIVATE = 2;
const TRACKER_URL_CUT = 4;
const TRACKER_KIND_SHIFT = 3;
const TRACKER_KIND_MASK = 7;
const TRACKER_CONTAINER_SHIFT = 8;

// Ask Zen's tracker lists about third-party requests. Does nothing with a CEF
// that can't hold every kind of request (cef-request-checks.diff).
const BLOCK_TRACKERS_PREF = "zen.engines.blink.block-trackers";
const PARTITION_COOKIES_PREF = "zen.engines.blink.partition-cookies";

// What the user lets Blink do without: reasons of ALLOWABLE, comma-separated.
const ALLOW_PREF = "zen.engines.blink.allow-without";
// All of them, in every window.
const ALLOW_TRACKERS_PREF = "zen.engines.blink.allow-unblocked-trackers";
// Reasons that are a missing protection, not something that can't work. The
// message about one has a button that allows it.
const ALLOWABLE = new Set([
  "trackers",
  "trackers-off",
  "private-trackers",
  "private-trackers-off",
  "private-fingerprinting",
]);

const STRIP_PREF = "privacy.query_stripping.enabled";
const FINGERPRINTING_PREF = "privacy.fingerprintingProtection";
const FINGERPRINTING_OVERRIDES_PREF = `${FINGERPRINTING_PREF}.overrides`;

const PROXY_FILTER_MODULE = "resource://gre/modules/ProxyChannelFilter.sys.mjs";
const PROXY_FILTERS_TOPIC = "zen-proxy-filters-changed";
const LISTS_TOPIC = "safebrowsing-update-finished";
const LISTS_TIMEOUT_MS = 5000;
const TOPICS = [
  "network:trr-mode-changed",
  "network:trr-uri-changed",
  "perm-changed",
  PROXY_FILTERS_TOPIC,
];
// What a tracker verdict depends on. The host forgets them all when it changes.
const TRACKER_PREFS = [
  BLOCK_TRACKERS_PREF,
  "browser.contentblocking.category",
  "extensions.webcompat.",
  "privacy.antitracking.enableWebcompat",
  "privacy.trackingprotection.",
  "urlclassifier.",
];
const PREFS = [
  ...TRACKER_PREFS,
  ALLOW_PREF,
  ALLOW_TRACKERS_PREF,
  FINGERPRINTING_PREF,
  PARTITION_COOKIES_PREF,
  STRIP_PREF,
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

const EXTENSIONS_PREF = "zen.engines.blink.extensions.enabled";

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

const tp = name => bool(`privacy.trackingprotection.${name}`);
const skips = (service, isPrivate) =>
  tp(`${service}.annotate_channels`) &&
  tp(`${service}.skip.${isPrivate ? "pbmode." : ""}enabled`);

/**
 * What Gecko checks each of its own requests for, in the order of
 * UrlClassifierFeatureFactory::GetCancelingFeaturesFromChannel. "exempts": what
 * is on these lists is never blocked. The lists are urlclassifier.* prefs,
 * because a feature's getTables isn't scriptable.
 */
const TRACKER_FEATURES = [
  {
    name: "consentmanager-annotation",
    exempts: true,
    isOn: isPrivate => skips("consentmanager", isPrivate),
    block: "features.consentmanager.annotate.blocklistTables",
    entity: "features.consentmanager.annotate.allowlistTables",
  },
  {
    name: "antifraud-annotation",
    exempts: true,
    isOn: isPrivate => skips("antifraud", isPrivate),
    block: "features.antifraud.annotate.blocklistTables",
    entity: "features.antifraud.annotate.allowlistTables",
  },
  {
    name: "emailtracking-protection",
    isOn: isPrivate =>
      tp("emailtracking.enabled") ||
      (isPrivate && tp("emailtracking.pbmode.enabled")),
    block: "features.emailtracking.blocklistTables",
    entity: "features.emailtracking.allowlistTables",
  },
  {
    name: "cryptomining-protection",
    isOn: () => tp("cryptomining.enabled"),
    block: "features.cryptomining.blacklistTables",
    entity: "features.cryptomining.whitelistTables",
  },
  {
    name: "fingerprinting-protection",
    notImages: true,
    isOn: () => tp("fingerprinting.enabled"),
    block: "features.fingerprinting.blacklistTables",
    entity: "features.fingerprinting.whitelistTables",
  },
  {
    name: "socialtracking-protection",
    isOn: () => tp("socialtracking.enabled"),
    block: "features.socialtracking.blacklistTables",
    entity: "features.socialtracking.whitelistTables",
  },
  {
    name: "tracking-protection",
    isOn: isPrivate => tp("enabled") || (isPrivate && tp("pbmode.enabled")),
    block: "trackingTable",
    entity: "trackingWhitelistTable",
  },
];

/** The features that are on, or none if none of them would block anything. */
function trackerFeatures(isPrivate) {
  let on = TRACKER_FEATURES.filter(feature => feature.isOn(isPrivate));
  return on.every(feature => feature.exempts) ? [] : on;
}

/** The lists the features need. "moztest-" ones are built in, for tests. */
function neededLists(features) {
  return features
    .flatMap(({ block, entity }) => [block, entity])
    .flatMap(pref => string(`urlclassifier.${pref}`).split(","))
    .map(name => name.trim())
    .filter(name => name && !name.startsWith("moztest-"));
}

/** Host of the request's site, for the entity lists; IP addresses as is. */
function baseDomainOf(uri) {
  try {
    return Services.eTLD.getBaseDomain(uri);
  } catch (e) {
    return uri.asciiHost;
  }
}

/** The names of the features that have a URI on one kind of their lists. */
function classify(uri, names, listType) {
  let service = Cc["@mozilla.org/url-classifier/dbservice;1"].getService(
    Ci.nsIURIClassifier
  );
  return new Promise(resolve => {
    service.asyncClassifyLocalWithFeatures(
      uri,
      names.map(name => service.getFeatureByName(name)),
      listType,
      results => resolve(new Set(results.map(result => result.feature.name)))
    );
  });
}

/** Extensions' proxy.onRequest listeners. The count is our marked line there. */
function activeProxyFilters() {
  return Cu.isESModuleLoaded(PROXY_FILTER_MODULE)
    ? ChromeUtils.importESModule(PROXY_FILTER_MODULE).ProxyChannelFilter
        .zenActiveCount
    : 0;
}

/** The lines that Chromium only takes when it starts. */
const startPart = policy =>
  policy
    .split("\n")
    .filter(line => /^(proxy\.|fingerprinting=|partition-cookies=)/.test(line))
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
  /** Chrome extensions were on when Blink was initialized. */
  #extensions = false;
  /** @type {Map<number, Function>} clear requests waiting for the host */
  #clears = new Map();
  #nextClear = 0;
  /** @type {Set<string>|null} tracker lists on disk; null: not known yet */
  #lists = null;
  #readingLists = null;
  #watchingLists = false;
  /** Features by isPrivate, while the observers keep it right. */
  #features = new Map();

  /** For tests. */
  stats = { checked: 0, blocked: 0, trackersChecked: 0, trackersBlocked: 0 };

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
    let missing = this.#missingProtection(isPrivate);
    if (missing) {
      return missing;
    }
    if (this.#listsMissing(isPrivate)) {
      return "tracker-lists";
    }
    return null;
  }

  /**
   * The first protection Blink lacks that these windows must have, unless the
   * user allowed Blink without it. In private windows: tracker blocking and
   * Gecko's fingerprinting protection. In others: tracker blocking, if Gecko
   * blocks trackers there (strict protection).
   */
  #missingProtection(isPrivate) {
    if (bool(ALLOW_TRACKERS_PREF) || (!isPrivate && !tp("enabled"))) {
      return null;
    }
    let missing = [];
    if (!this.#canCheckRequests()) {
      missing.push("trackers");
    } else if (!bool(BLOCK_TRACKERS_PREF)) {
      missing.push("trackers-off");
    }
    if (
      isPrivate &&
      // Blink has the default protections only.
      (string(FINGERPRINTING_OVERRIDES_PREF) ||
        !this.#backend?.canProtectPrivateWindows)
    ) {
      missing.push("fingerprinting");
    }
    let allowed = this.allowedWithout();
    return (
      missing
        .map(name => (isPrivate ? `private-${name}` : name))
        .find(name => !allowed.includes(name)) ?? null
    );
  }

  /** The missing protections the user allows Blink to do without. */
  allowedWithout() {
    return string(ALLOW_PREF)
      .split(",")
      .map(name => name.trim())
      .filter(name => ALLOWABLE.has(name));
  }

  /** Whether the user may allow Blink in spite of this reason. */
  canAllow(reason) {
    return ALLOWABLE.has(reason) && !Services.prefs.prefIsLocked(ALLOW_PREF);
  }

  /** Allows Blink without one protection, on every site, until undone. */
  allowWithout(reason) {
    if (this.canAllow(reason)) {
      Services.prefs.setStringPref(
        ALLOW_PREF,
        [...new Set([...this.allowedWithout(), reason])].join(",")
      );
    }
  }

  // Tracker lists
  // -------------

  /** The tracker features Blink's requests are checked for; none: no checks. */
  #featuresFor(isPrivate) {
    let features = this.#observing && this.#features.get(isPrivate);
    if (!features) {
      features =
        bool(BLOCK_TRACKERS_PREF) && this.#canCheckRequests()
          ? trackerFeatures(isPrivate)
          : [];
      this.#features.set(isPrivate, features);
    }
    return features;
  }

  /** @returns {nsIZenCefPrivacy|null} */
  get #backend() {
    let backend = lazy.gZenEngineManager.getBackend("blink");
    return Ci.nsIZenCefPrivacy && backend instanceof Ci.nsIZenCefPrivacy
      ? backend
      : null;
  }

  #canCheckRequests() {
    return !!this.#backend?.canCheckRequests;
  }

  /**
   * Whether lists that are needed are known to be missing. To the classifier a
   * missing list looks like one without a match.
   */
  #listsMissing(isPrivate) {
    return (
      !!this.#lists &&
      neededLists(this.#featuresFor(isPrivate)).some(
        name => !this.#lists.has(name)
      )
    );
  }

  /** Resolves once blockReason() takes the lists into account. */
  async listsKnown() {
    if (!this.#lists && neededLists(this.#featuresFor(false)).length) {
      await this.#readLists();
    }
  }

  #readLists() {
    this.#readingLists ??= new Promise(resolve => {
      let timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      let done = names => {
        timer.cancel();
        this.#readingLists = null;
        this.#lists = new Set(names);
        this.#watchLists();
        this.#update(true);
        resolve();
      };
      timer.initWithCallback(
        () => done([]),
        LISTS_TIMEOUT_MS,
        Ci.nsITimer.TYPE_ONE_SHOT
      );
      try {
        // One "name;chunks" line for each list. A late answer still counts.
        Cc["@mozilla.org/url-classifier/dbservice;1"]
          .getService(Ci.nsIUrlClassifierDBService)
          .getTables(text => done(text.split("\n").map(l => l.split(";")[0])));
      } catch (e) {
        console.error(e);
        done([]);
      }
    });
    return this.#readingLists;
  }

  /** Lists that are missing are waited for even while Blink isn't running. */
  #watchLists() {
    let watch = this.#observing || this.#listsMissing(false);
    if (watch !== this.#watchingLists) {
      this.#watchingLists = watch;
      if (watch) {
        Services.obs.addObserver(this, LISTS_TOPIC);
      } else {
        Services.obs.removeObserver(this, LISTS_TOPIC);
      }
    }
    if (!watch) {
      this.#lists = null; // read again when Blink starts
    }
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
    let gpc = bool(`${GPC}.enabled`);
    let flag = value => (value ? 1 : 0);
    lines.push(
      `cookies=${cookiePolicy(int(COOKIES))}`,
      `cookies.private=${cookiePolicy(int(`${COOKIES}.pbmode`))}`,
      `https-only=${flag(bool(HTTPS))}`,
      `https-only.private=${flag(bool(HTTPS) || bool(`${HTTPS}_pbm`))}`,
      `gpc=${flag(gpc)}`,
      `gpc.private=${flag(gpc || bool(`${GPC}.pbmode.enabled`))}`,
      `dnt=${flag(bool("privacy.donottrackheader.enabled"))}`,
      `webrtc=${webrtcPolicy(proxy, false)}`,
      `webrtc.private=${webrtcPolicy(proxy, true)}`,
      `check-navigations=${flag(
        bool("browser.safebrowsing.malware.enabled") ||
          bool("browser.safebrowsing.phishing.enabled")
      )}`,
      `check-trackers=${flag(this.#featuresFor(false).length)}`,
      `check-trackers.private=${flag(this.#featuresFor(true).length)}`,
      `strip-queries=${flag(bool(STRIP_PREF))}`,
      `strip-queries.private=${flag(bool(`${STRIP_PREF}.pbmode`))}`
    );
    // Private windows always have it.
    if (bool(FINGERPRINTING_PREF) && this.#backend?.canProtectNormalWindows) {
      lines.push("fingerprinting=1");
    }
    // Gecko keeps third-party cookies apart for each site instead of blocking
    // them. Chromium can only do both kinds of windows at once.
    if (
      bool(PARTITION_COOKIES_PREF) &&
      [COOKIES, `${COOKIES}.pbmode`].every(
        pref =>
          int(pref) ===
          Ci.nsICookieService.BEHAVIOR_REJECT_TRACKER_AND_PARTITION_FOREIGN
      ) &&
      this.#backend?.canPartitionCookies
    ) {
      lines.push("partition-cookies=1");
    }
    lines.push(...lazy.gZenEngineExceptions.policyLines());
    if (this.#extensions) {
      lines.push(lazy.gZenEngineExtensions.policyLine());
    }
    return lines.join("\n");
  }

  /** A setting changed that no observer here knows about. */
  settingsChanged() {
    this.#update();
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
      this.#features.clear();
      PREFS.forEach(pref => Services.prefs.addObserver(pref, this));
      TOPICS.forEach(topic => Services.obs.addObserver(this, topic));
    }
    this.#extensions = bool(EXTENSIONS_PREF);
    if (this.#extensions) {
      lazy.gZenEngineExtensions.hostStarting();
    }
    this.#policy = null;
    this.#watchLists();
    this.#update();
    lazy.gZenEngineExceptions.start(() => this.#update());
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
    if (this.#extensions) {
      this.#extensions = false;
      lazy.gZenEngineExtensions.hostStopped();
    }
    if (this.#observing) {
      this.#observing = false;
      PREFS.forEach(pref => Services.prefs.removeObserver(pref, this));
      TOPICS.forEach(topic => Services.obs.removeObserver(this, topic));
      this.#watchLists();
      lazy.gZenEngineExceptions.stop();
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

  observe(subject, topic, data) {
    if (topic === LISTS_TOPIC) {
      this.#readLists();
      return;
    }
    if (topic === "perm-changed") {
      // No subject: all permissions were cleared.
      let type = subject?.QueryInterface(Ci.nsIPermission).type;
      if (!type || type.startsWith("trackingprotection")) {
        this.#update(true);
      } else if (type === "cookie") {
        this.#update();
      }
      return;
    }
    this.#features.clear();
    this.#update(
      topic === "nsPref:changed" &&
        TRACKER_PREFS.some(pref => data.startsWith(pref))
    );
  }

  /** @param {boolean} forgetVerdicts the host must ask about trackers again */
  #update(forgetVerdicts = false) {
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
    if (this.#policy && startPart(policy) !== startPart(this.#policy)) {
      this.#restart();
      return;
    }
    if (policy !== this.#policy || forgetVerdicts) {
      this.#policy = policy;
      this.#cef.privacyPolicy = policy; // this empties the host's verdicts
    }
    if (!this.#offline) {
      // Until they are known, #isTracker holds the requests.
      this.listsKnown();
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
      let moved = [];
      let tabs = win.gZenWorkspaces?.allStoredTabs ?? win.gBrowser.tabs;
      for (let tab of [...tabs]) {
        if (lazy.gZenEngineRouter.engineOfTab(tab) === "blink") {
          try {
            lazy.gZenEngineRouter.reopenIn(tab, "gecko");
            moved.push(tab);
          } catch (e) {
            console.error(e);
          }
        }
      }
      if (moved.length && reason) {
        this.explain(win, reason, () => moved);
      }
    }
  }

  /**
   * Says why a page meant for Blink is in Gecko. For a missing protection
   * there is a button that allows Blink without it.
   *
   * @param {Window} win
   * @param {string} reason from blockReason()
   * @param {() => Element[]} getTabs the tabs the button opens in Blink
   * @param {string} [url] for a tab that has loaded nothing yet
   */
  explain(win, reason, getTabs = () => [], url = undefined) {
    const TOAST = "zen-engine-blink-blocked-toast";
    win.MozXULElement.insertFTLIfNeeded(FTL);
    let button = {
      id: "zen-engine-blink-allow-button",
      l10nId: "zen-engine-blink-allow-button",
      command: () => {
        this.allowWithout(reason);
        // Something else may be missing too.
        let next = lazy.gZenEngineManager.blockReason(
          "blink",
          lazy.PrivateBrowsingUtils.isWindowPrivate(win)
        );
        if (next) {
          this.explain(win, next, getTabs, url);
          return;
        }
        win.gZenUIManager.hideToast(TOAST);
        for (let tab of getTabs()) {
          if (tab.isConnected && !tab.closing) {
            let isBlank = tab.linkedBrowser.currentURI?.spec === "about:blank";
            lazy.gZenEngineRouter.reopenIn(tab, "blink", {
              url: isBlank ? url : undefined,
            });
          }
        }
      },
    };
    let canAllow = this.canAllow(reason);
    win.gZenUIManager?.showToast(TOAST, {
      descriptionId: `zen-engine-blink-blocked-${reason}`,
      // Otherwise these options are the arguments, which a button can't be.
      l10nArgs: {},
      timeout: canAllow ? 12000 : 5000,
      ...(canAllow && { button }),
    });
  }

  // Messages from the host
  // ----------------------

  onPrivacyMessage(type, view, requestId, value, text) {
    switch (type) {
      case CHECK_NAVIGATION:
        this.#checkNavigation(view, requestId, value, text);
        break;
      case CHECK_TRACKER:
        this.#checkTracker(requestId, value, text);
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

  #checkNavigation(view, requestId, value, text) {
    let cef = this.#cef;
    let isMainFrame = !!(value & NAVIGATION_MAIN_FRAME);
    let [source, url] = text.split("\n", 2);
    let answer = allow => {
      let newURL = allow ? this.#strippedURL(value, source, url) : "";
      cef?.sendPrivacyMessage(
        NAVIGATION_VERDICT,
        requestId,
        allow ? 1 : 0,
        newURL
      );
    };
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
      let classifier = Cc["@mozilla.org/url-classifier/dbservice;1"].getService(
        Ci.nsIURIClassifier
      );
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

  /**
   * The URL without its link tracking parameters, or "" to leave it. As
   * nsDocShellLoadState::MaybeStripTrackerQueryStrings and
   * nsHttpChannel::AsyncProcessRedirection: pages only, and only when they come
   * from another site or from nowhere. The list, its site exceptions and the
   * settings are in Gecko's stripper.
   *
   * @param {string} source the redirecting URL, the page before or ""
   */
  #strippedURL(value, source, url) {
    if (!(value & NAVIGATION_STRIP)) {
      return "";
    }
    let isPrivate = !!(value & NAVIGATION_PRIVATE);
    try {
      let uri = Services.io.newURI(url);
      let site = u => Services.eTLD.getSchemelessSite(u);
      if (
        source.startsWith("chrome-extension:") ||
        (/^https?:/.test(source) &&
          site(Services.io.newURI(source)) === site(uri)) ||
        this.#isProtectionOff(
          uri,
          isPrivate,
          value >>> NAVIGATION_CONTAINER_SHIFT
        )
      ) {
        return "";
      }
      let output = {};
      return Cc["@mozilla.org/url-query-string-stripper;1"]
        .getService(Ci.nsIURLQueryStringStripper)
        .strip(uri, isPrivate, output)
        ? output.value.spec
        : "";
    } catch (e) {
      console.error(e);
      return "";
    }
  }

  async #checkTracker(requestId, value, text) {
    let cef = this.#cef;
    let blocked = true;
    let standIn = null;
    try {
      blocked = await this.#isTracker(value, text);
      if (blocked) {
        standIn = await this.#standInFor(value, text);
        blocked = standIn !== true;
      }
    } catch (e) {
      // Not a URL Gecko can check, or no lists to check it with: blocked.
      console.error(e);
    }
    this.stats.trackersChecked++;
    this.stats.trackersBlocked += blocked ? 1 : 0;
    if (blocked && standIn) {
      cef?.sendPrivacyMessage(TRACKER_VERDICT, requestId, 2, standIn);
    } else {
      cef?.sendPrivacyMessage(TRACKER_VERDICT, requestId, blocked ? 0 : 1, "");
    }
  }

  async #standInFor(value, text) {
    let [topOrigin, url] = text.split("\n", 2);
    if (!/^https?:/.test(topOrigin) || value & TRACKER_URL_CUT) {
      return null;
    }
    let standIn = await lazy.gZenEngineStandIns.standInFor({
      url,
      kind: (value >> TRACKER_KIND_SHIFT) & TRACKER_KIND_MASK,
      topHost: Services.io.newURI(topOrigin).host,
      isPrivate: !!(value & TRACKER_PRIVATE),
    });
    return typeof standIn === "string" && standIn.length > MAX_STAND_IN
      ? null
      : standIn;
  }

  /** What was answered about trackers no longer counts. */
  forgetVerdicts() {
    this.#update(true);
  }

  /** What Gecko would do with this request of a page. */
  async #isTracker(value, text) {
    let isPrivate = !!(value & TRACKER_PRIVATE);
    let features = this.#featuresFor(isPrivate);
    if (!features.length) {
      return false;
    }
    let [topOrigin, url] = text.split("\n", 2);
    let uri = Services.io.newURI(url);
    // Unknown, or a page without a site: everything is third party.
    let top = /^https?:/.test(topOrigin) ? Services.io.newURI(topOrigin) : null;
    if (top) {
      let site = u => Services.eTLD.getSchemelessSite(u);
      if (
        site(uri) === site(top) ||
        this.#isProtectionOff(top, isPrivate, value >>> TRACKER_CONTAINER_SHIFT)
      ) {
        return false;
      }
    }

    if (!this.#lists) {
      await this.#readLists();
    }
    if (this.#listsMissing(isPrivate)) {
      return true;
    }
    if (value & TRACKER_IMAGE_OR_MEDIA) {
      features = features.filter(feature => !feature.notImages);
    }
    const { blocklist, entitylist } = Ci.nsIUrlClassifierFeature;
    let found = await classify(
      uri,
      features.map(feature => feature.name),
      blocklist
    );
    if (found.size && top) {
      // Another site of the same company, as CreatePairwiseEntityListURI asks.
      let pair = Services.io.newURI(
        `http://${top.asciiHost.includes(":") ? `[${top.asciiHost}]` : top.asciiHost}` +
          `/?resource=${baseDomainOf(uri)}`
      );
      found = found.difference(await classify(pair, [...found], entitylist));
    }
    if (found.size && !(value & TRACKER_URL_CUT)) {
      let classifier = Cc["@mozilla.org/url-classifier/dbservice;1"].getService(
        Ci.nsIURIClassifier
      );
      for (let name of [...found]) {
        let { exceptionList } = classifier.getFeatureByName(name);
        if (exceptionList?.matches(uri, top, isPrivate)) {
          found.delete(name);
        }
      }
    }
    let matches = features.filter(feature => found.has(feature.name));
    return !!matches.length && !matches.some(feature => feature.exempts);
  }

  /** Whether the user turned protection off for the page's site. */
  #isProtectionOff(top, isPrivate, userContextId) {
    let principal = Cc["@mozilla.org/content-blocking-allow-list;1"]
      .getService(Ci.nsIContentBlockingAllowList)
      .computeContentBlockingAllowListPrincipal(
        Services.scriptSecurityManager.createContentPrincipal(top, {
          privateBrowsingId: isPrivate ? 1 : 0,
          userContextId,
        })
      );
    return (
      !!principal &&
      Services.perms.testPermissionFromPrincipal(
        principal,
        isPrivate ? "trackingprotection-pb" : "trackingprotection"
      ) === Services.perms.ALLOW_ACTION
    );
  }

  // Used by ZenEngineData
  // ---------------------

  /**
   * Clears data in the running host.
   *
   * @param {string} text "key=value" lines, see HOST_PROTOCOL.md
   * @returns {Promise<number>} DHYANA_CLEAR_*: 0 failed, 1 done, 2 partly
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
