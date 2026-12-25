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
      this.#command = scope.zenVimNavigation(this.contentWindow, type =>
        this.sendAsyncMessage(type)
      );
    }
    return this.#command(data);
  }
}
