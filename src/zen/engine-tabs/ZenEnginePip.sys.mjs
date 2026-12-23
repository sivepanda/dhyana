/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Picture-in-picture windows of engine tabs (<zen-engine-browser>).
 *
 * The engine takes a video out of its page and sends its frames
 * (nsIZenEngineMedia). This module shows them in an always-on-top window
 * that looks and is placed like Firefox's own, one per tab. Firefox's player
 * can't be used: it clones a <video> from a content process.
 *
 * Loaded when the first video enters picture-in-picture.
 */

import { PictureInPicture } from "moz-src:///toolkit/components/pictureinpicture/PictureInPicture.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
});

const PLAYER_URI =
  "chrome://browser/content/zen-components/zen-engine-pip.xhtml";
// As toolkit's PictureInPicture opens its player.
const FEATURES =
  "chrome,alwaysontop,lockaspectratio,resizable,dialog,mediapip,titlebar=no";
const RESIZE_MARGIN_PX = 16;
const DEFAULT_VIDEO = { videoWidth: 640, videoHeight: 360 };

class EnginePipWindow {
  #browser;
  #tab;
  #win = null;
  #media;
  #playing = false;
  #aspect = 0;
  #mutedObserver = null;
  #closing = false;

  constructor(browser, media) {
    this.#browser = browser;
    this.#media = media;
    this.#tab = browser.documentGlobal.gBrowser.getTabForBrowser(browser);
  }

  get window() {
    return this.#win;
  }

  open(video) {
    let opener = this.#browser.documentGlobal;
    this.#aspect = video.videoWidth / video.videoHeight;
    let { top, left, width, height } = PictureInPicture.fitToScreen(
      opener,
      video
    );
    ({ left, top } = PictureInPicture.resolveOverlapConflicts(
      left,
      top,
      width,
      height
    ));
    let features =
      `${FEATURES},top=${Math.round(top)},left=${Math.round(left)},` +
      `outerWidth=${Math.round(width)},outerHeight=${Math.round(height)}`;
    if (lazy.PrivateBrowsingUtils.isWindowPrivate(opener)) {
      features += ",private";
    }
    let win = Services.ww.openWindow(opener, PLAYER_URI, null, features, null);
    this.#win = win;
    win.windowUtils.setResizeMargin(RESIZE_MARGIN_PX);
    win.addEventListener("load", () => this.#onLoad(), { once: true });
  }

  #onLoad() {
    let win = this.#win;
    if (this.#closing) {
      return;
    }
    let doc = win.document;
    let canvas = doc.getElementById("video");
    canvas.getContext("bitmaprenderer");
    this.#media.attachPictureInPicture(canvas);

    let on = (id, run) => doc.getElementById(id).addEventListener("click", run);
    on("playpause", () => this.#togglePlayback());
    on("audio", () => this.#tab.toggleMuteAudio());
    on("close", () => this.#leave({ pause: true }));
    on("unpip", () => this.#backToTab());
    doc.l10n.setAttributes(doc.getElementById("close"), "pictureinpicture-close-btn", {
      shortcut: "Ctrl+W",
    });
    win.addEventListener("keydown", event => this.#onKeyDown(event));
    win.addEventListener("resize", () => this.#sendSize());
    // Closed by the window manager.
    win.addEventListener("unload", () => this.#leave({ pause: true }), {
      once: true,
    });

    this.#mutedObserver = new win.MutationObserver(() => this.#showMuted());
    this.#mutedObserver.observe(this.#tab, { attributeFilter: ["muted"] });
    this.#showMuted();
    this.#showPlaying();
    this.#sendSize();
  }

  #onKeyDown(event) {
    let key = event.key.toLowerCase();
    if (key === "w" && event.getModifierState("Accel")) {
      this.#leave({ pause: true });
    } else if (key === " " && event.target.localName !== "button") {
      this.#togglePlayback();
    } else if (key === "m") {
      this.#tab.toggleMuteAudio();
    } else {
      return;
    }
    event.preventDefault();
  }

  #togglePlayback() {
    this.#media.togglePictureInPicturePlayback();
  }

  #sendSize() {
    let { innerWidth, innerHeight, devicePixelRatio } = this.#win;
    this.#media.setPictureInPictureSize(
      Math.round(innerWidth * devicePixelRatio),
      Math.round(innerHeight * devicePixelRatio)
    );
  }

  #showButton(id, className, on, onId, offId, args) {
    let doc = this.#win.document;
    doc.getElementById("controls").classList.toggle(className, on);
    doc.l10n.setAttributes(doc.getElementById(id), on ? onId : offId, args);
  }

  #showPlaying() {
    this.#showButton(
      "playpause",
      "playing",
      this.#playing,
      "pictureinpicture-pause-btn",
      "pictureinpicture-play-btn"
    );
  }

  #showMuted() {
    this.#showButton(
      "audio",
      "muted",
      this.#tab.hasAttribute("muted"),
      "pictureinpicture-unmute-btn",
      "pictureinpicture-mute-btn",
      { shortcut: "M" }
    );
  }

  update(playing, video) {
    this.#playing = playing;
    if (this.#win?.document.readyState !== "complete") {
      return; // #onLoad shows it
    }
    this.#showPlaying();
    let aspect = video.videoWidth / video.videoHeight;
    if (Math.abs(aspect - this.#aspect) > 0.01) {
      this.#aspect = aspect;
      this.#win.resizeTo(
        Math.round(this.#win.outerHeight * aspect),
        this.#win.outerHeight
      );
    }
  }

  #backToTab() {
    let win = this.#browser.documentGlobal;
    win.focus();
    win.gZenWorkspaces.switchTabIfNeeded(this.#tab);
    this.#leave({ pause: false });
  }

  /** The user is done with the window: the video goes back into the page. */
  #leave({ pause }) {
    if (!this.#closing) {
      this.#media.closePictureInPicture(pause);
      gZenEnginePip.close(this.#browser);
    }
  }

  close() {
    if (this.#closing) {
      return;
    }
    this.#closing = true;
    this.#mutedObserver?.disconnect();
    this.#media.attachPictureInPicture(null);
    if (this.#win && !this.#win.closed) {
      PictureInPicture.savePosition(this.#win);
      this.#win.close();
    }
  }
}

class nsZenEnginePip {
  /** <zen-engine-browser> -> EnginePipWindow */
  #windows = new WeakMap();

  /** nsIZenEngineMediaDelegate.onPictureInPictureChange, for `browser`. */
  onChange(browser, media, active, playing, width, height) {
    if (!active) {
      this.close(browser);
      return;
    }
    let video =
      width && height
        ? { videoWidth: width, videoHeight: height }
        : DEFAULT_VIDEO;
    let pip = this.#windows.get(browser);
    if (pip) {
      pip.update(playing, video);
      return;
    }
    pip = new EnginePipWindow(browser, media);
    this.#windows.set(browser, pip);
    pip.update(playing, video);
    pip.open(video);
  }

  /** Closes the tab's window, if there is one. */
  close(browser) {
    let pip = this.#windows.get(browser);
    this.#windows.delete(browser);
    pip?.close();
  }

  /** The tab's picture-in-picture window, or null. */
  windowFor(browser) {
    return this.#windows.get(browser)?.window ?? null;
  }
}

export const gZenEnginePip = new nsZenEnginePip();
