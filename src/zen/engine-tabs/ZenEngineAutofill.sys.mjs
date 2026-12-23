/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Zen's saved logins, generated passwords, addresses and cards in Blink tabs.
 *
 * A script in an isolated world of each frame (AutofillContent.js) describes
 * forms and reports focus, typing and submission. Everything that matters is
 * decided here, in the parent process, with Firefox's own code: which logins
 * an origin may use (LoginManagerParent), when to offer to save
 * (LoginManagerPrompter's doorhanger), which fields are what
 * (LoginFormState, FormAutofillHeuristics) and what the popup shows.
 *
 * Security (see HOST_PROTOCOL.md, "Passwords and autofill"):
 * - A frame's origin and its ancestors' come from the engine's browser
 *   process. The event's JSON comes from the page's renderer: treat it as the
 *   page's own words, and never use it to pick an origin.
 * - A secret is sent only to the frame, document and origin it was looked up
 *   for, and only after a click in the popup or where Firefox fills by
 *   itself. The host and the script drop it if the frame moved on.
 * - Private windows never report submitted values, so nothing is saved.
 * - Never log an event's JSON or a command.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AutofillDataTypes: "resource://gre/modules/shared/AutofillDataTypes.sys.mjs",
  CreditCard: "resource://gre/modules/CreditCard.sys.mjs",
  EngineFormMirror:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
  FormAutofill: "resource://autofill/FormAutofill.sys.mjs",
  FormAutofillUtils: "resource://gre/modules/shared/FormAutofillUtils.sys.mjs",
  Logic: "resource://gre/modules/LoginManager.shared.sys.mjs",
  LoginAutoCompleteResult: "resource://gre/modules/LoginAutoComplete.sys.mjs",
  LoginFormFactory: "resource://gre/modules/shared/LoginFormFactory.sys.mjs",
  LoginHelper: "resource://gre/modules/LoginHelper.sys.mjs",
  ProfileAutoCompleteResult:
    "resource://autofill/ProfileAutoCompleteResult.sys.mjs",
  createFormAutofillActor:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
  createLoginActor:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
  createPopupActor:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
  makeFrameContext:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
  parseAndClassifyFields:
    "resource:///modules/zen/enginetabs/ZenEngineAutofillForms.sys.mjs",
});

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "ignoreLocalIPAddress",
  "security.insecure_field_warning.ignore_local_ip_address",
  true
);

const { FORMS, FOCUS, BLUR, INPUT, SUBMIT, EDITED } =
  Ci.nsIZenEngineAutofillDelegate;

const MAX_FRAMES = 32;
const MAX_VALUE = 1024;
// The popup needs a real click or key in this tab just before.
const INPUT_WINDOW_MS = 1500;
// A click arrives right after the focus it caused.
const SAME_CLICK_MS = 500;

/** What is known about one document in one frame. */
class EngineFrame {
  mirror = null;
  recipes = [];
  captureOn = false;
  // Engine field ids.
  generated = new Set(); // filled with a generated password
  autofilled = new Set(); // filled from an address or a card
  typed = new Map(); // -> text the user typed (never of a password field)
  // Engine root ids.
  fills = new Map(); // -> the login filled there
  lastSent = new Map(); // -> the values last offered to be saved
  loginRoots = new Map(); // -> promise: does the site have something to offer
  usernameOnly = null; // submitted by a form with just a username

  constructor(controller, { frameId, documentId, origin, ancestors }) {
    this.frameId = frameId;
    this.documentId = documentId;
    this.origin = origin;
    this.ancestors = ancestors;
    let { browser } = controller;
    this.principal = Services.scriptSecurityManager.createContentPrincipal(
      Services.io.newURI(origin),
      {
        userContextId: browser.userContextId,
        privateBrowsingId: browser.isPrivate ? 1 : 0,
      }
    );
    this.context = lazy.makeFrameContext(browser, this.principal, name =>
      name == "LoginManager" ? this.loginActor : null
    );
    this.loginActor = lazy.createLoginActor({
      context: this.context,
      onMessage: (name, data) => controller.onLoginMessage(this, name, data),
    });
  }

  get isSameOriginWithTop() {
    return !this.ancestors.length || this.ancestors.at(-1) === this.origin;
  }

  /** InsecurePasswordUtils.isFormSecure, for a frame of an engine tab. */
  isFormSecure(action) {
    let principals = [this.origin, ...this.ancestors].map(principalFor);
    let safe = principals.every(p => p?.isOriginPotentiallyTrustworthy);
    if (!safe && lazy.ignoreLocalIPAddress) {
      safe = !!principals[0]?.isLocalIpAddress && !!principals.at(-1)?.isLocalIpAddress;
    }
    if (!safe || !/^http:/i.test(action ?? "")) {
      return safe;
    }
    let target = principalFor(action);
    return (
      !!target?.isOriginPotentiallyTrustworthy ||
      (!!principals[0]?.isLocalIpAddress && !!target?.isLocalIpAddress)
    );
  }

  setMirror(data) {
    let old = this.mirror;
    this.mirror = new lazy.EngineFormMirror(this.origin, data);
    old?.destroy();
    for (let id of this.generated) {
      let el = this.mirror.field(id);
      if (el) {
        this.mirror.loginState.generatedPasswordFields.add(el);
      }
    }
    for (let [id, text] of this.typed) {
      let el = this.mirror.field(id);
      if (el) {
        el.value = text;
      }
    }
  }
}

function principalFor(url) {
  try {
    return Services.scriptSecurityManager.createContentPrincipal(
      Services.io.newURI(url),
      {}
    );
  } catch {
    return null;
  }
}

/** One per <zen-engine-browser>, made with its first autofill event. */
export class ZenEngineAutofill {
  #frames = new Map(); // frameId -> EngineFrame, oldest first
  #popup = null;
  #popupContext = null;
  #session = null; // what the open popup (or running search) is for
  #searchSeq = 0;
  #focus = null; // { frame, field, time }
  #swallowKeyUp = new Set();

  constructor(browser) {
    this.browser = browser;
  }

  get #enabled() {
    return lazy.LoginHelper.enabled || this.#formAutofillAvailable;
  }

  get #formAutofillAvailable() {
    return lazy.FormAutofill.isAnyAutofillFeatureAvailable;
  }

  destroy() {
    this.closePopup();
    for (let frame of this.#frames.values()) {
      frame.mirror?.destroy();
    }
    this.#frames.clear();
    this.browser = null;
  }

  // Events
  // ------

  onEvent(kind, frameId, documentId, origin, ancestorOrigins, x, y, w, h, json) {
    if (!this.browser || !this.#enabled || !/^https?:\/\//.test(origin)) {
      return;
    }
    let data;
    try {
      data = JSON.parse(json);
    } catch {
      return;
    }
    if (!data || typeof data != "object") {
      return;
    }
    let frame = this.#frames.get(frameId);
    if (
      kind == FORMS &&
      (!frame || frame.documentId !== documentId || frame.origin !== origin)
    ) {
      this.#dropFrame(frameId);
      frame = new EngineFrame(this, {
        frameId,
        documentId,
        origin,
        ancestors: ancestorOrigins ? ancestorOrigins.split("\n") : [],
      });
      this.#frames.set(frameId, frame);
      if (this.#frames.size > MAX_FRAMES) {
        this.#dropFrame(this.#frames.keys().next().value);
      }
    }
    if (!frame || frame.documentId !== documentId || frame.origin !== origin) {
      return;
    }
    switch (kind) {
      case FORMS:
        this.#onForms(frame, data);
        break;
      case FOCUS:
        this.#onFocus(frame, data, { x, y, width: w, height: h });
        break;
      case BLUR:
        if (this.#session?.frame === frame) {
          this.closePopup();
        }
        if (data.reason != "scroll" && this.#focus?.frame === frame) {
          this.#focus = null;
        }
        break;
      case INPUT:
        this.#onInput(frame, data, { x, y, width: w, height: h });
        break;
      case SUBMIT:
        this.#onSubmit(frame, data);
        break;
      case EDITED:
        this.#onGeneratedEdited(frame, data);
        break;
    }
  }

  #dropFrame(frameId) {
    let frame = this.#frames.get(frameId);
    if (!frame) {
      return;
    }
    if (this.#session?.frame === frame) {
      this.closePopup();
    }
    this.#frames.delete(frameId);
    frame.mirror?.destroy();
  }

  /** Runs a command in the document `frame` stands for, or nowhere. */
  #send(frame, command) {
    if (this.#frames.get(frame.frameId) !== frame) {
      return;
    }
    try {
      this.browser.engineView
        ?.QueryInterface(Ci.nsIZenEngineSurface)
        .sendAutofillCommand(
          frame.frameId,
          frame.documentId,
          frame.origin,
          JSON.stringify(command)
        );
    } catch (e) {
      // Not the exception's text: it could quote the arguments.
      console.error("Blink autofill: the command wasn't sent", e.result);
    }
  }

  /** @param {Array<{i: number, v: string}>} fields */
  #fill(frame, fields, options = {}) {
    if (fields.length) {
      this.#send(frame, { op: "fill", fields, ...options });
    }
  }

  #onForms(frame, data) {
    // The popup's rows belong to the field, not to this description of it, so
    // it stays open.
    frame.setMirror(data);
    frame.loginRoots.clear();
    this.#updateCapture(frame);
    if (!lazy.LoginHelper.enabled) {
      return;
    }
    for (let rootId of frame.mirror.rootIds) {
      let offered = this.#lookUpAndAutofill(frame, frame.mirror, rootId).catch(
        e => {
          console.error("Blink autofill", e);
          return false;
        }
      );
      frame.loginRoots.set(rootId, offered);
    }
  }

  /** Submitted values leave the page only where something could save them. */
  #updateCapture(frame) {
    let on =
      !this.browser.isPrivate &&
      ((lazy.LoginHelper.enabled &&
        lazy.LoginHelper.storageEnabled &&
        Services.logins.getLoginSavingEnabled(frame.origin)) ||
        this.#formAutofillAvailable);
    if (on !== frame.captureOn) {
      frame.captureOn = on;
      this.#send(frame, { op: "capture", on });
    }
  }

  // Filling without a click (LoginManagerChild._fillForm)
  // -----------------------------------------------------

  #actionOrigin(mirror, rootId) {
    return lazy.LoginHelper.getLoginOrigin(mirror.actionOf(rootId), true);
  }

  /** @returns {Promise<boolean>} whether the username field gets a popup */
  async #lookUpAndAutofill(frame, mirror, rootId) {
    let { usernameField, newPasswordField } = mirror.loginFields(rootId, false);
    if (!usernameField && !newPasswordField) {
      return false;
    }
    let actionOrigin = this.#actionOrigin(mirror, rootId);
    // Never asks for the primary password: that waits for the user to go to a
    // field.
    let found = await frame.loginActor.sendLoginDataToChild(
      frame.origin,
      actionOrigin,
      { showPrimaryPassword: false }
    );
    if (frame.mirror !== mirror || !this.browser) {
      return false;
    }
    frame.recipes = found.recipes ?? [];
    let logins = lazy.LoginHelper.vanillaObjectsToLogins(found.logins);
    this.#autofillLogin(frame, mirror, rootId, actionOrigin, logins);
    return (
      !!logins.length ||
      (found.importable?.state === "import" && !!found.importable.browsers) ||
      !frame.isFormSecure(mirror.actionOf(rootId))
    );
  }

  #autofillLogin(frame, mirror, rootId, actionOrigin, logins) {
    if (
      !lazy.LoginHelper.autofillForms ||
      !logins.length ||
      // Cross-origin frames get logins only from a click.
      !frame.isSameOriginWithTop ||
      (!lazy.LoginHelper.insecureAutofill &&
        !frame.isFormSecure(mirror.actionOf(rootId)))
    ) {
      return;
    }
    let { usernameField, newPasswordField: passwordField } = mirror.loginFields(
      rootId,
      false,
      frame.recipes
    );
    let acName = passwordField?.getAutocompleteInfo()?.fieldName;
    if (
      (!usernameField && !passwordField) ||
      (passwordField &&
        (passwordField.disabled ||
          passwordField.readOnly ||
          passwordField.type != "password" ||
          mirror.hasValue(passwordField) ||
          acName == "new-password" ||
          (acName == "off" && !lazy.LoginHelper.autofillAutocompleteOff)))
    ) {
      return;
    }
    let match = { schemeUpgrades: lazy.LoginHelper.schemeUpgrades, acceptWildcardMatch: true };
    logins = logins.filter(
      login =>
        lazy.LoginHelper.isOriginMatching(login.formActionOrigin, actionOrigin, {
          ...match,
          acceptDifferentSubdomains: true,
        }) &&
        lazy.LoginHelper.isOriginMatching(login.origin, frame.origin, {
          ...match,
          acceptDifferentSubdomains: false,
        })
    );
    logins = lazy.LoginHelper.dedupeLogins(
      logins,
      ["username"],
      ["scheme", "timePasswordChanged"],
      frame.origin,
      actionOrigin
    ).filter(login => fits(login, usernameField, passwordField));
    let login;
    let present = usernameField?.value;
    if (
      usernameField &&
      (mirror.hasValue(usernameField) ||
        usernameField.disabled ||
        usernameField.readOnly)
    ) {
      let same = logins.filter(
        l => l.username.toLowerCase() == present.toLowerCase()
      );
      login = same.findLast(l => l.username == present) ?? same[0];
    } else if (logins.length == 1) {
      login = logins[0];
    } else {
      let fitting = logins.filter(l => !!l.username == !!usernameField);
      login = fitting.length == 1 ? fitting[0] : null;
    }
    if (login) {
      this.#fillLogin(frame, mirror, rootId, login, {
        usernameField,
        passwordField,
        auto: true,
      });
    }
  }

  #fillLogin(frame, mirror, rootId, login, { usernameField, passwordField, auto }) {
    let fields = [];
    if (
      usernameField &&
      login.username &&
      !usernameField.disabled &&
      !usernameField.readOnly
    ) {
      fields.push({ i: mirror.idOf(usernameField), v: login.username });
    }
    if (passwordField) {
      let id = mirror.idOf(passwordField);
      fields.push({ i: id, v: login.password, p: 1 });
      this.#forgetGenerated(frame, mirror, id);
    }
    if (usernameField) {
      frame.typed.set(mirror.idOf(usernameField), login.username);
      usernameField.value = login.username;
    }
    frame.fills.set(rootId, {
      guid: login.QueryInterface(Ci.nsILoginMetaInfo).guid,
    });
    this.#fill(frame, fields, auto ? { auto: 1 } : {});
  }

  #forgetGenerated(frame, mirror, id) {
    frame.generated.delete(id);
    let el = mirror.field(id);
    if (el) {
      mirror.loginState.generatedPasswordFields.delete(el);
    }
  }

  // The popup
  // ---------

  #onFocus(frame, data, rect) {
    let now = ChromeUtils.now();
    let last = this.#focus;
    let field = Number(data.field);
    let again = last?.frame === frame && last.field === field;
    if (data.click && again && now - last.time < SAME_CLICK_MS) {
      return; // the click that focused it
    }
    this.#focus = { frame, field, time: again ? last.time : now, rect };
    this.#search(frame, field, data, rect, data.click ? "click" : "focus");
  }

  #onInput(frame, data, rect) {
    let field = Number(data.field);
    let el = frame.mirror?.field(field);
    if (!el) {
      return;
    }
    frame.autofilled.delete(field);
    if (el.hasBeenTypePassword) {
      if (data.empty) {
        this.#forgetGenerated(frame, frame.mirror, field);
      }
    } else {
      let text = String(data.text ?? "").slice(0, MAX_VALUE);
      frame.typed.set(field, text);
      el.value = text;
    }
    this.#search(frame, field, data, rect, "input");
  }

  get #mayShowPopup() {
    let { browser } = this;
    let win = browser?.documentGlobal;
    return (
      !!win &&
      win.gBrowser?.selectedBrowser === browser &&
      ChromeUtils.now() - browser.lastUserInputTime < INPUT_WINDOW_MS
    );
  }

  /**
   * Finds what to suggest for a field and shows, updates or closes the popup.
   *
   * @param {EngineFrame} frame
   * @param {number} field
   * @param {object} state the event: { empty, text }
   * @param {object} rect the field, CSS px of the tab
   * @param {string} why "focus", "click" or "input"
   */
  async #search(frame, field, state, rect, why) {
    let seq = ++this.#searchSeq;
    let { mirror } = frame;
    let el = mirror?.field(field);
    if (!el || !this.#mayShowPopup || el.disabled || el.readOnly) {
      this.closePopup();
      return;
    }
    let session = { frame, field, rect, mirror, formActor: null };
    let results = null;
    try {
      let text = String(state.text ?? "").slice(0, MAX_VALUE);
      results =
        (await this.#loginResults(session, el, text, !state.empty, why)) ??
        (await this.#autofillResults(session, el, text));
    } catch (e) {
      console.error("Blink autofill: no suggestions", e);
    }
    if (seq !== this.#searchSeq || !this.browser) {
      return; // the user moved on
    }
    if (!results?.length || this.#frames.get(frame.frameId) !== frame) {
      this.closePopup();
      return;
    }
    this.#showPopup(session, results);
  }

  /** Rows of LoginAutoCompleteResult, or null if it isn't a login field. */
  async #loginResults(session, el, text, hasValue, why) {
    if (!lazy.LoginHelper.enabled || !HTMLInputElement.isInstance(el)) {
      return null;
    }
    let { frame, mirror } = session;
    let rootId = mirror.rootIdOf(el);
    let isPassword = el.hasBeenTypePassword;
    if (isPassword) {
      if (hasValue) {
        return [];
      }
    } else {
      let { usernameField } = mirror.loginFields(rootId, false, frame.recipes);
      if (usernameField !== el) {
        return null;
      }
      // As Firefox: a username field without logins is left to the address
      // book. With a primary password set, only a search can tell.
      if (
        Services.logins.isLoggedIn &&
        !(await frame.loginRoots.get(rootId))
      ) {
        return null;
      }
    }
    let searchStart = Services.telemetry.msSystemNow();
    let records = await frame.loginActor.doAutocompleteSearch(frame.origin, {
      actionOrigin: this.#actionOrigin(mirror, rootId),
      searchString: isPassword ? "" : text,
      previousResult: null,
      forcePasswordGeneration: false,
      hasBeenTypePassword: isPassword,
      inputType: el.type,
      isProbablyANewPasswordField: isPassword && isNewPasswordField(el),
      scenarioName: "",
      inputMaxLength: el.maxLength,
      isWebAuthn: false,
    });
    let logins = lazy.LoginHelper.vanillaObjectsToLogins(records.logins ?? []);
    session.generatedPassword = records.generatedPassword;
    let result = new lazy.LoginAutoCompleteResult(
      isPassword ? "" : text,
      logins,
      // Relay, passkeys and Smart Form Fill need a content process.
      [],
      frame.origin,
      {
        generatedPassword: records.generatedPassword,
        willAutoSaveGeneratedPassword:
          records.willAutoSaveGeneratedPassword && !this.browser.isPrivate,
        importable: records.importable,
        actor: frame.loginActor,
        isSecure: frame.isFormSecure(mirror.actionOf(rootId)),
        hasBeenTypePassword: isPassword,
        hostname: frame.principal.host,
        telemetryEventData: {
          acFieldName: el.getAutocompleteInfo()?.fieldName ?? "",
          hadPrevious: false,
          typeWasPassword: isPassword,
          fieldType: el.type,
          searchStartTimeMS: searchStart,
          stringLength: text.length,
        },
      }
    );
    let rows = rowsOf(result);
    // Only the footer: worth a popup if the user asked by clicking again.
    if (isPassword && why != "click" && rows.every(r => r.style == "loginsFooter")) {
      return [];
    }
    return rows;
  }

  /** Rows for an address or card field, or null. */
  async #autofillResults(session, el, text) {
    if (!this.#formAutofillAvailable) {
      return null;
    }
    let { frame, mirror } = session;
    let rootId = mirror.rootIdOf(el);
    let handler = mirror.autofillHandler(rootId);
    let detail = handler?.getFieldDetailByElement(el);
    if (!detail) {
      return null;
    }
    let actor = await this.#formActor(frame, mirror);
    let section = actor.getSectionByElementId(detail.elementId);
    let typeId = lazy.AutofillDataTypes.typeIdForFieldName(detail.fieldName);
    if (
      !section ||
      !typeId ||
      !lazy.FormAutofill.isAutofillTypeEnabled(typeId) ||
      (lazy.FormAutofill.suppressUnrecognizedAutocomplete &&
        lazy.FormAutofillUtils.hasUnrecognizedAutocomplete(
          el,
          el.getAutocompleteInfo()
        ))
    ) {
      return null;
    }
    let isInputAutofilled = frame.autofilled.has(session.field);
    let found = await actor.searchAutoCompleteEntries(
      isInputAutofilled ? "" : text,
      {
        fieldName: detail.fieldName,
        elementId: detail.elementId,
        inputType: el.type,
        scenarioName: "",
      }
    );
    if (!found?.records.length) {
      return null;
    }
    session.formActor = actor;
    let result = lazy.ProfileAutoCompleteResult.createResult(
      typeId,
      text,
      detail,
      found.allFieldNames,
      handler.getAdaptedProfiles(found.records),
      {
        isSecure: frame.isFormSecure(mirror.actionOf(rootId)),
        isInputAutofilled,
      }
    );
    return result.searchResult == Ci.nsIAutoCompleteResult.RESULT_SUCCESS
      ? rowsOf(result)
      : null;
  }

  /** Names and groups a document's address and card fields, once. */
  #formActor(frame, mirror) {
    mirror.formActorPromise ??= (async () => {
      let actor = lazy.createFormAutofillActor({
        context: lazy.makeFrameContext(
          this.browser,
          frame.principal,
          () => null
        ),
        fill: (section, profile, elementId) =>
          this.#fillProfile(frame, mirror, section, profile, elementId),
        clear: section => this.#clearProfile(frame, mirror, section),
      });
      await actor.receiveMessage({ name: "FormAutofill:InitStorage" });
      for (let rootId of mirror.rootIds) {
        let handler = mirror.autofillHandler(rootId);
        if (!handler?.fieldDetails.length) {
          continue;
        }
        await actor.runMLInference(handler.fieldDetails);
        let sections = lazy.parseAndClassifyFields(handler.fieldDetails);
        actor.sectionsByRootId.set(handler.rootElementId, sections);
        sections.forEach(section => section.onDetected());
      }
      return actor;
    })();
    return mirror.formActorPromise;
  }

  #showPopup(session, results) {
    let { browser } = this;
    let content = browser.contentRect;
    let { x, y, width, height } = session.rect;
    // The field must be in view, or the popup would float over nothing.
    if (
      x + width <= 0 ||
      y + height <= 0 ||
      x >= content.width ||
      y >= content.height
    ) {
      this.closePopup();
      return;
    }
    let open = this.#session;
    if (
      this.isPopupOpen &&
      open?.frame === session.frame &&
      open.field === session.field
    ) {
      this.#session = session;
      this.#updatePopupContext();
      this.#popup.invalidate(results);
      return;
    }
    this.closePopup();
    this.#session = session;
    this.#updatePopupContext();
    this.#popup ??= lazy.createPopupActor(() => this.#popupContext);
    let win = browser.documentGlobal;
    this.#popup.showPopupWithResults({
      rect: {
        left: content.left + win.mozInnerScreenX + x,
        top: content.top + win.mozInnerScreenY + y,
        width,
        height,
      },
      dir: "ltr",
      isDarkBackground: win.matchMedia("(prefers-color-scheme: dark)").matches,
      results,
      selectedIndex: -1,
      inputElementIdentifier: {
        browsingContextId: 0,
        id: `${session.frame.documentId}.${session.field}`,
      },
    });
    this.#popup.notifyListeners();
  }

  #updatePopupContext() {
    let session = this.#session;
    this.#popupContext = lazy.makeFrameContext(
      this.browser,
      session.frame.principal,
      name =>
        name == "LoginManager" ? session.frame.loginActor
        : name == "FormAutofill" ? session.formActor
        : null
    );
  }

  get isPopupOpen() {
    return !!this.#popup?.openedPopup;
  }

  closePopup() {
    this.#searchSeq++;
    if (this.isPopupOpen) {
      this.#popup.closePopup();
    }
  }

  /**
   * Keys the open popup takes, as in Firefox.
   *
   * @returns {boolean} true if the page must not see the key
   */
  handleKey(event) {
    if (event.type == "keyup") {
      return this.#swallowKeyUp.delete(event.code);
    }
    if (!this.isPopupOpen || event.ctrlKey || event.altKey || event.metaKey) {
      return false;
    }
    let popup = this.#popup.openedPopup;
    let taken = true;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        popup.selectBy(event.key == "ArrowUp", false);
        break;
      case "PageDown":
      case "PageUp":
        popup.selectBy(event.key == "PageUp", true);
        break;
      case "Escape":
        this.closePopup();
        break;
      case "Enter":
      case "Tab": {
        let row = popup.selectedIndex;
        if (row < 0) {
          this.closePopup();
          return false;
        }
        taken = event.key == "Enter";
        // Rows of a card are off for a moment, against clickjacking.
        if (!popup.richlistbox?.getItemAtIndex?.(row)?.disabled) {
          this.#popup.selectAutoCompleteEntry();
          this.closePopup();
        }
        break;
      }
      default:
        return false;
    }
    if (taken) {
      this.#swallowKeyUp.add(event.code);
    }
    return taken;
  }

  // Choosing a row
  // --------------

  /** What LoginManagerParent would send to the content process. */
  onLoginMessage(frame, name, data) {
    let session = this.#session?.frame === frame ? this.#session : null;
    switch (name) {
      case "PasswordManager:OnFieldAutoComplete":
        if (session) {
          this.#onLoginChosen(session, data);
        }
        break;
      case "PasswordManager:FillGeneratedPassword":
        if (session?.generatedPassword) {
          this.#onGeneratedChosen(session);
        }
        break;
      case "PasswordManager:repopulateAutocompletePopup":
        if (session && this.#focus?.frame === frame) {
          this.browser.noteUserInput();
          this.#search(
            frame,
            session.field,
            { empty: 1, text: "" },
            session.rect,
            "click"
          );
        }
        break;
      case "PasswordManager:decreaseSuggestImportCount":
        frame.loginActor.decreaseSuggestImportCount(data);
        break;
    }
  }

  #onLoginChosen({ frame, field }, vanillaLogin) {
    // The rows were made in this process from logins of frame.origin.
    let [login] = lazy.LoginHelper.vanillaObjectsToLogins([vanillaLogin]);
    let { mirror } = frame;
    let el = mirror.field(field);
    if (!login || !el) {
      return;
    }
    let rootId = mirror.rootIdOf(el);
    if (el.hasBeenTypePassword) {
      this.#fillLogin(frame, mirror, rootId, login, { passwordField: el });
      return;
    }
    let { newPasswordField } = mirror.loginFields(rootId, false, frame.recipes);
    let usable =
      newPasswordField &&
      !newPasswordField.disabled &&
      !newPasswordField.readOnly &&
      fits(login, null, newPasswordField);
    this.#fillLogin(frame, mirror, rootId, login, {
      usernameField: el,
      passwordField: usable ? newPasswordField : null,
    });
  }

  #onGeneratedChosen({ frame, field, generatedPassword }) {
    let { mirror } = frame;
    let el = mirror.field(field);
    if (!el?.hasBeenTypePassword) {
      return;
    }
    let fields = [{ i: field, v: generatedPassword, p: 1 }];
    frame.generated.add(field);
    let confirm = null;
    try {
      confirm = lazy.Logic.findConfirmationField(el, lazy.LoginFormFactory);
    } catch {}
    if (confirm && mirror.idOf(confirm) && !mirror.hasValue(confirm)) {
      fields.push({ i: mirror.idOf(confirm), v: generatedPassword, p: 1, e: 1 });
      frame.generated.add(mirror.idOf(confirm));
    }
    for (let id of frame.generated) {
      let input = mirror.field(id);
      if (input) {
        mirror.loginState.generatedPasswordFields.add(input);
      }
    }
    this.#fill(frame, fields, { isGenerated: 1 });
    if (!this.browser.isPrivate) {
      el.value = generatedPassword;
      this.#offerGenerated(frame, mirror, field);
    }
  }

  #fillProfile(frame, mirror, section, profile, focusedElementId) {
    let handler = this.#handlerOf(mirror, focusedElementId);
    if (!handler) {
      return;
    }
    let focused = null;
    let fields = [];
    handler.getAdaptedProfiles([profile]);
    for (let { elementId } of section.getAutofillFields()) {
      let detail = handler.getFieldDetailByElementId(elementId);
      let el = detail?.element;
      if (!el || el.disabled || el.readOnly) {
        continue;
      }
      let isSelect = HTMLSelectElement.isInstance(el);
      let value = isSelect
        ? handler.matchSelectOptions(detail, profile)?.value
        : handler.getFilledValueFromProfile(detail, profile);
      if (!value) {
        continue;
      }
      let entry = { i: mirror.idOf(el), v: String(value) };
      if (elementId == focusedElementId) {
        focused = entry;
      } else {
        // Keeps what the user typed, unless autofill put it there.
        if (!isSelect && !frame.autofilled.has(entry.i)) {
          entry.e = 1;
        }
        fields.push(entry);
      }
    }
    if (focused) {
      fields.push(focused);
    }
    for (let { i } of fields) {
      frame.autofilled.add(i);
    }
    this.#fill(frame, fields);
  }

  #clearProfile(frame, mirror, section) {
    let fields = [];
    for (let { element } of section.fieldDetails) {
      let i = element && mirror.idOf(element);
      if (i && frame.autofilled.delete(i)) {
        fields.push({ i, v: HTMLSelectElement.isInstance(element) ? element.options[0]?.value ?? "" : "" });
      }
    }
    this.#fill(frame, fields);
  }

  #handlerOf(mirror, elementId) {
    for (let rootId of mirror.rootIds) {
      let handler = mirror.autofillHandler(rootId);
      if (handler?.getFieldDetailByElementId(elementId)) {
        return handler;
      }
    }
    return null;
  }

  // Saving
  // ------

  /**
   * Puts reported values into the mirror while `callback` looks at it.
   * Synchronous, and the values are gone afterwards.
   */
  #withValues(frame, mirror, values, callback) {
    let set = [];
    for (let [id, value] of Object.entries(values ?? {})) {
      let el = mirror.field(id);
      if (el && typeof value?.v == "string") {
        set.push([el, el.value]);
        el.value = value.v.slice(0, MAX_VALUE);
        if (frame.autofilled.has(Number(id))) {
          el.autofillState = "autofill";
        }
      }
    }
    try {
      return callback();
    } finally {
      for (let [el, old] of set) {
        el.value = old;
      }
    }
  }

  #onSubmit(frame, data) {
    // The host drops this kind for private views too.
    if (this.browser.isPrivate || !frame.captureOn) {
      return;
    }
    let { mirror } = frame;
    let rootId = Number(data.form);
    if (mirror?.actionOf(rootId) == null) {
      return;
    }
    let modified = Object.values(data.values ?? {}).some(value => value?.m);
    let { login, profile } = this.#withValues(frame, mirror, data.values, () => ({
      login: modified && this.#collectLogin(frame, mirror, rootId, { isSubmission: true }),
      profile: modified && this.#collectProfile(mirror, rootId),
    }));
    if (login) {
      Services.obs.notifyObservers(
        null,
        "passwordmgr-form-submission-detected",
        frame.origin
      );
      frame.loginActor
        .showDoorhanger(this.browser, frame.origin, login)
        .catch(e => console.error("Blink autofill: saving failed", e.name));
    }
    if (profile) {
      this.#formActor(frame, mirror)
        .then(actor => actor.onFormSubmit(profile.rootElementId, profile.data))
        .catch(e => console.error("Blink autofill: saving failed", e.name));
    }
  }

  /** LoginManagerChild._maybeSendFormInteractionMessage, for a mirror. */
  #collectLogin(frame, mirror, rootId, { isSubmission, target = null }) {
    if (!lazy.LoginHelper.enabled) {
      return null;
    }
    let { usernameField, newPasswordField, oldPasswordField, confirmPasswordField } =
      mirror.loginFields(rootId, true, frame.recipes);
    if (
      target &&
      ![newPasswordField, oldPasswordField, confirmPasswordField].includes(target)
    ) {
      newPasswordField = target;
    }
    let read = el => (el ? { name: el.name, value: el.value } : null);
    let username = read(usernameField);
    if (!newPasswordField) {
      if (isSubmission && username) {
        frame.usernameOnly = username;
      }
      return null;
    }
    if (isSubmission && /^\*+$|^\u2022+$|^\.+$/.test(newPasswordField.value)) {
      return null; // masked
    }
    username ??= frame.usernameOnly;
    if (username && /\.{3,}|\*{3,}|\u2022{3,}/.test(username.value)) {
      username = null;
    }
    let root = mirror.loginForm(rootId).rootElement;
    if (
      !lazy.LoginHelper.storeWhenAutocompleteOff &&
      [mirror.isForm(rootId) ? root : null, usernameField, newPasswordField, oldPasswordField].some(
        el => el?.autocomplete == "off"
      )
    ) {
      return null;
    }
    let password = newPasswordField.value;
    let dismissedPrompt =
      !isSubmission ||
      (lazy.CreditCard.isValidNumber(username?.value) &&
        /^[0-9]{3}$/.test(password.trim())) ||
      (lazy.CreditCard.isValidNumber(password) &&
        newPasswordField.getAutocompleteInfo()?.fieldName == "cc-number");
    let sent = JSON.stringify([username?.value, password, dismissedPrompt]);
    if (frame.lastSent.get(rootId) === sent) {
      return null;
    }
    frame.lastSent.set(rootId, sent);
    return {
      formActionOrigin: this.#actionOrigin(mirror, rootId),
      autoFilledLoginGuid: frame.fills.get(rootId)?.guid,
      usernameField: username,
      newPasswordField: read(newPasswordField),
      oldPasswordField: read(oldPasswordField),
      dismissedPrompt,
      triggeredByFillingGenerated: !isSubmission,
    };
  }

  #collectProfile(mirror, rootId) {
    if (!this.#formAutofillAvailable) {
      return null;
    }
    let handler = mirror.autofillHandler(rootId);
    let interesting = handler?.fieldDetails.some(
      d => lazy.AutofillDataTypes.typeIdForFieldName(d.fieldName) != null
    );
    return interesting
      ? {
          rootElementId: handler.rootElementId,
          data: handler.collectFormFilledData(),
        }
      : null;
  }

  /** A generated password was filled in: Firefox saves it right away. */
  #offerGenerated(frame, mirror, field) {
    let target = mirror.field(field);
    let login = this.#collectLogin(frame, mirror, mirror.rootIdOf(target), {
      isSubmission: false,
      target,
    });
    target.value = "";
    if (login) {
      frame.loginActor
        ._onPasswordEditedOrGenerated(this.browser, frame.origin, login)
        .catch(e => console.error("Blink autofill: saving failed", e.name));
    }
  }

  #onGeneratedEdited(frame, data) {
    let field = Number(data.field);
    if (
      this.browser.isPrivate ||
      !frame.captureOn ||
      !frame.generated.has(field) ||
      !frame.mirror?.field(field)
    ) {
      return;
    }
    let { mirror } = frame;
    let login = this.#withValues(frame, mirror, data.values, () =>
      this.#collectLogin(frame, mirror, mirror.rootIdOf(mirror.field(field)), {
        isSubmission: false,
        target: mirror.field(field),
      })
    );
    if (login) {
      frame.loginActor
        ._onPasswordEditedOrGenerated(this.browser, frame.origin, login)
        .catch(e => console.error("Blink autofill: saving failed", e.name));
    }
  }
}

function fits(login, usernameField, passwordField) {
  let ok = (el, value) => !(el?.maxLength >= 0) || value.length <= el.maxLength;
  return ok(usernameField, login.username) && ok(passwordField, login.password);
}

function isNewPasswordField(el) {
  try {
    return lazy.Logic.isProbablyANewPasswordField(el);
  } catch {
    // The model looks at layout, which a mirror doesn't have.
    return el.getAutocompleteInfo()?.fieldName === "new-password";
  }
}

/** An nsIAutoCompleteResult as AutoCompleteChild would send it. */
function rowsOf(result) {
  return Array.from({ length: result.matchCount }, (_, i) => ({
    value: result.getValueAt(i),
    label: result.getLabelAt(i),
    comment: result.getCommentAt(i),
    style: result.getStyleAt(i),
    image: result.getImageAt(i),
  }));
}
