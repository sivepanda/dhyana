/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefMedia_h
#define mozilla_zen_CefMedia_h

#include <functional>

#include "CefHostMessages.h"
#include "mozilla/RefPtr.h"
#include "mozilla/dom/MediaController.h"

namespace mozilla::gfx {
class SourceSurface;
}

namespace zen {

/**
 * @brief A Blink view's media session as a Gecko MediaController.
 *
 * Media in a Gecko tab reports itself to the MediaController of the tab's
 * BrowsingContext. A Blink tab has none, so this owns a controller with an id
 * of its own and reports what the host says (MEDIA_SESSION). From there on
 * the media is like any other: Zen's media cards, MediaControlService, MPRIS
 * and the media keys. What they ask for goes back through aOnAction.
 *
 * Made with a view's first media session, so views without media have none.
 * Main thread.
 */
class CefMedia final {
 public:
  using Action = mozilla::dom::MediaControlAction;

  explicit CefMedia(std::function<void(const Action&)>&& aOnAction);
  ~CefMedia() { Shutdown(); }

  /** @return true if this made the controller active (media controls appear). */
  bool Update(const cefhost::MediaState& aState, bool aHideMetadata);
  /** The image of the state's first artwork. */
  void SetArtwork(mozilla::gfx::SourceSurface* aImage);
  /** The view's video entered or left picture-in-picture. */
  void SetPictureInPicture(bool aActive);
  /** The page is gone. The controller is dead afterwards. */
  void Shutdown();

  const RefPtr<mozilla::dom::MediaController>& Controller() const {
    return mController;
  }

 private:
  void SendMetadata();
  void SetPlaying(bool aPlaying);
  void End();

  RefPtr<mozilla::dom::MediaController> mController;
  uint64_t mId;
  bool mSession = false;  // between NotifySessionCreated and Destroyed
  bool mPlaying = false;
  bool mPlayed = false;  // paused may only be reported after played
  uint32_t mActions = 0;
  mozilla::dom::MediaMetadataBase mMetadata;
  bool mHideMetadata = false;
};

/** The host's action for a controller's action; false if it has none. */
bool ToHostAction(const CefMedia::Action& aAction,
                  cefhost::MediaAction& aOutAction, double& aOutValue);

}  // namespace zen

#endif  // mozilla_zen_CefMedia_h
