/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim navigation: the keys, and the way to the page, which is the same script
 * (ZenVimNavigationPage.js) in Gecko and engine tabs. When it is on is
 * ZenVimFind's business, what it looks like ZenVimPill's, and link hints are
 * ZenVimHints's.
 */

const ACTOR = "ZenVimNavigation";

/** The second key of two has to come by then, as in vim. */
export const SEQUENCE_MS = 1000;

/** For a page's process that doesn't answer. */
const START_MS = 1000;

/** The same for link hints, which the user is waiting for. */
const HINTS_MS = 500;

/**
 * All keys and what they do, in the groups that the help shows (its strings are
 * zen-vim-help-<name>). Whatever changes the keys only has to change this.
 */
export const KEYMAP = [
  ["scroll", { h: "left", j: "down", k: "up", l: "right" }],
  ["half", { d: "halfDown", u: "halfUp" }],
  ["ends", { gg: "top", G: "bottom" }],
  ["links", { f: "links", F: "linksInNewTab" }],
  ["history", { H: "back", L: "forward" }],
  ["page", { r: "reload", yy: "copyAddress" }],
  [
    "tabs",
    { J: "nextTab", K: "previousTab", gt: "nextTab", gT: "previousTab" },
  ],
  ["tab-ends", { g0: "firstTab", g$: "lastTab" }],
  ["close", { x: "closeTab", X: "reopenTab" }],
  ["open", { o: "openAddress", t: "newTab" }],
  ["search-tabs", { T: "searchTabs" }],
  ["search-spaces", { cw: "searchSpaces" }],
  ["spaces", { cn: "nextSpace", cp: "previousSpace" }],
  ["find", { "/": "find", "?": "findBackwards" }],
  ["matches", { n: "nextMatch", N: "previousMatch" }],
  ["help", { "g?": "help" }],
  ["leave", { Escape: "leave" }],
];

/** keys -> command */
const COMMANDS = new Map(KEYMAP.flatMap(([, keys]) => Object.entries(keys)));

/** What begins the ones with two keys. */
const PREFIXES = new Set(
  [...COMMANDS.keys()].filter(keys => /^..$/.test(keys)).map(keys => keys[0])
);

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
  /** The first key of two, and when it was pressed. */
  #first = "";
  #firstAt = 0;

  /**
   * @returns {?object} { command }, or { pending } with the first of two keys,
   *   or null if the key is the page's.
   */
  commandFor(event, isNavigating) {
    let first =
      event.timeStamp - this.#firstAt < SEQUENCE_MS && !event.repeat
        ? this.#first
        : "";
    this.reset();
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return null;
    }
    let name = nameOf(event);
    if (!isNavigating) {
      let command = COMMANDS.get(name);
      return FIND_COMMANDS.has(command) ? { command } : null;
    }
    if (first && COMMANDS.has(first + name)) {
      return { command: COMMANDS.get(first + name) };
    }
    if (PREFIXES.has(name)) {
      this.#first = name;
      this.#firstAt = event.timeStamp;
      return { pending: name };
    }
    return COMMANDS.has(name) ? { command: COMMANDS.get(name) } : null;
  }

  /** Whether commandFor() would have something for it. */
  isOurs(event, isNavigating) {
    let first = this.#first;
    let firstAt = this.#firstAt;
    let key = this.commandFor(event, isNavigating);
    this.#first = first;
    this.#firstAt = firstAt;
    return !!key;
  }

  reset() {
    this.#first = "";
    this.#firstAt = 0;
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
   * @returns {Promise<{id: number, frames: Array<{frame: *, count: number}>}>}
   */
  async findHints() {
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
      let json = JSON.stringify({ op: "findHints", id });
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

  /** Runs a command in one frame. */
  runIn(frame, command) {
    let json = JSON.stringify(command);
    if (!this.#browser.zenEngine) {
      this.#run(frame, json).catch(console.error);
      return;
    }
    if (command.op === "hitHint") {
      this.#clickIn(frame);
    }
    this.#browser.sendUIMessage("navigate", { command: json, frame });
  }

  /** The engine says where; the click takes the way of the user's own. */
  #clickIn(frame) {
    let browser = this.#browser;
    let win = browser.documentGlobal;
    let onAnswer = ({ detail }) => {
      if (detail.type === "click" && detail.frame === frame) {
        stop();
        if (win.gBrowser.selectedBrowser === browser) {
          browser.clickAt(detail.x, detail.y, detail.data === "1" ? 1 : 0);
        }
      }
    };
    let stop = () => {
      win.clearTimeout(timer);
      browser.removeEventListener("ZenVimNavigationAnswer", onAnswer);
    };
    let timer = win.setTimeout(stop, START_MS);
    browser.addEventListener("ZenVimNavigationAnswer", onAnswer);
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
