# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## Page context menu of tabs that run in another engine (Blink)

zen-engine-context-back =
    .label = Back
    .accesskey = B
zen-engine-context-forward =
    .label = Forward
    .accesskey = F
zen-engine-context-reload =
    .label = Reload
    .accesskey = R
zen-engine-context-open-link =
    .label = Open Link in New Tab
    .accesskey = T
zen-engine-context-open-link-gecko =
    .label = Open Link in New Firefox Tab
    .accesskey = G
zen-engine-context-copy-link =
    .label = Copy Link
    .accesskey = L
zen-engine-context-open-image =
    .label = Open Image in New Tab
    .accesskey = I
zen-engine-context-copy-image-link =
    .label = Copy Image Link
    .accesskey = o
zen-engine-context-no-suggestions =
    .label = No Spelling Suggestions
zen-engine-context-add-to-dictionary =
    .label = Add to Dictionary
    .accesskey = d
zen-engine-context-undo =
    .label = Undo
    .accesskey = U
zen-engine-context-redo =
    .label = Redo
    .accesskey = e
zen-engine-context-cut =
    .label = Cut
    .accesskey = t
zen-engine-context-copy =
    .label = Copy
    .accesskey = C
zen-engine-context-paste =
    .label = Paste
    .accesskey = P
zen-engine-context-delete =
    .label = Delete
    .accesskey = D
zen-engine-context-select-all =
    .label = Select All
    .accesskey = A
zen-engine-context-site-search =
    .label = Add Search for This Site…
    .accesskey = h
zen-engine-context-site-search-edit =
    .label = Edit Search for This Site…
    .accesskey = h
zen-engine-context-search =
    .label = Search the Web for Selection
    .accesskey = S
zen-engine-context-pip =
    .label = Watch in Picture-in-Picture
    .accesskey = u
zen-engine-context-reopen-gecko =
    .label = Reopen in Firefox
    .accesskey = n
zen-engine-context-view-source =
    .label = View Page Source
    .accesskey = V

## Device picker of engine tabs (WebUSB, WebHID, Web Serial, Web Bluetooth)
## Variables:
##   $origin (String) - the site asking, e.g. "example.com"

zen-engine-device-chooser-title-usb = { $origin } wants to connect to a USB device
zen-engine-device-chooser-title-hid = { $origin } wants to connect to a HID device
zen-engine-device-chooser-title-serial = { $origin } wants to connect to a serial port
zen-engine-device-chooser-title-bluetooth = { $origin } wants to pair with a Bluetooth device
zen-engine-device-chooser-title-bluetooth-scan = { $origin } wants to scan for nearby Bluetooth devices
zen-engine-device-chooser-title-other = { $origin } wants to connect to a device
zen-engine-device-chooser-connect =
    .label = Connect
zen-engine-device-chooser-pair =
    .label = Pair
zen-engine-device-chooser-allow =
    .label = Allow
zen-engine-device-chooser-block =
    .label = Block
zen-engine-device-chooser-cancel =
    .label = Cancel
zen-engine-device-chooser-rescan =
    .label = Scan Again
zen-engine-device-chooser-searching = Looking for devices…
zen-engine-device-chooser-scanning = Scanning…
zen-engine-device-chooser-none = No compatible devices found
zen-engine-device-chooser-none-serial = No compatible ports found
zen-engine-device-chooser-adapter-off = Bluetooth is turned off
zen-engine-device-chooser-paired = Paired
zen-engine-device-chooser-connected = Connected
# $level (Number) - 0 to 4
zen-engine-device-chooser-signal = Signal strength { $level } of 4

zen-engine-context-inspect =
    .label = Inspect
    .accesskey = Q

## Chrome DevTools docked in a Blink tab

zen-engine-devtools-dock-bottom =
    .tooltiptext = Dock to bottom
zen-engine-devtools-dock-right =
    .tooltiptext = Dock to right
zen-engine-devtools-close =
    .tooltiptext = Close DevTools

## Why a page can’t open in Blink (ZenEnginePrivacy.blockReason)

zen-engine-blink-blocked-toast = This page is in Firefox
# Allows what the message is about on every site. Undone in the settings.
zen-engine-blink-allow-button =
    .label = Use Chromium Anyway
zen-engine-blink-blocked-trackers = This version of Chromium can’t block trackers, which Strict protection does.
zen-engine-blink-blocked-menu-trackers =
    .label = Chromium (can’t block trackers)…
zen-engine-blink-blocked-trackers-off = Strict protection blocks trackers, but that is turned off for Chromium tabs.
zen-engine-blink-blocked-menu-trackers-off =
    .label = Chromium (tracker blocking is turned off)…
zen-engine-blink-blocked-private-trackers = This version of Chromium can’t block trackers, which private windows do.
zen-engine-blink-blocked-menu-private-trackers =
    .label = Chromium (can’t block trackers)…
zen-engine-blink-blocked-private-trackers-off = Private windows block trackers, but that is turned off for Chromium tabs.
zen-engine-blink-blocked-menu-private-trackers-off =
    .label = Chromium (tracker blocking is turned off)…
zen-engine-blink-blocked-private-fingerprinting = Chromium can’t hide as much about your computer as Firefox does in private windows.
zen-engine-blink-blocked-menu-private-fingerprinting =
    .label = Chromium (easier to recognize in private windows)…

## A blocked embed in a Chromium tab, such as a post or a video

# Variables:
#   $name (String): who the embed is from, for example Instagram
#   $host (String): the site the user is on
zen-engine-embed-allow = Allow { $name } on { $host }?
zen-engine-embed-allow-warning = { $name } can then see what you do on this site. Allowed until you quit.
zen-engine-embed-allow-button =
    .label = Allow
    .accesskey = A
zen-engine-embed-block-button =
    .label = Keep Blocking
    .accesskey = K

##

zen-engine-blink-blocked-tracker-lists = Chromium is waiting for the tracker lists to download.
zen-engine-blink-blocked-menu-tracker-lists =
    .label = Chromium (waiting for the tracker lists)
zen-engine-blink-blocked-proxy-extension = An extension controls your proxy, and Chromium can’t follow it.
zen-engine-blink-blocked-menu-proxy-extension =
    .label = Chromium (an extension controls your proxy)
zen-engine-blink-blocked-proxy = Chromium doesn’t support your proxy settings.
zen-engine-blink-blocked-menu-proxy =
    .label = Chromium (doesn’t support your proxy settings)
zen-engine-blink-blocked-fingerprinting = Fingerprinting resistance only works in Firefox.
zen-engine-blink-blocked-menu-fingerprinting =
    .label = Chromium (no fingerprinting resistance)
zen-engine-blink-blocked-javascript = JavaScript is turned off, and Chromium can’t follow that setting.
zen-engine-blink-blocked-menu-javascript =
    .label = Chromium (JavaScript is turned off)
zen-engine-blink-blocked-cookies = All cookies are blocked, and Chromium can’t follow that setting.
zen-engine-blink-blocked-menu-cookies =
    .label = Chromium (all cookies are blocked)
zen-engine-blink-blocked-clearing = Chromium is clearing its data. Try again in a moment.
zen-engine-blink-blocked-menu-clearing =
    .label = Chromium (clearing its data)

## Permission prompts of Blink tabs, for what Firefox has no text of its own.
## Variables:
##   $host - the site

zen-engine-permission-clipboard = Allow { $host } to read what you copied?
zen-engine-permission-files = Allow { $host } to change the files you open with it?
zen-engine-permission-local-network = Allow { $host } to connect to devices on your local network?
zen-engine-permission-loopback-network = Allow { $host } to connect to other apps and services on this device?
zen-engine-permission-midi = Allow { $host } to control and reprogram your MIDI devices?
zen-engine-permission-storage = Allow { $host } to use its cookies and site data here?
zen-engine-permission-screen-warning = This shares your entire screen. Only share it with sites you trust.

## Protected (DRM) media, which Blink tabs can't play

# Variables:
#   $site (String) - The site's domain, e.g. "example.com".
zen-engine-drm-moved = { $site } uses protected media, so it was opened in a Firefox tab. You may need to sign in again.
zen-engine-drm-back-button =
    .label = Go Back to Chromium
    .accesskey = B
# Variables:
#   $site (String) - The site's domain, e.g. "example.com".
zen-engine-drm-blocked = { $site } asked for protected media, which Chromium tabs can’t play.
zen-engine-drm-open-button =
    .label = Open in Firefox
    .accesskey = O

## Chrome extensions in Blink tabs

zen-engine-extensions-panel-header = Chrome Extensions
zen-engine-extensions-panel-none = No extensions run in this tab.
zen-engine-extensions-install-button =
    .tooltiptext = Add this extension to Chromium tabs
    .aria-label = Add this extension to Chromium tabs
# Variables:
#   $name (String): the name of the extension
zen-engine-extensions-button-review = { $name } is off until you review what it asks for

## Prompt that approves an extension

# Variables:
#   $name (String): the name of the extension
zen-engine-extensions-prompt-title = Add “{ $name }” to Chromium tabs?
# Variables:
#   $name (String): the name of the extension
zen-engine-extensions-prompt-title-update = “{ $name }” was updated and asks for more. Allow it?
# Variables:
#   $id (String): the id of the extension in the Chrome Web Store
zen-engine-extensions-prompt-id = Chrome Web Store id: { $id }
zen-engine-extensions-prompt-can = It will be able to:
zen-engine-extensions-prompt-nothing = It asks for no special access.
# Variables:
#   $count (Number): how many more things it asks for
zen-engine-extensions-prompt-more =
    { $count ->
        [one] • and { $count } more thing
       *[other] • and { $count } more things
    }
# Variables:
#   $permissions (String): Chrome's names of the permissions, with commas
zen-engine-extensions-prompt-technical = Permissions: { $permissions }
zen-engine-extensions-prompt-scope = It runs in all your Chromium tabs, in every container, but not in private windows and not in Firefox tabs.
zen-engine-extensions-prompt-updates = While you have Chrome extensions, Chromium regularly asks Google for updates to them.
zen-engine-extensions-prompt-add = Add Extension
zen-engine-extensions-prompt-allow = Allow

## Messages about extensions

zen-engine-extensions-installing-toast = Getting the extension…
zen-engine-extensions-installing-toast-text = You will be asked before it runs.
zen-engine-extensions-added-toast = Extension added
# Variables:
#   $name (String): the name of the extension
zen-engine-extensions-added-toast-text = { $name } runs in Chromium tabs. Its button is behind the puzzle piece.
zen-engine-extensions-update-toast = An extension was turned off
# Variables:
#   $name (String): the name of the extension
zen-engine-extensions-update-toast-text = An update of { $name } asks for more access. Review it in the settings, under Chrome Extensions.
zen-engine-extensions-failed-toast = The extension wasn’t added

zen-engine-extensions-error-off = Chrome extensions are turned off.
zen-engine-extensions-error-engine = Chromium can’t run extensions right now.
zen-engine-extensions-error-restart = Close your Chromium tabs or restart the browser first, so that Chromium can start with extensions.
zen-engine-extensions-error-not-found = This isn’t an extension in the Chrome Web Store.
zen-engine-extensions-error-network = It couldn’t be downloaded from the Chrome Web Store.
zen-engine-extensions-error-unsupported = Chromium can’t use this extension. It may be made for an older or newer version.
zen-engine-extensions-error-blocked = It needs access that extensions don’t get here: to your proxy, privacy or site settings, or to other programs on this computer.

## Switching a tab's engine by its shortcut

zen-engine-switched-to-gecko = This page is now in Firefox
zen-engine-switched-to-blink = This page is now in Chromium
zen-engine-always-button =
    .label = Always for This Site
zen-engine-extensions-error-unknown = Chromium couldn’t install it.
