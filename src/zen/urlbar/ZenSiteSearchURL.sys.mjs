/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The addresses of site searches: checking them, and working one out from the
 * address of a results page.
 */

export const SEARCH_TERMS = "{searchTerms}";

const MAX_URL_LENGTH = 2048;
const MAX_PARTS = 6;
const MIN_GUESS_SCORE = 20;

// What sites call the text that was searched for, the most telling first.
const QUERY_KEYS = [
  "q",
  "query",
  "search_query",
  "searchterm",
  "searchterms",
  "search_term",
  "search_terms",
  "search",
  "searchtext",
  "search_text",
  "searchtoken",
  "field-keywords",
  "_nkw",
  "keyword",
  "keywords",
  "kw",
  "term",
  "terms",
  "phrase",
  "text",
  "find",
  "wd",
  "st",
  "s",
  "k",
  "p",
  "w",
];
// The ones that hardly mean anything else.
const CLEAR_KEYS = new Set(QUERY_KEYS.slice(0, QUERY_KEYS.indexOf("term")));
const RESULTS_PATH = /^(search|searches|find|query|results?|lookup)(\.\w+)?$/i;
const QUERY_KEY_HINT = /search|query|keyword|term/i;
const SEARCH_PATH =
  /^(search|searches|s|q|query|find|results?|lookup|explore|tags?|topics?|wiki|define|dictionary|browse)$/i;
const TRACKING_KEY =
  /^(utm_.+|gclid|fbclid|msclkid|dclid|yclid|igshid|mc_[ce]id|_ga|ved|ei|sxsrf|gs_lcp|gs_lp|sclient)$/i;
const PAGE_KEY = /^(page|pg|start|offset)$/i;

/**
 * @typedef {object} UrlPart - A part of an address the query could be in.
 * @property {"query"|"path"|"hash"} where - Which piece holds it.
 * @property {number} index - Which one it is among those.
 * @property {string} key - The parameter, or the path segment before it.
 * @property {string} text - What stands there now, decoded.
 * @property {number} score - How much it looks like the query.
 */

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function parseParameter(parameter) {
  const separator = parameter.indexOf("=");
  return separator < 0
    ? null
    : {
        key: decode(parameter.slice(0, separator)),
        text: decode(parameter.slice(separator + 1).replaceAll("+", " ")),
      };
}

// Splits an address into the pieces a part can point at.
function split(url) {
  return {
    prefix: `${url.protocol}//${url.host}`,
    path: url.pathname.split("/"),
    query: url.search.slice(1).split("&"),
    // Pages that route in the hash keep their parameters there.
    hash: url.hash.split(/([#?&])/),
  };
}

function join({ prefix, path, query, hash }) {
  const search = query.filter(Boolean).join("&");
  return prefix + path.join("/") + (search && `?${search}`) + hash.join("");
}

function scoreText(text) {
  if (/\s/.test(text.trim())) {
    return 25;
  }
  if (/^(\d+|true|false|on|off|[a-z]{2}-[a-z]{2})$/i.test(text)) {
    return -30;
  }
  return text.length > 40 ? -30 : 0;
}

function scoreParameter({ key, text }) {
  const known = QUERY_KEYS.indexOf(key.toLowerCase());
  if (known >= 0) {
    return 100 - known + scoreText(text) / 2;
  }
  return (QUERY_KEY_HINT.test(key) ? 60 : 5) + scoreText(text);
}

/**
 * Adds "https://" to an address typed without it, and understands the
 * placeholders other browsers use.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeSearchUrl(text) {
  text = text
    .trim()
    .replaceAll("%s", SEARCH_TERMS)
    .replace(/%7BsearchTerms%7D/gi, SEARCH_TERMS);
  if (text && !/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    text = `https://${text}`;
  } else if (/^[a-z0-9.-]+:\d+(\/|$)/i.test(text)) {
    // "localhost:8080/find" is a host with a port, not a scheme.
    text = `https://${text}`;
  }
  return text;
}

/**
 * @param {string} text - An address, maybe without a placeholder.
 * @returns {?string} What is wrong with it: "empty", "invalid", "protocol",
 *   "credentials", "host", or null.
 */
function checkUrl(text) {
  if (!text) {
    return "empty";
  }
  if (text.length > MAX_URL_LENGTH) {
    return "invalid";
  }
  // Two different queries must lead to the same origin: a query must never
  // choose where it is sent.
  const [one, two] = ["a", "zen.b"].map(query =>
    URL.parse(text.replaceAll(SEARCH_TERMS, query))
  );
  if (!one && !two) {
    return text.includes(SEARCH_TERMS) &&
      URL.canParse(text.replaceAll(SEARCH_TERMS, "1"))
      ? "host"
      : "invalid";
  }
  if (!one || !two || one.origin != two.origin) {
    return "host";
  }
  if (one.protocol != "https:" && one.protocol != "http:") {
    return "protocol";
  }
  if (one.username || one.password) {
    return "credentials";
  }
  return one.host ? null : "invalid";
}

/**
 * @param {string} template
 * @returns {boolean} Whether searches may be sent to it.
 */
export function isValidSearchUrl(template) {
  return (
    typeof template == "string" &&
    template.includes(SEARCH_TERMS) &&
    !checkUrl(template)
  );
}

/**
 * Looks at what was typed or pasted as the address of a search.
 *
 * @param {string} text
 * @returns {{error: ?string, template: ?string, parts: UrlPart[], guess: ?UrlPart}}
 *   A template when the text marks the place of the query itself. Otherwise the
 *   parts that could be the query, and the one that most likely is.
 */
export function readSearchUrl(text) {
  const normalized = normalizeSearchUrl(text);
  const error = checkUrl(normalized);
  if (error) {
    return { error, template: null, parts: [], guess: null };
  }
  if (normalized.includes(SEARCH_TERMS)) {
    return { error: null, template: normalized, parts: [], guess: null };
  }

  const url = new URL(normalized);
  const { path, query, hash } = split(url);
  const parts = [];
  const add = (where, index, parsed, score) => {
    if (parsed && !TRACKING_KEY.test(parsed.key)) {
      parts.push({ where, index, ...parsed, score });
    }
  };
  path.forEach((segment, index) => {
    const before = path[index - 1] ?? "";
    if (segment && !SEARCH_PATH.test(segment)) {
      const isResult = SEARCH_PATH.test(before);
      const segmentText = decode(segment.replaceAll("+", " "));
      add(
        "path",
        index,
        { key: decode(before), text: segmentText },
        (isResult ? 50 : 0) + Math.max(scoreText(segmentText), -10)
      );
    }
  });
  query.forEach((parameter, index) => {
    const parsed = parseParameter(parameter);
    add("query", index, parsed, parsed && scoreParameter(parsed));
  });
  hash.forEach((piece, index) => {
    const parsed = parseParameter(piece);
    add("hash", index, parsed, parsed && scoreParameter(parsed));
  });

  const best = parts.toSorted((a, b) => b.score - a.score).slice(0, MAX_PARTS);
  return {
    error: null,
    template: null,
    parts: parts.filter(part => best.includes(part)),
    guess: best[0]?.score >= MIN_GUESS_SCORE ? best[0] : null,
  };
}

/**
 * Turns the address of a results page into one that searches for anything.
 *
 * @param {string} text - The address readSearchUrl() was given.
 * @param {UrlPart} part - Where the query is.
 * @returns {string}
 */
export function makeSearchUrl(text, part) {
  const pieces = split(new URL(normalizeSearchUrl(text)));
  const list = pieces[part.where];
  if (part.where == "path") {
    list[part.index] = SEARCH_TERMS;
  } else {
    const [key] = list[part.index].split("=", 1);
    list[part.index] = `${key}=${SEARCH_TERMS}`;
  }
  // What belongs to that one search, and copies of its text, would otherwise
  // be sent along with every search from now on.
  pieces.query = pieces.query.filter((parameter, index) => {
    if (part.where == "query" && index == part.index) {
      return true;
    }
    const parsed = parseParameter(parameter);
    return (
      !parsed ||
      !(
        TRACKING_KEY.test(parsed.key) ||
        (PAGE_KEY.test(parsed.key) && /^\d+$/.test(parsed.text)) ||
        (parsed.text && parsed.text == part.text)
      )
    );
  });
  return join(pieces);
}

/**
 * Says whether an address is a results page beyond doubt, for what happens
 * without the user looking at it. readSearchUrl() guesses more.
 *
 * @param {string} spec
 * @returns {?{host: string, template: string, text: string}} The host without
 *   "www.", where its searches go, and what was searched for.
 */
export function detectSearch(spec) {
  const { guess } = readSearchUrl(spec);
  const text = guess?.text.trim() ?? "";
  if (
    text.length < 2 ||
    text.length > 80 ||
    /^[a-z]+:\/\//i.test(text) ||
    // A token, not words.
    (!/\s/.test(text) && (text.length > 30 || /^[\d-]+$/.test(text)))
  ) {
    return null;
  }
  const segments = new URL(spec).pathname.split("/").filter(Boolean);
  const isResultsPath = segments.some(segment => RESULTS_PATH.test(segment));
  if (guess.where == "path") {
    if (!RESULTS_PATH.test(guess.key)) {
      return null;
    }
  } else {
    const key = guess.key.toLowerCase();
    const isBlogSearch = key == "s" && !segments.length;
    if (
      !QUERY_KEYS.includes(key) ||
      !(CLEAR_KEYS.has(key) || isResultsPath || isBlogSearch)
    ) {
      return null;
    }
  }
  const template = makeSearchUrl(spec, guess);
  return isValidSearchUrl(template)
    ? { host: searchUrlHost(template), template, text }
    : null;
}

/**
 * @param {string} template
 * @param {string} query
 * @returns {string} The results page for the query, or the site itself when
 *   there is no query.
 */
export function fillSearchUrl(template, query) {
  if (!isValidSearchUrl(template)) {
    throw new Error("Not the address of a site search");
  }
  query = query.trim();
  if (!query) {
    return URL.parse(template.replaceAll(SEARCH_TERMS, "")).origin + "/";
  }
  const encoded = encodeURIComponent(query.toWellFormed());
  return template.replaceAll(SEARCH_TERMS, () => encoded);
}

/**
 * @param {string} template
 * @returns {string} Its host, without a leading "www.".
 */
export function searchUrlHost(template) {
  const host = URL.parse(template.replaceAll(SEARCH_TERMS, "a"))?.host ?? "";
  return host.replace(/^www\./, "");
}

/**
 * A name for a site nobody named: "docs.example.co.uk" becomes "Example".
 *
 * @param {string} host
 * @returns {string}
 */
export function nameForHost(host) {
  const hostname = host.replace(/:\d+$/, "");
  let name = hostname;
  try {
    const suffix = Services.eTLD.getPublicSuffixFromHost(hostname);
    name = Services.eTLD
      .getBaseDomainFromHost(hostname)
      .slice(0, -suffix.length - 1);
  } catch {
    // An IP address, or a host without a suffix.
  }
  name ||= hostname;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
