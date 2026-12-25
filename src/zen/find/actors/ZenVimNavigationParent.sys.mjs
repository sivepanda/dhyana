/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export class ZenVimNavigationParent extends JSWindowActorParent {
  /** @param {string} json For ZenVimNavigationPage.js. */
  run(json) {
    return this.sendQuery("run", json);
  }

  receiveMessage({ name }) {
    let browser = this.browsingContext.top.embedderElement;
    if (name === "field" && browser) {
      browser.dispatchEvent(
        new browser.documentGlobal.CustomEvent("ZenVimNavigationField")
      );
    }
  }
}
