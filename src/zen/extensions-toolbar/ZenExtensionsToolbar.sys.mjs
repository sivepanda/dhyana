/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What is in the extensions section of the toolbar, in which order, and which
 * add-on (Gecko tabs) and Chrome extension (Blink tabs) share a button. One
 * for all windows; kept in <profile>/zen-extensions-toolbar.json. The section
 * itself is ZenExtensionsSection, its panel ZenExtensionsPanel.
 *
 * Add-ons in the section are CustomizableUI widgets in an area of their own, so
 * CustomizableUI builds and keeps them. This file adds what it can't know: where
 * Chrome extensions go between them, and the groups.
 *
 * Nothing here installs, enables or allows anything, and only the user's own
 * actions in the browser's UI place or group extensions. The one exception,
 * pairs from the built-in list, joins two extensions that are both there.
 */

import { JSONFile } from "resource://gre/modules/JSONFile.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  CustomizableUI:
    "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
  ExtensionCommon: "resource://gre/modules/ExtensionCommon.sys.mjs",
  KNOWN_PAIRS: "resource:///modules/zen/extensionstoolbar/ZenExtensionPairs.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  displayText: "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  gZenEngineExtensionsUI:
    "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs",
});

/** The CustomizableUI area, and the id of its toolbar in each window. */
export const EXTENSIONS_AREA = "zen-extensions-section";
/** The entries changed, for whatever reason. */
export const TOOLBAR_TOPIC = "zen-extensions-toolbar-changed";

const FILENAME = "zen-extensions-toolbar.json";
const CHROME_ID = /^[a-p]{32}$/;
const MAX_ID = 255;
const WIDGET_SUFFIX = "-browser-action";
// Where Zen lets the user pin add-ons without the section.
const OLD_AREAS = ["nav-bar", "zen-sidebar-top-buttons"];

/**
 * @typedef {object} Entry One button of the section, or a group outside it.
 * @property {string|null} gecko The add-on's id
 * @property {string|null} blink The Chrome extension's id
 * @property {boolean} placed Whether it is in the toolbar
 */

/** Chrome extensions; a test may bring its own. */
const chromeSource = {
  engine: "blink",
  get enabled() {
    return Services.prefs.getBoolPref(
      "zen.engines.blink.extensions.enabled",
      false
    );
  },
  list() {
    return this.enabled ? lazy.gZenEngineExtensions.list() : [];
  },
  /** What runs in this tab, with its button's state. */
  buttonsFor(browser) {
    return this.enabled ? lazy.gZenEngineExtensions.buttonsFor(browser) : [];
  },
  run(win, browser, item, anchor) {
    lazy.gZenEngineExtensionsUI.run(win, browser, item, anchor);
  },
  manage() {
    lazy.gZenEngineExtensionsUI.openSettings();
  },
  openPage(win, url) {
    lazy.gZenEngineExtensions.openPage(win, url);
  },
};

/** The names of two extensions, made comparable. */
function normalName(name) {
  return String(name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/ for (firefox|chrome|chromium)$/, "")
    .trim();
}

class nsZenExtensionsToolbar {
  #file = null;
  #ready = null;
  #loaded = false;
  /** Our own changes in CustomizableUI, which its listeners needn't hear. */
  #syncing = false;

  chrome = chromeSource;

  /**
   * Reads the file, once. The section shows the add-ons before that: their
   * places are in CustomizableUI's own state.
   */
  load() {
    this.#ready ??= this.#load();
    return this.#ready;
  }

  async #load() {
    this.#file = new JSONFile({
      path: PathUtils.join(PathUtils.profileDir, FILENAME),
      dataPostProcessor: data => this.#checked(data),
    });
    await this.#file.load();
    this.#loaded = true;
    lazy.CustomizableUI.addListener(this);
    if (!this.#file.data.migrated) {
      this.#file.data.migrated = true;
      this.#adoptPinned();
    }
    this.#fromCustomizableUI();
    this.#pairUp();
    this.#changed();
  }

  #checked(data) {
    let seen = new Set();
    let id = (value, valid) =>
      typeof value === "string" && valid(value) && !seen.has(value)
        ? (seen.add(value), value)
        : null;
    let entries = [];
    for (let item of Array.isArray(data?.entries) ? data.entries : []) {
      let gecko = id(item?.gecko, v => v.length && v.length <= MAX_ID);
      let blink = id(item?.blink, v => CHROME_ID.test(v));
      if (gecko || blink) {
        entries.push({ gecko, blink, placed: !!item.placed });
      }
    }
    return {
      version: 1,
      migrated: !!data?.migrated,
      entries,
      apart: Array.isArray(data?.apart)
        ? data.apart.filter(v => typeof v === "string")
        : [],
    };
  }

  get isLoaded() {
    return this.#loaded;
  }

  /** For tests: writes the file now. */
  async flush() {
    await this.#file?._save();
  }

  /** For tests: forgets everything but what CustomizableUI has. */
  resetForTesting() {
    this.#file.data.entries = [];
    this.#file.data.apart = [];
    for (let id of this.#widgetsInSection()) {
      lazy.CustomizableUI.addWidgetToArea(id, lazy.CustomizableUI.AREA_ADDONS);
    }
    this.#changed();
  }

  /** @returns {Entry[]} */
  get entries() {
    return this.#loaded ? this.#file.data.entries : [];
  }

  /** @returns {Entry|null} */
  entryOf(side, id) {
    return (id && this.entries.find(entry => entry[side] === id)) || null;
  }

  isPlaced(side, id) {
    return !!this.entryOf(side, id)?.placed;
  }

  /** The engine side of a tab: "gecko", "blink", or null for another engine. */
  sideOf(browser) {
    let engine = browser?.zenEngine;
    if (!engine) {
      return "gecko";
    }
    return engine === this.chrome.engine ? "blink" : null;
  }

  // What there is
  // -------------

  widgetIdOf(id) {
    return lazy.ExtensionCommon.makeWidgetId(id) + WIDGET_SUFFIX;
  }

  hasButton(id) {
    return !!this.#widget(this.widgetIdOf(id));
  }

  #widget(widgetId) {
    let widget = lazy.CustomizableUI.getWidget(widgetId);
    return widget?.provider === lazy.CustomizableUI.PROVIDER_API
      ? widget
      : null;
  }

  /** Add-ons that run here: [{id, name, icon, hasButton}]. */
  addons(win) {
    let isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(win);
    return WebExtensionPolicy.getActiveExtensions()
      .filter(
        ({ extension, privateBrowsingAllowed }) =>
          extension?.type === "extension" &&
          !extension.isHidden &&
          (!isPrivate || privateBrowsingAllowed)
      )
      .map(policy => ({
        id: policy.id,
        name: lazy.displayText(policy.name) || policy.id,
        icon: policy.extension.getPreferredIcon?.(32) ?? "",
        hasButton: this.hasButton(policy.id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Chrome extensions that are on: [{id, name, icon, needsApproval…}]. */
  chromeExtensions(win) {
    let isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(win);
    return this.chrome
      .list()
      .filter(
        item =>
          item.enabled &&
          !item.blocked &&
          (!isPrivate || (item.private && !item.needsApproval))
      );
  }

  // What the user does
  // ------------------

  /**
   * Puts an extension in the toolbar, or moves it there, with the one it is
   * grouped with.
   *
   * @param {"gecko"|"blink"} side
   * @param {string} id
   * @param {Entry|null} [before] the entry it goes before; null: at the end
   */
  place(side, id, before = null) {
    if (!this.#loaded || (side === "gecko" && !this.hasButton(id))) {
      return;
    }
    let { entries } = this;
    let entry = this.entryOf(side, id);
    if (entry && entry === before) {
      return;
    }
    if (entry) {
      entries.splice(entries.indexOf(entry), 1);
    } else {
      entry = { gecko: null, blink: null, [side]: id };
    }
    entry.placed = true;
    let index = before ? entries.indexOf(before) : -1;
    entries.splice(index < 0 ? entries.length : index, 0, entry);
    this.#pairUp();
    this.#commit();
  }

  unplace(side, id) {
    let entry = this.entryOf(side, id);
    if (entry?.placed) {
      entry.placed = false;
      this.#commit();
    }
  }

  /** gUnifiedExtensions.pinToToolbar, for the menus of Firefox. */
  pinWidget(widgetId, pinned) {
    let id = this.#addonOf(widgetId);
    if (!id || !this.#loaded) {
      lazy.CustomizableUI.addWidgetToArea(
        widgetId,
        pinned ? EXTENSIONS_AREA : lazy.CustomizableUI.AREA_ADDONS
      );
    } else if (pinned) {
      this.place("gecko", id);
    } else if (this.isPlaced("gecko", id)) {
      this.unplace("gecko", id);
    } else {
      // Somewhere else on the toolbar, by way of Customize mode.
      lazy.CustomizableUI.addWidgetToArea(
        widgetId,
        lazy.CustomizableUI.AREA_ADDONS
      );
    }
  }

  canGroup(gecko, blink) {
    return (
      !!gecko &&
      !!blink &&
      !this.entryOf("gecko", gecko)?.blink &&
      !this.entryOf("blink", blink)?.gecko
    );
  }

  group(gecko, blink) {
    if (this.#loaded && this.#join(gecko, blink)) {
      let { data } = this.#file;
      data.apart = data.apart.filter(pair => pair !== `${gecko}|${blink}`);
      this.#commit();
    }
  }

  #join(gecko, blink) {
    if (!this.canGroup(gecko, blink)) {
      return false;
    }
    let { entries } = this;
    let one = this.entryOf("gecko", gecko);
    let other = this.entryOf("blink", blink);
    // The one in the toolbar keeps its place, the add-on's if both are.
    let kept = [one, other].find(entry => entry?.placed) ?? one ?? other;
    if (!kept) {
      kept = { placed: false };
      entries.push(kept);
    }
    let gone = kept === one ? other : one;
    if (gone) {
      entries.splice(entries.indexOf(gone), 1);
    }
    Object.assign(kept, { gecko, blink });
    return true;
  }

  /** Two buttons again, side by side, and not grouped by themselves again. */
  ungroup(side, id) {
    let entry = this.entryOf(side, id);
    if (!entry?.gecko || !entry.blink) {
      return;
    }
    let { blink, placed } = entry;
    this.#setApart(entry.gecko, blink);
    entry.blink = null;
    this.entries.splice(this.entries.indexOf(entry) + 1, 0, {
      gecko: null,
      blink,
      placed,
    });
    this.#commit();
  }

  #setApart(gecko, blink) {
    let pair = `${gecko}|${blink}`;
    if (!this.#file.data.apart.includes(pair)) {
      this.#file.data.apart.push(pair);
    }
  }

  // Finding the same extension for both engines
  // -------------------------------------------

  #mayPair(gecko, blink) {
    return (
      this.canGroup(gecko, blink) &&
      !this.#file.data.apart.includes(`${gecko}|${blink}`)
    );
  }

  /** Joins known pairs of which both are there. */
  #pairUp() {
    let there = new Set(this.chrome.list().map(item => item.id));
    if (!there.size) {
      return false;
    }
    let joined = false;
    for (let { id } of WebExtensionPolicy.getActiveExtensions()) {
      let blink = lazy.KNOWN_PAIRS.get(id);
      if (there.has(blink) && this.#mayPair(id, blink)) {
        joined = this.#join(id, blink) || joined;
      }
    }
    return joined;
  }

  /**
   * An ungrouped extension of the other side with the same name. Anyone can
   * take a name, so this is only ever a question to the user.
   *
   * @returns {{gecko: string, blink: string, name: string}|null}
   */
  suggestionFor(win, side, id, name) {
    let wanted = normalName(name);
    if (!this.#loaded || !wanted) {
      return null;
    }
    let others =
      side === "gecko" ? this.chromeExtensions(win) : this.addons(win);
    for (let other of others) {
      let pair =
        side === "gecko"
          ? { gecko: id, blink: other.id }
          : { gecko: other.id, blink: id };
      if (
        normalName(other.name) === wanted &&
        this.#mayPair(pair.gecko, pair.blink)
      ) {
        return { ...pair, name: other.name };
      }
    }
    return null;
  }

  dismissSuggestion(gecko, blink) {
    this.#setApart(gecko, blink);
    this.#changed();
  }

  /** Chrome extensions came, went or changed. */
  chromeChanged() {
    if (this.#loaded && this.#pairUp()) {
      this.#commit();
    }
  }

  // CustomizableUI
  // --------------

  #widgetsInSection() {
    return lazy.CustomizableUI.getWidgetIdsInArea(EXTENSIONS_AREA);
  }

  #addonOf(widgetId) {
    return (
      this.entries.find(
        ({ gecko }) => gecko && this.widgetIdOf(gecko) === widgetId
      )?.gecko ??
      WebExtensionPolicy.getActiveExtensions().find(
        ({ id }) => this.widgetIdOf(id) === widgetId
      )?.id ??
      null
    );
  }

  /** The first run: what the user had pinned moves into the section. */
  #adoptPinned() {
    for (let area of OLD_AREAS) {
      for (let id of lazy.CustomizableUI.getWidgetIdsInArea(area)) {
        if (lazy.CustomizableUI.isWebExtensionWidget(id)) {
          lazy.CustomizableUI.addWidgetToArea(id, EXTENSIONS_AREA);
        }
      }
    }
  }

  /**
   * Takes over which add-ons are in the area, and their order. An add-on that
   * isn't running keeps its entry and place.
   *
   * @returns {boolean} whether that changed anything
   */
  #fromCustomizableUI() {
    let { entries } = this;
    let was = JSON.stringify(entries);
    let ids = this.#widgetsInSection()
      .map(widgetId => this.#addonOf(widgetId))
      .filter(Boolean);
    let previous = null;
    for (let id of ids) {
      let entry = this.entryOf("gecko", id);
      if (!entry) {
        entry = { gecko: id, blink: null, placed: true };
        entries.splice(entries.indexOf(previous) + 1, 0, entry);
      }
      entry.placed = true;
      previous = entry;
    }
    for (let entry of entries) {
      if (entry.placed && entry.gecko && !ids.includes(entry.gecko)) {
        entry.placed = !this.hasButton(entry.gecko);
      }
    }
    // The add-ons in their new order, in the places add-ons had.
    let ordered = ids.map(id => this.entryOf("gecko", id));
    let next = 0;
    entries.forEach((entry, i) => {
      if (ordered.includes(entry)) {
        entries[i] = ordered[next++];
      }
    });
    return JSON.stringify(entries) !== was;
  }

  #toCustomizableUI() {
    let { AREA_ADDONS } = lazy.CustomizableUI;
    this.#syncing = true;
    lazy.CustomizableUI.beginBatchUpdate();
    try {
      for (let entry of this.entries) {
        let widgetId = entry.gecko && this.widgetIdOf(entry.gecko);
        if (
          widgetId &&
          !entry.placed &&
          this.#widgetsInSection().includes(widgetId)
        ) {
          lazy.CustomizableUI.addWidgetToArea(widgetId, AREA_ADDONS);
        }
      }
      let index = 0;
      for (let entry of this.entries) {
        if (!entry.placed || !entry.gecko) {
          continue;
        }
        let widgetId = this.widgetIdOf(entry.gecko);
        let ids = this.#widgetsInSection();
        if (!ids.includes(widgetId) && !this.#widget(widgetId)) {
          continue; // Not installed now.
        }
        if (ids[index] !== widgetId) {
          lazy.CustomizableUI.addWidgetToArea(
            widgetId,
            EXTENSIONS_AREA,
            index
          );
        }
        index++;
      }
    } finally {
      lazy.CustomizableUI.endBatchUpdate();
      this.#syncing = false;
    }
  }

  #inSection(widgetId, area) {
    return (
      !this.#syncing &&
      area === EXTENSIONS_AREA &&
      lazy.CustomizableUI.isWebExtensionWidget(widgetId)
    );
  }

  #heard() {
    if (this.#fromCustomizableUI()) {
      this.#changed();
    }
  }

  onWidgetAdded(widgetId, area) {
    if (this.#inSection(widgetId, area)) {
      this.#heard();
    } else if (area === EXTENSIONS_AREA && !this.#syncing) {
      // Dropped here in Customize mode, but it isn't an extension.
      Services.tm.dispatchToMainThread(() =>
        lazy.CustomizableUI.addWidgetToArea(
          widgetId,
          lazy.CustomizableUI.AREA_NAVBAR
        )
      );
    }
  }

  onWidgetMoved(widgetId, area) {
    if (this.#inSection(widgetId, area)) {
      this.#heard();
    }
  }

  onWidgetRemoved(widgetId, area) {
    // An add-on that goes away doesn't come by here: it keeps its placement.
    if (this.#inSection(widgetId, area)) {
      this.#heard();
    }
  }

  onAreaReset(area) {
    if (area === EXTENSIONS_AREA) {
      this.#heard();
    }
  }

  onWidgetAfterCreation(widgetId) {
    if (!lazy.CustomizableUI.isWebExtensionWidget(widgetId)) {
      return;
    }
    let id = this.#addonOf(widgetId);
    if (this.isPlaced("gecko", id)) {
      this.#toCustomizableUI(); // it is back
    } else {
      this.#fromCustomizableUI();
    }
    this.#pairUp();
    this.#commit();
  }

  onWidgetDestroyed(widgetId) {
    if (lazy.CustomizableUI.isWebExtensionWidget(widgetId)) {
      this.#notify();
    }
  }

  #commit() {
    // Neither in the toolbar nor grouped: nothing to remember.
    this.#file.data.entries = this.entries.filter(
      ({ gecko, blink, placed }) => placed || (gecko && blink)
        || (gecko && this.#widgetsInSection().includes(this.widgetIdOf(gecko)))
    );
    this.#toCustomizableUI();
    this.#changed();
  }

  #changed() {
    this.#file.data.entries = this.entries.filter(
      ({ gecko, blink, placed }) => placed || (gecko && blink)
    );
    this.#file.saveSoon();
    this.#notify();
  }

  #notify() {
    Services.obs.notifyObservers(null, TOOLBAR_TOPIC);
  }
}

export const gZenExtensionsToolbar = new nsZenExtensionsToolbar();
