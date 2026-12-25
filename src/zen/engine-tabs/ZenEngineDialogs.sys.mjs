/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * alert(), confirm(), prompt() and "Leave page?" of engine tabs, in
 * Firefox's own tab-modal dialog (commonDialog in the tab's TabDialogBox).
 * What PromptParent does around it needs a browsingContext, so the few parts
 * that matter are repeated here: the background-tab checkbox, and letting
 * the user stop a page that keeps opening dialogs.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PromptParent: "resource:///actors/PromptParent.sys.mjs",
  PromptUtils: "resource://gre/modules/PromptUtils.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});
ChromeUtils.defineLazyGetter(lazy, "domStrings", () =>
  Services.strings.createBundle("chrome://global/locale/dom/dom.properties")
);
ChromeUtils.defineLazyGetter(lazy, "dialogStrings", () =>
  Services.strings.createBundle(
    "chrome://global/locale/commonDialogs.properties"
  )
);

const COMMON_DIALOG = "chrome://global/content/commonDialog.xhtml";

// As in BrowsingContextGroup::DialogsAreBeingAbused.
const TIME_LIMIT_PREF = "dom.successive_dialog_time_limit";
const DEFAULT_TIME_LIMIT = 3;

// How long a page may take to say whether it lets go of a closing tab. A hung
// page must not keep its tab open.
const CLOSE_CHECK_TIMEOUT_MS = 2000;

// The dialog box listens for navigations to close its dialogs, which needs a
// browsingContext. The engine reports dropped dialogs itself (requestClosed).
const NO_WEB_PROGRESS = {
  addProgressListener() {},
  removeProgressListener() {},
};

/** The principal of the frame that asked. */
export function principalForURL(browser, url) {
  let attrs = {
    userContextId: browser.userContextId,
    privateBrowsingId: browser.isPrivate ? 1 : 0,
  };
  try {
    let uri = Services.io.newURI(url);
    if (uri.schemeIs("http") || uri.schemeIs("https")) {
      return Services.scriptSecurityManager.createContentPrincipal(uri, attrs);
    }
  } catch {}
  return Services.scriptSecurityManager.createNullPrincipal(attrs);
}

export const gZenEngineDialogs = {
  /** browser -> Map(request id -> SubDialog) */
  _open: new WeakMap(),
  /** browser -> {page, lastClosed, blocked}, for dialog spam */
  _abuse: new WeakMap(),
  /** closeCheck id -> {browser, resolve, timer} */
  _checks: new Map(),
  _nextCheck: 1,

  /**
   * Shows Firefox's common dialog over the tab.
   *
   * @param {Element} browser
   * @param {object} args as for commonDialog.xhtml; gets the answers
   * @param {number} [id] the request, so that requestClosed can hide it
   * @returns {Promise<object>} args
   */
  async openTabDialog(browser, args, id) {
    let win = browser.documentGlobal;
    args = {
      ok: false,
      checked: false,
      value: "",
      buttonNumClicked: 1,
      ...args,
      promptAborted: false,
      openedWithTabDialog: true,
      modalType: Services.prompt.MODAL_TYPE_CONTENT,
    };
    // Switches to the tab if the user allowed that for the site (or for
    // "Leave page?"), else marks it as wanting attention.
    lazy.PromptUtils.fireDialogEvent(win, "DOMWillOpenModalDialog", browser, {
      inPermitUnload: !!args.inPermitUnload,
      promptPrincipal: args.promptPrincipal,
      tabPrompt: true,
    });
    let box = win.gBrowser.getTabDialogBox(browser);
    let abuseLabel = args.checkLabel;
    if (box._allowTabFocusByPromptPrincipal && !abuseLabel) {
      lazy.PromptParent.prototype.addTabSwitchCheckboxToArgs(box, args);
    }
    let bag = lazy.PromptUtils.objectToPropBag(args);
    let { dialog, closedPromise } = box.open(
      COMMON_DIALOG,
      {
        features: "resizable=no",
        modalType: args.modalType,
        allowFocusCheckbox: !!args.allowFocusCheckbox,
        webProgress: NO_WEB_PROGRESS,
      },
      bag
    );
    let open = this._open.get(browser);
    if (!open) {
      this._open.set(browser, (open = new Map()));
    }
    let key = id || dialog;
    open.set(key, dialog);
    try {
      await closedPromise;
    } finally {
      open.delete(key);
      lazy.PromptUtils.fireDialogEvent(win, "DOMModalDialogClosed", browser);
    }
    lazy.PromptUtils.propBagToObject(bag, args);
    // The dialog had the focus; give it back to the page.
    if (
      !win.closed &&
      win.gBrowser.selectedBrowser === browser &&
      [null, win.document.body, win.document.documentElement].includes(
        win.document.activeElement
      )
    ) {
      browser.focus();
    }
    return args;
  },

  _abuseState(browser) {
    let page = browser.documentURI;
    let state = this._abuse.get(browser);
    if (state?.page !== page) {
      state = { page, lastClosed: -Infinity, blocked: false };
      this._abuse.set(browser, state);
    }
    return state;
  },

  async jsDialog(browser, { id, kind, url, text, value }) {
    let abuse = this._abuseState(browser);
    if (abuse.blocked) {
      lazy.gZenEngineUI.refuse(browser, id);
      return;
    }
    let promptPrincipal = principalForURL(browser, url);
    let args = { promptType: kind, title: "", text, value, promptPrincipal };
    let limit =
      Services.prefs.getIntPref(TIME_LIMIT_PREF, DEFAULT_TIME_LIMIT) * 1000;
    let offerBlock = ChromeUtils.now() - abuse.lastClosed < limit;
    if (offerBlock) {
      args.promptType = { alert: "alertCheck", confirm: "confirmCheck" }[kind] || kind;
      let host;
      try {
        host = promptPrincipal.URI.displayHostPort;
      } catch {}
      args.checkLabel = host
        ? lazy.dialogStrings.formatStringFromName(
            "ScriptDialogLabelContentPrincipal",
            [host]
          )
        : lazy.dialogStrings.GetStringFromName("ScriptDialogLabelNullPrincipal");
    }
    args = await this.openTabDialog(browser, args, id);
    abuse.lastClosed = ChromeUtils.now();
    if (offerBlock && args.checked) {
      abuse.blocked = true;
    }
    lazy.gZenEngineUI.reply(browser, id, {
      ok: args.ok || kind === "alert",
      value: args.value || "",
    });
  },

  async beforeUnload(browser, { id, closing }) {
    if (
      Services.prefs.getBoolPref("dom.disable_beforeunload", false)
    ) {
      lazy.gZenEngineUI.reply(browser, id, { ok: true });
      return;
    }
    // The user is being asked, so the page isn't hung.
    for (let check of this._checks.values()) {
      if (closing && check.browser === browser) {
        lazy.clearTimeout(check.timer);
      }
    }
    let string = name => lazy.domStrings.GetStringFromName(name);
    let args = await this.openTabDialog(
      browser,
      {
        promptType: "confirmEx",
        title: string("OnBeforeUnloadTitle"),
        useTitle: true,
        text: string("OnBeforeUnloadMessage2"),
        button0Label: string("OnBeforeUnloadLeaveButton"),
        button1Label: string("OnBeforeUnloadStayButton"),
        inPermitUnload: true,
      },
      id
    );
    let ok = args.buttonNumClicked === 0;
    lazy.gZenEngineUI.reply(browser, id, { ok });
    // The page's last word comes from the engine, which may hang after the
    // question. The user's own answer counts then.
    if (closing) {
      for (let [checkId, check] of this._checks) {
        if (check.browser === browser) {
          this._startTimer(checkId, check, ok);
        }
      }
    }
  },

  /** @returns {Promise<boolean>} whether the tab may close */
  checkUnload(browser, prompt) {
    let checkId = this._nextCheck++;
    return new Promise(resolve => {
      let check = { browser, resolve };
      this._checks.set(checkId, check);
      this._startTimer(checkId, check, true);
      if (!browser.sendUIMessage("closeCheck", { checkId, prompt })) {
        this._endCheck(checkId, true);
      }
    });
  },

  _startTimer(checkId, check, permit) {
    lazy.clearTimeout(check.timer);
    check.timer = lazy.setTimeout(
      () => this._endCheck(checkId, permit),
      CLOSE_CHECK_TIMEOUT_MS
    );
  },

  _endCheck(checkId, permit) {
    let check = this._checks.get(checkId);
    if (check) {
      this._checks.delete(checkId);
      lazy.clearTimeout(check.timer);
      check.resolve(permit);
    }
  },

  closeChecked(browser, { checkId, permit }) {
    this._endCheck(checkId, permit);
  },

  requestClosed(browser, id) {
    this._open.get(browser)?.get(id)?.abort();
  },

  viewGone(browser) {
    for (let dialog of [...(this._open.get(browser)?.values() || [])]) {
      dialog.abort();
    }
    for (let [checkId, check] of [...this._checks]) {
      if (check.browser === browser) {
        this._endCheck(checkId, true);
      }
    }
  },
};
