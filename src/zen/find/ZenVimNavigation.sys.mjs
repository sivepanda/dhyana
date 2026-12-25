/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim navigation: the keys, and the way to the page, which is the same script
 * (ZenVimNavigationPage.js) in Gecko and engine tabs. When it is on is
 * ZenVimFind's business, what it looks like ZenVimPill's.
 *
 * Link hints ("f") would be a command here with an `op` for the script, which
 * runs in every frame, and a way for ZenVimFind to give them the next keys.
 */

const ACTOR = "ZenVimNavigation";

/** The second "g" has to come by then, as in vim. */
const SEQUENCE_MS = 1000;

/** For a page's process that doesn't answer. */
const START_MS = 1000;

const line = (axis, by) => ({ op: "scroll", axis, by, unit: "line" });
const half = by => ({ op: "scroll", axis: "y", by, unit: "half" });

/** What the page does for a key. Find has the other keys. */
const MOVES = {
  h: line("x", -1),
  j: line("y", 1),
  k: line("y", -1),
  l: line("x", 1),
  d: half(1),
  u: half(-1),
  gg: { op: "edge", end: false },
  G: { op: "edge", end: true },
};

const FIND_KEYS = new Set(["n", "N", "Escape"]);
const NAVIGATION_KEYS = new Set([...Object.keys(MOVES), "/", "?"]);

/** The key's name in vim, whatever the layout's script and Caps Lock are. */
function nameOf({ key, code, shiftKey }) {
  let latin = /^Key([A-Z])$/.exec(code)?.[1];
  let letter = /^[a-z]$/i.test(key)
    ? key
    : key.length === 1 && key.charCodeAt(0) > 127 && latin;
  if (!letter) {
    return key;
  }
  return shiftKey ? letter.toUpperCase() : letter.toLowerCase();
}

export class ZenVimKeys {
  /** When "g" was pressed, if it was the last key. */
  #startedAt = 0;

  /**
   * @returns {?string} The command, "g" if it takes another key, or null if
   *   the key is the page's.
   */
  commandFor(event, isNavigating) {
    let isSecond = event.timeStamp - this.#startedAt < SEQUENCE_MS;
    this.#startedAt = 0;
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return null;
    }
    let name = nameOf(event);
    if (isNavigating && name === "g") {
      if (isSecond && !event.repeat) {
        return "gg";
      }
      this.#startedAt = event.timeStamp;
      return "g";
    }
    return FIND_KEYS.has(name) || (isNavigating && NAVIGATION_KEYS.has(name))
      ? name
      : null;
  }

  reset() {
    this.#startedAt = 0;
  }
}

let isRegistered = false;

/** The page of one browser. */
export class ZenVimPage {
  #browser;

  constructor(browser) {
    this.#browser = browser;
    if (!isRegistered && !browser.zenEngine) {
      isRegistered = true;
      ChromeUtils.registerWindowActor(ACTOR, {
        parent: {
          esModuleURI: "resource:///actors/ZenVimNavigationParent.sys.mjs",
        },
        child: {
          esModuleURI: "resource:///actors/ZenVimNavigationChild.sys.mjs",
        },
        allFrames: true,
        messageManagerGroups: ["browsers"],
        safeForUntrustedWebProcess: true,
      });
    }
  }

  static isMove(command) {
    return command in MOVES;
  }

  /**
   * From now on the page reports a <select> with the focus.
   *
   * @param {boolean} blur Take the focus out of a field.
   * @returns {Promise} Resolves when the page has done it (Gecko).
   */
  start(blur) {
    return this.#runEverywhere({ op: "start", blur });
  }

  stop() {
    this.#runEverywhere({ op: "stop" });
  }

  move(command, { repeat }) {
    let { gReduceMotion } = this.#browser.documentGlobal;
    let json = JSON.stringify({
      ...MOVES[command],
      repeat,
      smooth:
        !gReduceMotion && Services.prefs.getBoolPref("general.smoothScroll"),
    });
    if (this.#browser.zenEngine) {
      this.#browser.sendUIMessage("navigate", { command: json });
    } else {
      this.#runInFocused(json).catch(console.error);
    }
  }

  async #runEverywhere(command) {
    let json = JSON.stringify(command);
    if (this.#browser.zenEngine) {
      this.#browser.sendUIMessage("navigate", {
        command: json,
        everywhere: true,
      });
      return;
    }
    let contexts =
      this.#browser.browsingContext?.getAllBrowsingContextsInSubtree() ?? [];
    let win = this.#browser.documentGlobal;
    await Promise.race([
      Promise.allSettled(contexts.map(context => this.#run(context, json))),
      new Promise(resolve => win.setTimeout(resolve, START_MS)),
    ]);
  }

  /** The frame with the focus, or one around it if that can't move. */
  async #runInFocused(json) {
    let top = this.#browser.browsingContext;
    let context = Services.focus.focusedContentBrowsingContext;
    if (context?.top !== top) {
      context = top;
    }
    while (context && !(await this.#run(context, json))) {
      context = context.parent;
    }
  }

  async #run(context, json) {
    try {
      return await context.currentWindowGlobal?.getActor(ACTOR).run(json);
    } catch (e) {
      // AbortError: the page went away. The others: it takes no actors.
      if (
        !["AbortError", "InvalidStateError", "NotSupportedError"].includes(
          e.name
        )
      ) {
        console.error(e);
      }
      return false;
    }
  }
}
