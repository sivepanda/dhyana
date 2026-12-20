/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Device choosers (WebUSB, WebHID, Web Serial, Web Bluetooth) for Gecko's
// picker: DEVICE_CHOOSER_* in ../HOST_PROTOCOL.md.
//
// Needs CEF built with patches/cef-device-chooser.patch, which adds
// CefPermissionHandler::OnShowDeviceChooser and defines
// CEF_HAS_DEVICE_CHOOSER. Against a stock CEF this compiles to stubs, the
// host reports no DHANYA_HOST_FEATURE_DEVICE_CHOOSER, and Chromium cancels
// every chooser itself (requestDevice() rejects with NotFoundError).

#ifndef DhanyaHostDevices_h
#define DhanyaHostDevices_h

#include <stdint.h>

#include "DhanyaHostProtocol.h"
#include "include/cef_browser.h"
#include "include/cef_permission_handler.h"

namespace dhanya {

// True when the patched CEF API is compiled in.
constexpr bool kDeviceChoosersSupported =
#if defined(CEF_HAS_DEVICE_CHOOSER)
    true;
#else
    false;
#endif

class HostDeviceChooser;

// A view's current chooser (at most one). UI thread.
class DeviceChooserSlot {
 public:
  DeviceChooserSlot() = default;
  ~DeviceChooserSlot();
  DeviceChooserSlot(const DeviceChooserSlot&) = delete;
  DeviceChooserSlot& operator=(const DeviceChooserSlot&) = delete;

#if defined(CEF_HAS_DEVICE_CHOOSER)
  // CefPermissionHandler::OnShowDeviceChooser. Returns false to let CEF
  // cancel the chooser (no view id, or the message did not fit).
  bool Show(uint32_t aViewId, cef_device_chooser_type_t aType,
            const CefString& aOrigin, CefRefPtr<CefDeviceChooser> aChooser);
#endif

  // DEVICE_CHOOSER_REPLY from Gecko.
  void Reply(const DhanyaDeviceChooserReply& aReply);

  // Cancels the chooser, e.g. when the view closes; sends
  // DEVICE_CHOOSER_CLOSE if aNotify.
  void Drop(bool aNotify, const char* aWhy);

 private:
  CefRefPtr<HostDeviceChooser> mCurrent;
};

}  // namespace dhanya

#endif
