/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefMedia.h"

#include <algorithm>
#include <limits>

#include "mozilla/FloatingPoint.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/gfx/2D.h"
#include "nsContentUtils.h"

namespace zen {

using cefhost::MediaAction;
using mozilla::Some;
using mozilla::dom::MediaAudibleState;
using mozilla::dom::MediaControlKey;
using mozilla::dom::MediaController;
using mozilla::dom::MediaPlaybackState;
using mozilla::dom::MediaSessionAction;
using mozilla::dom::PositionState;

// Seconds, for a key or button that names no distance.
static constexpr double kDefaultSeekOffset = 10;

static constexpr struct {
  MediaAction mHost;
  MediaSessionAction mSession;
  MediaControlKey mKey;
} kActions[] = {
    {MediaAction::Play, MediaSessionAction::Play, MediaControlKey::Play},
    {MediaAction::Pause, MediaSessionAction::Pause, MediaControlKey::Pause},
    {MediaAction::Stop, MediaSessionAction::Stop, MediaControlKey::Stop},
    {MediaAction::PreviousTrack, MediaSessionAction::Previoustrack,
     MediaControlKey::Previoustrack},
    {MediaAction::NextTrack, MediaSessionAction::Nexttrack,
     MediaControlKey::Nexttrack},
    {MediaAction::SeekBackward, MediaSessionAction::Seekbackward,
     MediaControlKey::Seekbackward},
    {MediaAction::SeekForward, MediaSessionAction::Seekforward,
     MediaControlKey::Seekforward},
    {MediaAction::SeekTo, MediaSessionAction::Seekto, MediaControlKey::Seekto},
    {MediaAction::SkipAd, MediaSessionAction::Skipad, MediaControlKey::Skipad},
};

bool ToHostAction(const CefMedia::Action& aAction, MediaAction& aOutAction,
                  double& aOutValue) {
  if (!aAction.mKey) {
    return false;
  }
  for (const auto& entry : kActions) {
    if (entry.mKey != *aAction.mKey) {
      continue;
    }
    aOutAction = entry.mHost;
    aOutValue = 0;
    const auto& params = aAction.mParams;
    if (entry.mHost == MediaAction::SeekTo) {
      if (!params.mAbsolute || !std::isfinite(params.mAbsolute->mSeekTime)) {
        return false;
      }
      aOutValue = std::max(0.0, params.mAbsolute->mSeekTime);
    } else if (entry.mHost == MediaAction::SeekBackward ||
               entry.mHost == MediaAction::SeekForward) {
      aOutValue = params.mRelativeSeekOffset.valueOr(kDefaultSeekOffset);
      if (!std::isfinite(aOutValue) || aOutValue <= 0) {
        aOutValue = kDefaultSeekOffset;
      }
    }
    return true;
  }
  // Focus is the browser's; Chromium's media session has no volume.
  return false;
}

CefMedia::CefMedia(std::function<void(const Action&)>&& aOnAction)
    : mId(nsContentUtils::GenerateBrowsingContextId()) {
  mController = new MediaController(mId);
  mController->SetExternalActionHandler(std::move(aOnAction));
}

bool CefMedia::Update(const cefhost::MediaState& aState, bool aHideMetadata) {
  if (!mController) {
    return false;
  }
  if (!aState.mControllable) {
    End();
    return false;
  }
  const bool wasActive = mController->IsActive();
  const bool isNew = !mSession;
  if (isNew) {
    mSession = true;
    mController->NotifySessionCreated(mId);
  }

  // Metadata and position first: listeners read both once it is active.
  mozilla::dom::MediaMetadataBase metadata(aState.mTitle, aState.mArtist,
                                           aState.mAlbum);
  for (const auto& image : aState.mArtwork) {
    mozilla::dom::MediaImageData* data = metadata.mArtwork.AppendElement();
    data->mSrc = image.mSrc;
    data->mType = image.mType;
    data->mSizes = image.mSizes;
  }
  if (!metadata.mArtwork.IsEmpty() && !mMetadata.mArtwork.IsEmpty() &&
      metadata.mArtwork[0].mSrc == mMetadata.mArtwork[0].mSrc) {
    metadata.mArtwork[0].mDataSurface = mMetadata.mArtwork[0].mDataSurface;
  }
  const bool sameArtwork =
      metadata.mArtwork.Length() == mMetadata.mArtwork.Length() &&
      (metadata.mArtwork.IsEmpty() ||
       metadata.mArtwork[0].mSrc == mMetadata.mArtwork[0].mSrc);
  const bool same = !isNew && sameArtwork && mHideMetadata == aHideMetadata &&
                    metadata.mTitle == mMetadata.mTitle &&
                    metadata.mArtist == mMetadata.mArtist &&
                    metadata.mAlbum == mMetadata.mAlbum;
  mMetadata = std::move(metadata);
  mHideMetadata = aHideMetadata;
  if (!same) {
    SendMetadata();
  }

  // There must always be a position (Zen's card reads it); media without one
  // counts as endless, which hides the progress bar.
  PositionState position(std::numeric_limits<double>::infinity(), 1, 0,
                         mozilla::TimeStamp::Now());
  if (aState.mHasPosition) {
    if (aState.mDuration >= 0) {
      position.mDuration = aState.mDuration;
    }
    position.mPlaybackRate = aState.mRate ? aState.mRate : 1;
    position.mLastReportedPlaybackPosition =
        std::clamp(aState.mPosition, 0.0, position.mDuration);
  }
  mController->UpdatePositionState(mId, Some(position));

  for (const auto& entry : kActions) {
    const uint32_t bit = 1u << uint32_t(entry.mHost);
    if ((aState.mActions & bit) && !(mActions & bit)) {
      mController->EnableAction(mId, entry.mSession);
    } else if (!(aState.mActions & bit) && (mActions & bit)) {
      mController->DisableAction(mId, entry.mSession);
    }
  }
  mActions = aState.mActions;

  if (isNew) {
    mController->NotifyMediaPlaybackChanged(mId, MediaPlaybackState::eStarted);
  }
  SetPlaying(aState.mPlaying);
  return !wasActive && mController->IsActive();
}

void CefMedia::SetPlaying(bool aPlaying) {
  if (aPlaying == mPlaying) {
    return;
  }
  mPlaying = aPlaying;
  // A MediaController calls media "audible" to say it is what the user would
  // want to control. Muting the tab doesn't change that.
  if (aPlaying) {
    mPlayed = true;
    mController->NotifyMediaAudibleChanged(mId, MediaAudibleState::eAudible);
    mController->NotifyMediaPlaybackChanged(mId, MediaPlaybackState::ePlayed);
  } else if (mPlayed) {
    mController->NotifyMediaPlaybackChanged(mId, MediaPlaybackState::ePaused);
    mController->NotifyMediaAudibleChanged(mId, MediaAudibleState::eInaudible);
  }
}

void CefMedia::SendMetadata() {
  // Without metadata the controller shows Gecko's "… is playing media", as
  // it does for Gecko tabs in private windows.
  mController->UpdateMetadata(
      mId, Some(mHideMetadata ? mozilla::dom::MediaMetadataBase() : mMetadata));
}

void CefMedia::SetArtwork(mozilla::gfx::SourceSurface* aImage) {
  if (!mController || !mSession || mMetadata.mArtwork.IsEmpty()) {
    return;
  }
  if (RefPtr<mozilla::gfx::DataSourceSurface> data = aImage->GetDataSurface()) {
    mMetadata.mArtwork[0].mDataSurface = data;
    SendMetadata();
  }
}

void CefMedia::SetPictureInPicture(bool aActive) {
  if (mController) {
    mController->SetIsInPictureInPictureMode(mId, aActive);
  }
}

void CefMedia::End() {
  if (!mSession) {
    return;
  }
  SetPlaying(false);
  // In this order: a controller stays active while it has a session.
  mController->NotifySessionDestroyed(mId);
  mController->NotifyMediaPlaybackChanged(mId, MediaPlaybackState::eStopped);
  mSession = mPlayed = false;
  mActions = 0;
  mMetadata = mozilla::dom::MediaMetadataBase();
}

void CefMedia::Shutdown() {
  if (!mController) {
    return;
  }
  mController->SetExternalActionHandler(nullptr);
  End();
  mController->Shutdown();
  mController = nullptr;
}

}  // namespace zen
