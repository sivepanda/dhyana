/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The page context menu of engine tabs (<zen-engine-browser>).
 *
 * The engine raises it (right click, the menu key, Shift+F10) and hands the
 * element a description of what was clicked (nsIZenEngineContextMenuDelegate).
 * This module shows a small menupopup of its own for it: Firefox's
 * contentAreaContextMenu (nsContextMenu) needs a browsingContext and content
 * actors, which engine tabs don't have.
 *
 * Every request gets exactly one answer (nsIZenEngineSurface
 * .contextMenuCommand): the edit commands run in the page, so they go back to
 * the engine; everything else (navigation, links, search, Reopen in) runs
 * here and the engine is told "cancel", as it is when the menu is dismissed.
 *
 * Loaded on the first context menu, one popup per window.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  ZenSiteSearchUI: "resource:///modules/ZenSiteSearchUI.sys.mjs",
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

const POPUP_ID = "zen-engine-context-menu";
const FTL = "browser/zen-engine-tabs.ftl";

// Synchronous, so the labels are there when the popup shows.
ChromeUtils.defineLazyGetter(lazy, "l10n", () => new Localization([FTL], true));
const gStrings = new Map();

/** {label, accesskey} of a Fluent message (cached). */
function strings(l10nId) {
  let cached = gStrings.get(l10nId);
  if (!cached) {
    let [msg] = lazy.l10n.formatMessagesSync([{ id: l10nId }]);
    cached = {};
    for (let { name, value } of msg?.attributes || []) {
      cached[name] = value;
    }
    gStrings.set(l10nId, cached);
  }
  return cached;
}

/**
 * The items, in order. `when` decides visibility from the request;
 * `command` is an engine edit command, `run` an action done here.
 * "-" entries are separators, shown when an item before and after them is.
 */
const ITEMS = [
  { id: "back", when: (m, b) => !m.isEditable, enabled: (m, b) => b.canGoBack, run: (m, b) => b.goBack() },
  { id: "forward", when: (m, b) => !m.isEditable, enabled: (m, b) => b.canGoForward, run: (m, b) => b.goForward() },
  { id: "reload", when: (m, b) => !m.isEditable, run: (m, b) => b.reload() },
  "-",
  { id: "open-link", when: m => m.isLink, enabled: m => !m.linkTruncated, run: (m, b) => openInEngine(b, m.linkURL, m) },
  { id: "open-link-gecko", when: m => m.isLink, enabled: m => !m.linkTruncated, run: (m, b) => openInGecko(b, m.linkURL, m) },
  { id: "copy-link", when: m => m.isLink, enabled: m => !m.linkTruncated, run: m => copyString(m.linkURL) },
  "-",
  { id: "open-image", when: m => m.isImage, enabled: m => !m.srcTruncated, run: (m, b) => openInEngine(b, m.srcURL, m) },
  { id: "copy-image-link", when: m => m.isImage, enabled: m => !m.srcTruncated, run: m => copyString(m.srcURL) },
  "-",
  { id: "pip", when: (m, b) => m.isVideo && !!b.canUsePictureInPicture, run: (m, b) => b.enterPictureInPicture(m.x, m.y) },
  "-",
  // Spelling suggestions are inserted here (see #fill).
  { id: "spelling", spelling: true },
  { id: "add-to-dictionary", when: m => !!m.misspelledWord, command: "addToDictionary" },
  "-",
  { id: "undo", when: m => m.isEditable, enabled: m => m.canUndo, command: "undo" },
  { id: "redo", when: m => m.isEditable, enabled: m => m.canRedo, command: "redo" },
  "-",
  { id: "cut", when: m => m.isEditable, enabled: m => m.canCut, command: "cut" },
  { id: "copy", when: m => m.isEditable || m.isSelection, enabled: m => m.canCopy || m.isSelection, command: "copy" },
  { id: "paste", when: m => m.isEditable, enabled: m => m.canPaste, command: "paste" },
  { id: "delete", when: m => m.isEditable, enabled: m => m.canDelete, command: "delete" },
  "-",
  { id: "select-all", when: m => m.isEditable || (!m.isLink && !m.isImage), enabled: m => !m.isEditable || m.canSelectAll, command: "selectAll" },
  // The engine doesn't say what a text field is for, so every one offers it.
  { id: "site-search", when: (m, b) => m.isEditable && !!siteSearchAction(b), run: (m, b) => lazy.ZenSiteSearchUI.openForPage(b.documentGlobal) },
  { id: "search", when: m => m.isSelection && !!m.selectionText.trim(), run: (m, b) => search(b, m) },
  "-",
  { id: "view-source", when: m => !m.isEditable && !m.isLink && !m.isImage, run: (m, b) => viewSource(b, m) },
  { id: "reopen-gecko", when: m => !m.isEditable, run: (m, b) => reopenInGecko(b) },
  "-",
  { id: "inspect", when: (m, b) => !!b.canShowDevTools, run: (m, b) => b.showDevTools({ x: m.x, y: m.y }) },
];

/** What can be done with the site's search, if its tab is the selected one. */
function siteSearchAction(browser) {
  let win = browser.documentGlobal;
  return win.gBrowser?.selectedBrowser === browser
    ? lazy.ZenSiteSearchUI.getPageAction(win)
    : null;
}

function copyString(text) {
  if (!text) {
    return;
  }
  Cc["@mozilla.org/widget/clipboardhelper;1"]
    .getService(Ci.nsIClipboardHelper)
    .copyString(text);
}

/** A content principal for the page that asked, to vet the URLs it gave. */
function pagePrincipal(browser, menu) {
  let attrs = { userContextId: browser.userContextId || 0 };
  try {
    let uri = Services.io.newURI(menu.frameURL || menu.pageURL);
    return Services.scriptSecurityManager.createContentPrincipal(uri, attrs);
  } catch {
    return Services.scriptSecurityManager.createNullPrincipal(attrs);
  }
}

/**
 * The URL if the page may link to it (no chrome:, file: from the web,
 * javascript:, data: …), else null.
 */
function checkedURL(browser, url, menu) {
  if (!url) {
    return null;
  }
  try {
    Services.scriptSecurityManager.checkLoadURIStrWithPrincipal(
      pagePrincipal(browser, menu),
      url,
      Ci.nsIScriptSecurityManager.DISALLOW_INHERIT_PRINCIPAL
    );
    return url;
  } catch {
    console.warn(`Engine context menu: refusing to open ${url}`);
    return null;
  }
}

function tabOf(browser) {
  return browser.documentGlobal.gBrowser?.getTabForBrowser(browser) ?? null;
}

function openInEngine(browser, url, menu) {
  url = checkedURL(browser, url, menu);
  let win = browser.documentGlobal;
  if (
    !url ||
    !win.gBrowser ||
    (/^chrome-extension:/i.test(url) &&
      !lazy.gZenEngineExtensions.pageCanOpen(browser, url))
  ) {
    return;
  }
  lazy.gZenEngineRouter.openTab(win, url, browser.zenEngine, {
    userContextId: browser.userContextId,
    ownerTab: tabOf(browser),
    inBackground: Services.prefs.getBoolPref(
      "browser.tabs.loadInBackground",
      true
    ),
    relatedToCurrent: true,
    triggeringPrincipal: pagePrincipal(browser, menu),
  });
}

function openInGecko(browser, url, menu) {
  url = checkedURL(browser, url, menu);
  let win = browser.documentGlobal;
  if (!url || !win.gBrowser) {
    return;
  }
  // skipRoute: a site rule must not send the tab back to the engine.
  win.gBrowser.addTab(url, {
    userContextId: browser.userContextId,
    ownerTab: tabOf(browser),
    relatedToCurrent: true,
    inBackground: Services.prefs.getBoolPref(
      "browser.tabs.loadInBackground",
      true
    ),
    triggeringPrincipal: pagePrincipal(browser, menu),
    skipRoute: true,
  });
}

async function search(browser, menu) {
  let win = browser.documentGlobal;
  let isPrivate = lazy.PrivateBrowsingUtils.isBrowserPrivate(browser);
  let engine = isPrivate
    ? await Services.search.getDefaultPrivate()
    : await Services.search.getDefault();
  let text = menu.selectionText.trim().slice(0, 1000);
  let submission = engine?.getSubmission(text);
  if (!submission || !win.gBrowser) {
    return;
  }
  win.gBrowser.addTab(submission.uri.spec, {
    userContextId: browser.userContextId,
    ownerTab: tabOf(browser),
    relatedToCurrent: true,
    inBackground: false,
    postData: submission.postData,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}

/**
 * Gecko's view-source of the page (engine tabs don't show view-source:).
 * Gecko fetches the page again, with its own cookies.
 */
export function viewSource(browser, menu) {
  let url = checkedURL(browser, menu.frameURL || menu.pageURL, menu);
  let win = browser.documentGlobal;
  if (!url || !/^(https?|ftp):/i.test(url) || !win.gBrowser) {
    return;
  }
  win.gBrowser.addTab("view-source:" + url, {
    userContextId: browser.userContextId,
    ownerTab: tabOf(browser),
    relatedToCurrent: true,
    inBackground: false,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    skipRoute: true,
  });
}

function reopenInGecko(browser) {
  let tab = tabOf(browser);
  if (tab) {
    lazy.gZenEngineRouter.reopenIn(tab, "gecko");
  }
}

/** One window's popup and the request it shows. */
class EngineContextMenu {
  #win;
  #popup = null;
  /** {browser, menu, answered}: the request being opened or shown. */
  #current = null;
  /** The request whose popup is showing (set on popupshown). */
  #shown = null;

  constructor(win) {
    this.#win = win;
  }

  get popup() {
    return this.#popup;
  }

  open(browser, menu) {
    // A newer request replaces the open menu (the engine already dropped the
    // older one; answering it anyway is harmless).
    if (this.#current && !this.#current.answered) {
      this.#answer(this.#current, "cancel");
    }
    if (this.#popup && this.#popup.state !== "closed") {
      this.#popup.hidePopup();
    }
    let popup = this.#ensurePopup();
    let request = { browser, menu, answered: false };
    this.#current = request;
    this.#fill(request);
    if (![...popup.children].some(c => !c.hidden && c.localName === "menuitem")) {
      this.#answer(request, "cancel");
      return;
    }
    let rect = browser.getBoundingClientRect();
    let x = this.#win.mozInnerScreenX + rect.left + (menu.x || 0);
    let y = this.#win.mozInnerScreenY + rect.top + (menu.y || 0);
    popup.openPopupAtScreen(x, y, true);
  }

  #ensurePopup() {
    if (this.#popup) {
      return this.#popup;
    }
    let doc = this.#win.document;
    let popup = doc.createXULElement("menupopup");
    popup.id = POPUP_ID;
    popup.addEventListener("command", event => this.#onCommand(event));
    popup.addEventListener("popupshown", event => {
      if (event.target === popup) {
        this.#shown = this.#current;
      }
    });
    popup.addEventListener("popuphidden", event => {
      if (event.target !== popup) {
        return;
      }
      let request = this.#shown;
      this.#shown = null;
      // The chosen item's command event may come after popuphidden.
      Services.tm.dispatchToMainThread(() => {
        if (request && !request.answered) {
          this.#answer(request, "cancel");
        }
      });
    });
    (doc.getElementById("mainPopupSet") || doc.documentElement).appendChild(
      popup
    );
    this.#popup = popup;
    return popup;
  }

  #item(id, l10nId = `zen-engine-context-${id}`) {
    let item = this.#win.document.createXULElement("menuitem");
    item.id = `zen-engine-context-${id}`;
    let { label, accesskey } = strings(l10nId);
    item.setAttribute("label", label ?? id);
    if (accesskey) {
      item.setAttribute("accesskey", accesskey);
    }
    return item;
  }

  #fill(request) {
    let { browser, menu } = request;
    let popup = this.#popup;
    popup.replaceChildren();
    let pendingSeparator = false;
    let append = node => {
      if (pendingSeparator && popup.childElementCount) {
        popup.appendChild(this.#win.document.createXULElement("menuseparator"));
      }
      pendingSeparator = false;
      popup.appendChild(node);
    };
    for (let entry of ITEMS) {
      if (entry === "-") {
        pendingSeparator = true;
        continue;
      }
      if (entry.spelling) {
        let suggestions = menu.misspelledWord ? menu.suggestions || [] : [];
        suggestions.forEach((word, index) => {
          let item = this.#win.document.createXULElement("menuitem");
          item.id = `zen-engine-context-spelling-${index}`;
          item.setAttribute("label", word);
          item.classList.add("zen-engine-context-suggestion");
          item.dataset.command = "replaceMisspelling";
          item.dataset.arg = word;
          append(item);
        });
        if (menu.misspelledWord && !suggestions.length) {
          let none = this.#item("no-suggestions");
          none.disabled = true;
          append(none);
        }
        continue;
      }
      // DevTools' own surface: only the engine's edit commands.
      if (browser.isDevToolsSurface && !entry.command) {
        continue;
      }
      if (!entry.when(menu, browser)) {
        continue;
      }
      let item =
        entry.id === "site-search" && siteSearchAction(browser).edits
          ? this.#item(entry.id, "zen-engine-context-site-search-edit")
          : this.#item(entry.id);
      item.disabled = entry.enabled ? !entry.enabled(menu, browser) : false;
      item.dataset.entry = entry.id;
      append(item);
    }
  }

  #onCommand(event) {
    let request = this.#shown || this.#current;
    let item = event.target;
    if (!request || request.answered) {
      return;
    }
    if (item.dataset.command) {
      this.#answer(request, item.dataset.command, item.dataset.arg);
      return;
    }
    let entry = ITEMS.find(e => e !== "-" && e.id === item.dataset.entry);
    if (!entry) {
      return;
    }
    if (entry.command) {
      this.#answer(request, entry.command);
      return;
    }
    // Answer first: the action may close or replace the view.
    this.#answer(request, "cancel");
    try {
      let result = entry.run(request.menu, request.browser);
      result?.catch?.(console.error);
    } catch (e) {
      console.error(e);
    }
  }

  #answer(request, command, arg = "") {
    request.answered = true;
    if (this.#current === request) {
      this.#current = null;
    }
    request.browser.contextMenuCommand(request.menu.requestId, command, arg);
  }

  /** The engine dropped the request: hide its menu without answering. */
  close(browser, requestId) {
    for (let request of [this.#current, this.#shown]) {
      if (
        request?.browser === browser &&
        request.menu.requestId === requestId
      ) {
        request.answered = true;
        if (this.#current === request) {
          this.#current = null;
        }
        if (this.#popup?.state !== "closed") {
          this.#popup.hidePopup();
        }
      }
    }
  }
}

const gMenus = new WeakMap();

/**
 * Shows the menu for a request from `browser`'s engine.
 *
 * @param {Element} browser the <zen-engine-browser>
 * @param {object} menu see nsIZenEngineContextMenuDelegate.onContextMenu
 */
export function showEngineContextMenu(browser, menu) {
  let win = browser.documentGlobal;
  let state = gMenus.get(win);
  if (!state) {
    state = new EngineContextMenu(win);
    gMenus.set(win, state);
  }
  state.open(browser, menu);
}

/** Hides the menu of an engine-dropped request (onContextMenuClosed). */
export function closeEngineContextMenu(browser, requestId) {
  gMenus.get(browser.documentGlobal)?.close(browser, requestId);
}

/** The window's popup, once a menu was shown (tests). */
export function engineContextMenuPopup(win) {
  return gMenus.get(win)?.popup ?? null;
}
