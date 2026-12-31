/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export class ZenVimNavigationParent extends JSWindowActorParent {
  /** @param {string} json For ZenVimNavigationPage.js. */
  run(json) {
    return this.sendQuery("run", json);
  }

  receiveMessage({ name, data }) {
    let browser = this.browsingContext.top.embedderElement;
    if (!browser) {
      return;
    }
    let { CustomEvent } = browser.documentGlobal;
    if (name === "field") {
      browser.dispatchEvent(new CustomEvent("ZenVimNavigationField"));
    } else {
      browser.dispatchEvent(
        new CustomEvent("ZenVimNavigationAnswer", {
          detail: { type: name, data, frame: this.browsingContext },
        })
      );
    }
  }
}
