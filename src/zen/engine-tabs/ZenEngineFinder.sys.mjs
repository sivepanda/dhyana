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
  /** The search that runs: {id, text, backwards, again, previous,
   * reported, isTyped, isQuiet, resolve} */
  #search = null;
  #last = { total: 0, current: 0 };
  /** What to search for backwards next, while a search for less of it runs. */
  #typed = "";
  #typing = false;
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
    this.#typed = this.searchBackwards ? text : "";
    if (!this.#typed) {
      this.#find(text, false, false);
      return;
    }
    this.searchString = text;
    if (!this.#typing) {
      this.#typing = true;
      this.#findTyped()
        .catch(console.error)
        .finally(() => (this.#typing = false));
    }
  }

  /**
   * Backwards as you type. Chromium starts a new search at the last match and
   * finds that one again only if it goes forwards, so for more of the same
   * text this starts from the match after it: "n", "ne", "nee" stay put.
   */
  async #findTyped() {
    let goOn = true;
    while (goOn && this.#typed) {
      let last = this.#search;
      let { total, current } = this.#last;
      let found = last?.isTyped && current ? last.text : "";
      let isLonger = found && this.#typed.startsWith(found);
      if (isLonger && current < total) {
        goOn = await this.#ask(found, false, true, { isQuiet: true });
      } else if (isLonger || !found.startsWith(this.#typed)) {
        // From the end of the page.
        this.#stop(false);
      }
      let text = this.#typed;
      this.#typed = "";
      if (goOn && text) {
        // The last match still is one.
        let isShorter = !isLonger && found.startsWith(text);
        goOn = await this.#ask(text, !isShorter, false, { isTyped: true });
      }
    }
  }

  /** #find() that resolves with the last result, or false if it has none. */
  #ask(text, backwards, again, more) {
    let { promise, resolve } = Promise.withResolvers();
    this.#find(text, backwards, again, { ...more, resolve });
    return promise;
  }

  findAgain(text, backwards) {
    this.#typed = "";
    this.#find(text, backwards, text === this.searchString && !!this.#last.total);
  }

  #find(text, backwards, again, more = {}) {
    this.#search?.resolve?.(false);
    this.searchString = this.#typed || text;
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
      text,
      ...more,
    };
    let sent = this.#browser.sendUIMessage("find", {
      findId: this.#search.id,
      text,
      forward: !backwards,
      matchCase: !!this.caseSensitive,
      again,
    });
    if (!sent) {
      more.resolve?.(false);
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
    if (search.isQuiet) {
      search.reported = true;
    }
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
      if (!search.isQuiet) {
        this.requestMatchesCount();
      }
    }
    if (final) {
      search.resolve?.(true);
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
    this.#search?.resolve?.(false);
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
    this.#typed = "";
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
