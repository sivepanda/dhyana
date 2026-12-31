/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Vim navigation's keys: the ones it comes with, and what the user changed in
 * the settings (ZenSettingsVim). Only the changes are stored, so that new keys
 * reach everyone who didn't change them.
 *
 * Keys are written as vim does: "gg" is g twice, "<ArrowDown>" is one key.
 * No keys are the beginning of others, which would make them wait.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  gZenEngineRouter:
    "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

/** {"command": ["keys", ...]} */
const PREF = "zen.find.vim-mode.keys";

/** Of keys that are pressed one after the other. */
export const MAX_KEYS = 3;

/**
 * All keys and what they do, in the groups that the help shows (its strings are
 * zen-vim-help-<name>, in the settings zen-settings-window-vim-key-<command>).
 */
export const KEYMAP = [
  ["scroll", { h: "left", j: "down", k: "up", l: "right" }],
  ["half", { d: "halfDown", u: "halfUp" }],
  ["ends", { gg: "top", G: "bottom" }],
  ["links", { f: "links", F: "linksInNewTab" }],
  ["field", { gi: "focusField" }],
  ["history", { H: "back", L: "forward" }],
  ["page", { r: "reload" }],
  // Hidden where there is no such thing (EngineSwitch).
  ["engine", { gs: "switchEngine" }],
  ["copy", { yy: "copyAddress", yf: "copyLink" }],
  ["copied", { p: "openCopied", P: "openCopiedInNewTab" }],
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
  ["leave", { "<Escape>": "leave" }],
];

/** command -> its keys */
const DEFAULTS = new Map();
for (let [keys, command] of KEYMAP.flatMap(([, all]) => Object.entries(all))) {
  DEFAULTS.set(command, [...(DEFAULTS.get(command) ?? []), keys]);
}

/** Always leaves, whatever else does. */
const LEAVE = "<Escape>";

/** These end the recording of keys in the settings, or leave the field. */
const RESERVED = new Set(["Escape", "Enter", "Tab", "Backspace", "Delete"]);

const SYMBOLS = {
  Escape: "Esc",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  " ": "␣",
};

const isSame = (a, b) =>
  a.length === b.length && a.every(keys => b.includes(keys));

/** The single keys. */
const split = keys => keys.match(/<[A-Z][A-Za-z0-9]+>|./gsu) ?? [];

const doClash = (a, b) => {
  let [first, second] = [split(a), split(b)];
  let length = Math.min(first.length, second.length);
  return first.slice(0, length).join() === second.slice(0, length).join();
};

const isUsable = keys => {
  if (typeof keys !== "string") {
    return false;
  }
  let all = split(keys);
  return (
    !!all.length &&
    all.length <= MAX_KEYS &&
    all.every(key => gZenVimKeymap.canUse(key.replace(/^<(..+)>$/, "$1")))
  );
};

/** The engine switch, which not every build has. */
export const EngineSwitch = {
  get exists() {
    return typeof lazy.gZenEngineRouter.switchEngine === "function";
  },
  run(tab) {
    return lazy.gZenEngineRouter.switchEngine(tab);
  },
};

export const gZenVimKeymap = {
  PREF,

  /** Whether some keys begin with some others, or are the same. */
  doClash,

  /** Of the pref's value: {hasSwitch, byCommand, byKeys} */
  _compiled: null,
  _observes: false,

  observe() {
    this._compiled = null;
  },

  /** What the user changed. */
  _stored() {
    let stored;
    try {
      stored = JSON.parse(Services.prefs.getStringPref(PREF, "") || "{}");
    } catch (e) {
      console.error(`${PREF} isn't JSON`);
    }
    return new Map(
      Object.entries(stored ?? {})
        .filter(([command, all]) => DEFAULTS.has(command) && Array.isArray(all))
        .map(([command, all]) => [command, all.filter(isUsable)])
    );
  },

  _store(stored) {
    for (let [command, all] of stored) {
      if (isSame(all, this.defaultsOf(command))) {
        stored.delete(command);
      }
    }
    if (stored.size) {
      Services.prefs.setStringPref(
        PREF,
        JSON.stringify(Object.fromEntries(stored))
      );
    } else {
      Services.prefs.clearUserPref(PREF);
    }
    this._compiled = null;
  },

  get _map() {
    if (!this._observes) {
      this._observes = true;
      Services.prefs.addObserver(PREF, this);
    }
    let hasSwitch = EngineSwitch.exists;
    if (this._compiled?.hasSwitch !== hasSwitch) {
      this._compiled = this._compile(hasSwitch);
    }
    return this._compiled;
  },

  /** What the user chose comes first; keys that clash with it do nothing. */
  _compile(hasSwitch) {
    let stored = this._stored();
    let byKeys = new Map([[LEAVE, "leave"]]);
    let commands = [...DEFAULTS.keys()].filter(
      command => hasSwitch || command !== "switchEngine"
    );
    let byCommand = new Map(commands.map(command => [command, []]));
    byCommand.get("leave").push(LEAVE);
    for (let isStored of [true, false]) {
      for (let command of commands) {
        if (stored.has(command) !== isStored) {
          continue;
        }
        for (let keys of stored.get(command) ?? DEFAULTS.get(command)) {
          if (![...byKeys.keys()].some(other => doClash(keys, other))) {
            byKeys.set(keys, command);
            byCommand.get(command).push(keys);
          }
        }
      }
    }
    return { hasSwitch, byCommand, byKeys };
  },

  /** Whether a key (as in KeyboardEvent.key) can be one of vim's. */
  canUse(key) {
    return (
      !RESERVED.has(key) &&
      (/^.$/su.test(key) ||
        /^(Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down)|Insert|F\d+)$/.test(
          key
        ))
    );
  },

  /** How a key is written here. */
  write: key => (/^.$/su.test(key) ? key : `<${key}>`),

  /** For the user to read. */
  display(keys) {
    let all = split(keys).map(key => {
      let name = key.replace(/^<(..+)>$/, "$1");
      return SYMBOLS[name] ?? name;
    });
    return all.join(all.some(name => [...name].length > 1) ? " " : "");
  },

  /** @returns {Array} [[group, [[command, [keys, ...]], ...]], ...] */
  get groups() {
    let { byCommand } = this._map;
    return KEYMAP.map(([name, all]) => [
      name,
      [...new Set(Object.values(all))]
        .filter(command => byCommand.has(command))
        .map(command => [command, byCommand.get(command)]),
    ]).filter(([, commands]) => commands.length);
  },

  /** @returns {string[]} The keys for a command, which may be none. */
  keysOf(command) {
    return this._map.byCommand.get(command) ?? [];
  },

  /** @returns {string[]} The keys that a command comes with. */
  defaultsOf(command) {
    return DEFAULTS.get(command);
  },

  /** Whether the user can take these keys away. */
  isFixed: keys => keys === LEAVE,

  /**
   * @param {string} typed
   * @param {?Set<string>} only Leaves out all other commands.
   * @returns {?object} { command }, { pending } if there are longer ones that
   *   begin like this, or null.
   */
  find(typed, only = null) {
    let { byKeys } = this._map;
    let isIn = command => !only || only.has(command);
    let command = byKeys.get(typed);
    if (command) {
      return isIn(command) ? { command } : null;
    }
    for (let [keys, other] of byKeys) {
      if (
        isIn(other) &&
        split(keys).length > split(typed).length &&
        doClash(keys, typed)
      ) {
        return { pending: typed };
      }
    }
    return null;
  },

  /** Whether the keys aren't the ones it comes with. */
  isChanged(command) {
    return !isSame(this.keysOf(command), this.defaultsOf(command));
  },

  /**
   * @returns {Array<{command: string, keys: string}>} Other commands' keys that
   *   can't be there together with these, as one begins like the other.
   */
  clashesOf(command, keys) {
    return [...this._map.byKeys]
      .filter(([other, owner]) => owner !== command && doClash(keys, other))
      .map(([other, owner]) => ({ command: owner, keys: other }));
  },

  /** Gives a command these keys. Others lose the ones that clash with them. */
  set(command, all) {
    let stored = this._stored();
    stored.set(command, all.filter(isUsable));
    this._giveUp(stored, command, all);
    this._store(stored);
  },

  /** The same for the keys it comes with. */
  reset(command) {
    let stored = this._stored();
    stored.delete(command);
    this._giveUp(stored, command, this.defaultsOf(command));
    this._store(stored);
  },

  resetAll() {
    Services.prefs.clearUserPref(PREF);
    this._compiled = null;
  },

  /** Defaults give way by themselves (_compile). */
  _giveUp(stored, command, keys) {
    for (let [other, all] of stored) {
      if (other !== command) {
        stored.set(
          other,
          all.filter(theirs => !keys.some(ours => doClash(ours, theirs)))
        );
      }
    }
  },
};
