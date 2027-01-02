/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  detectSearch,
  isValidSearchUrl,
  nameForHost,
  readSearchUrl,
  SEARCH_TERMS,
} from "resource:///modules/ZenSiteSearchURL.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  OpenSearchManager:
    "moz-src:///browser/components/search/OpenSearchManager.sys.mjs",
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  SearchUIUtils: "moz-src:///browser/components/search/SearchUIUtils.sys.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
});

export const SITE_SEARCH_DIALOG_URL =
  "chrome://browser/content/zen-components/windows/zen-site-search-dialog.xhtml";

const TOAST_TIMEOUT_MS = 4000;
const OFFER_PREF = "zen.urlbar.site-search.offer";
const HISTORY_DAYS = 90;
const HISTORY_LIMIT = 2000;

/**
 * @typedef {object} ZenSiteSearchOffer - A search that could be added.
 * @property {string} name
 * @property {string} host
 * @property {string} [template] - Where the searches of the site go.
 * @property {string} [text] - What was searched for.
 * @property {object} [openSearch] - The engine the page itself offers.
 */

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
      onSaved: saved => this.#showSaved(win, saved),
    });
  }

  #showSaved(win, { name, keyword }, edit) {
    win.gZenUIManager.showToast("zen-site-search-saved-toast", {
      l10nArgs: { name, keyword: keyword ? `\u2066${keyword}\u2069` : "" },
      descriptionId: keyword && "zen-site-search-saved-toast-description",
      timeout: TOAST_TIMEOUT_MS,
      button: edit && {
        id: "zen-site-search-edit-button",
        l10nId: "zen-site-search-toast-edit",
        command: () => {
          win.gZenUIManager.hideToast("zen-site-search-saved-toast");
          this.#open(win, edit);
        },
      },
    });
  }

  /* Offering */

  get OFFER_PREF() {
    return OFFER_PREF;
  }

  get #mayOffer() {
    return (
      Services.prefs.getBoolPref(OFFER_PREF, true) &&
      Services.policies.isAllowed("installSearchEngine")
    );
  }

  /**
   * Looks at the page of the selected tab: a results page tells by its address
   * where the site's searches go, and some pages name a search engine. Nothing
   * is fetched.
   *
   * @param {Window} win
   * @returns {?ZenSiteSearchOffer} Null if there is a search for it already,
   *   and in private windows.
   */
  getOffer(win) {
    const uri = this.#pageOf(win);
    if (
      !uri ||
      !this.#mayOffer ||
      lazy.PrivateBrowsingUtils.isWindowPrivate(win) ||
      lazy.ZenSiteSearch.isCovered(uri.hostPort)
    ) {
      return null;
    }
    const detected = detectSearch(uri.spec);
    if (detected) {
      return { ...detected, name: nameForHost(detected.host) };
    }
    const [openSearch] = lazy.OpenSearchManager.getInstallableEngines(
      win.gBrowser.selectedBrowser
    );
    return openSearch
      ? { name: openSearch.title, host: uri.hostPort, openSearch }
      : null;
  }

  /**
   * Adds what was offered, with a name and a shortcut made from the site's.
   *
   * @param {ZenSiteSearchOffer} offer
   * @param {Window} [win] - A browser window, which then says so.
   * @returns {Promise<boolean>}
   */
  async addOffer({ name, host, template, openSearch }, win) {
    await lazy.ZenSiteSearch.promiseEngines();
    const keyword = lazy.ZenSiteSearch.suggestKeyword(nameForHost(host));
    let edit;
    if (template) {
      const site = lazy.ZenSiteSearch.save({
        name,
        keywords: keyword,
        searchUrl: template,
      });
      edit = { site };
    } else {
      const added = await lazy.SearchUIUtils.addOpenSearchEngine(
        openSearch.uri,
        openSearch.icon,
        win.gBrowser.selectedBrowser.browsingContext
      );
      const engine =
        added && lazy.SearchService.getEngineByInstallURL(openSearch.uri);
      if (!engine) {
        return false;
      }
      await lazy.ZenSiteSearch.promiseEngines();
      if (keyword && !lazy.ZenSiteSearch.getEngineKeywords(engine).length) {
        lazy.ZenSiteSearch.setEngineShortcut(engine, keyword);
      }
      name = engine.name;
      edit = { engineName: name };
    }
    if (win) {
      this.#showSaved(
        win,
        { name, keyword: keyword && lazy.ZenSiteSearch.symbol + keyword },
        edit
      );
    }
    return true;
  }

  /**
   * Finds results pages in the user's own history.
   *
   * @param {string} [host] - Only of this site, with or without "www.".
   * @returns {Promise<ZenSiteSearchOffer[]>} One for each site, the last
   *   visited first. Without a host only those that were searched for more than
   *   one thing and have no search yet.
   */
  async findInHistory(host) {
    const searches = new Map();
    try {
      const db = await lazy.PlacesUtils.promiseDBConnection();
      const bare = host?.toLowerCase().replace(/^www\./, "");
      const rows = host
        ? await db.executeCached(
            `SELECT h.url FROM moz_places h
             JOIN moz_origins o ON o.id = h.origin_id
             WHERE o.host IN (:bare, 'www.' || :bare)
               AND h.last_visit_date NOT NULL
             ORDER BY h.last_visit_date DESC LIMIT :limit`,
            { bare, limit: HISTORY_LIMIT }
          )
        : await db.executeCached(
            `SELECT url FROM moz_places
             WHERE last_visit_date > :since
               AND (url LIKE :byQuery OR url LIKE :byPath)
             ORDER BY last_visit_date DESC LIMIT :limit`,
            {
              since: (Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000) * 1000,
              byQuery: "http%?%=%",
              byPath: "http%/search/%",
              limit: HISTORY_LIMIT,
            }
          );
      for (const row of rows) {
        const found = detectSearch(row.getResultByName("url"));
        if (!found) {
          continue;
        }
        const known = searches.get(found.host);
        if (known) {
          known.texts.add(found.text.toLowerCase());
          // The shortest address has the least that belongs to one search.
          if (found.template.length < known.offer.template.length) {
            Object.assign(known.offer, found);
          }
        } else {
          searches.set(found.host, {
            offer: { ...found, name: nameForHost(found.host) },
            texts: new Set([found.text.toLowerCase()]),
          });
        }
      }
    } catch (ex) {
      console.error("Could not look for searches in the history:", ex);
    }
    const all = [...searches.values()];
    if (host) {
      return all.map(({ offer }) => offer);
    }
    if (!this.#mayOffer) {
      return [];
    }
    await lazy.ZenSiteSearch.promiseEngines();
    return all
      .filter(
        ({ offer, texts }) =>
          texts.size > 1 && !lazy.ZenSiteSearch.isCovered(offer.host)
      )
      .map(({ offer }) => offer);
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
