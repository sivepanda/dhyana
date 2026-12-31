/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pill at the bottom of a page that says vim navigation is on: with what
 * was searched for and which match this is, the keys for what is likely next,
 * and all of them above it when the pointer or the focus is on it.
 */

import { KEYMAP } from "resource:///modules/zen/find/ZenVimNavigation.sys.mjs";

const STYLESHEET = "resource:///modules/zen/find/zen-vim-pill.css";

/** The first few times all keys show up by themselves. */
const INTRO_PREF = "zen.find.vim-mode.intros-left";
const INTRO_MS = 3500;

/** Longer than the way out in the stylesheet. */
const LEAVE_MS = 400;

/** In the pill: [command, keys, name, when it is shown (always)]. */
const KEYS = [
  ["down", "j", "down", "idle"],
  ["up", "k", "up", "idle"],
  ["links", "f", "links", "idle"],
  ["find", "/", "find", "idle"],
  ["help", "g?", "help", "idle"],
  ["nextMatch", "n", "next", "search"],
  ["previousMatch", "N", "previous", "search"],
  ["leave", "Esc", "leave", ""],
];

const MARKUP = `
  <html:div class="zen-vim-overlay">
    <html:div class="zen-vim-help" id="zen-vim-help">
      ${KEYMAP.map(
        ([name, keys]) => `
          <html:div class="zen-vim-help-row">
            <html:span class="zen-vim-help-keys">
              ${Object.keys(keys)
                .map(key => (key === "Escape" ? "Esc" : key))
                .map(key => `<html:kbd>${key}</html:kbd>`)
                .join("")}
            </html:span>
            <html:span data-l10n-id="zen-vim-help-${name}"/>
          </html:div>`
      ).join("")}
    </html:div>
    <html:div class="zen-vim-pill" role="toolbar"
        aria-describedby="zen-vim-help" data-l10n-id="zen-vim-pill">
      <html:img class="zen-vim-icon" alt=""
        src="chrome://browser/skin/zen-icons/move-cursor.svg"/>
      <html:span class="zen-vim-name" data-l10n-id="zen-vim-name"/>
      <html:kbd class="zen-vim-pending"/>
      <html:span class="zen-vim-query"/>
      <html:span class="zen-vim-count"/>
      <html:span class="zen-vim-keys">
        ${KEYS.map(
          ([command, keys, name, when]) => `
            <html:button class="zen-vim-key" data-command="${command}"
                data-when="${when}" data-l10n-id="zen-vim-key-${name}">
              <html:kbd>${keys}</html:kbd>
            </html:button>`
        ).join("")}
      </html:span>
    </html:div>
  </html:div>`;

export class ZenVimPill {
  #window;
  #onCommand;
  #onKeydown;
  #overlay = null;
  #introTimer = 0;

  /**
   * @param {Window} win
   * @param {object} on
   * @param {(command: string) => void} on.command A button was clicked.
   * @param {(event: KeyboardEvent) => void} on.keydown With the focus here.
   */
  constructor(win, { command, keydown }) {
    this.#window = win;
    this.#onCommand = command;
    this.#onKeydown = keydown;
  }

  get isShown() {
    return !!this.#overlay;
  }

  show(browser) {
    this.hide();
    let { MozXULElement, windowUtils } = this.#window;
    try {
      windowUtils.loadSheetUsingURIString(STYLESHEET, windowUtils.AUTHOR_SHEET);
    } catch (e) {
      // Another tab's did.
    }
    let fragment = MozXULElement.parseXULToFragment(MARKUP);
    this.#overlay = fragment.querySelector(".zen-vim-overlay");
    this.#overlay.addEventListener("click", event => {
      let { command } = event.target.closest("button")?.dataset ?? {};
      if (command) {
        this.#onCommand(command);
      }
    });
    // The page keeps the focus.
    this.#overlay.addEventListener("mousedown", event =>
      event.preventDefault()
    );
    this.#overlay.addEventListener("keydown", this.#onKeydown);
    // Not for a pointer that happens to be where the pill comes up.
    let pill = this.#overlay.querySelector(".zen-vim-pill");
    pill.addEventListener("mousemove", event =>
      event.currentTarget.parentNode.toggleAttribute("pointed", true)
    );
    this.#overlay.addEventListener("mouseout", event => {
      if (!event.currentTarget.contains(event.relatedTarget)) {
        event.currentTarget.removeAttribute("pointed");
      }
    });
    browser.closest(".browserStack").append(fragment);
    this.#showIntro();
  }

  #showIntro() {
    let left = Services.prefs.getIntPref(INTRO_PREF, 0);
    let isPrivate = this.#window.browsingContext.usePrivateBrowsing;
    if (left <= 0 || isPrivate) {
      return;
    }
    Services.prefs.setIntPref(INTRO_PREF, left - 1);
    this.#overlay.toggleAttribute("intro", true);
    this.#introTimer = this.#window.setTimeout(() => this.endIntro(), INTRO_MS);
  }

  /** The user knows what to do. */
  endIntro() {
    this.#window.clearTimeout(this.#introTimer);
    this.#overlay?.removeAttribute("intro");
  }

  hide() {
    let overlay = this.#overlay;
    if (!overlay) {
      return;
    }
    this.endIntro();
    this.#overlay = null;
    overlay.toggleAttribute("leaving", true);
    overlay.inert = true;
    this.#window.setTimeout(() => overlay.remove(), LEAVE_MS);
  }

  contains(element) {
    return !!this.#overlay?.contains(element);
  }

  /**
   * @param {?object} search
   * @param {string} search.query
   * @param {boolean} search.backwards
   */
  setSearch(search) {
    let overlay = this.#overlay;
    if (!overlay) {
      return;
    }
    overlay.toggleAttribute("search", !!search);
    this.#window.document.l10n.setAttributes(
      overlay.querySelector('[data-command="leave"]'),
      search ? "zen-vim-key-end-search" : "zen-vim-key-leave"
    );
    overlay.querySelector(".zen-vim-query").textContent = search
      ? (search.backwards ? "?" : "/") + search.query
      : "";
  }

  /**
   * @param {?object} result As the find bar gets it, with a total of -1 for
   *   more than its limit; null while there is none.
   */
  setCount(result) {
    let count = this.#overlay?.querySelector(".zen-vim-count");
    if (!count) {
      return;
    }
    if (!result) {
      count.textContent = "";
      return;
    }
    let { total, current, limit } = result;
    let format = new Intl.NumberFormat();
    count.textContent =
      total === -1
        ? `${format.format(limit)}+`
        : `${format.format(current)}/${format.format(total)}`;
    count.toggleAttribute("none", !total);
  }

  /** @param {string} keys Typed so far, while more have to come. */
  setPending(keys) {
    if (this.#overlay) {
      this.#overlay.toggleAttribute("pending", !!keys);
      this.#overlay.querySelector(".zen-vim-pending").textContent = keys;
    }
  }

  /** All the keys, until hideHelp(). */
  toggleHelp() {
    this.#overlay?.toggleAttribute("help");
  }

  /** @returns {boolean} Whether it was there. */
  hideHelp() {
    let had = !!this.#overlay?.hasAttribute("help");
    this.#overlay?.removeAttribute("help");
    return had;
  }
}
