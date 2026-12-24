/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * browser.finder of an engine tab: the part of toolkit's FinderParent that the
 * find bar uses, on top of the engine's own search.
 *
 * Chromium always marks all matches, ignores accents and has no whole-word
 * search, so the find bar hides those three options (zen-engine-tabs.css).
 */

const { FIND_FOUND, FIND_NOTFOUND, FIND_WRAPPED } = Ci.nsITypeAheadFind;

// As in toolkit's Finder.sys.mjs.
const MAX_PREFILL = 150;

let lastFindId = 0;

export class ZenEngineFinder {
  searchString = "";
  caseSensitive = false;
  matchDiacritics = false;
  entireWord = false;
  clipboardSearchString = "";
  /** Whether fastFind() looks for the match before the last one ("?"). */
  searchBackwards = false;

  #browser;
  #listeners = new Set();
  /** The search that runs: {id, backwards, again, previous, reported} */
  #search = null;
  #last = { total: 0, current: 0 };
  #selectionWaiters = [];

  constructor(browser) {
    this.#browser = browser;
  }

  addResultListener(listener) {
    this.#listeners.add(listener);
    listener.setAttribute?.("zen-engine-find", "true");
  }

  removeResultListener(listener) {
    this.#listeners.delete(listener);
    listener.removeAttribute?.("zen-engine-find");
  }

  #notify(method, ...args) {
    for (let listener of [...this.#listeners]) {
      try {
        listener[method]?.(...args);
      } catch (e) {
        console.error(`ZenEngineFinder: ${method}`, e);
      }
    }
  }

  // Searching
  // ---------

  fastFind(text) {
    this.#find(text, this.searchBackwards, false);
  }

  findAgain(text, backwards) {
    this.#find(text, backwards, text === this.searchString && !!this.#last.total);
  }

  #find(text, backwards, again) {
    this.searchString = text;
    if (!text) {
      this.#stop(false);
      this.#report(FIND_FOUND, false);
      this.#notify("onMatchesCountResult", { total: 0, current: 0, limit: 0 });
      return;
    }
    this.#search = {
      id: ++lastFindId,
      backwards: !!backwards,
      again,
      previous: this.#last.current,
      reported: false,
    };
    let sent = this.#browser.sendUIMessage("find", {
      findId: this.#search.id,
      text,
      forward: !backwards,
      matchCase: !!this.caseSensitive,
      again,
    });
    if (!sent) {
      this.#search = null;
      this.#report(FIND_NOTFOUND, !!backwards);
    }
  }

  onResult({ findId, total, current, final }) {
    let search = this.#search;
    if (findId !== search?.id) {
      return;
    }
    // Counting goes on after the first match is shown.
    if (!search.reported && (final || current > 0)) {
      search.reported = true;
      let wrapped =
        search.again &&
        current > 0 &&
        (search.backwards
          ? current >= search.previous
          : current <= search.previous);
      this.#report(
        !total ? FIND_NOTFOUND : wrapped ? FIND_WRAPPED : FIND_FOUND,
        search.backwards
      );
    }
    if (final || total) {
      this.#last = { total, current };
      this.requestMatchesCount();
    }
  }

  #report(result, findBackwards) {
    this.#notify("onFindResult", {
      result,
      findBackwards,
      findAgain: !!this.#search?.again,
      linkURL: "",
      searchString: this.searchString,
      storeResult: true,
      rect: null,
    });
  }

  requestMatchesCount() {
    let { total, current } = this.#last;
    this.#notify("onMatchesCountResult", { total, current, limit: 0 });
  }

  #stop(keepSelection) {
    this.#search = null;
    this.#last = { total: 0, current: 0 };
    this.#browser.sendUIMessage("stopFind", { keepSelection });
  }

  // The page's selection
  // --------------------

  getInitialSelection() {
    this.#selection().then(text =>
      this.#notify("onCurrentSelection", text, true)
    );
  }

  async setSearchStringToSelection() {
    let selectedText = await this.#selection();
    if (selectedText) {
      this.searchString = selectedText;
    }
    return { selectedText };
  }

  #selection() {
    if (!this.#browser.sendUIMessage("getSelection")) {
      return Promise.resolve("");
    }
    let { promise, resolve } = Promise.withResolvers();
    this.#selectionWaiters.push(resolve);
    // The find bar takes no input before the answer: don't wait for a hung
    // page's process.
    this.#browser.documentGlobal.setTimeout(resolve, 500, "");
    return promise;
  }

  onSelection(text) {
    text = text.trim().replace(/\s+/g, " ").slice(0, MAX_PREFILL);
    for (let resolve of this.#selectionWaiters.splice(0)) {
      resolve(text);
    }
  }

  // The find bar
  // ------------

  onFindbarOpen() {}

  onFindbarClose() {
    if (this.#search) {
      this.#stop(true);
    }
  }

  removeSelection() {
    this.searchString = "";
    this.#stop(false);
  }

  focusContent() {
    for (let listener of this.#listeners) {
      if (listener.shouldFocusContent?.() === false) {
        return;
      }
    }
    this.#browser.focus();
  }

  // Enter in quick find: Firefox follows a link that was found, which the
  // engine can't. The match becomes the selection as the bar closes.
  keyPress() {}

  enableSelection() {}
  onHighlightAllChange() {}
  onModalHighlightChange() {}
  async highlight() {}
}

export const gZenEngineFinder = {
  findResult(browser, message) {
    browser.finder.onResult(message);
  },
  selection(browser, { text }) {
    browser.finder.onSelection(text);
  },
};
