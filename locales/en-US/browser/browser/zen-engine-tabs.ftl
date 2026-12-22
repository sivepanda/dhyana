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
