/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { UrlbarProvider } from "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs";
import { UrlbarShared } from "chrome://browser/content/urlbar/UrlbarShared.mjs";
import { labelFor } from "resource:///modules/ZenUBGlobalActions.sys.mjs";
import {
  actionViewTemplate,
  actionViewUpdate,
  makeActionResult,
} from "resource:///modules/ZenUBActionsProvider.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  ZenSettings: "resource:///modules/zen/settings/ZenSettings.sys.mjs",
  ZenSettingsIndex: "resource:///modules/zen/settings/ZenSettingsIndex.sys.mjs",
});

/** Finds settings, in the search mode that "@settings" starts. */
export class ZenUrlbarProviderSettings extends UrlbarProvider {
  get name() {
    return "ZenUrlbarProviderSettings";
  }

  /**
   * @returns {Values<typeof UrlbarShared.PROVIDER_TYPE>}
   */
  get type() {
    return UrlbarShared.PROVIDER_TYPE.PROFILE;
  }

  /**
   * @param {UrlbarQueryContext} queryContext
   */
  async isActive(queryContext) {
    return (
      queryContext.searchMode?.source == UrlbarShared.RESULT_SOURCE.SETTINGS
    );
  }

  /**
   * @param {UrlbarQueryContext} queryContext
   * @param {Function} addCallback
   * @param {UrlbarParentController} [controller]
   */
  async startQuery(queryContext, addCallback, controller) {
    const instance = this.queryInstance;
    const window =
      controller?.browserWindow ?? lazy.BrowserWindowTracker.getTopWindow();
    const query = queryContext.trimmedSearchString;
    const entries = await (query
      ? lazy.ZenSettingsIndex.search(query)
      : lazy.ZenSettingsIndex.getPanes());
    if (instance != this.queryInstance) {
      return;
    }
    entries.forEach((entry, index) => {
      const { place, pane, id, target, icon, label, paneLabel } = entry;
      addCallback(
        this,
        makeActionResult(
          window,
          {
            label,
            icon,
            extraPayload: {
              setting: { place, pane, id, target },
              prettyName: id ? paneLabel : labelFor(`zen-settings-in-${place}`),
            },
          },
          {
            query: label,
            source: UrlbarShared.RESULT_SOURCE.SETTINGS,
            suggestedIndex: 1 + index,
          }
        )
      );
    });
  }

  getPriority() {
    return 0;
  }

  getViewUpdate(result) {
    return actionViewUpdate(result);
  }

  getViewTemplate() {
    return actionViewTemplate();
  }

  onEngagement(_queryContext, controller, details) {
    controller.browserWindow.gBrowser.selectedBrowser.focus();
    lazy.ZenSettings.openEntry(details.result.payload.setting);
  }
}
