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
    .label = Open Link in New Gecko Tab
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
zen-engine-context-search =
    .label = Search the Web for Selection
    .accesskey = S
zen-engine-context-pip =
    .label = Watch in Picture-in-Picture
    .accesskey = u
zen-engine-context-reopen-gecko =
    .label = Reopen in Gecko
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

zen-engine-blink-blocked-toast = Opened in Gecko
zen-engine-blink-blocked-private-window = This private window uses Gecko, because Blink can’t protect it as well here.
zen-engine-blink-blocked-menu-private-window =
    .label = Blink (can’t protect private windows as well here)
zen-engine-blink-blocked-trackers = Strict tracking protection needs Gecko, because Blink can’t block trackers yet.
zen-engine-blink-blocked-menu-trackers =
    .label = Blink (can’t block trackers yet)
zen-engine-blink-blocked-tracker-lists = Blink is waiting for the tracker lists to download.
zen-engine-blink-blocked-menu-tracker-lists =
    .label = Blink (waiting for the tracker lists)
zen-engine-blink-blocked-proxy-extension = An extension controls your proxy, and Blink can’t follow it.
zen-engine-blink-blocked-menu-proxy-extension =
    .label = Blink (an extension controls your proxy)
zen-engine-blink-blocked-proxy = Blink doesn’t support your proxy settings.
zen-engine-blink-blocked-menu-proxy =
    .label = Blink (doesn’t support your proxy settings)
zen-engine-blink-blocked-fingerprinting = Fingerprinting resistance only works in Gecko.
zen-engine-blink-blocked-menu-fingerprinting =
    .label = Blink (no fingerprinting resistance)
zen-engine-blink-blocked-javascript = JavaScript is turned off, and Blink can’t follow that setting.
zen-engine-blink-blocked-menu-javascript =
    .label = Blink (JavaScript is turned off)
zen-engine-blink-blocked-cookies = All cookies are blocked, and Blink can’t follow that setting.
zen-engine-blink-blocked-menu-cookies =
    .label = Blink (all cookies are blocked)
zen-engine-blink-blocked-clearing = Blink is clearing its data. Try again in a moment.
zen-engine-blink-blocked-menu-clearing =
    .label = Blink (clearing its data)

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
zen-engine-drm-moved = { $site } uses protected media, so it was opened in a Gecko tab. You may need to sign in again.
zen-engine-drm-back-button =
    .label = Go Back to Blink
    .accesskey = B
# Variables:
#   $site (String) - The site's domain, e.g. "example.com".
zen-engine-drm-blocked = { $site } asked for protected media, which Blink tabs can’t play.
zen-engine-drm-open-button =
    .label = Open in Gecko
    .accesskey = O
