/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * IME, dead keys and the emoji picker in engine tabs.
 *
 * Gecko's IME only talks to an editor. While a text field in the page has the
 * focus, an invisible <textarea> at the caret holds Gecko's. Key presses still
 * bubble to the page's input handler; only composed text ends up in it, and is
 * passed on to the engine (nsIZenEngineIME).
 */

export const gZenEngineIME = {
  textInput(browser, { on }) {
    let page = browser.querySelector(".zen-engine-placeholder");
    let { document } = browser.documentGlobal;
    if (on === !!browser.imeTarget) {
      return;
    }
    if (on) {
      let field = page.querySelector(".zen-engine-ime") || this._create(page);
      browser.imeTarget = field;
      if (document.activeElement === page) {
        field.focus({ preventScroll: true });
      }
    } else {
      let field = browser.imeTarget;
      browser.imeTarget = null;
      if (document.activeElement === field) {
        page.focus({ preventScroll: true });
      }
    }
    browser.dispatchEvent(
      new browser.documentGlobal.CustomEvent("ZenEngineTextInput", {
        detail: { on },
      })
    );
  },

  /** Puts the IME's window at the text that is being composed. */
  imeRange(browser, { x, y, height }) {
    let field = browser.imeTarget;
    if (field) {
      field.style.left = `${x}px`;
      field.style.top = `${y}px`;
      field.style.height = field.style.lineHeight = `${height}px`;
    }
  },

  navigated(browser) {
    this.textInput(browser, { on: false });
  },

  viewGone(browser) {
    this.textInput(browser, { on: false });
  },

  _create(page) {
    let field = page.ownerDocument.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "textarea"
    );
    field.className = "zen-engine-ime";
    field.tabIndex = -1;
    field.spellcheck = false;
    field.rows = 1;
    field.setAttribute("aria-hidden", "true");
    for (let type of [
      "compositionstart",
      "compositionupdate",
      "compositionend",
      "input",
    ]) {
      field.addEventListener(type, this);
    }
    page.append(field);
    return field;
  },

  handleEvent(event) {
    let field = event.currentTarget;
    let ime = field.closest("zen-engine-browser").engineView?.ime;
    if (!ime) {
      return;
    }
    switch (event.type) {
      case "compositionupdate":
        ime.setComposition(event.data, event.data.length);
        break;
      case "compositionend":
        if (event.data) {
          ime.commit(event.data);
        } else {
          ime.cancel();
        }
        break;
      case "input":
        if (event.isComposing) {
          break;
        }
        // Text without a composition: an IME that commits at once, or paste
        // from the Edit menu.
        if (event.inputType !== "insertCompositionText" && field.value) {
          ime.commit(field.value);
        }
        field.value = "";
        break;
    }
  },
};
