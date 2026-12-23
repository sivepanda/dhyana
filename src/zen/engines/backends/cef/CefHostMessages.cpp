/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefHostMessages.h"

#include <algorithm>
#include <cmath>

#include "DhyanaHostIpc.h"
#include "DhyanaHostProtocol.h"
#include "mozilla/Atomics.h"

namespace zen::cefhost {

using mozilla::Maybe;
using mozilla::Nothing;
using mozilla::Some;
using mozilla::UniqueFileHandle;

namespace {

mozilla::Atomic<uint32_t> sSeq(0);

/** Builds one message in place. */
class Writer {
 public:
  Writer(uint32_t aType, uint32_t aViewId) {
    mBuf.SetLength(DHYANA_MAX_MESSAGE);
    dhyana_writer_init(&mW, mBuf.Elements(), mBuf.Length(), aType, aViewId);
  }

  template <typename T>
  Writer& Struct(const T& aBody) {
    dhyana_write_bytes(&mW, &aBody, sizeof(T));
    return *this;
  }

  Writer& Str(const nsACString& aStr) {
    dhyana_write_str(&mW, aStr.BeginReading(), aStr.Length());
    return *this;
  }

  Writer& Str(const nsAString& aStr) { return Str(NS_ConvertUTF16toUTF8(aStr)); }

  OutMessage Finish(uint64_t aCoalesceKey = 0) {
    uint32_t len = dhyana_writer_finish(&mW, ++sSeq);
    if (!len) {
      // Only an over-long string (a URL > 64 KiB) can do this. Send the
      // header alone so the host at least sees the call; strings read as
      // empty there and the message is ignored.
      dhyana_writer_finish(&mW, 0);
      len = sizeof(DhyanaMsgHeader);
      DhyanaMsgHeader h;
      memcpy(&h, mBuf.Elements(), sizeof h);
      h.bodyLen = 0;
      memcpy(mBuf.Elements(), &h, sizeof h);
    }
    mBuf.SetLength(len);
    return OutMessage{std::move(mBuf), aCoalesceKey};
  }

 private:
  nsTArray<uint8_t> mBuf;
  DhyanaWriter mW;
};

OutMessage Empty(uint32_t aType, uint32_t aViewId) {
  return Writer(aType, aViewId).Finish();
}

OutMessage Bool(uint32_t aType, uint32_t aViewId, bool aValue) {
  DhyanaBool body{aValue ? 1u : 0u};
  return Writer(aType, aViewId).Struct(body).Finish();
}

/** Coalesce keys: type in the high half, view in the low half. */
uint64_t CoalesceKey(uint32_t aType, uint32_t aViewId) {
  return (uint64_t(aType) << 32) | aViewId;
}

class Reader {
 public:
  bool Init(const uint8_t* aData, size_t aLength, DhyanaMsgHeader& aHeader) {
    if (aLength > DHYANA_MAX_MESSAGE) {
      return false;
    }
    return dhyana_reader_init(&mR, aData, uint32_t(aLength), &aHeader);
  }

  /** Reads a fixed struct. A shorter body (an older host) is an error; a
   * longer one is fine (fields appended later). */
  template <typename T>
  T Struct() {
    T out;
    dhyana_read_bytes(&mR, &out, sizeof(T));
    return out;
  }

  void Str(nsACString& aOut) {
    const char* s;
    uint32_t n;
    dhyana_read_str(&mR, &s, &n);
    aOut.Assign(s, n);
  }

  void Str(nsAString& aOut) {
    nsAutoCString utf8;
    Str(utf8);
    CopyUTF8toUTF16(utf8, aOut);
  }

  void Rects(uint32_t aCount, nsTArray<Rect>& aOut) {
    aCount = std::min<uint32_t>(aCount, DHYANA_MAX_DIRTY_RECTS);
    for (uint32_t i = 0; i < aCount && !Failed(); ++i) {
      auto r = Struct<DhyanaRect>();
      aOut.AppendElement(Rect{r.x, r.y, r.width, r.height});
    }
  }

  /** Whatever is left of the message. */
  void Rest(nsTArray<uint8_t>& aOut) {
    aOut.SetLength(Remaining());
    dhyana_read_bytes(&mR, aOut.Elements(), uint32_t(aOut.Length()));
  }

  bool Failed() const { return mR.error; }
  uint32_t Remaining() const { return mR.len - mR.pos; }

 private:
  DhyanaReader mR{};
};

const char* RendererGoneReason(uint32_t aStatus) {
  switch (aStatus) {
    case DHYANA_RENDERER_KILLED:
      return "renderer-killed";
    case DHYANA_RENDERER_CRASHED:
      return "renderer-crashed";
    case DHYANA_RENDERER_OOM:
      return "renderer-oom";
    case DHYANA_RENDERER_LAUNCH_FAILED:
      return "renderer-launch-failed";
    default:
      return "renderer-gone";
  }
}

}  // namespace

uint32_t ProtocolVersion() { return DHYANA_HOST_PROTOCOL_VERSION; }

static_assert(kCapDevTools == DHYANA_CAP_DEVTOOLS);
static_assert(kCapExternalBeginFrame == DHYANA_CAP_EXTERNAL_BEGIN_FRAME);
static_assert(kCapSetFrameRate == DHYANA_CAP_SET_FRAME_RATE);
static_assert(kCapDeviceChooser == DHYANA_CAP_DEVICE_CHOOSER);
static_assert(kPrivacyPolicy == DHYANA_MSG_PRIVACY_POLICY);
static_assert(kCapUI == DHYANA_CAP_UI);
static_assert(kMaxUIText == DHYANA_UI_MAX_TEXT);
static_assert(kCapMediaSession == DHYANA_CAP_MEDIA_SESSION);
static_assert(kCapPip == DHYANA_CAP_PIP);
static_assert(kLayerPip == DHYANA_LAYER_PIP &&
              kLayerArtwork == DHYANA_LAYER_ARTWORK);
static_assert(kCapAutofill == DHYANA_CAP_AUTOFILL);
static_assert(kCapAccessibility == DHYANA_CAP_ACCESSIBILITY);

bool IsSupportedShmFormat(uint32_t aFormat) {
  return aFormat == DHYANA_FORMAT_BGRA8;
}

OutMessage Hello(uint32_t aGeckoPid, const nsACString& aAppVersion,
                 bool aSendsPolicy, bool aAllowEme) {
  DhyanaHello body{DHYANA_HOST_PROTOCOL_VERSION, aGeckoPid};
  // Flags go after the string: older hosts ignore what follows it.
  const uint32_t geckoFlags = DHYANA_GECKO_FRAME_FENCES | DHYANA_GECKO_UI |
                              DHYANA_GECKO_PIP |
                              (aSendsPolicy ? DHYANA_GECKO_SENDS_POLICY : 0u) |
                              (aAllowEme ? DHYANA_GECKO_ALLOW_EME : 0u);
  return Writer(DHYANA_MSG_HELLO, 0)
      .Struct(body)
      .Str(aAppVersion)
      .Struct(geckoFlags)
      .Finish();
}

OutMessage Privacy(uint32_t aType, uint32_t aRequestId, uint32_t aValue,
                   const nsACString& aText) {
  DhyanaPrivacy body{aRequestId, aValue};
  return Writer(aType, 0).Struct(body).Str(aText).Finish();
}

OutMessage CreateView(uint32_t aViewId, uint32_t aContextId, bool aPrivate,
                      const nsACString& aURL, double aWidth, double aHeight,
                      double aDpr, bool aWantsShared, uint32_t aBackgroundRGBA,
                      uint32_t aFrameRate, bool aExternalBeginFrame) {
  DhyanaCreateView body{};
  body.cssWidth = aWidth;
  body.cssHeight = aHeight;
  body.devicePixelRatio = aDpr;
  body.contextId = aContextId;
  body.contextFlags = aPrivate ? DHYANA_CONTEXT_PRIVATE : 0;
  body.wantsShared = aWantsShared ? 1 : 0;
  body.backgroundRGBA = aBackgroundRGBA;
  body.frameRate = aFrameRate;
  // After the string: older hosts ignore it.
  const uint32_t viewFlags =
      aExternalBeginFrame ? DHYANA_VIEW_EXTERNAL_BEGIN_FRAME : 0;
  return Writer(DHYANA_MSG_CREATE_VIEW, aViewId)
      .Struct(body)
      .Str(aURL)
      .Struct(viewFlags)
      .Finish();
}

OutMessage BeginFrame(uint32_t aViewId) {
  return Writer(DHYANA_MSG_BEGIN_FRAME, aViewId)
      .Finish(CoalesceKey(DHYANA_MSG_BEGIN_FRAME, aViewId));
}

OutMessage SetFrameRate(uint32_t aViewId, uint32_t aFrameRate) {
  DhyanaSetFrameRate body{aFrameRate};
  return Writer(DHYANA_MSG_SET_FRAME_RATE, aViewId)
      .Struct(body)
      .Finish(CoalesceKey(DHYANA_MSG_SET_FRAME_RATE, aViewId));
}

OutMessage CloseView(uint32_t aViewId) {
  return Empty(DHYANA_MSG_CLOSE_VIEW, aViewId);
}

OutMessage LoadURI(uint32_t aViewId, const nsACString& aURL) {
  return Writer(DHYANA_MSG_LOAD_URI, aViewId).Str(aURL).Finish();
}

OutMessage GoBack(uint32_t aViewId) { return Empty(DHYANA_MSG_GO_BACK, aViewId); }

OutMessage GoForward(uint32_t aViewId) {
  return Empty(DHYANA_MSG_GO_FORWARD, aViewId);
}

OutMessage Stop(uint32_t aViewId) { return Empty(DHYANA_MSG_STOP, aViewId); }

OutMessage Reload(uint32_t aViewId, bool aBypassCache) {
  DhyanaReload body{aBypassCache ? 1u : 0u};
  return Writer(DHYANA_MSG_RELOAD, aViewId).Struct(body).Finish();
}

OutMessage SetSize(uint32_t aViewId, double aWidth, double aHeight,
                   double aDpr) {
  DhyanaSetSize body{aWidth, aHeight, aDpr};
  return Writer(DHYANA_MSG_SET_SIZE, aViewId)
      .Struct(body)
      .Finish(CoalesceKey(DHYANA_MSG_SET_SIZE, aViewId));
}

OutMessage SetActive(uint32_t aViewId, bool aActive) {
  return Bool(DHYANA_MSG_SET_ACTIVE, aViewId, aActive);
}

OutMessage SetFocus(uint32_t aViewId, bool aFocused) {
  return Bool(DHYANA_MSG_SET_FOCUS, aViewId, aFocused);
}

OutMessage SetZoom(uint32_t aViewId, double aFactor) {
  DhyanaSetZoom body{aFactor};
  return Writer(DHYANA_MSG_SET_ZOOM, aViewId).Struct(body).Finish();
}

OutMessage SetMuted(uint32_t aViewId, bool aMuted) {
  return Bool(DHYANA_MSG_SET_MUTED, aViewId, aMuted);
}

Maybe<OutMessage> Mouse(uint32_t aViewId, const nsACString& aDomType,
                        double aX, double aY, int32_t aButton,
                        uint32_t aModifiers, int32_t aClickCount) {
  uint32_t type;
  if (aDomType.EqualsLiteral("mousedown")) {
    type = DHYANA_MOUSE_DOWN;
  } else if (aDomType.EqualsLiteral("mouseup")) {
    type = DHYANA_MOUSE_UP;
  } else if (aDomType.EqualsLiteral("mousemove")) {
    type = DHYANA_MOUSE_MOVE;
  } else if (aDomType.EqualsLiteral("mouseleave")) {
    type = DHYANA_MOUSE_LEAVE;
  } else if (aDomType.EqualsLiteral("mouseenter")) {
    type = DHYANA_MOUSE_ENTER;
  } else {
    return Nothing();
  }
  DhyanaMouse body{aX, aY, type, aButton, aModifiers, aClickCount};
  // Only moves coalesce: a newer move replaces a queued one, never a click.
  uint64_t key = type == DHYANA_MOUSE_MOVE ? CoalesceKey(DHYANA_MSG_MOUSE, aViewId) : 0;
  return Some(Writer(DHYANA_MSG_MOUSE, aViewId).Struct(body).Finish(key));
}

OutMessage Wheel(uint32_t aViewId, double aX, double aY, double aDeltaX,
                 double aDeltaY, uint32_t aDeltaMode, uint32_t aModifiers) {
  DhyanaWheel body{aX, aY, aDeltaX, aDeltaY, aDeltaMode, aModifiers};
  return Writer(DHYANA_MSG_WHEEL, aViewId).Struct(body).Finish();
}

Maybe<OutMessage> Key(uint32_t aViewId, const nsACString& aDomType,
                      const nsAString& aKey, const nsAString& aCode,
                      uint32_t aKeyCode, const nsAString& aText,
                      uint32_t aModifiers, bool aRepeat) {
  uint32_t type;
  if (aDomType.EqualsLiteral("keydown")) {
    type = DHYANA_KEY_DOWN;
  } else if (aDomType.EqualsLiteral("keyup")) {
    type = DHYANA_KEY_UP;
  } else if (aDomType.EqualsLiteral("keypress")) {
    type = DHYANA_KEY_PRESS;
  } else {
    return Nothing();
  }
  DhyanaKey body{type, aKeyCode, aModifiers, aRepeat ? 1u : 0u};
  return Some(Writer(DHYANA_MSG_KEY, aViewId)
                  .Struct(body)
                  .Str(aKey)
                  .Str(aCode)
                  .Str(aText)
                  .Finish());
}

OutMessage ImeSetComposition(uint32_t aViewId, const nsAString& aText,
                             int32_t aCursor) {
  DhyanaImeSetComposition body{aCursor};
  return Writer(DHYANA_MSG_IME_SET_COMPOSITION, aViewId)
      .Struct(body)
      .Str(aText)
      .Finish();
}

OutMessage ImeCommit(uint32_t aViewId, const nsAString& aText) {
  return Writer(DHYANA_MSG_IME_COMMIT, aViewId).Str(aText).Finish();
}

OutMessage ImeCancel(uint32_t aViewId) {
  return Empty(DHYANA_MSG_IME_CANCEL, aViewId);
}

OutMessage FrameAck(uint32_t aViewId, uint32_t aLayer, uint32_t aGeneration,
                    uint32_t aIndex) {
  DhyanaFrameAck body{aLayer, aGeneration, aIndex};
  return Writer(DHYANA_MSG_FRAME_ACK, aViewId).Struct(body).Finish();
}

OutMessage NewWindowReply(uint32_t aViewId, uint32_t aRequestId, bool aAllow,
                          uint32_t aNewViewId) {
  DhyanaNewWindowReply body{aRequestId, aAllow ? 1u : 0u, aNewViewId};
  return Writer(DHYANA_MSG_NEW_WINDOW_REPLY, aViewId).Struct(body).Finish();
}

OutMessage ShowDevTools(uint32_t aViewId, uint32_t aDevToolsViewId,
                        double aWidth, double aHeight, double aDpr,
                        double aInspectX, double aInspectY) {
  DhyanaShowDevTools body{};
  body.cssWidth = aWidth;
  body.cssHeight = aHeight;
  body.devicePixelRatio = aDpr;
  bool point = aInspectX >= 0 && aInspectY >= 0;
  body.inspectX = point ? aInspectX : DHYANA_DEVTOOLS_NO_POINT;
  body.inspectY = point ? aInspectY : DHYANA_DEVTOOLS_NO_POINT;
  body.devtoolsViewId = aDevToolsViewId;
  body.wantsShared = 0;
  body.frameRate = 0;
  return Writer(DHYANA_MSG_SHOW_DEVTOOLS, aViewId).Struct(body).Finish();
}

OutMessage CloseDevTools(uint32_t aViewId) {
  return Empty(DHYANA_MSG_CLOSE_DEVTOOLS, aViewId);
}

nsTArray<OutMessage> UICommand(uint32_t aViewId, const nsACString& aJSON) {
  nsTArray<OutMessage> out;
  const uint32_t length = aJSON.Length();
  uint32_t pos = 0;
  do {
    uint32_t end = std::min(length, pos + DHYANA_UI_MAX_PIECE);
    // End on a character boundary.
    while (end < length && end > pos && (uint8_t(aJSON.CharAt(end)) & 0xC0) == 0x80) {
      --end;
    }
    DhyanaUI body{end < length ? DHYANA_UI_MORE : 0u};
    out.AppendElement(Writer(DHYANA_MSG_UI_COMMAND, aViewId)
                          .Struct(body)
                          .Str(Substring(aJSON, pos, end - pos))
                          .Finish());
    pos = end;
  } while (pos < length);
  return out;
}

static_assert(uint32_t(MediaAction::Play) == DHYANA_MEDIA_PLAY &&
              uint32_t(MediaAction::EnterPip) == DHYANA_MEDIA_ENTER_PIP);

OutMessage SendMediaAction(uint32_t aViewId, MediaAction aAction,
                           double aValue) {
  DhyanaMediaAction body{uint32_t(aAction), aValue};
  return Writer(DHYANA_MSG_MEDIA_ACTION, aViewId).Struct(body).Finish();
}

OutMessage PipEnter(uint32_t aViewId, double aX, double aY) {
  DhyanaPipEnter body{aX, aY};
  return Writer(DHYANA_MSG_PIP_ENTER, aViewId).Struct(body).Finish();
}

OutMessage PipSize(uint32_t aViewId, uint32_t aWidth, uint32_t aHeight) {
  DhyanaPipSize body{aWidth, aHeight};
  return Writer(DHYANA_MSG_PIP_SIZE, aViewId)
      .Struct(body)
      .Finish(CoalesceKey(DHYANA_MSG_PIP_SIZE, aViewId));
}

OutMessage PipTogglePlayback(uint32_t aViewId) {
  DhyanaPipCommand body{DHYANA_PIP_TOGGLE_PLAYBACK};
  return Writer(DHYANA_MSG_PIP_COMMAND, aViewId).Struct(body).Finish();
}

OutMessage PipClose(uint32_t aViewId, bool aPause) {
  DhyanaPipCommand body{
      uint32_t(aPause ? DHYANA_PIP_CLOSE_AND_PAUSE : DHYANA_PIP_CLOSE)};
  return Writer(DHYANA_MSG_PIP_COMMAND, aViewId).Struct(body).Finish();
}

OutMessage Shutdown() { return Empty(DHYANA_MSG_SHUTDOWN, 0); }

Maybe<OutMessage> AutofillCommand(uint32_t aViewId, const nsACString& aFrameId,
                                  const nsACString& aDocumentId,
                                  const nsACString& aOrigin,
                                  const nsACString& aJson) {
  if (aFrameId.Length() > DHYANA_AUTOFILL_MAX_ID ||
      aDocumentId.Length() > DHYANA_AUTOFILL_MAX_ID ||
      aOrigin.Length() > DHYANA_AUTOFILL_MAX_ORIGIN ||
      aJson.Length() > DHYANA_AUTOFILL_MAX_JSON) {
    return Nothing();
  }
  return Some(Writer(DHYANA_MSG_AUTOFILL_COMMAND, aViewId)
                  .Str(aFrameId)
                  .Str(aDocumentId)
                  .Str(aOrigin)
                  .Str(aJson)
                  .Finish());
}

Maybe<OutMessage> ContextMenuCommand(uint32_t aViewId, uint32_t aRequestId,
                                     const nsACString& aCommand,
                                     const nsACString& aArg) {
  static constexpr struct {
    const char* mName;
    uint32_t mId;
  } kNames[] = {
      {"cancel", DHYANA_CM_CANCEL},
      {"back", DHYANA_CM_BACK},
      {"forward", DHYANA_CM_FORWARD},
      {"reload", DHYANA_CM_RELOAD},
      {"stop", DHYANA_CM_STOP},
      {"undo", DHYANA_CM_UNDO},
      {"redo", DHYANA_CM_REDO},
      {"cut", DHYANA_CM_CUT},
      {"copy", DHYANA_CM_COPY},
      {"paste", DHYANA_CM_PASTE},
      {"pastePlain", DHYANA_CM_PASTE_PLAIN},
      {"delete", DHYANA_CM_DELETE},
      {"selectAll", DHYANA_CM_SELECT_ALL},
      {"replaceMisspelling", DHYANA_CM_REPLACE_MISSPELLING},
      {"addToDictionary", DHYANA_CM_ADD_TO_DICTIONARY},
      {"viewSource", DHYANA_CM_VIEW_SOURCE},
  };
  for (const auto& n : kNames) {
    if (aCommand.EqualsASCII(n.mName)) {
      DhyanaContextMenuCommand body{aRequestId, n.mId};
      return Some(Writer(DHYANA_MSG_CONTEXT_MENU_COMMAND, aViewId)
                      .Struct(body)
                      .Str(aArg)
                      .Finish());
    }
  }
  return Nothing();
}

OutMessage DeviceChooserReply(uint32_t aViewId, uint32_t aRequestId,
                              uint32_t aAction, uint32_t aOptionId) {
  DhyanaDeviceChooserReply body{aRequestId, aAction, aOptionId};
  return Writer(DHYANA_MSG_DEVICE_CHOOSER_REPLY, aViewId).Struct(body).Finish();
}

OutMessage A11yEnable(uint32_t aViewId, bool aEnable) {
  return Bool(DHYANA_MSG_A11Y_ENABLE, aViewId, aEnable);
}

OutMessage CaretBrowsing(uint32_t aViewId, bool aEnable) {
  return Bool(DHYANA_MSG_CARET_BROWSING, aViewId, aEnable);
}

OutMessage A11yAction(uint32_t aViewId, uint32_t aAction, uint32_t aTree,
                      int32_t aNode, int32_t aStart, int32_t aEndNode,
                      int32_t aEnd, const nsAString& aText,
                      const nsAString& aEndText) {
  DhyanaA11yAction body{aAction, aTree, aNode, aStart, aEndNode, aEnd};
  return Writer(DHYANA_MSG_A11Y_ACTION, aViewId)
      .Struct(body)
      .Str(aText)
      .Str(aEndText)
      .Finish();
}

bool Decode(const uint8_t* aData, size_t aLength,
            nsTArray<UniqueFileHandle>&& aFds, InMessage& aOut) {
  using Kind = InMessage::Kind;
  Reader r;
  DhyanaMsgHeader h;
  if (!r.Init(aData, aLength, h)) {
    return false;
  }
  aOut.mViewId = h.viewId;
  switch (h.type) {
    case DHYANA_MSG_HELLO_REPLY: {
      aOut.mKind = Kind::HelloReply;
      auto b = r.Struct<DhyanaHelloReply>();
      aOut.mProtocolVersion = b.protocolVersion;
      aOut.mSharedTextureSupported = b.sharedTextureSupported;
      aOut.mHostPid = int32_t(b.hostPid);
      r.Str(aOut.mCefVersion);
      r.Str(aOut.mChromiumVersion);
      // Optional, after the strings: older hosts don't send it.
      if (!r.Failed() && r.Remaining() >= sizeof(uint32_t)) {
        aOut.mCapabilities = r.Struct<uint32_t>();
      }
      break;
    }
    case DHYANA_MSG_VIEW_CREATED:
      aOut.mKind = Kind::ViewCreated;
      break;
    case DHYANA_MSG_VIEW_CLOSED:
      aOut.mKind = Kind::ViewClosed;
      break;
    case DHYANA_MSG_URL_CHANGED: {
      aOut.mKind = Kind::URLChanged;
      aOut.mIsSameDocument = r.Struct<DhyanaUrlChanged>().isSameDocument;
      r.Str(aOut.mURL);
      break;
    }
    case DHYANA_MSG_TITLE_CHANGED:
      aOut.mKind = Kind::TitleChanged;
      r.Str(aOut.mText);
      break;
    case DHYANA_MSG_FAVICON_CHANGED: {
      aOut.mKind = Kind::FaviconChanged;
      uint32_t count = r.Struct<DhyanaCount>().count;
      for (uint32_t i = 0; i < count && !r.Failed(); ++i) {
        r.Str(*aOut.mURLs.AppendElement());
      }
      break;
    }
    case DHYANA_MSG_LOADING_STATE: {
      aOut.mKind = Kind::LoadingState;
      auto b = r.Struct<DhyanaLoadingState>();
      aOut.mLoading = b.loading;
      aOut.mCanGoBack = b.canGoBack;
      aOut.mCanGoForward = b.canGoForward;
      break;
    }
    case DHYANA_MSG_LOAD_PROGRESS:
      aOut.mKind = Kind::LoadProgress;
      aOut.mProgress = r.Struct<DhyanaLoadProgress>().progress;
      break;
    case DHYANA_MSG_LOAD_ERROR:
      aOut.mKind = Kind::LoadError;
      aOut.mCode = r.Struct<DhyanaLoadError>().code;
      r.Str(aOut.mURL);
      r.Str(aOut.mText);
      break;
    case DHYANA_MSG_HISTORY: {
      aOut.mKind = Kind::History;
      auto b = r.Struct<DhyanaHistory>();
      aOut.mHistoryIndex = b.index;
      aOut.mHistoryTotal = b.totalCount;
      aOut.mHistoryFirst = b.firstIndex;
      for (uint32_t i = 0; i < b.count && !r.Failed(); ++i) {
        HistoryItem* item = aOut.mHistory.AppendElement();
        r.Str(item->mURL);
        r.Str(item->mTitle);
      }
      break;
    }
    case DHYANA_MSG_CURSOR:
      aOut.mKind = Kind::Cursor;
      r.Str(aOut.mURL);
      break;
    case DHYANA_MSG_STATUS:
      aOut.mKind = Kind::Status;
      r.Str(aOut.mText);
      break;
    case DHYANA_MSG_AUDIO:
      aOut.mKind = Kind::Audio;
      aOut.mFlag = r.Struct<DhyanaBool>().value;
      break;
    case DHYANA_MSG_NEW_WINDOW_REQUEST: {
      aOut.mKind = Kind::NewWindowRequest;
      auto b = r.Struct<DhyanaNewWindowRequest>();
      aOut.mRequestId = b.requestId;
      aOut.mUserGesture = b.userGesture;
      r.Str(aOut.mURL);
      r.Str(aOut.mDisposition);
      break;
    }
    case DHYANA_MSG_CONTEXT_MENU: {
      aOut.mKind = Kind::ContextMenu;
      auto b = r.Struct<DhyanaContextMenu>();
      aOut.mX = b.x;
      aOut.mY = b.y;
      aOut.mRequestId = b.requestId;
      aOut.mIsLink = b.typeFlags & DHYANA_CM_TYPE_LINK;
      aOut.mIsMedia = b.typeFlags & DHYANA_CM_TYPE_MEDIA;
      aOut.mIsImage = b.mediaType == DHYANA_CM_MEDIA_IMAGE;
      aOut.mIsVideo = b.mediaType == DHYANA_CM_MEDIA_VIDEO;
      aOut.mIsSelection = b.typeFlags & DHYANA_CM_TYPE_SELECTION;
      aOut.mIsEditable = b.typeFlags & DHYANA_CM_TYPE_EDITABLE;
      aOut.mCanUndo = b.editFlags & DHYANA_CM_EDIT_CAN_UNDO;
      aOut.mCanRedo = b.editFlags & DHYANA_CM_EDIT_CAN_REDO;
      aOut.mCanCut = b.editFlags & DHYANA_CM_EDIT_CAN_CUT;
      aOut.mCanCopy = b.editFlags & DHYANA_CM_EDIT_CAN_COPY;
      aOut.mCanPaste = b.editFlags & DHYANA_CM_EDIT_CAN_PASTE;
      aOut.mCanDelete = b.editFlags & DHYANA_CM_EDIT_CAN_DELETE;
      aOut.mCanSelectAll = b.editFlags & DHYANA_CM_EDIT_CAN_SELECT_ALL;
      aOut.mLinkTruncated = b.truncated & DHYANA_CM_TRUNCATED_LINK;
      aOut.mSrcTruncated = b.truncated & DHYANA_CM_TRUNCATED_SRC;
      r.Str(aOut.mLinkURL);
      r.Str(aOut.mTitleText);
      r.Str(aOut.mSrcURL);
      r.Str(aOut.mURL);
      r.Str(aOut.mFrameURL);
      r.Str(aOut.mText);
      r.Str(aOut.mMisspelledWord);
      uint32_t count = std::min(b.suggestionCount, DHYANA_CM_MAX_SUGGESTIONS);
      for (uint32_t i = 0; i < count && !r.Failed(); ++i) {
        r.Str(*aOut.mSuggestions.AppendElement());
      }
      break;
    }
    case DHYANA_MSG_DEVICE_CHOOSER_SHOW:
    case DHYANA_MSG_DEVICE_CHOOSER_UPDATE:
    case DHYANA_MSG_DEVICE_CHOOSER_CLOSE:
      // Decoded by CefDeviceChooser.cpp.
      aOut.mKind = Kind::DeviceChooser;
      aOut.mRawType = h.type;
      r.Rest(aOut.mRaw);
      break;
    case DHYANA_MSG_CONTEXT_MENU_CLOSED:
      aOut.mKind = Kind::ContextMenuClosed;
      aOut.mRequestId = r.Struct<DhyanaContextMenuClosed>().requestId;
      break;
    case DHYANA_MSG_CHECK_NAVIGATION:
    case DHYANA_MSG_CLEAR_DATA_DONE:
    case DHYANA_MSG_SECURITY_STATE:
    case DHYANA_MSG_CHECK_TRACKER: {
      aOut.mKind = Kind::Privacy;
      aOut.mPrivacyType = h.type;
      auto b = r.Struct<DhyanaPrivacy>();
      aOut.mRequestId = b.requestId;
      aOut.mPrivacyValue = b.value;
      r.Str(aOut.mURL);
      break;
    }
    case DHYANA_MSG_UI_EVENT:
      aOut.mKind = Kind::UIEvent;
      aOut.mFlag = r.Struct<DhyanaUI>().flags & DHYANA_UI_MORE;
      r.Str(aOut.mUIText);
      break;
    case DHYANA_MSG_EME_BLOCKED:
      aOut.mKind = Kind::EmeBlocked;
      aOut.mFlag = r.Struct<DhyanaEmeBlocked>().isMainFrame;
      r.Str(aOut.mKeySystem);
      r.Str(aOut.mFrameURL);
      break;
    case DHYANA_MSG_MEDIA_SESSION: {
      aOut.mKind = Kind::MediaSession;
      auto b = r.Struct<DhyanaMediaSession>();
      MediaState& m = aOut.mMedia;
      m.mControllable = b.flags & DHYANA_MEDIA_CONTROLLABLE;
      m.mPlaying = b.flags & DHYANA_MEDIA_PLAYING;
      m.mActions = b.actions;
      m.mHasPosition = (b.flags & DHYANA_MEDIA_HAS_POSITION) &&
                       std::isfinite(b.duration) &&
                       std::isfinite(b.position) && std::isfinite(b.rate);
      m.mDuration = b.duration;
      m.mPosition = b.position;
      m.mRate = b.rate;
      r.Str(m.mTitle);
      r.Str(m.mArtist);
      r.Str(m.mAlbum);
      uint32_t count = std::min(b.artworkCount, DHYANA_MEDIA_MAX_ARTWORK);
      for (uint32_t i = 0; i < count && !r.Failed(); ++i) {
        MediaState::Artwork* image = m.mArtwork.AppendElement();
        r.Str(image->mSrc);
        r.Str(image->mType);
        r.Str(image->mSizes);
      }
      break;
    }
    case DHYANA_MSG_PIP_STATE: {
      aOut.mKind = Kind::PipState;
      auto b = r.Struct<DhyanaPipState>();
      aOut.mFlag = b.active;
      aOut.mPlaying = b.playing;
      aOut.mWidth = b.videoWidth;
      aOut.mHeight = b.videoHeight;
      break;
    }
    case DHYANA_MSG_AUTOFILL_EVENT: {
      aOut.mKind = Kind::AutofillEvent;
      auto b = r.Struct<DhyanaAutofillEvent>();
      aOut.mAutofillKind = b.kind;
      aOut.mX = b.x;
      aOut.mY = b.y;
      aOut.mRectWidth = b.width;
      aOut.mRectHeight = b.height;
      r.Str(aOut.mFrameId);
      r.Str(aOut.mDocumentId);
      r.Str(aOut.mOrigin);
      r.Str(aOut.mAncestorOrigins);
      r.Str(aOut.mJson);
      break;
    }
    case DHYANA_MSG_RENDERER_GONE: {
      aOut.mKind = Kind::RendererGone;
      auto b = r.Struct<DhyanaRendererGone>();
      aOut.mReason.Assign(RendererGoneReason(b.status));
      aOut.mCode = b.errorCode;
      r.Str(aOut.mText);
      break;
    }
    case DHYANA_MSG_FRAME_SHM_SETUP: {
      aOut.mKind = Kind::FrameShmSetup;
      auto b = r.Struct<DhyanaFrameShmSetup>();
      aOut.mLayer = b.layer;
      aOut.mGeneration = b.generation;
      aOut.mWidth = b.width;
      aOut.mHeight = b.height;
      aOut.mStride = b.stride;
      aOut.mFormat = b.format;
      aOut.mHalfSize = b.halfSize;
      if (aFds.Length() != 1) {
        return false;
      }
      break;
    }
    case DHYANA_MSG_FRAME_SHM: {
      aOut.mKind = Kind::FrameShm;
      auto b = r.Struct<DhyanaFrameShm>();
      aOut.mLayer = b.layer;
      aOut.mGeneration = b.generation;
      aOut.mIndex = b.half;
      r.Rects(b.rectCount, aOut.mDirty);
      break;
    }
    case DHYANA_MSG_FRAME_DMABUF_SETUP: {
      aOut.mKind = Kind::FrameDmabufSetup;
      auto b = r.Struct<DhyanaFrameDmabufSetup>();
      aOut.mLayer = b.layer;
      aOut.mGeneration = b.generation;
      aOut.mIndex = b.slot;
      aOut.mRingSize = b.ringSize;
      aOut.mWidth = b.width;
      aOut.mHeight = b.height;
      aOut.mFormat = b.fourcc;
      aOut.mModifier = b.modifier;
      if (b.planeCount < 1 || b.planeCount > 4 ||
          aFds.Length() != b.planeCount) {
        return false;
      }
      for (uint32_t i = 0; i < b.planeCount; ++i) {
        aOut.mPlanes.AppendElement(
            DmabufPlane{b.planes[i].stride, b.planes[i].offset});
      }
      break;
    }
    case DHYANA_MSG_FRAME_DMABUF: {
      aOut.mKind = Kind::FrameDmabuf;
      auto b = r.Struct<DhyanaFrameDmabuf>();
      aOut.mLayer = b.layer;
      aOut.mGeneration = b.generation;
      aOut.mIndex = b.slot;
      r.Rects(b.rectCount, aOut.mDirty);
      if (aFds.Length() > 1) {
        return false;  // at most a fence
      }
      break;
    }
    case DHYANA_MSG_POPUP_SHOW:
      aOut.mKind = Kind::PopupShow;
      break;
    case DHYANA_MSG_POPUP_HIDE:
      aOut.mKind = Kind::PopupHide;
      break;
    case DHYANA_MSG_POPUP_RECT: {
      aOut.mKind = Kind::PopupRect;
      auto b = r.Struct<DhyanaRectF>();
      aOut.mX = b.x;
      aOut.mY = b.y;
      aOut.mRectWidth = b.width;
      aOut.mRectHeight = b.height;
      break;
    }
    case DHYANA_MSG_IME_RANGE: {
      aOut.mKind = Kind::ImeRange;
      auto b = r.Struct<DhyanaImeRange>();
      aOut.mX = b.caret.x;
      aOut.mY = b.caret.y;
      aOut.mRectWidth = b.caret.width;
      aOut.mRectHeight = b.caret.height;
      break;
    }
    case DHYANA_MSG_A11Y_UPDATE: {
      aOut.mKind = Kind::A11yUpdate;
      auto b = r.Struct<DhyanaA11yUpdate>();
      aOut.mIsFirst = b.flags & DHYANA_A11Y_FIRST;
      aOut.mIsLast = b.flags & DHYANA_A11Y_LAST;
      if (!r.Failed()) {
        r.Rest(aOut.mBytes);
      }
      break;
    }
    default:
      aOut.mKind = Kind::Unknown;
      return true;
  }
  if (r.Failed() || aOut.mLayer >= kLayerCount) {
    return false;
  }
  aOut.mFds = std::move(aFds);
  return true;
}

}  // namespace zen::cefhost
