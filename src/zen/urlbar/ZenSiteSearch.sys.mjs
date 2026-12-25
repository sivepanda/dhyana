/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  fillSearchUrl,
  isValidSearchUrl,
  searchUrlHost,
} from "resource:///modules/ZenSiteSearchURL.sys.mjs";
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  JSONFile: "resource://gre/modules/JSONFile.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
});

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "bangsEnabled",
  "zen.urlbar.site-search.bangs",
  false
);

const DUMP_URL = "resource:///modules/zen/urlbar/ZenSiteSearchDump.json";
const FILE_NAME = "zen-site-searches.json";
const CHANGED_TOPIC = "zen-site-search-changed";
const CUSTOM_ID_PREFIX = "custom-";
const MAX_NAME_LENGTH = 60;
const MAX_KEYWORD_LENGTH = 30;
// Short ones people know from bangs, which the dump doesn't have.
const EXTRA_KEYWORDS = { wikipedia: ["w"] };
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
 * @property {string[]} keywords - What it can be searched with, without "@".
 */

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

  #enginesPromise = null;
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

  get bangsEnabled() {
    return lazy.bangsEnabled;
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
    const engines = [];
    const byKeyword = new Map();
    const byDomain = new Map();
    let visible = [];
    try {
      visible = await lazy.SearchService.getVisibleEngines();
    } catch (e) {
      console.error("Could not list the search engines:", e);
    }
    for (const engine of visible) {
      if (engine.hideOneOffButton) {
        continue;
      }
      const aliases = [...new Set(engine.aliases.filter(Boolean))];
      const match = {
        engineName: engine.name,
        keywords: aliases.map(alias => alias.replace(/^@/, "").toLowerCase()),
        hasToken: aliases.some(alias => alias.startsWith("@")),
      };
      engines.push(match);
      for (const keyword of [engine.name.toLowerCase(), ...match.keywords]) {
        byKeyword.set(keyword, match);
      }
      byDomain.set(normalizeDomain(engine.searchUrlDomain), match);
    }
    this.#engines = engines;
    this.#engineByKeyword = byKeyword;
    this.#engineByDomain = byDomain;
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
   * Says who a shortcut belongs to, among the searches that are turned on.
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
      this.#engines.find(
        other =>
          other.engineName != engineName && other.keywords.includes(keyword)
      )?.engineName ??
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

  /** Brings all built-in sites back as they were. The user's own stay. */
  resetAll() {
    this.#data.builtIn = {};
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
      return this.#findKeyword(typed.slice(1));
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
    return /^@\S*$/.test(text) || (lazy.bangsEnabled && /^!\S*$/.test(text));
  }

  #findKeyword(keyword) {
    this.#ensureLoaded();
    this.promiseEngines();
    keyword = keyword.toLowerCase();
    return (
      this.#byKeyword.get(keyword) ?? this.#engineByKeyword.get(keyword) ?? null
    );
  }

  /**
   * Reads "@yt cats" and, with bangs turned on, "!yt cats" and "cats !yt".
   *
   * @param {string} text
   * @returns {?{target: (ZenSite|ZenSearchEngineMatch), query: string}} Null
   *   when the text has no shortcut that is known, or nothing but one.
   */
  resolve(text) {
    text = text.trim();
    const start = text.match(/^([@!])(\S+)\s+(\S.*)$/su);
    if (start && (start[1] == "@" || lazy.bangsEnabled)) {
      const target = this.#findKeyword(start[2]);
      if (target) {
        return { target, query: start[3] };
      }
    }
    const end = lazy.bangsEnabled && text.match(/^(.*\S)\s+!(\S+)$/su);
    const target = end && this.#findKeyword(end[2]);
    return target ? { target, query: end[1] } : null;
  }

  /**
   * Lists the searches a started shortcut could become.
   *
   * @param {string} text - E.g. "@", "@y" or "!y".
   * @returns {{target: (ZenSite|ZenSearchEngineMatch), keywords: string[]}[]}
   *   The searches, each with the keywords that lead to it.
   */
  complete(text) {
    text = text.trim().toLowerCase();
    if (!this.isShortcut(text)) {
      return [];
    }
    this.#ensureLoaded();
    this.promiseEngines();
    const typed = text.slice(1);
    const targets = [
      ...this.#sites.filter(site => site.enabled),
      // Firefox lists the engines with an "@" keyword for "@" itself.
      ...this.#engines.filter(({ hasToken }) => text[0] == "!" || !hasToken),
    ]
      .map(target => ({
        target,
        keywords: target.keywords.filter(
          keyword => this.#findKeyword(keyword) == target
        ),
      }))
      .filter(({ keywords }) =>
        keywords.some(keyword => keyword.startsWith(typed))
      );
    const isExact = ({ keywords }) => keywords.includes(typed);
    return [
      ...targets.filter(isExact),
      ...targets.filter(entry => !isExact(entry)),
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
