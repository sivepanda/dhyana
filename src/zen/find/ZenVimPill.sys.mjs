/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pill at the bottom of a page that says vim navigation is on: with what
 * was searched for and which match this is, the keys for what is likely next,
 * and all of them above it when the pointer or the focus is on it.
 */

import { gZenVimKeymap } from "resource:///modules/zen/find/ZenVimKeymap.sys.mjs";
import { gZenVimSites } from "resource:///modules/zen/find/ZenVimSites.sys.mjs";

const STYLESHEET = "resource:///modules/zen/find/zen-vim-pill.css";

/** The first few times all keys show up by themselves. */
const INTRO_PREF = "zen.find.vim-mode.intros-left";
const INTRO_MS = 3500;

/** Longer than the way out in the stylesheet. */
const LEAVE_MS = 400;

/** In the pill: [command, name, when it is shown (always)]. */
const KEYS = [
  ["down", "down", "idle"],
  ["up", "up", "idle"],
  ["links", "links", "idle"],
  ["find", "find", "idle"],
  ["help", "help", "idle"],
  ["nextMatch", "next", "search"],
  ["previousMatch", "previous", "search"],
  ["leave", "leave", ""],
];

const MARKUP = `
  <html:div class="zen-vim-overlay">
    <html:div class="zen-vim-help" id="zen-vim-help"/>
    <html:div class="zen-vim-pill" role="toolbar"
        aria-describedby="zen-vim-help" data-l10n-id="zen-vim-pill">
      <html:img class="zen-vim-icon" alt=""
        src="chrome://browser/skin/zen-icons/move-cursor.svg"/>
      <html:span class="zen-vim-name" data-l10n-id="zen-vim-name"/>
      <html:kbd class="zen-vim-pending"/>
      <html:span class="zen-vim-query"/>
      <html:span class="zen-vim-count"/>
      <html:span class="zen-vim-keys"/>
    </html:div>
  </html:div>`;

export class ZenVimPill {
  #window;
  #onCommand;
  #onKeydown;
  #onExclude;
  #overlay = null;
  #introTimer = 0;

  /**
   * @param {Window} win
   * @param {object} on
   * @param {(command: string) => void} on.command A button was clicked.
   * @param {(event: KeyboardEvent) => void} on.keydown With the focus here.
   * @param {() => void} on.exclude The website shouldn't get the keys again.
   */
  constructor(win, { command, keydown, exclude }) {
    this.#window = win;
    this.#onCommand = command;
    this.#onKeydown = keydown;
    this.#onExclude = exclude;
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
    this.#overlay.querySelector(".zen-vim-help").append(...this.#helpRows());
    this.#overlay.querySelector(".zen-vim-keys").append(...this.#buttons());
    this.#addExclude(gZenVimSites.of(browser));
    this.#overlay.addEventListener("click", event => {
      let button = event.target.closest("button");
      if (button?.classList.contains("zen-vim-exclude")) {
        this.#onExclude();
      } else if (button) {
        this.#onCommand(button.dataset.command);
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

  /** @returns {Element} An HTML element of this window. */
  #create(name, className, ...children) {
    let element = this.#window.document.createElement(name);
    element.className = className;
    element.append(...children);
    return element;
  }

  /** A key, or a dash if the user took them all away. */
  #kbd(keys) {
    return this.#create("kbd", "", keys ? gZenVimKeymap.display(keys) : "–");
  }

  #helpRows() {
    let { l10n } = this.#window.document;
    return gZenVimKeymap.groups
      .filter(([, commands]) => commands.some(([, keys]) => keys.length))
      .map(([name, commands]) => {
        let text = this.#create("span", "");
        l10n.setAttributes(text, `zen-vim-help-${name}`);
        return this.#create(
          "div",
          "zen-vim-help-row",
          this.#create("span", "zen-vim-help-keys", ...this.#keysOf(commands)),
          text
        );
      });
  }

  /** Each command's first keys, then each one's second. */
  #keysOf(commands) {
    let rows = Math.max(...commands.map(([, keys]) => keys.length));
    return Array.from({ length: rows }, (_, index) =>
      commands
        .filter(([, keys]) => !index || keys[index])
        .map(([, keys]) => this.#kbd(keys[index]))
    ).flat();
  }

  #buttons() {
    let { l10n } = this.#window.document;
    return KEYS.map(([command, name, when]) => {
      let [keys] = gZenVimKeymap.keysOf(command);
      let button = this.#create("button", "zen-vim-key", this.#kbd(keys));
      button.dataset.command = command;
      button.dataset.when = when;
      l10n.setAttributes(button, `zen-vim-key-${name}`);
      return button;
    });
  }

  /** @param {?string} host Of the page, if it is a website's. */
  #addExclude(host) {
    if (!host) {
      return;
    }
    let button = this.#create("button", "zen-vim-exclude");
    this.#window.document.l10n.setAttributes(button, "zen-vim-exclude-site", {
      site: gZenVimSites.display(host),
    });
    this.#overlay.querySelector(".zen-vim-help").append(button);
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
