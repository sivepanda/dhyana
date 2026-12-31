# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## The notice in the sidebar. Links have a -label and a -tooltip, see
## ZenSidebarNotification.mjs.

zen-build-update-ready-heading = A new { -brand-short-name } is ready
# Variables:
#   $date (string) - When it was built, such as "31 Dec 2026"
zen-build-update-ready-date = Built on { $date }
zen-build-update-install-label = Update and restart
zen-build-update-install-tooltip =
    .title = Saves your profile first. Your tabs come back afterwards.
zen-build-update-later-label = Later
zen-build-update-later-tooltip =
    .title = You can still update from the settings
zen-build-update-cancel-label = Cancel
zen-build-update-cancel-tooltip =
    .title = Go on with this version
zen-build-update-settings-label = Open the settings
zen-build-update-settings-tooltip =
    .title = See the updates in the settings

# Variables:
#   $percent (number) - How much of it is here
zen-build-update-downloading-heading = Getting the update… { $percent }%
zen-build-update-preparing-heading = Preparing the update…
zen-build-update-restarting-heading = Restarting…
zen-build-update-preparing-note = { -brand-short-name } restarts by itself when the update is ready.
zen-build-update-failed-heading = The update didn’t go through
zen-build-update-rollback-failed-heading = Couldn’t go back

# Shown instead when the sidebar is collapsed.
zen-build-update-toast = A new { -brand-short-name } is ready
zen-build-update-failed-toast = The update didn’t go through
zen-build-update-toast-button =
    .label = Show

## What went wrong

zen-build-update-error-backup = Your profile couldn’t be copied, so nothing was changed.
zen-build-update-error-bad-location = That isn’t a place to get builds from. Use a full folder path, or host:folder for a computer you reach over ssh.
zen-build-update-error-bad-profile = This profile can’t be saved: its folder can’t be found, or it is inside the program folder.
zen-build-update-error-busy = Another { -brand-short-name } was running from the same folder, so nothing was changed. Close it and try again.
zen-build-update-error-damaged = The new build is damaged or incomplete, so it wasn’t installed.
zen-build-update-error-development-build = This is a development build. Only unpacked packages can be updated.
zen-build-update-error-interrupted = It was cut short. Your profile wasn’t lost; you can try again.
zen-build-update-error-locked = Another update is under way.
zen-build-update-error-missing-tool = A program that updating needs is missing: GNU tar, xz, flock, setsid, or scp for ssh locations.
zen-build-update-error-no-manifest = There are no announced builds in that folder.
zen-build-update-error-no-saved-profile = There is no saved copy of this profile from that version.
zen-build-update-error-no-space = There isn’t enough free disk space.
zen-build-update-error-other = Something unexpected went wrong. The browser console has the details.
zen-build-update-error-restore = The saved profile couldn’t be put back.
zen-build-update-error-system-package = This { -brand-short-name } was installed by your system. Update it there.
zen-build-update-error-unreachable = The place with the builds can’t be reached right now.
zen-build-update-error-unwritable = You can’t change the folder { -brand-short-name } is in. Unpack it in a folder of your own to update it from here.
zen-build-update-error-wont-start = The new build doesn’t start on this system, so it wasn’t installed.
zen-build-update-error-wrong-platform = The newest build is for another kind of computer.

## Settings

zen-build-update-settings-header = Updates
zen-build-update-settings-description = { -brand-short-name } can get new builds from a folder, or from a computer you reach over ssh. Without a location it never looks for any.
# Variables:
#   $version (string) - Such as "1.27.1b"
#   $date (string) - When it was built
zen-build-update-settings-version = Version { $version }, built on { $date }
zen-build-update-settings-check = Check Now
zen-build-update-settings-checking = Looking for a newer build…
zen-build-update-settings-newest = This is the newest build.
zen-build-update-settings-location = Location of new builds
zen-build-update-settings-location-description = Such as ~/builds, or laptop:files/builds
zen-build-update-settings-location-input =
    .aria-label = Location of new builds
# Variables:
#   $date (string) - When it was built
zen-build-update-settings-available = New build of { $date }
zen-build-update-settings-install = Update and Restart
zen-build-update-settings-cancel = Cancel
zen-build-update-settings-previous-header = Earlier versions
# Variables:
#   $version (string) - Such as "1.27.1b"
#   $date (string) - When it was built
zen-build-update-settings-previous = Version { $version }, built on { $date }
# Variables:
#   $date (string) - When another version replaced it
zen-build-update-settings-previous-until = In use until { $date }
zen-build-update-settings-previous-until-saved = In use until { $date }. Your profile was saved then.
zen-build-update-settings-back = Go Back…

zen-build-update-back-title = Go back to an earlier version?
# Variables:
#   $date (string) - When the profile was saved
zen-build-update-back-saved =
    { -brand-short-name } saved your profile on { $date }, just before a newer version opened it.

    If you restore it, everything since then is missing from it: history, bookmarks, tabs, passwords, logins and settings. The profile you use now isn’t deleted. It stays beside the restored one, with “.kept” in its name.

    If you keep the current profile, nothing is missing, but the older version may not be able to read what the newer one wrote.
zen-build-update-back-unsaved =
    There is no saved copy of this profile from that version. { -brand-short-name } would go on with the current one, and the older version may not be able to read what the newer one wrote. A copy is made first.
zen-build-update-back-restore = Restore Saved Profile
zen-build-update-back-keep = Keep Current Profile
zen-build-update-back-go = Go Back
zen-build-update-back-cancel = Cancel
