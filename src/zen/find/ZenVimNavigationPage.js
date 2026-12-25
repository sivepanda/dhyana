/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// What vim navigation (ZenVimNavigation.sys.mjs) does inside a page, the same
// file in both engines: ZenVimNavigationChild runs it in Gecko's frames,
// dhyana-cef-helper (NavigationRenderer.cpp) in an isolated world of
// Chromium's. ASCII only, for the helper.
//
// The value of this file is a function, also left on `this` for Gecko, whose
// loadSubScript() returns nothing. main(win, send) returns
// command(json), which returns whether this frame did it. If not, the frame
// around it gets the command. send(type) tells the browser something.
/* eslint-env browser */
this.zenVimNavigation = function main(win, send) {
  "use strict";

  const LINE = 60;
  /** How fast the page goes to where it should be: 63 % of the way in it. */
  const GLIDE_MS = 75;
  /** A held key doesn't move a scroll-snap container more often than this. */
  const SNAP_REPEAT_MS = 250;

  const doc = win.document;
  const NOT_TEXT = new Set([
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ]);

  let active = false;
  /** Where the user last did something: what is around it scrolls. */
  let anchor = null;
  /** What scrolls: {el, axis, target, position, seen, time} */
  let glide = null;
  /** For a key that is held down. */
  let last = null;
  let lastSnap = 0;

  // The page's elements
  // -------------------

  const parentOf = node =>
    node.assignedSlot || node.parentElement || node.getRootNode().host || null;

  const focused = () => {
    let el = doc.activeElement;
    while (el?.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    return el;
  };

  const isSelect = el => el?.localName === "select";
  const isField = el =>
    !!el &&
    (el.isContentEditable ||
      el.localName === "textarea" ||
      isSelect(el) ||
      (el.localName === "input" && !NOT_TEXT.has(el.type)));

  /** The element under a point of the window, in shadow trees too. */
  const elementAt = (x, y) => {
    let el = doc.elementFromPoint(x, y);
    for (let inner = el; inner?.shadowRoot; ) {
      inner = inner.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) {
        break;
      }
      el = inner;
    }
    return el;
  };

  const NAMES = {
    x: {
      position: "scrollLeft",
      size: "scrollWidth",
      view: "clientWidth",
      overflow: "overflowX",
      to: "left",
    },
    y: {
      position: "scrollTop",
      size: "scrollHeight",
      view: "clientHeight",
      overflow: "overflowY",
      to: "top",
    },
  };

  /** [first, last] position that el can scroll to, or null if it can't. */
  const rangeOf = (el, axis) => {
    const { size, view, overflow } = NAMES[axis];
    const length = el[size] - el[view];
    if (!(length > 1)) {
      return null;
    }
    const style = win.getComputedStyle(el);
    if (el === doc.scrollingElement) {
      // Pages stop their own scrolling like this under a dialog.
      if (
        [doc.documentElement, doc.body].some(
          e => e && /hidden|clip/.test(win.getComputedStyle(e)[overflow])
        )
      ) {
        return null;
      }
    } else if (!/auto|scroll|overlay/.test(style[overflow])) {
      return null;
    }
    const isReversed =
      axis === "x"
        ? style.direction === "rtl"
        : /flex/.test(style.display) &&
          style.flexDirection === "column-reverse";
    return isReversed ? [-length, 0] : [0, length];
  };

  const isOnScreen = el => {
    const rect = el.getBoundingClientRect();
    return (
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < win.innerHeight &&
      rect.left < win.innerWidth
    );
  };

  /** What can scroll, the likeliest first. */
  const scrollersOf = axis => {
    const root = doc.scrollingElement;
    const found = [];
    const climb = from => {
      for (let el = from; el; el = parentOf(el)) {
        if (
          el !== root &&
          el !== doc.body &&
          !found.includes(el) &&
          rangeOf(el, axis) &&
          isOnScreen(el)
        ) {
          found.push(el);
        }
      }
    };
    let start = focused();
    // The focus in a frame says nothing here but this.
    if (
      !/^(i?frame|object|embed)$/.test(start?.localName) &&
      anchor?.isConnected
    ) {
      start = anchor;
    }
    if (start && start !== doc.body && start !== doc.documentElement) {
      climb(start);
    }
    if (root && rangeOf(root, axis)) {
      found.push(root);
    } else {
      // An app that fills the window and scrolls a part of it.
      for (const [x, y] of [
        [0.5, 0.5],
        [0.7, 0.5],
        [0.3, 0.5],
      ]) {
        climb(elementAt(win.innerWidth * x, win.innerHeight * y));
      }
    }
    return found;
  };

  const noteSelection = () => {
    const node = win.getSelection()?.focusNode;
    const el = node?.nodeType === 1 ? node : node && parentOf(node);
    if (el && el !== doc.body && el !== doc.documentElement) {
      anchor = el;
    }
  };

  // Scrolling
  // ---------

  const positionOf = (el, axis) =>
    glide?.el === el && glide.axis === axis
      ? glide.target
      : el[NAMES[axis].position];

  const set = (el, axis, position) =>
    el.scrollTo({ [NAMES[axis].to]: position, behavior: "instant" });

  const step = now => {
    if (!glide) {
      return;
    }
    const { el, axis, target, seen } = glide;
    // The wheel, or the page itself.
    if (Math.abs(el[NAMES[axis].position] - seen) > 2) {
      glide = null;
      return;
    }
    const passed = Math.min(Math.max(now - glide.time, 1), 64);
    glide.time = now;
    glide.position +=
      (target - glide.position) * (1 - Math.exp(-passed / GLIDE_MS));
    const isThere = Math.abs(target - glide.position) < 0.5;
    set(el, axis, isThere ? target : glide.position);
    if (isThere) {
      glide = null;
      return;
    }
    glide.seen = el[NAMES[axis].position];
    win.requestAnimationFrame(step);
  };

  const scrollTo = (el, axis, target, smooth) => {
    if (!smooth) {
      glide = null;
      set(el, axis, target);
      return;
    }
    if (glide?.el === el && glide.axis === axis) {
      glide.target = target;
      return;
    }
    const isRunning = !!glide;
    if (glide) {
      set(glide.el, glide.axis, glide.target);
    }
    const position = el[NAMES[axis].position];
    glide = {
      el,
      axis,
      target,
      position,
      seen: position,
      time: win.performance.now(),
    };
    if (!isRunning) {
      win.requestAnimationFrame(step);
    }
  };

  const scroll = ({ axis, by, unit, repeat, smooth }) => {
    const canMove = el => {
      const [first, end] = rangeOf(el, axis);
      const position = positionOf(el, axis);
      return by < 0 ? position > first + 1 : position < end - 1;
    };
    // At its end a held key stops; the next press goes on with what is around.
    const isHeld =
      repeat &&
      last?.axis === axis &&
      last.el.isConnected &&
      rangeOf(last.el, axis);
    const el = isHeld ? last.el : scrollersOf(axis).find(canMove);
    if (!el) {
      return false;
    }
    last = { el, axis };
    const distance = by * (unit === "half" ? el[NAMES[axis].view] / 2 : LINE);
    if (!/^none$|^$/.test(win.getComputedStyle(el).scrollSnapType || "")) {
      // Small steps would snap back. The engine knows how to do this one.
      const now = win.performance.now();
      if (!repeat || now - lastSnap > SNAP_REPEAT_MS) {
        lastSnap = now;
        el.scrollBy({
          [NAMES[axis].to]: distance,
          behavior: smooth ? "smooth" : "instant",
        });
      }
      return true;
    }
    const [first, end] = rangeOf(el, axis);
    const target = positionOf(el, axis) + distance;
    scrollTo(el, axis, Math.min(Math.max(target, first), end), smooth);
    return true;
  };

  const edge = ({ end, smooth }) => {
    const el = scrollersOf("y")[0];
    if (!el) {
      return false;
    }
    scrollTo(el, "y", rangeOf(el, "y")[end ? 1 : 0], smooth);
    return true;
  };

  const start = ({ blur }) => {
    active = true;
    const el = focused();
    if (blur && isField(el)) {
      el.blur();
    }
    return true;
  };

  const stop = () => {
    active = false;
    if (glide) {
      set(glide.el, glide.axis, glide.target);
      glide = null;
    }
    return true;
  };

  noteSelection();
  doc.addEventListener("selectionchange", noteSelection);
  win.addEventListener(
    "pointerdown",
    event => {
      if (event.isTrusted) {
        anchor = event.composedPath()[0];
      }
    },
    true
  );
  win.addEventListener(
    "focusin",
    event => {
      const el = event.composedPath()[0];
      if (el?.nodeType !== 1) {
        return;
      }
      anchor = el;
      // Its letters choose an option. Text fields are known without this.
      if (active && isSelect(el)) {
        send("field");
      }
    },
    true
  );

  const COMMANDS = { start, stop, scroll, edge };
  return json => {
    const command = JSON.parse(json);
    return !!COMMANDS[command.op]?.(command);
  };
};
