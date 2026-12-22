/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Keeps protected video and music working: Blink tabs don't offer Widevine
 * (docs in HOST_PROTOCOL.md, "Media: protected content"), Gecko tabs do. So
 *
 * - sites on the list in `zen.engines.drm.gecko-sites` open in Gecko, and
 * - any other page that asks Blink for DRM and is refused moves to a Gecko
 *   tab, with a notice.
 *
 * What the user says wins: a routing rule for the site (not a catch-all
 * rule), or having reopened the tab in Blink by hand. Nothing here moves a tab
 * from Gecko to Blink, so it can't loop.
 *
 * Loaded with the first engine tab or routing rule, never before.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  GECKO: "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "siteList",
  "zen.engines.drm.gecko-sites",
  "",
  null,
  parseSites
);
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "autoReopen",
  "zen.engines.drm.auto-reopen",
  true
);
// Read by dhanya-cef-host's launcher too: on, Blink offers what CDM it has,
// and only the runtime check below is left.
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "blinkHasDrm",
  "zen.engines.blink.widevine.enabled",
  false
);

// Engines without DRM ("mock" for the tests).
const DRMLESS_ENGINES = new Set(["blink", "mock"]);

const FTL = "browser/zen-engine-tabs.ftl";
const NOTICE = "zen-engine-drm";
// Pages redirect while they load; keep the notice through that.
const NOTICE_MS = 15000;

/**
 * @param {string} list comma-separated "host" or "host/path" entries; a host
 *   covers its subdomains, a path everything below it.
 */
function parseSites(list) {
  return list
    .split(",")
    .map(entry => {
      let [, host, path] =
        /^(?:https?:\/\/)?(?:\*\.)?([^/\s]+)(\/\S*)?$/i.exec(entry.trim()) || [];
      return (
        host && {
          host: host.toLowerCase(),
          path: (path || "").replace(/[/*]+$/, ""),
        }
      );
    })
    .filter(Boolean);
}

function hostOf(uri) {
  try {
    return uri.asciiHost.toLowerCase();
  } catch (e) {
    return "";
  }
}

/** The registrable domain ("example.co.uk"), or the host itself. */
function siteOf(uri) {
  try {
    return Services.eTLD.getBaseDomain(uri);
  } catch (e) {
    return hostOf(uri);
  }
}

function isWeb(uri) {
  return !!uri && (uri.schemeIs("https") || uri.schemeIs("http"));
}

class nsZenEngineDrm {
  /** Sites the user reopened in an engine without DRM, by tab.
   * @type {WeakMap<Element, Set<string>>} */
  #kept = new WeakMap();

  /** Sites that already got a notice in a tab.
   * @type {WeakMap<Element, Set<string>>} */
  #noticed = new WeakMap();

  /** True if the engine can't play DRM and `uri` is a site known to need it. */
  isListed(uri, engine) {
    if (!DRMLESS_ENGINES.has(engine) || !isWeb(uri)) {
      return false;
    }
    if (engine === "blink" && lazy.blinkHasDrm) {
      return false;
    }
    let host = hostOf(uri);
    let path = uri.filePath;
    return lazy.siteList.some(
      site =>
        (host === site.host || host.endsWith(`.${site.host}`)) &&
        (!site.path || path === site.path || path.startsWith(`${site.path}/`))
    );
  }

  /** True if `uri` has to open in Gecko although `engine` was asked for. */
  needsGecko(uri, engine, tab = null) {
    return (
      this.isListed(uri, engine) &&
      !this.#userWants(uri, engine) &&
      !(tab && this.#kept.get(tab)?.has(siteOf(uri)))
    );
  }

  // The router skips catch-all rules for listed sites, so a rule that still
  // picks this engine is about the site.
  #userWants(uri, engine) {
    return lazy.gZenEngineRouter.siteRuleEngine(uri) === engine;
  }

  /** The user reopened the tab in `engine` by hand; leave this site there. */
  noteUserChoice(tab, uri, engine) {
    if (DRMLESS_ENGINES.has(engine) && isWeb(uri)) {
      let sites = this.#kept.get(tab) || new Set();
      this.#kept.set(tab, sites.add(siteOf(uri)));
    }
  }

  /**
   * An engine tab is about to load, or just went to, `uri`. Moves the tab to
   * Gecko if the site needs it.
   *
   * @returns {boolean} true if it is moving; the caller drops the load
   */
  redirect(browser, uri) {
    let tab = this.#tabOf(browser);
    let engine = browser.zenEngine;
    if (!tab || !this.needsGecko(uri, engine, tab)) {
      return false;
    }
    this.#move(tab, browser, uri);
    return true;
  }

  /** nsIZenEngineMediaDelegate.onEmeBlocked, from <zen-engine-browser>. */
  onEmeBlocked(browser, keySystem, isMainFrame, frameURL) {
    let tab = this.#tabOf(browser);
    let uri = browser.currentURI;
    let engine = browser.zenEngine;
    if (!tab || !DRMLESS_ENGINES.has(engine) || !isWeb(uri)) {
      return;
    }
    // Sites try one system after the other. Gecko has PlayReady on Windows
    // only; elsewhere, moving the tab for it would gain nothing.
    if (
      keySystem !== "com.widevine.alpha" &&
      AppConstants.platform !== "win"
    ) {
      return;
    }
    // Embedded frames (ads, music previews) often only probe, and work
    // without it: ask, don't throw the page around them away.
    let ownFrame =
      isMainFrame ||
      (URL.canParse(frameURL) &&
        siteOf(Services.io.newURI(frameURL)) === siteOf(uri));
    let busy = browser.userTypedInPage || tab.hasAttribute("soundplaying");
    if (
      lazy.autoReopen &&
      ownFrame &&
      !busy &&
      !this.#kept.get(tab)?.has(siteOf(uri)) &&
      !this.#userWants(uri, engine)
    ) {
      this.#move(tab, browser, uri);
      return;
    }
    this.#offer(tab, browser, uri);
  }

  #tabOf(browser) {
    return browser.documentGlobal?.gBrowser?.getTabForBrowser(browser) || null;
  }

  #move(tab, browser, uri) {
    let engine = browser.zenEngine;
    // Not from inside the engine's callback or a load call: this destroys
    // the browser they run on.
    Services.tm.dispatchToMainThread(() => {
      if (!tab.isConnected || tab.linkedBrowser !== browser) {
        return;
      }
      let gecko = lazy.gZenEngineRouter.reopenIn(tab, lazy.GECKO, {
        url: uri.spec,
        automatic: true,
      });
      if (gecko) {
        this.#notify(tab, gecko, "zen-engine-drm-moved", uri, [
          ["zen-engine-drm-back-button", () => this.#reopen(tab, engine)],
        ]);
      }
    });
  }

  #offer(tab, browser, uri) {
    let seen = this.#noticed.get(tab) || new Set();
    let site = siteOf(uri);
    if (seen.has(site)) {
      return;
    }
    this.#noticed.set(tab, seen.add(site));
    this.#notify(tab, browser, "zen-engine-drm-blocked", uri, [
      ["zen-engine-drm-open-button", () => this.#reopen(tab, lazy.GECKO)],
    ]);
  }

  #reopen(tab, engine) {
    try {
      lazy.gZenEngineRouter.reopenIn(tab, engine);
    } catch (e) {
      console.error(e);
    }
  }

  async #notify(tab, browser, id, uri, buttons) {
    let win = tab.documentGlobal;
    win.MozXULElement.insertFTLIfNeeded(FTL);
    let box = win.gBrowser.getNotificationBox(browser);
    box.getNotificationWithValue(NOTICE)?.close();
    let bar = await box.appendNotification(
      NOTICE,
      {
        label: {
          "l10n-id": id,
          "l10n-args": {
            site: siteOf(uri),
            engine: lazy.gZenEngineManager.displayName(
              browser.zenEngine || "blink"
            ),
          },
        },
        priority: box.PRIORITY_INFO_LOW,
      },
      buttons.map(([l10nId, run]) => ({
        "l10n-id": l10nId,
        callback: () => {
          run();
          return false;
        },
      }))
    );
    bar.timeout = Date.now() + NOTICE_MS;
  }
}

export const gZenEngineDrm = new nsZenEngineDrm();
