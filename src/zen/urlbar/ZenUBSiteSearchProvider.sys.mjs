/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { UrlbarProvider } from "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs";
import { UrlbarShared } from "chrome://browser/content/urlbar/UrlbarShared.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  UrlbarResult: "chrome://browser/content/urlbar/UrlbarResult.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
});

ChromeUtils.defineLazyGetter(lazy, "l10n", () => {
  return new Localization(["browser/zen-general.ftl"], true);
});

const { RESULT_SOURCE, RESULT_TYPE } = UrlbarShared;

/**
 * Answers the site search mode, "@yt cats" and bangs with the site's own
 * results page, and lists the searches for "@" and "!".
 */
export class ZenUrlbarProviderSiteSearch extends UrlbarProvider {
  get name() {
    return "ZenUrlbarProviderSiteSearch";
  }

  /**
   * @returns {Values<typeof UrlbarShared.PROVIDER_TYPE>}
   */
  get type() {
    return UrlbarShared.PROVIDER_TYPE.HEURISTIC;
  }

  #modeSite(queryContext) {
    const { searchMode } = queryContext;
    return searchMode?.source == RESULT_SOURCE.ZEN_SITE_SEARCH
      ? lazy.ZenSiteSearch.getById(searchMode.zenSiteSearch)
      : null;
  }

  #resolve(queryContext) {
    return queryContext.searchMode
      ? null
      : lazy.ZenSiteSearch.resolve(queryContext.searchString);
  }

  async isActive(queryContext) {
    if (queryContext.searchMode) {
      return !!this.#modeSite(queryContext);
    }
    if (!/(^|\s)[@!]/.test(queryContext.searchString)) {
      return false;
    }
    await lazy.ZenSiteSearch.promiseEngines();
    return (
      !!this.#resolve(queryContext) ||
      !!lazy.ZenSiteSearch.complete(queryContext.searchString).length
    );
  }

  getPriority(queryContext) {
    if (queryContext.searchMode) {
      return 0;
    }
    // Once a shortcut names the site, nothing else may see the text: another
    // provider would ask the default search engine for suggestions. A started
    // shortcut shares the list with Firefox's "@" keywords.
    return this.#resolve(queryContext) ? 10 : 1;
  }

  async startQuery(queryContext, addCallback) {
    const site = this.#modeSite(queryContext);
    if (site) {
      addCallback(this, this.#siteResult(site, queryContext.searchString));
      return;
    }
    const resolved = this.#resolve(queryContext);
    if (resolved) {
      const { target, query } = resolved;
      addCallback(
        this,
        target.engineName
          ? this.#engineResult(target, query)
          : this.#siteResult(target, query)
      );
      return;
    }
    const token = queryContext.searchString.trim()[0];
    for (const { target, keywords } of lazy.ZenSiteSearch.complete(
      queryContext.searchString
    )) {
      addCallback(
        this,
        this.#offerResult(
          target,
          keywords.map(keyword => token + keyword)
        )
      );
    }
  }

  #siteResult(site, query) {
    query = query.trim();
    const url = lazy.ZenSiteSearch.urlFor(site, query);
    return new lazy.UrlbarResult({
      type: RESULT_TYPE.URL,
      source: RESULT_SOURCE.ZEN_SITE_SEARCH,
      heuristic: true,
      payload: {
        url,
        title: query
          ? lazy.l10n.formatValueSync("zen-site-search-result", {
              name: site.name,
              query,
            })
          : site.name,
        icon: UrlbarShared.getIconForUrl(url),
      },
    });
  }

  #engineResult({ engineName }, query) {
    return new lazy.UrlbarResult({
      type: RESULT_TYPE.SEARCH,
      source: RESULT_SOURCE.SEARCH,
      heuristic: true,
      payload: {
        engine: engineName,
        query,
        title: query,
        icon: UrlbarShared.ICON.SEARCH_GLASS,
      },
    });
  }

  // A row that starts searching with a site or an engine when it's picked.
  #offerResult(target, keywords) {
    return new lazy.UrlbarResult({
      type: RESULT_TYPE.SEARCH,
      source: target.engineName
        ? RESULT_SOURCE.SEARCH
        : RESULT_SOURCE.ZEN_SITE_SEARCH,
      hideRowLabel: true,
      payload: {
        engine: target.engineName ?? target.name,
        keyword: keywords[0],
        keywords: keywords.join(", "),
        query: "",
        icon: target.engineName
          ? UrlbarShared.ICON.SEARCH_GLASS
          : UrlbarShared.getIconForUrl(lazy.ZenSiteSearch.urlFor(target, "")),
        providesSearchMode: true,
      },
    });
  }
}
