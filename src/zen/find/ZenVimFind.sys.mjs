/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim's keys for quick find, in Gecko and engine tabs alike: "/" and "?"
 * search as you type, Enter goes back to the page and keeps the match, then
 * "n" and "N" go through the matches until Escape.
 *
 * Opening it is Firefox's own business (FindBarChild; ZenEngineKeys in engine
 * tabs), so a page that uses these keys itself keeps them. This changes what
 * one window's find bar (toolkit/content/widgets/findbar.js) does from there,
 * and only while such a search is on.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const { FIND_NOTFOUND } = Ci.nsITypeAheadFind;
const { IME_STATUS_ENABLED, IME_STATUS_PASSWORD } = Ci.nsIDOMWindowUtils;

const STYLESHEET = "resource:///modules/zen/find/zen-vim-find.css";

/** For a page's process that doesn't answer. */
const FOCUS_SETTLE_MS = 1000;

/** A held key waits this long for the match before. */
const REPEAT_WAIT_MS = 500;

/** For a search that the page's process never answers. */
const SEARCH_WAIT_MS = 1000;

const HINTS = `
  <html:div class="zen-find-hints" hidden="true">
    <html:button class="zen-find-hint tabbable" data-action="next">
      <html:kbd>n</html:kbd><html:span data-l10n-id="zen-find-hint-next"/>
    </html:button>
    <html:button class="zen-find-hint tabbable" data-action="previous">
      <html:kbd>N</html:kbd><html:span data-l10n-id="zen-find-hint-previous"/>
    </html:button>
    <html:button class="zen-find-hint tabbable" data-action="done">
      <html:kbd>Esc</html:kbd><html:span data-l10n-id="zen-find-hint-done"/>
    </html:button>
  </html:div>`;

const lazy = {};
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "enabled",
  "zen.find.vim-keys",
  false
);

/** The command for a key, whatever the keyboard layout's script is. */
function commandFor({ key, code, shiftKey }) {
  if (key === "Escape" || key === "n" || key === "N") {
    return key;
  }
  if (code === "KeyN" && key.length === 1 && key.charCodeAt(0) > 127) {
    return shiftKey ? "N" : "n";
  }
  return null;
}

class VimFind {
  #bar;
  #window;
  /** The methods of the find bar that this one stands in front of. */
  #original = {};

  /** null: not a search of ours. "typing" in the field, or "accepted". */
  #phase = null;
  #backwards = false;
  /** The browser this search is in. */
  #browser = null;
  #acceptedAt = 0;
  /** Whether the page's IME state is known to be the page's own. */
  #focusSettled = false;
  /** When the last "n" or "N" was that has no result yet. */
  #askedAt = 0;
  /**
   * "?" in Gecko takes two searches for each letter (#onFindResult). What
   * happens meanwhile waits: more letters, "n" and "N".
   */
  #typedAt = 0;
  #typedMore = false;
  #againLater = [];
  /** Whether it was the search that put the focus in a text field. */
  #foundField = false;
  /** Where the last match was, for "?" in Gecko. */
  #lastRect = null;
  /** Keys whose keyup the page mustn't see. */
  #heldKeys = new Set();
  /** The key that is down in the find bar. */
  #barKey = "";
  #hints = null;
  /** Gecko marks every match for this search, whatever "Highlight All" says. */
  #marksAll = false;

  constructor(bar) {
    this.#bar = bar;
    this.#window = bar.documentGlobal;
    for (let [name, method] of Object.entries({
      _onBrowserKeypress: event => this.#onBrowserKeypress(event),
      _setFindCloseTimeout: () => this.#setFindCloseTimeout(),
      _finishFAYT: event => this.#finishFAYT(event),
      _find: value => this.#find(value),
      open: mode => this.#open(mode),
      close: noAnim => this.#close(noAnim),
      onMouseUp: () => this.#onMouseUp(),
      onFindResult: data => this.#onFindResult(data),
      onMatchesCountResult: result => this.#onMatchesCountResult(result),
    })) {
      this.#original[name] = bar[name].bind(bar);
      bar[name] = method;
    }
  }

  // The find bar's methods
  // ----------------------

  #onBrowserKeypress(event) {
    let bar = this.#bar;
    let key = event.charCode ? String.fromCharCode(event.charCode) : "";
    let inField =
      !bar.hidden && bar._findField === bar.ownerDocument.activeElement;
    if (
      !lazy.enabled ||
      !bar._manualFAYT ||
      inField ||
      (key !== "/" && key !== "?")
    ) {
      if (!inField && this.#phase) {
        this.#leave();
      }
      this.#original._onBrowserKeypress(event);
      return;
    }
    this.#start(key === "?");
    this.#original._onBrowserKeypress({
      ...event,
      charCode: "/".charCodeAt(0),
    });
    // What the last search left behind.
    this.#original.onMatchesCountResult({ total: 0 });
  }

  /** Quick find stays until the user ends it. */
  #setFindCloseTimeout() {
    if (!this.#phase) {
      this.#original._setFindCloseTimeout();
      return;
    }
    let bar = this.#bar;
    if (bar._quickFindTimeout) {
      this.#window.clearTimeout(bar._quickFindTimeout);
      bar._quickFindTimeout = null;
    }
    bar._updateBrowserWithState();
  }

  /** Enter or Tab in the field. */
  #finishFAYT(event) {
    if (
      this.#phase !== "typing" ||
      event?.keyCode !== event?.DOM_VK_RETURN
    ) {
      return this.#original._finishFAYT(event);
    }
    event.preventDefault();
    this.#accept();
    return true;
  }

  #find(value) {
    if (this.#phase && this.#backwards && !this.#bar.browser.zenEngine) {
      if (this.#isBusy) {
        this.#typedMore = true;
        return;
      }
      if (value || this.#bar._findField.value) {
        this.#typedAt = ChromeUtils.now();
      }
    }
    let { finder } = this.#bar.browser;
    // Engine tabs search in this direction from the first letter on.
    if (this.#bar.browser.zenEngine) {
      finder.searchBackwards = !!this.#phase && this.#backwards;
    }
    this.#original._find(value);
  }

  get #isBusy() {
    return ChromeUtils.now() - this.#typedAt < SEARCH_WAIT_MS;
  }

  #onIdle() {
    this.#typedAt = 0;
    if (this.#typedMore) {
      this.#typedMore = false;
      this.#find();
    } else if (this.#againLater.length) {
      this.#again(this.#againLater.shift());
    }
  }

  #open(mode) {
    // Ctrl+F takes the bar over.
    if (this.#phase && mode === this.#bar.FIND_NORMAL) {
      this.#leave();
    }
    return this.#original.open(mode);
  }

  /** Everything that ends a search comes through here. */
  #close(noAnim) {
    if (this.#phase) {
      let browser = this.#browser;
      let hadFocus = this.#bar.contains(this.#bar.ownerDocument.activeElement);
      this.#leave();
      if (this.#bar.browser === browser) {
        browser.finder.removeSelection();
        this.#original.onMatchesCountResult({ total: 0 });
        if (hadFocus) {
          // Not finder.focusContent(): it can go to a text field with a match,
          // where the next "/" would be typed.
          this.#focusPage(browser);
        }
      }
    }
    this.#original.close(noAnim);
  }

  /** A click in a Gecko page. */
  #onMouseUp() {
    if (!this.#phase) {
      this.#original.onMouseUp();
    } else if (this.#isPageEditing) {
      this.#bar.close();
    } else {
      this.#focusSettled = true;
    }
  }

  #onFindResult(data) {
    this.#askedAt = 0;
    this.#original.onFindResult(data);
    if (!this.#phase) {
      return;
    }
    // "Not found" and "continued from top", which quick find leaves out.
    this.#bar._findStatusDesc.hidden = false;
    if (data.result === FIND_NOTFOUND) {
      this.#onIdle();
      return;
    }
    // With the focus in the page, Gecko moves it to a match in a text field.
    this.#foundField =
      this.#phase === "accepted" && this.#focusSettled && this.#isPageEditing;
    if (!this.#marksAll && !this.#browser.zenEngine) {
      // As engine tabs always do. Not before the first match: until then the
      // page's process has nothing that would remember it.
      this.#marksAll = true;
      this.#browser.finder.onHighlightAllChange(true);
      this.#browser.finder.highlight(true, data.searchString, false);
      this.#bar._updateMatchesCount();
    }
    // Gecko's search as you type only goes forwards, from the last match. "?"
    // wants the one before, unless the last match still is one.
    if (
      this.#backwards &&
      !data.findAgain &&
      data.searchString &&
      !this.#browser.zenEngine
    ) {
      let last = this.#lastRect;
      let isSame =
        last &&
        data.rect &&
        Math.abs(last.left - data.rect.left) < 1 &&
        Math.abs(last.top - data.rect.top) < 1;
      if (!isSame) {
        this.#browser.finder.findAgain(data.searchString, true, false, true);
        return;
      }
    }
    this.#lastRect = data.rect;
    this.#onIdle();
  }

  #onMatchesCountResult(result) {
    this.#original.onMatchesCountResult(result);
    if (this.#phase === "accepted" && result.total > 0) {
      this.#announce(result);
    }
  }

  // The search
  // ----------

  get #isPageEditing() {
    if (this.#browser.zenEngine) {
      return !!this.#browser.imeTarget;
    }
    let status = this.#window.windowUtils.IMEStatus;
    return status === IME_STATUS_ENABLED || status === IME_STATUS_PASSWORD;
  }

  #start(backwards) {
    if (this.#phase) {
      this.#leave();
    }
    this.#phase = "typing";
    this.#backwards = backwards;
    this.#lastRect = null;
    this.#browser = this.#bar.browser;
    this.#browser.addEventListener("keydown", this, true);
    this.#browser.addEventListener("ZenEngineTextInput", this);
    this.#bar.addEventListener("blur", this, true);
    this.#bar.addEventListener("keydown", this, true);
    this.#bar.addEventListener("keyup", this, true);
    this.#window.addEventListener("TabSelect", this);
    this.#window.addEventListener("TabRemotenessChange", this);
    this.#createUI();
    this.#bar.setAttribute("zen-vim-find", "typing");
    this.#bar.toggleAttribute("zen-vim-find-backwards", backwards);
  }

  /** Back to the page, with the match. */
  #accept() {
    if (!this.#bar._findField.value) {
      this.#bar.close();
      return;
    }
    this.#phase = "accepted";
    this.#acceptedAt = ChromeUtils.now();
    this.#focusSettled = !!this.#browser.zenEngine;
    this.#bar.setAttribute("zen-vim-find", "accepted");
    this.#hints.hidden = false;
    if (!this.#hasPageFocus) {
      this.#focusPage(this.#browser);
    }
    if (!this.#focusSettled) {
      this.#waitForFocus();
    }
  }

  /**
   * The find field's IME state lasts until the page's process has the focus
   * and sets its own, which it has done when it answers.
   */
  async #waitForFocus() {
    let acceptedAt = this.#acceptedAt;
    let answer = this.#browser.finder.getInitialSelection();
    await Promise.race([
      answer.catch(() => {}),
      new Promise(resolve =>
        this.#window.setTimeout(resolve, FOCUS_SETTLE_MS)
      ),
    ]);
    if (this.#acceptedAt === acceptedAt) {
      this.#focusSettled = true;
    }
  }

  #focusPage(browser) {
    if (this.#barKey) {
      this.#swallowKeyup(this.#barKey);
      this.#barKey = "";
    }
    browser.focus();
  }

  get #hasPageFocus() {
    return this.#browser.contains(this.#bar.ownerDocument.activeElement);
  }

  /** The find bar is Firefox's again. */
  #leave() {
    this.#phase = null;
    this.#typedAt = 0;
    this.#typedMore = false;
    this.#againLater = [];
    this.#foundField = false;
    this.#browser.removeEventListener("keydown", this, true);
    this.#browser.removeEventListener("ZenEngineTextInput", this);
    this.#bar.removeEventListener("blur", this, true);
    this.#bar.removeEventListener("keydown", this, true);
    this.#bar.removeEventListener("keyup", this, true);
    this.#window.removeEventListener("TabSelect", this);
    this.#window.removeEventListener("TabRemotenessChange", this);
    this.#bar.removeAttribute("zen-vim-find");
    this.#bar.removeAttribute("zen-vim-find-backwards");
    this.#hints.hidden = true;
    if (this.#marksAll && this.#bar.browser === this.#browser) {
      this.#browser.finder.onHighlightAllChange(this.#bar._highlightAll);
    }
    this.#marksAll = false;
    this.#browser = null;
  }

  #again(opposite) {
    if (this.#isBusy) {
      this.#againLater.push(opposite);
      return;
    }
    let bar = this.#bar;
    this.#askedAt = ChromeUtils.now();
    bar.onFindAgainCommand(this.#backwards !== opposite);
    // With findbar.modalHighlight it takes the focus.
    if (this.#phase === "accepted" && !this.#hasPageFocus) {
      this.#browser.focus();
    }
  }

  #run(command) {
    if (command === "Escape") {
      this.#bar.close();
    } else {
      this.#again(command === "N");
    }
  }

  // Events
  // ------

  handleEvent(event) {
    switch (event.type) {
      case "keydown":
        if (event.currentTarget === this.#bar) {
          this.#barKey = event.code;
        } else {
          this.#onKeydown(event);
        }
        break;
      case "keyup":
        this.#barKey = "";
        break;
      case "blur":
        // The find bar would give the match the look of an ordinary selection.
        event.stopImmediatePropagation();
        if (this.#phase === "typing") {
          Services.tm.dispatchToMainThread(() => this.#onFieldLeft());
        }
        break;
      case "ZenEngineTextInput":
        if (this.#phase === "accepted") {
          this.#bar.close();
        }
        break;
      case "TabSelect":
      case "TabRemotenessChange":
        if (
          this.#bar.browser !== this.#browser ||
          this.#window.gBrowser.selectedBrowser !== this.#browser
        ) {
          this.#bar.close(true);
        }
        break;
      case "click":
        this.#onHintClick(event);
        break;
    }
  }

  /** The user clicked the page instead of pressing Enter. */
  #onFieldLeft() {
    if (this.#phase === "typing" && this.#hasPageFocus) {
      this.#accept();
    }
  }

  /** Before the page gets the key, which it doesn't if this one uses it. */
  #onKeydown(event) {
    if (
      this.#phase !== "accepted" ||
      this.#browser.replayingKey ||
      event.isComposing ||
      event.keyCode === event.DOM_VK_PROCESSKEY ||
      ["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(event.key) ||
      // DevTools can share an engine tab's element.
      (this.#browser.zenEngine &&
        !event.target.closest(".zen-engine-placeholder"))
    ) {
      return;
    }
    if (!lazy.enabled) {
      this.#bar.close();
      return;
    }
    let command =
      event.ctrlKey || event.altKey || event.metaKey ? null : commandFor(event);
    if (
      this.#focusSettled &&
      this.#isPageEditing &&
      !(command && this.#foundField)
    ) {
      // The page or the user put the focus in a text field: this is for it.
      this.#bar.close();
      return;
    }
    if (!command) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.#swallowKeyup(event.code);
    // Gecko mixes up searches that overlap at the end of the page.
    if (
      !event.repeat ||
      ChromeUtils.now() - this.#askedAt > REPEAT_WAIT_MS
    ) {
      this.#run(command);
    }
  }

  /** A page shouldn't see a key go up that never went down. */
  #swallowKeyup(code) {
    if (this.#heldKeys.has(code)) {
      return;
    }
    this.#heldKeys.add(code);
    let onKeyup = event => {
      if (event.code === code) {
        this.#window.removeEventListener("keyup", onKeyup, true);
        this.#heldKeys.delete(code);
        event.preventDefault();
        event.stopPropagation();
      }
    };
    this.#window.addEventListener("keyup", onKeyup, true);
  }

  // UI
  // --

  #createUI() {
    if (this.#hints) {
      return;
    }
    let { windowUtils, MozXULElement } = this.#window;
    try {
      windowUtils.loadSheetUsingURIString(
        STYLESHEET,
        windowUtils.AUTHOR_SHEET
      );
    } catch (e) {
      // Another find bar of this window did.
    }
    this.#bar
      .getElement("findbar-container")
      .append(MozXULElement.parseXULToFragment(HINTS));
    this.#hints = this.#bar.querySelector(".zen-find-hints");
    this.#hints.addEventListener("click", this);
  }

  #onHintClick(event) {
    if (!this.#phase) {
      return;
    }
    switch (event.target.closest("button")?.dataset.action) {
      case "next":
        this.#again(false);
        break;
      case "previous":
        this.#again(true);
        break;
      case "done":
        this.#bar.close();
        break;
    }
  }

  /** The focus is in the page, so a screen reader wouldn't read the count. */
  async #announce({ total, current, limit }) {
    let [message] = await this.#bar.ownerDocument.l10n.formatMessages([
      total === -1
        ? { id: "findbar-found-matches-count-limit", args: { limit } }
        : { id: "findbar-found-matches", args: { current, total } },
    ]);
    let raw = message?.attributes?.find(({ name }) => name === "value")?.value;
    if (raw && this.#phase === "accepted") {
      this.#window.A11yUtils?.announce({ raw });
    }
  }
}

export const ZenVimFind = {
  _bars: new WeakSet(),

  /** Called for each find bar as it is made. */
  attach(bar) {
    if (bar && !this._bars.has(bar)) {
      this._bars.add(bar);
      new VimFind(bar);
    }
  },
};
