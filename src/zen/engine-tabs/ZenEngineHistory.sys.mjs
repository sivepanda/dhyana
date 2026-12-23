/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * An engine tab's history, kept on the JS side, and its session store data.
 *
 * Engines only let us read their navigation history (CEF has no API to set
 * it), and a view starts with an empty one. So when a view is created for a
 * tab that already has history (session restore, an unloaded tab selected
 * again, a crashed tab reloaded), the view only loads the current entry, and
 * the entries around it are kept here:
 *
 *   logical history = back + engine.entries.slice(skip) + forward
 *
 * - Back and forward inside the engine's own entries go to the engine.
 * - Going past them loads the next kept entry in the engine ("crossing"):
 *   the engine entries we leave move to the other side, and `skip` hides
 *   them in the engine's list from then on.
 * - A navigation we didn't start (a link, the URL bar) drops `forward`, as
 *   in any browser.
 *
 * Limitation: if the page itself calls history.back() past the first
 * engine entry, it reaches an entry we hide, and the history we show is
 * off until the next navigation.
 *
 * Saving: on each change, the logical history goes into SessionStore's tab
 * state cache, and the engine id into the tab's custom value "zen-engine".
 * Session store saves both like a Gecko tab's history; for private windows
 * that stays in memory, as for any private tab.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  E10SUtils: "resource://gre/modules/E10SUtils.sys.mjs",
  SessionStore: "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  TabStateCache:
    "moz-src:///browser/components/sessionstore/TabStateCache.sys.mjs",
});

/** The custom tab value that marks a saved engine tab. */
export const ENGINE_TAB_VALUE = "zen-engine";

function entryOf(e) {
  return { url: String(e.url), title: e.title ? String(e.title) : "" };
}

export class ZenEngineHistory {
  #browser;
  /** @type {{url: string, title: string}[]} oldest first */
  #back = [];
  /** @type {{url: string, title: string}[]} nearest first */
  #forward = [];
  #skip = 0;
  /** The entry the view is loading before the engine has committed it. */
  #pending = null;
  /** Navigations we started whose URL change hasn't arrived yet. */
  #expected = 0;

  constructor(browser) {
    this.#browser = browser;
  }

  /** The engine's own entries, as the view reports them. */
  #engine() {
    let view = this.#browser.engineView;
    if (!view) {
      return { entries: [], index: -1 };
    }
    try {
      let entries = Array.from(view.historyEntries || [], entryOf);
      let index = view.historyIndex ?? entries.length - 1;
      return { entries, index };
    } catch (e) {
      return { entries: [], index: -1 };
    }
  }

  /** The engine entries we show, and the current one's index among them. */
  #effective() {
    // An engine can report its history late (CEF sends it after each
    // commit), so an index below `skip` is treated as "not there yet".
    let { entries, index } = this.#engine();
    let shown = entries.slice(this.#skip);
    let shownIndex = index - this.#skip;
    if (this.#pending) {
      if (shownIndex >= 0 && shown.length) {
        this.#pending = null;
      } else {
        return { shown: [this.#pending], shownIndex: 0, waiting: true, index };
      }
    }
    return { shown, shownIndex, waiting: false, index };
  }

  /** For tests and bug reports. */
  get debugState() {
    let name = e => e?.url.split("/").pop();
    return {
      back: this.#back.map(name),
      forward: this.#forward.map(name),
      skip: this.#skip,
      pending: name(this.#pending),
      expected: this.#expected,
      rebases: this.rebases,
    };
  }

  rebases = 0;

  /** The logical history: { entries: [{url, title}], index } (-1 if empty). */
  get state() {
    let { shown, shownIndex } = this.#effective();
    let entries = [...this.#back, ...shown, ...this.#forward];
    let index = shown.length ? this.#back.length + shownIndex : this.#back.length - 1;
    return { entries, index: entries.length ? Math.max(0, index) : -1 };
  }

  get canGoBack() {
    let { shownIndex, waiting } = this.#effective();
    return (!waiting && shownIndex > 0) || this.#back.length > 0;
  }

  get canGoForward() {
    let { shown, shownIndex, waiting } = this.#effective();
    return (
      (!waiting && shownIndex >= 0 && shownIndex < shown.length - 1) ||
      this.#forward.length > 0
    );
  }

  goBack() {
    let { shown, shownIndex, waiting, index } = this.#effective();
    if (!waiting && shownIndex > 0) {
      this.#expected++;
      this.#browser.engineView?.goBack();
      return;
    }
    if (!this.#back.length) {
      return;
    }
    this.#forward.unshift(...shown);
    this.#cross(this.#back.pop(), waiting ? this.#skip + 1 : index + 1);
  }

  goForward() {
    let { shown, shownIndex, waiting, index } = this.#effective();
    if (!waiting && shownIndex >= 0 && shownIndex < shown.length - 1) {
      this.#expected++;
      this.#browser.engineView?.goForward();
      return;
    }
    if (!this.#forward.length) {
      return;
    }
    this.#back.push(...shown);
    this.#cross(this.#forward.shift(), waiting ? this.#skip + 1 : index + 1);
  }

  /**
   * Loads a kept entry in the engine and hides the engine entries before it.
   * `skip` is where that load will land in the engine's list: after the
   * current entry, which may not be reported yet (then it lands at the
   * current `skip`, and the new load one after it).
   */
  #cross(target, skip) {
    this.#skip = Math.max(0, skip);
    this.#pending = target;
    this.#expected++;
    this.#browser.zenLoadHistoryEntry(target.url);
  }

  /**
   * Replaces the history, for a view that is about to be created (or was
   * just created) and will load entries[index]. Returns that entry.
   */
  rebase(entries, index) {
    this.rebases++;
    entries = (entries || []).filter(e => e?.url).map(entryOf);
    if (!entries.length) {
      this.#back = [];
      this.#forward = [];
      this.#pending = null;
      this.#skip = 0;
      return null;
    }
    index = Math.min(Math.max(0, index | 0), entries.length - 1);
    this.#back = entries.slice(0, index);
    this.#forward = entries.slice(index + 1);
    this.#pending = entries[index];
    this.#skip = this.#engine().index + 1;
    // The view's first load is ours.
    this.#expected = 1;
    return this.#pending;
  }

  /** Keeps the current history for a view that is going away. */
  freeze() {
    let { entries, index } = this.state;
    return this.rebase(entries, index);
  }

  /** The view is reloading the current entry. */
  expectReload() {
    this.#expected++;
  }

  /** Called on every URL change the engine reports. */
  onURLChanged(isSameDocument) {
    if (isSameDocument) {
      return;
    }
    if (this.#expected > 0) {
      this.#expected--;
      return;
    }
    // A navigation we didn't start drops the kept forward entries.
    this.#forward = [];
  }

  /** Writes the history into session store, unless the tab is closing. */
  persist() {
    let browser = this.#browser;
    let win = browser.documentGlobal;
    let tab = win?.gBrowser?.getTabForBrowser(browser);
    if (!tab || tab.closing || !browser.permanentKey || browser.mDestroyed) {
      return;
    }
    let { entries, index } = this.state;
    if (!entries.length) {
      return;
    }
    let userContextId = tab.userContextId || 0;
    let attrs = {
      userContextId,
      privateBrowsingId: browser.isPrivate ? 1 : 0,
    };
    let saved = entries.map(e => {
      let principal;
      try {
        principal = Services.scriptSecurityManager.createContentPrincipal(
          Services.io.newURI(e.url),
          attrs
        );
      } catch (ex) {
        principal = Services.scriptSecurityManager.createNullPrincipal(attrs);
      }
      return {
        url: e.url,
        title: e.title,
        triggeringPrincipal_base64: lazy.E10SUtils.serializePrincipal(principal),
        hasUserInteraction: true,
      };
    });
    try {
      lazy.TabStateCache.update(browser.permanentKey, {
        history: { entries: saved, index: index + 1 },
        userContextId,
      });
      // Also marks the window as changed, so the next save includes it.
      lazy.SessionStore.setCustomTabValue(tab, ENGINE_TAB_VALUE, browser.zenEngine);
    } catch (e) {
      console.error("Engine tab: couldn't save its session state", e);
    }
  }
}

/**
 * The history a saved tab had, from session store tab data:
 * { entries: [{url, title}], index } (index 0-based).
 */
export function historyFromTabData(tabData) {
  let entries = (tabData?.entries || []).filter(e => e?.url).map(entryOf);
  let index = Math.min(
    Math.max(0, (tabData?.index || entries.length) - 1),
    Math.max(0, entries.length - 1)
  );
  return { entries, index };
}
