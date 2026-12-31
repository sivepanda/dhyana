/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim's keys for quick find, in Gecko and engine tabs alike: "/" and "?"
 * search as you type, Enter goes back to the page and keeps the match, then
 * "n" and "N" go through the matches until Escape.
 *
 * With zen.find.vim-mode, Enter begins vim navigation: "j", "k" and others move
 * the page too (ZenVimNavigation), the find bar folds away and a pill says what
 * is on (ZenVimPill). It can also begin without a search, from its shortcut.
 * There, Escape ends a search first, and navigation the next time. It ends with
 * the page, unless one of its own keys led to the next one or to another tab.
 * The user can change the keys (ZenVimKeymap) and keep all of this away from
 * websites (ZenVimSites).
 *
 * Opening quick find is Firefox's own business (FindBarChild; ZenEngineKeys in
 * engine tabs), so a page that uses these keys itself keeps them, unless
 * zen.find.override-websites is on (ZenFindOverrideChild). This changes what
 * one tab's find bar (toolkit/content/widgets/findbar.js) does from there, and
 * only while such a search or navigation is on.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

import { ZenVimHints } from "resource:///modules/zen/find/ZenVimHints.sys.mjs";
import {
  EngineSwitch,
  gZenVimKeymap,
} from "resource:///modules/zen/find/ZenVimKeymap.sys.mjs";
import {
  SEQUENCE_MS,
  ZenVimKeys,
  ZenVimPage,
} from "resource:///modules/zen/find/ZenVimNavigation.sys.mjs";
import { ZenVimPill } from "resource:///modules/zen/find/ZenVimPill.sys.mjs";
import { gZenVimSites } from "resource:///modules/zen/find/ZenVimSites.sys.mjs";

const { FIND_NOTFOUND } = Ci.nsITypeAheadFind;
const { IME_STATUS_ENABLED, IME_STATUS_PASSWORD } = Ci.nsIDOMWindowUtils;

const STYLESHEET = "resource:///modules/zen/find/zen-vim-find.css";

/** For a page's process that doesn't answer. */
const FOCUS_SETTLE_MS = 1000;

/** A held key waits this long for the match before. */
const REPEAT_WAIT_MS = 500;

/** How long it says that a website doesn't get the keys. */
const EXCLUDED_MS = 6000;

/** Longer text on the clipboard is neither an address nor a search. */
const MAX_COPIED = 65536;

/** For a search that the page's process never answers. */
const SEARCH_WAIT_MS = 1000;

/** So long after one of its keys the next page or tab is because of it. */
const LOAD_MS = 10000;
const SWITCH_MS = 2000;

/** For the focus to come back from the URL bar, and the tab or space with it. */
const URLBAR_MS = 300;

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
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
  UrlbarUtils: "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs",
});
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "clipboardHelper",
  "@mozilla.org/widget/clipboardhelper;1",
  Ci.nsIClipboardHelper
);
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "enabled",
  "zen.find.vim-keys",
  false
);
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "navigationEnabled",
  "zen.find.vim-mode",
  false
);

const canNavigate = browser =>
  lazy.enabled &&
  lazy.navigationEnabled &&
  !gZenVimSites.entriesFor(browser.currentURI).length;

const run = (win, id) => win.document.getElementById(id).doCommand();

function readClipboard(win) {
  let transferable = Cc["@mozilla.org/widget/transferable;1"].createInstance(
    Ci.nsITransferable
  );
  transferable.init(win.docShell.QueryInterface(Ci.nsILoadContext));
  transferable.addDataFlavor("text/plain");
  let data = {};
  try {
    Services.clipboard.getData(
      transferable,
      Services.clipboard.kGlobalClipboard,
      win.browsingContext.currentWindowContext
    );
    transferable.getTransferData("text/plain", data);
  } catch (e) {
    // No text.
  }
  let text = data.value?.QueryInterface(Ci.nsISupportsString).data ?? "";
  return text.length > MAX_COPIED ? "" : text.trim();
}

/** Whether it would run in the page that is there, or carries a script. */
function isScript(uri) {
  let { URI_INHERITS_SECURITY_CONTEXT, URI_OPENING_EXECUTES_SCRIPT } =
    Ci.nsIProtocolHandler;
  let util = Services.io.QueryInterface(Ci.nsINetUtil);
  return (
    uri.schemeIs("blob") ||
    [URI_INHERITS_SECURITY_CONTEXT, URI_OPENING_EXECUTES_SCRIPT].some(flag =>
      util.URIChainHasFlags(uri, flag)
    )
  );
}

/**
 * Opens what is on the clipboard as if pasted in the URL bar: an address, or
 * else a search for it. Never "javascript:", "data:" and the like.
 */
function openCopied(win, where) {
  let { UrlbarShared, UrlbarUtils, PrivateBrowsingUtils } = lazy;
  let isPrivate = PrivateBrowsingUtils.isWindowPrivate(win);
  let copied = readClipboard(win);
  let text =
    copied &&
    UrlbarShared.sanitizeTextFromClipboard(
      copied,
      UrlbarUtils.getFixupPrimitives(copied, isPrivate)
    ).trim();
  let info = text ? UrlbarUtils.getURIFixupInfo(text, isPrivate) : null;
  let uri = info?.preferredURI;
  if (!uri || isScript(uri)) {
    ZenVimFind.stopFollowing(win);
    win.gZenUIManager.showToast("zen-vim-nothing-to-open-toast");
    return;
  }
  win.openTrustedLinkIn(uri.spec, where, {
    postData: info.postData,
    inBackground: false,
  });
}

/** What the browser does for a key, not the page. Held down only if it says so.
 * "follow": navigation goes on in the page or tab that this leads to. "urlbar":
 * the same once the URL bar is done. */
const BROWSER_COMMANDS = {
  back: { run: win => win.BrowserCommands.back(), follow: LOAD_MS },
  forward: { run: win => win.BrowserCommands.forward(), follow: LOAD_MS },
  reload: { run: win => win.BrowserCommands.reload(), follow: LOAD_MS },
  copyAddress: { run: win => run(win, "cmd_zenCopyCurrentURL") },
  openCopied: { run: win => openCopied(win, "current"), follow: LOAD_MS },
  openCopiedInNewTab: { run: win => openCopied(win, "tab"), follow: LOAD_MS },
  switchEngine: {
    run: win => {
      EngineSwitch.run(win.gBrowser.selectedTab);
    },
    follow: LOAD_MS,
  },
  nextTab: {
    run: win => run(win, "Browser:NextTab"),
    follow: SWITCH_MS,
    repeats: true,
  },
  previousTab: {
    run: win => run(win, "Browser:PrevTab"),
    follow: SWITCH_MS,
    repeats: true,
  },
  firstTab: {
    run: win => win.gBrowser.selectTabAtIndex(0),
    follow: SWITCH_MS,
  },
  lastTab: {
    run: win => win.gBrowser.selectTabAtIndex(-1),
    follow: SWITCH_MS,
  },
  closeTab: { run: win => run(win, "cmd_close"), follow: SWITCH_MS },
  reopenTab: {
    run: win => run(win, "History:UndoCloseTab"),
    follow: SWITCH_MS,
  },
  newTab: { run: win => run(win, "cmd_newNavigatorTab") },
  openAddress: { run: win => run(win, "Browser:OpenLocation"), urlbar: true },
  searchTabs: { run: win => win.gURLBar.search("%"), urlbar: true },
  searchSpaces: {
    run: win => win.gURLBar.search("`"),
    urlbar: true,
    spaces: true,
  },
  nextSpace: {
    run: win => win.gZenWorkspaces.changeWorkspaceShortcut(),
    follow: SWITCH_MS,
    spaces: true,
  },
  previousSpace: {
    run: win => win.gZenWorkspaces.changeWorkspaceShortcut(-1),
    follow: SWITCH_MS,
    spaces: true,
  },
};

class VimFind {
  #bar;
  #window;
  /** The methods of the find bar that this one stands in front of. */
  #original = {};

  /**
   * null: nothing of ours. "typing" in the field, or "accepted": the page has
   * the focus and this one its keys.
   */
  #phase = null;
  /** Whether those are all of vim navigation's keys, or just find's. */
  #isNavigating = false;
  /** Whether "typing" began in vim navigation, where its end leads back. */
  #cameFromNavigation = false;
  /** Whether there is a search. Navigation goes without. */
  #hasSearch = false;
  #keys = new ZenVimKeys();
  #pendingTimer = 0;
  /** ZenVimHints, while they are there. */
  #linkHints = null;
  /** The page, from "accepted" on. */
  #page = null;
  #pill;
  /** For a moment, while navigation goes on without its search. */
  #keepsPill = false;
  #backwards = false;
  /** The browser this search is in. */
  #browser = null;
  #acceptedAt = 0;
  /** The last result of onMatchesCountResult() that means something. */
  #count = null;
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
    this.#pill = new ZenVimPill(this.#window, {
      command: command => this.#run(command),
      keydown: event => this.#onPillKeydown(event),
      exclude: () => this.#excludeSite(),
    });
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
      gZenVimSites.entriesFor(bar.browser.currentURI).length ||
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
    if (this.#phase !== "typing" || event?.keyCode !== event?.DOM_VK_RETURN) {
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
      let hadSearch = this.#hasSearch;
      let { activeElement } = this.#bar.ownerDocument;
      let hadFocus =
        this.#bar.contains(activeElement) || this.#pill.contains(activeElement);
      this.#leave();
      if (this.#bar.browser === browser) {
        if (hadSearch) {
          browser.finder.removeSelection();
          this.#original.onMatchesCountResult({ total: 0 });
        }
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
      this.#setCount({ total: 0, current: 0 });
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
    if (!this.#phase) {
      return;
    }
    // 0 also comes with an empty field; #onFindResult knows the difference.
    if (result.total) {
      this.#setCount(result);
      if (this.#phase === "accepted") {
        this.#announce(result);
      }
    }
  }

  #setCount(result) {
    this.#count = result;
    this.#pill.setCount(result);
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

  /** Opens quick find from its shortcut, or closes it. */
  toggle() {
    let bar = this.#bar;
    let wasTyping =
      !bar.hidden &&
      bar._findField === bar.ownerDocument.activeElement &&
      bar.findMode !== bar.FIND_NORMAL;
    let cameFromNavigation = this.#cameFromNavigation;
    if (!bar.hidden && this.#phase !== "accepted") {
      bar.close(true);
    }
    if (wasTyping) {
      if (cameFromNavigation) {
        this.toggleNavigation();
      }
      return;
    }
    // The shortcut works even where "/" is turned off.
    let isManual = bar._manualFAYT;
    bar._manualFAYT = true;
    try {
      bar._onBrowserKeypress({
        type: "keypress",
        cancelable: true,
        charCode: "/".charCodeAt(0),
        keyCode: 0,
      });
    } finally {
      bar._manualFAYT = isManual;
    }
  }

  /** Vim navigation without a search, from its shortcut, or the end of it. */
  get isNavigating() {
    return this.#phase === "accepted" && this.#isNavigating;
  }

  /** In the next page or tab, with the keys that came on the way there. */
  goOn(events) {
    if (!this.isNavigating) {
      this.toggleNavigation();
    }
    for (let event of events) {
      if (this.isNavigating) {
        this.#onKey(event);
      }
    }
  }

  /** The same tab has another page now. */
  #startAgain() {
    this.#keepsPill = true;
    try {
      this.#bar.close(true);
      this.toggleNavigation();
    } finally {
      this.#keepsPill = false;
    }
  }

  toggleNavigation() {
    if (this.#phase === "accepted") {
      this.#bar.close();
      return;
    }
    if (!canNavigate(this.#bar.browser)) {
      return;
    }
    if (this.#phase === "typing") {
      this.#accept();
      return;
    }
    if (!this.#bar.hidden) {
      this.#bar.close(true);
    }
    this.#begin(false);
    this.#accept();
  }

  /** Escape: the search ends if there is one, or else everything. */
  #escape() {
    let goesOn =
      canNavigate(this.#browser) &&
      (this.#cameFromNavigation || (this.#isNavigating && this.#hasSearch));
    this.#keepsPill = goesOn;
    if (!goesOn) {
      ZenVimFind.stopFollowing(this.#window);
    }
    try {
      this.#bar.close(goesOn);
      if (goesOn) {
        this.toggleNavigation();
      }
    } finally {
      this.#keepsPill = false;
    }
  }

  #begin(hasSearch) {
    if (this.#phase) {
      this.#leave();
    }
    this.#hasSearch = hasSearch;
    this.#phase = "typing";
    this.#setCount(null);
    this.#browser = this.#bar.browser;
    this.#page = new ZenVimPage(this.#browser);
    this.#browser.addEventListener("keydown", this, true);
    this.#browser.addEventListener("mousedown", this, true);
    this.#browser.addEventListener("ZenEngineTextInput", this);
    this.#browser.addEventListener("ZenVimNavigationField", this);
    this.#bar.addEventListener("blur", this, true);
    this.#bar.addEventListener("keydown", this, true);
    this.#bar.addEventListener("keyup", this, true);
    this.#window.addEventListener("focusin", this);
    this.#window.addEventListener("TabSelect", this);
    this.#window.addEventListener("TabRemotenessChange", this);
    this.#window.gBrowser.addTabsProgressListener(this);
  }

  #start(backwards) {
    let cameFromNavigation = this.#isNavigating;
    this.#begin(true);
    this.#cameFromNavigation = cameFromNavigation;
    this.#backwards = backwards;
    this.#lastRect = null;
    this.#createUI();
    this.#bar.setAttribute("zen-vim-find", "typing");
    this.#bar.toggleAttribute("zen-vim-find-backwards", backwards);
  }

  /**
   * Back to the page, with the match.
   *
   * @param {boolean} isClick The user clicked something there. Otherwise a
   *   text field that had the focus before (the shortcuts work there) gives it
   *   up.
   */
  #accept(isClick = false) {
    let query = this.#hasSearch ? this.#bar._findField.value : "";
    if (!query && (isClick || !canNavigate(this.#browser))) {
      this.#bar.close();
      return;
    }
    this.#phase = "accepted";
    this.#cameFromNavigation = false;
    this.#isNavigating = canNavigate(this.#browser);
    this.#acceptedAt = ChromeUtils.now();
    this.#keys.reset();
    if (this.#hasSearch) {
      this.#hasSearch = !!query;
      this.#bar.setAttribute("zen-vim-find", "accepted");
      this.#bar.toggleAttribute("zen-vim-mode", this.#isNavigating);
      this.#hints.hidden = this.#isNavigating;
      this.#labelHints();
    }
    this.#focusSettled = false;
    let hasStarted = this.#page.start(!isClick);
    if (!this.#hasPageFocus) {
      this.#focusPage(this.#browser);
    }
    if (this.#isNavigating) {
      if (!this.#pill.isShown) {
        this.#pill.show(this.#browser);
      }
      this.#pill.setSearch(
        query ? { query, backwards: this.#backwards } : null
      );
      this.#pill.setCount(this.#count);
      if (!query) {
        this.#window.A11yUtils?.announce({ id: "zen-vim-announcement" });
      }
    }
    this.#waitForFocus(hasStarted);
  }

  /**
   * The find field's IME state lasts until the page's process has the focus
   * and sets its own, which it has done when it answers. An engine tells when
   * a text field has lost the focus.
   */
  async #waitForFocus(hasStarted) {
    let acceptedAt = this.#acceptedAt;
    let browser = this.#browser;
    let answer;
    if (!browser.zenEngine) {
      answer = hasStarted.then(() => browser.finder.getInitialSelection());
    } else if (browser.imeTarget) {
      answer = new Promise(resolve =>
        browser.addEventListener("ZenEngineTextInput", resolve, { once: true })
      );
    } else {
      answer = Promise.resolve();
    }
    await Promise.race([
      answer.catch(() => {}),
      new Promise(resolve => this.#window.setTimeout(resolve, FOCUS_SETTLE_MS)),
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
    if (this.#phase === "accepted") {
      this.#linkHints?.end();
      this.#page.stop();
    }
    this.#setPending("");
    this.#phase = null;
    this.#acceptedAt = 0;
    this.#isNavigating = false;
    this.#cameFromNavigation = false;
    this.#hasSearch = false;
    this.#page = null;
    if (!this.#keepsPill) {
      this.#pill.hide();
    }
    this.#typedAt = 0;
    this.#typedMore = false;
    this.#againLater = [];
    this.#foundField = false;
    this.#browser.removeEventListener("keydown", this, true);
    this.#browser.removeEventListener("mousedown", this, true);
    this.#browser.removeEventListener("ZenEngineTextInput", this);
    this.#browser.removeEventListener("ZenVimNavigationField", this);
    this.#bar.removeEventListener("blur", this, true);
    this.#bar.removeEventListener("keydown", this, true);
    this.#bar.removeEventListener("keyup", this, true);
    this.#window.gBrowser.removeTabsProgressListener(this);
    this.#window.removeEventListener("focusin", this);
    this.#window.removeEventListener("TabSelect", this);
    this.#window.removeEventListener("TabRemotenessChange", this);
    this.#bar.removeAttribute("zen-vim-find");
    this.#bar.removeAttribute("zen-vim-find-backwards");
    this.#bar.removeAttribute("zen-vim-mode");
    if (this.#hints) {
      this.#hints.hidden = true;
    }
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

  #run(command, repeat = false) {
    if (this.#pill.hideHelp() && ["leave", "help"].includes(command)) {
      return;
    }
    switch (command) {
      case "leave":
        this.#escape();
        return;
      case "help":
        this.#pill.endIntro();
        this.#pill.toggleHelp();
        return;
      case "find":
      case "findBackwards":
        this.#bar._onBrowserKeypress({
          type: "keypress",
          cancelable: true,
          charCode: (command === "find" ? "/" : "?").charCodeAt(0),
          keyCode: 0,
        });
        return;
      case "links":
      case "linksInNewTab":
      case "copyLink":
        if (!repeat) {
          this.#showLinkHints(command);
        }
        break;
      case "focusField":
        if (!repeat) {
          // The focus will be where the user wants it: navigation ends.
          this.#focusSettled = true;
          this.#page.focusField().catch(console.error);
        }
        break;
      case "nextMatch":
      case "previousMatch":
        // Gecko mixes up searches that overlap at the end of the page.
        if (
          this.#hasSearch &&
          (!repeat || ChromeUtils.now() - this.#askedAt > REPEAT_WAIT_MS)
        ) {
          this.#again(command === "previousMatch");
        }
        break;
      default:
        if (ZenVimPage.isMove(command)) {
          this.#page.move(command, { repeat });
        } else if (BROWSER_COMMANDS[command]) {
          this.#runInBrowser(BROWSER_COMMANDS[command], repeat);
        }
    }
    this.#pill.endIntro();
  }

  #runInBrowser({ run: action, follow, urlbar, repeats, spaces }, repeat) {
    let win = this.#window;
    if (
      (repeat && !repeats) ||
      (spaces && win.gZenWorkspaces.privateWindowOrDisabled)
    ) {
      return;
    }
    if (follow) {
      ZenVimFind.follow(win, follow);
    } else if (urlbar) {
      ZenVimFind.followUrlbar(win);
    }
    action(win);
  }

  /** The user wants the keys off on this website. */
  #excludeSite() {
    let browser = this.#browser;
    let host = gZenVimSites.of(browser);
    if (!host) {
      return;
    }
    gZenVimSites.add(host);
    this.#bar.close();
    ZenVimFind.sayExcluded(this.#window, browser);
  }

  #setPending(keys) {
    this.#window.clearTimeout(this.#pendingTimer);
    this.#pill.setPending(keys);
    if (keys && !this.#linkHints) {
      this.#pendingTimer = this.#window.setTimeout(
        () => this.#pill.setPending(""),
        SEQUENCE_MS
      );
    }
  }

  #showLinkHints(command) {
    let browser = this.#browser;
    let name = gZenVimKeymap.display(gZenVimKeymap.keysOf(command)[0] ?? "");
    let onLink = address => {
      lazy.clipboardHelper.copyString(address);
      this.#window.gZenUIManager.showToast("zen-vim-link-copied-toast");
    };
    let onAnswer = ({ detail }) => {
      if (detail.type === "hintsGone") {
        this.#linkHints?.end();
      }
    };
    browser.addEventListener("ZenVimNavigationAnswer", onAnswer);
    this.#linkHints = new ZenVimHints(this.#page, {
      newTab: command === "linksInNewTab",
      onLink: command === "copyLink" ? onLink : null,
      onType: typed =>
        this.#setPending(`${name} ${typed.toUpperCase()}`.trim()),
      onEnd: hasHit => {
        browser.removeEventListener("ZenVimNavigationAnswer", onAnswer);
        this.#linkHints = null;
        this.#setPending("");
        if (hasHit && command !== "copyLink") {
          ZenVimFind.follow(this.#window, LOAD_MS);
        }
      },
    });
    this.#setPending(name);
    this.#linkHints.show().catch(e => {
      console.error(e);
      this.#linkHints?.end();
    });
  }

  /** A new page in the tab, for the find bar's own closing needs a search. */
  onLocationChange(browser, webProgress, request, location, flags) {
    if (
      browser === this.#browser &&
      webProgress.isTopLevel &&
      !(flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT)
    ) {
      let goesOn = this.isNavigating && ZenVimFind.isFollowing(this.#window);
      if (goesOn && canNavigate(browser)) {
        this.#startAgain();
      } else {
        this.#bar.close();
        if (goesOn) {
          ZenVimFind.sayExcluded(this.#window, browser);
        }
      }
    }
  }

  // Events
  // ------

  handleEvent(event) {
    switch (event.type) {
      case "keydown":
        if (event.currentTarget === this.#bar) {
          this.#barKey = event.code;
          if (
            event.key === "Escape" &&
            this.#cameFromNavigation &&
            !event.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            this.#escape();
          }
        } else {
          this.#onKeydown(event);
        }
        break;
      case "keyup":
        this.#barKey = "";
        break;
      case "mousedown":
        // A click settles where the focus is: what's typed next is for the
        // text field, if it was one.
        if (this.#phase === "accepted") {
          this.#focusSettled = true;
        }
        break;
      case "blur":
        // The find bar would give the match the look of an ordinary selection.
        event.stopImmediatePropagation();
        if (this.#phase === "typing") {
          Services.tm.dispatchToMainThread(() => this.#onFieldLeft());
        }
        break;
      case "ZenEngineTextInput":
        if (!event.detail.on) {
          break;
        }
      // Falls through.
      case "ZenVimNavigationField":
        if (this.#phase === "accepted" && this.#focusSettled) {
          this.#bar.close();
        }
        break;
      case "focusin":
        this.#onFocusin(event.composedTarget);
        break;
      case "TabSelect":
      case "TabRemotenessChange":
        if (
          this.#bar.browser !== this.#browser ||
          this.#window.gBrowser.selectedBrowser !== this.#browser
        ) {
          let goesOn =
            this.isNavigating && ZenVimFind.isFollowing(this.#window);
          this.#bar.close(true);
          if (goesOn) {
            ZenVimFind.goOn(this.#window);
          }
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
      this.#accept(true);
    }
  }

  /** The URL bar, or another text field of the browser. */
  #onFocusin(target) {
    if (!this.#browser.contains(target) && !this.#pill.contains(target)) {
      this.#linkHints?.end();
    }
    if (
      this.#phase === "accepted" &&
      ["input", "textarea"].includes(target.localName) &&
      !this.#browser.contains(target) &&
      !this.#bar.contains(target)
    ) {
      this.#bar.close();
    }
  }

  /** The keys work in the pill too, but for those that press its buttons. */
  #onPillKeydown(event) {
    if (this.#onKey(event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  /** @returns {boolean} Whether it was one of ours. */
  #onKey(event) {
    if (this.#linkHints) {
      if (!event.ctrlKey && !event.altKey && !event.metaKey) {
        this.#linkHints.onKey(event);
        return true;
      }
      this.#linkHints.end();
    }
    let key = this.#keys.commandFor(event, this.#isNavigating);
    this.#setPending(gZenVimKeymap.display(key?.pending ?? ""));
    if (!key && (event.ctrlKey || event.altKey || event.metaKey)) {
      // One of the browser's shortcuts may lead somewhere else.
      ZenVimFind.stopFollowing(this.#window);
    }
    if (key?.command) {
      this.#run(key.command, event.repeat);
    }
    return !!key;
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
    // Turned off in the settings meanwhile.
    if (!lazy.enabled || (this.#isNavigating && !canNavigate(this.#browser))) {
      this.#bar.close();
      return;
    }
    if (
      this.#focusSettled &&
      this.#isPageEditing &&
      !this.#linkHints &&
      !(this.#foundField && this.#keys.isOurs(event, this.#isNavigating))
    ) {
      // The page or the user put the focus in a text field: this is for it.
      this.#bar.close();
      return;
    }
    if (this.#onKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      this.#swallowKeyup(event.code);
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
      windowUtils.loadSheetUsingURIString(STYLESHEET, windowUtils.AUTHOR_SHEET);
    } catch (e) {
      // Another find bar of this window did.
    }
    this.#bar
      .getElement("findbar-container")
      .append(MozXULElement.parseXULToFragment(HINTS));
    this.#hints = this.#bar.querySelector(".zen-find-hints");
    this.#hints.addEventListener("click", this);
  }

  /** The keys that find's hints name. */
  #labelHints() {
    for (let [action, command] of [
      ["next", "nextMatch"],
      ["previous", "previousMatch"],
    ]) {
      let [keys = "–"] = gZenVimKeymap.keysOf(command);
      this.#hints.querySelector(`[data-action="${action}"] > kbd`).textContent =
        gZenVimKeymap.display(keys);
    }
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
  /** find bar -> VimFind */
  _bars: new WeakMap(),

  /** Called for each find bar as it is made. */
  attach(bar) {
    if (bar && !this._bars.has(bar)) {
      this._bars.set(bar, new VimFind(bar));
    }
    return this._bars.get(bar);
  },

  /** The shortcut for quick find: works on every page, and from text fields. */
  async toggle(win) {
    (await this._forSelectedTab(win))?.toggle();
  },

  /** The shortcut for vim navigation. */
  async toggleNavigation(win) {
    let browser = win.gBrowser.selectedBrowser;
    if (canNavigate(browser)) {
      (await this._forSelectedTab(win))?.toggleNavigation();
    } else {
      this.sayExcluded(win, browser);
    }
  },

  /** Says why nothing happens on a website where the user turned it off. */
  sayExcluded(win, browser) {
    let uri = browser.currentURI;
    let [host] = gZenVimSites.entriesFor(uri);
    if (!host || !lazy.enabled || !lazy.navigationEnabled) {
      return;
    }
    win.gZenUIManager.showToast("zen-vim-site-off-toast", {
      l10nArgs: { site: gZenVimSites.display(host) },
      descriptionId: "zen-vim-site-off-toast-description",
      timeout: EXCLUDED_MS,
      button: {
        id: "zen-vim-site-on-button",
        l10nId: "zen-vim-site-on-button",
        command: () => {
          win.gZenUIManager.hideToast("zen-vim-site-off-toast");
          gZenVimSites.removeFor(uri);
          if (win.gBrowser.selectedBrowser === browser) {
            this.toggleNavigation(win).catch(console.error);
          }
        },
      },
    });
  },

  // Navigation in the next page or tab
  // ----------------------------------

  /** window -> until when what comes next is because of its keys */
  _following: new WeakMap(),
  /** window -> AbortController of what waits for the URL bar */
  _urlbar: new WeakMap(),

  follow(win, ms) {
    this._following.set(win, ChromeUtils.now() + ms);
    // The user goes on with the mouse: what comes next is because of that.
    win.addEventListener("mousedown", () => this.stopFollowing(win), {
      capture: true,
      once: true,
    });
  },

  stopFollowing(win) {
    this._following.delete(win);
  },

  isFollowing(win) {
    return ChromeUtils.now() < (this._following.get(win) ?? 0);
  },

  /** Begins it in the selected tab. Keys that come first wait for that. */
  async goOn(win) {
    let events = [];
    let onKeydown = event => {
      let { key, code, shiftKey, repeat, timeStamp } = event;
      if (
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        ["Shift", "AltGraph"].includes(key) ||
        // Between two tabs the focus is in neither. Not for the URL bar.
        event.target.closest?.("input, textarea, [contenteditable]")
      ) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      events.push({ key, code, shiftKey, repeat, timeStamp });
    };
    win.addEventListener("keydown", onKeydown, true);
    let find;
    try {
      find = await this._forSelectedTab(win);
    } finally {
      win.removeEventListener("keydown", onKeydown, true);
    }
    if (find && !win.gURLBar.focused) {
      let browser = win.gBrowser.selectedBrowser;
      if (canNavigate(browser)) {
        find.goOn(events);
      } else {
        this.sayExcluded(win, browser);
      }
    }
  },

  /** Once the URL bar gives the focus back to a page, whichever it is then. */
  followUrlbar(win) {
    this._urlbar.get(win)?.abort();
    let controller = new AbortController();
    let { signal } = controller;
    this._urlbar.set(win, controller);
    // The user is somewhere else, perhaps in a text field.
    win.addEventListener("mousedown", () => controller.abort(), {
      signal,
      capture: true,
    });
    let check = () => {
      if (win.closed || signal.aborted || win.gURLBar.focused) {
        return;
      }
      controller.abort();
      let { gBrowser, document } = win;
      let { activeElement } = document;
      if (
        activeElement === document.body ||
        gBrowser.selectedBrowser.contains(activeElement)
      ) {
        this.follow(win, LOAD_MS);
        this.goOn(win).catch(console.error);
      }
    };
    win.gURLBar.inputField.addEventListener(
      "blur",
      () => win.setTimeout(check, URLBAR_MS),
      { signal }
    );
  },

  async _forSelectedTab({ gBrowser }) {
    let tab = gBrowser.selectedTab;
    if (tab.hasAttribute("zen-empty-tab")) {
      return null;
    }
    let bar = await gBrowser.getFindBar(tab);
    if (bar && bar.browser !== tab.linkedBrowser) {
      // The tab went to another engine while its find bar was made.
      bar.browser = tab.linkedBrowser;
    }
    return bar && gBrowser.selectedTab === tab ? this.attach(bar) : null;
  },
};
