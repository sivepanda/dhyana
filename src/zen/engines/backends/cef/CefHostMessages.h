/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefHostMessages_h
#define mozilla_zen_CefHostMessages_h

// Encoding and decoding of the dhanya-cef-host protocol for libxul. This is
// the only Gecko file that knows the wire structs of host/DhanyaHostProtocol.h;
// everything else uses the types below.

#include "mozilla/Maybe.h"
#include "mozilla/UniquePtrExtensions.h"
#include "nsString.h"
#include "nsTArray.h"

namespace zen::cefhost {

/** An outgoing datagram, ready for CefHostChannel::Send. */
struct OutMessage {
  nsTArray<uint8_t> mData;
  /** Non-zero for messages a newer one of the same key may replace. */
  uint64_t mCoalesceKey = 0;
};

/** Says Gecko takes frame fences (DHANYA_GECKO_FRAME_FENCES).
 * aSendsPolicy: a PRIVACY_POLICY follows, and the host waits for it.
 * aAllowEme: pages may use DRM (DHANYA_GECKO_ALLOW_EME). */
OutMessage Hello(uint32_t aGeckoPid, const nsACString& aAppVersion,
                 bool aSendsPolicy = false, bool aAllowEme = false);
/** Any Gecko -> host message of the privacy range. */
OutMessage Privacy(uint32_t aType, uint32_t aRequestId, uint32_t aValue,
                   const nsACString& aText);
OutMessage CreateView(uint32_t aViewId, uint32_t aContextId, bool aPrivate,
                      const nsACString& aURL, double aWidth, double aHeight,
                      double aDpr, bool aWantsShared, uint32_t aBackgroundRGBA,
                      uint32_t aFrameRate, bool aExternalBeginFrame = false);
/** One display vsync for a view made with aExternalBeginFrame. Coalesced
 * per view: an unsent one is replaced, never queued twice. */
OutMessage BeginFrame(uint32_t aViewId);
OutMessage SetFrameRate(uint32_t aViewId, uint32_t aFrameRate);
OutMessage CloseView(uint32_t aViewId);
OutMessage LoadURI(uint32_t aViewId, const nsACString& aURL);
OutMessage GoBack(uint32_t aViewId);
OutMessage GoForward(uint32_t aViewId);
OutMessage Stop(uint32_t aViewId);
OutMessage Reload(uint32_t aViewId, bool aBypassCache);
OutMessage SetSize(uint32_t aViewId, double aWidth, double aHeight,
                   double aDpr);
OutMessage SetActive(uint32_t aViewId, bool aActive);
OutMessage SetFocus(uint32_t aViewId, bool aFocused);
OutMessage SetZoom(uint32_t aViewId, double aFactor);
OutMessage SetMuted(uint32_t aViewId, bool aMuted);
/** @return Nothing for an unknown DOM type. */
mozilla::Maybe<OutMessage> Mouse(uint32_t aViewId, const nsACString& aDomType,
                                 double aX, double aY, int32_t aButton,
                                 uint32_t aModifiers, int32_t aClickCount);
OutMessage Wheel(uint32_t aViewId, double aX, double aY, double aDeltaX,
                 double aDeltaY, uint32_t aDeltaMode, uint32_t aModifiers);
mozilla::Maybe<OutMessage> Key(uint32_t aViewId, const nsACString& aDomType,
                               const nsAString& aKey, const nsAString& aCode,
                               uint32_t aKeyCode, const nsAString& aText,
                               uint32_t aModifiers, bool aRepeat);
OutMessage ImeSetComposition(uint32_t aViewId, const nsAString& aText,
                             int32_t aCursor);
OutMessage ImeCommit(uint32_t aViewId, const nsAString& aText);
OutMessage ImeCancel(uint32_t aViewId);
OutMessage FrameAck(uint32_t aViewId, uint32_t aLayer, uint32_t aGeneration,
                    uint32_t aIndex);
OutMessage NewWindowReply(uint32_t aViewId, uint32_t aRequestId, bool aAllow,
                          uint32_t aNewViewId);
OutMessage Shutdown();
/** DevTools for aViewId as view aDevToolsViewId; aInspectX/Y < 0: no point. */
OutMessage ShowDevTools(uint32_t aViewId, uint32_t aDevToolsViewId,
                        double aWidth, double aHeight, double aDpr,
                        double aInspectX, double aInspectY);
OutMessage CloseDevTools(uint32_t aViewId);

/** Same values as DHANYA_MEDIA_*; also the bits of MediaState::mActions. */
enum class MediaAction : uint32_t {
  Play,
  Pause,
  Stop,
  PreviousTrack,
  NextTrack,
  SeekBackward,
  SeekForward,
  SeekTo,
  SkipAd,
  EnterPip,  // the page's one video
};
OutMessage SendMediaAction(uint32_t aViewId, MediaAction aAction,
                           double aValue = 0);
OutMessage PipEnter(uint32_t aViewId, double aX, double aY);
/** Device px. */
OutMessage PipSize(uint32_t aViewId, uint32_t aWidth, uint32_t aHeight);
OutMessage PipTogglePlayback(uint32_t aViewId);
OutMessage PipClose(uint32_t aViewId, bool aPause);

// Accessibility (CefAccessibility.h)
OutMessage A11yEnable(uint32_t aViewId, bool aEnable);
OutMessage CaretBrowsing(uint32_t aViewId, bool aEnable);
/** aAction: DHANYA_A11Y_*. */
OutMessage A11yAction(uint32_t aViewId, uint32_t aAction, uint32_t aTree,
                      int32_t aNode, int32_t aStart = 0, int32_t aEndNode = 0,
                      int32_t aEnd = 0, const nsAString& aText = u""_ns,
                      const nsAString& aEndText = u""_ns);

/** An answer to a context menu, by its nsIZenEngineSurface name ("cancel",
 * "copy", "replaceMisspelling", …). aArg: the replacement word, or the word
 * to add to the dictionary.
 * @return Nothing for an unknown command name. */
mozilla::Maybe<OutMessage> ContextMenuCommand(uint32_t aViewId,
                                              uint32_t aRequestId,
                                              const nsACString& aCommand,
                                              const nsACString& aArg);

/** An answer to a device chooser: aAction is DHANYA_DC_REPLY_*. */
OutMessage DeviceChooserReply(uint32_t aViewId, uint32_t aRequestId,
                              uint32_t aAction, uint32_t aOptionId);

/** Browser UI: aJSON (one object with a "type") for a view, or for the host
 * process (0). Long text takes several messages; send them in order. */
nsTArray<OutMessage> UICommand(uint32_t aViewId, const nsACString& aJSON);

constexpr uint32_t kLayerMain = 0;
constexpr uint32_t kLayerPopup = 1;
constexpr uint32_t kLayerPip = 2;  // the picture-in-picture video
constexpr uint32_t kLayerArtwork = 3;  // the media session's image
constexpr uint32_t kLayerCount = 4;

struct Rect {
  int32_t x, y, width, height;
};

struct DmabufPlane {
  uint32_t mStride, mOffset;
};

/** A view's media session (MEDIA_SESSION). */
struct MediaState {
  struct Artwork {
    nsString mSrc, mType, mSizes;
  };
  bool mControllable = false;
  bool mPlaying = false;
  uint32_t mActions = 0;  // bit n: MediaAction n
  bool mHasPosition = false;
  double mDuration = 0;  // -1: endless
  double mPosition = 0;
  double mRate = 0;
  nsString mTitle, mArtist, mAlbum;
  nsTArray<Artwork> mArtwork;
};

/** Nothing if a string is over the protocol's limits. */
mozilla::Maybe<OutMessage> AutofillCommand(uint32_t aViewId,
                                           const nsACString& aFrameId,
                                           const nsACString& aDocumentId,
                                           const nsACString& aOrigin,
                                           const nsACString& aJson);

struct HistoryItem {
  nsCString mURL;
  nsString mTitle;
};

/** One decoded host -> Gecko message. Only the fields of its kind are set. */
struct InMessage {
  enum class Kind : uint8_t {
    Unknown,
    HelloReply,
    ViewCreated,
    ViewClosed,
    URLChanged,
    TitleChanged,
    FaviconChanged,
    LoadingState,
    LoadProgress,
    LoadError,
    History,
    Cursor,
    Status,
    Audio,
    NewWindowRequest,
    RendererGone,
    FrameShmSetup,
    FrameShm,
    FrameDmabufSetup,
    FrameDmabuf,
    PopupShow,
    PopupRect,
    PopupHide,
    ImeRange,
    ContextMenu,
    ContextMenuClosed,
    DeviceChooser,
    Privacy,
    UIEvent,
    EmeBlocked,
    MediaSession,
    PipState,
    AutofillEvent,
    A11yUpdate,
  };

  Kind mKind = Kind::Unknown;
  uint32_t mViewId = 0;

  // HelloReply
  uint32_t mProtocolVersion = 0;
  bool mSharedTextureSupported = false;
  int32_t mHostPid = 0;
  nsCString mCefVersion;
  nsCString mChromiumVersion;
  uint32_t mCapabilities = 0;  // DHANYA_CAP_* (see HasCapability)

  // URLChanged, LoadError (url), NewWindowRequest (url), Cursor (keyword)
  nsCString mURL;
  bool mIsSameDocument = false;

  // TitleChanged, Status, LoadError (text), RendererGone (error string)
  nsString mText;

  nsTArray<nsCString> mURLs;  // FaviconChanged

  // LoadingState
  bool mLoading = false;
  bool mCanGoBack = false;
  bool mCanGoForward = false;

  double mProgress = 0;  // LoadProgress
  int32_t mCode = 0;     // LoadError, RendererGone (errorCode)

  // History
  int32_t mHistoryIndex = -1;
  uint32_t mHistoryTotal = 0;
  uint32_t mHistoryFirst = 0;
  nsTArray<HistoryItem> mHistory;

  bool mFlag = false;  // Audio (playing), EmeBlocked (main frame), PipState (on)

  // NewWindowRequest
  uint32_t mRequestId = 0;
  bool mUserGesture = false;
  nsCString mDisposition;

  /** RendererGone: "renderer-crashed", "renderer-killed", "renderer-oom",
   * "renderer-launch-failed" or "renderer-gone". */
  nsCString mReason;

  nsCString mKeySystem;  // EmeBlocked (with mFrameURL)
  MediaState mMedia;     // MediaSession
  bool mPlaying = false;  // PipState (with mFlag, mWidth, mHeight)

  // Frames
  uint32_t mLayer = 0;
  uint32_t mGeneration = 0;
  uint32_t mIndex = 0;  // shm half or dmabuf slot
  uint32_t mWidth = 0;
  uint32_t mHeight = 0;
  uint32_t mStride = 0;
  uint32_t mFormat = 0;
  uint64_t mHalfSize = 0;
  // FrameDmabufSetup (mFormat: DRM fourcc; mFds: one per plane)
  uint32_t mRingSize = 0;
  uint64_t mModifier = 0;
  nsTArray<DmabufPlane> mPlanes;
  nsTArray<Rect> mDirty;
  nsTArray<mozilla::UniqueFileHandle> mFds;

  // ContextMenu (mRequestId, mX/mY: the click point, mURL: the page URL,
  // mText: the selection), ContextMenuClosed (mRequestId)
  bool mIsLink = false;
  bool mIsMedia = false;
  bool mIsImage = false;
  bool mIsVideo = false;
  bool mIsSelection = false;
  bool mIsEditable = false;
  bool mCanUndo = false, mCanRedo = false, mCanCut = false, mCanCopy = false,
       mCanPaste = false, mCanDelete = false, mCanSelectAll = false;
  /** Cut to the protocol's size cap: don't open or copy them. */
  bool mLinkTruncated = false, mSrcTruncated = false;
  nsCString mLinkURL;
  nsCString mSrcURL;
  nsCString mFrameURL;
  nsString mTitleText;  // the element's title or alt text
  nsString mMisspelledWord;
  nsTArray<nsString> mSuggestions;

  // DeviceChooser: the DEVICE_CHOOSER_* type and its undecoded body.
  uint32_t mRawType = 0;
  nsTArray<uint8_t> mRaw;

  // Privacy (mRequestId, mURL: its string)
  uint32_t mPrivacyType = 0;  // DHANYA_MSG_*
  uint32_t mPrivacyValue = 0;

  // UIEvent: a piece of a JSON object; mFlag: more follows.
  nsCString mUIText;

  // A11yUpdate: the next piece of a stream (DhanyaHostAccessibility.h)
  bool mIsFirst = false, mIsLast = false;
  nsTArray<uint8_t> mBytes;

  // PopupRect, ImeRange (caret), ContextMenu (point)
  // AutofillEvent. mJson may hold what the user typed: never log it.
  uint32_t mAutofillKind = 0;  // nsIZenEngineAutofillDelegate's constants
  nsCString mFrameId;
  nsCString mDocumentId;
  nsCString mOrigin;
  nsCString mAncestorOrigins;
  nsCString mJson;

  // PopupRect, ImeRange (caret), ContextMenu (point), AutofillEvent (field)
  double mX = 0, mY = 0, mRectWidth = 0, mRectHeight = 0;
};

/**
 * Decodes one datagram. False for a malformed one (a protocol error: the
 * caller drops the host). Unknown types decode to Kind::Unknown, so a newer
 * host's extra messages are ignored.
 */
bool Decode(const uint8_t* aData, size_t aLength,
            nsTArray<mozilla::UniqueFileHandle>&& aFds, InMessage& aOut);

/** BGRA8 premultiplied: the only shm format of protocol v1. */
bool IsSupportedShmFormat(uint32_t aFormat);

uint32_t ProtocolVersion();

constexpr uint32_t kPrivacyPolicy = 0x200;  // DHANYA_MSG_PRIVACY_POLICY

/** HELLO_REPLY capability bits Gecko checks. */
constexpr uint32_t kCapExternalBeginFrame = 1u << 0;  // BEGIN_FRAME
constexpr uint32_t kCapSetFrameRate = 1u << 1;        // SET_FRAME_RATE
constexpr uint32_t kCapDevTools = 1u << 4;  // DHANYA_CAP_DEVTOOLS
constexpr uint32_t kCapDeviceChooser = 1u << 5;  // DHANYA_CAP_DEVICE_CHOOSER
constexpr uint32_t kCapUI = 1u << 6;        // DHANYA_CAP_UI

/** Longest browser UI object either side takes, in bytes. */
constexpr size_t kMaxUIText = 16 * 1024 * 1024;
constexpr uint32_t kCapMediaSession = 1u << 11;  // DHANYA_CAP_MEDIA_SESSION
constexpr uint32_t kCapPip = 1u << 12;           // DHANYA_CAP_PIP
constexpr uint32_t kCapAutofill = 1u << 10;  // DHANYA_CAP_AUTOFILL
constexpr uint32_t kCapAccessibility = 1u << 13;  // DHANYA_CAP_ACCESSIBILITY

}  // namespace zen::cefhost

#endif  // mozilla_zen_CefHostMessages_h
