/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
  ZenSiteSearchUI: "resource:///modules/ZenSiteSearchUI.sys.mjs",
});

// Pages that search while the user types change their address all the time.
const SETTLE_MS = 1000;
const ENGINES_TOPIC = "browser-search-engine-modified";
// Kept with the site's other settings, so it goes when those are cleared.
const OFFERED_SETTING = "zen.site-search.offered";

/**
 * Offers to add a search for the site the user is searching: a button in the
 * address bar, which stands out at the second search, once for each site.
 */
export class ZenSiteSearchOffer {
  #window;
  #button;
  #offer = null;
  #timer = null;
  /** host -> what was searched for there, in this window. */
  #searches = new Map();

  constructor(window) {
    this.#window = window;
    const { document, gBrowser } = window;
    const fragment = window.MozXULElement.parseXULToFragment(`
      <hbox id="zen-add-site-search-button"
            class="urlbar-page-action"
            role="button"
            hidden="true">
        <image class="urlbar-icon"/>
      </hbox>
    `);
    this.#button = fragment.firstElementChild;
    document.getElementById("page-action-buttons").after(fragment);
    this.#button.addEventListener("click", event => {
      if (event.button == 0) {
        this.#add(this.#offer);
      }
    });

    const update = () => this.#update();
    gBrowser.addTabsProgressListener(this);
    gBrowser.tabContainer.addEventListener("TabSelect", update);
    const topics = [lazy.ZenSiteSearch.CHANGED_TOPIC, ENGINES_TOPIC];
    for (const topic of topics) {
      Services.obs.addObserver(update, topic);
    }
    Services.prefs.addObserver(lazy.ZenSiteSearchUI.OFFER_PREF, update);
    window.addEventListener(
      "unload",
      () => {
        window.clearTimeout(this.#timer);
        for (const topic of topics) {
          Services.obs.removeObserver(update, topic);
        }
        Services.prefs.removeObserver(lazy.ZenSiteSearchUI.OFFER_PREF, update);
      },
      { once: true }
    );
    this.#update();
  }

  onLocationChange(browser, webProgress) {
    if (
      webProgress.isTopLevel &&
      browser == this.#window.gBrowser.selectedBrowser
    ) {
      this.#update();
    }
  }

  onStateChange(browser, webProgress, _request, flags) {
    // By now a page has said which search engine it has.
    if (
      flags & Ci.nsIWebProgressListener.STATE_STOP &&
      webProgress.isTopLevel &&
      browser == this.#window.gBrowser.selectedBrowser
    ) {
      this.#update();
    }
  }

  async #update() {
    await lazy.ZenSiteSearch.promiseEngines();
    const window = this.#window;
    if (window.closed) {
      return;
    }
    const offer = lazy.ZenSiteSearchUI.getOffer(window);
    if (this.#offer?.host != offer?.host) {
      this.#button.removeAttribute("showing");
    }
    this.#offer = offer;
    this.#button.hidden = !offer;
    window.clearTimeout(this.#timer);
    if (!offer) {
      return;
    }
    window.document.l10n.setAttributes(
      this.#button,
      "zen-site-search-add-button",
      { name: offer.name }
    );
    if (offer.text) {
      const { spec } = window.gBrowser.currentURI;
      this.#timer = window.setTimeout(() => {
        if (window.gBrowser.currentURI.spec == spec) {
          this.#onSearch(offer);
        }
      }, SETTLE_MS);
    }
  }

  async #onSearch(offer) {
    const text = offer.text.toLowerCase();
    const before = this.#searches.get(offer.host) ?? [];
    if (!before.includes(text)) {
      this.#searches.set(offer.host, [...before, text].slice(-5));
    }
    // More of the same words is the same search.
    const isAnother = before.some(
      other => !other.startsWith(text) && !text.startsWith(other)
    );
    if (!isAnother || (await this.#wasOffered(offer.host))) {
      return;
    }
    if (this.#offer?.host != offer.host || this.#window.closed) {
      return;
    }
    this.#contentPrefs.set(offer.host, OFFERED_SETTING, true, null);
    // Also keeps it in sight where buttons only show on hover.
    this.#button.setAttribute("showing", "true");
  }

  get #contentPrefs() {
    return Cc["@mozilla.org/content-pref/service;1"].getService(
      Ci.nsIContentPrefService2
    );
  }

  #wasOffered(host) {
    return new Promise(resolve => {
      let found = false;
      this.#contentPrefs.getByDomainAndName(host, OFFERED_SETTING, null, {
        handleResult: () => (found = true),
        handleCompletion: () => resolve(found),
      });
    });
  }

  async #add(offer) {
    if (!offer) {
      return;
    }
    // Once is enough.
    this.#offer = null;
    this.#button.hidden = true;
    this.#button.removeAttribute("showing");
    if (!(await lazy.ZenSiteSearchUI.addOffer(offer, this.#window))) {
      this.#update();
    }
  }
}
