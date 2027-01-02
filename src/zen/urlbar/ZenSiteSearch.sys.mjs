/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  fillSearchUrl,
  isValidSearchUrl,
  nameForHost,
  searchUrlHost,
} from "resource:///modules/ZenSiteSearchURL.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ConfigSearchEngine:
    "moz-src:///toolkit/components/search/ConfigSearchEngine.sys.mjs",
  JSONFile: "resource://gre/modules/JSONFile.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
});

const DUMP_URL = "resource:///modules/zen/urlbar/ZenSiteSearchDump.json";
const FILE_NAME = "zen-site-searches.json";
const SYMBOL_PREF = "zen.urlbar.site-search.symbol";
const CHANGED_TOPIC = "zen-site-search-changed";
const CUSTOM_ID_PREFIX = "custom-";
const MAX_NAME_LENGTH = 60;
const MAX_KEYWORD_LENGTH = 30;
// Short ones people know from bangs, which the dump doesn't have.
const EXTRA_KEYWORDS = { wikipedia: ["w"] };
// The same for the engines that come with the browser, by the engine's id. They
// give way to everything else that has the shortcut.
const ENGINE_SHORTCUTS = {
  bing: "b",
  ddg: "d",
  ecosia: "e",
  google: "g",
  qwant: "q",
  startpage: "s",
};
const VALID_KEYWORD = /^[\p{L}\p{N}][\p{L}\p{N}_.+#-]*$/u;

/**
 * @typedef {object} ZenSite
 * @property {string} id - Stays the same when the dump is updated.
 * @property {string} name - Shown as is, in every language.
 * @property {string[]} domains - Hosts without a leading "www.".
 * @property {string[]} keywords - Typing one of them offers the search.
 * @property {string} searchUrl - Holds "{searchTerms}" where the query goes.
 * @property {?string} color - "#rrggbb", for the sites that come with Zen.
 * @property {boolean} enabled - Whether the address bar offers it.
 * @property {boolean} builtIn - Whether it comes with Zen.
 * @property {boolean} modified - Whether the user changed a built-in one.
 */

/**
 * @typedef {object} ZenSearchEngineMatch
 * @property {string} engineName - An installed search engine.
 * @property {string[]} keywords - Its shortcuts, without the symbol.
 */

// A shortcut of an engine is stored with "@", whichever symbol is chosen.
function aliasesOf(engine) {
  const aliases = engine.aliases
    .filter(Boolean)
    .map(alias => alias.replace(/^@/, "").toLowerCase());
  // The user's own is the first one. The engine's come in any order.
  const own = engine.alias ? aliases.splice(0, 1) : [];
  aliases.sort((a, b) => a.length - b.length);
  return [...new Set([...own, ...aliases])];
}

function isValidDumpSite(site) {
  return (
    typeof site?.id == "string" &&
    typeof site.name == "string" &&
    /^#[0-9a-f]{6}$/i.test(site.color) &&
    Array.isArray(site.domains) &&
    Array.isArray(site.keywords) &&
    isValidSearchUrl(site.searchUrl) &&
    site.searchUrl.startsWith("https:")
  );
}

function isObject(value) {
  return !!value && typeof value == "object" && !Array.isArray(value);
}

function normalizeDomain(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
}

function cleanName(name) {
  return typeof name == "string"
    ? name
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim()
        .slice(0, MAX_NAME_LENGTH)
    : "";
}

/**
 * @param {string|string[]} value - Shortcuts as the user typed them, with or
 *   without "@" or "!".
 * @returns {{keywords: string[], invalid: ?string}} The shortcuts, and the
 *   first one that can't be used.
 */
export function parseKeywords(value) {
  const keywords = new Set();
  let invalid = null;
  for (const word of [value]
    .flat()
    .join(" ")
    .split(/[\s,]+/)) {
    const keyword = word.replace(/^[@!]+/, "").toLowerCase();
    if (!keyword) {
      continue;
    }
    if (VALID_KEYWORD.test(keyword) && keyword.length <= MAX_KEYWORD_LENGTH) {
      keywords.add(keyword);
    } else {
      invalid ??= keyword;
    }
  }
  return { keywords: [...keywords], invalid };
}

/**
 * The searches that start from the address bar: the sites that come with Zen,
 * the user's own, and the installed search engines.
 */
class nsZenSiteSearch {
  /** @type {?ZenSite[]} The user's own first, then those of the dump. */
  #sites = null;
  #dump = null;
  #file = null;
  #byKeyword = new Map();
  #byDomain = new Map();
  /** Where all engines search, also the hidden ones. */
  #engineDomains = new Set();
  /** What nameForHost() calls the sites of those the browser brings. */
  #engineSites = new Set();

  #enginesPromise = null;
  #visibleEngines = [];
  /** @type {ZenSearchEngineMatch[]} */
  #engines = [];
  #engineByKeyword = new Map();
  #engineByDomain = new Map();

  QueryInterface = ChromeUtils.generateQI([
    "nsIObserver",
    "nsISupportsWeakReference",
  ]);

  get CHANGED_TOPIC() {
    return CHANGED_TOPIC;
  }

  /** What shortcuts start with in the address bar, "@" or "!". */
  get symbol() {
    return Services.prefs.getStringPref(SYMBOL_PREF, "at") == "exclamation"
      ? "!"
      : "@";
  }

  get SYMBOL_PREF() {
    return SYMBOL_PREF;
  }

  /* Search engines */

  observe() {
    this.#enginesPromise = this.#refreshEngines();
  }

  /**
   * @returns {Promise} Resolves once the search engines are known.
   */
  promiseEngines() {
    if (!this.#enginesPromise) {
      Services.obs.addObserver(this, "browser-search-engine-modified", true);
      this.#enginesPromise = this.#refreshEngines();
    }
    return this.#enginesPromise;
  }

  async #refreshEngines() {
    try {
      const engines = await lazy.SearchService.getEngines();
      this.#engineSites.clear();
      this.#engineDomains.clear();
      for (const engine of engines) {
        const domain = engine.searchUrlDomain;
        if (domain) {
          this.#engineDomains.add(normalizeDomain(domain));
          if (engine instanceof lazy.ConfigSearchEngine) {
            this.#engineSites.add(nameForHost(domain));
          }
        }
      }
      this.#visibleEngines = engines.filter(engine => !engine.hideOneOffButton);
    } catch (e) {
      console.error("Could not list the search engines:", e);
      this.#visibleEngines = [];
    }
    this.#sites = null;
  }

  #loadEngines() {
    this.#engineByKeyword.clear();
    this.#engineByDomain.clear();
    this.#engines = this.#visibleEngines.map(engine => {
      const match = {
        engineName: engine.name,
        keywords: this.#keywordsOf(engine),
      };
      // Without the symbol, a single letter is only the start of a word.
      for (const keyword of [engine.name.toLowerCase(), ...aliasesOf(engine)]) {
        this.#engineByKeyword.set(keyword, match);
      }
      this.#engineByDomain.set(normalizeDomain(engine.searchUrlDomain), match);
      return match;
    });
  }

  #keywordsOf(engine) {
    const aliases = aliasesOf(engine);
    const shortcut = ENGINE_SHORTCUTS[engine.id];
    const isOffered =
      shortcut &&
      !engine.alias &&
      this.#data.engines[engine.id]?.shortcut !== false &&
      !this.#byKeyword.has(shortcut) &&
      !this.#visibleEngines.some(other => aliasesOf(other).includes(shortcut));
    return isOffered ? [shortcut, ...aliases] : aliases;
  }

  /**
   * @param {SearchEngine} engine - Also one that is hidden.
   * @returns {string[]} The shortcuts that search with it, without the symbol.
   *   The one the user can change comes first, if there is one.
   */
  getEngineKeywords(engine) {
    this.#ensureLoaded();
    return this.#keywordsOf(engine);
  }

  /**
   * What Firefox knows an engine by, in its list for "@" and in "@google cats".
   *
   * @param {SearchEngine} engine
   * @returns {string[]} With the symbol. Without those a site has.
   */
  getTokenAliases(engine) {
    return this.getEngineKeywords(engine)
      .filter(keyword => !this.#byKeyword.has(keyword))
      .map(keyword => this.symbol + keyword);
  }

  /**
   * @param {SearchEngine} engine
   * @returns {string} The shortcut the user can change, or "".
   */
  getEngineShortcut(engine) {
    const [keyword] = this.getEngineKeywords(engine);
    return engine.alias || keyword == ENGINE_SHORTCUTS[engine.id]
      ? (keyword ?? "")
      : "";
  }

  /**
   * Changes the shortcut of an engine. Those it comes with stay as well.
   *
   * @param {SearchEngine} engine
   * @param {string} keyword - Without the symbol. "" for none.
   */
  setEngineShortcut(engine, keyword) {
    if (keyword == this.getEngineShortcut(engine)) {
      return;
    }
    const original = ENGINE_SHORTCUTS[engine.id];
    const isOriginal = !!original && keyword == original;
    if (original) {
      const { engines } = this.#data;
      if (isOriginal) {
        delete engines[engine.id];
      } else {
        engines[engine.id] = { shortcut: false };
      }
    }
    // An alias without "@" also searches when it's typed on its own. Which
    // kind it is was the user's choice.
    const isToken = !engine.alias || engine.alias.startsWith("@");
    engine.alias =
      isOriginal || !keyword ? "" : `${isToken ? "@" : ""}${keyword}`;
    this.#changed();
  }

  /* Storage */

  get #data() {
    if (!this.#file) {
      this.#file = new lazy.JSONFile({
        path: PathUtils.join(PathUtils.profileDir, FILE_NAME),
        dataPostProcessor: data => ({
          version: 1,
          custom: Array.isArray(data?.custom) ? data.custom : [],
          builtIn: isObject(data?.builtIn) ? data.builtIn : {},
          engines: isObject(data?.engines) ? data.engines : {},
        }),
      });
      this.#file.ensureDataReady();
    }
    return this.#file.data;
  }

  #readDump() {
    if (!this.#dump) {
      this.#dump = new Map();
      try {
        const { sites } = JSON.parse(
          Cu.readUTF8URI(Services.io.newURI(DUMP_URL))
        );
        for (const site of sites) {
          if (isValidDumpSite(site) && !this.#dump.has(site.id)) {
            this.#dump.set(site.id, {
              id: site.id,
              name: site.name,
              color: site.color,
              searchUrl: site.searchUrl,
              domains: site.domains.map(domain =>
                normalizeDomain(String(domain))
              ),
              keywords: parseKeywords([
                ...site.keywords,
                ...(EXTRA_KEYWORDS[site.id] ?? []),
              ]).keywords,
            });
          }
        }
      } catch (e) {
        console.error("Could not read the site search dump:", e);
      }
    }
    return this.#dump;
  }

  // What the file says about a site, without what can't be used: it could have
  // been edited, damaged, or written by another version.
  #readStored(stored) {
    if (!isObject(stored)) {
      return null;
    }
    const site = {};
    const name = cleanName(stored.name);
    if (name) {
      site.name = name;
    }
    if (Array.isArray(stored.keywords)) {
      site.keywords = parseKeywords(
        stored.keywords.filter(keyword => typeof keyword == "string")
      ).keywords;
    }
    if (isValidSearchUrl(stored.searchUrl)) {
      site.searchUrl = stored.searchUrl;
    }
    return site;
  }

  #ensureLoaded() {
    if (this.#sites) {
      return;
    }
    const { custom, builtIn } = this.#data;
    const sites = new Map();
    for (const stored of custom) {
      const site = this.#readStored(stored);
      if (
        site?.name &&
        site.searchUrl &&
        typeof stored.id == "string" &&
        stored.id.startsWith(CUSTOM_ID_PREFIX) &&
        !sites.has(stored.id)
      ) {
        sites.set(stored.id, {
          id: stored.id,
          color: null,
          keywords: [],
          ...site,
          domains: [searchUrlHost(site.searchUrl)],
          enabled: stored.enabled !== false,
          builtIn: false,
          modified: false,
        });
      }
    }
    for (const original of this.#readDump().values()) {
      const stored = Object.hasOwn(builtIn, original.id)
        ? builtIn[original.id]
        : null;
      const changes = this.#readStored(stored) ?? {};
      const site = {
        ...original,
        ...changes,
        enabled: stored?.enabled !== false,
        builtIn: true,
        modified: !!Object.keys(changes).length,
      };
      if (changes.searchUrl) {
        site.domains = [
          ...new Set([...original.domains, searchUrlHost(changes.searchUrl)]),
        ];
      }
      sites.set(site.id, site);
    }

    this.#sites = [...sites.values()];
    this.#byKeyword.clear();
    this.#byDomain.clear();
    // What the user made or changed wins over what Zen brings.
    const enabled = this.#sites.filter(site => site.enabled);
    for (const site of [
      ...enabled.filter(({ builtIn: isBuiltIn }) => !isBuiltIn),
      ...enabled.filter(({ modified }) => modified),
      ...enabled,
    ]) {
      for (const keyword of site.keywords) {
        this.#byKeyword.getOrInsert(keyword, site);
      }
      for (const domain of site.domains) {
        this.#byDomain.getOrInsert(domain, site);
      }
    }
    this.#loadEngines();
  }

  #changed() {
    this.#sites = null;
    this.#file.saveSoon();
    Services.obs.notifyObservers(null, CHANGED_TOPIC);
  }

  /** Writes the file and forgets it. The next use reads it again. For tests. */
  async unload() {
    await this.#file?.finalize();
    this.#file = null;
    this.#sites = null;
  }

  /* The list */

  /**
   * @returns {ZenSite[]} Every site, also those that are turned off.
   */
  getAll() {
    this.#ensureLoaded();
    return this.#sites.map(site => ({ ...site }));
  }

  /**
   * @param {string} id
   * @returns {?ZenSite} The site, unless it's gone or turned off.
   */
  getById(id) {
    this.#ensureLoaded();
    return this.#sites.find(site => site.id == id && site.enabled) ?? null;
  }

  /**
   * @param {string} host
   * @returns {?ZenSite} The search for a site, also one that is turned off.
   */
  getForHost(host) {
    this.#ensureLoaded();
    const domain = normalizeDomain(host);
    return (
      this.#byDomain.get(domain) ??
      this.#sites.find(site => site.domains.includes(domain)) ??
      null
    );
  }

  /**
   * Says whether there is nothing to gain from offering a search for a site:
   * it, or the site it belongs to, already has one, also if that's turned off.
   *
   * @param {string} host
   * @returns {boolean}
   */
  isCovered(host) {
    this.#ensureLoaded();
    // Those the browser brings have many addresses, such as google.de.
    if (this.#engineSites.has(nameForHost(host))) {
      return true;
    }
    const labels = normalizeDomain(host).split(".");
    return labels.some((_, index) => {
      const domain = labels.slice(index).join(".");
      return (
        this.#engineDomains.has(domain) ||
        this.#sites.some(site => site.domains.includes(domain))
      );
    });
  }

  /**
   * @param {string} name
   * @returns {string} A shortcut for it that nothing else has, or "".
   */
  suggestKeyword(name) {
    const [keyword] = parseKeywords(name.replace(/\s/g, "")).keywords;
    if (!keyword) {
      return "";
    }
    for (let number = 1; number < 10; number++) {
      const candidate = number == 1 ? keyword : keyword + number;
      if (!this.keywordOwner(candidate)) {
        return candidate;
      }
    }
    return "";
  }

  /**
   * Says who a shortcut belongs to, among the searches that are turned on. The
   * ones of ENGINE_SHORTCUTS are free to take.
   *
   * @param {string} keyword
   * @param {object} [except] - The search that is allowed to have it.
   * @param {string} [except.id]
   * @param {string} [except.engineName]
   * @returns {?string} A name.
   */
  keywordOwner(keyword, { id, engineName } = {}) {
    this.#ensureLoaded();
    const site = this.#sites.find(
      other =>
        other.enabled && other.id != id && other.keywords.includes(keyword)
    );
    return (
      site?.name ??
      this.#visibleEngines.find(
        other => other.name != engineName && aliasesOf(other).includes(keyword)
      )?.name ??
      null
    );
  }

  /**
   * Adds a site, or changes one. Only for what the user confirmed.
   *
   * @param {object} site
   * @param {string} [site.id] - The site to change.
   * @param {string} site.name
   * @param {string|string[]} site.keywords
   * @param {string} site.searchUrl
   * @returns {ZenSite}
   */
  save({ id, name, keywords, searchUrl }) {
    this.#ensureLoaded();
    const entry = {
      name: cleanName(name),
      keywords: parseKeywords(keywords).keywords,
      searchUrl,
    };
    if (!entry.name || !isValidSearchUrl(searchUrl)) {
      throw new Error("Not a site search");
    }
    const { custom, builtIn } = this.#data;
    const original = this.#readDump().get(id);
    if (original) {
      // Only what differs is kept, so the rest follows updates of the dump.
      const changes = {};
      for (const [key, value] of Object.entries(entry)) {
        if (String(value) != String(original[key])) {
          changes[key] = value;
        }
      }
      if (builtIn[id]?.enabled === false) {
        changes.enabled = false;
      }
      builtIn[id] = changes;
    } else {
      const index = custom.findIndex(other => other?.id == id);
      if (id && index < 0) {
        throw new Error("No such site search");
      }
      if (id) {
        custom[index] = { ...custom[index], ...entry };
      } else {
        id =
          CUSTOM_ID_PREFIX +
          Services.uuid.generateUUID().toString().slice(1, -1);
        custom.unshift({ id, ...entry });
      }
    }
    this.#changed();
    return this.getAll().find(site => site.id == id);
  }

  setEnabled(id, enabled) {
    const { custom, builtIn } = this.#data;
    if (this.#readDump().has(id)) {
      const stored = isObject(builtIn[id]) ? builtIn[id] : {};
      builtIn[id] = { ...stored, enabled };
    } else {
      const stored = custom.find(site => site?.id == id);
      if (!stored) {
        return;
      }
      stored.enabled = enabled;
    }
    this.#changed();
  }

  /**
   * Removes one of the user's own sites.
   *
   * @param {string} id
   */
  remove(id) {
    const data = this.#data;
    data.custom = data.custom.filter(site => site?.id != id);
    this.#changed();
  }

  /**
   * Undoes the user's changes to a built-in site. It stays on or off.
   *
   * @param {string} id
   */
  reset(id) {
    const { builtIn } = this.#data;
    if (builtIn[id]?.enabled === false) {
      builtIn[id] = { enabled: false };
    } else {
      delete builtIn[id];
    }
    this.#changed();
  }

  /** Brings all built-in searches back as they were. The user's own stay. */
  resetAll() {
    this.#data.builtIn = {};
    this.#data.engines = {};
    this.#changed();
  }

  /* The address bar */

  /**
   * Finds the site the URL bar is pointing at.
   *
   * @param {string} typed - What the user typed.
   * @param {string} value - What the URL bar shows.
   * @returns {?(ZenSite|ZenSearchEngineMatch)}
   */
  match(typed, value) {
    typed = typed.trim().toLowerCase();
    if (this.isShortcut(typed)) {
      return this.findByKeyword(typed.slice(1));
    }
    this.#ensureLoaded();
    this.promiseEngines();
    const domain = normalizeDomain(value);
    return (
      this.#byKeyword.get(typed) ??
      this.#byDomain.get(domain) ??
      this.#engineByKeyword.get(typed) ??
      this.#engineByDomain.get(domain) ??
      null
    );
  }

  /**
   * @param {string} text
   * @returns {boolean} Whether it's a single word that starts like a shortcut.
   */
  isShortcut(text) {
    return text.startsWith(this.symbol) && !/\s/.test(text);
  }

  /**
   * @param {string} keyword - Without the symbol.
   * @returns {?(ZenSite|ZenSearchEngineMatch)} What it searches.
   */
  findByKeyword(keyword) {
    this.#ensureLoaded();
    this.promiseEngines();
    keyword = keyword.toLowerCase();
    return (
      this.#byKeyword.get(keyword) ??
      this.#engines.find(({ keywords }) => keywords.includes(keyword)) ??
      null
    );
  }

  #findWord(word) {
    return this.isShortcut(word) ? this.findByKeyword(word.slice(1)) : null;
  }

  /**
   * Reads "@yt cats" and "cats @yt". Only a word of its own that is exactly a
   * shortcut counts, so handles and e-mail addresses are just text. "@google
   * cats" is Firefox's own.
   *
   * @param {string} text
   * @returns {?{target: (ZenSite|ZenSearchEngineMatch), query: string}} Null
   *   when the text has no shortcut that is known, or nothing but one.
   */
  resolve(text) {
    text = text.trim();
    const [, first, afterFirst] = text.match(/^(\S+)\s+(\S.*)$/su) ?? [];
    if (!first) {
      return null;
    }
    let target = this.#findWord(first);
    if (target) {
      return target.engineName ? null : { target, query: afterFirst };
    }
    const [, beforeLast, last] = text.match(/^(.*\S)\s+(\S+)$/su);
    target = this.#findWord(last);
    return target ? { target, query: beforeLast } : null;
  }

  /**
   * Lists the sites a started shortcut could become.
   *
   * @param {string} text - E.g. "@" or "@y".
   * @returns {{site: ZenSite, keywords: string[]}[]} The sites, each with the
   *   keywords that lead to it.
   */
  complete(text) {
    text = text.trim().toLowerCase();
    if (!this.isShortcut(text)) {
      return [];
    }
    this.#ensureLoaded();
    const typed = text.slice(1);
    const matches = this.#sites
      .filter(site => site.enabled)
      .map(site => ({
        site,
        keywords: site.keywords.filter(
          keyword => this.#byKeyword.get(keyword) == site
        ),
      }))
      .filter(({ keywords }) =>
        keywords.some(keyword => keyword.startsWith(typed))
      );
    const isExact = ({ keywords }) => keywords.includes(typed);
    return [
      ...matches.filter(isExact),
      ...matches.filter(entry => !isExact(entry)),
    ];
  }

  /**
   * @param {ZenSite} site
   * @param {string} query
   * @returns {string} The results page for the query, or the site itself when
   *   there is no query.
   */
  urlFor(site, query) {
    return fillSearchUrl(site.searchUrl, query);
  }
}

export const ZenSiteSearch = new nsZenSiteSearch();
