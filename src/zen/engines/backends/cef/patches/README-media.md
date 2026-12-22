# Two CEF patches from cef-media, for cef-devices to build

Table rows for `patches/README.md`:

| Patch | Header define | Adds |
|---|---|---|
| `cef-media-session.diff` | `CEF_HAS_MEDIA_SESSION` | audible state, media session state and media key actions |
| `cef-osr-picture-in-picture.diff` | `CEF_HAS_OSR_PICTURE_IN_PICTURE` | video picture-in-picture for windowless browsers |

Checked on terra in a private copy (`~/files/dev/cef-media-check`), without
touching `cef-src`:
- all five patches apply together, in both orders, and each alone;
- the changed `.cc` files compile (`-fsyntax-only`, with the real compile
  commands from `out/Release_GN_x64`). Not linked, not run;
- `translator.py` generates every new method (none is skipped). It stopped
  afterwards at the version file, because the copy has no Chromium around it.

## cef-media-session.diff, for upstream

**Problem.** A CEF client can't tell whether a browser makes sound, can't see
`navigator.mediaSession`, and can't send it media keys. Chromium's own Linux
MPRIS and media key support works only for the process as a whole.

**Change.** CEF only, no Chromium patch. `CefMediaSessionObserver` observes the
WebContents and its `content::MediaSession`:
- `CefDisplayHandler::OnAudibleStateChange` and `OnMediaSessionChange` (a
  dictionary with metadata, artwork, position and supported actions);
- `CefBrowserHost::SendMediaSessionAction`.

## cef-osr-picture-in-picture.diff, for upstream

**Problem.** `requestPictureInPicture()` fails for windowless browsers, because
Chromium shows the video in a native window.

**Change.** CEF only, no Chromium patch. For windowless browsers CEF supplies its
own `content::VideoOverlayWindow`. It draws the video surface with a small
compositor and passes the frames to `CefRenderHandler::OnPictureInPicturePaint`.
The client shows them in its own window. Off unless the client returns true
from `IsPictureInPictureSupported`.

**Limits.** Frames are CPU bitmaps (BGRA), at the size of the client's window.
Document picture-in-picture is not covered.
