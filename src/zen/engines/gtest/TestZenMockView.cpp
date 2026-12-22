/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "gtest/gtest.h"

#include "mozilla/Preferences.h"
#include "mozilla/SpinEventLoopUntil.h"
#include "mozilla/dom/ScriptSettings.h"
#include "mozilla/nsZenMockBackend.h"
#include "mozilla/nsZenMockView.h"
#include "nsIZenEngineMockView.h"
#include "nsIZenEngineView.h"
#include "nsIZenEngineViewDelegate.h"
#include "nsPrintfCString.h"
#include "nsThreadUtils.h"
#include "xpcpublic.h"

using zen::nsZenMockView;

namespace {

/** Records every delegate call as a short string. */
class ZenRecordingDelegate final : public nsIZenEngineViewDelegate {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINEVIEWDELEGATE

  nsTArray<nsCString> mCalls;

 private:
  ~ZenRecordingDelegate() = default;

  void Record(const nsACString& aCall) { mCalls.AppendElement(aCall); }
};

NS_IMPL_ISUPPORTS(ZenRecordingDelegate, nsIZenEngineViewDelegate)

const char* ZenBool(bool aValue) { return aValue ? "true" : "false"; }

NS_IMETHODIMP ZenRecordingDelegate::OnFirstPaint() {
  Record("onFirstPaint()"_ns);
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnURLChanged(const nsACString& aURL,
                                                 bool aSameDocument) {
  Record(nsPrintfCString("onURLChanged(%s,%s)",
                         PromiseFlatCString(aURL).get(),
                         ZenBool(aSameDocument)));
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnTitleChanged(const nsAString& aTitle) {
  Record(nsPrintfCString("onTitleChanged(%s)",
                         NS_ConvertUTF16toUTF8(aTitle).get()));
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnFaviconChanged(
    const nsTArray<nsCString>& aURLs) {
  Record(nsPrintfCString("onFaviconChanged(%zu)", aURLs.Length()));
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnLoadingStateChanged(bool aLoading,
                                                          bool aBack,
                                                          bool aForward) {
  Record(nsPrintfCString("onLoadingStateChanged(%s,%s,%s)", ZenBool(aLoading),
                         ZenBool(aBack), ZenBool(aForward)));
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnLoadProgress(double) { return NS_OK; }
NS_IMETHODIMP ZenRecordingDelegate::OnLoadError(int32_t, const nsACString&,
                                                const nsAString&) {
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnCursorChanged(
    const nsACString& aCursor) {
  Record(nsPrintfCString("onCursorChanged(%s)",
                         PromiseFlatCString(aCursor).get()));
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnStatusMessage(const nsAString& aText) {
  if (aText.IsVoid()) {
    Record("onStatusMessage(null)"_ns);
  } else {
    Record(nsPrintfCString("onStatusMessage(%s)",
                           NS_ConvertUTF16toUTF8(aText).get()));
  }
  return NS_OK;
}
NS_IMETHODIMP ZenRecordingDelegate::OnAudioStateChanged(bool) { return NS_OK; }
NS_IMETHODIMP ZenRecordingDelegate::OnNewWindowRequest(
    JS::Handle<JS::Value>, JSContext*, mozilla::dom::Promise**) {
  return NS_ERROR_NOT_IMPLEMENTED;
}

/** Runs every event queued so far on the main thread. */
void ZenDrainMainThread() {
  bool done = false;
  NS_DispatchToCurrentThread(
      NS_NewRunnableFunction("ZenDrainMainThread", [&] { done = true; }));
  mozilla::SpinEventLoopUntil("TestZenMockView"_ns, [&] { return done; });
}

nsCString ZenCurrentURL(nsIZenEngineView* aView) {
  nsCString url;
  aView->GetCurrentURL(url);
  return url;
}

int32_t ZenHistoryIndex(nsIZenEngineView* aView) {
  int32_t index = -2;
  aView->GetHistoryIndex(&index);
  return index;
}

bool ZenCanGoBack(nsIZenEngineView* aView) {
  bool value = false;
  aView->GetCanGoBack(&value);
  return value;
}

bool ZenCanGoForward(nsIZenEngineView* aView) {
  bool value = false;
  aView->GetCanGoForward(&value);
  return value;
}

nsTArray<nsCString> ZenHistoryURLs(nsIZenEngineView* aView) {
  nsTArray<RefPtr<nsIZenEngineHistoryEntry>> entries;
  aView->GetHistoryEntries(entries);
  nsTArray<nsCString> urls;
  for (const auto& entry : entries) {
    nsCString url;
    entry->GetUrl(url);
    urls.AppendElement(url);
  }
  return urls;
}

}  // namespace

TEST(ZenMockView, EmptyHistory)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  EXPECT_EQ(ZenHistoryIndex(view), -1);
  EXPECT_FALSE(ZenCanGoBack(view));
  EXPECT_FALSE(ZenCanGoForward(view));
  EXPECT_TRUE(ZenCurrentURL(view).IsEmpty());
  // Going nowhere is a no-op.
  EXPECT_EQ(view->GoBack(), NS_OK);
  EXPECT_EQ(view->GoForward(), NS_OK);
  EXPECT_EQ(ZenHistoryIndex(view), -1);
}

TEST(ZenMockView, HistoryBackForwardAndTruncation)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  view->LoadURI("https://a.test/"_ns);
  view->LoadURI("https://b.test/"_ns);
  view->LoadURI("https://c.test/"_ns);

  // History commits synchronously.
  EXPECT_EQ(ZenHistoryIndex(view), 2);
  EXPECT_TRUE(ZenCanGoBack(view));
  EXPECT_FALSE(ZenCanGoForward(view));
  EXPECT_TRUE(ZenCurrentURL(view).EqualsLiteral("https://c.test/"));

  view->GoBack();
  view->GoBack();
  EXPECT_EQ(ZenHistoryIndex(view), 0);
  EXPECT_FALSE(ZenCanGoBack(view));
  EXPECT_TRUE(ZenCanGoForward(view));
  EXPECT_TRUE(ZenCurrentURL(view).EqualsLiteral("https://a.test/"));

  // Back at the start does nothing.
  view->GoBack();
  EXPECT_EQ(ZenHistoryIndex(view), 0);

  view->GoForward();
  EXPECT_EQ(ZenHistoryIndex(view), 1);
  EXPECT_TRUE(ZenCurrentURL(view).EqualsLiteral("https://b.test/"));

  // A new load drops the forward entries.
  view->LoadURI("https://d.test/"_ns);
  nsTArray<nsCString> urls = ZenHistoryURLs(view);
  ASSERT_EQ(urls.Length(), 3u);
  EXPECT_TRUE(urls[0].EqualsLiteral("https://a.test/"));
  EXPECT_TRUE(urls[1].EqualsLiteral("https://b.test/"));
  EXPECT_TRUE(urls[2].EqualsLiteral("https://d.test/"));
  EXPECT_EQ(ZenHistoryIndex(view), 2);
  EXPECT_FALSE(ZenCanGoForward(view));

  nsString title;
  view->GetTitle(title);
  EXPECT_TRUE(title.EqualsLiteral("Mock: https://d.test/"));

  view->Close();
  ZenDrainMainThread();
}

TEST(ZenMockView, LoadFiresCallbacksAsynchronouslyInOrder)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  RefPtr<ZenRecordingDelegate> delegate = new ZenRecordingDelegate();
  view->SetDelegate(delegate);

  view->LoadURI("https://a.test/"_ns);
  EXPECT_TRUE(delegate->mCalls.IsEmpty());
  ZenDrainMainThread();

  ASSERT_EQ(delegate->mCalls.Length(), 4u);
  EXPECT_STREQ(delegate->mCalls[0].get(),
               "onLoadingStateChanged(true,false,false)");
  EXPECT_STREQ(delegate->mCalls[1].get(),
               "onURLChanged(https://a.test/,false)");
  EXPECT_STREQ(delegate->mCalls[2].get(),
               "onTitleChanged(Mock: https://a.test/)");
  EXPECT_STREQ(delegate->mCalls[3].get(),
               "onLoadingStateChanged(false,false,false)");

  delegate->mCalls.Clear();
  view->LoadURI("https://b.test/"_ns);
  view->GoBack();
  ZenDrainMainThread();
  ASSERT_EQ(delegate->mCalls.Length(), 8u);
  // Each sequence reports the history right after its own call.
  EXPECT_STREQ(delegate->mCalls[0].get(),
               "onLoadingStateChanged(true,true,false)");
  EXPECT_STREQ(delegate->mCalls[1].get(),
               "onURLChanged(https://b.test/,false)");
  EXPECT_STREQ(delegate->mCalls[4].get(),
               "onLoadingStateChanged(true,false,true)");
  EXPECT_STREQ(delegate->mCalls[5].get(),
               "onURLChanged(https://a.test/,false)");
  EXPECT_STREQ(delegate->mCalls[7].get(),
               "onLoadingStateChanged(false,false,true)");

  view->Close();
}

TEST(ZenMockView, NoCallbacksAfterClose)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  RefPtr<ZenRecordingDelegate> delegate = new ZenRecordingDelegate();
  view->SetDelegate(delegate);
  view->LoadURI("https://a.test/"_ns);
  view->Close();
  ZenDrainMainThread();
  EXPECT_TRUE(delegate->mCalls.IsEmpty());

  nsCOMPtr<nsIZenEngineViewDelegate> current;
  view->GetDelegate(getter_AddRefs(current));
  EXPECT_FALSE(current);
  EXPECT_EQ(view->LoadURI("https://b.test/"_ns), NS_ERROR_NOT_AVAILABLE);
}

TEST(ZenMockView, RecordsInput)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  nsString json;
  view->GetRecordedInputJSON(json);
  EXPECT_TRUE(json.EqualsLiteral("[]"));

  view->SendMouse("mousedown"_ns, 10, 20.5, nsIZenEngineView::BUTTON_LEFT, 0,
                  1);
  view->SendKey("keydown"_ns, u"\""_ns, u"Quote"_ns, 222, u"\""_ns,
                nsIZenEngineView::MODIFIER_SHIFT, false);
  view->SetFocus(true);  // Not recorded.
  view->GetRecordedInputJSON(json);
  EXPECT_TRUE(json.EqualsLiteral(
      R"([{"method":"sendMouse","type":"mousedown","x":10,"y":20.5,)"
      R"("button":0,"modifiers":0,"clickCount":1},)"
      R"({"method":"sendKey","type":"keydown","key":"\"","code":"Quote",)"
      R"("keyCode":222,"text":"\"","modifiers":1,"repeat":false}])"))
      << NS_ConvertUTF16toUTF8(json).get();

  view->ClearRecordedInput();
  view->GetRecordedInputJSON(json);
  EXPECT_TRUE(json.EqualsLiteral("[]"));
}

TEST(ZenMockView, EmitCallsDelegateSynchronously)
{
  RefPtr<nsZenMockView> view = new nsZenMockView(nullptr);
  RefPtr<ZenRecordingDelegate> delegate = new ZenRecordingDelegate();

  mozilla::dom::AutoJSAPI jsapi;
  ASSERT_TRUE(jsapi.Init(xpc::PrivilegedJunkScope()));
  JSContext* cx = jsapi.cx();

  EXPECT_EQ(view->Emit("onTitleChanged"_ns, u"[\"x\"]"_ns, cx),
            NS_ERROR_NOT_AVAILABLE);

  view->SetDelegate(delegate);
  view->LoadURI("https://a.test/"_ns);
  ZenDrainMainThread();
  delegate->mCalls.Clear();

  EXPECT_EQ(view->Emit("onTitleChanged"_ns, u"[\"Hello\"]"_ns, cx), NS_OK);
  EXPECT_EQ(view->Emit("onStatusMessage"_ns, u"[null]"_ns, cx), NS_OK);
  EXPECT_EQ(view->Emit("onFirstPaint"_ns, u"[]"_ns, cx), NS_OK);
  EXPECT_EQ(view->Emit("onCursorChanged"_ns, u"[\"pointer\"]"_ns, cx),
            NS_OK);
  ASSERT_EQ(delegate->mCalls.Length(), 4u);
  EXPECT_STREQ(delegate->mCalls[0].get(), "onTitleChanged(Hello)");
  EXPECT_STREQ(delegate->mCalls[1].get(), "onStatusMessage(null)");
  EXPECT_STREQ(delegate->mCalls[2].get(), "onFirstPaint()");
  EXPECT_STREQ(delegate->mCalls[3].get(), "onCursorChanged(pointer)");

  // A delegate error propagates, and nothing is counted.
  EXPECT_NE(view->Emit("onNewWindowRequest"_ns, u"[{}]"_ns, cx), NS_OK);
  uint32_t requests = 1;
  view->GetEmittedRequestCount(&requests);
  EXPECT_EQ(requests, 0u);

  // onTitleChanged keeps the history entry in step.
  nsString title;
  view->GetTitle(title);
  EXPECT_TRUE(title.EqualsLiteral("Hello"));

  EXPECT_EQ(view->Emit("onNoSuchThing"_ns, u"[]"_ns, cx),
            NS_ERROR_INVALID_ARG);
  EXPECT_EQ(view->Emit("onTitleChanged"_ns, u"{}"_ns, cx),
            NS_ERROR_INVALID_ARG);
  EXPECT_EQ(view->Emit("onTitleChanged"_ns, u"not json"_ns, cx),
            NS_ERROR_INVALID_ARG);

  view->Close();
}

TEST(ZenMockView, BackendCreatesViewsOnlyWhenEnabled)
{
  RefPtr<zen::nsZenMockBackend> backend = new zen::nsZenMockBackend();
  mozilla::dom::AutoJSAPI jsapi;
  ASSERT_TRUE(jsapi.Init(xpc::PrivilegedJunkScope()));
  JSContext* cx = jsapi.cx();

  nsCOMPtr<nsIZenEngineView> view;
  (void)mozilla::Preferences::SetBool(ZEN_MOCK_ENGINE_PREF, false);
  EXPECT_EQ(backend->CreateView(nullptr, JS::UndefinedHandleValue, cx,
                                getter_AddRefs(view)),
            NS_ERROR_NOT_AVAILABLE);
  EXPECT_FALSE(view);

  (void)mozilla::Preferences::SetBool(ZEN_MOCK_ENGINE_PREF, true);
  EXPECT_EQ(backend->CreateView(nullptr, JS::UndefinedHandleValue, cx,
                                getter_AddRefs(view)),
            NS_OK);
  ASSERT_TRUE(view);
  nsCOMPtr<nsIZenEngineMockView> mock = do_QueryInterface(view);
  EXPECT_TRUE(mock);
  nsCOMPtr<nsIZenEngineIME> ime;
  view->GetIme(getter_AddRefs(ime));
  EXPECT_TRUE(ime);
  view->Close();

  (void)mozilla::Preferences::ClearUser(ZEN_MOCK_ENGINE_PREF);
}
