/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsZenMockView.h"

#include <cmath>

#include "js/Array.h"
#include "js/Conversions.h"
#include "js/JSON.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/dom/Promise.h"
#include "nsJSUtils.h"
#include "nsThreadUtils.h"

namespace zen {

using mozilla::dom::Promise;

namespace {

/** Appends aValue as a JSON string literal, quotes included. */
void AppendJSONString(nsACString& aOut, const nsACString& aValue) {
  aOut.Append('"');
  const char* const end = aValue.EndReading();
  for (const char* it = aValue.BeginReading(); it != end; ++it) {
    const char c = *it;
    switch (c) {
      case '"':
        aOut.AppendLiteral("\\\"");
        break;
      case '\\':
        aOut.AppendLiteral("\\\\");
        break;
      case '\n':
        aOut.AppendLiteral("\\n");
        break;
      case '\r':
        aOut.AppendLiteral("\\r");
        break;
      case '\t':
        aOut.AppendLiteral("\\t");
        break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          aOut.AppendPrintf("\\u%04x", static_cast<unsigned>(c));
        } else {
          aOut.Append(c);
        }
    }
  }
  aOut.Append('"');
}

void AppendJSONString(nsACString& aOut, const nsAString& aValue) {
  AppendJSONString(aOut, NS_ConvertUTF16toUTF8(aValue));
}

/** Appends `"name":` to a JSON object under construction. */
void AppendKey(nsACString& aOut, const char* aName) {
  aOut.Append(',');
  AppendJSONString(aOut, nsDependentCString(aName));
  aOut.Append(':');
}

void AppendNumber(nsACString& aOut, double aValue) {
  if (std::isfinite(aValue)) {
    aOut.AppendFloat(aValue);
  } else {
    aOut.AppendLiteral("null");
  }
}

/** Reads the arguments of an emit() call. */
class EmitArgs {
 public:
  EmitArgs(JSContext* aCx, JS::Handle<JSObject*> aArray, uint32_t aLength)
      : mCx(aCx), mArray(aArray), mLength(aLength) {}

  bool Get(uint32_t aIndex, JS::MutableHandle<JS::Value> aValue) {
    if (aIndex >= mLength) {
      aValue.setUndefined();
      return true;
    }
    return JS_GetElement(mCx, mArray, aIndex, aValue);
  }

  bool Bool(uint32_t aIndex, bool* aOut) {
    JS::Rooted<JS::Value> v(mCx);
    if (!Get(aIndex, &v)) {
      return false;
    }
    *aOut = JS::ToBoolean(v);
    return true;
  }

  bool Number(uint32_t aIndex, double* aOut) {
    JS::Rooted<JS::Value> v(mCx);
    return Get(aIndex, &v) && JS::ToNumber(mCx, v, aOut);
  }

  /** null and undefined become a void string. */
  bool String(uint32_t aIndex, nsAString& aOut) {
    JS::Rooted<JS::Value> v(mCx);
    if (!Get(aIndex, &v)) {
      return false;
    }
    if (v.isNullOrUndefined()) {
      aOut.SetIsVoid(true);
      return true;
    }
    nsAutoJSString str;
    if (!str.init(mCx, v)) {
      return false;
    }
    aOut = str;
    return true;
  }

  bool UTF8(uint32_t aIndex, nsACString& aOut) {
    nsAutoString str;
    if (!String(aIndex, str)) {
      return false;
    }
    if (str.IsVoid()) {
      aOut.SetIsVoid(true);
    } else {
      CopyUTF16toUTF8(str, aOut);
    }
    return true;
  }

  bool UTF8Array(uint32_t aIndex, nsTArray<nsCString>& aOut) {
    JS::Rooted<JS::Value> v(mCx);
    if (!Get(aIndex, &v)) {
      return false;
    }
    bool isArray = false;
    if (!JS::IsArrayObject(mCx, v, &isArray)) {
      return false;
    }
    if (!isArray) {
      return true;
    }
    JS::Rooted<JSObject*> array(mCx, &v.toObject());
    uint32_t length = 0;
    if (!JS::GetArrayLength(mCx, array, &length)) {
      return false;
    }
    EmitArgs inner(mCx, array, length);
    for (uint32_t i = 0; i < length; ++i) {
      nsCString item;
      if (!inner.UTF8(i, item)) {
        return false;
      }
      aOut.AppendElement(item);
    }
    return true;
  }

 private:
  JSContext* mCx;
  JS::Handle<JSObject*> mArray;
  uint32_t mLength;
};

}  // namespace

NS_IMPL_CYCLE_COLLECTION(nsZenMockView, mContext, mDelegate,
                         mLastRequestResult)

NS_IMPL_CYCLE_COLLECTING_ADDREF(nsZenMockView)
NS_IMPL_CYCLE_COLLECTING_RELEASE(nsZenMockView)

NS_INTERFACE_MAP_BEGIN_CYCLE_COLLECTION(nsZenMockView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineIME)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineMockView)
  NS_INTERFACE_MAP_ENTRY_AMBIGUOUS(nsISupports, nsIZenEngineView)
NS_INTERFACE_MAP_END

nsZenMockView::nsZenMockView(nsIZenEngineContext* aContext)
    : mContext(aContext) {}

// Navigation

void nsZenMockView::QueueLoadCallbacks() {
  if (mIndex < 0) {
    return;
  }
  const RefPtr<nsZenEngineHistoryEntry>& entry = mEntries[mIndex];
  bool canGoBack = false;
  bool canGoForward = false;
  GetCanGoBack(&canGoBack);
  GetCanGoForward(&canGoForward);
  NS_DispatchToCurrentThread(NS_NewRunnableFunction(
      "zen::nsZenMockView::FireLoadCallbacks",
      [self = RefPtr{this}, url = entry->URL(), title = entry->Title(),
       canGoBack, canGoForward]() {
        self->FireLoadCallbacks(url, title, canGoBack, canGoForward);
      }));
}

void nsZenMockView::FireLoadCallbacks(const nsCString& aURL,
                                      const nsString& aTitle, bool aCanGoBack,
                                      bool aCanGoForward) {
  // Re-read the delegate before each call: a callback may close the view or
  // replace the delegate.
  nsCOMPtr<nsIZenEngineViewDelegate> delegate;

#define ZEN_MOCK_CALL(call)       \
  delegate = mDelegate;           \
  if (mClosed || !delegate) {     \
    return;                       \
  }                               \
  (void)delegate->call;

  ZEN_MOCK_CALL(OnLoadingStateChanged(true, aCanGoBack, aCanGoForward));
  ZEN_MOCK_CALL(OnURLChanged(aURL, false));
  ZEN_MOCK_CALL(OnTitleChanged(aTitle));
  ZEN_MOCK_CALL(OnLoadingStateChanged(false, aCanGoBack, aCanGoForward));

#undef ZEN_MOCK_CALL
}

NS_IMETHODIMP
nsZenMockView::LoadURI(const nsACString& aURI) {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  // A new load drops the forward history.
  mEntries.TruncateLength(mIndex + 1);
  nsAutoString title(u"Mock: "_ns);
  AppendUTF8toUTF16(aURI, title);
  mEntries.AppendElement(new nsZenEngineHistoryEntry(aURI, title));
  mIndex = int32_t(mEntries.Length()) - 1;
  QueueLoadCallbacks();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GoBack() {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  if (mIndex <= 0) {
    return NS_OK;
  }
  --mIndex;
  QueueLoadCallbacks();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GoForward() {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  if (mIndex + 1 >= int32_t(mEntries.Length())) {
    return NS_OK;
  }
  ++mIndex;
  QueueLoadCallbacks();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::Reload(bool aBypassCache) {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  QueueLoadCallbacks();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::Stop() { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::GetCanGoBack(bool* aCanGoBack) {
  *aCanGoBack = mIndex > 0;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetCanGoForward(bool* aCanGoForward) {
  *aCanGoForward = mIndex >= 0 && mIndex + 1 < int32_t(mEntries.Length());
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetHistoryEntries(
    nsTArray<RefPtr<nsIZenEngineHistoryEntry>>& aEntries) {
  aEntries.Clear();
  for (const auto& entry : mEntries) {
    aEntries.AppendElement(entry);
  }
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetHistoryIndex(int32_t* aIndex) {
  *aIndex = mIndex;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetCurrentURL(nsACString& aURL) {
  if (mIndex < 0) {
    aURL.Truncate();
  } else {
    aURL = mEntries[mIndex]->URL();
  }
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetTitle(nsAString& aTitle) {
  if (mIndex < 0) {
    aTitle.Truncate();
  } else {
    aTitle = mEntries[mIndex]->Title();
  }
  return NS_OK;
}

// State and rendering: accepted and ignored.

NS_IMETHODIMP
nsZenMockView::SetSize(double aWidth, double aHeight, double aDPR) {
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::SetActive(bool aActive) { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::SetZoom(double aLevel) { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::SetMuted(bool aMuted) { return NS_OK; }

// Input: recorded.

void nsZenMockView::RecordInput(const nsACString& aJSONObject) {
  mRecordedInput.AppendElement(aJSONObject);
}

NS_IMETHODIMP
nsZenMockView::SendMouse(const nsACString& aType, double aX, double aY,
                         int32_t aButton, uint32_t aModifiers,
                         int32_t aClickCount) {
  nsAutoCString json(R"({"method":"sendMouse")");
  AppendKey(json, "type");
  AppendJSONString(json, aType);
  AppendKey(json, "x");
  AppendNumber(json, aX);
  AppendKey(json, "y");
  AppendNumber(json, aY);
  AppendKey(json, "button");
  json.AppendInt(aButton);
  AppendKey(json, "modifiers");
  json.AppendInt(aModifiers);
  AppendKey(json, "clickCount");
  json.AppendInt(aClickCount);
  json.Append('}');
  RecordInput(json);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::SendWheel(double aX, double aY, double aDeltaX, double aDeltaY,
                         uint32_t aDeltaMode, uint32_t aModifiers) {
  nsAutoCString json(R"({"method":"sendWheel")");
  AppendKey(json, "x");
  AppendNumber(json, aX);
  AppendKey(json, "y");
  AppendNumber(json, aY);
  AppendKey(json, "deltaX");
  AppendNumber(json, aDeltaX);
  AppendKey(json, "deltaY");
  AppendNumber(json, aDeltaY);
  AppendKey(json, "deltaMode");
  json.AppendInt(aDeltaMode);
  AppendKey(json, "modifiers");
  json.AppendInt(aModifiers);
  json.Append('}');
  RecordInput(json);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::SendKey(const nsACString& aType, const nsAString& aKey,
                       const nsAString& aCode, uint32_t aKeyCode,
                       const nsAString& aText, uint32_t aModifiers,
                       bool aRepeat) {
  nsAutoCString json(R"({"method":"sendKey")");
  AppendKey(json, "type");
  AppendJSONString(json, aType);
  AppendKey(json, "key");
  AppendJSONString(json, aKey);
  AppendKey(json, "code");
  AppendJSONString(json, aCode);
  AppendKey(json, "keyCode");
  json.AppendInt(aKeyCode);
  AppendKey(json, "text");
  AppendJSONString(json, aText);
  AppendKey(json, "modifiers");
  json.AppendInt(aModifiers);
  AppendKey(json, "repeat");
  json.Append(aRepeat ? "true"_ns : "false"_ns);
  json.Append('}');
  RecordInput(json);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetIme(nsIZenEngineIME** aIme) {
  NS_ADDREF(*aIme = static_cast<nsIZenEngineIME*>(this));
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::SetComposition(const nsAString& aText, int32_t aCursor) {
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::Commit(const nsAString& aText) { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::Cancel() { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::SetFocus(bool aFocused) { return NS_OK; }

NS_IMETHODIMP
nsZenMockView::Close() {
  mClosed = true;
  mDelegate = nullptr;
  mLastRequestResult = nullptr;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetDelegate(nsIZenEngineViewDelegate** aDelegate) {
  nsCOMPtr<nsIZenEngineViewDelegate> delegate = mDelegate;
  delegate.forget(aDelegate);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::SetDelegate(nsIZenEngineViewDelegate* aDelegate) {
  NS_ENSURE_TRUE(!mClosed || !aDelegate, NS_ERROR_NOT_AVAILABLE);
  mDelegate = aDelegate;
  return NS_OK;
}

// nsIZenEngineMockView

NS_IMETHODIMP
nsZenMockView::GetRecordedInputJSON(nsAString& aJSON) {
  nsAutoCString json("["_ns);
  for (size_t i = 0; i < mRecordedInput.Length(); ++i) {
    if (i) {
      json.Append(',');
    }
    json.Append(mRecordedInput[i]);
  }
  json.Append(']');
  CopyUTF8toUTF16(json, aJSON);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::ClearRecordedInput() {
  mRecordedInput.Clear();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetEmittedRequestCount(uint32_t* aCount) {
  *aCount = mEmittedRequestCount;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockView::GetLastRequestResult(JSContext* aCx,
                                    JS::MutableHandle<JS::Value> aResult) {
  if (!mLastRequestResult || !mLastRequestResult->PromiseObj()) {
    aResult.setUndefined();
    return NS_OK;
  }
  aResult.setObject(*mLastRequestResult->PromiseObj());
  return JS_WrapValue(aCx, aResult) ? NS_OK : NS_ERROR_FAILURE;
}

NS_IMETHODIMP
nsZenMockView::Emit(const nsACString& aName, const nsAString& aArgsJSON,
                    JSContext* aCx) {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  nsCOMPtr<nsIZenEngineViewDelegate> delegate = mDelegate;
  NS_ENSURE_TRUE(delegate, NS_ERROR_NOT_AVAILABLE);

  JS::Rooted<JS::Value> parsed(aCx);
  const nsString argsJSON(aArgsJSON);
  if (!JS_ParseJSON(aCx, argsJSON.get(), argsJSON.Length(), &parsed)) {
    JS_ClearPendingException(aCx);
    return NS_ERROR_INVALID_ARG;
  }
  bool isArray = false;
  if (!JS::IsArrayObject(aCx, parsed, &isArray) || !isArray) {
    JS_ClearPendingException(aCx);
    return NS_ERROR_INVALID_ARG;
  }
  JS::Rooted<JSObject*> array(aCx, &parsed.toObject());
  uint32_t length = 0;
  if (!JS::GetArrayLength(aCx, array, &length)) {
    JS_ClearPendingException(aCx);
    return NS_ERROR_INVALID_ARG;
  }
  EmitArgs args(aCx, array, length);

  // Converting the arguments only fails on out-of-memory or a pending
  // exception, which XPConnect reports.
#define ZEN_ENSURE_ARG(expr)               \
  if (!(expr)) {                           \
    JS_ClearPendingException(aCx);         \
    return NS_ERROR_INVALID_ARG;           \
  }

  if (aName.EqualsLiteral("onFirstPaint")) {
    return delegate->OnFirstPaint();
  }
  if (aName.EqualsLiteral("onURLChanged")) {
    nsAutoCString url;
    bool sameDocument = false;
    ZEN_ENSURE_ARG(args.UTF8(0, url) && args.Bool(1, &sameDocument));
    return delegate->OnURLChanged(url, sameDocument);
  }
  if (aName.EqualsLiteral("onTitleChanged")) {
    nsAutoString title;
    ZEN_ENSURE_ARG(args.String(0, title));
    // Keep the history in step, as a real engine would.
    if (mIndex >= 0) {
      mEntries[mIndex]->SetTitle(title);
    }
    return delegate->OnTitleChanged(title);
  }
  if (aName.EqualsLiteral("onFaviconChanged")) {
    nsTArray<nsCString> urls;
    ZEN_ENSURE_ARG(args.UTF8Array(0, urls));
    return delegate->OnFaviconChanged(urls);
  }
  if (aName.EqualsLiteral("onLoadingStateChanged")) {
    bool loading = false, canGoBack = false, canGoForward = false;
    ZEN_ENSURE_ARG(args.Bool(0, &loading) && args.Bool(1, &canGoBack) &&
                   args.Bool(2, &canGoForward));
    return delegate->OnLoadingStateChanged(loading, canGoBack, canGoForward);
  }
  if (aName.EqualsLiteral("onLoadProgress")) {
    double progress = 0;
    ZEN_ENSURE_ARG(args.Number(0, &progress));
    return delegate->OnLoadProgress(progress);
  }
  if (aName.EqualsLiteral("onLoadError")) {
    double code = 0;
    nsAutoCString url;
    nsAutoString text;
    ZEN_ENSURE_ARG(args.Number(0, &code) && args.UTF8(1, url) &&
                   args.String(2, text));
    return delegate->OnLoadError(int32_t(code), url, text);
  }
  if (aName.EqualsLiteral("onCursorChanged")) {
    nsAutoCString cursor;
    ZEN_ENSURE_ARG(args.UTF8(0, cursor));
    return delegate->OnCursorChanged(cursor);
  }
  if (aName.EqualsLiteral("onStatusMessage")) {
    nsAutoString text;
    ZEN_ENSURE_ARG(args.String(0, text));
    return delegate->OnStatusMessage(text);
  }
  if (aName.EqualsLiteral("onAudioStateChanged")) {
    bool playing = false;
    ZEN_ENSURE_ARG(args.Bool(0, &playing));
    return delegate->OnAudioStateChanged(playing);
  }

  if (!aName.EqualsLiteral("onNewWindowRequest")) {
    // Unknown callback name.
    return NS_ERROR_INVALID_ARG;
  }
  JS::Rooted<JS::Value> req(aCx);
  ZEN_ENSURE_ARG(args.Get(0, &req));

#undef ZEN_ENSURE_ARG

  RefPtr<Promise> promise;
  nsresult rv =
      delegate->OnNewWindowRequest(req, aCx, getter_AddRefs(promise));
  NS_ENSURE_SUCCESS(rv, rv);
  ++mEmittedRequestCount;
  mLastRequestResult = promise;
  return NS_OK;
}

}  // namespace zen
