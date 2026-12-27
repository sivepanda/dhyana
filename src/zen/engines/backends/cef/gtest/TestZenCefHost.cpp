/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The Gecko half of the dhyana-cef-host protocol, against a fake host on the
// other end of a socketpair: framing, fd passing, backpressure, EOF, and the
// shm frame path. The real host is covered by the mochitests in
// src/zen/tests/engine_tabs_blink/.

#include <linux/memfd.h>  // MFD_CLOEXEC; the build sysroot's glibc lacks it
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <fcntl.h>

#include <fstream>
#include <string>

#include "CefFrameChecks.h"
#include "CefHost.h"
#include "CefHostChannel.h"
#include "CefHostMessages.h"
#include "CefMedia.h"
#include "DhyanaHostIpc.h"
#include "DhyanaHostProtocol.h"
#include "gtest/gtest.h"
#include "mozilla/Mutex.h"
#include "mozilla/SpinEventLoopUntil.h"
#include "mozilla/dom/MediaControlService.h"
#include "mozilla/gfx/2D.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsString.h"
#include "nsThreadUtils.h"
#include "prinrval.h"

using mozilla::MutexAutoLock;
using mozilla::UniqueFileHandle;
using mozilla::zen::ZenCefRuntime;
using namespace zen;

namespace {

// The build sysroot's glibc predates memfd_create().
int MemfdCreate(const char* aName, unsigned aFlags = MFD_CLOEXEC) {
  return int(syscall(__NR_memfd_create, aName, aFlags));
}

#ifndef F_ADD_SEALS
#  define F_ADD_SEALS (1024 + 9)
#  define F_SEAL_SEAL 0x0001
#  define F_SEAL_SHRINK 0x0002
#  define F_SEAL_GROW 0x0004
#endif

/** A memfd of aSize bytes, sealed as the host seals its frame memfds. */
int SealedMemfd(const char* aName, size_t aSize, bool aSeal = true) {
  int fd = MemfdCreate(aName, MFD_CLOEXEC | MFD_ALLOW_SEALING);
  if (fd < 0 || ftruncate(fd, off_t(aSize)) != 0) {
    return -1;
  }
  if (aSeal) {
    fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL);
  }
  return fd;
}

struct SocketPair {
  UniqueFileHandle mGecko;
  UniqueFileHandle mHost;

  SocketPair() {
    int sv[2];
    EXPECT_EQ(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv), 0);
    mGecko.reset(sv[0]);
    mHost.reset(sv[1]);
  }
};

/** Builds a host -> Gecko datagram the way the host does. */
struct HostMessage {
  uint8_t mBuf[DHYANA_MAX_MESSAGE];
  DhyanaWriter mW;
  uint32_t mLen = 0;

  HostMessage(uint32_t aType, uint32_t aViewId) {
    dhyana_writer_init(&mW, mBuf, sizeof mBuf, aType, aViewId);
  }
  template <typename T>
  HostMessage& Struct(const T& aBody) {
    dhyana_write_bytes(&mW, &aBody, sizeof aBody);
    return *this;
  }
  HostMessage& Str(const char* aStr) {
    dhyana_write_cstr(&mW, aStr);
    return *this;
  }
  bool Send(int aFd, const int* aFds = nullptr, unsigned aCount = 0) {
    mLen = dhyana_writer_finish(&mW, 1);
    return mLen && dhyana_ipc_send(aFd, mBuf, mLen, aFds, aCount, 0) == 0;
  }
};

/** Reads one Gecko -> host datagram (blocking, 5 s timeout). */
bool ReadFromGecko(int aFd, DhyanaMsgHeader& aHeader, DhyanaReader& aReader,
                   uint8_t* aBuf) {
  struct timeval tv = {5, 0};
  setsockopt(aFd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  int fds[DHYANA_MAX_FDS];
  unsigned nfds = 0;
  ssize_t n = dhyana_ipc_recv(aFd, aBuf, DHYANA_MAX_MESSAGE, fds, &nfds);
  for (unsigned i = 0; i < nfds; ++i) {
    close(fds[i]);
  }
  return n > 0 && dhyana_reader_init(&aReader, aBuf, uint32_t(n), &aHeader);
}

class RecordingListener final : public CefHostChannel::Listener {
 public:
  void OnChannelMessage(const uint8_t* aData, size_t aLength,
                        nsTArray<UniqueFileHandle>&& aFds) override {
    MutexAutoLock lock(mLock);
    mMessages.AppendElement(nsTArray<uint8_t>(aData, aLength));
    mFdCount += aFds.Length();
  }
  void OnChannelClosed() override {
    MutexAutoLock lock(mLock);
    ++mClosed;
  }

  size_t Count() {
    MutexAutoLock lock(mLock);
    return mMessages.Length();
  }
  int Closed() {
    MutexAutoLock lock(mLock);
    return mClosed;
  }
  size_t FdCount() {
    MutexAutoLock lock(mLock);
    return mFdCount;
  }

 private:
  mozilla::Mutex mLock{"RecordingListener"};
  nsTArray<nsTArray<uint8_t>> mMessages;
  size_t mFdCount = 0;
  int mClosed = 0;
};

/** Waits on this thread (no event loop) for a condition set elsewhere. */
template <typename F>
bool WaitFor(F aCondition) {
  for (int i = 0; i < 500; ++i) {
    if (aCondition()) {
      return true;
    }
    PR_Sleep(PR_MillisecondsToInterval(10));
  }
  return aCondition();
}

}  // namespace

TEST(ZenCefRuntime, Basics)
{
  nsAutoCString version;
  ZenCefRuntime::GetVersion(version);
  EXPECT_NE(version.Find("chromium-"), kNotFound) << version.get();
  nsAutoCString host;
  EXPECT_TRUE(NS_SUCCEEDED(ZenCefRuntime::GetHostPath(host)));
  EXPECT_NE(host.Find("dhyana-cef-host"), kNotFound) << host.get();
  const char* ozone = ZenCefRuntime::OzonePlatform();
  EXPECT_TRUE(!strcmp(ozone, "x11") || !strcmp(ozone, "headless")) << ozone;
}

TEST(ZenCefHost, EncodesGeckoMessages)
{
  uint8_t buf[DHYANA_MAX_MESSAGE];
  DhyanaReader r;
  DhyanaMsgHeader h;

  auto load = cefhost::LoadURI(7, "https://example.org/a"_ns);
  ASSERT_TRUE(dhyana_reader_init(&r, load.mData.Elements(),
                                 load.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_LOAD_URI));
  EXPECT_EQ(h.viewId, 7u);
  const char* s;
  uint32_t n;
  dhyana_read_str(&r, &s, &n);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(nsDependentCSubstring(s, n), "https://example.org/a"_ns);

  auto move = cefhost::Mouse(7, "mousemove"_ns, 1.5, 2.5, -1, 3, 0);
  ASSERT_TRUE(move);
  EXPECT_NE(move->mCoalesceKey, 0u) << "moves coalesce";
  auto down = cefhost::Mouse(7, "mousedown"_ns, 1.5, 2.5, 0, 0, 1);
  ASSERT_TRUE(down);
  EXPECT_EQ(down->mCoalesceKey, 0u) << "clicks never coalesce";
  ASSERT_TRUE(dhyana_reader_init(&r, down->mData.Elements(),
                                 down->mData.Length(), &h));
  DhyanaMouse mouse;
  dhyana_read_struct(&r, &mouse, sizeof mouse);
  EXPECT_EQ(mouse.type, uint32_t(DHYANA_MOUSE_DOWN));
  EXPECT_EQ(mouse.x, 1.5);
  EXPECT_EQ(mouse.clickCount, 1);
  EXPECT_FALSE(cefhost::Mouse(7, "dragstart"_ns, 0, 0, 0, 0, 0));

  auto key = cefhost::Key(7, "keydown"_ns, u"é"_ns, u"KeyE"_ns, 69, u"é"_ns,
                          DHYANA_MOD_SHIFT, false);
  ASSERT_TRUE(key);
  ASSERT_TRUE(
      dhyana_reader_init(&r, key->mData.Elements(), key->mData.Length(), &h));
  DhyanaKey k;
  dhyana_read_struct(&r, &k, sizeof k);
  EXPECT_EQ(k.keyCode, 69u);
  EXPECT_EQ(k.modifiers, DHYANA_MOD_SHIFT);
  dhyana_read_str(&r, &s, &n);
  EXPECT_EQ(nsDependentCSubstring(s, n), "\xc3\xa9"_ns) << "UTF-8 key";
  (void)buf;
}

TEST(ZenCefHost, UIMessagesInPieces)
{
  // Longer than one datagram, with a 3-byte character on every boundary.
  nsCString json("{\"type\":\"x\",\"text\":\"");
  for (int i = 0; i < 50000; ++i) {
    json.AppendLiteral("\xe2\x82\xac");
  }
  json.AppendLiteral("\"}");
  auto pieces = cefhost::UICommand(9, json);
  EXPECT_EQ(pieces.Length(), 3u);
  nsCString joined;
  for (size_t i = 0; i < pieces.Length(); ++i) {
    DhyanaReader r;
    DhyanaMsgHeader h;
    ASSERT_TRUE(dhyana_reader_init(&r, pieces[i].mData.Elements(),
                                   pieces[i].mData.Length(), &h));
    EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_UI_COMMAND));
    EXPECT_EQ(h.viewId, 9u);
    DhyanaUI ui;
    dhyana_read_struct(&r, &ui, sizeof ui);
    EXPECT_EQ(ui.flags, i + 1 < pieces.Length() ? DHYANA_UI_MORE : 0u);
    const char* s;
    uint32_t n;
    dhyana_read_str(&r, &s, &n);
    EXPECT_FALSE(r.error);
    EXPECT_NE(uint8_t(s[0]) & 0xC0, 0x80) << "cut inside a character";
    joined.Append(s, n);
  }
  EXPECT_TRUE(joined == json);

  HostMessage ev(DHYANA_MSG_UI_EVENT, 9);
  ev.Struct(DhyanaUI{DHYANA_UI_MORE}).Str("{\"type\":");
  ev.mLen = dhyana_writer_finish(&ev.mW, 1);
  cefhost::InMessage in;
  ASSERT_TRUE(cefhost::Decode(ev.mBuf, ev.mLen, {}, in));
  EXPECT_EQ(in.mKind, cefhost::InMessage::Kind::UIEvent);
  EXPECT_TRUE(in.mFlag);
  EXPECT_TRUE(in.mUIText.EqualsLiteral("{\"type\":"));
}

TEST(ZenCefHost, DecodesHostMessages)
{
  HostMessage hist(DHYANA_MSG_HISTORY, 3);
  DhyanaHistory hb{1, 2, 0, 2};
  hist.Struct(hb).Str("https://a/").Str("A").Str("https://b/").Str("B");
  uint32_t len = dhyana_writer_finish(&hist.mW, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(hist.mBuf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::History);
  EXPECT_EQ(msg.mViewId, 3u);
  EXPECT_EQ(msg.mHistoryIndex, 1);
  ASSERT_EQ(msg.mHistory.Length(), 2u);
  EXPECT_EQ(msg.mHistory[1].mURL, "https://b/"_ns);
  EXPECT_EQ(msg.mHistory[1].mTitle, u"B"_ns);

  // A truncated body is a protocol error.
  cefhost::InMessage bad;
  DhyanaMsgHeader h;
  memcpy(&h, hist.mBuf, sizeof h);
  h.bodyLen = 8;
  memcpy(hist.mBuf, &h, sizeof h);
  EXPECT_FALSE(cefhost::Decode(hist.mBuf, sizeof h + 8, {}, bad));

  // Unknown types from a newer host are ignored, not errors.
  HostMessage future(0x7FFF, 1);
  len = dhyana_writer_finish(&future.mW, 1);
  cefhost::InMessage unknown;
  EXPECT_TRUE(cefhost::Decode(future.mBuf, len, {}, unknown));
  EXPECT_EQ(unknown.mKind, cefhost::InMessage::Kind::Unknown);
}

TEST(ZenCefHost, FrameFences)
{
  // HELLO says Gecko takes fences, after its string.
  auto hello = cefhost::Hello(42, "1.0"_ns);
  DhyanaReader r;
  DhyanaMsgHeader h;
  ASSERT_TRUE(dhyana_reader_init(&r, hello.mData.Elements(),
                                 hello.mData.Length(), &h));
  DhyanaHello hb;
  dhyana_read_struct(&r, &hb, sizeof hb);
  const char* s;
  uint32_t n;
  dhyana_read_str(&r, &s, &n);
  EXPECT_EQ(nsDependentCSubstring(s, n), "1.0"_ns);
  uint32_t flags = dhyana_read_u32(&r);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(flags & DHYANA_GECKO_FRAME_FENCES, DHYANA_GECKO_FRAME_FENCES);

  // FRAME_DMABUF carries at most one fd: the fence.
  auto frame = [](unsigned aFds, cefhost::InMessage& aOut) {
    HostMessage m(DHYANA_MSG_FRAME_DMABUF, 3);
    m.Struct(DhyanaFrameDmabuf{0, 1, 2, 0});
    uint32_t len = dhyana_writer_finish(&m.mW, 1);
    nsTArray<mozilla::UniqueFileHandle> fds;
    for (unsigned i = 0; i < aFds; ++i) {
      int p[2];
      EXPECT_EQ(pipe(p), 0);
      close(p[1]);
      fds.AppendElement(mozilla::UniqueFileHandle(p[0]));
    }
    return cefhost::Decode(m.mBuf, len, std::move(fds), aOut);
  };
  cefhost::InMessage none, fenced, bad;
  ASSERT_TRUE(frame(0, none));
  EXPECT_EQ(none.mKind, cefhost::InMessage::Kind::FrameDmabuf);
  EXPECT_TRUE(none.mFds.IsEmpty());
  ASSERT_TRUE(frame(1, fenced));
  EXPECT_EQ(fenced.mFds.Length(), 1u);
  EXPECT_EQ(fenced.mIndex, 2u);
  EXPECT_FALSE(frame(2, bad)) << "more than a fence is a protocol error";
}

TEST(ZenCefHost, PrivacyCodec)
{
  // HELLO announces the policy only when one follows: the host waits for it.
  for (bool sends : {false, true}) {
    auto hello = cefhost::Hello(42, "1.0"_ns, sends);
    DhyanaReader r;
    DhyanaMsgHeader h;
    ASSERT_TRUE(dhyana_reader_init(&r, hello.mData.Elements(),
                                   hello.mData.Length(), &h));
    DhyanaHello hb;
    dhyana_read_struct(&r, &hb, sizeof hb);
    const char* s;
    uint32_t n;
    dhyana_read_str(&r, &s, &n);
    uint32_t flags = 0;
    dhyana_read_bytes(&r, &flags, sizeof flags);
    EXPECT_FALSE(r.error);
    EXPECT_EQ(!!(flags & DHYANA_GECKO_SENDS_POLICY), sends);
  }

  auto policy = cefhost::Privacy(cefhost::kPrivacyPolicy, 0, 0, "a=1\nb=2"_ns);
  DhyanaReader r;
  DhyanaMsgHeader h;
  ASSERT_TRUE(dhyana_reader_init(&r, policy.mData.Elements(),
                                 policy.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_PRIVACY_POLICY));
  DhyanaPrivacy body;
  dhyana_read_struct(&r, &body, sizeof body);
  const char* s;
  uint32_t n;
  dhyana_read_str(&r, &s, &n);
  EXPECT_FALSE(r.error);
  EXPECT_STREQ(nsCString(s, n).get(), "a=1\nb=2");

  HostMessage check(DHYANA_MSG_CHECK_NAVIGATION, 7);
  check.Struct(DhyanaPrivacy{9, 1}).Str("\nhttps://a.test/");
  uint32_t len = dhyana_writer_finish(&check.mW, 1);
  cefhost::InMessage in;
  ASSERT_TRUE(cefhost::Decode(check.mBuf, len, {}, in));
  EXPECT_EQ(in.mKind, cefhost::InMessage::Kind::Privacy);
  EXPECT_EQ(in.mPrivacyType, uint32_t(DHYANA_MSG_CHECK_NAVIGATION));
  EXPECT_EQ(in.mViewId, 7u);
  EXPECT_EQ(in.mRequestId, 9u);
  EXPECT_EQ(in.mPrivacyValue, 1u);
  EXPECT_STREQ(in.mURL.get(), "\nhttps://a.test/");

  // Trackers: a worker of a page Chromium doesn't know, in container 5.
  const uint32_t value = DHYANA_TRACKER_IMAGE_OR_MEDIA | DHYANA_TRACKER_PRIVATE |
                         (5u << DHYANA_TRACKER_CONTAINER_SHIFT);
  HostMessage tracker(DHYANA_MSG_CHECK_TRACKER, 0);
  tracker.Struct(DhyanaPrivacy{11, value}).Str("\nhttps://t.test/a?b");
  len = dhyana_writer_finish(&tracker.mW, 2);
  cefhost::InMessage asked;
  ASSERT_TRUE(cefhost::Decode(tracker.mBuf, len, {}, asked));
  EXPECT_EQ(asked.mKind, cefhost::InMessage::Kind::Privacy);
  EXPECT_EQ(asked.mPrivacyType, uint32_t(DHYANA_MSG_CHECK_TRACKER));
  EXPECT_EQ(asked.mViewId, 0u);
  EXPECT_EQ(asked.mRequestId, 11u);
  EXPECT_EQ(asked.mPrivacyValue, value);
  EXPECT_STREQ(asked.mURL.get(), "\nhttps://t.test/a?b");

  auto verdict = cefhost::Privacy(DHYANA_MSG_TRACKER_VERDICT, 11, 1, ""_ns);
  ASSERT_TRUE(dhyana_reader_init(&r, verdict.mData.Elements(),
                                 verdict.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_TRACKER_VERDICT));
  dhyana_read_struct(&r, &body, sizeof body);
  dhyana_read_str(&r, &s, &n);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(body.requestId, 11u);
  EXPECT_EQ(body.value, 1u);
  EXPECT_EQ(n, 0u);
}

TEST(ZenCefHost, AutofillCodec)
{
  HostMessage ev(DHYANA_MSG_AUTOFILL_EVENT, 4);
  DhyanaAutofillEvent b{};
  b.x = 10;
  b.y = 20.5;
  b.width = 200;
  b.height = 24;
  b.kind = DHYANA_AUTOFILL_FOCUS;
  ev.Struct(b)
      .Str("frame")
      .Str("doc")
      .Str("https://a.example")
      .Str("https://b.example\nhttps://c.example")
      .Str("{\"field\":1}");
  uint32_t len = dhyana_writer_finish(&ev.mW, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(ev.mBuf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::AutofillEvent);
  EXPECT_EQ(msg.mAutofillKind, 2u);
  EXPECT_EQ(msg.mY, 20.5);
  EXPECT_EQ(msg.mRectWidth, 200);
  EXPECT_EQ(msg.mFrameId, "frame"_ns);
  EXPECT_EQ(msg.mDocumentId, "doc"_ns);
  EXPECT_EQ(msg.mOrigin, "https://a.example"_ns);
  EXPECT_EQ(msg.mAncestorOrigins, "https://b.example\nhttps://c.example"_ns);
  EXPECT_EQ(msg.mJson, "{\"field\":1}"_ns);

  auto out = cefhost::AutofillCommand(4, "frame"_ns, "doc"_ns,
                                      "https://a.example"_ns, "{}"_ns);
  ASSERT_TRUE(out);
  DhyanaReader r;
  DhyanaMsgHeader h;
  ASSERT_TRUE(dhyana_reader_init(&r, out->mData.Elements(),
                                 out->mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_AUTOFILL_COMMAND));
  for (const char* want : {"frame", "doc", "https://a.example", "{}"}) {
    const char* s;
    uint32_t n;
    dhyana_read_str(&r, &s, &n);
    EXPECT_FALSE(r.error);
    EXPECT_EQ(nsDependentCSubstring(s, n), nsDependentCString(want));
  }

  nsCString big;
  big.SetLength(DHYANA_AUTOFILL_MAX_JSON + 1);
  EXPECT_FALSE(cefhost::AutofillCommand(4, "f"_ns, "d"_ns, "o"_ns, big));
}

TEST(ZenCefHost, ContextMenuCodec)
{
  HostMessage cm(DHYANA_MSG_CONTEXT_MENU, 4);
  DhyanaContextMenu b{};
  b.x = 40;
  b.y = 60.5;
  b.requestId = 9;
  b.typeFlags = DHYANA_CM_TYPE_PAGE | DHYANA_CM_TYPE_LINK |
                DHYANA_CM_TYPE_EDITABLE;
  b.mediaType = DHYANA_CM_MEDIA_IMAGE;
  b.editFlags = DHYANA_CM_EDIT_CAN_PASTE | DHYANA_CM_EDIT_CAN_SELECT_ALL;
  b.truncated = DHYANA_CM_TRUNCATED_SRC;
  b.suggestionCount = 2;
  cm.Struct(b)
      .Str("https://l/")
      .Str("title")
      .Str("data:image/png,")
      .Str("https://p/")
      .Str("https://f/")
      .Str("sel")
      .Str("helo")
      .Str("hello")
      .Str("help");
  uint32_t len = dhyana_writer_finish(&cm.mW, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(cm.mBuf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::ContextMenu);
  EXPECT_EQ(msg.mRequestId, 9u);
  EXPECT_EQ(msg.mY, 60.5);
  EXPECT_TRUE(msg.mIsLink);
  EXPECT_TRUE(msg.mIsEditable);
  EXPECT_FALSE(msg.mIsSelection);
  EXPECT_TRUE(msg.mIsImage);
  EXPECT_TRUE(msg.mCanPaste);
  EXPECT_FALSE(msg.mCanCopy);
  EXPECT_TRUE(msg.mSrcTruncated);
  EXPECT_FALSE(msg.mLinkTruncated);
  EXPECT_EQ(msg.mLinkURL, "https://l/"_ns);
  EXPECT_EQ(msg.mTitleText, u"title"_ns);
  EXPECT_EQ(msg.mURL, "https://p/"_ns);
  EXPECT_EQ(msg.mFrameURL, "https://f/"_ns);
  EXPECT_EQ(msg.mText, u"sel"_ns);
  EXPECT_EQ(msg.mMisspelledWord, u"helo"_ns);
  ASSERT_EQ(msg.mSuggestions.Length(), 2u);
  EXPECT_EQ(msg.mSuggestions[1], u"help"_ns);

  HostMessage closed(DHYANA_MSG_CONTEXT_MENU_CLOSED, 4);
  closed.Struct(DhyanaContextMenuClosed{9});
  len = dhyana_writer_finish(&closed.mW, 1);
  cefhost::InMessage cmsg;
  ASSERT_TRUE(cefhost::Decode(closed.mBuf, len, {}, cmsg));
  EXPECT_EQ(cmsg.mKind, cefhost::InMessage::Kind::ContextMenuClosed);
  EXPECT_EQ(cmsg.mRequestId, 9u);

  auto out = cefhost::ContextMenuCommand(4, 9, "replaceMisspelling"_ns,
                                         "hello"_ns);
  ASSERT_TRUE(out);
  DhyanaReader r;
  DhyanaMsgHeader h;
  ASSERT_TRUE(dhyana_reader_init(&r, out->mData.Elements(),
                                 out->mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_CONTEXT_MENU_COMMAND));
  DhyanaContextMenuCommand c;
  dhyana_read_struct(&r, &c, sizeof c);
  EXPECT_EQ(c.requestId, 9u);
  EXPECT_EQ(c.command, uint32_t(DHYANA_CM_REPLACE_MISSPELLING));
  const char* s;
  uint32_t n;
  dhyana_read_str(&r, &s, &n);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(nsDependentCSubstring(s, n), "hello"_ns);

  auto cancel = cefhost::ContextMenuCommand(4, 9, "cancel"_ns, ""_ns);
  ASSERT_TRUE(cancel);
  ASSERT_TRUE(dhyana_reader_init(&r, cancel->mData.Elements(),
                                 cancel->mData.Length(), &h));
  dhyana_read_struct(&r, &c, sizeof c);
  EXPECT_EQ(c.command, uint32_t(DHYANA_CM_CANCEL));
  EXPECT_FALSE(cefhost::ContextMenuCommand(4, 9, "explode"_ns, ""_ns));
}

TEST(ZenCefHost, DeviceChooserCodec)
{
  auto reply = cefhost::DeviceChooserReply(4, 9, DHYANA_DC_REPLY_SELECT, 3);
  DhyanaMsgHeader h;
  DhyanaReader r;
  ASSERT_TRUE(dhyana_reader_init(&r, reply.mData.Elements(),
                                 reply.mData.Length(), &h));
  EXPECT_EQ(h.type, 80u);  // the range in HOST_PROTOCOL.md
  EXPECT_EQ(h.viewId, 4u);
  DhyanaDeviceChooserReply d;
  dhyana_read_struct(&r, &d, sizeof d);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(d.requestId, 9u);
  EXPECT_EQ(d.action, DHYANA_DC_REPLY_SELECT);
  EXPECT_EQ(d.optionId, 3u);
}

TEST(ZenCefHost, EmeCodec)
{
  // HELLO says whether pages may use DRM; off unless asked for.
  auto allowsEme = [](const cefhost::OutMessage& aHello) {
    DhyanaReader r;
    DhyanaMsgHeader h;
    EXPECT_TRUE(dhyana_reader_init(&r, aHello.mData.Elements(),
                                   aHello.mData.Length(), &h));
    DhyanaHello hb;
    dhyana_read_struct(&r, &hb, sizeof hb);
    const char* s;
    uint32_t n;
    dhyana_read_str(&r, &s, &n);
    uint32_t flags = dhyana_read_u32(&r);
    EXPECT_FALSE(r.error);
    return (flags & DHYANA_GECKO_ALLOW_EME) != 0;
  };
  EXPECT_FALSE(allowsEme(cefhost::Hello(42, "1.0"_ns)));
  EXPECT_TRUE(allowsEme(cefhost::Hello(42, "1.0"_ns, false, true)));

  HostMessage blocked(DHYANA_MSG_EME_BLOCKED, 4);
  blocked.Struct(DhyanaEmeBlocked{1})
      .Str("com.widevine.alpha")
      .Str("https://example.com/watch");
  uint32_t len = dhyana_writer_finish(&blocked.mW, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(blocked.mBuf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::EmeBlocked);
  EXPECT_EQ(msg.mViewId, 4u);
  EXPECT_TRUE(msg.mFlag);
  EXPECT_TRUE(msg.mKeySystem.EqualsLiteral("com.widevine.alpha"));
  EXPECT_TRUE(msg.mFrameURL.EqualsLiteral("https://example.com/watch"));
}

TEST(ZenCefHost, MediaCodec)
{
  HostMessage m(DHYANA_MSG_MEDIA_SESSION, 4);
  DhyanaMediaSession s{};
  s.flags = DHYANA_MEDIA_CONTROLLABLE | DHYANA_MEDIA_HAS_POSITION;
  s.actions = 1u << DHYANA_MEDIA_NEXT_TRACK;
  s.duration = -1;
  s.position = 3.5;
  s.rate = 1;
  s.artworkCount = 1;
  m.Struct(s).Str("Song").Str("Band").Str("Album");
  m.Str("https://example.com/a.png").Str("image/png").Str("96x96");
  uint32_t len = dhyana_writer_finish(&m.mW, 1);
  cefhost::InMessage msg;
  ASSERT_TRUE(cefhost::Decode(m.mBuf, len, {}, msg));
  EXPECT_EQ(msg.mKind, cefhost::InMessage::Kind::MediaSession);
  EXPECT_TRUE(msg.mMedia.mControllable);
  EXPECT_FALSE(msg.mMedia.mPlaying);
  EXPECT_TRUE(msg.mMedia.mHasPosition);
  EXPECT_EQ(msg.mMedia.mDuration, -1.0);
  EXPECT_EQ(msg.mMedia.mPosition, 3.5);
  EXPECT_TRUE(msg.mMedia.mTitle.EqualsLiteral("Song"));
  EXPECT_TRUE(msg.mMedia.mAlbum.EqualsLiteral("Album"));
  ASSERT_EQ(msg.mMedia.mArtwork.Length(), 1u);
  EXPECT_TRUE(msg.mMedia.mArtwork[0].mSizes.EqualsLiteral("96x96"));

  // A count larger than what follows is malformed, not a crash.
  HostMessage bad(DHYANA_MSG_MEDIA_SESSION, 4);
  s.artworkCount = 1000;
  bad.Struct(s).Str("Song").Str("Band").Str("Album");
  len = dhyana_writer_finish(&bad.mW, 1);
  cefhost::InMessage badMsg;
  EXPECT_FALSE(cefhost::Decode(bad.mBuf, len, {}, badMsg));

  auto action =
      cefhost::SendMediaAction(4, cefhost::MediaAction::SeekTo, 12.5);
  DhyanaMsgHeader h;
  DhyanaReader r;
  ASSERT_TRUE(dhyana_reader_init(&r, action.mData.Elements(),
                                 action.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_MEDIA_ACTION));
  DhyanaMediaAction a;
  dhyana_read_struct(&r, &a, sizeof a);
  EXPECT_EQ(a.action, uint32_t(DHYANA_MEDIA_SEEK_TO));
  EXPECT_EQ(a.value, 12.5);

  HostMessage pip(DHYANA_MSG_PIP_STATE, 4);
  pip.Struct(DhyanaPipState{1, 1, 640, 360});
  len = dhyana_writer_finish(&pip.mW, 1);
  cefhost::InMessage pipMsg;
  ASSERT_TRUE(cefhost::Decode(pip.mBuf, len, {}, pipMsg));
  EXPECT_EQ(pipMsg.mKind, cefhost::InMessage::Kind::PipState);
  EXPECT_TRUE(pipMsg.mFlag && pipMsg.mPlaying);
  EXPECT_EQ(pipMsg.mWidth, 640u);
  EXPECT_EQ(pipMsg.mHeight, 360u);
}

TEST(ZenCefHost, MediaController)
{
  using mozilla::dom::MediaControlKey;
  using mozilla::dom::MediaControlService;
  RefPtr<MediaControlService> service = MediaControlService::GetService();
  ASSERT_TRUE(service);
  const uint32_t before = service->GetActiveControllersNum();

  nsTArray<std::pair<cefhost::MediaAction, double>> actions;
  CefMedia media([&](const CefMedia::Action& aAction) {
    cefhost::MediaAction action;
    double value;
    if (ToHostAction(aAction, action, value)) {
      actions.AppendElement(std::make_pair(action, value));
    }
  });
  RefPtr<mozilla::dom::MediaController> controller = media.Controller();

  cefhost::MediaState state;
  EXPECT_FALSE(media.Update(state, false)) << "nothing to control yet";
  EXPECT_FALSE(controller->IsActive());

  state.mControllable = state.mPlaying = true;
  state.mTitle = u"Song"_ns;
  state.mArtist = u"Band"_ns;
  state.mActions = 1u << uint32_t(cefhost::MediaAction::NextTrack);
  state.mHasPosition = true;
  state.mDuration = 200;
  state.mPosition = 10;
  state.mRate = 1;
  EXPECT_TRUE(media.Update(state, false)) << "playing activates it";
  EXPECT_TRUE(controller->IsActive());
  EXPECT_TRUE(controller->IsPlaying());
  EXPECT_TRUE(controller->IsAudible());
  EXPECT_EQ(service->GetActiveControllersNum(), before + 1);
  EXPECT_TRUE(controller->GetCurrentMediaMetadata().mTitle.EqualsLiteral("Song"));
  auto position = controller->GetCurrentPositionState();
  ASSERT_TRUE(position);
  EXPECT_EQ(position->mDuration, 200.0);
  // The supported keys arrive as an event.
  mozilla::SpinEventLoopUntil("ZenCefHost keys"_ns, [&] {
    return controller->GetSupportedMediaKeys().Contains(
        MediaControlKey::Nexttrack);
  });

  EXPECT_FALSE(media.Update(state, false)) << "already active";
  controller->NextTrack();
  controller->Pause();
  controller->SeekTo(42, false);
  controller->SeekForward(0);
  controller->SetVolume(0.5);  // Chromium has none
  ASSERT_EQ(actions.Length(), 4u);
  EXPECT_EQ(actions[0].first, cefhost::MediaAction::NextTrack);
  EXPECT_EQ(actions[1].first, cefhost::MediaAction::Pause);
  EXPECT_EQ(actions[2].first, cefhost::MediaAction::SeekTo);
  EXPECT_EQ(actions[2].second, 42.0);
  EXPECT_EQ(actions[3].second, 10.0) << "a default distance";

  state.mPlaying = false;
  media.Update(state, false);
  EXPECT_FALSE(controller->IsPlaying());
  EXPECT_TRUE(controller->IsActive()) << "paused media can be resumed";

  // Private windows: nothing about the page leaves the controller.
  media.Update(state, true);
  EXPECT_FALSE(
      controller->GetCurrentMediaMetadata().mTitle.EqualsLiteral("Song"));

  // Without a position the duration is endless, never missing.
  state.mHasPosition = false;
  media.Update(state, false);
  position = controller->GetCurrentPositionState();
  ASSERT_TRUE(position);
  EXPECT_TRUE(std::isinf(position->mDuration));

  media.Update(cefhost::MediaState(), false);
  EXPECT_FALSE(controller->IsActive()) << "the page has no media any more";
  state.mPlaying = true;
  EXPECT_TRUE(media.Update(state, false)) << "and starts again";
  EXPECT_TRUE(controller->GetCurrentMediaMetadata().mTitle.EqualsLiteral("Song"));

  media.Shutdown();
  EXPECT_FALSE(controller->IsActive());
  EXPECT_EQ(service->GetActiveControllersNum(), before);
  controller->Play();
  EXPECT_EQ(actions.Length(), 4u) << "a dead tab gets no actions";
}

TEST(ZenCefHost, DevToolsCodec)
{
  auto show = cefhost::ShowDevTools(4, 12, 800, 300, 2.0, 40, 60.5);
  DhyanaMsgHeader h;
  DhyanaReader r;
  ASSERT_TRUE(dhyana_reader_init(&r, show.mData.Elements(),
                                 show.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_SHOW_DEVTOOLS));
  EXPECT_EQ(h.viewId, 4u);
  DhyanaShowDevTools d;
  dhyana_read_struct(&r, &d, sizeof d);
  EXPECT_FALSE(r.error);
  EXPECT_EQ(d.devtoolsViewId, 12u);
  EXPECT_EQ(d.cssWidth, 800);
  EXPECT_EQ(d.cssHeight, 300);
  EXPECT_EQ(d.devicePixelRatio, 2.0);
  EXPECT_EQ(d.inspectX, 40);
  EXPECT_EQ(d.inspectY, 60.5);

  // No point: both coordinates become DHYANA_DEVTOOLS_NO_POINT.
  auto plain = cefhost::ShowDevTools(4, 12, 800, 300, 1.0, -1, 5);
  ASSERT_TRUE(dhyana_reader_init(&r, plain.mData.Elements(),
                                 plain.mData.Length(), &h));
  dhyana_read_struct(&r, &d, sizeof d);
  EXPECT_EQ(d.inspectX, DHYANA_DEVTOOLS_NO_POINT);
  EXPECT_EQ(d.inspectY, DHYANA_DEVTOOLS_NO_POINT);

  auto close = cefhost::CloseDevTools(4);
  ASSERT_TRUE(dhyana_reader_init(&r, close.mData.Elements(),
                                 close.mData.Length(), &h));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_CLOSE_DEVTOOLS));
  EXPECT_EQ(h.bodyLen, 0u);
}

TEST(ZenCefHost, ChannelDeliversFdsAndReportsEOF)
{
  SocketPair pair;
  RecordingListener listener;
  RefPtr<CefHostChannel> channel =
      CefHostChannel::Open(std::move(pair.mGecko), &listener);
  ASSERT_TRUE(channel);

  int memfd = MemfdCreate("zen-gtest");
  ASSERT_GE(memfd, 0);
  ASSERT_TRUE(HostMessage(DHYANA_MSG_VIEW_CREATED, 1).Send(pair.mHost.get()));
  ASSERT_TRUE(HostMessage(DHYANA_MSG_TITLE_CHANGED, 1)
                  .Str("hi")
                  .Send(pair.mHost.get(), &memfd, 1));
  close(memfd);
  EXPECT_TRUE(WaitFor([&] { return listener.Count() == 2; }));
  EXPECT_EQ(listener.FdCount(), 1u);

  // Gecko -> host.
  EXPECT_TRUE(channel->Send(std::move(cefhost::Stop(1).mData)));
  uint8_t buf[DHYANA_MAX_MESSAGE];
  DhyanaMsgHeader h;
  DhyanaReader r;
  ASSERT_TRUE(ReadFromGecko(pair.mHost.get(), h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_STOP));

  // The host dies: one OnChannelClosed, and sends fail afterwards.
  pair.mHost.reset();
  EXPECT_TRUE(WaitFor([&] { return listener.Closed() == 1; }));
  EXPECT_TRUE(channel->IsClosed());
  EXPECT_FALSE(channel->Send(std::move(cefhost::Stop(1).mData)));
  channel->Close();
  EXPECT_EQ(listener.Closed(), 1);
}

TEST(ZenCefHost, ChannelNeverBlocksAndCoalesces)
{
  SocketPair pair;
  RecordingListener listener;
  RefPtr<CefHostChannel> channel =
      CefHostChannel::Open(std::move(pair.mGecko), &listener);
  ASSERT_TRUE(channel);

  // Fill the socket: the host doesn't read. Send() must keep returning
  // promptly and start queueing.
  PRIntervalTime start = PR_IntervalNow();
  int sent = 0;
  while (channel->QueuedForTesting() == 0 && sent < 10000) {
    nsAutoCString url;
    url.AppendPrintf("https://example.org/%0*d", 30000, sent);
    auto load = cefhost::LoadURI(1, url);
    ASSERT_TRUE(channel->Send(std::move(load.mData)));
    ++sent;
  }
  EXPECT_GT(channel->QueuedForTesting(), 0u) << "after " << sent << " sends";
  EXPECT_LT(PR_IntervalToMilliseconds(PR_IntervalNow() - start), 2000u);

  // Moves replace each other while queued; clicks don't.
  size_t queued = channel->QueuedForTesting();
  for (int i = 0; i < 50; ++i) {
    auto move = cefhost::Mouse(1, "mousemove"_ns, i, i, -1, 0, 0);
    ASSERT_TRUE(channel->Send(std::move(move->mData), move->mCoalesceKey));
  }
  EXPECT_EQ(channel->QueuedForTesting(), queued + 1);
  auto click = cefhost::Mouse(1, "mousedown"_ns, 1, 1, 0, 0, 1);
  ASSERT_TRUE(channel->Send(std::move(click->mData), click->mCoalesceKey));
  EXPECT_EQ(channel->QueuedForTesting(), queued + 2);

  // The host reads everything: the queue drains in order, the last move
  // (x = 49) right before the click.
  uint8_t buf[DHYANA_MAX_MESSAGE];
  DhyanaMsgHeader h;
  DhyanaReader r;
  double lastMoveX = -1;
  uint32_t lastType = 0;
  int total = 0;
  while (ReadFromGecko(pair.mHost.get(), h, r, buf)) {
    ++total;
    if (h.type == DHYANA_MSG_MOUSE) {
      DhyanaMouse m;
      dhyana_read_struct(&r, &m, sizeof m);
      if (m.type == DHYANA_MOUSE_MOVE) {
        lastMoveX = m.x;
      }
      lastType = m.type;
      if (m.type == DHYANA_MOUSE_DOWN) {
        break;
      }
    }
  }
  EXPECT_EQ(total, sent + 2);
  EXPECT_EQ(lastMoveX, 49.0);
  EXPECT_EQ(lastType, uint32_t(DHYANA_MOUSE_DOWN));
  EXPECT_TRUE(WaitFor([&] { return channel->QueuedForTesting() == 0; }));
  channel->Close();
  EXPECT_EQ(listener.Closed(), 0) << "Close() itself reports nothing";
}

TEST(ZenCefHost, FrameSetupChecks)
{
  using cefhost::CheckDmabufSetup;
  using cefhost::CheckShmSetup;
  using cefhost::InMessage;

  // shm: a 4x2 BGRA frame, stride 16, halves of 32 bytes.
  auto shm = [] {
    InMessage m;
    m.mLayer = 0;
    m.mWidth = 4;
    m.mHeight = 2;
    m.mStride = 16;
    m.mFormat = DHYANA_FORMAT_BGRA8;
    m.mHalfSize = 32;
    return m;
  };
  int good = SealedMemfd("ok", 64);
  ASSERT_GE(good, 0);
  EXPECT_EQ(CheckShmSetup(shm(), good), nullptr);

  int shortFd = SealedMemfd("short", 63);
  EXPECT_STREQ(CheckShmSetup(shm(), shortFd), "memfd shorter than its halves");
  // Short and unsealed: refused for the seal, which is checked first.
  int shortUnsealed = SealedMemfd("short-unsealed", 63, /* aSeal */ false);
  EXPECT_STREQ(CheckShmSetup(shm(), shortUnsealed),
               "memfd not sealed against shrinking");
  close(shortUnsealed);
  int unsealed = SealedMemfd("unsealed", 64, /* aSeal */ false);
  EXPECT_STREQ(CheckShmSetup(shm(), unsealed),
               "memfd not sealed against shrinking");
  int p[2];
  ASSERT_EQ(pipe(p), 0);
  EXPECT_STREQ(CheckShmSetup(shm(), p[0]), "not a file");
  EXPECT_STREQ(CheckShmSetup(shm(), -1), "not a file");

  auto m = shm();
  m.mWidth = 0xFFFFFFFFu;  // width * 4 would overflow 32 bits
  EXPECT_STREQ(CheckShmSetup(m, good), "bad size");
  m = shm();
  m.mStride = 12;  // shorter than a row
  EXPECT_STREQ(CheckShmSetup(m, good), "bad stride");
  m = shm();
  m.mHalfSize = 31;  // shorter than stride * height
  EXPECT_STREQ(CheckShmSetup(m, good), "bad half size");
  m = shm();
  m.mHalfSize = uint64_t(1) << 40;  // * 2 must not be trusted
  EXPECT_STREQ(CheckShmSetup(m, good), "bad half size");
  m = shm();
  m.mFormat = 0x99;
  EXPECT_STREQ(CheckShmSetup(m, good), "unsupported format");
  m = shm();
  m.mLayer = 7;
  EXPECT_STREQ(CheckShmSetup(m, good), "bad layer");

  // dmabuf: a 4x2 AR24 frame in one plane of 32 bytes (a memfd stands in
  // for the dmabuf: lseek gives its size the same way).
  auto dmabuf = [](size_t aBufSize, uint32_t aStride, uint32_t aOffset) {
    InMessage d;
    d.mLayer = 0;
    d.mIndex = 1;
    d.mRingSize = 6;
    d.mWidth = 4;
    d.mHeight = 2;
    d.mFormat = 0x34325241;  // AR24
    d.mPlanes.AppendElement(cefhost::DmabufPlane{aStride, aOffset});
    d.mFds.AppendElement(mozilla::UniqueFileHandle(SealedMemfd("buf", aBufSize)));
    return d;
  };
  EXPECT_EQ(CheckDmabufSetup(dmabuf(32, 16, 0), 8), nullptr);
  EXPECT_STREQ(CheckDmabufSetup(dmabuf(31, 16, 0), 8),
               "plane outside its buffer");
  EXPECT_STREQ(CheckDmabufSetup(dmabuf(64, 16, 33), 8),
               "plane outside its buffer");
  EXPECT_STREQ(CheckDmabufSetup(dmabuf(64, 12, 0), 8), "bad stride");
  EXPECT_STREQ(CheckDmabufSetup(dmabuf(64, 0, 0), 8), "bad stride");
  auto d = dmabuf(32, 16, 0);
  d.mFormat = 0x30335241;  // AR30: not a format CEF paints in
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "unsupported fourcc");
  d = dmabuf(32, 16, 0);
  d.mRingSize = 9;
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "bad ring size or slot");
  d = dmabuf(32, 16, 0);
  d.mIndex = 6;
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "bad ring size or slot");
  d = dmabuf(32, 16, 0);
  d.mHeight = cefhost::kMaxFrameSide + 1;
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "bad size");
  d = dmabuf(32, 16, 0);
  d.mFds.Clear();
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "bad plane count");
  d = dmabuf(32, 16, 0);
  d.mFds[0] = mozilla::UniqueFileHandle(dup(p[0]));  // a pipe has no size
  EXPECT_STREQ(CheckDmabufSetup(d, 8), "plane fd has no size");

  for (int fd : {good, shortFd, unsealed, p[0], p[1]}) {
    close(fd);
  }
}

TEST(ZenCefHost, ShmFramesAreCopiedAndAcked)
{
  SocketPair pair;
  RefPtr<CefHost> host = CefHost::ConnectForTesting(nullptr, std::move(pair.mGecko));
  ASSERT_TRUE(host);
  int fd = pair.mHost.get();
  uint8_t buf[DHYANA_MAX_MESSAGE];
  DhyanaMsgHeader h;
  DhyanaReader r;
  ASSERT_TRUE(ReadFromGecko(fd, h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_HELLO));
  DhyanaHello hello;
  dhyana_read_struct(&r, &hello, sizeof hello);
  EXPECT_EQ(hello.protocolVersion, DHYANA_HOST_PROTOCOL_VERSION);

  // A 4x2 frame, stride 20 (padded), two halves.
  const uint32_t w = 4, hgt = 2, stride = 20, half = stride * hgt;
  int memfd = SealedMemfd("dhyana-frame", half * 2);
  ASSERT_GE(memfd, 0);
  auto* map = static_cast<uint8_t*>(
      mmap(nullptr, half * 2, PROT_READ | PROT_WRITE, MAP_SHARED, memfd, 0));
  ASSERT_NE(map, MAP_FAILED);
  for (uint32_t y = 0; y < hgt; ++y) {
    for (uint32_t x = 0; x < w; ++x) {
      uint8_t* px = map + half + y * stride + x * 4;  // half 1
      px[0] = uint8_t(x);       // B
      px[1] = uint8_t(y);       // G
      px[2] = 0xC0;             // R
      px[3] = 0xFF;             // A
    }
  }
  DhyanaFrameShmSetup setup{0, 5, w, hgt, stride, DHYANA_FORMAT_BGRA8, half};
  ASSERT_TRUE(HostMessage(DHYANA_MSG_FRAME_SHM_SETUP, 9)
                  .Struct(setup)
                  .Send(fd, &memfd, 1));
  close(memfd);
  DhyanaFrameShm frame{0, 5, 1, 1};
  DhyanaRect dirty{0, 0, int32_t(w), int32_t(hgt)};
  ASSERT_TRUE(
      HostMessage(DHYANA_MSG_FRAME_SHM, 9).Struct(frame).Struct(dirty).Send(fd));

  // Acked once copied, before the main thread even looks.
  ASSERT_TRUE(ReadFromGecko(fd, h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_FRAME_ACK));
  EXPECT_EQ(h.viewId, 9u);
  DhyanaFrameAck ack;
  dhyana_read_struct(&r, &ack, sizeof ack);
  EXPECT_EQ(ack.generation, 5u);
  EXPECT_EQ(ack.index, 1u);

  mozilla::Maybe<CefFrame> got;
  mozilla::SpinEventLoopUntil("ZenCefHost frame"_ns, [&] {
    got = host->TakeFrame(9, 0);
    return got.isSome();
  });
  ASSERT_TRUE(got && got->mSurface);
  EXPECT_EQ(got->mDirty.Length(), 1u);
  RefPtr<mozilla::gfx::DataSourceSurface> data =
      got->mSurface->GetDataSurface();
  ASSERT_TRUE(data);
  EXPECT_EQ(data->GetSize(), mozilla::gfx::IntSize(4, 2));
  mozilla::gfx::DataSourceSurface::ScopedMap mapped(
      data, mozilla::gfx::DataSourceSurface::READ);
  ASSERT_TRUE(mapped.IsMapped());
  const uint8_t* px = mapped.GetData() + 1 * mapped.GetStride() + 3 * 4;
  EXPECT_EQ(px[0], 3);
  EXPECT_EQ(px[1], 1);
  EXPECT_EQ(px[2], 0xC0);
  // The surface is Gecko's own copy: the host may reuse the half now.
  memset(map + half, 0, half);
  EXPECT_EQ(px[2], 0xC0);

  // Surfaces are reused: once each of the three is made, a frame copies
  // only the damage that surface missed.
  const int32_t firstIndex = got->mRingIndex;
  EXPECT_GE(firstIndex, 0);
  for (uint32_t i = 0; i < 2; ++i) {
    for (uint32_t y = 0; y < hgt; ++y) {
      for (uint32_t x = 0; x < w; ++x) {
        uint8_t* p = map + i * half + y * stride + x * 4;
        p[0] = uint8_t(x), p[1] = uint8_t(y), p[2] = 0xC0, p[3] = 0xFF;
      }
    }
  }
  auto sendFrame = [&](uint32_t aHalf, DhyanaRect aDirty) {
    DhyanaFrameShm f{0, 5, aHalf, 1};
    EXPECT_TRUE(
        HostMessage(DHYANA_MSG_FRAME_SHM, 9).Struct(f).Struct(aDirty).Send(fd));
    EXPECT_TRUE(ReadFromGecko(fd, h, r, buf));
    EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_FRAME_ACK));
    mozilla::Maybe<CefFrame> next;
    mozilla::SpinEventLoopUntil("ZenCefHost frame"_ns, [&] {
      next = host->TakeFrame(9, 0);
      return next.isSome();
    });
    return next;
  };
  auto second = sendFrame(0, DhyanaRect{0, 0, 1, 1});
  auto third = sendFrame(1, DhyanaRect{0, 0, 1, 1});
  ASSERT_TRUE(second && third);
  EXPECT_NE(second->mRingIndex, firstIndex);
  EXPECT_NE(third->mRingIndex, firstIndex);
  EXPECT_NE(third->mRingIndex, second->mRingIndex);
  // In damage: copied. Outside all damage since the first frame: not.
  map[1 * 4 + 2] = 0x11;                    // (1, 0)
  map[1 * stride + 3 * 4 + 2] = 0x22;       // (3, 1)
  auto fourth = sendFrame(0, DhyanaRect{1, 0, 1, 1});
  ASSERT_TRUE(fourth);
  EXPECT_EQ(fourth->mRingIndex, firstIndex) << "the oldest surface is reused";
  EXPECT_EQ(fourth->mSurface, got->mSurface);
  const uint8_t* base = mapped.GetData();
  EXPECT_EQ(base[1 * 4 + 2], 0x11) << "damaged pixel copied";
  EXPECT_EQ(base[0 * 4 + 2], 0xC0) << "frames 2-3 damage caught up";
  EXPECT_EQ(base[1 * mapped.GetStride() + 3 * 4 + 2], 0xC0)
      << "undamaged pixel left alone";
  munmap(map, half * 2);

  // An old generation's frame is acked but not shown.
  DhyanaFrameShm stale{0, 4, 0, 0};
  ASSERT_TRUE(HostMessage(DHYANA_MSG_FRAME_SHM, 9).Struct(stale).Send(fd));
  ASSERT_TRUE(ReadFromGecko(fd, h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_FRAME_ACK));
  NS_ProcessPendingEvents(nullptr);
  EXPECT_FALSE(host->TakeFrame(9, 0));

  // Hiding the view unmaps the frames, though it stays open: they are big,
  // and there can be many hidden tabs. Late frames are still acked.
  auto framesMapped = [] {
    std::ifstream maps("/proc/self/maps");
    std::string line;
    while (std::getline(maps, line)) {
      if (line.find("memfd:dhyana-frame") != std::string::npos) {
        return true;
      }
    }
    return false;
  };
  EXPECT_TRUE(framesMapped());
  host->TrimHiddenView(9);
  EXPECT_FALSE(framesMapped());
  DhyanaFrameShm late{0, 5, 1, 0};
  ASSERT_TRUE(HostMessage(DHYANA_MSG_FRAME_SHM, 9).Struct(late).Send(fd));
  ASSERT_TRUE(ReadFromGecko(fd, h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_FRAME_ACK));
  NS_ProcessPendingEvents(nullptr);
  EXPECT_FALSE(host->TakeFrame(9, 0));

  host->Shutdown();
  ASSERT_TRUE(ReadFromGecko(fd, h, r, buf));
  EXPECT_EQ(h.type, uint32_t(DHYANA_MSG_SHUTDOWN));
  int fds[DHYANA_MAX_FDS];
  unsigned nfds = 0;
  EXPECT_EQ(dhyana_ipc_recv(fd, buf, sizeof buf, fds, &nfds), 0)
      << "EOF after SHUTDOWN";
}
