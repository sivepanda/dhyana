/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Browser shortcuts while an engine tab has the focus. As in Gecko tabs, the
 * page gets them first, except for reserved ones (new tab, close, ...) and
 * those that are Zen's (ZenKeyboardShortcuts, about:keyboard). The engine
 * returns what the page didn't use (keyUnhandled), and Gecko then handles it
 * as usual. It also tells what the page did use (keyUsed): unless the shortcut
 * is the website's, a second press runs it.
 *
 * "/" and "?" come back the same way and open quick find. So does what is
 * typed right after them, while the page still has the focus. With
 * zen.find.override-websites the page doesn't get those two.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  ZenKeyboardShortcuts:
    "resource:///modules/zen/kbs/ZenKeyboardShortcuts.sys.mjs",
});
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "overridesWebsites",
  "zen.find.override-websites",
  false
);
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "vimKeys",
  "zen.find.vim-keys",
  false
);
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "manualFind",
  "accessibility.typeaheadfind.manual",
  true
);

/** Open quick find, as in toolkit's FindBarChild. "'" finds links only, which
 * engines can't. The host has the same list (HostUI::TextSent). */
const FIND_KEYS = new Set(["/", "?"]);

/** After "/", so long text may take to come back. The host's is longer. */
const TEXT_WAIT_MS = 1000;

/** Handled in Firefox code, not by a <key>. */
function isBuiltIn(event) {
  if (["F6", "F11", "F12"].includes(event.key)) {
    return true;
  }
  return event.ctrlKey && ["Tab", "PageUp", "PageDown"].includes(event.key);
}

/** The characters a shortcut can name for this key. */
function candidates({ key, code }) {
  let chars = [key.toLowerCase()];
  // Layouts without Latin letters.
  let latin = /^Key([A-Z])$/.exec(code)?.[1];
  if (latin && key.charCodeAt(0) > 127) {
    chars.push(latin.toLowerCase());
  }
  return chars;
}

const isRunnable = key =>
  !!key?.isConnected && key.getAttribute("disabled") !== "true";

/** Whose shortcut it is when a page uses it too: "zen", "website" or "ask". */
function conflictOf(key) {
  if (!lazy.ZenKeyboardShortcuts.conflictsEnabled) {
    return "website";
  }
  // As in ZenBlockedShortcuts.cpp: one without an id is another way to press
  // one that has it.
  let id =
    key.id ||
    [...key.ownerDocument.getElementsByTagName("key")].find(
      other =>
        other.id &&
        key.hasAttribute("command") &&
        other.getAttribute("command") === key.getAttribute("command")
    )?.id;
  return id ? lazy.ZenKeyboardShortcuts.getConflict(id) : "ask";
}

export const gZenEngineKeys = {
  /** browser -> keydowns the page has, oldest first */
  _sent: new WeakMap(),

  /** The page never sees this shortcut. */
  isReserved(event) {
    if (isBuiltIn(event)) {
      return true;
    }
    let key = Services.zen.findShortcut(event);
    return (
      !!key &&
      (key.getAttribute("reserved") === "true" || conflictOf(key) === "zen")
    );
  },

  /** The page got this keydown; it may come back. */
  sent(browser, event) {
    let sent = this._sent.get(browser) || [];
    let { key, code, keyCode, ctrlKey, altKey, shiftKey, metaKey } = event;
    sent.push({
      init: { key, code, keyCode, ctrlKey, altKey, shiftKey, metaKey },
      key,
      code,
      repeat: event.repeat,
      shortcut: Services.zen.findShortcut(event),
    });
    this._sent.set(browser, sent.slice(-16));
  },

  /** Browsers whose find bar is about to open. */
  _opening: new WeakSet(),

  /**
   * A character is on its way to the page. It comes back if quick find may
   * want it; true if quick find has it at once, and the page mustn't.
   */
  typed(browser, event) {
    let { key, code, repeat } = event;
    let sent = this._sent.get(browser) || [];
    let now = ChromeUtils.now();
    let isAfterFindKey = sent.some(e => e.text && now - e.at < TEXT_WAIT_MS);
    let isOurs =
      lazy.overridesWebsites &&
      lazy.manualFind &&
      (key === "/" || (key === "?" && lazy.vimKeys)) &&
      !repeat &&
      browser.currentURI.spec !== "about:blank";
    if (isOurs || (this._opening.has(browser) && !isAfterFindKey)) {
      this._find(browser, key).catch(console.error);
      return true;
    }
    if (isAfterFindKey || (FIND_KEYS.has(key) && !repeat)) {
      sent.push({ key, code, text: true, at: now });
      this._sent.set(browser, sent.slice(-16));
    }
    return false;
  },

  keyUnhandled(browser, { key, code, text = false }) {
    let sent = this._sent.get(browser) || [];
    let isIt = e => !!e.text === text && e.key === key && e.code === code;
    // Typed text comes back letter by letter.
    let index = text ? sent.findIndex(isIt) : sent.findLastIndex(isIt);
    if (index < 0) {
      return;
    }
    let [event] = sent.splice(0, index + 1).slice(-1);
    if (text) {
      this._find(browser, key).catch(console.error);
      return;
    }
    if (!this._hasFocus(browser)) {
      return;
    }
    let win = browser.documentGlobal;
    browser.replayingKey = true;
    try {
      this._replay(win, win.document.activeElement, event);
    } finally {
      browser.replayingKey = false;
    }
  },

  /** If not, the user moved on: the key was for this page. */
  _hasFocus(browser) {
    let { document, gBrowser } = browser.documentGlobal;
    return (
      (gBrowser.selectedBrowser === browser || !!browser.extensionPopup) &&
      browser.contains(document.activeElement)
    );
  },

  /** The page used this shortcut itself: what ZenBlockedShortcuts does for
   * Gecko pages. A second press can still run it. */
  keyUsed(browser, { key, code }) {
    let sent = this._sent.get(browser) || [];
    let index = sent.findIndex(
      e => !e.text && e.key === key && e.code === code
    );
    if (index < 0) {
      return;
    }
    let [{ shortcut, repeat }] = sent.splice(index, 1);
    if (
      repeat ||
      !isRunnable(shortcut) ||
      conflictOf(shortcut) !== "ask" ||
      !this._hasFocus(browser)
    ) {
      return;
    }
    let win = browser.documentGlobal;
    let blocked = new win.CustomEvent("ZenShortcutBlocked", {
      bubbles: true,
      cancelable: true,
    });
    if (!shortcut.dispatchEvent(blocked)) {
      shortcut.doCommand();
    }
  },

  /** Vim navigation: letters are for this <select> now. */
  navigateField(browser) {
    browser.dispatchEvent(
      new browser.documentGlobal.CustomEvent("ZenVimNavigationField")
    );
  },

  /** Vim navigation: what a frame says, for ZenVimPage. */
  navigateAnswer(browser, { kind, data, frame, frames, x, y }) {
    browser.dispatchEvent(
      new browser.documentGlobal.CustomEvent("ZenVimNavigationAnswer", {
        detail: { type: kind, data, frame, frames, x, y },
      })
    );
  },

  async _find(browser, key) {
    let win = browser.documentGlobal;
    let { gBrowser, document } = win;
    let isHere = () =>
      gBrowser.selectedBrowser === browser &&
      browser.contains(document.activeElement);
    let opens = FIND_KEYS.has(key) && !this._opening.has(browser) && isHere();
    if (opens) {
      if (browser.imeTarget || browser.currentURI.spec === "about:blank") {
        return;
      }
      this._opening.add(browser);
    } else if (
      !gBrowser.isFindBarInitialized() &&
      !this._opening.has(browser)
    ) {
      return;
    }
    // The text after "/" waits for the same find bar, in order.
    let bar = await gBrowser
      .getFindBar(gBrowser.getTabForBrowser(browser))
      .finally(() => opens && this._opening.delete(browser));
    if (
      bar &&
      (bar._findField === document.activeElement || (opens && isHere()))
    ) {
      bar._onBrowserKeypress({
        type: "keypress",
        cancelable: true,
        charCode: key.charCodeAt(0),
        keyCode: 0,
      });
    }
  },

  _replay(win, target, event) {
    let dispatch = (type, more) =>
      target.dispatchEvent(
        new win.KeyboardEvent(type, {
          ...event.init,
          ...more,
          bubbles: true,
          cancelable: true,
          composed: true,
          view: win,
        })
      );
    if (!dispatch("keydown")) {
      return;
    }
    // Found with the real event, which knew the keyboard layout.
    if (isRunnable(event.shortcut)) {
      event.shortcut.doCommand();
      return;
    }
    if (event.key.length !== 1) {
      dispatch("keypress");
      return;
    }
    let { shiftKey } = event.init;
    for (let char of candidates(event)) {
      let charCode = (shiftKey ? char.toUpperCase() : char).charCodeAt(0);
      if (!dispatch("keypress", { keyCode: 0, charCode })) {
        return;
      }
      // "Ctrl and +" is typed with Shift on many layouts.
      if (
        shiftKey &&
        char.toUpperCase() === char &&
        !dispatch("keypress", { keyCode: 0, charCode, shiftKey: false })
      ) {
        return;
      }
    }
  },

  viewGone(browser) {
    this._sent.delete(browser);
    this._opening.delete(browser);
  },
};
