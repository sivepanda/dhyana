/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AppProvidedConfigEngine:
    "moz-src:///toolkit/components/search/ConfigSearchEngine.sys.mjs",
  CustomizableUI:
    "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
  UrlbarTokenizer:
    "moz-src:///browser/components/urlbar/UrlbarTokenizer.sys.mjs",
  UserSearchEngine:
    "moz-src:///toolkit/components/search/UserSearchEngine.sys.mjs",
  ZenSiteSearch: "resource:///modules/ZenSiteSearch.sys.mjs",
  ZenSiteSearchUI: "resource:///modules/ZenSiteSearchUI.sys.mjs",
  SITE_SEARCH_DIALOG_URL: "resource:///modules/ZenSiteSearchUI.sys.mjs",
});

const kSearchEngineTopic = "browser-search-engine-modified";
const kSuggestionsPref = "browser.search.suggest.enabled";
const kUrlbarSuggestionsPref = "browser.urlbar.suggest.searches";
const kSiteSearchTopic = "zen-site-search-changed";
const kMaxSuggested = 5;
const kAddEngineDialogURL = "chrome://browser/content/search/addEngine.xhtml";

export class ZenSettingsSearch {
  /** What each row was made from, by the row's id. */
  #rowStates = new Map();
  #isUpdating = false;

  constructor(settings) {
    this.settings = settings;
    this.#initSuggestions();
    this.#initSearchEngines();
  }

  get actions() {
    return {
      "search-add": () =>
        this.settings.openDialog(lazy.SITE_SEARCH_DIALOG_URL, {}),
      "search-restore-defaults": () => this.#restoreDefaults(),
    };
  }

  async #restoreDefaults() {
    const [title, body, confirmLabel, cancelLabel] =
      await document.l10n.formatValues([
        "zen-settings-window-search-restore-title",
        "zen-settings-window-search-restore-body",
        "zen-settings-window-search-restore-confirm",
        "zen-settings-window-search-restore-cancel",
      ]);
    if (this.settings.confirm(title, body, confirmLabel, cancelLabel)) {
      lazy.ZenSiteSearch.resetAll();
      await lazy.SearchService.restoreDefaultEngines();
    }
  }

  #initSuggestions() {
    const toggle = document.getElementById("zen-settings-search-suggestions");
    // Like about:preferences, only control both prefs when the address bar
    // is the only search field.
    const hasSearchBar = () =>
      !!lazy.CustomizableUI.getPlacementOfWidget("search-container");
    this.settings.watchPrefs([kSuggestionsPref, kUrlbarSuggestionsPref], () => {
      const separate = hasSearchBar();
      toggle.pressed =
        Services.prefs.getBoolPref(kSuggestionsPref) &&
        (separate || Services.prefs.getBoolPref(kUrlbarSuggestionsPref));
      toggle.disabled =
        Services.prefs.prefIsLocked(kSuggestionsPref) ||
        (!separate && Services.prefs.prefIsLocked(kUrlbarSuggestionsPref));
    });
    toggle.addEventListener("toggle", () => {
      const { pressed } = toggle;
      if (!hasSearchBar()) {
        Services.prefs.setBoolPref(kUrlbarSuggestionsPref, pressed);
      }
      Services.prefs.setBoolPref(kSuggestionsPref, pressed);
    });
  }

  #initSearchEngines() {
    const list = document.getElementById("zen-settings-search-engine");
    list.addEventListener("command", async () => {
      const engine = lazy.SearchService.getEngineById(list.value);
      if (engine) {
        await lazy.SearchService.setDefault(
          engine,
          lazy.SearchService.CHANGE_REASON.USER
        );
      }
    });

    const searches = document.getElementById("zen-settings-searches");
    searches.addEventListener("toggle", event => {
      const { site, engine } = this.#searchForEvent(event);
      if (site) {
        lazy.ZenSiteSearch.setEnabled(site.id, event.target.pressed);
      } else if (engine) {
        engine.hidden = !event.target.pressed;
      }
    });
    searches.addEventListener("click", event => {
      const button = event.target.closest(".zen-settings-icon-button");
      if (button) {
        this.#onButton(button.dataset.command, this.#searchForEvent(event));
      }
    });
    document.getElementById("zen-settings-search-add").hidden =
      !Services.policies.isAllowed("installSearchEngine");

    this.settings.watchTopics([kSearchEngineTopic], () =>
      this.#updateEngines()
    );
    this.settings.watchTopics([kSiteSearchTopic], () => this.#updateRows());
    this.settings.watchPrefs([lazy.ZenSiteSearch.SYMBOL_PREF], () => {
      this.#updateSymbol();
      this.#updateRows();
    });
    this.settings.watchPrefs([lazy.ZenSiteSearchUI.OFFER_PREF], () =>
      this.#updateSuggested()
    );
    this.#updateEngines();
  }

  // The texts that show what to type follow the symbol.
  #updateSymbol() {
    const { symbol } = lazy.ZenSiteSearch;
    // Also when the pref holds something else.
    document.getElementById("zen-settings-site-search-symbol").value =
      symbol == "!" ? "exclamation" : "at";
    for (const [id, l10nId, args] of [
      [
        "zen-settings-site-search-symbol-description",
        "zen-settings-window-site-search-symbol-description",
        // Isolated, so the symbol stays in front in right-to-left text.
        { shortcut: `\u2066${symbol}yt\u2069` },
      ],
      [
        "zen-settings-site-search-key-description",
        "zen-settings-window-site-search-key-description",
        { symbol },
      ],
      [
        "zen-settings-searches-description",
        "zen-settings-window-searches-description",
        { symbol },
      ],
    ]) {
      document.l10n.setAttributes(document.getElementById(id), l10nId, args);
    }
  }

  #searchForEvent(event) {
    const row = event.target.closest(".zen-settings-search");
    if (!row) {
      return {};
    }
    return row.classList.contains("zen-settings-engine")
      ? { engine: lazy.SearchService.getEngineById(row.dataset.id) }
      : {
          site: lazy.ZenSiteSearch.getAll().find(
            site => site.id == row.dataset.id
          ),
        };
  }

  #onButton(command, { site, engine }) {
    switch (command) {
      case "edit":
        if (site) {
          this.settings.openDialog(lazy.SITE_SEARCH_DIALOG_URL, { site });
        } else if (
          engine instanceof lazy.UserSearchEngine &&
          engine.getSubmission("a").postData
        ) {
          // Only Firefox's own dialog can edit what is sent to these.
          this.settings.openDialog(kAddEngineDialogURL, {
            mode: "EDIT",
            engine,
          });
        } else if (engine) {
          this.settings.openDialog(lazy.SITE_SEARCH_DIALOG_URL, {
            engineName: engine.name,
          });
        }
        break;
      case "reset":
        lazy.ZenSiteSearch.reset(site.id);
        break;
      case "remove":
        if (site) {
          lazy.ZenSiteSearch.remove(site.id);
        } else if (engine) {
          lazy.SearchService.removeEngine(
            engine,
            lazy.SearchService.CHANGE_REASON.USER
          );
        }
        break;
    }
  }

  async #updateEngines() {
    const list = document.getElementById("zen-settings-search-engine");
    let engines, current, icons;
    try {
      engines = await lazy.SearchService.getEngines();
      current = await lazy.SearchService.getDefault();
      icons = await Promise.all(
        engines.map(engine => engine.getIconURL(32).catch(() => null))
      );
    } catch (ex) {
      console.error("Failed to list the search engines", ex);
      return;
    }
    if (window.closed) {
      return;
    }

    list.removeAllItems();
    for (const [index, engine] of engines.entries()) {
      if (!engine.hidden) {
        const item = list.appendItem(engine.name, engine.id);
        item.className = "menuitem-iconic";
        item.setAttribute(
          "image",
          icons[index] ?? "chrome://global/skin/icons/search-glass.svg"
        );
      }
    }
    list.value = current?.id ?? "";
    this.#updateRows();
  }

  /* The list */

  /** Brings the rows up to date, once for changes that come together. */
  #updateRows() {
    if (this.#isUpdating) {
      return;
    }
    this.#isUpdating = true;
    Promise.resolve().then(async () => {
      let engines, current;
      try {
        // Shortcuts of engines that were just changed count as well.
        await lazy.ZenSiteSearch.promiseEngines();
        engines = await lazy.SearchService.getEngines();
        current = await lazy.SearchService.getDefault();
      } catch (ex) {
        console.error("Failed to list the search engines", ex);
        engines = [];
      } finally {
        this.#isUpdating = false;
      }
      const sites = lazy.ZenSiteSearch.getAll();
      const [own, engineRows, builtIn, local] = await Promise.all([
        this.#describeSites(sites.filter(site => !site.builtIn)),
        this.#describeEngines(engines, current),
        this.#describeSites(sites.filter(site => site.builtIn)),
        this.#describeLocal(),
      ]);
      if (window.closed) {
        return;
      }
      this.#renderList("zen-settings-own-searches", own);
      this.#renderList("zen-settings-search-engines", engineRows);
      this.#renderList("zen-settings-site-searches", builtIn);
      this.#renderList("zen-settings-local-searches", local);
      this.#updateSuggested();
    });
  }

  /** Sites that were searched, and could be added. */
  async #updateSuggested() {
    const offers = (await lazy.ZenSiteSearchUI.findInHistory()).slice(
      0,
      kMaxSuggested
    );
    const icons = await Promise.all(
      offers.map(offer => lazy.ZenSiteSearchUI.getIcon(offer.host))
    );
    if (window.closed) {
      return;
    }
    const group = document.getElementById("zen-settings-suggested-searches");
    const card = group.querySelector(".zen-settings-card");
    const hadFocus = card.contains(document.activeElement);
    card.replaceChildren(
      ...offers.map((offer, index) => {
        const row = document.createElement("div");
        row.className = "zen-settings-row zen-settings-search";
        row.dataset.host = offer.host;
        const button = document.createElement("button");
        button.className = "zen-settings-button";
        document.l10n.setAttributes(
          button,
          "zen-settings-window-search-suggested-add",
          { name: offer.name }
        );
        button.addEventListener("click", () => {
          button.disabled = true;
          lazy.ZenSiteSearchUI.addOffer(offer).catch(console.error);
        });
        row.append(
          this.#createIcon({ name: offer.name, icon: icons[index] }),
          this.#createText({ name: offer.name, description: offer.host }),
          button
        );
        return row;
      })
    );
    group.hidden = !offers.length;
    if (hadFocus) {
      (
        card.querySelector("button") ??
        document.getElementById("zen-settings-search-add")
      ).focus();
    }
  }

  /** "@history" and the like, which can't be changed. */
  async #describeLocal() {
    const keywords = await lazy.UrlbarTokenizer.getL10nRestrictKeywords();
    return lazy.UrlbarShared.LOCAL_SEARCH_MODES.filter(({ restrict }) =>
      keywords.get(restrict)?.some(Boolean)
    ).map(({ restrict, icon }) => {
      const names = keywords.get(restrict).filter(Boolean);
      return {
        id: `local-${restrict}`,
        isLocal: true,
        name: names[0],
        descriptionId: "zen-settings-window-searches-local",
        icon,
        keywords: names.map(keyword => keyword.toLowerCase()),
        enabled: true,
      };
    });
  }

  #describeSites(sites) {
    return Promise.all(
      sites.map(async site => {
        const { host } = new URL(lazy.ZenSiteSearch.urlFor(site, ""));
        const domain = host.replace(/^www\./, "");
        return {
          id: site.id,
          name: site.name,
          description: domain,
          icon: await lazy.ZenSiteSearchUI.getIcon(domain),
          color: site.color,
          keywords: site.keywords,
          conflict: this.#conflictOf(site.enabled, site.keywords, {
            id: site.id,
          }),
          enabled: site.enabled,
          command:
            (!site.builtIn && "remove") || (site.modified && "reset") || null,
        };
      })
    );
  }

  #describeEngines(engines, current) {
    return Promise.all(
      engines.map(async engine => {
        const keywords = lazy.ZenSiteSearch.getEngineKeywords(engine);
        return {
          id: engine.id,
          isEngine: true,
          name: engine.name,
          descriptionId:
            engine == current ? "zen-settings-window-searches-default" : null,
          description: engine == current ? null : engine.searchUrlDomain,
          icon:
            (await engine.getIconURL(32).catch(() => null)) ??
            "chrome://global/skin/icons/search-glass.svg",
          keywords,
          conflict: this.#conflictOf(!engine.hidden, keywords, {
            engineName: engine.name,
          }),
          enabled: !engine.hidden,
          isLocked: engine == current,
          command:
            engine instanceof lazy.AppProvidedConfigEngine ? null : "remove",
        };
      })
    );
  }

  // The first shortcut that leads to another search, and that search.
  #conflictOf(enabled, keywords, except) {
    if (!enabled) {
      return null;
    }
    for (const keyword of keywords) {
      const target = lazy.ZenSiteSearch.findByKeyword(keyword);
      const isOwn = except.id
        ? target?.id == except.id
        : target?.engineName == except.engineName;
      if (target && !isOwn) {
        return {
          keyword: `\u2066${lazy.ZenSiteSearch.symbol}${keyword}\u2069`,
          name: target.name ?? target.engineName,
        };
      }
    }
    return null;
  }

  // Replaces only the rows that changed, so the others keep their state.
  #renderList(listId, entries) {
    const list = document.getElementById(listId);
    const { symbol } = lazy.ZenSiteSearch;
    const rows = new Map([...list.children].map(row => [row.dataset.id, row]));
    const isFirstTime = !list.hasAttribute("data-ready");
    const { activeElement } = document;
    const focusedRow = activeElement?.closest(".zen-settings-search");
    const focusedPart = activeElement?.dataset.command;
    const position = [...list.children].indexOf(focusedRow);

    list.replaceChildren(
      ...entries.map(entry => {
        const { enabled, isLocked, ...rest } = entry;
        const state = JSON.stringify([rest, symbol]);
        let row = rows.get(entry.id);
        if (!row || this.#rowStates.get(entry.id) != state) {
          const isNew = !row && !isFirstTime;
          row = this.#createRow(entry, symbol);
          row.toggleAttribute("data-new", isNew);
          this.#rowStates.set(entry.id, state);
        }
        const toggle = row.querySelector("moz-toggle");
        if (toggle) {
          toggle.pressed = enabled;
          toggle.disabled = !!isLocked;
        }
        row.toggleAttribute("data-off", !enabled);
        return row;
      })
    );
    list.setAttribute("data-ready", "");

    if (position >= 0 && !list.contains(document.activeElement)) {
      const row =
        [...list.children].find(
          child => child.dataset.id == focusedRow.dataset.id
        ) ?? list.children[Math.min(position, list.children.length - 1)];
      (
        row?.querySelector(`[data-command="${focusedPart}"]`) ??
        row?.querySelector('[data-command="edit"]')
      )?.focus();
    }
  }

  #createRow(entry, symbol) {
    const row = document.createElement("div");
    row.className = "zen-settings-row zen-settings-search";
    row.classList.toggle("zen-settings-engine", !!entry.isEngine);
    row.dataset.id = entry.id;
    row.role = "group";
    row.ariaLabel = entry.name;

    const shortcuts = document.createElement("span");
    shortcuts.className = "zen-settings-search-shortcuts";
    shortcuts.dir = "ltr";
    // Two fit.
    for (const keyword of entry.keywords.slice(0, 2)) {
      const shortcut = document.createElement("kbd");
      shortcut.textContent = symbol + keyword;
      shortcuts.append(shortcut);
    }

    row.append(this.#createIcon(entry), this.#createText(entry), shortcuts);
    if (!entry.isLocal) {
      row.append(...this.#createControls(entry));
    }
    return row;
  }

  #createIcon(entry) {
    let icon;
    if (entry.icon) {
      icon = document.createElement("img");
      icon.src = entry.icon;
      icon.alt = "";
    } else {
      // Nothing is fetched for a site that was never visited.
      icon = document.createElement("span");
      icon.className = "zen-settings-search-initial";
      icon.textContent = [...entry.name][0].toUpperCase();
      icon.ariaHidden = "true";
      if (entry.color) {
        icon.style.setProperty("--zen-settings-search-color", entry.color);
      }
    }
    icon.classList.add("zen-settings-row-icon");
    return icon;
  }

  #createText(entry) {
    const text = document.createElement("span");
    text.className = "zen-settings-row-text";
    const title = document.createElement("span");
    title.textContent = entry.name;
    const description = document.createElement("span");
    description.className = "zen-settings-row-description";
    if (entry.conflict) {
      description.setAttribute("data-warning", "");
      document.l10n.setAttributes(
        description,
        "zen-settings-window-searches-conflict",
        entry.conflict
      );
    } else if (entry.descriptionId) {
      document.l10n.setAttributes(description, entry.descriptionId);
    } else {
      description.textContent = entry.description;
    }
    text.append(title, description);
    return text;
  }

  #createControls(entry) {
    const command = this.settings.createIconButton(
      entry.command == "reset" ? "arrow-rotate-anticlockwise" : "trash",
      `zen-settings-window-searches-${entry.command ?? "remove"}`
    );
    command.dataset.command = entry.command ?? "";
    // Its place stays, so what is next to it lines up.
    command.classList.toggle("zen-settings-search-no-command", !entry.command);
    if (entry.command == "remove") {
      command.classList.add("zen-settings-row-remove");
    }
    const edit = this.settings.createIconButton(
      "settings",
      "zen-settings-window-searches-edit"
    );
    edit.dataset.command = "edit";

    const toggle = document.createElement("moz-toggle");
    toggle.className = "zen-settings-toggle";
    toggle.dataset.command = "toggle";
    toggle.ariaLabel = entry.name;

    return [command, edit, toggle];
  }
}
