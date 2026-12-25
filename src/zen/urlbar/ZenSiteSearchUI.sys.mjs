/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  isValidSearchUrl,
  readSearchUrl,
  SEARCH_TERMS,
} from "resource:///modules/ZenSiteSearchURL.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
});

export const SITE_SEARCH_DIALOG_URL =
  "chrome://browser/content/zen-components/windows/zen-site-search-dialog.xhtml";

const TOAST_TIMEOUT_MS = 4000;

/** Adding a site search from the page the user is on. */
class nsZenSiteSearchUI {
  /**
   * @param {Window} win
   * @returns {?nsIURI} The page of the selected tab, if it can be searched.
   */
  #pageOf(win) {
    const uri = win.gBrowser?.currentURI;
    return uri?.schemeIs("https") || uri?.schemeIs("http") ? uri : null;
  }

  /**
   * @param {Window} win
   * @returns {?{edits: boolean}} What can be done for the page of the selected
   *   tab: change the search it already has, or add one. Null for pages that
   *   aren't websites, and where search engines are managed by a policy.
   */
  getPageAction(win) {
    const uri = this.#pageOf(win);
    if (!uri || !Services.policies.isAllowed("installSearchEngine")) {
      return null;
    }
    return { edits: !!lazy.ZenSiteSearch.getForHost(uri.hostPort) };
  }

  /**
   * Lets the user add a search for the page of the selected tab, or change the
   * one it has. The page itself is never asked, only its address is read.
   *
   * @param {Window} win
   */
  async openForPage(win) {
    const uri = this.#pageOf(win);
    if (!uri) {
      return;
    }
    const site = lazy.ZenSiteSearch.getForHost(uri.hostPort);
    if (site) {
      await this.#open(win, { site: { ...site } });
      return;
    }
    // Only a results page says where the site's searches go.
    const { guess } = readSearchUrl(uri.spec);
    await this.#open(win, {
      host: uri.hostPort,
      url: guess ? uri.spec : "",
    });
  }

  /**
   * Lets the user add a search for a search field of a page.
   *
   * @param {Window} win
   * @param {object} form
   * @param {string} form.url - Where the form goes.
   * @param {Iterable<string[]>} form.formData - With "{searchTerms}".
   * @param {string} form.charset
   * @param {string} form.method
   * @returns {Promise<boolean>} False when only a search engine can do it.
   */
  async openForForm(win, { url, formData, charset, method }) {
    const target = URL.parse(url);
    if (!target || method != "GET" || charset != "UTF-8") {
      return false;
    }
    target.search = new URLSearchParams(
      [...formData].filter(([, value]) => value)
    );
    target.hash = "";
    const template = target.href.replaceAll(
      encodeURIComponent(SEARCH_TERMS),
      SEARCH_TERMS
    );
    if (!isValidSearchUrl(template)) {
      return false;
    }
    await this.#open(win, { host: target.host, url: template });
    return true;
  }

  async #open(win, args) {
    await win.gDialogBox.open(SITE_SEARCH_DIALOG_URL, {
      ...args,
      inWindow: true,
      onSaved: ({ name, keyword }) =>
        win.gZenUIManager.showToast("zen-site-search-saved-toast", {
          l10nArgs: { name, keyword: keyword ? `\u2066${keyword}\u2069` : "" },
          descriptionId: keyword && "zen-site-search-saved-toast-description",
          timeout: TOAST_TIMEOUT_MS,
        }),
    });
  }

  /**
   * The icon of a site, from the user's own history. Nothing is fetched.
   *
   * @param {string} host
   * @returns {Promise<?string>} A data URL.
   */
  async getIcon(host) {
    for (const prefix of ["https://", "https://www.", "http://"]) {
      try {
        const favicon = await lazy.PlacesUtils.favicons.getFaviconForPage(
          Services.io.newURI(`${prefix}${host}/`),
          32
        );
        if (favicon) {
          return favicon.dataURI.spec;
        }
      } catch {
        // Not a host that history can hold.
      }
    }
    return null;
  }
}

export const ZenSiteSearchUI = new nsZenSiteSearchUI();
