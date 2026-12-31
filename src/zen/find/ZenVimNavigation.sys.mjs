/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim navigation: reading its keys (which are in ZenVimKeymap), and the way to
 * the page, which is the same script (ZenVimNavigationPage.js) in Gecko and
 * engine tabs. When it is on is ZenVimFind's business, what it looks like
 * ZenVimPill's, and link hints are ZenVimHints's.
 */

import { gZenVimKeymap } from "resource:///modules/zen/find/ZenVimKeymap.sys.mjs";

const ACTOR = "ZenVimNavigation";

/** The next key of several has to come by then, as in vim. */
export const SEQUENCE_MS = 1000;

/** For the address of a link, as in the engines' hosts. */
const MAX_ADDRESS = 65536;

/** For a page's process that doesn't answer. */
const START_MS = 1000;

/** The same for link hints, which the user is waiting for. */
const HINTS_MS = 500;

/** With a search but without navigation there are only these. */
const FIND_COMMANDS = new Set(["nextMatch", "previousMatch", "leave"]);

const line = (axis, by) => ({ op: "scroll", axis, by, unit: "line" });
const half = by => ({ op: "scroll", axis: "y", by, unit: "half" });

/** What the page does itself. */
const MOVES = {
  left: line("x", -1),
  down: line("y", 1),
  up: line("y", -1),
  right: line("x", 1),
  halfDown: half(1),
  halfUp: half(-1),
  top: { op: "edge", end: false },
  bottom: { op: "edge", end: true },
};

/** The key's name in vim, whatever the layout's script and Caps Lock are. */
export function nameOf({ key, code, shiftKey }) {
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
  /** The first keys of several, and when the last one was pressed. */
  #typed = "";
  #typedAt = 0;

  /**
   * @returns {?object} { command }, or { pending } with the first keys of
   *   several, or null if the key is the page's.
   */
  commandFor(event, isNavigating) {
    let typed =
      event.timeStamp - this.#typedAt < SEQUENCE_MS && !event.repeat
        ? this.#typed
        : "";
    this.reset();
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return null;
    }
    let key = gZenVimKeymap.write(nameOf(event));
    let only = isNavigating ? null : FIND_COMMANDS;
    let found =
      (typed && gZenVimKeymap.find(typed + key, only)) ||
      gZenVimKeymap.find(key, only);
    if (found?.pending) {
      this.#typed = found.pending;
      this.#typedAt = event.timeStamp;
    }
    return found;
  }

  /** Whether commandFor() would have something for it. */
  isOurs(event, isNavigating) {
    let typed = this.#typed;
    let typedAt = this.#typedAt;
    let key = this.commandFor(event, isNavigating);
    this.#typed = typed;
    this.#typedAt = typedAt;
    return !!key;
  }

  reset() {
    this.#typed = "";
    this.#typedAt = 0;
  }
}

let isRegistered = false;

/** Of the last search for link hints. */
let lastHints = 0;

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

  // Link hints. A "frame" is a browsing context in Gecko tabs and the engine's
  // id of one in others.

  /**
   * Looks for what can be clicked, in all frames.
   *
   * @param {object} [command] What to look for instead, for the page.
   * @returns {Promise<{id: number, frames: Array<{frame: *, count: number}>}>}
   */
  async findHints(command = {}) {
    let id = ++lastHints;
    let win = this.#browser.documentGlobal;
    let counts = new Map();
    let order = null;
    let { promise, resolve } = Promise.withResolvers();
    let check = () => {
      if (order?.every(frame => counts.has(frame))) {
        resolve();
      }
    };
    let onAnswer = ({ detail: { type, frame, frames, data } }) => {
      if (type === "frames") {
        order = frames;
      } else if (type === "hints") {
        let answer = JSON.parse(data);
        if (answer.id === id && Number.isInteger(answer.count)) {
          counts.set(frame, Math.max(answer.count, 0));
        }
      }
      check();
    };
    this.#browser.addEventListener("ZenVimNavigationAnswer", onAnswer);
    let timer = win.setTimeout(resolve, HINTS_MS);
    try {
      let json = JSON.stringify({ op: "findHints", ...command, id });
      if (this.#browser.zenEngine) {
        this.#browser.sendUIMessage("navigate", {
          command: json,
          everywhere: true,
          tell: true,
        });
      } else {
        let contexts =
          this.#browser.browsingContext?.getAllBrowsingContextsInSubtree() ??
          [];
        Promise.all(
          contexts.map(async context =>
            (await this.#run(context, json)) ? context : null
          )
        ).then(list => {
          order = list.filter(context => context);
          check();
        });
      }
      await promise;
    } finally {
      win.clearTimeout(timer);
      this.#browser.removeEventListener("ZenVimNavigationAnswer", onAnswer);
    }
    return {
      id,
      frames: (order ?? [...counts.keys()])
        .filter(frame => counts.get(frame))
        .map(frame => ({ frame, count: counts.get(frame) })),
    };
  }

  /**
   * Puts the focus in the first text field, of those on screen if there are
   * any.
   *
   * @returns {Promise<boolean>} Whether there is one.
   */
  async focusField() {
    let { id, frames } = await this.findHints({ op: "findField" });
    // A frame says 2 for one that is on screen.
    let best = frames.find(({ count }) => count > 1) ?? frames[0];
    if (best) {
      this.runIn(best.frame, { op: "hitField", id });
    }
    return !!best;
  }

  /**
   * The address of a link that was chosen from its hint.
   *
   * @returns {Promise<?string>}
   */
  async addressIn(frame, index) {
    let answer = this.#answerFrom(frame, "address");
    this.runIn(frame, { op: "tellAddress", index });
    let { data } = (await answer) ?? {};
    return data?.length <= MAX_ADDRESS ? (URL.parse(data)?.href ?? null) : null;
  }

  /** Runs a command in one frame. */
  runIn(frame, command) {
    let json = JSON.stringify(command);
    if (!this.#browser.zenEngine) {
      this.#run(frame, json).catch(console.error);
      return;
    }
    if (["hitHint", "hitField"].includes(command.op)) {
      this.#clickIn(frame);
    }
    this.#browser.sendUIMessage("navigate", { command: json, frame });
  }

  /** The engine says where; the click takes the way of the user's own. */
  async #clickIn(frame) {
    let browser = this.#browser;
    let answer = await this.#answerFrom(frame, "click");
    if (answer && browser.documentGlobal.gBrowser.selectedBrowser === browser) {
      browser.clickAt(answer.x, answer.y, answer.data === "1" ? 1 : 0);
    }
  }

  /** Waits for what a frame has to say next, or for null. */
  #answerFrom(frame, type) {
    let browser = this.#browser;
    let win = browser.documentGlobal;
    let { promise, resolve } = Promise.withResolvers();
    let onAnswer = ({ detail }) => {
      if (detail.type === type && detail.frame === frame) {
        resolve(detail);
      }
    };
    let timer = win.setTimeout(resolve, START_MS, null);
    browser.addEventListener("ZenVimNavigationAnswer", onAnswer);
    return promise.finally(() => {
      win.clearTimeout(timer);
      browser.removeEventListener("ZenVimNavigationAnswer", onAnswer);
    });
  }

  /** Runs a command in every frame. */
  tell(command) {
    this.#runEverywhere(command);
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
