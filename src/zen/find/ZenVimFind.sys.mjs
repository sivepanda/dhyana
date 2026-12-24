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

/** How long the find field's IME state may outlive its focus. */
const FOCUS_SETTLE_MS = 1000;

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
  /** Where the last match was, for "?" in Gecko. */
  #lastRect = null;
  #heldKeys = new Set();
  #hints = null;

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
    let { finder } = this.#bar.browser;
    // Engine tabs search in this direction from the first letter on.
    if (this.#bar.browser.zenEngine) {
      finder.searchBackwards = !!this.#phase && this.#backwards;
    }
    this.#original._find(value);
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
        if (hadFocus) {
          // Not finder.focusContent(): it can go to a text field with a match,
          // where the next "/" would be typed.
          browser.focus();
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
    this.#original.onFindResult(data);
    if (!this.#phase || data.result === FIND_NOTFOUND) {
      return;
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
        this.#bar._findAgain(true);
        return;
      }
    }
    this.#lastRect = data.rect;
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
    this.#window.addEventListener("TabSelect", this);
    this.#window.addEventListener("TabRemotenessChange", this);
    // As engine tabs always do.
    this.#browser.finder.onHighlightAllChange(true);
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
    this.#focusSettled = false;
    this.#bar.setAttribute("zen-vim-find", "accepted");
    this.#hints.hidden = false;
    if (!this.#hasPageFocus) {
      this.#browser.focus();
    }
  }

  get #hasPageFocus() {
    return this.#browser.contains(this.#bar.ownerDocument.activeElement);
  }

  /** The find bar is Firefox's again. */
  #leave() {
    this.#phase = null;
    this.#browser.removeEventListener("keydown", this, true);
    this.#browser.removeEventListener("ZenEngineTextInput", this);
    this.#bar.removeEventListener("blur", this, true);
    this.#window.removeEventListener("TabSelect", this);
    this.#window.removeEventListener("TabRemotenessChange", this);
    this.#bar.removeAttribute("zen-vim-find");
    this.#bar.removeAttribute("zen-vim-find-backwards");
    this.#hints.hidden = true;
    if (this.#bar.browser === this.#browser) {
      this.#browser.finder.onHighlightAllChange(this.#bar._highlightAll);
    }
    this.#browser = null;
  }

  #again(opposite) {
    let bar = this.#bar;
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
        this.#onKeydown(event);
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
    if (!this.#isPageEditing) {
      this.#focusSettled = true;
    } else if (
      this.#focusSettled ||
      ChromeUtils.now() - this.#acceptedAt > FOCUS_SETTLE_MS
    ) {
      // The page put the focus in a text field: this is for it.
      this.#bar.close();
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    let command = commandFor(event);
    if (!command) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.#swallowKeyup(event.code);
    this.#run(command);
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
