/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The glue between a Blink page's forms and Firefox's password manager and
 * form autofill (see ZenEngineAutofill.sys.mjs):
 *
 * - EngineFormMirror rebuilds the forms a page's renderer described as inert
 *   DOM, so Firefox's own heuristics can look at them.
 * - createLoginActor, createFormAutofillActor and createPopupActor subclass
 *   Firefox's parent actors for a frame that has no BrowsingContext. Origins
 *   come from the engine's browser process, never from the renderer.
 *
 * What the renderer says is page-controlled data: it is parsed, capped and
 * only ever lands in a document that never runs or loads anything.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AutoCompleteParent: "moz-src:///toolkit/actors/AutoCompleteParent.sys.mjs",
  FormAutofillHandler:
    "resource://gre/modules/shared/FormAutofillHandler.sys.mjs",
  FormAutofillParent: "resource://autofill/FormAutofillParent.sys.mjs",
  FormAutofillUtils: "resource://gre/modules/shared/FormAutofillUtils.sys.mjs",
  FormLikeFactory: "resource://gre/modules/FormLikeFactory.sys.mjs",
  LoginFormFactory: "resource://gre/modules/shared/LoginFormFactory.sys.mjs",
  LoginFormState: "resource://gre/modules/LoginManagerChild.sys.mjs",
  LoginManagerParent: "resource://gre/modules/LoginManagerParent.sys.mjs",
});

const TAGS = new Set([
  "a", "button", "div", "fieldset", "h1", "h2", "h3", "h4", "h5", "h6",
  "input", "label", "legend", "option", "select", "textarea",
]);
const ATTRIBUTES = new Set([
  "aria-label", "aria-labelledby", "autocomplete", "class", "data-testid",
  "for", "href", "id", "inputmode", "maxlength", "name", "pattern",
  "placeholder", "required", "role", "title", "type", "value",
]);
const FIELD_TAGS = new Set(["input", "select", "textarea"]);
const MAX_NODES = 4000;
const MAX_DEPTH = 60;

/**
 * Stands in for a frame's CanonicalBrowsingContext and WindowGlobalParent in
 * the few places Firefox's actors use them. Each frame is its own tree.
 */
export function makeFrameContext(browser, principal, getActor) {
  let context = {
    id: 0,
    parent: null,
    embedderElement: browser,
    canOpenModalPicker: true,
    get topChromeWindow() {
      return browser.documentGlobal;
    },
  };
  context.top = context;
  context.currentWindowGlobal = {
    browsingContext: context,
    documentPrincipal: principal,
    documentURI: principal.URI,
    innerWindowId: 0,
    isClosed: false,
    getActor,
  };
  return context;
}

/** The forms of one document, as last reported. */
export class EngineFormMirror {
  #doc;
  #nodes = 0;
  #fields = new Map(); // engine field id -> element
  #ids = new WeakMap(); // element -> engine field id
  #info = new WeakMap(); // element -> what the renderer said about it
  #roots = new Map(); // engine root id -> { root, isForm, action, elements }
  #autofillIds = new Map(); // engine root id -> { handler, ids }
  loginState = new lazy.LoginFormState();

  /**
   * @param {string} origin the frame's origin, from the browser process
   * @param {object} data a FORMS event's JSON
   */
  constructor(origin, data) {
    this.origin = origin;
    this.#doc = new DOMParser().parseFromString(
      "<!DOCTYPE html><html><head><base></head><body></body></html>",
      "text/html"
    );
    this.#doc.querySelector("base").setAttribute("href", origin + "/");
    this.#doc.title = String(data.title ?? "").slice(0, 256);
    for (let form of Array.isArray(data.forms) ? data.forms.slice(0, 100) : []) {
      this.#addForm(form);
    }
  }

  #addForm(form) {
    let id = Number(form?.i);
    if (!Number.isInteger(id) || this.#roots.has(id)) {
      return;
    }
    let isForm = !!form.form;
    let holder = this.#doc.createElement(isForm ? "form" : "div");
    this.#setAttributes(holder, form.a);
    let action = this.origin;
    if (isForm && typeof form.action == "string") {
      action = form.action;
      holder.setAttribute("action", action);
    }
    let before = new Set(this.#fields.values());
    this.#addNodes(holder, form.tree, 0);
    this.#doc.body.append(holder);
    let elements = [...this.#fields.values()].filter(el => !before.has(el));
    this.#roots.set(id, { root: holder, isForm, action, elements });
  }

  #addNodes(parent, nodes, depth) {
    if (!Array.isArray(nodes) || depth > MAX_DEPTH) {
      return;
    }
    for (let node of nodes) {
      if (++this.#nodes > MAX_NODES) {
        return;
      }
      if (typeof node == "string") {
        parent.append(node);
        continue;
      }
      let [tag, attributes, children, field] = Array.isArray(node) ? node : [];
      if (!TAGS.has(tag)) {
        continue;
      }
      let el = this.#doc.createElement(tag);
      if (field && FIELD_TAGS.has(tag)) {
        if (field.p) {
          // Sticks to the element (hasBeenTypePassword) if it is unmasked now.
          el.type = "password";
        }
        this.#setAttributes(el, attributes);
        el.disabled = !!field.d;
        el.readOnly = !!field.r;
        if (typeof field.v == "string") {
          el.setAttribute("value", field.v);
        }
        // Nothing is laid out here: visibility is what the page's renderer
        // saw. FormAutofillUtils.isFieldVisible calls this.
        el.checkVisibility = () => !field.h;
      } else {
        this.#setAttributes(el, attributes);
      }
      this.#addNodes(el, children, depth + 1);
      parent.append(el);
      let id = Number(field?.i);
      if (field && FIELD_TAGS.has(tag) && Number.isInteger(id)) {
        this.#fields.set(id, el);
        this.#ids.set(el, id);
        this.#info.set(el, {
          hasValue: !!field.f,
          pageValue: typeof field.v == "string" ? field.v : "",
          hidden: !!field.h,
        });
      }
    }
  }

  #setAttributes(el, attributes) {
    for (let [name, value] of Object.entries(attributes ?? {})) {
      if (ATTRIBUTES.has(name) && typeof value == "string") {
        el.setAttribute(name, value.slice(0, 256));
      }
    }
  }

  field(id) {
    return this.#fields.get(Number(id)) ?? null;
  }

  idOf(el) {
    return this.#ids.get(el) ?? 0;
  }

  /** Whether the field held a value when it was reported. */
  hasValue(el) {
    return !!el.value || !!this.#info.get(el)?.hasValue;
  }

  get rootIds() {
    return [...this.#roots.keys()];
  }

  rootIdOf(el) {
    for (let [id, { elements }] of this.#roots) {
      if (elements.includes(el)) {
        return id;
      }
    }
    return 0;
  }

  /** The form's action URL; the origin for fields outside a form. */
  actionOf(rootId) {
    return this.#roots.get(Number(rootId))?.action ?? null;
  }

  isForm(rootId) {
    return !!this.#roots.get(Number(rootId))?.isForm;
  }

  #formLike(rootId, factory) {
    let entry = this.#roots.get(Number(rootId));
    if (!entry) {
      return null;
    }
    if (entry.isForm) {
      return factory.createFromForm(entry.root);
    }
    let formLike = factory.createFromDocumentRoot(entry.root);
    // Fields outside a form: exactly the ones reported together.
    Object.defineProperty(formLike, "elements", { value: entry.elements });
    return formLike;
  }

  loginForm(rootId) {
    return this.#formLike(rootId, lazy.LoginFormFactory);
  }

  /**
   * Username and password fields as Firefox finds them.
   *
   * @param {number} rootId
   * @param {boolean} isSubmission
   * @param {Iterable<object>} [recipes] the site's login recipes
   */
  loginFields(rootId, isSubmission, recipes = []) {
    let form = this.loginForm(rootId);
    if (!form) {
      return {};
    }
    // Recipes with a path need the document's URL, which the browser process
    // doesn't tell for every frame. Selectors that name a field are looked up
    // here: Firefox's lookup needs a window.
    let recipe = [...(recipes ?? [])].find(
      r =>
        !r.pathRegex &&
        (r.usernameSelector ||
          r.passwordSelector ||
          r.notUsernameSelector ||
          r.notPasswordSelector)
    );
    let exclusions =
      recipe?.notUsernameSelector || recipe?.notPasswordSelector
        ? new Set([
            {
              notUsernameSelector: recipe.notUsernameSelector,
              notPasswordSelector: recipe.notPasswordSelector,
            },
          ])
        : null;
    let fields = this.loginState._getFormFields(form, isSubmission, exclusions, {
      ignoreConnect: true,
    });
    for (let [selector, name] of [
      [recipe?.usernameSelector, "usernameField"],
      [recipe?.passwordSelector, "newPasswordField"],
    ]) {
      let el = selector && this.#doc.querySelector(selector);
      if (el && this.idOf(el) && HTMLInputElement.isInstance(el)) {
        fields[name] = el;
      }
    }
    return fields;
  }

  /**
   * Firefox's address and card handler for a form, its fields already named.
   */
  autofillHandler(rootId) {
    rootId = Number(rootId);
    let cached = this.#autofillIds.get(rootId);
    if (cached) {
      return cached.handler;
    }
    let formLike = this.#formLike(rootId, lazy.FormLikeFactory);
    if (!formLike) {
      return null;
    }
    let details =
      lazy.FormAutofillHandler.collectFormFieldDetails(formLike) ?? [];
    let handler = new lazy.FormAutofillHandler(formLike);
    for (let detail of details) {
      detail.browsingContextId = 0;
    }
    handler.setIdentifiedFieldDetails(details);
    this.#autofillIds.set(rootId, {
      handler,
      ids: [handler.rootElementId, ...details.map(d => d.elementId)],
    });
    return handler;
  }

  /**
   * FormAutofillUtils registers elements without a window by id and never lets
   * go of them. An open popup may go on using the handlers.
   */
  destroy() {
    let registry = lazy.FormAutofillUtils._elementByElementId ?? {};
    for (let { ids } of this.#autofillIds.values()) {
      for (let id of ids) {
        delete registry[id];
      }
    }
  }
}

/**
 * LoginManagerParent for a frame of an engine tab.
 *
 * @param {object} host
 * @param {object} host.context makeFrameContext()
 * @param {function(string, any): void} host.onMessage gets what Firefox would
 *   send to the content process
 */
export function createLoginActor({ context, onMessage }) {
  class EngineLoginManagerParent extends lazy.LoginManagerParent {
    // 0 is no context: keeps Firefox from asking the <browser> for one.
    _overrideBrowsingContextId = 0;

    get manager() {
      return context.currentWindowGlobal;
    }
    get browsingContext() {
      return context;
    }
    // showDoorhanger looks its context up by id otherwise (patched).
    get zenFrameContext() {
      return context;
    }
    getBrowsingContextToUse() {
      return context;
    }
    getRootBrowser() {
      return context.embedderElement;
    }
    sendAsyncMessage(name, data) {
      onMessage(name, data);
    }
    async sendQuery(name, data) {
      onMessage(name, data);
    }
  }
  return new EngineLoginManagerParent();
}

/**
 * FormAutofillParent for one form mirror.
 *
 * @param {object} host
 * @param {object} host.context makeFrameContext()
 * @param {function(object, object, string): void} host.fill (section,
 *   profile, focused elementId): values are decrypted and may be filled
 * @param {function(object): void} host.clear (section)
 */
export function createFormAutofillActor({ context, fill, clear }) {
  class EngineFormAutofillParent extends lazy.FormAutofillParent {
    get manager() {
      return context.currentWindowGlobal;
    }
    get browsingContext() {
      return context;
    }
    sendAsyncMessage() {}
    async sendQuery() {
      return undefined;
    }
    // No previews in engine tabs.
    onAutoCompleteEntryHovered() {}
    onAutoCompleteEntryClearPreview() {}

    async autofillFields(elementId, profile) {
      let section = this.getSectionByElementId(elementId);
      // Asks for the OS password where the user turned that on for cards.
      if (section && (await section.prepareFillingProfile(profile))) {
        fill(section, profile, elementId);
      }
    }

    async clearForm(elementId) {
      let section = this.getSectionByElementId(elementId);
      if (section) {
        section.onCleared(elementId);
        clear(section);
      }
    }
  }
  return new EngineFormAutofillParent();
}

/**
 * AutoCompleteParent, which shows and drives Firefox's suggestions popup.
 *
 * @param {function(): object} getContext the frame the popup is for
 */
export function createPopupActor(getContext) {
  class EngineAutoCompleteParent extends lazy.AutoCompleteParent {
    get manager() {
      return getContext()?.currentWindowGlobal;
    }
    get browsingContext() {
      return getContext();
    }
    sendAsyncMessage(name) {
      // A click on a row. Firefox asks the content process, which owns the
      // field, to confirm; here the parent does.
      if (name == "AutoComplete:HandleEnter") {
        this.selectAutoCompleteEntry();
        this.closePopup();
      }
    }
    async sendQuery() {
      return undefined;
    }
  }
  return new EngineAutoCompleteParent();
}

export function parseAndClassifyFields(details) {
  return lazy.FormAutofillParent.parseAndClassifyFields(details);
}
