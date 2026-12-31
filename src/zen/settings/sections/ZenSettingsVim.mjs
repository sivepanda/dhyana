/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  MAX_KEYS: "resource:///modules/zen/find/ZenVimKeymap.sys.mjs",
  SEQUENCE_MS: "resource:///modules/zen/find/ZenVimNavigation.sys.mjs",
  ZenKeyboardShortcuts:
    "resource:///modules/zen/kbs/ZenKeyboardShortcuts.sys.mjs",
  gZenVimKeymap: "resource:///modules/zen/find/ZenVimKeymap.sys.mjs",
  gZenVimSites: "resource:///modules/zen/find/ZenVimSites.sys.mjs",
  nameOf: "resource:///modules/zen/find/ZenVimNavigation.sys.mjs",
});

const kMessageMs = 6000;
const kL10nPrefix = "zen-settings-window-vim";

const nameId = command => `${kL10nPrefix}-key-${command}`;

/** Vim navigation: its keys, and the websites that don't get them. */
export class ZenSettingsVim {
  /** {command, index, keycap, typed, count, timer} while keys are recorded. */
  #recording = null;
  #keys = document.getElementById("zen-settings-vim-keys");
  #sites = document.getElementById("zen-settings-vim-sites");
  #siteInput = document.getElementById("zen-settings-vim-site");
  /** row -> what it was made from */
  #rowStates = new WeakMap();

  constructor(settings) {
    this.settings = settings;
    this.actions = { "open-vim": () => settings.showPane("vim") };
    this.#initKeys();
    this.#initSites();
    settings.watchPrefs([lazy.gZenVimKeymap.PREF], () => this.#updateKeys());
    settings.watchPrefs([lazy.gZenVimSites.PREF], () => this.#updateSites());
  }

  onPaneShown(pane) {
    this.#stopRecording();
    if (pane == "vim") {
      this.#updateDescription();
      this.#updateKeys();
      this.#updateSites();
    }
  }

  #updateDescription() {
    const win = lazy.BrowserWindowTracker.getTopWindow();
    const shortcut =
      win &&
      lazy.ZenKeyboardShortcuts.getShortcutDisplayFromCommand(
        win,
        "cmd_zenVimNavigation"
      );
    document.l10n.setAttributes(
      document.getElementById("zen-settings-vim-description"),
      shortcut
        ? `${kL10nPrefix}-description`
        : `${kL10nPrefix}-description-no-shortcut`,
      { shortcut: shortcut ?? "" }
    );
  }

  /* The websites */

  #initSites() {
    document
      .getElementById("zen-settings-vim-site-form")
      .addEventListener("submit", event => {
        event.preventDefault();
        this.#addSite();
      });
    this.#siteInput.addEventListener("input", () =>
      this.#siteInput.setCustomValidity("")
    );
    document
      .getElementById("zen-settings-vim-site-current")
      .addEventListener("click", event =>
        lazy.gZenVimSites.add(event.currentTarget.dataset.site)
      );
    this.#sites.addEventListener("click", event => {
      const row = event.target.closest(".zen-settings-row");
      if (row && event.target.closest("button")) {
        lazy.gZenVimSites.all = lazy.gZenVimSites.all.filter(
          host => host != row.dataset.site
        );
        this.#siteInput.focus();
      }
    });
  }

  async #addSite() {
    const input = this.#siteInput;
    if (!input.value.trim()) {
      return;
    }
    const host = lazy.gZenVimSites.parse(input.value);
    if (host) {
      lazy.gZenVimSites.add(host);
      input.value = "";
      return;
    }
    input.setCustomValidity(
      await document.l10n.formatValue(`${kL10nPrefix}-site-invalid`)
    );
    input.reportValidity();
  }

  #updateSites() {
    const { gZenVimSites } = lazy;
    this.#sites.replaceChildren(
      ...gZenVimSites.all.map(host => {
        const row = document.createElement("div");
        row.className = "zen-settings-row";
        row.dataset.site = host;
        const text = document.createElement("span");
        text.className = "zen-settings-row-text";
        text.textContent = gZenVimSites.display(host);
        const remove = this.settings.createIconButton(
          "close",
          `${kL10nPrefix}-site-remove`
        );
        row.append(text, remove);
        return row;
      })
    );

    const browser =
      lazy.BrowserWindowTracker.getTopWindow()?.gBrowser.selectedBrowser;
    const host = gZenVimSites.of(browser);
    const button = document.getElementById("zen-settings-vim-site-current");
    button.hidden =
      !host || !!gZenVimSites.entriesFor(browser.currentURI).length;
    if (!button.hidden) {
      button.dataset.site = host;
      document.l10n.setAttributes(button, `${kL10nPrefix}-site-current`, {
        site: gZenVimSites.display(host),
      });
    }
  }

  /* The keys */

  #initKeys() {
    const list = this.#keys;
    list.addEventListener("click", event => {
      const row = event.target.closest(".zen-settings-vim-key");
      const button = event.target.closest("button");
      if (!row || !button) {
        return;
      }
      const { command } = row.dataset;
      if (button.dataset.action == "reset") {
        this.#reset(command);
      } else {
        this.#startRecording(command, Number(button.dataset.index));
      }
    });
    list.addEventListener("focusout", event => {
      if (event.target == this.#recording?.keycap) {
        // What was typed so far is what the user wanted.
        this.#finishRecording();
      }
    });
    window.addEventListener("keydown", event => this.#onKeydown(event), {
      capture: true,
    });
    document
      .getElementById("zen-settings-vim-reset-all")
      .addEventListener("click", () => this.#resetAll());
  }

  #updateKeys() {
    const keymap = lazy.gZenVimKeymap;
    const { activeElement } = document;
    const focused = activeElement?.closest(".zen-settings-vim-key");
    const position =
      focused && [...focused.querySelectorAll("button")].indexOf(activeElement);
    // Only the rows that changed: another one may just be clicked.
    const rows = keymap.groups
      .flatMap(([, commands]) => commands)
      .map(([command, keys]) => {
        const state = JSON.stringify([keys, keymap.isChanged(command)]);
        let row = this.#rowOf(command);
        if (!row || this.#rowStates.get(row) != state) {
          row = this.#createRow(command, keys);
          this.#rowStates.set(row, state);
        }
        return row;
      });
    for (const [index, row] of rows.entries()) {
      const old = this.#keys.children[index];
      if (!old) {
        this.#keys.append(row);
      } else if (old != row) {
        old.replaceWith(row);
      }
    }
    while (this.#keys.children.length > rows.length) {
      this.#keys.lastElementChild.remove();
    }
    document.getElementById("zen-settings-vim-reset-all").disabled =
      !Services.prefs.prefHasUserValue(keymap.PREF);
    if (focused && !focused.isConnected) {
      const buttons = this.#rowOf(focused.dataset.command)?.querySelectorAll(
        "button:not(:disabled)"
      );
      buttons?.[Math.min(position, buttons.length - 1)]?.focus();
    }
  }

  #rowOf(command) {
    return [...this.#keys.children].find(row => row.dataset.command == command);
  }

  #createRow(command, keys) {
    const keymap = lazy.gZenVimKeymap;
    const row = document.createElement("div");
    row.className = "zen-settings-row zen-settings-vim-key";
    row.dataset.command = command;
    row.role = "group";
    row.toggleAttribute("data-customized", keymap.isChanged(command));

    const text = document.createElement("span");
    text.className = "zen-settings-row-text";
    const label = document.createElement("span");
    label.id = `zen-settings-vim-key-${command}`;
    document.l10n.setAttributes(label, nameId(command));
    text.append(label);
    row.setAttribute("aria-labelledby", label.id);

    if (keymap.isChanged(command)) {
      const reset = this.settings.createIconButton(
        "reload",
        `${kL10nPrefix}-reset`
      );
      reset.dataset.action = "reset";
      row.append(text, reset);
    } else {
      row.append(text);
    }

    const caps = document.createElement("span");
    caps.className = "zen-settings-vim-caps";
    for (const [index, theirs] of keys.entries()) {
      const keycap = document.createElement("button");
      keycap.className = "zen-settings-keycap";
      keycap.dataset.index = index;
      keycap.dataset.keys = theirs;
      keycap.textContent = keymap.display(theirs);
      keycap.disabled = keymap.isFixed(theirs);
      caps.append(keycap);
    }
    const add = this.settings.createIconButton("plus", `${kL10nPrefix}-add`);
    add.dataset.action = "add";
    add.dataset.index = keys.length;
    row.append(caps, add);
    return row;
  }

  #startRecording(command, index) {
    this.#stopRecording();
    const row = this.#rowOf(command);
    this.#rowStates.delete(row);
    const caps = row.querySelector(".zen-settings-vim-caps");
    let keycap = caps.children[index];
    if (!keycap) {
      keycap = document.createElement("button");
      keycap.className = "zen-settings-keycap";
      caps.append(keycap);
    }
    this.#recording = { command, index, keycap, typed: "", count: 0 };
    keycap.setAttribute("data-recording", "true");
    document.l10n.setAttributes(keycap, `${kL10nPrefix}-recording`);
    keycap.focus();
  }

  #stopRecording() {
    const recording = this.#recording;
    if (recording) {
      this.#recording = null;
      window.clearTimeout(recording.timer);
      this.#updateKeys();
    }
  }

  #onKeydown(event) {
    const recording = this.#recording;
    if (
      !recording ||
      ["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(event.key)
    ) {
      return;
    }
    if (event.key == "Tab") {
      // The focus moves on, which is the end of it.
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) {
      return;
    }
    window.clearTimeout(recording.timer);
    const hasModifier = event.ctrlKey || event.altKey || event.metaKey;
    const keymap = lazy.gZenVimKeymap;
    if (!hasModifier && event.key == "Escape") {
      this.#stopRecording();
    } else if (!hasModifier && ["Backspace", "Delete"].includes(event.key)) {
      recording.typed = "";
      this.#finishRecording(true);
    } else if (!hasModifier && event.key == "Enter" && recording.typed) {
      this.#finishRecording();
    } else if (hasModifier || !keymap.canUse(lazy.nameOf(event))) {
      const { command } = recording;
      this.#stopRecording();
      this.#explain(command, `${kL10nPrefix}-invalid`);
    } else {
      recording.typed += keymap.write(lazy.nameOf(event));
      recording.count++;
      recording.keycap.removeAttribute("data-l10n-id");
      recording.keycap.textContent = keymap.display(recording.typed);
      if (recording.count >= lazy.MAX_KEYS) {
        this.#finishRecording();
      } else {
        recording.timer = window.setTimeout(
          () => this.#finishRecording(),
          lazy.SEQUENCE_MS
        );
      }
    }
  }

  /** @param {boolean} remove The user wants to have no keys there. */
  async #finishRecording(remove = false) {
    const recording = this.#recording;
    if (!recording) {
      return;
    }
    this.#recording = null;
    window.clearTimeout(recording.timer);
    const { command, index, typed } = recording;
    const keymap = lazy.gZenVimKeymap;
    const all = [...keymap.keysOf(command)];
    const others = all.toSpliced(index, 1);
    if (remove ? index < all.length : typed && typed != all[index]) {
      const own = others.find(keys => keymap.doClash(keys, typed));
      if (typed && own) {
        this.#updateKeys();
        if (own != typed) {
          this.#explain(command, `${kL10nPrefix}-clash-own`, {
            keys: keymap.display(typed),
            other: keymap.display(own),
          });
        }
        return;
      }
      if (await this.#mayTake(command, typed ? [typed] : [])) {
        keymap.set(command, all.toSpliced(index, 1, ...(typed ? [typed] : [])));
      }
    }
    this.#updateKeys();
  }

  /** Asks if other commands have these keys, or ones that begin like them. */
  async #mayTake(command, all) {
    const keymap = lazy.gZenVimKeymap;
    for (const keys of all) {
      const kindOf = other => {
        if (other == keys) {
          return "same";
        }
        return other.length > keys.length ? "starts" : "started";
      };
      const clashes = keymap.clashesOf(command, keys);
      if (!clashes.length) {
        continue;
      }
      if (clashes.some(clash => keymap.isFixed(clash.keys))) {
        return false;
      }
      const args = { keys: keymap.display(keys) };
      const names = await document.l10n.formatValues(
        clashes.map(clash => nameId(clash.command))
      );
      const [title, end, confirmLabel, cancelLabel, ...lines] =
        await document.l10n.formatValues([
          { id: `${kL10nPrefix}-clash-title`, args },
          { id: `${kL10nPrefix}-clash-body`, args },
          { id: `${kL10nPrefix}-clash-confirm` },
          { id: `${kL10nPrefix}-cancel` },
          ...clashes.map((clash, i) => ({
            id: `${kL10nPrefix}-clash-${kindOf(clash.keys)}`,
            args: {
              ...args,
              other: keymap.display(clash.keys),
              name: names[i],
            },
          })),
        ]);
      const body = [...lines, "", end].join("\n");
      if (!this.settings.confirm(title, body, confirmLabel, cancelLabel)) {
        return false;
      }
    }
    return true;
  }

  async #reset(command) {
    const keymap = lazy.gZenVimKeymap;
    if (await this.#mayTake(command, keymap.defaultsOf(command))) {
      keymap.reset(command);
    }
    this.#updateKeys();
  }

  async #resetAll() {
    const [title, body, confirmLabel, cancelLabel] =
      await document.l10n.formatValues([
        { id: `${kL10nPrefix}-reset-all-title` },
        { id: `${kL10nPrefix}-reset-all-body` },
        { id: `${kL10nPrefix}-reset-all-confirm` },
        { id: `${kL10nPrefix}-cancel` },
      ]);
    if (this.settings.confirm(title, body, confirmLabel, cancelLabel)) {
      lazy.gZenVimKeymap.resetAll();
    }
    this.#updateKeys();
  }

  /** Says below a command why its keys didn't change. */
  #explain(command, l10nId, args) {
    const row = this.#rowOf(command);
    const message = document.createElement("span");
    message.className = "zen-settings-row-description";
    message.setAttribute("data-warning", "");
    message.role = "alert";
    document.l10n.setAttributes(message, l10nId, args);
    row.querySelector(".zen-settings-row-text").append(message);
    window.setTimeout(() => message.remove(), kMessageMs);
  }
}
