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
// around it gets the command. send(type, data, x, y) tells the browser
// something; "click" asks it to click at a point of this frame's viewport, as
// only the browser can do it like the user.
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
    clearHints();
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

  // Link hints
  // ----------
  //
  // findHints looks for what can be clicked (or only links) and says how many
  // there are, labelHints shows a label on each, typeHints fades the letters
  // typed and hides what doesn't match, hitHint clicks one, tellAddress tells
  // the address of one instead, and clearHints ends it. The labels come from
  // the browser, which knows about all the frames.

  const BUTTON_ROLES = [
    "button",
    "checkbox",
    "combobox",
    "link",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "searchbox",
    "switch",
    "tab",
    "textbox",
    "treeitem",
  ]
    .map(role => `[role="${role}"]`)
    .join();
  const STRONG =
    "a[href], a[*|href], button, input:not([type=hidden]), select, textarea, " +
    `summary, [onclick], [contenteditable], ${BUTTON_ROLES}`;
  const LINKS = "a[href], a[*|href]";
  const CLICKABLE = `${STRONG}, label, [tabindex]:not([tabindex^="-"])`;
  const MAX_HINTS = 2000;
  /** Smaller ones are there for screen readers or trackers. */
  const MIN_SIZE = 3;
  /** For frames that aren't drawn, whose IntersectionObserver never calls. */
  const FRAME_MS = 150;

  /** {id, items: [{el, x, y, left, top, label, node}], host} */
  let hints = null;

  const wholeView = () => ({
    left: 0,
    top: 0,
    right: win.innerWidth,
    bottom: win.innerHeight,
  });

  /** The part of this frame's viewport that is on screen, or null. */
  const findViewport = done => {
    if (win.parent === win) {
      done(wholeView());
      return;
    }
    let isDone = false;
    const finish = rect => {
      if (!isDone) {
        isDone = true;
        observer.disconnect();
        done(rect);
      }
    };
    const observer = new win.IntersectionObserver(entries => {
      const { isIntersecting, intersectionRect } = entries[entries.length - 1];
      finish(isIntersecting ? intersectionRect : null);
    });
    observer.observe(doc.documentElement);
    win.setTimeout(() => finish(null), FRAME_MS);
  };

  const isAround = (el, inner) => {
    for (let node = inner; node; node = parentOf(node)) {
      if (node === el) {
        return true;
      }
    }
    return false;
  };

  /** Where a click would reach el, and its box there. Null if nowhere. */
  const pointOf = (el, view = wholeView()) => {
    const boxes = [...el.getClientRects()];
    // Around an image, or something that floats.
    for (const child of el.children) {
      boxes.push(...child.getClientRects());
    }
    for (const box of boxes) {
      const left = Math.max(box.left, view.left);
      const top = Math.max(box.top, view.top);
      const width = Math.min(box.right, view.right) - left;
      const height = Math.min(box.bottom, view.bottom) - top;
      if (width < MIN_SIZE || height < MIN_SIZE) {
        continue;
      }
      for (const [across, down] of [
        [0.5, 0.5],
        [0.1, 0.5],
        [0.9, 0.5],
        [0.5, 0.15],
        [0.5, 0.85],
      ]) {
        const x = left + width * across;
        const y = top + height * down;
        if (isAround(el, elementAt(x, y))) {
          return { x, y, left, top };
        }
      }
    }
    return null;
  };

  const collect = (view, selector) => {
    const found = new Map();
    const visit = root => {
      for (const el of root.querySelectorAll(selector)) {
        if (
          el.matches(":disabled") ||
          (el.hasAttribute("contenteditable") &&
            !el.isContentEditable &&
            !el.matches("a[href], button, [onclick]")) ||
          (el.matches("html, body") && !el.isContentEditable)
        ) {
          continue;
        }
        const point = pointOf(el, view);
        if (point) {
          found.set(el, { el, ...point });
        }
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          visit(el.shadowRoot);
        }
      }
    };
    visit(doc);
    // One hint for what is one thing to the user.
    for (const el of [...found.keys()]) {
      const isStrong = el.matches(STRONG);
      if (el.localName === "label" && !isStrong && found.has(el.control)) {
        found.delete(el);
        continue;
      }
      for (let up = parentOf(el); up; up = parentOf(up)) {
        if (!found.has(up)) {
          continue;
        }
        if (!isStrong) {
          found.delete(el);
          break;
        }
        if (!up.matches(STRONG)) {
          found.delete(up);
        }
      }
    }
    return [...found.values()].slice(0, MAX_HINTS);
  };

  const styled = (name, styles) => {
    const node = doc.createElement(name);
    // Not a <style>, which the page's Content-Security-Policy may refuse.
    // Important, so that no rule of the page counts.
    node.style.cssText = Object.entries({ all: "initial", ...styles })
      .map(([property, value]) => `${property}: ${value} !important`)
      .join(";");
    return node;
  };

  const clearHints = () => {
    if (hints) {
      win.removeEventListener("scroll", onHintsScroll, true);
      win.removeEventListener("resize", loseHints, true);
      win.removeEventListener("pointerdown", loseHints, true);
      win.removeEventListener("focusin", loseHints, true);
      hints.host?.remove();
      hints = null;
    }
    return true;
  };

  /** The page is no longer as the labels say. */
  const loseHints = event => {
    if (event.isTrusted) {
      clearHints();
      send("hintsGone", "");
    }
  };

  const onHintsScroll = event => {
    const hasMoved = hints.items.some(({ el, x, y, left, top }) => {
      const point = pointOf(el, {
        left: 0,
        top: 0,
        right: win.innerWidth,
        bottom: win.innerHeight,
      });
      return (
        !point ||
        Math.abs(point.left - left) > MIN_SIZE ||
        Math.abs(point.top - top) > MIN_SIZE ||
        Math.abs(point.x - x) > MIN_SIZE ||
        Math.abs(point.y - y) > MIN_SIZE
      );
    });
    // Not for what scrolls by itself somewhere else.
    if (hasMoved) {
      loseHints(event);
    }
  };

  const isHTML = () =>
    doc.documentElement?.namespaceURI === "http://www.w3.org/1999/xhtml";

  const findHints = ({ id, onlyLinks }) => {
    clearHints();
    if (glide) {
      set(glide.el, glide.axis, glide.target);
      glide = null;
    }
    findViewport(view => {
      const items =
        isHTML() && view ? collect(view, onlyLinks ? LINKS : CLICKABLE) : [];
      hints = { id, items, host: null };
      send("hints", JSON.stringify({ id, count: items.length }));
    });
    return true;
  };

  const labelHints = ({ id, labels }) => {
    if (hints?.id !== id) {
      return false;
    }
    const host = styled("div", {
      position: "fixed",
      inset: "0",
      width: "100%",
      height: "100%",
      display: "block",
      overflow: "visible",
      "z-index": "2147483647",
      "pointer-events": "none",
    });
    host.setAttribute("aria-hidden", "true");
    const root = host.attachShadow({ mode: "closed" });
    hints.items.forEach((item, index) => {
      item.label = labels[index] ?? "";
      item.node = styled("span", {
        position: "absolute",
        display: "block",
        left: `${Math.min(Math.max(item.left - 2, 0), win.innerWidth - 30)}px`,
        top: `${Math.min(Math.max(item.top - 2, 0), win.innerHeight - 16)}px`,
        padding: "1px 3px",
        border: "1px solid rgb(120, 85, 0)",
        "border-radius": "3px",
        background: "rgb(255, 221, 110)",
        "box-shadow": "0 1px 3px rgba(0, 0, 0, 0.4)",
        color: "rgb(40, 28, 0)",
        font: "bold 11px/12px system-ui, sans-serif",
        "white-space": "nowrap",
        direction: "ltr",
        "user-select": "none",
        "forced-color-adjust": "none",
        "color-scheme": "only light",
      });
      const typed = styled("span", {
        font: "inherit",
        color: "inherit",
        opacity: "0.35",
      });
      item.node.append(typed, item.label.toUpperCase());
      root.append(item.node);
    });
    doc.documentElement.append(host);
    try {
      // Above the page's dialogs and what is in fullscreen.
      host.popover = "manual";
      host.showPopover();
    } catch (e) {
      // Still above everything else.
    }
    hints.host = host;
    win.addEventListener("scroll", onHintsScroll, true);
    win.addEventListener("resize", loseHints, true);
    win.addEventListener("pointerdown", loseHints, true);
    win.addEventListener("focusin", loseHints, true);
    return true;
  };

  const typeHints = ({ typed }) => {
    for (const { label, node } of hints?.items ?? []) {
      const isMatch = label.startsWith(typed);
      node.style.setProperty(
        "display",
        isMatch ? "block" : "none",
        "important"
      );
      node.firstChild.textContent = typed.toUpperCase();
      node.lastChild.data = label.slice(typed.length).toUpperCase();
    }
    return true;
  };

  const hitHint = ({ index, newTab }) => {
    const item = hints?.items[index];
    clearHints();
    if (!item?.el.isConnected) {
      return false;
    }
    const point = pointOf(item.el) ?? item;
    const link = item.el.localName === "a" && String(item.el.protocol ?? "");
    const isPage = link !== false && !/^(javascript|mailto|tel):$/.test(link);
    // The middle button opens a link in a new tab in the background.
    send("click", newTab && isPage ? "1" : "0", point.x, point.y);
    return true;
  };

  const tellAddress = ({ index }) => {
    const el = hints?.items[index]?.el;
    clearHints();
    // SVG's links have an object there.
    const href = el?.href?.baseVal ?? el?.href;
    if (typeof href !== "string") {
      return false;
    }
    let address = href;
    try {
      address = new win.URL(href, doc.baseURI).href;
    } catch (e) {
      // As it is.
    }
    send("address", address);
    return true;
  };

  // The first text field
  // --------------------
  //
  // findField looks for one and says 2 if it is on screen, 1 if not or 0 if
  // there is none, as findHints does. hitField puts the focus there and clicks
  // it, as Blink has no input method in a field that only a script focused.

  /** {id, el} */
  let field = null;

  const isTextField = el =>
    isField(el) &&
    !isSelect(el) &&
    !el.matches(":disabled, :read-only") &&
    !parentOf(el)?.isContentEditable;

  const findField = ({ id }) => {
    field = null;
    findViewport(view => {
      let hidden = null;
      const visit = root => {
        for (const el of root.querySelectorAll("*")) {
          if (isTextField(el)) {
            const { width, height, right, bottom } = el.getBoundingClientRect();
            if (
              width >= MIN_SIZE &&
              height >= MIN_SIZE &&
              right + win.scrollX > 0 &&
              bottom + win.scrollY > 0 &&
              el.checkVisibility({
                opacityProperty: true,
                visibilityProperty: true,
              }) &&
              !el.closest("[inert]")
            ) {
              if (view && pointOf(el, view)) {
                return el;
              }
              hidden ??= el;
            }
          }
          const inner = el.shadowRoot && visit(el.shadowRoot);
          if (inner) {
            return inner;
          }
        }
        return null;
      };
      const shown = isHTML() ? visit(doc) : null;
      const el = shown ?? hidden;
      field = el && { id, el };
      const count = shown ? 2 : Number(!!el);
      send("hints", JSON.stringify({ id, count }));
    });
    return true;
  };

  const hitField = ({ id }) => {
    if (field?.id !== id || !field.el.isConnected) {
      return false;
    }
    const { el } = field;
    field = null;
    // Also scrolls there.
    el.focus();
    const point = pointOf(el);
    if (point) {
      send("click", "0", point.x, point.y);
    }
    send("field");
    return true;
  };

  const COMMANDS = {
    start,
    stop,
    scroll,
    edge,
    findHints,
    labelHints,
    typeHints,
    hitHint,
    tellAddress,
    clearHints,
    findField,
    hitField,
  };
  return json => {
    const command = JSON.parse(json);
    return !!COMMANDS[command.op]?.(command);
  };
};
