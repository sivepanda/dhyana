/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Link hints: a label on everything in the page that can be clicked, and what
 * is typed to choose one. The page's frames find and draw them
 * (ZenVimNavigationPage.js); the labels are given out here, as they have to be
 * different in all frames.
 */

import { nameOf } from "resource:///modules/zen/find/ZenVimNavigation.sys.mjs";

/** The home row first. */
const LETTERS = "sadfjklewcmpgh";

/** As few letters as possible, and none is how another one begins. */
export function labelsFor(count) {
  let labels = [""];
  let first = 0;
  while (labels.length - first < count || labels.length === 1) {
    let label = labels[first++];
    for (let letter of LETTERS) {
      labels.push(letter + label);
    }
  }
  return labels
    .slice(first, first + count)
    .sort()
    .map(label => [...label].reverse().join(""));
}

export class ZenVimHints {
  #page;
  #newTab;
  #onLink;
  #onType;
  #onEnd;
  /** [{frame, labels}], once the page has answered. */
  #frames = null;
  #typed = "";

  /**
   * @param {ZenVimPage} page
   * @param {object} options
   * @param {boolean} options.newTab
   * @param {?(address: string) => void} options.onLink The hints are only for
   *   links, which this gets the address of instead of a click on them.
   * @param {(typed: string) => void} options.onType
   * @param {(hasHit: boolean) => void} options.onEnd
   */
  constructor(page, { newTab, onLink, onType, onEnd }) {
    this.#page = page;
    this.#newTab = newTab;
    this.#onLink = onLink;
    this.#onType = onType;
    this.#onEnd = onEnd;
  }

  async show() {
    let { id, frames } = await this.#page.findHints({
      onlyLinks: !!this.#onLink,
    });
    if (!this.#onEnd) {
      this.#page.tell({ op: "clearHints" });
      return;
    }
    let labels = labelsFor(frames.reduce((sum, { count }) => sum + count, 0));
    if (!frames.length) {
      this.end();
      return;
    }
    this.#frames = frames.map(({ frame, count }) => ({
      frame,
      labels: labels.splice(0, count),
    }));
    for (let { frame, labels: own } of this.#frames) {
      this.#page.runIn(frame, { op: "labelHints", id, labels: own });
    }
    if (this.#typed) {
      this.#update();
    }
  }

  /** While they are there, all keys without Ctrl, Alt and Meta are for them. */
  onKey(event) {
    let name = nameOf(event).toLowerCase();
    if (name === "escape") {
      this.end();
    } else if (name === "backspace") {
      this.#typed = this.#typed.slice(0, -1);
      this.#update();
    } else if (name.length === 1 && LETTERS.includes(name) && !event.repeat) {
      this.#typed += name;
      this.#update();
    }
  }

  #update() {
    if (!this.#frames) {
      this.#onType(this.#typed);
      return;
    }
    // Letters that lead nowhere don't count.
    let all = this.#frames.flatMap(({ labels }) => labels);
    while (!all.some(label => label.startsWith(this.#typed))) {
      this.#typed = this.#typed.slice(0, -1);
    }
    this.#onType(this.#typed);
    for (let { frame, labels } of this.#frames) {
      let index = labels.indexOf(this.#typed);
      if (index >= 0) {
        this.#hit(frame, index);
        return;
      }
    }
    this.#page.tell({ op: "typeHints", typed: this.#typed });
  }

  #hit(hitFrame, index) {
    for (let { frame } of this.#frames) {
      if (frame !== hitFrame) {
        this.#page.runIn(frame, { op: "clearHints" });
      } else if (this.#onLink) {
        this.#tellAddress(frame, index).catch(console.error);
      } else {
        this.#page.runIn(frame, { op: "hitHint", index, newTab: this.#newTab });
      }
    }
    this.#finish(true);
  }

  async #tellAddress(frame, index) {
    let onLink = this.#onLink;
    let address = await this.#page.addressIn(frame, index);
    if (address) {
      onLink(address);
    }
  }

  end() {
    if (this.#onEnd) {
      this.#page.tell({ op: "clearHints" });
      this.#finish(false);
    }
  }

  #finish(hasHit) {
    let onEnd = this.#onEnd;
    this.#onEnd = null;
    onEnd?.(hasHit);
  }
}
