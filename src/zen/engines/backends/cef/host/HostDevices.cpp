/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostDevices.h"

#include <string>
#include <vector>

#include "HostCommon.h"

namespace dhanya {

#if defined(CEF_HAS_DEVICE_CHOOSER)

namespace {

uint32_t gNextChooserId = 0;

uint32_t KindOf(cef_device_chooser_type_t aType) {
  switch (aType) {
    case CEF_DEVICE_CHOOSER_TYPE_USB:
      return DHANYA_DC_KIND_USB;
    case CEF_DEVICE_CHOOSER_TYPE_HID:
      return DHANYA_DC_KIND_HID;
    case CEF_DEVICE_CHOOSER_TYPE_SERIAL:
      return DHANYA_DC_KIND_SERIAL;
    case CEF_DEVICE_CHOOSER_TYPE_BLUETOOTH:
      return DHANYA_DC_KIND_BLUETOOTH;
    case CEF_DEVICE_CHOOSER_TYPE_BLUETOOTH_SCANNING:
      return DHANYA_DC_KIND_BLUETOOTH_SCAN;
    default:
      return DHANYA_DC_KIND_OTHER;
  }
}

// Cut to aMax bytes on a UTF-8 character boundary.
std::string CapUtf8(std::string aStr, size_t aMax) {
  if (aStr.size() <= aMax) return aStr;
  size_t n = aMax;
  while (n > 0 && (uint8_t(aStr[n]) & 0xC0) == 0x80) --n;
  aStr.resize(n);
  return aStr;
}

}  // namespace

// Mirrors Chromium's index-based option list with stable ids, so that a
// reply naming a device that has gone in the meantime can't select its
// neighbour.
class HostDeviceChooser final : public CefDeviceChooserObserver {
 public:
  HostDeviceChooser(uint32_t aViewId, uint32_t aKind,
                    CefRefPtr<CefDeviceChooser> aChooser)
      : mViewId(aViewId), mKind(aKind), mChooser(aChooser) {
    mRequestId = ++gNextChooserId;
    if (!mRequestId) mRequestId = ++gNextChooserId;
  }

  uint32_t RequestId() const { return mRequestId; }
  bool Done() const { return !mChooser; }

  bool Start(const std::string& aOrigin) {
    if (!mChooser->IsAdapterEnabled()) mState |= DHANYA_DC_STATE_ADAPTER_OFF;
    size_t count = mChooser->GetOptionCount();
    for (size_t i = 0; i < count; ++i) mIds.push_back(NextId());
    size_t initial = count < DHANYA_DC_MAX_INITIAL ? count : DHANYA_DC_MAX_INITIAL;

    Msg msg(DHANYA_MSG_DEVICE_CHOOSER_SHOW, mViewId);
    msg.Struct(DhanyaDeviceChooserShow{mRequestId, mKind, mState,
                                       uint32_t(initial)})
        .Str(aOrigin);
    for (size_t i = 0; i < initial; ++i) {
      msg.Struct(Option(i)).Str(Name(i));
    }
    if (!msg.Send()) return false;
    for (size_t i = initial; i < count; ++i) {
      SendOption(DHANYA_DC_UPDATE_ADD, i);
    }
    Log(1, "view %u: device chooser %u (kind %u, %s), %zu option(s)", mViewId,
        mRequestId, mKind, aOrigin.c_str(), count);
    mChooser->SetObserver(this);
    return true;
  }

  void Reply(const DhanyaDeviceChooserReply& aReply) {
    if (Done()) return;
    if (aReply.action == DHANYA_DC_REPLY_RESCAN) {
      Log(1, "view %u: device chooser %u rescan", mViewId, mRequestId);
      mChooser->Refresh();
      return;
    }
    auto chooser = Finish();
    if (aReply.action == DHANYA_DC_REPLY_SELECT &&
        mKind == DHANYA_DC_KIND_BLUETOOTH_SCAN) {
      Log(1, "view %u: device chooser %u -> allow scanning", mViewId,
          mRequestId);
      chooser->Select(0);
      return;
    }
    if (aReply.action == DHANYA_DC_REPLY_SELECT) {
      for (size_t i = 0; i < mIds.size(); ++i) {
        if (mIds[i] == aReply.optionId) {
          Log(1, "view %u: device chooser %u -> option %u (index %zu)",
              mViewId, mRequestId, aReply.optionId, i);
          chooser->Select(i);
          return;
        }
      }
      Log(1, "view %u: device chooser %u: option %u is gone; cancelling",
          mViewId, mRequestId, aReply.optionId);
    } else {
      Log(1, "view %u: device chooser %u -> cancel", mViewId, mRequestId);
    }
    chooser->Cancel();
  }

  void Drop(bool aNotify, const char* aWhy) {
    if (Done()) return;
    Log(1, "view %u: device chooser %u dropped (%s)", mViewId, mRequestId,
        aWhy);
    Finish()->Cancel();
    if (aNotify) SendClose();
  }

  // CefDeviceChooserObserver
  void OnOptionsInitialized() override {
    if (Done()) return;
    // Resync: Chromium may have replaced the list wholesale.
    for (uint32_t id : mIds) SendRemove(id);
    mIds.clear();
    size_t count = mChooser->GetOptionCount();
    for (size_t i = 0; i < count; ++i) {
      mIds.push_back(NextId());
      SendOption(DHANYA_DC_UPDATE_ADD, i);
    }
    SetState(mState | DHANYA_DC_STATE_INITIALIZED);
  }
  void OnOptionAdded(size_t aIndex) override {
    if (Done() || aIndex > mIds.size()) return;
    mIds.insert(mIds.begin() + aIndex, NextId());
    SendOption(DHANYA_DC_UPDATE_ADD, aIndex);
  }
  void OnOptionRemoved(size_t aIndex) override {
    if (Done() || aIndex >= mIds.size()) return;
    SendRemove(mIds[aIndex]);
    mIds.erase(mIds.begin() + aIndex);
  }
  void OnOptionUpdated(size_t aIndex) override {
    if (Done() || aIndex >= mIds.size()) return;
    SendOption(DHANYA_DC_UPDATE_CHANGE, aIndex);
  }
  void OnAdapterEnabledChanged(bool aEnabled) override {
    SetState(aEnabled ? mState & ~DHANYA_DC_STATE_ADAPTER_OFF
                      : mState | DHANYA_DC_STATE_ADAPTER_OFF);
  }
  void OnRefreshStateChanged(bool aRefreshing) override {
    SetState(aRefreshing ? mState | DHANYA_DC_STATE_SCANNING
                         : mState & ~DHANYA_DC_STATE_SCANNING);
  }
  void OnClosed() override {
    if (Done()) return;
    Log(1, "view %u: device chooser %u closed by Chromium", mViewId,
        mRequestId);
    mChooser = nullptr;
    SendClose();
  }

 private:
  uint32_t NextId() {
    if (!++mNextId) ++mNextId;
    return mNextId;
  }

  CefRefPtr<CefDeviceChooser> Finish() {
    auto chooser = mChooser;
    mChooser = nullptr;
    chooser->SetObserver(nullptr);
    return chooser;
  }

  DhanyaDeviceOption Option(size_t aIndex) {
    DhanyaDeviceOption o{};
    o.id = mIds[aIndex];
    o.signal = mChooser->GetOptionSignalStrength(aIndex);
    if (mChooser->IsOptionPaired(aIndex)) o.flags |= DHANYA_DC_OPTION_PAIRED;
    if (mChooser->IsOptionConnected(aIndex)) {
      o.flags |= DHANYA_DC_OPTION_CONNECTED;
    }
    return o;
  }

  std::string Name(size_t aIndex) {
    return CapUtf8(mChooser->GetOptionName(aIndex).ToString(),
                   DHANYA_DC_MAX_NAME);
  }

  void SendOption(uint32_t aOp, size_t aIndex) {
    DhanyaDeviceChooserUpdate u{};
    u.requestId = mRequestId;
    u.op = aOp;
    u.option = Option(aIndex);
    Msg(DHANYA_MSG_DEVICE_CHOOSER_UPDATE, mViewId)
        .Struct(u)
        .Str(Name(aIndex))
        .Send();
  }

  void SendRemove(uint32_t aId) {
    DhanyaDeviceChooserUpdate u{};
    u.requestId = mRequestId;
    u.op = DHANYA_DC_UPDATE_REMOVE;
    u.option.id = aId;
    u.option.signal = -1;
    Msg(DHANYA_MSG_DEVICE_CHOOSER_UPDATE, mViewId).Struct(u).Send();
  }

  void SetState(uint32_t aState) {
    if (Done() || aState == mState) return;
    mState = aState;
    DhanyaDeviceChooserUpdate u{};
    u.requestId = mRequestId;
    u.op = DHANYA_DC_UPDATE_STATE;
    u.state = mState;
    u.option.signal = -1;
    Msg(DHANYA_MSG_DEVICE_CHOOSER_UPDATE, mViewId).Struct(u).Send();
  }

  void SendClose() {
    Msg(DHANYA_MSG_DEVICE_CHOOSER_CLOSE, mViewId)
        .Struct(DhanyaDeviceChooserClose{mRequestId})
        .Send();
  }

  const uint32_t mViewId;
  const uint32_t mKind;
  uint32_t mRequestId = 0;
  uint32_t mState = 0;
  uint32_t mNextId = 0;
  std::vector<uint32_t> mIds;
  CefRefPtr<CefDeviceChooser> mChooser;  // null once answered or closed

  IMPLEMENT_REFCOUNTING(HostDeviceChooser);
};

bool DeviceChooserSlot::Show(uint32_t aViewId, cef_device_chooser_type_t aType,
                             const CefString& aOrigin,
                             CefRefPtr<CefDeviceChooser> aChooser) {
  Drop(true, "replaced");
  if (!aViewId) return false;
  CefRefPtr<HostDeviceChooser> chooser =
      new HostDeviceChooser(aViewId, KindOf(aType), aChooser);
  if (!chooser->Start(aOrigin.ToString())) {
    Log(0, "view %u: device chooser did not fit a message", aViewId);
    return false;
  }
  mCurrent = chooser;
  return true;
}

void DeviceChooserSlot::Reply(const DhanyaDeviceChooserReply& aReply) {
  if (!mCurrent || mCurrent->RequestId() != aReply.requestId) {
    Log(1, "stale device chooser reply for %u", aReply.requestId);
    return;
  }
  mCurrent->Reply(aReply);
  if (mCurrent->Done()) mCurrent = nullptr;
}

void DeviceChooserSlot::Drop(bool aNotify, const char* aWhy) {
  if (mCurrent) mCurrent->Drop(aNotify, aWhy);
  mCurrent = nullptr;
}

#else  // !CEF_HAS_DEVICE_CHOOSER

class HostDeviceChooser : public CefBaseRefCounted {
  IMPLEMENT_REFCOUNTING(HostDeviceChooser);
};

void DeviceChooserSlot::Reply(const DhanyaDeviceChooserReply& aReply) {
  Log(1, "device chooser reply %u, but CEF has no device choosers",
      aReply.requestId);
}

void DeviceChooserSlot::Drop(bool, const char*) {}

#endif

// Out of line: HostDeviceChooser is incomplete in the header.
DeviceChooserSlot::DeviceChooserSlot() = default;
DeviceChooserSlot::~DeviceChooserSlot() { Drop(false, "view destroyed"); }

}  // namespace dhanya
