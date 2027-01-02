/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A small symbol on the icon of each tab with a web page, for the engine it
 * uses. Sets [zen-engine-mark] on the tabs; vertical-tabs.css draws it. Doesn't
 * load the other engine modules, which wait for the first engine tab.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  SessionStore:
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
});

/** "all", "chromium" or "none". */
const MARKS_PREF = "zen.engines.tab-marks";
const BLINK_PREF = "zen.engines.blink.enabled";
const ATTRIBUTE = "zen-engine-mark";
/** What session store keeps the engine of a tab by. */
const ENGINE_TAB_VALUE = "zen-engine";
const TAB_EVENTS = [
  "TabAttrModified",
  "TabOpen",
  "TabRemotenessChange",
  "SSTabRestoring",
  "SSTabRestored",
];

function engineOf(tab) {
  const engine = tab.getAttribute("zen-engine");
  if (engine || !tab.hasAttribute("pending")) {
    return engine || "gecko";
  }
  // Not restored yet.
  return lazy.SessionStore.getCustomTabValue(tab, ENGINE_TAB_VALUE) || "gecko";
}

export class ZenEngineMarks {
  #window;

  constructor(window) {
    this.#window = window;
    const { gBrowser } = window;
    for (const type of TAB_EVENTS) {
      gBrowser.tabContainer.addEventListener(type, this);
    }
    gBrowser.addTabsProgressListener(this);
    const update = () => this.#updateAll();
    for (const pref of [MARKS_PREF, BLINK_PREF]) {
      Services.prefs.addObserver(pref, update);
    }
    window.addEventListener(
      "unload",
      () => {
        for (const pref of [MARKS_PREF, BLINK_PREF]) {
          Services.prefs.removeObserver(pref, update);
        }
      },
      { once: true }
    );
    update();
  }

  handleEvent({ target, detail }) {
    // A page that came from another window brings its title.
    if (!detail?.changed || detail.changed.includes("label")) {
      this.#update(target);
    }
  }

  onLocationChange(browser, webProgress) {
    if (webProgress.isTopLevel) {
      const tab = this.#window.gBrowser.getTabForBrowser(browser);
      if (tab) {
        this.#update(tab);
      }
    }
  }

  #updateAll() {
    for (const tab of this.#window.gBrowser.tabs) {
      this.#update(tab);
    }
  }

  #update(tab) {
    const mark = this.#markFor(tab);
    if (mark) {
      tab.setAttribute(ATTRIBUTE, mark);
    } else {
      tab.removeAttribute(ATTRIBUTE);
    }
  }

  #markFor(tab) {
    const marks = Services.prefs.getStringPref(MARKS_PREF, "all");
    if (marks == "none") {
      return null;
    }
    const engine = engineOf(tab);
    if (engine != "gecko") {
      return engine;
    }
    // With one engine there is nothing to tell apart, and the browser's own
    // pages are always in Gecko.
    const uri = tab.linkedBrowser?.currentURI;
    return marks == "all" &&
      Services.prefs.getBoolPref(BLINK_PREF, true) &&
      (uri?.schemeIs("http") || uri?.schemeIs("https"))
      ? engine
      : null;
  }
}
