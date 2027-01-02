/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The settings of about:preferences that the search of the settings finds.
 * The page is built by its own scripts while it loads, so this can't be read
 * from a file. tests/settings/browser_settings_index.js compares it with the
 * real page.
 *
 * Not here: what Zen's own window has too, what Zen hides or replaces (Home,
 * updates, the list of search engines), what only some computers have, and
 * names that say nothing by themselves, such as "Manage exceptions".
 */

/** Where the texts below are. */
export const FIREFOX_L10N_FILES = [
  "branding/brand.ftl",
  "toolkit/branding/brandings.ftl",
  "browser/preferences/preferences.ftl",
  "browser/preferences/zen-preferences.ftl",
  "browser/genai.ftl",
];

const PREFERENCES_SKIN = "chrome://browser/skin/preferences";

/**
 * @typedef {object} FirefoxPane
 * @property {string} pane What openPreferences() calls it.
 * @property {string} l10nId Its title.
 * @property {string} icon
 * @property {string[]} ids The Fluent ids of the settings on it.
 */

/** @type {FirefoxPane[]} */
export const FIREFOX_PANES = [
  {
    pane: "paneSync",
    l10nId: "account-sync-section",
    icon: "chrome://browser/skin/fxa/avatar-empty.svg",
    ids: ["preferences-data-migration-group"],
  },
  {
    pane: "paneSearch",
    l10nId: "search-section",
    icon: `${PREFERENCES_SKIN}/category-search.svg`,
    ids: [
      "search-show-suggestions-above-history-option-2",
      "addressbar-header-1",
      "addressbar-locbar-history-option",
      "addressbar-locbar-bookmarks-option",
      "addressbar-locbar-clipboard-option",
      "addressbar-locbar-openpage-option",
      "addressbar-locbar-shortcuts-option",
      "addressbar-locbar-showrecentsearches-option-2",
      "addressbar-locbar-engines-option-1",
      "addressbar-skip-result-menu-on-tab",
    ],
  },
  {
    pane: "panePrivacy",
    l10nId: "pane-privacy-section",
    icon: `${PREFERENCES_SKIN}/category-privacy-security.svg`,
    ids: [
      "preferences-etp-status-header",
      "preferences-etp-status-protections-dashboard-link",
      "sitedata-heading",
      "sitedata-clear2",
      "sitedata-settings3",
      "sitedata-delete-on-close2",
      "history-section-header",
      "history-remember-option-all2",
      "history-remember-option-custom2",
      "history-remember-option-never2",
      "global-privacy-control-description",
      "preferences-privacy-relay-available",
      "dns-over-https-group2",
    ],
  },
  {
    pane: "paneEtp",
    l10nId: "preferences-etp-header",
    icon: `${PREFERENCES_SKIN}/category-privacy-security.svg`,
    ids: ["preferences-etp-customize-button"],
  },
  {
    pane: "paneEtpCustomize",
    l10nId: "preferences-etp-customize-header",
    icon: `${PREFERENCES_SKIN}/category-privacy-security.svg`,
    ids: [
      "preferences-etp-custom-cookies-enabled",
      "preferences-etp-custom-tracking-protection-enabled",
      "preferences-etp-custom-crypto-mining-protection-enabled",
      "preferences-etp-custom-known-fingerprinting-protection-enabled",
      "preferences-etp-custom-suspect-fingerprinting-protection-enabled",
    ],
  },
  {
    pane: "paneHistory",
    l10nId: "history-header2",
    icon: `${PREFERENCES_SKIN}/category-privacy-security.svg`,
    ids: [
      "history-private-browsing-permanent",
      "history-remember-browser-option",
      "history-remember-search-option",
      "history-clear-on-close-option",
    ],
  },
  {
    pane: "paneConnectionSecurity",
    l10nId: "preferences-connection-header",
    icon: `${PREFERENCES_SKIN}/category-privacy-security.svg`,
    ids: [
      "httpsonly-group",
      "network-proxy-group2",
      "network-proxy-connection-settings2",
      "browsing-protection-group2",
      "security-enable-safe-browsing",
      "security-block-downloads",
      "security-block-uncommon-software",
      "certs-description3",
      "certs-view2",
      "certs-devices2",
    ],
  },
  {
    pane: "panePasswordsAutofill",
    l10nId: "preferences-passwords-autofill-header",
    icon: "chrome://browser/skin/login.svg",
    ids: [
      "forms-ask-to-save-passwords",
      "forms-manage-password-exceptions",
      "forms-fill-usernames-and-passwords-2",
      "forms-suggest-passwords",
      "forms-saved-passwords-2",
      "forms-primary-pw-use-2",
      "forms-breach-alerts",
      "autofill-payment-methods-checkbox-message-2",
      "autofill-payment-methods-manage-payments-button",
      "autofill-addresses-checkbox-message",
      "autofill-addresses-manage-addresses-button",
    ],
  },
  {
    pane: "panePermissionsData",
    l10nId: "permissions-data-section",
    icon: "chrome://browser/skin/permissions.svg",
    ids: [
      "permissions-location2",
      "permissions-camera2",
      "permissions-localhost2",
      "permissions-local-network2",
      "permissions-microphone2",
      "permissions-speaker2",
      "permissions-notification2",
      "permissions-autoplay2",
      "permissions-xr2",
      "permissions-block-popups2",
      "permissions-addon-install-warning3",
      "permissions-addon-exceptions2",
      "permissions-allow-app-links",
    ],
  },
  {
    pane: "paneAppearance",
    l10nId: "preferences-appearance-header",
    icon: "chrome://global/skin/icons/eye.svg",
    ids: ["appearance-group2"],
  },
  {
    pane: "paneAccessibility",
    l10nId: "preferences-accessibility-header",
    icon: `${PREFERENCES_SKIN}/category-accessibility.svg`,
    ids: [
      "preferences-default-zoom-label",
      "preferences-zoom-text-only",
      "preferences-fonts-header2",
      "preferences-fonts-family",
      "preferences-fonts-size",
      "preferences-contrast-control-group",
      "preferences-colors-manage-button2",
      "browsing-media-control",
      "browsing-always-underline-links",
    ],
  },
  {
    pane: "paneDownloads",
    l10nId: "pane-downloads3",
    icon: "chrome://browser/skin/downloads/downloads.svg",
    ids: [
      "download-private-browsing-delete2",
      "applications-setting2",
      "applications-setting-new-file-types",
    ],
  },
  {
    pane: "paneTabsBrowsing",
    l10nId: "tabs-browsing-section",
    icon: "chrome://global/skin/icons/cursor-arrow.svg",
    ids: [
      "home-default-browser-title",
      "browser-containers-enabled-2",
      "link-preview-settings-enable",
      "link-preview-settings-key-points",
      "link-preview-settings-long-press",
      "browsing-cfr-recommendations",
      "browsing-cfr-features",
    ],
  },
  {
    pane: "paneContainers",
    l10nId: "containers-section-header2",
    icon: "chrome://global/skin/icons/cursor-arrow.svg",
    ids: ["containers-new-tab-check3", "containers-external-links-check"],
  },
  {
    pane: "paneLanguages",
    l10nId: "preferences-languages-header3",
    icon: "chrome://browser/skin/translations.svg",
    ids: ["browser-language-heading", "browser-language-preferred-label"],
  },
  {
    pane: "paneTranslations",
    l10nId: "settings-translations-subpage-header",
    icon: "chrome://browser/skin/translations.svg",
    ids: [
      "settings-translations-subpage-always-translate-header",
      "settings-translations-subpage-never-translate-header",
      "settings-translations-subpage-never-translate-sites-header",
      "settings-translations-subpage-download-languages-header",
    ],
  },
  {
    pane: "paneZenMarketplace",
    l10nId: "pane-zen-marketplace-title",
    icon: "chrome://browser/skin/zen-icons/paintbrush.svg",
    ids: [],
  },
];
