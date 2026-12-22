/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Device choosers (WebUSB, WebHID, Web Serial, Web Bluetooth) of a CefView:
// DEVICE_CHOOSER_* messages become nsIZenEngineDeviceChooserDelegate calls,
// and deviceChooserReply() goes back as DEVICE_CHOOSER_REPLY. Kept out of
// CefView.cpp, which only dispatches here. See HOST_PROTOCOL.md.

#include "CefView.h"
#include "CefHostMessages.h"
#include "DhanyaHostIpc.h"
#include "DhanyaHostProtocol.h"
#include "js/Array.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/Logging.h"
#include "mozilla/dom/ScriptSettings.h"
#include "nsIZenEngineSurface.h"
#include "xpcpublic.h"

namespace zen {

using mozilla::dom::AutoJSAPI;

static mozilla::LazyLogModule gChooserLog("ZenCefHost");
#define CHOOSER_LOG(...) \
  MOZ_LOG(gChooserLog, mozilla::LogLevel::Debug, (__VA_ARGS__))

namespace {

const char* KindName(uint32_t aKind) {
  switch (aKind) {
    case DHANYA_DC_KIND_USB:
      return "usb";
    case DHANYA_DC_KIND_HID:
      return "hid";
    case DHANYA_DC_KIND_SERIAL:
      return "serial";
    case DHANYA_DC_KIND_BLUETOOTH:
      return "bluetooth";
    case DHANYA_DC_KIND_BLUETOOTH_SCAN:
      return "bluetooth-scan";
    default:
      return "other";
  }
}

bool Define(JSContext* aCx, JS::Handle<JSObject*> aObj, const char* aName,
            JS::Handle<JS::Value> aValue) {
  return JS_DefineProperty(aCx, aObj, aName, aValue, JSPROP_ENUMERATE);
}

bool DefineNumber(JSContext* aCx, JS::Handle<JSObject*> aObj,
                  const char* aName, double aValue) {
  JS::Rooted<JS::Value> v(aCx, JS::NumberValue(aValue));
  return Define(aCx, aObj, aName, v);
}

bool DefineBool(JSContext* aCx, JS::Handle<JSObject*> aObj, const char* aName,
                bool aValue) {
  JS::Rooted<JS::Value> v(aCx, JS::BooleanValue(aValue));
  return Define(aCx, aObj, aName, v);
}

bool DefineUTF8(JSContext* aCx, JS::Handle<JSObject*> aObj, const char* aName,
                const char* aStr, uint32_t aLen) {
  NS_ConvertUTF8toUTF16 str(aStr, aLen);
  JS::Rooted<JS::Value> v(aCx);
  return xpc::NonVoidStringToJsval(aCx, str, &v) && Define(aCx, aObj, aName, v);
}

bool DefineState(JSContext* aCx, JS::Handle<JSObject*> aObj, uint32_t aState) {
  return DefineBool(aCx, aObj, "adapterOff",
                    aState & DHANYA_DC_STATE_ADAPTER_OFF) &&
         DefineBool(aCx, aObj, "scanning", aState & DHANYA_DC_STATE_SCANNING) &&
         DefineBool(aCx, aObj, "initialized",
                    aState & DHANYA_DC_STATE_INITIALIZED);
}

/** Reads one DhanyaDeviceOption (+ name if aWithName) into a JS object. */
JSObject* ReadOption(JSContext* aCx, DhanyaReader& aR,
                     const DhanyaDeviceOption& aOption, bool aWithName) {
  JS::Rooted<JSObject*> obj(aCx, JS_NewPlainObject(aCx));
  if (!obj || !DefineNumber(aCx, obj, "id", aOption.id)) {
    return nullptr;
  }
  if (!aWithName) {
    return obj;
  }
  const char* name;
  uint32_t len;
  dhanya_read_str(&aR, &name, &len);
  if (aR.error || !DefineUTF8(aCx, obj, "name", name, len) ||
      !DefineNumber(aCx, obj, "signal", aOption.signal) ||
      !DefineBool(aCx, obj, "paired",
                  aOption.flags & DHANYA_DC_OPTION_PAIRED) ||
      !DefineBool(aCx, obj, "connected",
                  aOption.flags & DHANYA_DC_OPTION_CONNECTED)) {
    return nullptr;
  }
  return obj;
}

}  // namespace

void CefView::HandleDeviceChooser(const cefhost::InMessage& aMsg) {
  DhanyaReader r{aMsg.mRaw.Elements(), uint32_t(aMsg.mRaw.Length()), 0, 0};
  nsCOMPtr<nsIZenEngineDeviceChooserDelegate> delegate =
      do_QueryInterface(mDelegate);

  if (aMsg.mRawType == DHANYA_MSG_DEVICE_CHOOSER_CLOSE) {
    DhanyaDeviceChooserClose c;
    dhanya_read_struct(&r, &c, sizeof c);
    CHOOSER_LOG("view %u: host closed device chooser %u", mId, c.requestId);
    if (!r.error && mChooserRequest == mozilla::Some(c.requestId)) {
      mChooserRequest.reset();
      if (delegate) {
        delegate->OnDeviceChooserClosed(c.requestId);
      }
    }
    return;
  }

  AutoJSAPI jsapi;
  if (!jsapi.Init(xpc::PrivilegedJunkScope())) {
    return;
  }
  JSContext* cx = jsapi.cx();
  JS::Rooted<JSObject*> obj(cx, JS_NewPlainObject(cx));
  if (!obj) {
    return;
  }

  if (aMsg.mRawType == DHANYA_MSG_DEVICE_CHOOSER_SHOW) {
    DhanyaDeviceChooserShow s;
    dhanya_read_struct(&r, &s, sizeof s);
    const char* origin;
    uint32_t originLen;
    dhanya_read_str(&r, &origin, &originLen);
    if (r.error) {
      CHOOSER_LOG("view %u: malformed device chooser", mId);
      return;
    }
    CHOOSER_LOG("view %u: device chooser %u (%s), %u option(s)", mId,
                s.requestId, KindName(s.kind), s.optionCount);
    // The host replaced any older one itself (and closed it).
    mChooserRequest = mozilla::Some(s.requestId);
    auto cancel = [&] {
      Send(cefhost::DeviceChooserReply(mId, s.requestId,
                                       DHANYA_DC_REPLY_CANCEL, 0));
      mChooserRequest.reset();
    };
    if (!delegate || !Alive()) {
      cancel();
      return;
    }
    uint32_t count = std::min(s.optionCount, DHANYA_DC_MAX_INITIAL);
    JS::Rooted<JSObject*> options(cx, JS::NewArrayObject(cx, count));
    JS::Rooted<JS::Value> kind(cx);
    bool ok = options &&
              xpc::NonVoidStringToJsval(cx, NS_ConvertASCIItoUTF16(
                                                KindName(s.kind)),
                                        &kind);
    for (uint32_t i = 0; ok && i < count; ++i) {
      DhanyaDeviceOption o;
      dhanya_read_struct(&r, &o, sizeof o);
      JS::Rooted<JSObject*> opt(cx, r.error ? nullptr
                                            : ReadOption(cx, r, o, true));
      ok = opt && JS_DefineElement(cx, options, i, opt, JSPROP_ENUMERATE);
    }
    JS::Rooted<JS::Value> optionsVal(
        cx, options ? JS::ObjectValue(*options) : JS::UndefinedValue());
    ok = ok && DefineNumber(cx, obj, "requestId", s.requestId) &&
         Define(cx, obj, "kind", kind) &&
         DefineUTF8(cx, obj, "origin", origin, originLen) &&
         DefineState(cx, obj, s.state) && Define(cx, obj, "options", optionsVal);
    JS::Rooted<JS::Value> val(cx, JS::ObjectValue(*obj));
    if (!ok || NS_FAILED(delegate->OnDeviceChooser(val))) {
      cancel();
    }
    return;
  }

  if (aMsg.mRawType == DHANYA_MSG_DEVICE_CHOOSER_UPDATE) {
    DhanyaDeviceChooserUpdate u;
    dhanya_read_struct(&r, &u, sizeof u);
    if (r.error || mChooserRequest != mozilla::Some(u.requestId) ||
        !delegate) {
      return;
    }
    static const char* const kOps[] = {"add", "remove", "change", "state"};
    if (u.op >= std::size(kOps)) {
      return;
    }
    JS::Rooted<JS::Value> op(cx);
    bool ok = xpc::NonVoidStringToJsval(
                  cx, NS_ConvertASCIItoUTF16(kOps[u.op]), &op) &&
              DefineNumber(cx, obj, "requestId", u.requestId) &&
              Define(cx, obj, "op", op);
    if (u.op == DHANYA_DC_UPDATE_STATE) {
      ok = ok && DefineState(cx, obj, u.state);
    } else {
      JS::Rooted<JSObject*> opt(
          cx, ok ? ReadOption(cx, r, u.option, u.op != DHANYA_DC_UPDATE_REMOVE)
                 : nullptr);
      JS::Rooted<JS::Value> optVal(
          cx, opt ? JS::ObjectValue(*opt) : JS::UndefinedValue());
      ok = opt && Define(cx, obj, "option", optVal);
    }
    if (ok) {
      JS::Rooted<JS::Value> val(cx, JS::ObjectValue(*obj));
      delegate->OnDeviceChooserUpdate(val);
    }
  }
}

NS_IMETHODIMP
CefView::DeviceChooserReply(uint32_t aRequestId, const nsACString& aAction,
                            uint32_t aOptionId) {
  uint32_t action;
  if (aAction.EqualsLiteral("select")) {
    action = DHANYA_DC_REPLY_SELECT;
  } else if (aAction.EqualsLiteral("cancel")) {
    action = DHANYA_DC_REPLY_CANCEL;
  } else if (aAction.EqualsLiteral("rescan")) {
    action = DHANYA_DC_REPLY_RESCAN;
  } else {
    return NS_ERROR_INVALID_ARG;
  }
  if (mChooserRequest != mozilla::Some(aRequestId)) {
    CHOOSER_LOG("view %u: late device chooser answer %u", mId, aRequestId);
    return NS_OK;
  }
  CHOOSER_LOG("view %u: device chooser %u -> %s %u", mId, aRequestId,
              PromiseFlatCString(aAction).get(), aOptionId);
  if (action != DHANYA_DC_REPLY_RESCAN) {
    mChooserRequest.reset();
  }
  if (Alive()) {
    Send(cefhost::DeviceChooserReply(mId, aRequestId, action, aOptionId));
  }
  return NS_OK;
}

}  // namespace zen
