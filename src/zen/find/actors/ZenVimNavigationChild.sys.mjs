/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const SCRIPT = "resource:///modules/zen/find/ZenVimNavigationPage.js";

/** Runs vim navigation's script in a Gecko frame, from its first command on. */
export class ZenVimNavigationChild extends JSWindowActorChild {
  #command = null;

  /** Whether this frame did it. */
  receiveMessage({ data }) {
    if (!this.contentWindow) {
      return false;
    }
    if (!this.#command) {
      let scope = {};
      Services.scriptloader.loadSubScript(SCRIPT, scope);
      this.#command = scope.zenVimNavigation(
        this.contentWindow,
        (type, data, x, y) => {
          if (type === "click") {
            this.#click(Number(data), x, y);
          } else {
            this.sendAsyncMessage(type, data);
          }
        }
      );
    }
    return this.#command(data);
  }

  /** With real events, so that the page may open windows and the like. */
  #click(button, x, y) {
    let win = this.contentWindow;
    for (let type of ["mousemove", "mousedown", "mouseup"]) {
      win.synthesizeMouseEvent(
        type,
        x,
        y,
        type === "mousemove" ? {} : { button, clickCount: 1 },
        { isDOMEventSynthesized: false, toWindow: true }
      );
    }
  }
}
