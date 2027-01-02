/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The dialog that adds a search or changes one, in the settings window and in
 * browser windows. `window.arguments[0]` may hold:
 * - `site`: the ZenSite to change
 * - `engineName`: the search engine to change
 * - `url`: what to start with as the address of a new search
 * - `host`: the site a new search is for
 * - `inWindow`: whether a browser window shows it, which draws no title bar
 * - `onSaved`: called with the `name` and the first `keyword` ("@yt")
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  SearchUtils: "moz-src:///toolkit/components/search/SearchUtils.sys.mjs",
  UserSearchEngine:
    "moz-src:///toolkit/components/search/UserSearchEngine.sys.mjs",
});

const {
  isValidSearchUrl,
  makeSearchUrl,
  nameForHost,
  normalizeSearchUrl,
  readSearchUrl,
  searchUrlHost,
  SEARCH_TERMS,
} = ChromeUtils.importESModule("resource:///modules/ZenSiteSearchURL.sys.mjs");
const { ZenSiteSearchUI } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearchUI.sys.mjs"
);
const { parseKeywords, ZenSiteSearch } = ChromeUtils.importESModule(
  "resource:///modules/ZenSiteSearch.sys.mjs"
);

const L10N_PREFIX = "zen-site-search-dialog-";

const { symbol } = ZenSiteSearch;

// Keeps the symbol in front of a shortcut in text that runs from right to left.
const isolate = keyword => `\u2066${symbol}${keyword}\u2069`;

/**
 * @param {UserSearchEngine} engine
 * @returns {string} The address of its results page, with "{searchTerms}".
 */
function engineTemplate(engine) {
  return engine
    .getSubmission("zenSearchTerms")
    .uri.spec.replaceAll("zenSearchTerms", SEARCH_TERMS);
}

class nsZenSiteSearchDialog {
  #args = window.arguments?.[0] ?? {};
  #dialog = document.getElementById("zen-site-search-dialog");
  #url = document.getElementById("zen-site-search-url");
  #name = document.getElementById("zen-site-search-name");
  #keywords = document.getElementById("zen-site-search-keywords");
  #asEngine = document.getElementById("zen-site-search-engine");

  /** The engine being changed. */
  #engine = null;
  /** What readSearchUrl() said about the address, and the part in use. */
  #reading = null;
  #part = null;
  /** The site whose search was looked for in the history, and whether it was
   *  there. */
  #lookup = null;
  /** Fields the user is done with, whose errors may show. */
  #settled = new Set();
  /** Fields the user wrote in, which are no longer filled in. */
  #written = new Set();

  async init() {
    document.getElementById("zen-site-search-symbol").textContent = symbol;
    if (document.readyState != "complete") {
      // The <dialog> makes its buttons once the document is there.
      await new Promise(resolve =>
        window.addEventListener("load", resolve, { once: true })
      );
    }
    await ZenSiteSearch.promiseEngines();
    const { site, engineName, url } = this.#args;
    if (engineName) {
      this.#engine = lazy.SearchService.getEngineByName(engineName);
    }

    document
      .getElementById("zen-site-search-heading")
      .toggleAttribute("hidden", !this.#args.inWindow);
    if (site || this.#engine) {
      this.#setL10n(document.documentElement, "edit");
      this.#setL10n("zen-site-search-heading", "edit-heading");
      document.getElementById("zen-site-search-engine-field").hidden = true;
      // The address is rarely what changes, so there's less room for it.
      document
        .getElementById("zen-site-search-url-details")
        .toggleAttribute("data-compact", true);
      this.#written.add(this.#name).add(this.#keywords);
    }
    if (site) {
      this.#url.value = site.searchUrl.replaceAll(SEARCH_TERMS, "%s");
      this.#name.value = site.name;
      this.#keywords.value = site.keywords.join(", ");
    } else if (this.#engine) {
      this.#initEngine();
    } else {
      this.#url.value = (url ?? "").replaceAll(SEARCH_TERMS, "%s");
    }
    this.#dialog.getButton("extra1").hidden = !site?.modified;
    document.subDialogSetDefaultFocus = isInitialFocus => {
      if (
        isInitialFocus ||
        document.activeElement == document.documentElement
      ) {
        this.#focusFirst();
      }
    };

    this.#listen();
    this.#readUrl();
    await document.l10n.translateFragment(document.documentElement);
    this.#focusFirst();
  }

  #initEngine() {
    const engine = this.#engine;
    this.#name.value = engine.name;
    this.#keywords.value = ZenSiteSearch.getEngineShortcut(engine);
    const isOwn = engine instanceof lazy.UserSearchEngine;
    document.getElementById("zen-site-search-url-field").hidden = !isOwn;
    // The engines that come with the browser keep their name.
    this.#name.disabled = !isOwn;
    if (isOwn) {
      this.#url.value = engineTemplate(engine).replaceAll(SEARCH_TERMS, "%s");
    }
  }

  get #editsUrl() {
    return !document.getElementById("zen-site-search-url-field").hidden;
  }

  /** Whether what is saved is a search engine rather than a site search. */
  get #savesEngine() {
    return !!this.#engine || this.#asEngine.checked;
  }

  get #template() {
    const { template } = this.#reading;
    return (
      template ?? (this.#part && makeSearchUrl(this.#url.value, this.#part))
    );
  }

  #setL10n(element, id, args) {
    if (typeof element == "string") {
      element = document.getElementById(element);
    }
    document.l10n.setAttributes(element, L10N_PREFIX + id, args);
  }

  #listen() {
    const form = document.getElementById("zen-site-search-form");
    form.addEventListener("submit", event => event.preventDefault());
    form.addEventListener("input", event => {
      const { target } = event;
      if (target.name == "zen-site-search-part") {
        this.#part = this.#reading.parts[target.value];
        this.#update();
        return;
      }
      this.#written.add(target);
      if (target == this.#url) {
        if (event.inputType?.startsWith("insertFromPaste")) {
          this.#settled.add(target);
        }
        this.#readUrl();
      } else {
        this.#update();
      }
    });
    form.addEventListener("change", ({ target }) => {
      this.#settled.add(target);
      this.#update();
    });
    document.addEventListener("dialogaccept", event => {
      event.preventDefault();
      this.#save();
    });
    document.addEventListener("dialogextra1", () => {
      ZenSiteSearch.reset(this.#args.site.id);
      window.close();
    });
  }

  #focusFirst() {
    const field =
      this.#editsUrl && !this.#url.value ? this.#url : this.#keywords;
    field.focus();
    field.select();
  }

  #readUrl() {
    this.#reading = readSearchUrl(this.#url.value);
    this.#part = this.#reading.guess;
    this.#lookup = null;
    this.#fillIn();
    this.#showParts();
    this.#update();
    const { error, template, guess } = this.#reading;
    if (!error && !template && !guess) {
      this.#lookUp(searchUrlHost(normalizeSearchUrl(this.#url.value)));
    }
  }

  /** Only a site was given: the user may have searched it before. */
  async #lookUp(host) {
    const reading = this.#reading;
    const [found] = await ZenSiteSearchUI.findInHistory(host);
    if (window.closed || this.#reading != reading) {
      return;
    }
    this.#lookup = { host, isFound: !!found };
    if (found) {
      this.#reading = { ...reading, template: found.template, parts: [] };
      this.#showParts();
    }
    this.#update();
  }

  /** Suggests a name and a shortcut, until the user writes their own. */
  #fillIn() {
    const host = this.#reading.error
      ? this.#args.host
      : searchUrlHost(normalizeSearchUrl(this.#url.value));
    const hostName = host ? nameForHost(host) : "";
    if (!this.#written.has(this.#name)) {
      this.#name.value = hostName;
    }
    if (!this.#written.has(this.#keywords)) {
      this.#keywords.value = ZenSiteSearch.suggestKeyword(hostName);
    }
  }

  #showParts() {
    const { parts } = this.#reading;
    const list = document.getElementById("zen-site-search-parts-list");
    list.replaceChildren(
      ...parts.map((part, index) => {
        const label = document.createElement("label");
        label.className = "zen-site-search-part";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "zen-site-search-part";
        radio.value = index;
        radio.checked = part == this.#part;
        // What pages put in their addresses is only ever shown as text.
        const text = document.createElement("bdi");
        const key = document.createElement("span");
        key.className = "zen-site-search-part-key";
        key.textContent = part.key
          ? `${part.key} ${part.where == "path" ? "/" : "="} `
          : "";
        text.append(key, part.text);
        label.append(radio, text);
        return label;
      })
    );
    document.getElementById("zen-site-search-parts").hidden = !parts.length;
  }

  #showPreview() {
    const template = this.#editsUrl ? this.#template : null;
    const preview = document.getElementById("zen-site-search-preview");
    preview.hidden = !template;
    if (!template) {
      return;
    }
    const address = document.getElementById("zen-site-search-preview-url");
    const { host, protocol } = URL.parse(
      template.replaceAll(SEARCH_TERMS, "a")
    );
    const hostElement = document.createElement("span");
    hostElement.className = "zen-site-search-preview-host";
    hostElement.textContent = (protocol == "http:" ? "http://" : "") + host;
    address.replaceChildren(hostElement);
    template
      .replace(/^[a-z]+:\/\/[^/?#]*/i, "")
      .split(SEARCH_TERMS)
      .forEach((text, index) => {
        if (index) {
          const mark = document.createElement("mark");
          this.#setL10n(mark, "preview-terms");
          address.append(mark);
        }
        address.append(text);
      });
  }

  /* Checking */

  /** @returns {?object} The l10n id, and its arguments, of what is wrong. */
  #urlProblem() {
    if (!this.#editsUrl) {
      return null;
    }
    const { error, template, parts } = this.#reading;
    if (error == "empty") {
      return { id: "url-hint", isHint: true };
    }
    if (error) {
      return { id: `url-${error}` };
    }
    if (template || this.#part) {
      return null;
    }
    if (parts.length) {
      return { id: "url-choose" };
    }
    return this.#lookup
      ? { id: "url-not-found", args: { host: this.#lookup.host } }
      : { id: "url-no-query" };
  }

  #nameProblem() {
    const engineName = this.#name.value.trim();
    if (!engineName) {
      return { id: "name-missing" };
    }
    if (this.#savesEngine) {
      const other = lazy.SearchService.getEngineByName(engineName);
      if (other && other != this.#engine) {
        return { id: "name-taken", args: { name: engineName } };
      }
    }
    return null;
  }

  #keywordsProblem() {
    const { keywords, invalid } = parseKeywords(this.#keywords.value);
    if (invalid) {
      return { id: "keywords-invalid", args: { keyword: invalid } };
    }
    if (!keywords.length && !this.#engine) {
      return { id: "keywords-missing" };
    }
    if (this.#savesEngine && keywords.length > 1) {
      return { id: "keywords-single" };
    }
    for (const keyword of keywords) {
      const owner = ZenSiteSearch.keywordOwner(keyword, {
        id: this.#args.site?.id,
        engineName: this.#engine?.name,
      });
      if (owner) {
        // This can't be right however it goes on, so it shows at once.
        return {
          id: "keywords-taken",
          args: { keyword: isolate(keyword), name: owner },
          isUrgent: true,
        };
      }
    }
    return null;
  }

  #showProblem(input, problem, fallback) {
    const statusElement = document.getElementById(`${input.id}-status`);
    const isError =
      problem &&
      !problem.isHint &&
      (problem.isUrgent || this.#settled.has(input));
    const message = isError || problem?.isHint ? problem : fallback;
    input.setAttribute("aria-invalid", !!isError);
    statusElement.toggleAttribute("data-error", !!isError);
    if (message) {
      this.#setL10n(statusElement, message.id, message.args);
    } else {
      statusElement.removeAttribute("data-l10n-id");
      statusElement.removeAttribute("data-l10n-args");
      statusElement.textContent = "";
    }
    statusElement.hidden = !message;
  }

  #update() {
    let urlProblem = this.#urlProblem();
    const { host } = this.#args;
    if (urlProblem?.isHint && host) {
      urlProblem = { ...urlProblem, id: "url-hint-site", args: { host } };
    }
    const nameProblem = this.#nameProblem();
    const keywordsProblem = this.#keywordsProblem();
    this.#showProblem(
      this.#url,
      urlProblem,
      this.#lookup?.isFound && {
        id: "url-found",
        args: { host: this.#lookup.host },
      }
    );
    this.#showProblem(this.#name, nameProblem, null);

    const [keyword] = parseKeywords(this.#keywords.value).keywords;
    const others = this.#engine
      ? ZenSiteSearch.getEngineKeywords(this.#engine).filter(
          other => other != ZenSiteSearch.getEngineShortcut(this.#engine)
        )
      : [];
    this.#showProblem(
      this.#keywords,
      keywordsProblem,
      keyword
        ? {
            id: "keywords-example",
            args: { keyword: isolate(keyword) },
          }
        : others.length && {
            id: "keywords-others",
            args: { keywords: others.map(isolate).join(", ") },
          }
    );
    this.#showPreview();
    const isReady = !urlProblem && !nameProblem && !keywordsProblem;
    this.#dialog.getButton("accept").disabled = !isReady;
    return isReady;
  }

  /* Saving */

  async #save() {
    this.#settled.add(this.#url).add(this.#name).add(this.#keywords);
    if (!this.#update()) {
      return;
    }
    const newName = this.#name.value.trim();
    const { keywords } = parseKeywords(this.#keywords.value);
    const searchUrl = this.#editsUrl ? this.#template : null;
    if (searchUrl !== null && !isValidSearchUrl(searchUrl)) {
      return;
    }
    // Once is enough.
    this.#dialog.getButton("accept").disabled = true;
    if (this.#savesEngine) {
      await this.#saveEngine(newName, keywords[0] ?? "", searchUrl);
    } else {
      ZenSiteSearch.save({
        id: this.#args.site?.id,
        name: newName,
        keywords,
        searchUrl,
      });
    }
    this.#args.onSaved?.({
      name: newName,
      keyword: keywords.length ? `${symbol}${keywords[0]}` : null,
    });
    window.close();
  }

  async #saveEngine(newName, keyword, url) {
    if (!this.#engine) {
      await lazy.SearchService.addUserEngine({
        name: newName,
        url,
        alias: `@${keyword}`,
      });
      return;
    }
    const engine = this.#engine;
    ZenSiteSearch.setEngineShortcut(engine, keyword);
    if (engine instanceof lazy.UserSearchEngine) {
      engine.rename(newName);
      if (url != engineTemplate(engine)) {
        engine.changeUrl(lazy.SearchUtils.URL_TYPE.SEARCH, url, null);
        engine.updateFavicon();
      }
    }
  }
}

const dialog = new nsZenSiteSearchDialog();
document.mozSubdialogReady = dialog.init().catch(console.error);
