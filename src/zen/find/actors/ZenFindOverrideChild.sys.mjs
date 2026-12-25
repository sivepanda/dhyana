/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BrowserUtils } from "resource://gre/modules/BrowserUtils.sys.mjs";
import { FindBarChild } from "moz-src:///toolkit/actors/FindBarChild.sys.mjs";

/**
 * "/" (and "?" with vim's keys) for quick find even where the page uses it
 * itself. Only there while zen.find.override-websites is on. Engine tabs have
 * the same in ZenEngineKeys.
 */
export class ZenFindOverrideChild extends JSWindowActorChild {
  /** Before the page sees it. */
  handleEvent(event) {
    let { key } = event;
    if (
      (key !== "/" && !(key === "?" && FindBarChild.zenVimKeys)) ||
      !FindBarChild.manualFAYT ||
      !event.isTrusted ||
      event.repeat ||
      event.isComposing ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    ) {
      return;
    }
    let { href } = this.document.location;
    let findBar = this.manager.getActor("FindBar");
    if (
      href === "about:blank" ||
      !BrowserUtils.mimeTypeIsTextBased(this.document.contentType) ||
      !BrowserUtils.canFindInPage(href) ||
      this.#isEditing ||
      !findBar.shouldFastFind(event.composedTarget)
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    findBar.FindBarContent.startQuickFind({
      type: "keypress",
      bubbles: true,
      cancelable: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: event.shiftKey,
      metaKey: false,
      keyCode: 0,
      charCode: key.charCodeAt(0),
      preventDefault() {},
    });
  }

  get #isEditing() {
    let status = this.contentWindow.windowUtils.IMEStatus;
    return (
      status === Ci.nsIDOMWindowUtils.IME_STATUS_ENABLED ||
      status === Ci.nsIDOMWindowUtils.IME_STATUS_PASSWORD
    );
  }
}
