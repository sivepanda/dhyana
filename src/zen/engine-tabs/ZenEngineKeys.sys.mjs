/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Browser shortcuts while an engine tab has the focus. As in Gecko tabs, the
 * page gets them first, except for reserved ones (new tab, close, ...) and
 * those the user gave to Zen in about:keyboard. The engine returns what the
 * page didn't use (keyUnhandled), and Gecko then handles it as usual.
 *
 * "/" and "?" come back the same way and open quick find. So does what is
 * typed right after them, while the page still has the focus. With
 * zen.find.override-websites the page doesn't get those two.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AppConstants: "resource://gre/modules/AppConstants.sys.mjs",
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

function matches(key, event) {
  let mac = lazy.AppConstants.platform === "macosx";
  let wanted = new Set(
    (key.getAttribute("modifiers") || "").split(/[\s,]+/).filter(Boolean)
  );
  if (wanted.delete("accel")) {
    wanted.add(mac ? "meta" : "control");
  }
  for (let [name, down] of [
    ["control", event.ctrlKey],
    ["alt", event.altKey],
    ["shift", event.shiftKey],
    ["meta", event.metaKey],
  ]) {
    if (wanted.has(name) !== down) {
      return false;
    }
  }
  let keycode = key.getAttribute("keycode");
  if (keycode) {
    return event.view.KeyEvent[`DOM_${keycode}`] === event.keyCode;
  }
  let char = key.getAttribute("key")?.toLowerCase();
  return !!char && candidates(event).includes(char);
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

export const gZenEngineKeys = {
  /** browser -> keydowns the page has, oldest first */
  _sent: new WeakMap(),

  /** The page never sees this shortcut. */
  isReserved(event) {
    if (isBuiltIn(event)) {
      return true;
    }
    for (let key of event.view.document.querySelectorAll("key")) {
      if (
        key.getAttribute("disabled") !== "true" &&
        matches(key, event) &&
        (key.getAttribute("reserved") === "true" || this._isZens(key))
      ) {
        return true;
      }
    }
    return false;
  },

  /** "Zen" chosen over websites for this shortcut. */
  _isZens(key) {
    try {
      return (
        !!key.id &&
        lazy.ZenKeyboardShortcuts.conflictsEnabled &&
        lazy.ZenKeyboardShortcuts.getConflict(key.id) === "zen"
      );
    } catch (e) {
      return false;
    }
  },

  /** The page got this keydown; it may come back. */
  sent(browser, event) {
    let sent = this._sent.get(browser) || [];
    let { key, code, keyCode, ctrlKey, altKey, shiftKey, metaKey } = event;
    sent.push({ key, code, keyCode, ctrlKey, altKey, shiftKey, metaKey });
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
    let win = browser.documentGlobal;
    let target = win.document.activeElement;
    // The user moved on: the key was for this page.
    if (win.gBrowser.selectedBrowser !== browser || !browser.contains(target)) {
      return;
    }
    browser.replayingKey = true;
    try {
      this._replay(win, target, event);
    } finally {
      browser.replayingKey = false;
    }
  },

  /** Vim navigation: letters are for this <select> now. */
  navigateField(browser) {
    browser.dispatchEvent(
      new browser.documentGlobal.CustomEvent("ZenVimNavigationField")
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
          ...event,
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
    if (event.key.length !== 1) {
      dispatch("keypress");
      return;
    }
    for (let char of candidates(event)) {
      let charCode = (event.shiftKey ? char.toUpperCase() : char).charCodeAt(0);
      if (!dispatch("keypress", { keyCode: 0, charCode })) {
        return;
      }
      // "Ctrl and +" is typed with Shift on many layouts.
      if (
        event.shiftKey &&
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
