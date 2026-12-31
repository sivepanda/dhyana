/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// dhyana-cef-host: CEF's browser process, outside Gecko.
//
// Gecko spawns it on the first Blink tab with one end of a SOCK_SEQPACKET
// socketpair (see ../HOST_PROTOCOL.md). The main thread is CEF's UI thread
// and runs CefRunMessageLoop. A reader thread turns datagrams into UI-thread
// tasks; a writer thread drains the outgoing queue, so a slow Gecko never
// blocks CEF. EOF on the socket ends the process.
//
// This executable links libcef and glibc only: no libxul, mozglue or
// mozjemalloc (libcef's allocator shim requires glibc malloc).

#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <limits.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <random>
#include <string>
#include <thread>

#include "GpuGuard.h"
#include "HostAutofill.h"
#include "HostCommon.h"
#include "HostExtensions.h"
#include "HostMedia.h"
#include "HostFrames.h"
#include "HostPolicy.h"
#include "HostPrivacy.h"
#include "HostSpelling.h"
#include "HostUI.h"
#include "HostNotifications.h"
#include "HostView.h"
#include "include/cef_app.h"
#include "include/cef_browser_process_handler.h"
#include "include/base/cef_callback.h"
#include "include/cef_task.h"
#include "include/cef_version.h"
#include "include/wrapper/cef_closure_task.h"

namespace dhyana {

HOST_GLOBAL HostConfig gConfig;

namespace {

int gSocket = -1;
bool gVerbose = false;
std::atomic<uint32_t> gSeq{0};

// --- Outgoing queue

struct Outgoing {
  std::vector<uint8_t> data;
  std::vector<int> fds;
};

std::mutex gOutLock;
HOST_GLOBAL std::condition_variable gOutCv;
HOST_GLOBAL std::deque<Outgoing> gOut;
bool gOutClosed = false;

void WriterThread() {
  for (;;) {
    Outgoing o;
    {
      std::unique_lock<std::mutex> lock(gOutLock);
      gOutCv.wait(lock, [] { return !gOut.empty() || gOutClosed; });
      if (gOut.empty()) return;
      o = std::move(gOut.front());
      gOut.pop_front();
    }
    if (!gOutClosed &&
        dhyana_ipc_send(gSocket, o.data.data(), uint32_t(o.data.size()),
                        o.fds.data(), unsigned(o.fds.size()), 0) != 0) {
      // EPIPE: Gecko is gone; the reader sees EOF and shuts us down.
      Log(1, "send failed: %s", strerror(errno));
      std::lock_guard<std::mutex> lock(gOutLock);
      gOutClosed = true;
    }
    for (int fd : o.fds) close(fd);
  }
}

// --- Incoming

void HandleMessage(const DhyanaMsgHeader& aHeader, DhyanaReader& aReader);

class MessageTask final : public CefTask {
 public:
  MessageTask(std::vector<uint8_t>&& aData, std::vector<int>&& aFds)
      : mData(std::move(aData)), mFds(std::move(aFds)) {}
  ~MessageTask() override {
    for (int fd : mFds) close(fd);
  }
  void Execute() override {
    DhyanaReader r;
    DhyanaMsgHeader h;
    if (dhyana_reader_init(&r, mData.data(), uint32_t(mData.size()), &h)) {
      HandleMessage(h, r);
    } else {
      Log(0, "malformed message (%zu bytes)", mData.size());
    }
  }

 private:
  std::vector<uint8_t> mData;
  std::vector<int> mFds;
  IMPLEMENT_REFCOUNTING(MessageTask);
};

void Watchdog(int aSeconds) {
  std::thread([aSeconds] {
    std::this_thread::sleep_for(std::chrono::seconds(aSeconds));
    Log(0, "shutdown took longer than %ds; exiting", aSeconds);
    _exit(0);
  }).detach();
}

void ShutdownTask(const char* aWhy) { BeginShutdown(aWhy); }

void ReaderThread() {
  std::vector<uint8_t> buf(DHYANA_MAX_MESSAGE);
  for (;;) {
    int fds[DHYANA_MAX_FDS];
    unsigned nfds = 0;
    ssize_t n = dhyana_ipc_recv(gSocket, buf.data(), uint32_t(buf.size()), fds,
                                &nfds);
    if (n < 0 && errno == EMSGSIZE) {
      Log(0, "dropped an oversized message");
      continue;
    }
    if (n <= 0) {
      if (n == 0) {
        Log(1, "EOF from Gecko");
      } else {
        Log(0, "recv failed: %s", strerror(errno));
      }
      // Exit even if the UI thread is wedged.
      Watchdog(5);
      CefPostTask(TID_UI, base::BindOnce(&ShutdownTask, "EOF"));
      return;
    }
    std::vector<uint8_t> data(buf.begin(), buf.begin() + n);
    std::vector<int> fdv(fds, fds + nfds);
    CefPostTask(TID_UI, new MessageTask(std::move(data), std::move(fdv)));
  }
}

// --- Dispatch (UI thread)

std::string ReadStr(DhyanaReader& r) {
  const char* s;
  uint32_t n;
  dhyana_read_str(&r, &s, &n);
  return std::string(s, n);
}

template <typename T>
T ReadStruct(DhyanaReader& r) {
  T v;
  dhyana_read_struct(&r, &v, sizeof v);
  return v;
}

void HandleMessage(const DhyanaMsgHeader& aHeader, DhyanaReader& r) {
  uint32_t id = aHeader.viewId;
  if (aHeader.type == DHYANA_MSG_HELLO) {
    auto hello = ReadStruct<DhyanaHello>(r);
    std::string app = ReadStr(r);
    // Optional, after the string (older Geckos don't send it).
    uint32_t geckoFlags = 0;
    if (!r.error && r.len - r.pos >= sizeof geckoFlags) {
      dhyana_read_bytes(&r, &geckoFlags, sizeof geckoFlags);
    }
    gConfig.geckoFlags = geckoFlags;
    OnGeckoFlagsKnown();
    Log(1, "hello from Gecko pid %u (%s), protocol %u, flags %#x", hello.geckoPid,
        app.c_str(), hello.protocolVersion, geckoFlags);
    char chromium[64];
    Format(chromium, "%d.%d.%d.%d", CHROME_VERSION_MAJOR, CHROME_VERSION_MINOR,
           CHROME_VERSION_BUILD, CHROME_VERSION_PATCH);
    DhyanaHelloReply reply{DHYANA_HOST_PROTOCOL_VERSION,
                           uint32_t(gConfig.sharedTextureSupported),
                           uint32_t(getpid())};
    uint32_t capabilities =
        DHYANA_CAP_EXTERNAL_BEGIN_FRAME | DHYANA_CAP_SET_FRAME_RATE | DHYANA_CAP_PRIVACY |
        DHYANA_CAP_UI | DHYANA_CAP_ACCESSIBILITY;
#if defined(CEF_HAS_OSR_DEVTOOLS)
    // Stock CEF opens DevTools in a window of its own (cef-osr-devtools.diff).
    capabilities |= DHYANA_CAP_DEVTOOLS;
#endif
    if (kDeviceChoosersSupported) capabilities |= DHYANA_CAP_DEVICE_CHOOSER;
#ifdef CEF_HAS_MEDIA_SESSION
    capabilities |= DHYANA_CAP_MEDIA_SESSION;
#endif
#ifdef CEF_HAS_OSR_PICTURE_IN_PICTURE
    capabilities |= DHYANA_CAP_PIP;
#endif
    capabilities |= AutofillCapability();
    Msg(DHYANA_MSG_HELLO_REPLY, 0)
        .Struct(reply)
        .Str(CEF_VERSION)
        .Str(chromium)
        .Struct(capabilities)
        .Send();
    return;
  }
  if (aHeader.type == DHYANA_MSG_SHUTDOWN) {
    BeginShutdown("Shutdown");
    return;
  }
  if (aHeader.type == DHYANA_MSG_CREATE_VIEW) {
    auto cv = ReadStruct<DhyanaCreateView>(r);
    std::string url = ReadStr(r);
    if (r.error) return;
    // Optional, after the string (older Geckos don't send it).
    uint32_t viewFlags = 0;
    if (r.len - r.pos >= sizeof viewFlags) {
      dhyana_read_bytes(&r, &viewFlags, sizeof viewFlags);
    }
    ViewParams p;
    p.cssWidth = cv.cssWidth;
    p.cssHeight = cv.cssHeight;
    p.dpr = cv.devicePixelRatio > 0 ? cv.devicePixelRatio : 1.0;
    p.contextId = cv.contextId;
    p.isPrivate = (cv.contextFlags & DHYANA_CONTEXT_PRIVATE) != 0;
    p.wantsShared = cv.wantsShared != 0;
    p.backgroundRGBA = cv.backgroundRGBA;
    p.frameRate = cv.frameRate;
    p.externalBeginFrame = (viewFlags & DHYANA_VIEW_EXTERNAL_BEGIN_FRAME) != 0;
    CreateView(id, p, url);
    return;
  }
  if (aHeader.type == DHYANA_MSG_CLOSE_VIEW) {
    CloseView(id);
    return;
  }
  if (aHeader.type >= 0x200 && aHeader.type <= 0x20F) {
    auto body = ReadStruct<DhyanaPrivacy>(r);
    std::string text = ReadStr(r);
    if (!r.error) HandlePrivacyMessage(aHeader.type, body, text);
    return;
  }
  if (aHeader.type == DHYANA_MSG_NEW_WINDOW_REPLY) {
    auto reply = ReadStruct<DhyanaNewWindowReply>(r);
    if (!r.error) HandleNewWindowReply(id, reply);
    return;
  }
  if (aHeader.type == DHYANA_MSG_UI_COMMAND) {
    auto ui = ReadStruct<DhyanaUI>(r);
    std::string text = ReadStr(r);
    if (!r.error) OnUICommandPiece(id, ui.flags, text);
    return;
  }

  CefRefPtr<HostView> view = FindView(id);
  if (!view) {
    Log(1, "message %#x for unknown view %u", aHeader.type, id);
    return;
  }
  switch (aHeader.type) {
    case DHYANA_MSG_LOAD_URI: {
      std::string url = ReadStr(r);
      if (!r.error) view->LoadURL(url);
      break;
    }
    case DHYANA_MSG_GO_BACK:
      view->GoBack();
      break;
    case DHYANA_MSG_GO_FORWARD:
      view->GoForward();
      break;
    case DHYANA_MSG_STOP:
      view->Stop();
      break;
    case DHYANA_MSG_RELOAD:
      view->Reload(ReadStruct<DhyanaReload>(r).bypassCache != 0);
      break;
    case DHYANA_MSG_SET_SIZE: {
      auto s = ReadStruct<DhyanaSetSize>(r);
      if (!r.error) view->SetSize(s.cssWidth, s.cssHeight, s.devicePixelRatio);
      break;
    }
    case DHYANA_MSG_SET_ACTIVE:
      view->SetActive(ReadStruct<DhyanaBool>(r).value != 0);
      break;
    case DHYANA_MSG_SET_FOCUS:
      view->SetFocus(ReadStruct<DhyanaBool>(r).value != 0);
      break;
    case DHYANA_MSG_BEGIN_FRAME:
      view->BeginFrame();
      break;
    case DHYANA_MSG_SET_FRAME_RATE: {
      auto f = ReadStruct<DhyanaSetFrameRate>(r);
      if (!r.error) view->SetFrameRate(f.frameRate);
      break;
    }
    case DHYANA_MSG_SET_ZOOM: {
      auto z = ReadStruct<DhyanaSetZoom>(r);
      if (!r.error) view->SetZoom(z.factor);
      break;
    }
    case DHYANA_MSG_SET_MUTED:
      view->SetMuted(ReadStruct<DhyanaBool>(r).value != 0);
      break;
    case DHYANA_MSG_MOUSE: {
      auto m = ReadStruct<DhyanaMouse>(r);
      if (!r.error) view->Mouse(m);
      break;
    }
    case DHYANA_MSG_WHEEL: {
      auto w = ReadStruct<DhyanaWheel>(r);
      if (!r.error) view->Wheel(w);
      break;
    }
    case DHYANA_MSG_KEY: {
      auto k = ReadStruct<DhyanaKey>(r);
      std::string key = ReadStr(r), code = ReadStr(r), text = ReadStr(r);
      if (!r.error) view->Key(k, key, code, text);
      break;
    }
    case DHYANA_MSG_IME_SET_COMPOSITION: {
      auto c = ReadStruct<DhyanaImeSetComposition>(r);
      std::string text = ReadStr(r);
      if (!r.error) view->ImeSetComposition(text, c.cursor);
      break;
    }
    case DHYANA_MSG_IME_COMMIT: {
      std::string text = ReadStr(r);
      if (!r.error) view->ImeCommit(text);
      break;
    }
    case DHYANA_MSG_IME_CANCEL:
      view->ImeCancel();
      break;
    case DHYANA_MSG_FRAME_ACK: {
      auto a = ReadStruct<DhyanaFrameAck>(r);
      if (!r.error) view->FrameAck(a);
      break;
    }
    case DHYANA_MSG_SHOW_DEVTOOLS: {
      auto d = ReadStruct<DhyanaShowDevTools>(r);
      if (!r.error) view->ShowDevTools(d);
      break;
    }
    case DHYANA_MSG_CLOSE_DEVTOOLS:
      view->CloseDevTools();
      break;
    case DHYANA_MSG_MEDIA_ACTION: {
      auto a = ReadStruct<DhyanaMediaAction>(r);
      if (!r.error) view->MediaAction(a);
      break;
    }
    case DHYANA_MSG_PIP_ENTER: {
      auto p = ReadStruct<DhyanaPipEnter>(r);
      if (!r.error) view->PipEnter(p);
      break;
    }
    case DHYANA_MSG_PIP_SIZE: {
      auto s = ReadStruct<DhyanaPipSize>(r);
      if (!r.error) view->PipSize(s);
      break;
    }
    case DHYANA_MSG_PIP_COMMAND: {
      auto c = ReadStruct<DhyanaPipCommand>(r);
      if (!r.error) view->PipCommand(c);
      break;
    }
    case DHYANA_MSG_AUTOFILL_COMMAND: {
      std::string frame = ReadStr(r), document = ReadStr(r),
                  origin = ReadStr(r), json = ReadStr(r);
      if (!r.error) SendAutofillCommand(*view, frame, document, origin, json);
      break;
    }
    case DHYANA_MSG_A11Y_ENABLE: {
      auto b = ReadStruct<DhyanaBool>(r);
      if (!r.error) view->SetAccessibility(b.value != 0);
      break;
    }
    case DHYANA_MSG_A11Y_ACTION: {
      auto a = ReadStruct<DhyanaA11yAction>(r);
      std::string text = ReadStr(r);
      std::string endText = ReadStr(r);
      if (!r.error) view->Accessibility()->Action(a, text, endText);
      break;
    }
    case DHYANA_MSG_CARET_BROWSING: {
      auto b = ReadStruct<DhyanaBool>(r);
      if (!r.error) view->SetCaretBrowsing(b.value != 0);
      break;
    }
    case DHYANA_MSG_CONTEXT_MENU_COMMAND: {
      auto c = ReadStruct<DhyanaContextMenuCommand>(r);
      std::string arg;
      if (!r.error && r.pos < r.len) arg = ReadStr(r);  // arg may be omitted
      if (!r.error) view->ContextMenuCommand(c, arg);
      break;
    }
    case DHYANA_MSG_DEVICE_CHOOSER_REPLY: {
      auto c = ReadStruct<DhyanaDeviceChooserReply>(r);
      if (!r.error) view->DeviceChooserReply(c);
      break;
    }
    default:
      Log(0, "unknown message type %#x", aHeader.type);
      break;
  }
}

// --- Startup

// Reads HELLO, and PRIVACY_POLICY if HELLO announces it, before Chromium
// starts: its background requests begin at once and must already go through
// Zen's proxy. The messages are kept for HandleMessage. False: don't start.
HOST_GLOBAL std::vector<CefRefPtr<CefTask>> gEarlyMessages;

bool ReadStartupMessages() {
  std::vector<uint8_t> buf(DHYANA_MAX_MESSAGE);
  for (;;) {
    struct pollfd p = {gSocket, POLLIN, 0};
    if (poll(&p, 1, 10000) <= 0) {
      Log(0, "no HELLO or privacy settings from Gecko");
      return false;
    }
    int fds[DHYANA_MAX_FDS];
    unsigned nfds = 0;
    ssize_t n = dhyana_ipc_recv(gSocket, buf.data(), uint32_t(buf.size()), fds,
                                &nfds);
    if (n <= 0) return false;
    DhyanaReader r;
    DhyanaMsgHeader h;
    bool more = true;
    if (dhyana_reader_init(&r, buf.data(), uint32_t(n), &h)) {
      if (h.type == DHYANA_MSG_HELLO) {
        ReadStruct<DhyanaHello>(r);
        ReadStr(r);
        uint32_t flags = 0;
        if (!r.error && r.len - r.pos >= sizeof flags) {
          dhyana_read_bytes(&r, &flags, sizeof flags);
        }
        more = (flags & DHYANA_GECKO_SENDS_POLICY) != 0;
      } else if (h.type == DHYANA_MSG_PRIVACY_POLICY) {
        ReadStruct<DhyanaPrivacy>(r);
        std::string text = ReadStr(r);
        if (r.error) return false;
        SetPolicy(text);
        more = false;
      }
    }
    gEarlyMessages.push_back(
        new MessageTask(std::vector<uint8_t>(buf.begin(), buf.begin() + n),
                        std::vector<int>(fds, fds + nfds)));
    if (!more) return true;
  }
}

// Two Chromiums can't share a profile. When Gecko restarts the host (a new
// proxy, or a tab opened just after the idle shutdown), the old process may
// need a moment; Gecko kills it after 2 s. The kernel drops the lock with it.
void WaitForPreviousHost() {
  std::string path = gConfig.rootCache + "/host.lock";
  int fd = open(path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (fd < 0) return;
  for (int i = 0; i < 100 && flock(fd, LOCK_EX | LOCK_NB) != 0; ++i) {
    if (i == 0) Log(1, "waiting for the previous host to exit");
    usleep(50 * 1000);
  }
  // Stays open, and so locked, until this process ends.
}

// --- CefApp

// Names the card to Chromium. By itself it takes the one that isn't Intel's on
// a machine with two, also when that one is switched off, and then finds no
// device to decode video with.
void AppendGpuSwitches(CefRefPtr<CefCommandLine> aCommandLine) {
  if (!gConfig.renderNode.empty()) {
    aCommandLine->AppendSwitchWithValue("render-node-override",
                                        gConfig.renderNode);
  }
  if (gConfig.hardwareVideo) {
    aCommandLine->AppendSwitchWithValue("hardware-video-device-path",
                                        gConfig.renderNode);
  } else {
    aCommandLine->AppendSwitch("disable-accelerated-video-decode");
  }
}

class HostApp final : public CefApp, public CefBrowserProcessHandler {
 public:
  CefRefPtr<CefBrowserProcessHandler> GetBrowserProcessHandler() override {
    return this;
  }

  void OnRegisterCustomPreferences(
      cef_preferences_type_t aType,
      CefRawPtr<CefPreferenceRegistrar> aRegistrar) override {
    RegisterPrivacyDefaults(aType, aRegistrar);
  }

#ifdef CEF_HAS_NOTIFICATION_HANDLER
  CefRefPtr<CefNotificationHandler> GetNotificationHandler() override {
    // Asked once, while the first profile loads: before Gecko's hello, so
    // its flags aren't known yet. SendUI checks them.
    return CreateNotificationHandler();
  }
#endif

#ifdef CEF_HAS_EXTENSION_HANDLER
  CefRefPtr<CefExtensionHandler> GetExtensionHandler() override {
    return GetHostExtensionHandler();
  }
#endif

  void OnContextInitialized() override { OnGlobalContextReady(); }

  void OnBeforeChildProcessLaunch(
      CefRefPtr<CefCommandLine> aCommandLine) override {
    if (aCommandLine->GetSwitchValue("type").ToString() != "renderer") return;
    // patches/cef-private-fingerprinting.diff: a renderer reads the switch
    // that is for its kind of window. One key per session, so a
    // page gets the same canvas noise in every process, and other noise the
    // next time.
    static const std::string key = [] {
      std::random_device random;
      char hex[17];
      Format(hex, "%08x%08x", random(), random() | 1u);
      return std::string(hex);
    }();
    aCommandLine->AppendSwitchWithValue("private-window-noise", key);
    // As in Firefox, what an extension draws stays exact.
    if (PolicyIs("fingerprinting", "1") &&
        !aCommandLine->HasSwitch("extension-process")) {
      aCommandLine->AppendSwitchWithValue("normal-window-noise", key);
    }
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
    // Later changes: ApplyPolicyToAllContexts.
    aCommandLine->AppendSwitchWithValue("normal-window-noise-exceptions",
                                        PolicyValue("noise-exceptions"));
    aCommandLine->AppendSwitchWithValue(
        "private-window-noise-exceptions",
        PolicyValue("noise-exceptions.private"));
#endif
  }

  void OnBeforeCommandLineProcessing(
      const CefString& aProcessType,
      CefRefPtr<CefCommandLine> aCommandLine) override {
    // The sandbox stays on and no DevTools port opens (spec, Security).
    for (const char* banned :
         {"no-sandbox", "remote-debugging-port", "remote-debugging-pipe",
          "single-process", "no-zygote"}) {
      aCommandLine->RemoveSwitch(banned);
    }
    if (aProcessType.empty()) {
      AppendPrivacySwitches(aCommandLine);
      AppendExtensionSwitches(aCommandLine);
      // Gecko owns the media keys and MPRIS; Chromium must not register a
      // second player.
      MergeSwitch(aCommandLine, "disable-features", "HardwareMediaKeyHandling");
      // dmabufs only arrive with ozone x11 (tools/engine-spikes/cef/REPORT.md).
      aCommandLine->AppendSwitchWithValue("ozone-platform", gConfig.ozone);
      if (gConfig.ozone == "headless") {
        // No display to probe: go straight to SwiftShader instead of a GPU
        // process that fails on X and restarts.
        aCommandLine->AppendSwitchWithValue("use-angle", "swiftshader");
      }
      AppendGpuSwitches(aCommandLine);
      if (kDeviceChoosersSupported) {
        // Web Bluetooth is a stable Blink feature everywhere but Linux.
        aCommandLine->AppendSwitchWithValue("enable-blink-features",
                                            "WebBluetooth");
      }
    }
  }

  IMPLEMENT_REFCOUNTING(HostApp);
};

bool gShutdownStarted = false;

void QuitNow() {
  Log(1, "quitting with %zu browser(s) still open", LiveBrowserCount());
  CefQuitMessageLoop();
}

std::string ExeDir() {
  char buf[PATH_MAX];
  ssize_t n = readlink("/proc/self/exe", buf, sizeof buf - 1);
  if (n <= 0) return ".";
  buf[n] = 0;
  std::string s(buf);
  size_t slash = s.rfind('/');
  return slash == std::string::npos ? "." : s.substr(0, slash);
}

bool MakeDirs(const std::string& aPath) {
  std::string cur;
  for (size_t i = 0; i <= aPath.size(); ++i) {
    if (i == aPath.size() || aPath[i] == '/') {
      if (!cur.empty() && mkdir(cur.c_str(), 0700) != 0 && errno != EEXIST) {
        return false;
      }
    }
    if (i < aPath.size()) cur += aPath[i];
  }
  return true;
}

bool TakeSwitch(const char* aArg, const char* aSwitch, std::string& aOut) {
  size_t n = strlen(aSwitch);
  if (strncmp(aArg, aSwitch, n) != 0) return false;
  aOut = aArg + n;
  return true;
}

}  // namespace

void Log(int aLevel, const char* aFmt, ...) {
  if (aLevel > 0 && !gVerbose) return;
  char buf[2048];
  char* out = buf;
  va_list ap;
  va_start(ap, aFmt);
  vsnprintf(out, sizeof buf, aFmt, ap);
  va_end(ap);
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  fprintf(stderr, "[dhyana-cef-host %d %ld.%03ld] %s\n", int(getpid()),
          long(ts.tv_sec), long(ts.tv_nsec / 1000000), buf);
}

Msg::Msg(uint32_t aType, uint32_t aViewId)
    : mBuf(new uint8_t[DHYANA_MAX_MESSAGE]) {
  dhyana_writer_init(&mW, mBuf.get(), DHYANA_MAX_MESSAGE, aType, aViewId);
}

bool Msg::Send(std::vector<int> aFds) {
  uint32_t len = dhyana_writer_finish(&mW, gSeq.fetch_add(1) + 1);
  if (!len) {
    DhyanaMsgHeader h;
    memcpy(&h, mBuf.get(), sizeof h);
    Log(0, "message %#x for view %u does not fit; dropped", h.type, h.viewId);
    for (int fd : aFds) close(fd);
    return false;
  }
  std::vector<uint8_t> data(mBuf.get(), mBuf.get() + len);
  std::lock_guard<std::mutex> lock(gOutLock);
  if (gOutClosed) {
    for (int fd : aFds) close(fd);
    return false;
  }
  gOut.push_back(Outgoing{std::move(data), std::move(aFds)});
  gOutCv.notify_one();
  return true;
}

void BeginShutdown(const char* aWhy) {
  if (gShutdownStarted) return;
  gShutdownStarted = true;
  Log(1, "shutting down (%s)", aWhy);
  Watchdog(5);
  StopRequestChecks();
  CloseAllViews();  // quits the loop once the last browser is gone
  CefPostDelayedTask(TID_UI, base::BindOnce(&QuitNow), 1500);
}

}  // namespace dhyana

int main(int argc, char* argv[]) {
  using namespace dhyana;
  gVerbose = getenv("DHYANA_CEF_HOST_LOG") && *getenv("DHYANA_CEF_HOST_LOG") &&
             strcmp(getenv("DHYANA_CEF_HOST_LOG"), "0") != 0;

  std::string ipcFd, hardwareVideo;
  for (int i = 1; i < argc; ++i) {
    TakeSwitch(argv[i], DHYANA_SWITCH_IPC_FD, ipcFd) ||
        TakeSwitch(argv[i], DHYANA_SWITCH_ROOT_CACHE, gConfig.rootCache) ||
        TakeSwitch(argv[i], DHYANA_SWITCH_OZONE, gConfig.ozone) ||
        TakeSwitch(argv[i], DHYANA_SWITCH_RENDER_NODE, gConfig.renderNode) ||
        TakeSwitch(argv[i], DHYANA_SWITCH_HARDWARE_VIDEO, hardwareVideo) ||
        TakeSwitch(argv[i], DHYANA_SWITCH_LOCALE, gConfig.locale);
  }
  gConfig.hardwareVideo = hardwareVideo == "1" && !gConfig.renderNode.empty();
  if (ipcFd.empty() || gConfig.rootCache.empty()) {
    fprintf(stderr,
            "usage: dhyana-cef-host --ipc-fd=<n> --root-cache=<dir> "
            "[--ozone=x11|headless] [--locale=<l>] "
            "[--render-node=<path>] [--hardware-video=1]\n"
            "Started by Dhyana for Blink tabs; see HOST_PROTOCOL.md.\n");
    return 2;
  }
  gSocket = atoi(ipcFd.c_str());
  int type = 0;
  socklen_t typeLen = sizeof type;
  if (getsockopt(gSocket, SOL_SOCKET, SO_TYPE, &type, &typeLen) != 0 ||
      type != SOCK_SEQPACKET) {
    fprintf(stderr, "dhyana-cef-host: fd %d is not a SOCK_SEQPACKET socket\n",
            gSocket);
    return 2;
  }
  // Keep it out of CEF's children, and blocking for our two threads.
  fcntl(gSocket, F_SETFD, FD_CLOEXEC);
  fcntl(gSocket, F_SETFL, fcntl(gSocket, F_GETFL) & ~O_NONBLOCK);

  if (gConfig.ozone != "x11" && gConfig.ozone != "headless") {
    const char* display = getenv("DISPLAY");
    gConfig.ozone = display && *display ? "x11" : "headless";
  }
  gConfig.exeDir = ExeDir();
  if (!MakeDirs(gConfig.rootCache)) {
    Log(0, "cannot create %s: %s", gConfig.rootCache.c_str(), strerror(errno));
    return 3;
  }

  // Before the first thread and graphics library; the helpers inherit it.
  const std::string driver = DrmDriver(gConfig.renderNode.c_str());
  if (driver == "nvidia") {
    // Chromium leaves it off there too: the VA-API driver copies every frame,
    // which takes more CPU than decoding (RTX 4070, 1080p60: 112% against 71%).
    gConfig.hardwareVideo = false;
  } else {
    KeepNvidiaOut();
  }
  Log(1, "render node '%s' (%s), hardware video %s", gConfig.renderNode.c_str(),
      driver.c_str(), gConfig.hardwareVideo ? "on" : "off");

  // The GPU copy context must live on the main thread, which is CEF's UI
  // thread; dmabufs only come with ozone x11.
  gConfig.sharedTextureSupported = gConfig.ozone == "x11" && GpuInit();

  if (!ReadStartupMessages()) return 5;
  WaitForPreviousHost();
  InstallDictionary();

  std::thread writer(WriterThread);
  writer.detach();

  // A synthetic argv: our own switches must not reach Chromium.
  static char argv0[] = "dhyana-cef-host";
  static char* cefArgv[] = {argv0, nullptr};
  CefMainArgs mainArgs(1, cefArgv);

  CefSettings settings;
  settings.no_sandbox = false;
  settings.windowless_rendering_enabled = true;
  settings.external_message_pump = false;
  settings.multi_threaded_message_loop = false;
  settings.command_line_args_disabled = true;
  settings.remote_debugging_port = 0;
  settings.persist_session_cookies = false;
  settings.log_severity = gVerbose ? LOGSEVERITY_INFO : LOGSEVERITY_WARNING;
  std::string helper = gConfig.exeDir + "/dhyana-cef-helper";
  std::string ctx0 = gConfig.rootCache + "/ctx-0";
  std::string logFile = gConfig.rootCache + "/cef.log";
  std::string locales = gConfig.exeDir + "/locales";
  CefString(&settings.browser_subprocess_path) = helper;
  CefString(&settings.root_cache_path) = gConfig.rootCache;
  CefString(&settings.cache_path) = ctx0;
  CefString(&settings.resources_dir_path) = gConfig.exeDir;
  CefString(&settings.locales_dir_path) = locales;
  CefString(&settings.log_file) = logFile;
  if (!gConfig.locale.empty()) {
    CefString(&settings.locale) = gConfig.locale;
  }

  CefString(&settings.chrome_policy_id) = StartExtensions();

  auto t0 = std::chrono::steady_clock::now();
  CefRefPtr<HostApp> app = new HostApp();
  if (!CefInitialize(mainArgs, settings, app, nullptr)) {
    Log(0, "CefInitialize failed (exit code %d); see %s", CefGetExitCode(),
        logFile.c_str());
    return 4;
  }
  Log(1, "CEF %s up in %lld ms (ozone %s, shared textures %s)", CEF_VERSION,
      (long long)std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::steady_clock::now() - t0)
          .count(),
      gConfig.ozone.c_str(), gConfig.sharedTextureSupported ? "on" : "off");

  if (!ApplyPolicy(nullptr, false)) _exit(5);
  for (CefRefPtr<CefTask>& task : gEarlyMessages) CefPostTask(TID_UI, task);
  gEarlyMessages.clear();
  std::thread reader(ReaderThread);
  reader.detach();

  CefRunMessageLoop();

  // CefShutdown requires every browser to be closed; if one hung, skip it.
  if (LiveBrowserCount() == 0) {
    CefShutdown();
  }
  Log(1, "exit");
  fflush(stderr);
  _exit(0);
}
