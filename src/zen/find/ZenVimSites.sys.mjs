/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The websites where vim's keys stay off, each with its subdomains. */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
});

/** Hosts with spaces between them. */
const PREF = "zen.find.vim-mode.excluded-sites";

export const gZenVimSites = {
  PREF,

  /** @returns {string[]} Hosts as in a URL, sorted. */
  get all() {
    return Services.prefs
      .getStringPref(PREF, "")
      .split(/[\s,]+/)
      .filter(host => host);
  },

  set all(hosts) {
    let sorted = [...new Set(hosts)].sort();
    if (sorted.length) {
      Services.prefs.setStringPref(PREF, sorted.join(" "));
    } else {
      Services.prefs.clearUserPref(PREF);
    }
  },

  /**
   * @param {string} text An address or a host, as the user types it.
   * @returns {?string} Its host.
   */
  parse(text) {
    text = text.trim().replace(/^\*\./, "");
    let url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (!text || /\s/.test(text) || !url?.hostname) {
      return null;
    }
    // As in nsIURI.asciiHost, but for "www.".
    return url.hostname.replace(/^www\.(?=.+\.)|\.$|[[\]]/g, "");
  },

  /**
   * @returns {?string} The host that add() would need for a browser's page.
   *   None in a private window: the list would keep the site's name.
   */
  of(browser) {
    if (
      !browser ||
      lazy.PrivateBrowsingUtils.isWindowPrivate(browser.documentGlobal)
    ) {
      return null;
    }
    let uri = browser.currentURI;
    return uri?.schemeIs("https") || uri?.schemeIs("http")
      ? this.parse(uri.spec)
      : null;
  },

  /** For the user to read. */
  display(host) {
    try {
      return Services.io.newURI(`https://${host}`).displayHost;
    } catch (e) {
      return host;
    }
  },

  /** @returns {string[]} The entries that keep them off for a URI. */
  entriesFor(uri) {
    if (!uri?.schemeIs("https") && !uri?.schemeIs("http")) {
      return [];
    }
    let host = uri.asciiHost.replace(/\.$/, "");
    return this.all.filter(
      entry => host === entry || host.endsWith(`.${entry}`)
    );
  },

  add(host) {
    this.all = [...this.all, host];
  },

  /** On again for this page's website. */
  removeFor(uri) {
    let entries = this.entriesFor(uri);
    this.all = this.all.filter(host => !entries.includes(host));
  },
};
