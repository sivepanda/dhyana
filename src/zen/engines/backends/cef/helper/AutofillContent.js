/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Passwords and autofill inside a Blink page. AutofillRenderer.cpp runs this
// in an isolated world of every http(s) frame: same DOM as the page, but none
// of its JavaScript objects. It describes forms (without what the user typed)
// and fills fields it is told to. Which login fits, whether to fill and
// whether to save is decided in Gecko (ZenEngineAutofill.sys.mjs).
//
// Rules for this file:
// - Never trust the page. Named form fields shadow properties of <form> and
//   document ("clobbering"), in this world too, so read those through the
//   prototypes' getters.
// - Ignore untrusted events: a page can't pretend that the user did something.
// - Typed values leave only in SUBMIT and EDITED, and only after Gecko allowed
//   it for this document (op "capture"). INPUT holds the text of a
//   non-password field, for filtering suggestions.
//
// The value of this file is a function: main(send) returns command().
/* eslint-env browser */
(function main(send) {
  "use strict";

  const FORMS = 1, FOCUS = 2, BLUR = 3, INPUT = 4, SUBMIT = 5, EDITED = 6;
  const MAX_JSON_BYTES = 40000;
  const MAX_FIELDS = 200;
  const MAX_VALUE = 1024;
  const RECHECK_MS = 500;

  const documentId = Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    b => b.toString(16).padStart(2, "0")
  ).join("");
  const encoder = new TextEncoder();

  // --- Reading the DOM without being clobbered

  const getter = (proto, name) => {
    const { get } = Object.getOwnPropertyDescriptor(proto, name);
    return target => Reflect.apply(get, target, []);
  };
  const formElements = getter(HTMLFormElement.prototype, "elements");
  const formAction = getter(HTMLFormElement.prototype, "action");
  const childNodesOf = getter(Node.prototype, "childNodes");
  const isConnected = getter(Node.prototype, "isConnected");
  const attributeOf = (el, name) =>
    Reflect.apply(Element.prototype.getAttribute, el, [name]);
  const byTag = name =>
    Reflect.apply(Document.prototype.getElementsByTagName, document, [name]);
  const contains = (root, el) =>
    Reflect.apply(Node.prototype.contains, root, [el]);
  const query = (root, selector) => {
    const proto =
      root === document ? Document.prototype
      : root instanceof Element ? Element.prototype
      : DocumentFragment.prototype;
    return Array.from(Reflect.apply(proto.querySelectorAll, root, [selector]));
  };
  const readyState = getter(Document.prototype, "readyState");

  const TEXT_TYPES = new Set([
    "text", "email", "tel", "url", "number", "search", "month", "password",
  ]);
  const isField = el =>
    (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type)) ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement;
  const isPassword = el =>
    el instanceof HTMLInputElement &&
    (el.type == "password" || everPassword.has(el));

  // --- Ids

  // Fields and form roots Gecko may name. Ids are never reused.
  const idOf = new WeakMap();
  const elementOf = new Map(); // id -> WeakRef
  let lastId = 0;
  const identify = el => {
    let id = idOf.get(el);
    if (!id) {
      id = ++lastId;
      idOf.set(el, id);
      elementOf.set(id, new WeakRef(el));
    }
    return id;
  };
  const lookup = id => {
    const el = elementOf.get(id)?.deref();
    if (!el) {
      elementOf.delete(id);
    }
    return el;
  };

  // --- State

  const everPassword = new WeakSet(); // stays a password when unmasked
  const modified = new WeakSet(); // the user typed in it
  const generated = new WeakSet(); // holds a generated password
  const filled = new WeakSet(); // Gecko filled it
  const submitted = new WeakMap(); // form root -> last values sent
  const shadowRoots = new Set(); // WeakRefs of shadow roots with fields
  const seenShadowRoots = new WeakSet();
  let lastForms = "";
  let mayCapture = false;
  let lastEdit = 0;
  let focused = null;
  // Forms with a password the user typed, to notice their removal.
  const edited = new Map(); // root -> captured values

  const post = (kind, data, rect) => {
    const json = JSON.stringify(data);
    if (encoder.encode(json).length > MAX_JSON_BYTES) {
      return false;
    }
    const r = rect ?? { left: 0, top: 0, width: 0, height: 0 };
    send(
      kind,
      documentId,
      Math.round(r.left) | 0,
      Math.round(r.top) | 0,
      Math.ceil(r.width) | 0,
      Math.ceil(r.height) | 0,
      json
    );
    return true;
  };

  // --- Describing forms

  const ATTRIBUTES = [
    "id", "name", "type", "class", "autocomplete", "placeholder", "title",
    "for", "aria-label", "aria-labelledby", "maxlength", "inputmode",
    "pattern", "role", "required", "data-testid",
  ];
  const TEXT_LIMIT = 80;
  const SKIPPED = new Set([
    "SCRIPT", "STYLE", "TEMPLATE", "SVG", "NOSCRIPT", "IFRAME", "OBJECT",
    "CANVAS", "VIDEO", "AUDIO", "IMG", "PICTURE",
  ]);

  const attributes = (el, names = ATTRIBUTES) => {
    const out = {};
    for (const name of names) {
      const value = attributeOf(el, name);
      if (value) {
        out[name] = value.slice(0, 128);
      }
    }
    return out;
  };

  const isVisible = el =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0;

  // [tag, attributes, children, field]. Fields carry `field`.
  const describeField = el => {
    const field = { i: identify(el) };
    if (isPassword(el)) {
      everPassword.add(el);
      field.p = 1;
    }
    if (!isVisible(el)) {
      field.h = 1;
    }
    if (el.disabled) {
      field.d = 1;
    }
    if (el.readOnly) {
      field.r = 1;
    }
    if (el.value) {
      field.f = 1; // has some value
      // What the page itself put there. Never a password.
      if (!field.p && !modified.has(el) && !(el instanceof HTMLSelectElement)) {
        field.v = el.value.slice(0, 256);
      }
    }
    const attrs = attributes(el);
    attrs.type = el.type;
    let children = [];
    if (el instanceof HTMLSelectElement) {
      children = Array.from(el.options)
        .slice(0, 300)
        .map(o => ["option", { value: o.value.slice(0, 64) },
                   [o.text.slice(0, 64)]]);
    }
    return [el.localName, attrs, children, field];
  };

  // A pruned copy of a subtree. Containers without fields, buttons, labels or
  // text go away.
  const describeTree = (node, withText, depth) => {
    if (node.nodeType == Node.TEXT_NODE) {
      const text = withText ? node.data.replace(/\s+/g, " ").trim() : "";
      return text ? text.slice(0, TEXT_LIMIT) : null;
    }
    if (!(node instanceof Element) || SKIPPED.has(node.tagName.toUpperCase())) {
      return null;
    }
    if (isField(node)) {
      return describeField(node);
    }
    if (node instanceof HTMLInputElement) {
      if (!["submit", "button", "checkbox"].includes(node.type)) {
        return null;
      }
      const attrs = attributes(node);
      if (node.type != "checkbox" && node.value) {
        attrs.value = node.value.slice(0, TEXT_LIMIT);
      }
      return ["input", attrs, []];
    }
    const children = [];
    if (depth < 40) {
      for (const child of childNodesOf(node)) {
        const described = describeTree(child, withText, depth + 1);
        if (described) {
          children.push(described);
        }
      }
    }
    if (!children.length) {
      return null;
    }
    const interesting = /^(LABEL|BUTTON|A|H[1-6]|LEGEND|FIELDSET)$/.test(
      node.tagName
    );
    if (!interesting && children.length == 1) {
      return children[0];
    }
    const attrs = interesting ? attributes(node) : {};
    if (node instanceof HTMLAnchorElement) {
      attrs.href = (attributeOf(node, "href") ?? "").slice(0, 64);
    }
    return [interesting ? node.localName : "div", attrs, children];
  };

  const flat = (fields, withLabels) =>
    fields.map(el => {
      const described = describeField(el);
      const label = withLabels
        ? Array.from(el.labels ?? [])
            .map(l => l.textContent.replace(/\s+/g, " ").trim())
            .join(" ")
            .slice(0, TEXT_LIMIT)
        : "";
      return label ? ["label", {}, [label, described]] : described;
    });

  const LOGIN_HINT = /log.?in|sign.?in|sign.?on|user|e-?mail|account|passw/i;

  // Whether Gecko could do something with these fields. Keeps search boxes
  // and the like from costing anything.
  const isInteresting = (root, fields) => {
    if (fields.some(isPassword) || fields.length >= 3) {
      return true;
    }
    return fields.some(el => {
      const ac = (attributeOf(el, "autocomplete") ?? "").trim().toLowerCase();
      if (ac && ac != "on" && ac != "off") {
        return true;
      }
      const text = [el, root === el ? null : root]
        .filter(e => e instanceof Element)
        .flatMap(e => [attributeOf(e, "id"), attributeOf(e, "name"), attributeOf(e, "class"),
                       attributeOf(e, "type"), attributeOf(e, "placeholder")])
        .join(" ");
      return LOGIN_HINT.test(text);
    });
  };

  // [root element, its fields] for each form, and one for the rest.
  const collect = () => {
    const forms = new Map();
    let count = 0;
    const roots = [document];
    for (const ref of shadowRoots) {
      const root = ref.deref();
      if (root && isConnected(root)) {
        roots.push(root);
      } else {
        shadowRoots.delete(ref);
      }
    }
    for (const root of roots) {
      for (const el of query(root, "input, select, textarea")) {
        if (!isField(el) || ++count > MAX_FIELDS) {
          continue;
        }
        const form = el.form ?? document.documentElement;
        if (!forms.has(form)) {
          forms.set(form, []);
        }
        forms.get(form).push(el);
      }
    }
    return forms;
  };

  const describe = (root, fields, level) => {
    const isForm = root instanceof HTMLFormElement;
    const out = { i: identify(root), a: attributes(root) };
    if (isForm) {
      out.form = 1;
      out.action = String(formAction(root)).slice(0, 2048);
    }
    if (isForm && level < 2 && !shadowRoots.size) {
      out.tree = Array.from(childNodesOf(root))
        .map(child => describeTree(child, level == 0, 0))
        .filter(Boolean);
      // Fields tied to the form with form="id" live elsewhere.
      const inside = new Set(fields.filter(el => contains(root, el)));
      out.tree.push(...flat(fields.filter(el => !inside.has(el)), true));
    } else {
      out.tree = flat(fields, level < 3);
    }
    return out;
  };

  let known = new WeakSet(); // fields of reported forms

  const report = force => {
    if (edited.size) {
      noticeRemovedForms(); // while Gecko still knows their fields
    }
    const forms = collect();
    const interesting = [];
    known = new WeakSet();
    for (const [root, fields] of forms) {
      if (isInteresting(root, fields)) {
        interesting.push([root, fields]);
        fields.forEach(el => known.add(el));
      }
    }
    if (!interesting.length && !lastForms) {
      return;
    }
    const web = /^https?:$/.test(location.protocol) ? 1 : 0;
    for (let level = 0; level <= 3; ++level) {
      const data = {
        web,
        title: level < 2 ? document.title?.toString().slice(0, 128) : "",
        forms: interesting.map(([root, fields]) => describe(root, fields, level)),
      };
      const json = JSON.stringify(data);
      if (json == lastForms && !force) {
        return;
      }
      if (post(FORMS, data)) {
        lastForms = json;
        return;
      }
    }
  };

  // --- Watching for changes

  let observing = false;
  let recheckTimer = 0;
  let inputCount = -1;
  let passwordCount = 0;
  const inputs = byTag("input"); // live
  const selects = byTag("select");

  const observer = new MutationObserver(() => {
    // One callback, then nothing until the recheck: busy pages stay cheap.
    observer.disconnect();
    observing = false;
    if (!recheckTimer) {
      recheckTimer = setTimeout(recheck, RECHECK_MS);
    }
  });
  const observe = () => {
    if (!observing) {
      observing = true;
      observer.observe(document, { childList: true, subtree: true });
    }
  };
  function recheck() {
    recheckTimer = 0;
    noticeRemovedForms();
    const count = inputs.length + selects.length;
    const passwords = query(document, "input[type=password]").length;
    if (count != inputCount || passwords != passwordCount) {
      inputCount = count;
      passwordCount = passwords;
      report(false);
    }
    observe();
  }
  const start = () => {
    inputCount = inputs.length + selects.length;
    if (inputCount) {
      passwordCount = query(document, "input[type=password]").length;
      report(false);
    }
    observe();
  };

  // --- Submitted values

  const rootOf = el => el.form ?? document.documentElement;
  const fieldsOf = root =>
    root instanceof HTMLFormElement
      ? Array.from(formElements(root)).filter(isField)
      : (collect().get(root) ?? []);

  const valuesOf = root => {
    const values = {};
    for (const el of fieldsOf(root).slice(0, MAX_FIELDS)) {
      if (el.value.length <= MAX_VALUE) {
        values[identify(el)] = {
          v: el.value,
          m: modified.has(el) || filled.has(el) ? 1 : 0,
        };
      }
    }
    return values;
  };

  const noteEdited = root => {
    if (mayCapture) {
      const values = valuesOf(root);
      if (Object.keys(values).some(id => isPassword(lookup(Number(id))))) {
        edited.set(root, values);
      }
    }
  };

  const capture = (root, reason, values = valuesOf(root)) => {
    // A page can submit what was filled in by itself: that isn't the user's.
    if (
      !mayCapture ||
      !navigator.userActivation.hasBeenActive ||
      !Object.values(values).some(value => value.m)
    ) {
      return;
    }
    const key = JSON.stringify(values);
    if (submitted.get(root) == key) {
      return;
    }
    submitted.set(root, key);
    post(SUBMIT, { form: identify(root), reason, values });
  };

  // Pages that log in with fetch() often just remove the form afterwards.
  function noticeRemovedForms() {
    for (const [root, values] of edited) {
      const gone =
        !isConnected(root) ||
        !Object.keys(values).some(id => {
          const el = lookup(Number(id));
          return el && isPassword(el) && isConnected(el);
        });
      if (!gone) {
        continue;
      }
      edited.delete(root);
      const fetched = performance
        .getEntriesByType("resource")
        .some(
          e =>
            (e.initiatorType == "fetch" || e.initiatorType == "xmlhttprequest") &&
            e.startTime + 1 >= lastEdit &&
            !(e.responseStatus >= 400)
        );
      if (fetched) {
        capture(root, "removed", values);
      }
    }
  }

  // --- Events

  const targetOf = event => {
    const target = event.composedPath()[0];
    if (!(target instanceof Element) || !isField(target)) {
      return null;
    }
    const root = target.getRootNode();
    if (root instanceof ShadowRoot && !seenShadowRoots.has(root)) {
      seenShadowRoots.add(root);
      shadowRoots.add(new WeakRef(root));
      report(false);
    }
    return target;
  };

  const fieldState = el => {
    const password = isPassword(el);
    return {
      field: identify(el),
      empty: el.value ? 0 : 1,
      text: password || el instanceof HTMLSelectElement
        ? ""
        : el.value.slice(0, 256),
    };
  };

  const onScroll = event => {
    if (event.isTrusted && focused) {
      post(BLUR, { field: identify(focused), reason: "scroll" });
    }
  };

  const onFocus = event => {
    if (!event.isTrusted) {
      return;
    }
    const el = targetOf(event);
    if (!el || el instanceof HTMLSelectElement) {
      return;
    }
    if (!known.has(el) || (el.type == "password" && !everPassword.has(el))) {
      report(false);
      if (!known.has(el)) {
        return;
      }
    }
    if (focused != el) {
      focused = el;
      window.addEventListener("scroll", onScroll, {
        capture: true,
        passive: true,
      });
    }
    post(
      FOCUS,
      { ...fieldState(el), click: event.type == "click" ? 1 : 0 },
      el.getBoundingClientRect()
    );
  };

  window.addEventListener("focusin", onFocus, true);
  window.addEventListener(
    "click",
    event => {
      if (event.isTrusted && focused && event.composedPath()[0] == focused) {
        onFocus(event);
      }
    },
    true
  );
  window.addEventListener(
    "focusout",
    event => {
      if (event.isTrusted && focused) {
        post(BLUR, { field: identify(focused), reason: "blur" });
        focused = null;
        window.removeEventListener("scroll", onScroll, { capture: true });
      }
    },
    true
  );
  window.addEventListener(
    "input",
    event => {
      if (!event.isTrusted) {
        return;
      }
      const el = targetOf(event);
      if (!el) {
        return;
      }
      modified.add(el);
      lastEdit = performance.now();
      if (!known.has(el)) {
        return;
      }
      noteEdited(rootOf(el));
      if (el == focused) {
        post(INPUT, fieldState(el), el.getBoundingClientRect());
      }
    },
    true
  );
  window.addEventListener(
    "change",
    event => {
      const el = event.isTrusted && targetOf(event);
      if (el && mayCapture && generated.has(el)) {
        if (!el.value) {
          generated.delete(el);
          return;
        }
        const root = rootOf(el);
        post(EDITED, {
          form: identify(root),
          field: identify(el),
          values: valuesOf(root),
        });
      }
    },
    true
  );
  window.addEventListener(
    "submit",
    event => {
      const form = event.composedPath()[0];
      if (!event.isTrusted || !(form instanceof HTMLFormElement)) {
        return;
      }
      report(false);
      edited.delete(form);
      capture(form, "submit");
    },
    true
  );
  // Leaving the page (or pushState) without a submit event: form.submit(),
  // fetch() and then location = ...
  window.navigation?.addEventListener("navigate", event => {
    if (event.isTrusted && !event.hashChange && edited.size) {
      report(false);
      for (const root of Array.from(edited.keys())) {
        const values = edited.get(root);
        edited.delete(root);
        capture(root, "navigation", isConnected(root) ? undefined : values);
      }
    }
  });
  window.addEventListener("pageshow", event => {
    if (event.isTrusted && event.persisted) {
      report(true); // back from the bfcache: Gecko forgot this document
    }
  });

  if (readyState(document) == "loading") {
    window.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }

  // --- Commands from Gecko

  // Like typing, for the page: beforeinput is left out because it is
  // cancelable and pages use it to reject pasted text.
  const setValue = (el, value) => {
    el.value = value;
    if (el instanceof HTMLSelectElement) {
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    } else {
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertReplacementText",
          data: value,
        })
      );
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const fill = ({ fields, auto, isGenerated }) => {
    for (const { i, v, p, e } of fields) {
      const el = lookup(i);
      if (!el || !isConnected(el) || !isField(el) || el.disabled || el.readOnly) {
        continue;
      }
      // Gecko decided on what it was told a moment ago. Check again.
      if (p && !isPassword(el)) {
        continue;
      }
      if (auto && ((p && el.type != "password") || modified.has(el) ||
                   (p && el.value))) {
        continue;
      }
      // e: only if the field is empty.
      if (e && el.value) {
        continue;
      }
      filled.add(el);
      if (isGenerated) {
        generated.add(el);
      } else {
        generated.delete(el);
      }
      if (el.value !== v) {
        setValue(el, v);
      }
      if (!auto) {
        lastEdit = performance.now();
        noteEdited(rootOf(el));
      }
    }
  };

  return function command(id, json) {
    const data = JSON.parse(json);
    if (data.op == "rescan") {
      report(true);
      return;
    }
    if (id !== documentId) {
      return; // for the document before this one
    }
    switch (data.op) {
      case "capture":
        mayCapture = !!data.on;
        edited.clear();
        // What was typed before this command arrived.
        for (const root of mayCapture ? collect().keys() : []) {
          noteEdited(root);
        }
        break;
      case "fill":
        fill(data);
        break;
    }
  };
});
