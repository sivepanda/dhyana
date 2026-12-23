/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// dhanya-cef-host-test: drives dhanya-cef-host over its socket the way
// Gecko does, without Gecko. Spawns the host, loads pages, dumps frames to
// PNG, sends input and checks the events that come back.
//
//   dhanya-cef-host-test --host=<dist/bin/engines/blink/dhanya-cef-host>
//                        [--out=<dir>] [--shared] [--fences] [--offline] [--verbose]
//
// Exit code 0 when every check passed. Only uses DhanyaHostIpc.h, like
// libxul would.

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <netinet/in.h>
#include <pthread.h>

#include <algorithm>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <vector>

#include "../DhanyaHostAccessibility.h"
#include "../DhanyaHostIpc.h"
#include "../TrackerVerdicts.h"

namespace {

bool gVerbose = false;
int gFailures = 0;
int gChecks = 0;
std::string gOut = ".";

double Now() {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec + ts.tv_nsec / 1e9;
}

void Say(const char* aFmt, ...) {
  va_list ap;
  va_start(ap, aFmt);
  fprintf(stdout, "[test] ");
  vfprintf(stdout, aFmt, ap);
  fprintf(stdout, "\n");
  fflush(stdout);
  va_end(ap);
}

bool Check(bool aOk, const char* aFmt, ...) {
  ++gChecks;
  char buf[1024];
  va_list ap;
  va_start(ap, aFmt);
  vsnprintf(buf, sizeof buf, aFmt, ap);
  va_end(ap);
  fprintf(stdout, "%s %s\n", aOk ? "PASS" : "FAIL", buf);
  fflush(stdout);
  if (!aOk) ++gFailures;
  return aOk;
}

// Evaluates aOk before the message arguments (which often read state the
// wait changes).
#define CHECK_AFTER(aOk, ...)        \
  do {                               \
    bool ok_ = (aOk);                \
    Check(ok_, __VA_ARGS__);         \
  } while (0)

// --- PNG (stored deflate blocks; no zlib needed)

uint32_t Crc(const uint8_t* p, size_t n, uint32_t c = 0) {
  static uint32_t table[256];
  if (!table[1]) {
    for (uint32_t i = 0; i < 256; ++i) {
      uint32_t v = i;
      for (int k = 0; k < 8; ++k) v = v & 1 ? 0xEDB88320u ^ (v >> 1) : v >> 1;
      table[i] = v;
    }
  }
  c = ~c;
  for (size_t i = 0; i < n; ++i) c = table[(c ^ p[i]) & 0xff] ^ (c >> 8);
  return ~c;
}

void Be32(std::vector<uint8_t>& v, uint32_t x) {
  v.push_back(uint8_t(x >> 24));
  v.push_back(uint8_t(x >> 16));
  v.push_back(uint8_t(x >> 8));
  v.push_back(uint8_t(x));
}

void Chunk(std::vector<uint8_t>& out, const char* type,
           const std::vector<uint8_t>& data) {
  Be32(out, uint32_t(data.size()));
  std::vector<uint8_t> td(type, type + 4);
  td.insert(td.end(), data.begin(), data.end());
  out.insert(out.end(), td.begin(), td.end());
  Be32(out, Crc(td.data(), td.size()));
}

bool WritePng(const std::string& aPath, const uint8_t* aBgra, int aW, int aH,
              uint32_t aStride) {
  std::vector<uint8_t> raw;
  raw.reserve(size_t(aW * 4 + 1) * aH);
  for (int y = 0; y < aH; ++y) {
    raw.push_back(0);
    const uint8_t* row = aBgra + size_t(y) * aStride;
    for (int x = 0; x < aW; ++x) {
      raw.push_back(row[x * 4 + 2]);
      raw.push_back(row[x * 4 + 1]);
      raw.push_back(row[x * 4 + 0]);
      raw.push_back(row[x * 4 + 3]);
    }
  }
  std::vector<uint8_t> z = {0x78, 0x01};
  size_t pos = 0;
  while (pos < raw.size() || pos == 0) {
    size_t n = std::min<size_t>(65535, raw.size() - pos);
    bool last = pos + n >= raw.size();
    z.push_back(last ? 1 : 0);
    z.push_back(uint8_t(n));
    z.push_back(uint8_t(n >> 8));
    z.push_back(uint8_t(~n));
    z.push_back(uint8_t(~n >> 8));
    z.insert(z.end(), raw.begin() + pos, raw.begin() + pos + n);
    pos += n;
    if (last) break;
  }
  uint32_t a = 1, b = 0;
  for (uint8_t c : raw) {
    a = (a + c) % 65521;
    b = (b + a) % 65521;
  }
  Be32(z, (b << 16) | a);
  std::vector<uint8_t> png = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
  std::vector<uint8_t> ihdr;
  Be32(ihdr, uint32_t(aW));
  Be32(ihdr, uint32_t(aH));
  ihdr.insert(ihdr.end(), {8, 6, 0, 0, 0});
  Chunk(png, "IHDR", ihdr);
  Chunk(png, "IDAT", z);
  Chunk(png, "IEND", {});
  FILE* f = fopen(aPath.c_str(), "wb");
  if (!f) return false;
  fwrite(png.data(), 1, png.size(), f);
  fclose(f);
  return true;
}

// --- Client state

struct ShmMap {
  uint32_t generation = 0;
  int w = 0, h = 0;
  uint32_t stride = 0;
  uint64_t halfSize = 0;
  uint8_t* map = nullptr;
  size_t mapSize = 0;
};

// linux/dma-buf.h, which old sysroots lack.
struct DmaBufSync {
  uint64_t flags;
};
#define DHANYA_DMA_BUF_SYNC_READ 1ull
#define DHANYA_DMA_BUF_SYNC_START 0ull
#define DHANYA_DMA_BUF_SYNC_END 4ull
#define DHANYA_DMA_BUF_IOCTL_SYNC _IOW('b', 0, struct DmaBufSync)

struct DmabufSlot {
  int fd = -1;
  uint32_t generation = 0;
  uint32_t stride = 0, offset = 0;
  uint64_t modifier = 0;
  int w = 0, h = 0;
  void* map = nullptr;
  size_t mapSize = 0;
};

// The accessibility tree, as far as the checks need it.
struct AxTestNode {
  uint8_t role = 0;
  uint32_t states = 0;
  int32_t container = 0;
  float x = 0, y = 0, w = 0, h = 0;
  std::string name, value;
};

struct ViewState {
  int axUpdates = 0;
  bool axBroken = false;
  std::string axPending;
  std::map<std::pair<uint32_t, int32_t>, AxTestNode> ax;
  uint32_t axFocusTree = 0;
  int32_t axFocus = 0, axAnchor = 0, axAnchorOffset = 0, axCaret = 0,
          axCaretOffset = 0;
  bool created = false;
  bool closed = false;
  std::string url;
  bool lastSameDocument = false;
  std::string title;
  std::vector<std::string> titles;
  bool loading = false, canGoBack = false, canGoForward = false;
  int histIndex = -1;
  uint32_t histTotal = 0;
  std::vector<std::string> histUrls;
  std::string cursor;
  std::string status;
  int rendererGone = -1;
  // Media (sections 9c-9e)
  int audible = -1;
  DhanyaMediaSession media{};
  std::string mediaTitle, mediaArtist, mediaAlbum, mediaArtwork;
  DhanyaPipState pip{};
  std::vector<std::string> favicons;
  bool popupShown = false;
  int popupShows = 0;
  double progress = 0;
  int loadErrors = 0;
  // Frames per layer
  ShmMap shm[4];
  int frames[4] = {0, 0, 0, 0};
  int shmSetups[4] = {0, 0, 0, 0};
  int dmabufSetups[2] = {0, 0};
  uint32_t dmabufGen[2] = {0, 0};
  int dmabufW = 0, dmabufH = 0;
  uint64_t dmabufModifier = 0;
  std::vector<uint8_t> lastFrame;  // latest main-layer frame, BGRA
  int lastW = 0, lastH = 0;
  int imeRanges = 0;
  DmabufSlot slots[3];
  int dmabufReadbacks = 0;
  int fences = 0, fencesSignaled = 0, framesWithoutFence = 0;
};

// A device chooser, kept up to date from DEVICE_CHOOSER_UPDATE.
struct Chooser {
  uint32_t viewId = 0;
  DhanyaDeviceChooserShow m = {};
  std::string origin;
  std::map<uint32_t, std::string> options;  // id -> name
  bool closed = false;
};

struct ContextMenu {
  uint32_t viewId;
  DhanyaContextMenu m;
  std::string linkUrl, titleText, srcUrl, pageUrl, frameUrl, selection, misspelled;
  std::vector<std::string> suggestions;
};

struct AutofillEvent {
  uint32_t viewId;
  DhanyaAutofillEvent e;
  std::string frameId, documentId, origin, ancestors, json;
};

struct NewWindow {
  uint32_t opener;
  uint32_t requestId;
  std::string url, disposition;
  bool gesture;
};

struct PendingAck {
  uint32_t viewId;
  DhanyaFrameAck ack;
};

// Reads one stream (DhanyaHostAccessibility.h) into the view's nodes.
bool ReadAxStream(const std::string& aBytes, ViewState& aView) {
  size_t at = 0;
  bool ok = true;
  auto get = [&](auto& aOut) {
    if (aBytes.size() - at < sizeof aOut) {
      ok = false;
      return;
    }
    memcpy(&aOut, aBytes.data() + at, sizeof aOut);
    at += sizeof aOut;
  };
  auto u8 = [&] { uint8_t v = 0; get(v); return v; };
  auto u32 = [&] { uint32_t v = 0; get(v); return v; };
  auto i32 = [&] { int32_t v = 0; get(v); return v; };
  auto str = [&] {
    uint32_t n = u32();
    if (!ok || aBytes.size() - at < n) {
      ok = false;
      return std::string();
    }
    at += n;
    return aBytes.substr(at - n, n);
  };
  auto ints = [&] {
    uint32_t n = u32();
    for (uint32_t i = 0; ok && i < n; ++i) i32();
  };
  auto bounds = [&](AxTestNode& n) {
    n.container = i32();
    get(n.x), get(n.y), get(n.w), get(n.h);
    if (u8()) {
      for (int i = 0; i < 6; ++i) i32();
    }
  };
  while (ok && at < aBytes.size()) {
    switch (u8()) {
      case DHANYA_AX_TREE: {
        uint32_t tree = u32();
        u32();
        u32();
        u8();
        aView.axFocusTree = tree;
        aView.axFocus = i32();
        aView.axAnchor = i32();
        aView.axAnchorOffset = i32();
        aView.axCaret = i32();
        aView.axCaretOffset = i32();
        str(), str(), str();
        break;
      }
      case DHANYA_AX_NODES: {
        uint32_t tree = u32();
        i32(), i32();
        uint32_t count = u32();
        for (uint32_t i = 0; ok && i < count; ++i) {
          AxTestNode n;
          int32_t id = i32();
          n.role = u8();
          n.states = u32();
          bounds(n);
          ints();
          uint8_t attrs = u8();
          for (uint8_t a = 0; ok && a < attrs; ++a) {
            uint8_t key = u8();
            if (key < DHANYA_AX_FIRST_STRING) {
              i32();
            } else if (key < DHANYA_AX_FIRST_FLOAT) {
              std::string v = str();
              if (key == DHANYA_AX_NAME) n.name = v;
              if (key == DHANYA_AX_VALUE) n.value = v;
            } else if (key < DHANYA_AX_FIRST_LIST) {
              i32();
            } else {
              ints();
            }
          }
          aView.ax[{tree, id}] = n;
        }
        break;
      }
      case DHANYA_AX_LOCATION: {
        uint32_t tree = u32();
        int32_t id = i32();
        AxTestNode unknown;
        auto it = aView.ax.find({tree, id});
        bounds(it == aView.ax.end() ? unknown : it->second);
        break;
      }
      case DHANYA_AX_EVENT:
        u32(), u8(), i32();
        break;
      case DHANYA_AX_SCROLL:
        i32(), i32();
        break;
      case DHANYA_AX_SCROLL_OFFSET:
        u32(), i32(), i32(), i32();
        break;
      default:
        ok = false;
    }
  }
  return ok;
}

class Client {
 public:
  bool Spawn(const std::string& aHost, const std::string& aRoot,
             const char* aOzone, const char* aLocale = "en-US") {
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv) != 0) {
      perror("socketpair");
      return false;
    }
    mPid = fork();
    if (mPid == 0) {
      int fd = sv[1];
      fcntl(fd, F_SETFD, 0);
      std::string a1 = std::string(DHANYA_SWITCH_IPC_FD) + std::to_string(fd);
      std::string a2 = std::string(DHANYA_SWITCH_ROOT_CACHE) + aRoot;
      std::string a3 = std::string(DHANYA_SWITCH_OZONE) + aOzone;
      std::string a4 = std::string(DHANYA_SWITCH_LOCALE) + aLocale;
      execl(aHost.c_str(), aHost.c_str(), a1.c_str(), a2.c_str(), a3.c_str(),
            a4.c_str(), (char*)nullptr);
      perror("exec dhanya-cef-host");
      _exit(127);
    }
    close(sv[1]);
    mSock = sv[0];
    return mPid > 0;
  }

  pid_t Pid() const { return mPid; }

  void Send(uint32_t aType, uint32_t aViewId,
            const std::function<void(DhanyaWriter&)>& aBody = nullptr) {
    uint8_t buf[DHANYA_MAX_MESSAGE];
    DhanyaWriter w;
    dhanya_writer_init(&w, buf, sizeof buf, aType, aViewId);
    if (aBody) aBody(w);
    uint32_t len = dhanya_writer_finish(&w, ++mSeq);
    if (!len || dhanya_ipc_send(mSock, buf, len, nullptr, 0, 0) != 0) {
      Say("send %#x failed: %s", aType, strerror(errno));
    }
  }

  template <typename T>
  void SendStruct(uint32_t aType, uint32_t aViewId, const T& aBody) {
    Send(aType, aViewId, [&](DhanyaWriter& w) { dhanya_write_struct(&w, &aBody); });
  }

  void SendStr(uint32_t aType, uint32_t aViewId, const std::string& aStr) {
    Send(aType, aViewId,
         [&](DhanyaWriter& w) { dhanya_write_str(&w, aStr.data(), uint32_t(aStr.size())); });
  }

  void CreateView(uint32_t aId, const std::string& aUrl, double aW, double aH,
                  double aDpr, uint32_t aCtx, uint32_t aFlags, bool aShared,
                  int64_t aViewFlags = -1) {
    DhanyaCreateView cv{};
    cv.cssWidth = aW;
    cv.cssHeight = aH;
    cv.devicePixelRatio = aDpr;
    cv.contextId = aCtx;
    cv.contextFlags = aFlags;
    cv.wantsShared = aShared;
    cv.backgroundRGBA = 0xFFFFFFFF;
    cv.frameRate = 60;
    Send(DHANYA_MSG_CREATE_VIEW, aId, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &cv);
      dhanya_write_str(&w, aUrl.data(), uint32_t(aUrl.size()));
      if (aViewFlags >= 0) {
        uint32_t f = uint32_t(aViewFlags);
        dhanya_write_struct(&w, &f);
      }
    });
  }

  void Mouse(uint32_t aView, uint32_t aType, double x, double y, int aButton,
             int aClicks = 1) {
    DhanyaMouse m{x, y, aType, aButton, 0, aClicks};
    SendStruct(DHANYA_MSG_MOUSE, aView, m);
  }

  void Click(uint32_t aView, double x, double y) {
    Mouse(aView, DHANYA_MOUSE_MOVE, x, y, DHANYA_BUTTON_NONE, 0);
    Mouse(aView, DHANYA_MOUSE_DOWN, x, y, DHANYA_BUTTON_LEFT);
    Mouse(aView, DHANYA_MOUSE_UP, x, y, DHANYA_BUTTON_LEFT);
  }

  void RightClick(uint32_t aView, double x, double y) {
    Mouse(aView, DHANYA_MOUSE_MOVE, x, y, DHANYA_BUTTON_NONE, 0);
    Mouse(aView, DHANYA_MOUSE_DOWN, x, y, DHANYA_BUTTON_RIGHT);
    Mouse(aView, DHANYA_MOUSE_UP, x, y, DHANYA_BUTTON_RIGHT);
  }

  // Right-clicks until a ContextMenu arrives (Chromium holds input until a
  // page's first paint). Returns the menu, or nullptr.
  const ContextMenu* OpenMenu(uint32_t aView, double x, double y) {
    for (int attempt = 0; attempt < 5; ++attempt) {
      size_t before = mMenus.size();
      RightClick(aView, x, y);
      if (WaitFor([&] { return mMenus.size() > before; }, 2, "ContextMenu")) {
        return &mMenus.back();
      }
    }
    return nullptr;
  }

  void MenuCommand(uint32_t aView, uint32_t aRequestId, uint32_t aCommand,
                   const std::string& aArg = "") {
    DhanyaContextMenuCommand cmd{aRequestId, aCommand};
    Send(DHANYA_MSG_CONTEXT_MENU_COMMAND, aView, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &cmd);
      dhanya_write_str(&w, aArg.data(), uint32_t(aArg.size()));
    });
  }

  void Key(uint32_t aView, uint32_t aType, const std::string& aKey,
           const std::string& aCode, uint32_t aKeyCode, const std::string& aText,
           uint32_t aModifiers = 0) {
    DhanyaKey k{aType, aKeyCode, aModifiers, 0};
    Send(DHANYA_MSG_KEY, aView, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &k);
      dhanya_write_str(&w, aKey.data(), uint32_t(aKey.size()));
      dhanya_write_str(&w, aCode.data(), uint32_t(aCode.size()));
      dhanya_write_str(&w, aText.data(), uint32_t(aText.size()));
    });
  }

  // Like the frontend: printable keys carry their text on keydown.
  void Type(uint32_t aView, const std::string& aChars) {
    for (char c : aChars) {
      std::string s(1, c);
      std::string code = (c >= 'a' && c <= 'z')
                             ? std::string("Key") + char(c - 32)
                             : std::string("Digit") + c;
      uint32_t kc = uint32_t(c >= 'a' && c <= 'z' ? c - 32 : c);
      Key(aView, DHANYA_KEY_DOWN, s, code, kc, s);
      Key(aView, DHANYA_KEY_UP, s, code, kc, "");
    }
  }

  void Press(uint32_t aView, const std::string& aKey, uint32_t aKeyCode,
             uint32_t aModifiers = 0) {
    Key(aView, DHANYA_KEY_DOWN, aKey, aKey, aKeyCode, "", aModifiers);
    Key(aView, DHANYA_KEY_UP, aKey, aKey, aKeyCode, "", aModifiers);
  }

  // Receives and handles messages until aPred or the timeout.
  bool WaitFor(const std::function<bool()>& aPred, double aTimeout,
               const char* aWhat) {
    double end = Now() + aTimeout;
    while (!aPred()) {
      double left = end - Now();
      if (left <= 0) {
        Say("timed out waiting for %s", aWhat);
        return false;
      }
      if (!Pump(int(left * 1000) + 1)) {
        if (mEof) {
          Say("host closed the socket while waiting for %s", aWhat);
          return false;
        }
      }
    }
    return true;
  }

  // Handles messages for aSeconds.
  void Drain(double aSeconds) {
    double end = Now() + aSeconds;
    while (Now() < end && !mEof) Pump(int((end - Now()) * 1000) + 1);
  }

  ViewState& View(uint32_t aId) { return mViews[aId]; }

  bool mAutoAck = true;
  std::vector<PendingAck> mHeldAcks;
  std::vector<NewWindow> mNewWindows;
  uint32_t mCaps = 0;
  std::vector<ContextMenu> mMenus;
  std::vector<uint32_t> mMenusClosed;
  std::vector<Chooser> mChoosers;
  std::vector<std::string> mEmeBlocked;  // "<system> main|frame <url>"
  std::vector<AutofillEvent> mAutofill;

  // What CHECK_TRACKER asked: "<top origin> <url>". The answer blocks hosts
  // that start with "tracker.", unless there is none.
  std::vector<std::string> mTrackerChecks;
  std::vector<uint32_t> mTrackerValues;
  bool mAnswerTrackers = true;

  size_t TrackerChecks(const char* aPart) const {
    size_t n = 0;
    for (const std::string& s : mTrackerChecks) n += s.find(aPart) != s.npos;
    return n;
  }

  void SendPrivacy(uint32_t aType, uint32_t aId, uint32_t aValue,
                   const std::string& aText = "") {
    DhanyaPrivacy body{aId, aValue};
    Send(aType, 0, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &body);
      dhanya_write_str(&w, aText.data(), uint32_t(aText.size()));
    });
  }

  const AutofillEvent* LastAutofill(uint32_t aView, uint32_t aKind) const {
    for (auto it = mAutofill.rbegin(); it != mAutofill.rend(); ++it) {
      if (it->viewId == aView && it->e.kind == aKind) return &*it;
    }
    return nullptr;
  }

  void AutofillCommand(uint32_t aView, const AutofillEvent& aTo,
                       const std::string& aJson) {
    Send(DHANYA_MSG_AUTOFILL_COMMAND, aView, [&](DhanyaWriter& w) {
      for (const std::string* s : {&aTo.frameId, &aTo.documentId, &aTo.origin, &aJson}) {
        dhanya_write_str(&w, s->data(), uint32_t(s->size()));
      }
    });
  }
  bool mHello = false;
  bool mShared = false;
  std::string mCefVersion;
  uint32_t mHostPid = 0;
  bool mEof = false;

  void Ack(const PendingAck& a) { SendStruct(DHANYA_MSG_FRAME_ACK, a.viewId, a.ack); }

  void CloseSocket() {
    close(mSock);
    mSock = -1;
  }

 private:
  bool Pump(int aTimeoutMs) {
    struct pollfd p = {mSock, POLLIN, 0};
    int r = poll(&p, 1, aTimeoutMs);
    if (r <= 0) return false;
    uint8_t buf[DHANYA_MAX_MESSAGE];
    int fds[DHANYA_MAX_FDS];
    unsigned nfds = 0;
    ssize_t n = dhanya_ipc_recv(mSock, buf, sizeof buf, fds, &nfds);
    if (n <= 0) {
      mEof = true;
      return false;
    }
    DhanyaReader rd;
    DhanyaMsgHeader h;
    if (!dhanya_reader_init(&rd, buf, uint32_t(n), &h)) {
      Check(false, "well-formed message from host (%zd bytes)", n);
      for (unsigned i = 0; i < nfds; ++i) close(fds[i]);
      return true;
    }
    Handle(h, rd, fds, nfds);
    return true;
  }

  static std::string Str(DhanyaReader& r) {
    const char* s;
    uint32_t n;
    dhanya_read_str(&r, &s, &n);
    return std::string(s, n);
  }

  void Handle(const DhanyaMsgHeader& h, DhanyaReader& r, int* fds,
              unsigned nfds) {
    ViewState& v = mViews[h.viewId];
    std::vector<int> fdv(fds, fds + nfds);
    auto closeFds = [&] {
      for (int fd : fdv) close(fd);
      fdv.clear();
    };
    switch (h.type) {
      case DHANYA_MSG_HELLO_REPLY: {
        DhanyaHelloReply hr;
        dhanya_read_struct(&r, &hr, sizeof hr);
        mCefVersion = Str(r);
        std::string chromium = Str(r);
        if (!r.error && r.len - r.pos >= 4) dhanya_read_bytes(&r, &mCaps, 4);
        mHello = true;
        mShared = hr.sharedTextureSupported;
        mHostPid = hr.hostPid;
        Say("HelloReply: protocol %u, CEF %s, Chromium %s, shared %u, pid %u",
            hr.protocolVersion, mCefVersion.c_str(), chromium.c_str(),
            hr.sharedTextureSupported, hr.hostPid);
        break;
      }
      case DHANYA_MSG_A11Y_UPDATE: {
        DhanyaA11yUpdate u;
        dhanya_read_struct(&r, &u, sizeof u);
        if (u.flags & DHANYA_A11Y_FIRST) v.axPending.clear();
        if (r.error) break;
        v.axPending.append(reinterpret_cast<const char*>(r.p) + r.pos,
                           r.len - r.pos);
        if (u.flags & DHANYA_A11Y_LAST) {
          ++v.axUpdates;
          if (!ReadAxStream(v.axPending, v)) v.axBroken = true;
        }
        break;
      }
      case DHANYA_MSG_CHECK_NAVIGATION: {
        DhanyaPrivacy p;
        dhanya_read_struct(&r, &p, sizeof p);
        SendPrivacy(DHANYA_MSG_NAVIGATION_VERDICT, p.requestId, 1);
        break;
      }
      case DHANYA_MSG_CHECK_TRACKER: {
        DhanyaPrivacy p;
        dhanya_read_struct(&r, &p, sizeof p);
        std::string text = Str(r);
        size_t line = text.find('\n');
        if (!Check(!r.error && line != text.npos, "CHECK_TRACKER is well formed")) {
          break;
        }
        std::string url = text.substr(line + 1);
        mTrackerChecks.push_back(text.substr(0, line) + " " + url);
        mTrackerValues.push_back(p.value);
        if (mAnswerTrackers) {
          SendPrivacy(DHANYA_MSG_TRACKER_VERDICT, p.requestId,
                      url.find("://tracker.") == url.npos);
        }
        break;
      }
      case DHANYA_MSG_VIEW_CREATED:
        v.created = true;
        if (gVerbose) Say("view %u created", h.viewId);
        break;
      case DHANYA_MSG_VIEW_CLOSED:
        v.closed = true;
        Say("view %u closed itself", h.viewId);
        break;
      case DHANYA_MSG_URL_CHANGED: {
        DhanyaUrlChanged u;
        dhanya_read_struct(&r, &u, sizeof u);
        v.url = Str(r);
        v.lastSameDocument = u.isSameDocument;
        Say("view %u url%s %s", h.viewId, u.isSameDocument ? " (same doc)" : "",
            v.url.substr(0, 100).c_str());
        break;
      }
      case DHANYA_MSG_TITLE_CHANGED:
        v.title = Str(r);
        v.titles.push_back(v.title);
        Say("view %u title \"%s\"", h.viewId, v.title.c_str());
        break;
      case DHANYA_MSG_FAVICON_CHANGED: {
        DhanyaCount c;
        dhanya_read_struct(&r, &c, sizeof c);
        v.favicons.clear();
        for (uint32_t i = 0; i < c.count && !r.error; ++i) v.favicons.push_back(Str(r));
        break;
      }
      case DHANYA_MSG_LOADING_STATE: {
        DhanyaLoadingState s;
        dhanya_read_struct(&r, &s, sizeof s);
        v.loading = s.loading;
        v.canGoBack = s.canGoBack;
        v.canGoForward = s.canGoForward;
        if (gVerbose) Say("view %u loading %u back %u fwd %u", h.viewId, s.loading,
                          s.canGoBack, s.canGoForward);
        break;
      }
      case DHANYA_MSG_LOAD_PROGRESS: {
        DhanyaLoadProgress p;
        dhanya_read_struct(&r, &p, sizeof p);
        v.progress = p.progress;
        break;
      }
      case DHANYA_MSG_LOAD_ERROR: {
        DhanyaLoadError e;
        dhanya_read_struct(&r, &e, sizeof e);
        std::string url = Str(r), text = Str(r);
        ++v.loadErrors;
        Say("view %u load error %d %s %s", h.viewId, e.code, text.c_str(),
            url.substr(0, 100).c_str());
        break;
      }
      case DHANYA_MSG_HISTORY: {
        DhanyaHistory hs;
        dhanya_read_struct(&r, &hs, sizeof hs);
        v.histIndex = hs.index;
        v.histTotal = hs.totalCount;
        v.histUrls.assign(hs.totalCount, std::string());
        for (uint32_t i = 0; i < hs.count && !r.error; ++i) {
          std::string url = Str(r);
          Str(r);  // title
          if (hs.firstIndex + i < v.histUrls.size()) v.histUrls[hs.firstIndex + i] = url;
        }
        Say("view %u history %d/%u", h.viewId, hs.index, hs.totalCount);
        break;
      }
      case DHANYA_MSG_CURSOR:
        v.cursor = Str(r);
        if (gVerbose) Say("view %u cursor %s", h.viewId, v.cursor.c_str());
        break;
      case DHANYA_MSG_STATUS:
        v.status = Str(r);
        break;
      case DHANYA_MSG_CONTEXT_MENU: {
        ContextMenu cm{h.viewId, {}, {}, {}, {}, {}, {}, {}, {}, {}};
        dhanya_read_struct(&r, &cm.m, sizeof cm.m);
        cm.linkUrl = Str(r);
        cm.titleText = Str(r);
        cm.srcUrl = Str(r);
        cm.pageUrl = Str(r);
        cm.frameUrl = Str(r);
        cm.selection = Str(r);
        cm.misspelled = Str(r);
        for (uint32_t i = 0; i < cm.m.suggestionCount && i < 64; ++i) {
          cm.suggestions.push_back(Str(r));
        }
        Say("view %u context menu %u at %g,%g type %#x edit %#x link \"%s\" "
            "sel \"%s\"%s", h.viewId, cm.m.requestId, cm.m.x, cm.m.y,
            cm.m.typeFlags, cm.m.editFlags, cm.linkUrl.substr(0, 80).c_str(),
            cm.selection.substr(0, 40).c_str(), r.error ? " (malformed)" : "");
        if (r.error) Check(false, "well-formed ContextMenu");
        mMenus.push_back(std::move(cm));
        break;
      }
      case DHANYA_MSG_EME_BLOCKED: {
        DhanyaEmeBlocked eb;
        dhanya_read_struct(&r, &eb, sizeof eb);
        std::string system = Str(r), url = Str(r);
        Say("view %u EME blocked: %s", h.viewId, system.c_str());
        mEmeBlocked.push_back(system + (eb.isMainFrame ? " main " : " frame ") + url);
        break;
      }
      case DHANYA_MSG_AUDIO: {
        DhanyaBool b;
        dhanya_read_struct(&r, &b, sizeof b);
        v.audible = int(b.value);
        Say("view %u audible: %d", h.viewId, v.audible);
        break;
      }
      case DHANYA_MSG_MEDIA_SESSION: {
        dhanya_read_struct(&r, &v.media, sizeof v.media);
        v.mediaTitle = Str(r);
        v.mediaArtist = Str(r);
        v.mediaAlbum = Str(r);
        v.mediaArtwork = v.media.artworkCount ? Str(r) : "";
        if (r.error) Check(false, "well-formed MediaSession");
        Say("view %u media: flags %#x actions %#x %.2f/%.2f x%g \"%s\" \"%s\" %u images",
            h.viewId, v.media.flags, v.media.actions, v.media.position, v.media.duration,
            v.media.rate, v.mediaTitle.c_str(), v.mediaArtist.c_str(), v.media.artworkCount);
        break;
      }
      case DHANYA_MSG_PIP_STATE:
        dhanya_read_struct(&r, &v.pip, sizeof v.pip);
        Say("view %u picture-in-picture: active %u playing %u %ux%u", h.viewId, v.pip.active,
            v.pip.playing, v.pip.videoWidth, v.pip.videoHeight);
        break;
      case DHANYA_MSG_CONTEXT_MENU_CLOSED: {
        DhanyaContextMenuClosed cc;
        dhanya_read_struct(&r, &cc, sizeof cc);
        Say("view %u context menu %u closed by the host", h.viewId, cc.requestId);
        mMenusClosed.push_back(cc.requestId);
        break;
      }
      case DHANYA_MSG_DEVICE_CHOOSER_SHOW: {
        Chooser dc;
        dc.viewId = h.viewId;
        dhanya_read_struct(&r, &dc.m, sizeof dc.m);
        dc.origin = Str(r);
        for (uint32_t i = 0; i < dc.m.optionCount && !r.error; ++i) {
          DhanyaDeviceOption o;
          dhanya_read_struct(&r, &o, sizeof o);
          dc.options[o.id] = Str(r);
        }
        if (r.error) Check(false, "well-formed DeviceChooserShow");
        Say("view %u device chooser %u kind %u for %s, %zu option(s)", h.viewId,
            dc.m.requestId, dc.m.kind, dc.origin.c_str(), dc.options.size());
        mChoosers.push_back(std::move(dc));
        break;
      }
      case DHANYA_MSG_DEVICE_CHOOSER_UPDATE: {
        DhanyaDeviceChooserUpdate u;
        dhanya_read_struct(&r, &u, sizeof u);
        std::string name;
        bool named = u.op == DHANYA_DC_UPDATE_ADD || u.op == DHANYA_DC_UPDATE_CHANGE;
        if (named) name = Str(r);
        if (r.error || mChoosers.empty() || mChoosers.back().m.requestId != u.requestId) {
          Check(false, "DeviceChooserUpdate is well-formed and for the open chooser");
          break;
        }
        Chooser& dc = mChoosers.back();
        if (named) dc.options[u.option.id] = name;
        if (u.op == DHANYA_DC_UPDATE_REMOVE) dc.options.erase(u.option.id);
        if (u.op == DHANYA_DC_UPDATE_STATE) dc.m.state = u.state;
        break;
      }
      case DHANYA_MSG_DEVICE_CHOOSER_CLOSE: {
        DhanyaDeviceChooserClose cl;
        dhanya_read_struct(&r, &cl, sizeof cl);
        for (Chooser& dc : mChoosers) {
          if (dc.m.requestId == cl.requestId) dc.closed = true;
        }
        break;
      }
      case DHANYA_MSG_AUTOFILL_EVENT: {
        AutofillEvent ev{h.viewId, {}, {}, {}, {}, {}, {}};
        dhanya_read_struct(&r, &ev.e, sizeof ev.e);
        ev.frameId = Str(r);
        ev.documentId = Str(r);
        ev.origin = Str(r);
        ev.ancestors = Str(r);
        ev.json = Str(r);
        if (r.error) Check(false, "well-formed AutofillEvent");
        if (gVerbose) Say("view %u autofill event %u from %s", h.viewId, ev.e.kind,
                          ev.origin.c_str());
        mAutofill.push_back(std::move(ev));
        break;
      }
      case DHANYA_MSG_NEW_WINDOW_REQUEST: {
        DhanyaNewWindowRequest q;
        dhanya_read_struct(&r, &q, sizeof q);
        NewWindow nw{h.viewId, q.requestId, Str(r), Str(r), q.userGesture != 0};
        Say("view %u new window request %u: %s (%s, gesture %d)", h.viewId,
            q.requestId, nw.url.c_str(), nw.disposition.c_str(), nw.gesture);
        mNewWindows.push_back(nw);
        break;
      }
      case DHANYA_MSG_RENDERER_GONE: {
        DhanyaRendererGone g;
        dhanya_read_struct(&r, &g, sizeof g);
        v.rendererGone = int(g.status);
        Say("view %u renderer gone: status %u code %d", h.viewId, g.status,
            g.errorCode);
        break;
      }
      case DHANYA_MSG_FRAME_SHM_SETUP: {
        DhanyaFrameShmSetup s;
        dhanya_read_struct(&r, &s, sizeof s);
        if (s.layer > DHANYA_LAYER_ARTWORK || fdv.size() != 1) {
          Check(false, "FrameShmSetup carries one fd (got %zu)", fdv.size());
          break;
        }
        ShmMap& m = v.shm[s.layer];
        if (m.map) munmap(m.map, m.mapSize);
        m.mapSize = size_t(s.halfSize * 2);
        void* p = mmap(nullptr, m.mapSize, PROT_READ, MAP_SHARED, fdv[0], 0);
        m.map = p == MAP_FAILED ? nullptr : static_cast<uint8_t*>(p);
        m.generation = s.generation;
        m.w = int(s.width);
        m.h = int(s.height);
        m.stride = s.stride;
        m.halfSize = s.halfSize;
        ++v.shmSetups[s.layer];
        Say("view %u layer %u shm setup gen %u %ux%u", h.viewId, s.layer,
            s.generation, s.width, s.height);
        break;
      }
      case DHANYA_MSG_FRAME_SHM: {
        DhanyaFrameShm f;
        dhanya_read_struct(&r, &f, sizeof f);
        if (f.layer > DHANYA_LAYER_ARTWORK) break;
        ShmMap& m = v.shm[f.layer];
        if (f.generation != m.generation || !m.map || f.half > 1) {
          Check(false, "FrameShm matches its setup (gen %u vs %u)", f.generation,
                m.generation);
          break;
        }
        ++v.frames[f.layer];
        if (f.layer == 0) {
          const uint8_t* src = m.map + m.halfSize * f.half;
          v.lastFrame.assign(src, src + size_t(m.stride) * m.h);
          v.lastW = m.w;
          v.lastH = m.h;
        }
        PendingAck a{h.viewId, {f.layer, f.generation, f.half}};
        if (mAutoAck) {
          Ack(a);
        } else {
          mHeldAcks.push_back(a);
        }
        break;
      }
      case DHANYA_MSG_FRAME_DMABUF_SETUP: {
        DhanyaFrameDmabufSetup s;
        dhanya_read_struct(&r, &s, sizeof s);
        if (s.layer <= 1) {
          ++v.dmabufSetups[s.layer];
          v.dmabufGen[s.layer] = s.generation;
          v.dmabufW = int(s.width);
          v.dmabufH = int(s.height);
          v.dmabufModifier = s.modifier;
        }
        if (s.layer == 0 && s.slot < 3 && !fdv.empty()) {
          DmabufSlot& sl = v.slots[s.slot];
          if (sl.map) munmap(sl.map, sl.mapSize);
          if (sl.fd >= 0) close(sl.fd);
          sl.fd = fcntl(fdv[0], F_DUPFD_CLOEXEC, 0);
          sl.generation = s.generation;
          sl.stride = s.planes[0].stride;
          sl.offset = s.planes[0].offset;
          sl.modifier = s.modifier;
          sl.w = int(s.width);
          sl.h = int(s.height);
          sl.mapSize = size_t(sl.offset) + size_t(sl.stride) * sl.h;
          void* p = mmap(nullptr, sl.mapSize, PROT_READ, MAP_SHARED, sl.fd, 0);
          sl.map = p == MAP_FAILED ? nullptr : p;
        }
        Check(fdv.size() == s.planeCount && s.planeCount >= 1,
              "FrameDmabufSetup slot %u carries %u plane fd(s)", s.slot,
              s.planeCount);
        if (gVerbose || s.slot == 0)
          Say("view %u layer %u dmabuf setup gen %u slot %u/%u %ux%u fourcc %.4s "
              "mod %016llx stride %u",
              h.viewId, s.layer, s.generation, s.slot, s.ringSize, s.width,
              s.height, (const char*)&s.fourcc, (unsigned long long)s.modifier,
              s.planes[0].stride);
        break;
      }
      case DHANYA_MSG_FRAME_DMABUF: {
        DhanyaFrameDmabuf f;
        dhanya_read_struct(&r, &f, sizeof f);
        if (f.layer > 1) break;
        ++v.frames[f.layer];
        if (fdv.size() == 1) {
          // A sync_file fence for the GPU copy: wait before reading the slot.
          ++v.fences;
          pollfd pf{fdv[0], POLLIN, 0};
          if (poll(&pf, 1, 1000) == 1 && (pf.revents & POLLIN)) ++v.fencesSignaled;
        } else {
          if (!fdv.empty()) Check(false, "FrameDmabuf carries 0 or 1 fds (got %zu)", fdv.size());
          ++v.framesWithoutFence;
        }
        if (f.layer == 0 && f.slot < 3 && v.slots[f.slot].map &&
            v.slots[f.slot].generation == f.generation) {
          // Read the slot back. Only a linear buffer is a plain image; a
          // tiled one still proves the GPU copy wrote something.
          DmabufSlot& sl = v.slots[f.slot];
          DmaBufSync sync{DHANYA_DMA_BUF_SYNC_START | DHANYA_DMA_BUF_SYNC_READ};
          ioctl(sl.fd, DHANYA_DMA_BUF_IOCTL_SYNC, &sync);
          const uint8_t* base = static_cast<const uint8_t*>(sl.map) + sl.offset;
          v.lastFrame.resize(size_t(sl.w) * sl.h * 4);
          for (int y = 0; y < sl.h; ++y) {
            memcpy(&v.lastFrame[size_t(y) * sl.w * 4], base + size_t(y) * sl.stride,
                   size_t(sl.w) * 4);
          }
          sync.flags = DHANYA_DMA_BUF_SYNC_END | DHANYA_DMA_BUF_SYNC_READ;
          ioctl(sl.fd, DHANYA_DMA_BUF_IOCTL_SYNC, &sync);
          v.lastW = sl.w;
          v.lastH = sl.h;
          ++v.dmabufReadbacks;
        }
        PendingAck a{h.viewId, {f.layer, f.generation, f.slot}};
        if (mAutoAck) {
          Ack(a);
        } else {
          mHeldAcks.push_back(a);
        }
        break;
      }
      case DHANYA_MSG_POPUP_SHOW:
        v.popupShown = true;
        ++v.popupShows;
        Say("view %u popup shown", h.viewId);
        break;
      case DHANYA_MSG_POPUP_HIDE:
        v.popupShown = false;
        Say("view %u popup hidden", h.viewId);
        break;
      case DHANYA_MSG_POPUP_RECT: {
        DhanyaRectF rc;
        dhanya_read_struct(&r, &rc, sizeof rc);
        Say("view %u popup rect %.0f,%.0f %.0fx%.0f", h.viewId, rc.x, rc.y,
            rc.width, rc.height);
        break;
      }
      case DHANYA_MSG_IME_RANGE:
        ++v.imeRanges;
        break;
        break;
      default:
        Say("unexpected message type %#x", h.type);
        break;
    }
    closeFds();
  }

  int mSock = -1;
  pid_t mPid = -1;
  uint32_t mSeq = 0;
  std::map<uint32_t, ViewState> mViews;
};

// --- Helpers

std::string PercentEncode(const std::string& s) {
  static const char* hex = "0123456789ABCDEF";
  std::string o;
  for (unsigned char c : s) {
    if (isalnum(c) || strchr("-_.~!*'()=:/;,@$", c)) {
      o += char(c);
    } else {
      o += '%';
      o += hex[c >> 4];
      o += hex[c & 15];
    }
  }
  return o;
}

std::string DataUrl(const std::string& aHtml) {
  return "data:text/html;charset=utf-8," + PercentEncode(aHtml);
}

bool Contains(const std::string& a, const char* b) { return a.find(b) != std::string::npos; }

int DistinctColors(const std::vector<uint8_t>& aFrame) {
  std::set<uint32_t> colors;
  for (size_t i = 0; i + 4 <= aFrame.size() && colors.size() < 1000; i += 4 * 97) {
    uint32_t c;
    memcpy(&c, &aFrame[i], 4);
    colors.insert(c);
  }
  return int(colors.size());
}

void DumpFrame(Client& c, uint32_t aView, const char* aName) {
  ViewState& v = c.View(aView);
  if (v.lastFrame.empty()) {
    Check(false, "%s: have a frame to dump", aName);
    return;
  }
  std::string path = gOut + "/" + aName;
  bool ok = WritePng(path, v.lastFrame.data(), v.lastW, v.lastH, uint32_t(v.lastW) * 4);
  int colors = DistinctColors(v.lastFrame);
  Check(ok && colors > 3, "%s: %dx%d frame written to %s (%d sampled colours)",
        aName, v.lastW, v.lastH, path.c_str(), colors);
}

std::string ReadFile(const std::string& aPath) {
  FILE* f = fopen(aPath.c_str(), "rb");
  if (!f) return "";
  std::string s;
  char buf[4096];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) s.append(buf, n);
  fclose(f);
  return s;
}

// Descendants of aRoot whose command line contains aNeedle.
// The spelling dictionary the process keeps open, or "".
std::string OpenDictionary(pid_t aPid) {
  std::string dir = "/proc/" + std::to_string(aPid) + "/fd", found;
  DIR* d = opendir(dir.c_str());
  if (!d) return "";
  while (dirent* e = readdir(d)) {
    char path[PATH_MAX];
    ssize_t n = readlink((dir + "/" + e->d_name).c_str(), path, sizeof path);
    std::string target(path, n > 0 ? size_t(n) : 0);
    if (Contains(target, ".bdic")) found = target;
  }
  closedir(d);
  return found;
}

std::vector<pid_t> FindDescendants(pid_t aRoot, const char* aNeedle) {
  std::map<pid_t, pid_t> parent;
  DIR* d = opendir("/proc");
  if (!d) return {};
  while (struct dirent* e = readdir(d)) {
    pid_t pid = atoi(e->d_name);
    if (pid <= 0) continue;
    std::string stat = ReadFile("/proc/" + std::to_string(pid) + "/stat");
    size_t rp = stat.rfind(')');
    if (rp == std::string::npos) continue;
    char state;
    int ppid;
    if (sscanf(stat.c_str() + rp + 1, " %c %d", &state, &ppid) == 2) parent[pid] = ppid;
  }
  closedir(d);
  std::vector<pid_t> out;
  for (auto& [pid, pp] : parent) {
    pid_t p = pp;
    bool under = false;
    for (int depth = 0; depth < 10 && p > 1; ++depth) {
      if (p == aRoot) {
        under = true;
        break;
      }
      auto it = parent.find(p);
      p = it == parent.end() ? 0 : it->second;
    }
    if (!under) continue;
    std::string cmd = ReadFile("/proc/" + std::to_string(pid) + "/cmdline");
    for (char& ch : cmd) {
      if (!ch) ch = ' ';
    }
    if (Contains(cmd, aNeedle)) out.push_back(pid);
  }
  return out;
}

std::string StatusField(pid_t aPid, const char* aField) {
  std::string s = ReadFile("/proc/" + std::to_string(aPid) + "/status");
  size_t p = s.find(std::string(aField) + ":");
  if (p == std::string::npos) return "";
  size_t e = s.find('\n', p);
  std::string v = s.substr(p + strlen(aField) + 1, e - p - strlen(aField) - 1);
  while (!v.empty() && (v[0] == ' ' || v[0] == '\t')) v.erase(0, 1);
  return v;
}

int WaitExit(pid_t aPid, double aTimeout, double* aElapsed) {
  double start = Now();
  for (;;) {
    int status;
    pid_t r = waitpid(aPid, &status, WNOHANG);
    if (r == aPid) {
      *aElapsed = Now() - start;
      return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    if (Now() - start > aTimeout) {
      *aElapsed = Now() - start;
      return -1;
    }
    usleep(20000);
  }
}

const char kInputPage[] = R"(<!doctype html><html><head><title>input-ready</title>
<style>body{margin:0;font:30px sans-serif}#l{display:block;height:200px;background:#c33;color:#fff}
#i{position:absolute;top:300px;left:20px;width:400px;height:50px;font:30px sans-serif}
#s{position:absolute;top:420px;left:20px;font:30px sans-serif}#tall{height:4000px}</style></head>
<body><a id=l href="#clicked" onclick="document.title='clicked'">link</a>
<form onsubmit="document.title='submitted:'+document.getElementById('i').value;return false">
<input id=i oninput="document.title='typed:'+this.value"></form>
<select id=s><option>alpha<option>beta<option>gamma</select><div id=tall></div>
<script>window.onscroll=function(){document.title='scrolled'}</script></body></html>)";

const char kOpenerPage[] = R"(<!doctype html><html><head><title>opener</title>
<style>body{margin:0}a{display:block;height:300px;background:#36c}</style></head><body>

<a href="#" onclick="var w=window.open('about:blank','_blank','popup');
if(w){w.document.title='child-of-'+document.title;}return false">open</a></body></html>)";

const char kMenuPage[] = R"(<!doctype html><html><head><title>menu-ready</title>
<style>body{margin:0;font:30px sans-serif}#l{position:absolute;top:20px;left:20px}
#t{position:absolute;top:120px;left:20px;margin:0}
input{position:absolute;left:20px;width:400px;height:50px;font:30px sans-serif}
#a{top:220px}#b{top:320px}</style></head><body>
<a id=l href="/target.html" title="tip">menu link</a>
<p id=t>selectme words</p>
<input id=a value="copy me"><input id=b oninput="document.title='pasted:'+this.value">
<img id=im style="position:absolute;top:420px;left:20px;width:100px;height:100px" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==">
</body></html>)";

const char kA11yPage[] = R"(<!doctype html><html><head><title>a11y-ready</title>
<style>body{margin:0;font:20px sans-serif}h1{position:absolute;left:40px;top:60px;width:300px;height:50px;margin:0}
button{position:absolute;left:40px;top:150px;width:200px;height:40px}
input{position:absolute;left:40px;top:220px;width:200px;height:40px}
#far{position:absolute;top:3000px}</style></head><body>
<h1>Hello heading</h1><button onclick="document.title='pressed'">Press me</button>
<input aria-label="Field" value="abc" oninput="document.title='input:'+this.value">
<p id=far>Far away</p>
<script>onscroll=()=>{document.title='a11y-scrolled'};
document.querySelector('input').onselect=e=>{document.title='selected:'+e.target.selectionStart+'-'+e.target.selectionEnd};
</script></body></html>)";

const char kTargetPage[] = R"(<!doctype html><html><head><title>target</title></head>
<body>target</body></html>)";

const char kCookiePage[] = R"(<!doctype html><html><head><script>
document.title='cookie:'+document.cookie;document.cookie='p=1';</script></head>
<body>cookie</body></html>)";

// The title says what each key system answered.
// Click to play 30 s of a tone with a media session.
const char kMediaPage[] = R"(<!doctype html><html><head><title>media-ready</title><style>
html,body{margin:0;height:100%}</style></head><body>click<script>
const rate=8000,n=rate*30,b=new DataView(new ArrayBuffer(44+n));
const s=(o,t)=>{for(let i=0;i<4;i++)b.setUint8(o+i,t.charCodeAt(i))};
s(0,'RIFF');b.setUint32(4,36+n,true);s(8,'WAVE');s(12,'fmt ');b.setUint32(16,16,true);
b.setUint16(20,1,true);b.setUint16(22,1,true);b.setUint32(24,rate,true);b.setUint32(28,rate,true);
b.setUint16(32,1,true);b.setUint16(34,8,true);s(36,'data');b.setUint32(40,n,true);
for(let i=0;i<n;i++)b.setUint8(44+i,128+60*Math.sin(i*440*2*Math.PI/rate));
const a=new Audio(URL.createObjectURL(new Blob([b],{type:'audio/wav'})));
const c=document.createElement('canvas');c.width=c.height=64;
const g=c.getContext('2d');g.fillStyle='#ff8800';g.fillRect(0,0,64,64);
const ms=navigator.mediaSession;
ms.metadata=new MediaMetadata({title:'Tone',artist:'Dhyana',album:'Tests',
  artwork:[{src:c.toDataURL(),sizes:'64x64',type:'image/png'}]});
ms.setActionHandler('nexttrack',()=>{document.title='next'});
ms.setActionHandler('seekto',d=>{a.currentTime=d.seekTime;document.title='seek:'+d.seekTime});
document.onclick=()=>a.play().catch(e=>{document.title='refused:'+e.name});
a.onplaying=()=>{document.title='playing'};a.onpause=()=>{document.title='paused'};
</script></body></html>)";

// A 640x360 video of orange frames across the top left. Click it to play.
const char kPipPage[] = R"(<!doctype html><html><head><title>pip</title><style>
html,body{margin:0}video{display:block;width:320px;height:180px;background:#000}</style></head>
<body><video id=v muted autoplay></video><script>
const c=document.createElement('canvas');c.width=640;c.height=360;const g=c.getContext('2d');
let i=0;setInterval(()=>{g.fillStyle='#ff8800';g.fillRect(0,0,640,360);
  g.fillStyle='#000';g.fillRect(600,(i++*4)%340,20,20)},33);
v.srcObject=c.captureStream(30);
v.addEventListener('playing',()=>{document.title='pip-ready'},{once:true});
v.addEventListener('enterpictureinpicture',()=>{document.title='pip-in'});
v.addEventListener('leavepictureinpicture',()=>{document.title='pip-out'});
</script></body></html>)";

// Plays each file of the query for a moment; the title says how it went.
const char kCodecPage[] = R"(<!doctype html><html><head><title>codecs</title></head><body><script>
const one=(name)=>new Promise(done=>{const v=document.createElement('video');v.muted=true;
  document.body.append(v);let t=setTimeout(()=>end('timeout'),10000);
  const end=r=>{clearTimeout(t);v.remove();done(name+'='+r)};
  v.ontimeupdate=()=>{if(v.currentTime>0.05){
    const q=v.getVideoPlaybackQuality();
    end(v.videoWidth?(q.totalVideoFrames>0?'video':'noframes'):'audio')}};
  v.onended=()=>end(v.videoWidth?'video':'audio');
  v.onerror=()=>end('error'+v.error.code);v.src='/media/'+name;v.play().catch(()=>{})});
(async()=>{const out=[];for(const n of location.hash.slice(1).split(','))out.push(await one(n));
document.title='codecs:'+out.join(' ')})();
</script></body></html>)";

const char kEmePage[] = R"(<!doctype html><html><head><title>eme</title><script>
const cfg=[{initDataTypes:['cenc','keyids'],
  videoCapabilities:[{contentType:'video/mp4;codecs="avc1.42E01E"'}]},
  {initDataTypes:['keyids'],videoCapabilities:[{contentType:'video/webm;codecs="vp8"'}]}];
const ask=s=>navigator.requestMediaKeySystemAccess(s,cfg).then(()=>'yes',e=>e.name);
(async()=>{let out=[];
for(const s of ['org.w3.clearkey','com.widevine.alpha','com.widevine.alpha'])out.push(await ask(s));
let native=/\[native code\]/.test(navigator.requestMediaKeySystemAccess);
document.title='eme:'+out.join(',')+':'+native;})();
</script></head><body>eme</body></html>)";

const char kAnimatedPage[] = R"(<!doctype html><html><head><title>animated</title>
<style>body{margin:0}#b{width:200px;height:200px;background:#0a0;animation:m 1s linear infinite}
@keyframes m{from{transform:translateX(0)}to{transform:translateX(600px)}}</style></head>
<body><div id=b></div></body></html>)";

// A click asks for a device of the API named in the fragment; the title says
// how it went. It never opens a device.
const char kDevicesPage[] = R"(<!doctype html><html><head><title>devices</title></head>
<body style="height:600px"><script>
const ask = {
  usb: () => navigator.usb.requestDevice({ filters: [] }).then(d => d.productName || "?"),
  hid: () => navigator.hid.requestDevice({ filters: [] })
    .then(l => l.length ? l[0].productName || "?" : Promise.reject({ name: "NotFoundError" })),
  serial: () => navigator.serial.requestPort().then(() => "port"),
  bluetooth: () => navigator.bluetooth.requestDevice({ acceptAllDevices: true })
    .then(d => d.name || "?"),
};
onclick = async () => {
  const api = location.hash.slice(1);
  try { document.title = `ok:${api}:${await ask[api]()}`; }
  catch (e) { document.title = `err:${api}:${e.name}`; }
};
document.title = "devices-ready";
</script></body></html>)";

// A tiny HTTP server on 127.0.0.1 for the test pages: renderer-initiated
// navigations (fragments, window.open) need a real origin, not data:.
class PageServer {
 public:
  bool Start(std::map<std::string, std::string> aPages) {
    mPages = std::move(aPages);
    mFd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_in a = {};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    socklen_t len = sizeof a;
    if (bind(mFd, (struct sockaddr*)&a, sizeof a) != 0 || listen(mFd, 16) != 0 ||
        getsockname(mFd, (struct sockaddr*)&a, &len) != 0) {
      return false;
    }
    mPort = ntohs(a.sin_port);
    pthread_t t;
    pthread_create(&t, nullptr, &PageServer::Run, this);
    pthread_detach(t);
    return true;
  }
  std::string Url(const char* aPath) const {
    return "http://127.0.0.1:" + std::to_string(mPort) + aPath;
  }
  // Every name under .localhost is this machine, and a site of its own.
  std::string Url(const char* aHost, const char* aPath) const {
    return std::string("http://") + aHost + ".localhost:" +
           std::to_string(mPort) + aPath;
  }
  // Requests for a path, each with its headers.
  std::vector<std::string> Requests(const char* aPath) {
    std::string start = std::string(" ") + aPath + " ";
    std::vector<std::string> out;
    pthread_mutex_lock(&mLock);
    for (const std::string& r : mRequests) {
      size_t at = r.find(' ');
      if (at != r.npos && r.compare(at, start.size(), start) == 0) out.push_back(r);
    }
    pthread_mutex_unlock(&mLock);
    return out;
  }
  // Header lines to send with a page. Before Start().
  std::map<std::string, std::string> mExtraHeaders;

 private:
  struct Conn {
    PageServer* server;
    int fd;
  };
  // Accepts connections; one thread each, because Chromium opens idle
  // preconnect sockets that would block a serial loop.
  static void* Run(void* aSelf) {
    PageServer* self = static_cast<PageServer*>(aSelf);
    for (;;) {
      int c = accept4(self->mFd, nullptr, nullptr, SOCK_CLOEXEC);
      if (c < 0) continue;
      pthread_t t;
      pthread_create(&t, nullptr, &PageServer::Serve, new Conn{self, c});
      pthread_detach(t);
    }
    return nullptr;
  }
  static void* Serve(void* aConn) {
    Conn* conn = static_cast<Conn*>(aConn);
    PageServer* self = conn->server;
    int c = conn->fd;
    delete conn;
    {
      char buf[4096];
      ssize_t n = recv(c, buf, sizeof buf - 1, 0);
      std::string path = "/";
      if (n > 0) {
        buf[n] = 0;
        char method[16], p[1024];
        if (sscanf(buf, "%15s %1023s", method, p) == 2) path = p;
        pthread_mutex_lock(&self->mLock);
        self->mRequests.push_back(buf);
        pthread_mutex_unlock(&self->mLock);
      }
      // /to/<host>/<path>: a redirect there.
      std::string redirect;
      if (path.compare(0, 4, "/to/") == 0) {
        size_t slash = path.find('/', 4);
        redirect = "Location: " + self->Url(path.substr(4, slash - 4).c_str(),
                                            path.substr(slash).c_str()) + "\r\n";
      }
      auto extra = self->mExtraHeaders.find(path);
      if (extra != self->mExtraHeaders.end()) redirect += extra->second;
      const char* type = path.size() > 3 && path.compare(path.size() - 3, 3, ".js") == 0
                             ? "text/javascript"
                             : "text/html; charset=utf-8";
      auto it = self->mPages.find(path);
      std::string body = it == self->mPages.end() ? "not found" : it->second;
      std::string head = std::string("HTTP/1.1 ") +
                         (path.compare(0, 4, "/to/") == 0  ? "302 Found"
                          : it == self->mPages.end() ? "404 Not Found"
                                                     : "200 OK") +
                         "\r\nContent-Type: " + type + "\r\n" + redirect +
                         "Cache-Control: no-store\r\nConnection: close\r\n"
                         "Content-Length: " + std::to_string(body.size()) + "\r\n\r\n";
      std::string all = head + body;
      for (size_t sent = 0; sent < all.size();) {
        ssize_t w = send(c, all.data() + sent, all.size() - sent, MSG_NOSIGNAL);
        if (w <= 0) break;
        sent += size_t(w);
      }
      close(c);
    }
    return nullptr;
  }
  int mFd = -1;
  int mPort = 0;
  std::map<std::string, std::string> mPages;
  pthread_mutex_t mLock = PTHREAD_MUTEX_INITIALIZER;
  std::vector<std::string> mRequests;
};

// Reports in its title what the page itself can see.
const char kLoginPage[] = R"(<!DOCTYPE html><title>login</title>
<style>input{position:absolute;left:10px;width:200px;height:30px}</style>
<form action="/target.html" onsubmit="event.preventDefault();document.title='submitted'">
<input name=user autocomplete=username style="top:10px">
<input name=pass type=password style="top:60px">
<button style="position:absolute;top:120px">Go</button></form>
<script>
const before = Object.getOwnPropertyNames(window).length;
Object.defineProperty(Object.prototype, "op", {set(v) { document.title = "leak"; }});
JSON.parse = () => { document.title = "leak"; };
setInterval(() => {
  if (document.title == "leak" || document.title == "submitted") return;
  const [u, p] = document.querySelectorAll("input");
  const extra = Object.getOwnPropertyNames(window).length - before;
  document.title = "u=" + u.value + " p=" + p.value + " extra=" + extra;
}, 50);
</script>)";

// Made-up credentials only.
void TestAutofill(Client& c, const PageServer& aPages) {
  if (!(c.mCaps & DHANYA_CAP_AUTOFILL)) {
    Say("host has no autofill (CEF without the isolated world patch); skipped");
    return;
  }
  for (bool isPrivate : {false, true}) {
    const uint32_t V = isPrivate ? 41 : 40;
    const char* name = isPrivate ? "private" : "normal";
    c.CreateView(V, aPages.Url("/login.html"), 600, 400, 1.0, isPrivate ? 9 : 0,
                 isPrivate ? DHANYA_CONTEXT_PRIVATE : 0, false);
    bool got = c.WaitFor(
        [&] { return c.LastAutofill(V, DHANYA_AUTOFILL_FORMS) != nullptr; }, 20, "forms");
    Check(got, "autofill (%s): the form is reported", name);
    if (!got) return;
    c.WaitFor([&] { return c.View(V).title == "u= p= extra=0"; }, 10, "login page");
    Check(c.View(V).title == "u= p= extra=0",
          "autofill (%s): the page sees no trace of the script (\"%s\")", name,
          c.View(V).title.c_str());
    AutofillEvent forms = *c.LastAutofill(V, DHANYA_AUTOFILL_FORMS);
    std::string origin = aPages.Url("");
    Check(forms.origin == origin && forms.ancestors.empty(),
          "autofill (%s): origin %s, no ancestors", name, forms.origin.c_str());
    c.AutofillCommand(V, forms, R"({"op":"capture","on":true})");

    c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{1});
    c.Drain(0.5);
    c.Click(V, 50, 25);
    c.Drain(0.3);
    c.Type(V, "bob");
    c.Click(V, 50, 75);
    c.Drain(0.3);
    c.Type(V, "zq9");
    c.WaitFor([&] { return Contains(c.View(V).title, "u=bob p=zq9"); }, 10, "typing");
    c.Drain(0.5);
    const AutofillEvent* focus = c.LastAutofill(V, DHANYA_AUTOFILL_FOCUS);
    Check(focus && focus->e.y == 60 && focus->e.height >= 30,
          "autofill (%s): focus carries the field's rect", name);
    bool leaked = false;
    for (const AutofillEvent& e : c.mAutofill) {
      leaked |= e.viewId == V && Contains(e.json, "zq9");
    }
    Check(!leaked, "autofill (%s): a typed password isn't reported", name);

    // Field ids: the form is 1, its fields 2 and 3.
    const char* fill = R"({"op":"fill","fields":[{"i":2,"v":"eve"},{"i":3,"v":"made-up","p":1}]})";
    AutofillEvent wrong = forms;
    wrong.origin = "http://example.com";
    c.AutofillCommand(V, wrong, fill);
    wrong = forms;
    wrong.documentId = std::string(32, '0');
    c.AutofillCommand(V, wrong, fill);
    c.Drain(0.7);
    Check(Contains(c.View(V).title, "u=bob p=zq9"),
          "autofill (%s): a fill for another origin or document does nothing", name);
    c.AutofillCommand(V, forms, fill);
    c.WaitFor([&] { return Contains(c.View(V).title, "u=eve p=made-up"); }, 10, "fill");
    Check(Contains(c.View(V).title, "u=eve p=made-up"), "autofill (%s): fill (\"%s\")",
          name, c.View(V).title.c_str());

    c.Press(V, "Enter", 13);
    c.WaitFor([&] { return c.View(V).title == "submitted"; }, 10, "submit");
    c.Drain(0.5);
    const AutofillEvent* submit = c.LastAutofill(V, DHANYA_AUTOFILL_SUBMIT);
    if (isPrivate) {
      Check(!submit, "autofill (private): submitted values never reach Gecko");
    } else {
      Check(submit && Contains(submit->json, "made-up"),
            "autofill: submitted values are reported");
    }
    c.Send(DHANYA_MSG_CLOSE_VIEW, V);
  }
}

// Nothing until asked, then the tree, and actions.
void TestAccessibility(Client& c, PageServer& pages, uint32_t V, bool useShared) {
  const uint32_t X = 70;
  const double dpr = 2;
  c.CreateView(X, pages.Url("/a11y.html"), 600, 400, dpr, 0, 0, useShared);
  c.WaitFor([&] { return c.View(X).title == "a11y-ready" && !c.View(X).loading; }, 20,
            "a11y page");
  Check(c.mCaps & DHANYA_CAP_ACCESSIBILITY, "the host advertises accessibility");
  c.Drain(1.0);
  Check(c.View(X).axUpdates == 0 && c.View(V).axUpdates == 0,
        "no accessibility updates before A11Y_ENABLE");
  auto find = [&](const char* aName, uint8_t aRole) {
    for (const auto& [id, node] : c.View(X).ax) {
      if (node.name == aName && node.role == aRole) return id;
    }
    return std::pair<uint32_t, int32_t>{0, 0};
  };
  c.SendStruct(DHANYA_MSG_A11Y_ENABLE, X, DhanyaBool{1});
  CHECK_AFTER(c.WaitFor([&] { return find("Field", DHANYA_AX_ROLE_TEXT_FIELD).second; }, 15,
                        "a11y tree"),
              "A11Y_ENABLE brings the tree (%zu nodes)", c.View(X).ax.size());
  auto heading = find("Hello heading", DHANYA_AX_ROLE_HEADING);
  auto button = find("Press me", DHANYA_AX_ROLE_BUTTON);
  auto field = find("Field", DHANYA_AX_ROLE_TEXT_FIELD);
  auto far = find("Far away", DHANYA_AX_ROLE_STATIC_TEXT);
  Check(heading.second > 0 && button.second > 0 && far.second > 0,
        "heading, button and text are in it");
  AxTestNode h = c.View(X).ax[heading];
  Say("heading bounds at dpr 2: %g,%g %gx%g in %d", h.x, h.y, h.w, h.h, h.container);
  Check(h.x == 40 * dpr && h.y == 60 * dpr && h.w == 300 * dpr && h.h == 50 * dpr,
        "bounds are in device pixels");
  Check(c.View(V).axUpdates == 0, "the other view stays silent");

  auto act = [&](uint32_t aAction, std::pair<uint32_t, int32_t> aNode, int32_t aStart,
                 int32_t aEnd, const char* aText) {
    DhanyaA11yAction a{aAction, aNode.first, aNode.second, aStart, aNode.second, aEnd};
    c.Send(DHANYA_MSG_A11Y_ACTION, X, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &a);
      dhanya_write_cstr(&w, aText);
      dhanya_write_cstr(&w, aText);
    });
  };
  auto title = [&](const char* aTitle) {
    return c.WaitFor([&] { return c.View(X).title == aTitle; }, 10, aTitle);
  };
  c.SendStruct(DHANYA_MSG_SET_FOCUS, X, DhanyaBool{1});
  act(DHANYA_A11Y_DEFAULT_ACTION, button, 0, 0, "");
  CHECK_AFTER(title("pressed"), "the default action clicks the button");
  act(DHANYA_A11Y_SET_VALUE, field, 0, 0, "new value");
  CHECK_AFTER(title("input:new value"), "set value (title \"%s\")", c.View(X).title.c_str());
  act(DHANYA_A11Y_FOCUS, field, 0, 0, "");
  CHECK_AFTER(c.WaitFor([&] { return c.View(X).axFocus == field.second; }, 10, "a11y focus"),
              "focus reaches the tree");
  act(DHANYA_A11Y_SET_SELECTION, field, 1, 3, "new value");
  CHECK_AFTER(title("selected:1-3"), "set selection (title \"%s\")",
              c.View(X).title.c_str());
  act(DHANYA_A11Y_SCROLL_INTO_VIEW, far, 0, 0, "");
  CHECK_AFTER(title("a11y-scrolled"), "scroll into view");
  act(DHANYA_A11Y_DEFAULT_ACTION, {far.first, 999999}, 0, 0, "");  // no such node
  act(DHANYA_A11Y_DEFAULT_ACTION, button, 0, 0, "");
  CHECK_AFTER(title("pressed"), "an unknown node is skipped, the next action runs");

  c.SendStruct(DHANYA_MSG_A11Y_ENABLE, X, DhanyaBool{0});
  c.Drain(1.0);
  int before = c.View(X).axUpdates;
  c.SendStr(DHANYA_MSG_LOAD_URI, X, pages.Url("/menu.html"));
  title("menu-ready");
  c.Drain(1.0);
  Check(c.View(X).axUpdates == before, "silent again when turned off");
  c.SendStruct(DHANYA_MSG_A11Y_ENABLE, X, DhanyaBool{1});
  CHECK_AFTER(c.WaitFor([&] { return find("menu link", DHANYA_AX_ROLE_LINK).second; }, 15,
                        "tree again"),
              "and the whole tree comes again when turned on");
  Check(!c.View(X).axBroken, "every stream was well-formed");
  c.Send(DHANYA_MSG_CLOSE_VIEW, X);
  c.Drain(0.3);
}

// The title becomes "done" when everything has ended one way or the other.
const char kTrackersPage[] = R"(<!doctype html><title>loading</title><body><script>
const at = (host, path) => `http://${host}.localhost:${location.port}${path}`;
const settle = p => p.catch(() => {});
const element = (tag, set) => new Promise(done => {
  const e = document.createElement(tag);
  e.onload = e.onerror = done;
  setTimeout(done, 5000);  // a blocked frame says nothing
  Object.assign(e, set);
  document.body.append(e);
});
const worker = w => new Promise(done => {
  (w.port || w).onmessage = done;
  w.onerror = done;
  setTimeout(done, 5000);
});
async function run() {
  await Promise.all([
    settle(fetch("/t/first-party")),
    settle(fetch(at("clean", "/t/clean"), {mode: "no-cors"})),
    settle(fetch(at("tracker", "/t/fetch"), {mode: "no-cors"})),
    settle(fetch(at("clean", "/to/tracker/t/redirected"), {mode: "no-cors"})),
    settle(fetch("/to/tracker/t/first-party-redirected", {mode: "no-cors"})),
    element("img", {src: at("tracker", "/t/image")}),
    element("script", {src: at("tracker", "/t/script")}),
    element("link", {rel: "prefetch", href: at("tracker", "/t/prefetch")}),
    element("iframe", {src: at("tracker", "/t/frame")}),
    element("iframe", {src: at("clean", "/t/nested.html")}),
    worker(new Worker("/t/worker.js")),
    worker(new SharedWorker("/t/shared.js")),
    settle((async () => {
      const reg = await navigator.serviceWorker.register("/t/service.js");
      const sw = reg.installing || reg.waiting || reg.active;
      const answer = new Promise(done => {
        navigator.serviceWorker.onmessage = done;
        setTimeout(done, 5000);
      });
      sw.postMessage("go");
      await answer;
    })()),
    new Promise(done => {
      const ws = new WebSocket(at("tracker", "/t/socket").replace("http", "ws"));
      ws.onerror = ws.onopen = ws.onclose = done;
    }),
  ]);
  navigator.sendBeacon(at("tracker", "/t/beacon"), "x");
  await settle(fetch(at("clean", "/t/last"), {mode: "no-cors"}));
  await loaded;
  document.title = "done";
}
const loaded = new Promise(done => { onload = done; });
run();
</script>)";

const char kTrackersWorker[] = R"(
const go = async (name, reply) => {
  const at = `http://tracker.localhost:${location.port}/t/from-${name}`;
  await fetch(at, {mode: "no-cors"}).catch(() => {});
  reply("ok");
};
if (self.clients) onmessage = e => e.waitUntil(go("service", m => e.source.postMessage(m)));
else if (self.SharedWorkerGlobalScope) onconnect = e => go("shared", m => e.ports[0].postMessage(m));
else go("worker", m => postMessage(m));
)";

const char kThirdPartyPage[] = R"(<!doctype html><title>loading</title><body><script>
(async () => {
  const url = `http://third.localhost:${location.port}/c/`;
  await fetch(url + "fetch", {mode: "no-cors", credentials: "include"}).catch(() => {});
  const f = document.createElement("iframe");
  f.src = url + "frame";
  await new Promise(done => {
    f.onload = done;
    setTimeout(done, 12000);  // a blocked frame says nothing
    document.body.append(f);
  });
  document.title = "done";
})();
</script>)";

void TestVerdicts() {
  Check(dhanya::HostOfURL("https://u:p@a.test:8443/x?y@z:1") == "a.test" &&
            dhanya::HostOfURL("ws://[::1]:9/") == "[::1]" &&
            dhanya::HostOfURL("https://a.test") == "a.test" &&
            dhanya::HostOfURL("http://a.test?@b.test/") == "a.test" &&
            dhanya::HostOfURL("null").empty(),
        "trackers: the host of a URL");
  dhanya::TrackerVerdicts v;
  std::string log;
  auto then = [&](bool aAllow) { log += aAllow ? '+' : '-'; };
  uint32_t a = v.Check(false, "a", then);
  Check(a && !v.Check(false, "a", then) && log.empty(), "trackers: a URL is asked once");
  Check(v.Check(true, "a", then) > a, "trackers: private windows ask for themselves");
  Check(v.Answer(a, true) && log == "++", "trackers: one answer for all who wait");
  Check(!v.Answer(a, false) && !v.Answer(999, true) && log == "++",
        "trackers: unknown answers do nothing");
  Check(!v.Check(false, "a", then) && log == "+++", "trackers: the answer is kept");
  uint32_t b = v.Check(false, "b", then);
  Check(v.Fail(b) && log == "+++-" && v.Check(false, "b", then) > b,
        "trackers: no answer blocks, and isn't kept");
  uint32_t c = v.Check(false, "c", then);
  v.Forget();
  log.clear();
  uint32_t c2 = v.Check(false, "c", then);
  Check(c2 && c2 != c && v.Answer(c, true) && log == "+" && v.Size() == 0,
        "trackers: an answer from before a change is used, not kept");
  Check(v.Answer(c2, false) && v.Size() == 1 && !v.Check(false, "c", then) &&
            log == "+--",
        "trackers: the newer one is kept");
  v.Answer(v.Check(true, "p", then), true);
  v.ForgetPrivate();
  Check(v.Size() == 1 && v.Check(true, "p", then), "trackers: private answers are dropped");
  v.Answer(v.Check(false, std::string(3000, 'x'), then), true);
  Check(v.Size() == 1, "trackers: long URLs aren't kept");
  for (int i = 0; i < 5000; ++i) {
    v.Answer(v.Check(false, std::to_string(i), then), true);
  }
  Check(v.Size() == v.kMaxKnown && v.Check(false, "0", then) &&
            !v.Check(false, "4999", then),
        "trackers: the oldest answers go first");
}

void TestTrackers(const std::string& aHost, const std::string& aRoot,
                  const char* aOzone) {
  TestVerdicts();

  PageServer pages;
  pages.mExtraHeaders["/c/fetch"] = "Set-Cookie: byfetch=1; SameSite=None; Secure\r\n";
  pages.mExtraHeaders["/c/frame"] = "Set-Cookie: byframe=1; SameSite=None; Secure\r\n";
  pages.mExtraHeaders["/c/set"] = "Set-Cookie: tp=1; SameSite=None; Secure\r\n";
  if (!Check(pages.Start({{"/trackers.html", kTrackersPage},
                          {"/third-party.html", kThirdPartyPage},
                          {"/t/nested.html",
                           "<script>fetch(`http://tracker.localhost:${location.port}"
                           "/t/from-nested`, {mode: 'no-cors'}).catch(() => {})</script>"},
                          {"/t/worker.js", kTrackersWorker},
                          {"/t/shared.js", kTrackersWorker},
                          {"/t/service.js", kTrackersWorker},
                          {"/t/first-party", ""},
                          {"/t/clean", ""},
                          {"/t/last", ""},
                          {"/c/set", "<title>set</title>"},
                          {"/c/fetch", ""},
                          {"/c/frame", ""}}),
             "trackers: page server")) {
    return;
  }
  auto start = [&](Client& c, const std::string& aRootDir, const std::string& aPolicy) {
    DhanyaHello hello{DHANYA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    if (!Check(c.Spawn(aHost, aRootDir, aOzone), "trackers: spawn host")) return false;
    c.Send(DHANYA_MSG_HELLO, 0, [&](DhanyaWriter& w) {
      dhanya_write_struct(&w, &hello);
      dhanya_write_cstr(&w, "trackers-test");
      dhanya_write_u32(&w, DHANYA_GECKO_SENDS_POLICY);
    });
    c.SendPrivacy(DHANYA_MSG_PRIVACY_POLICY, 0, 0, aPolicy);
    return c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (trackers)");
  };
  auto stop = [&](Client& c) {
    c.Send(DHANYA_MSG_SHUTDOWN, 0);
    double took = 0;
    if (WaitExit(c.Pid(), 8, &took) < 0) kill(c.Pid(), SIGKILL);
    c.CloseSocket();
  };
  // Views 1-3: normal, container 3, private.
  auto load = [&](Client& c, uint32_t aView, const std::string& aUrl, const char* aTitle,
                  double aTimeout = 30) {
    c.View(aView).title.clear();
    if (c.View(aView).created) {
      c.SendStr(DHANYA_MSG_LOAD_URI, aView, aUrl);
    } else {
      c.CreateView(aView, aUrl, 400, 300, 1.0, aView == 2 ? 3 : 0,
                   aView == 3 ? DHANYA_CONTEXT_PRIVATE : 0, false);
    }
    return c.WaitFor([&] { return c.View(aView).title == aTitle; }, aTimeout, aTitle);
  };
  auto sentCookie = [&](const char* aPath, bool& aAsked) {
    std::vector<std::string> all = pages.Requests(aPath);
    aAsked = !all.empty();
    return aAsked && (all.back().find("tp=1") != std::string::npos);
  };
  const std::string base = "proxy.mode=direct\ndoh.mode=off\ncheck-navigations=1\n";

  // Third-party cookies stay blocked on requests the host holds.
  auto cookies = [&](Client& c, uint32_t aView, const std::string& aPolicy,
                     const char* aWhat) {
    Check(load(c, aView, pages.Url("third", "/c/set"), "set"), "%s, view %u: a site sets a cookie",
          aWhat, aView);
    for (bool blocked : {true, false}) {
      c.SendPrivacy(DHANYA_MSG_PRIVACY_POLICY, 0, 0,
                    base + aPolicy +
                        (blocked ? "cookies=1" : "cookies=0\ncookies.private=0"));
      c.Drain(0.5);
      Check(load(c, aView, pages.Url("top", "/third-party.html"), "done"),
            "%s: another site loads it", aWhat);
      for (const char* path : {"/c/fetch", "/c/frame"}) {
        bool asked = false;
        bool sent = sentCookie(path, asked);
        Check(asked && sent == !blocked, "%s: %s %s the cookie (setting: %s)", aWhat,
              path, sent ? "sends" : "doesn't send", blocked ? "block" : "allow");
      }
      load(c, aView, pages.Url("third", "/c/set"), "set");
      std::string back = pages.Requests("/c/set").back();
      bool fetchSet = Contains(back, "byfetch=1"), frameSet = Contains(back, "byframe=1");
      Check(fetchSet == !blocked && frameSet == !blocked,
            "%s: Set-Cookie there is %s (fetch %d, frame %d)", aWhat,
            blocked ? "ignored" : "kept", fetchSet, frameSet);
    }
  };
  {
    Client c;
    if (Check(start(c, aRoot + "-off", base + "cookies=1"), "host without tracker checks")) {
      for (uint32_t view : {1, 2, 3}) cookies(c, view, "", "cookies");
      Check(c.mTrackerChecks.empty(), "trackers: nothing is asked unless Gecko wants it");
    }
    stop(c);
  }

  const std::string policy = base + "cookies=1\ncheck-trackers=1\ncheck-trackers.private=1";
  Client c;
  if (!start(c, aRoot + "-on", policy)) {
    double took = 0;
    int code = WaitExit(c.Pid(), 10, &took);
    Check(code == 5, "trackers: a CEF that can't check refuses the setting (exit code %d)",
          code);
    if (code < 0) kill(c.Pid(), SIGKILL);
    Say("SKIP: this CEF can't check for trackers");
    return;
  }
  Check(load(c, 1, pages.Url("top", "/trackers.html"), "done", 60),
        "trackers: the page finishes");
  c.Drain(1);
  for (const char* path : {"/t/first-party", "/t/clean", "/t/last", "/t/nested.html"}) {
    Check(pages.Requests(path).size() == 1, "trackers: %s is loaded", path);
  }
  for (const char* path :
       {"/t/fetch", "/t/redirected", "/t/first-party-redirected", "/t/image", "/t/script",
        "/t/prefetch", "/t/frame", "/t/from-nested", "/t/from-worker", "/t/from-shared",
        "/t/from-service", "/t/beacon", "/t/socket"}) {
    size_t asked = c.TrackerChecks(path);
    size_t loaded = pages.Requests(path).size();
    Check(asked && !loaded, "trackers: %s is blocked (asked %zu, loaded %zu)", path, asked,
          loaded);
  }
  Check(!c.TrackerChecks("//top.localhost:0") && !c.TrackerChecks("/t/first-party "),
        "trackers: first-party requests aren't asked");
  for (size_t i = 0; i < c.mTrackerChecks.size(); ++i) {
    bool image = Contains(c.mTrackerChecks[i], "/t/image");
    if (image) {
      Check(c.mTrackerValues[i] == DHANYA_TRACKER_IMAGE_OR_MEDIA,
            "trackers: an image is said to be one (%#x)", c.mTrackerValues[i]);
    }
    if (Contains(c.mTrackerChecks[i], "/t/fetch")) {
      Check(!c.mTrackerValues[i], "trackers: a fetch isn't (%#x)", c.mTrackerValues[i]);
      Check(c.mTrackerChecks[i].rfind(pages.Url("top", ""), 0) == 0,
            "trackers: the top-level site is given (%s)", c.mTrackerChecks[i].c_str());
    }
  }

  // Answers are kept until the policy comes again.
  size_t before = c.TrackerChecks("/t/clean");
  load(c, 1, pages.Url("top", "/trackers.html"), "done", 60);
  Check(c.TrackerChecks("/t/clean") == before && pages.Requests("/t/clean").size() == 2,
        "trackers: a second load doesn't ask again");
  c.SendPrivacy(DHANYA_MSG_PRIVACY_POLICY, 0, 0, policy);
  load(c, 1, pages.Url("top", "/trackers.html"), "done", 60);
  Check(c.TrackerChecks("/t/clean") == before + 1, "trackers: it does after a policy");

  for (uint32_t view : {1, 2, 3}) {
    cookies(c, view, "check-trackers=1\ncheck-trackers.private=1\n", "cookies with checks");
  }
  Check(c.TrackerChecks("/c/fetch") > 0, "trackers: those requests were held");

  // CEF continues a request whose callback is dropped, so nothing may drop one.
  c.SendPrivacy(DHANYA_MSG_PRIVACY_POLICY, 0, 0, policy);
  c.mAnswerTrackers = false;
  size_t asked = c.TrackerChecks("/t/script");
  c.CreateView(4, pages.Url("top", "/trackers.html"), 400, 300, 1.0, 0, 0, false);
  c.WaitFor([&] { return c.TrackerChecks("/t/script") > asked; }, 10, "a held script");
  c.Send(DHANYA_MSG_CLOSE_VIEW, 4);
  c.Drain(1);
  Check(pages.Requests("/t/script").empty(), "trackers: closing a view lets nothing go");

  // Gecko doesn't answer.
  size_t loaded = pages.Requests("/c/fetch").size();
  c.Drain(0.5);
  double t0 = Now();
  load(c, 1, pages.Url("top", "/third-party.html"), "done", 40);
  double took = Now() - t0;
  Check(took > 9 && took < 35 && pages.Requests("/c/fetch").size() == loaded,
        "trackers: without an answer the request fails (after %.1f s)", took);
  c.SendStr(DHANYA_MSG_LOAD_URI, 1, pages.Url("top", "/trackers.html"));
  c.Drain(0.5);
  stop(c);
  Check(pages.Requests("/t/script").empty() && pages.Requests("/t/fetch").empty(),
        "trackers: stopping the host lets nothing go");
}

}  // namespace

int main(int argc, char* argv[]) {
  std::string host;
  bool shared = false, offline = false, fences = false;
  bool codecsOnly = false, onlyAx = false, onlyTrackers = false;
  std::string mediaDir;  // Firefox's dom/media/test
  for (int i = 1; i < argc; ++i) {
    if (!strncmp(argv[i], "--host=", 7)) host = argv[i] + 7;
    else if (!strncmp(argv[i], "--out=", 6)) gOut = argv[i] + 6;
    else if (!strncmp(argv[i], "--media=", 8)) mediaDir = argv[i] + 8;
    else if (!strcmp(argv[i], "--codecs")) codecsOnly = true;
    else if (!strcmp(argv[i], "--shared")) shared = true;
    else if (!strcmp(argv[i], "--fences")) fences = true;
    else if (!strcmp(argv[i], "--offline")) offline = true;
    else if (!strcmp(argv[i], "--accessibility")) onlyAx = true;
    else if (!strcmp(argv[i], "--trackers")) onlyTrackers = true;
    else if (!strcmp(argv[i], "--verbose")) gVerbose = true;
  }
  if (host.empty()) {
    fprintf(stderr, "usage: %s --host=<dhanya-cef-host> [--out=dir] [--shared] [--fences] "
                    "[--offline] [--accessibility] [--trackers] [--verbose]\n", argv[0]);
    return 2;
  }
  signal(SIGPIPE, SIG_IGN);
  mkdir(gOut.c_str(), 0755);
  char rootTmpl[] = "/tmp/dhanya-cef-host-test-XXXXXX";
  std::string root = mkdtemp(rootTmpl);
  root += "/engines/blink";
  const char* display = getenv("DISPLAY");
  const char* ozone = display && *display ? "x11" : "headless";
  Say("host %s, root %s, ozone %s%s", host.c_str(), root.c_str(), ozone,
      shared ? ", wants shared textures" : "");

  if (onlyTrackers) {
    TestTrackers(host, root, ozone);
    printf("\n%d/%d checks passed\n", gChecks - gFailures, gChecks);
    return gFailures ? 1 : 0;
  }

  // One file per codec; stock CEF has no H.264, AAC (or HEVC).
  const struct { const char* file; const char* what; bool patchedOnly; } kCodecs[] = {
      {"gizmo.mp4", "H.264 + AAC", true}, {"adts.aac", "AAC", true},
      {"id3tags.mp3", "MP3", false},      {"vp9.webm", "VP9", false},
      {"av1.mp4", "AV1", false},          {"detodos.opus", "Opus", false},
  };
  std::map<std::string, std::string> served;
  if (!mediaDir.empty()) {
    for (auto& k : kCodecs) {
      served[std::string("/media/") + k.file] = ReadFile(mediaDir + "/" + k.file);
    }
  }

  PageServer pages;
  served.insert({{"/media.html", kMediaPage},
                 {"/pip.html", kPipPage},
                 {"/codecs.html", kCodecPage}});
  served.insert({{"/input.html", kInputPage},
                 {"/opener.html", kOpenerPage},
                 {"/animated.html", kAnimatedPage},
                 {"/cookie.html", kCookiePage},
                 {"/eme.html", kEmePage},
                 {"/devices.html", kDevicesPage},
                 {"/login.html", kLoginPage},
                 {"/a11y.html", kA11yPage},
                 {"/menu.html", kMenuPage},
                 {"/target.html", kTargetPage},
                 {"/favicon.ico", ""}});
  if (!Check(pages.Start(served), "local page server")) {
    return 1;
  }

  Client c;
  double t0 = Now();
  if (!Check(c.Spawn(host, root, ozone), "spawn host")) return 1;

  // 1. Hello
  DhanyaHello hello{DHANYA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
  c.Send(DHANYA_MSG_HELLO, 0, [&](DhanyaWriter& w) {
    dhanya_write_struct(&w, &hello);
    dhanya_write_cstr(&w, "dhanya-cef-host-test");
    dhanya_write_u32(&w, DHANYA_GECKO_PIP | (fences ? DHANYA_GECKO_FRAME_FENCES : 0u));
  });
  CHECK_AFTER(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply"),
        "HelloReply after %.0f ms", (Now() - t0) * 1000);
  if (!c.mHello) return 1;
  if (shared && !c.mShared) Say("host has no shared texture support; CPU path only");
  bool useShared = shared && c.mShared;

  // Section 9e, or all there is with --codecs.
  auto checkCodecs = [&] {
    const uint32_t K = 32;
    std::string url = pages.Url("/codecs.html#");
    for (auto& k : kCodecs) url += std::string(k.file) + (&k == std::end(kCodecs) - 1 ? "" : ",");
    c.CreateView(K, url, 400, 300, 1.0, 0, 0, false);
    c.WaitFor([&] { return Contains(c.View(K).title, "codecs:"); }, 70, "codecs");
    const std::string& got = c.View(K).title;
    for (auto& k : kCodecs) {
      bool plays = Contains(got, (std::string(k.file) + "=video").c_str()) ||
                   Contains(got, (std::string(k.file) + "=audio").c_str());
      if (k.patchedOnly && !plays && !(c.mCaps & DHANYA_CAP_DEVTOOLS)) {
        Say("%s doesn't play in stock CEF", k.what);
      } else {
        Check(plays, "%s plays (%s)", k.what, k.file);
      }
    }
    Say("%s", got.c_str());
    c.Send(DHANYA_MSG_CLOSE_VIEW, K);
  };
  if (codecsOnly) {
    checkCodecs();
    printf("\n%d/%d checks passed\n", gChecks - gFailures, gChecks);
    return gFailures ? 1 : 0;
  }

  // 2. The host's own process: no Gecko allocator or libraries.
  {
    std::string maps = ReadFile("/proc/" + std::to_string(c.Pid()) + "/maps");
    Check(!maps.empty() && Contains(maps, "libcef.so"), "host maps libcef.so");
    Check(!Contains(maps, "libxul") && !Contains(maps, "mozglue") &&
              !Contains(maps, "jemalloc"),
          "host maps no libxul / mozglue / jemalloc");
  }

  const uint32_t V = 1;
  if (onlyAx) {
    TestAccessibility(c, pages, V, useShared);
    c.Send(DHANYA_MSG_SHUTDOWN, 0);
    double took = 0;
    int code = WaitExit(c.Pid(), 15, &took);
    Check(code == 0, "host exits after Shutdown (%d, %.1f s)", code, took);
    Say("%d failure(s)", gFailures);
    return gFailures ? 1 : 0;
  }
  std::string first = offline ? DataUrl("<title>Example Domain</title><h1>Example "
                                        "Domain</h1><p style='color:#a00'>offline</p>")
                              : "https://example.com/";
  // 3. A first page, a frame dump.
  c.CreateView(V, first, 1024, 768, 1.0, 0, 0, useShared);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).created; }, 20, "ViewCreated"), "ViewCreated");
  bool loaded = c.WaitFor(
      [&] { return c.View(V).title == "Example Domain" && !c.View(V).loading; }, 60,
      "example.com to load");
  Check(loaded, "example.com: title \"%s\"", c.View(V).title.c_str());
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).frames[0] > 0; }, 15, "a frame"),
        "frames arrive (%d)", c.View(V).frames[0]);
  c.Drain(1.0);
  // The file name has a version. If Chromium looks for another one, it asks
  // Google for it: update ../dictionaries (UPDATING.md).
  {
    std::string opened;
    c.WaitFor([&] { return !(opened = OpenDictionary(c.Pid())).empty(); }, 10,
              "the spelling dictionary");
    Check(Contains(opened, "/engines/blink/Dictionaries/en-US-"),
          "Chromium uses our spelling dictionary (%s)", opened.c_str());
  }
  if (useShared) {
    Check(c.View(V).dmabufSetups[0] == int(DHANYA_DMABUF_RING),
          "dmabuf ring of %d slots, %dx%d", c.View(V).dmabufSetups[0],
          c.View(V).dmabufW, c.View(V).dmabufH);
    Check(c.View(V).dmabufReadbacks > 0, "dmabuf slots map and read back (%d)",
          c.View(V).dmabufReadbacks);
    if (fences) {
      Check(c.View(V).fences > 0 && c.View(V).framesWithoutFence == 0,
            "with DHANYA_GECKO_FRAME_FENCES every FrameDmabuf has a fence (%d, %d without)",
            c.View(V).fences, c.View(V).framesWithoutFence);
      Check(c.View(V).fencesSignaled == c.View(V).fences, "fences signal (%d of %d)",
            c.View(V).fencesSignaled, c.View(V).fences);
    } else {
      Check(c.View(V).fences == 0, "no fences unless Gecko asks (%d)", c.View(V).fences);
    }
    if (c.View(V).dmabufModifier == 0) {
      DumpFrame(c, V, "example-dmabuf.png");
    } else {
      int colors = DistinctColors(c.View(V).lastFrame);
      Check(colors > 3, "tiled dmabuf (modifier %016llx) holds content (%d sampled values)",
            (unsigned long long)c.View(V).dmabufModifier, colors);
    }
  } else {
    Check(c.View(V).shm[0].w == 1024 && c.View(V).shm[0].h == 768,
          "shm frame is 1024x768 (got %dx%d)", c.View(V).shm[0].w, c.View(V).shm[0].h);
    DumpFrame(c, V, "example.png");
  }
  Check(c.View(V).histTotal == 1 && c.View(V).histIndex == 0, "history 0/1");

  // 4. A heavier page.
  if (!offline) {
    c.SendStr(DHANYA_MSG_LOAD_URI, V, "https://en.wikipedia.org/wiki/Chromium_(web_browser)");
    loaded = c.WaitFor(
        [&] { return Contains(c.View(V).title, "Chromium") && !c.View(V).loading; },
        90, "wikipedia to load");
    Check(loaded, "wikipedia: title \"%s\"", c.View(V).title.c_str());
    c.Drain(1.5);
    if (!useShared) DumpFrame(c, V, "wikipedia.png");
    Check(c.View(V).histTotal == 2 && c.View(V).histIndex == 1 && c.View(V).canGoBack,
          "history 1/2 and canGoBack");
    Check(c.View(V).progress >= 1.0, "load progress reached 1.0");
    Check(!c.View(V).favicons.empty(), "favicon urls (%zu)", c.View(V).favicons.size());

    // 5. Back.
    c.Send(DHANYA_MSG_GO_BACK, V);
    CHECK_AFTER(c.WaitFor(
              [&] {
                return Contains(c.View(V).url, "example.com") &&
                       c.View(V).histIndex == 0 && c.View(V).canGoForward;
              },
              30, "GoBack"),
          "GoBack: url %s, history %d/%u", c.View(V).url.c_str(),
          c.View(V).histIndex, c.View(V).histTotal);
  }

  // 6. Resize with a device pixel ratio.
  if (!useShared) {
    int setups = c.View(V).shmSetups[0];
    c.SendStruct(DHANYA_MSG_SET_SIZE, V, DhanyaSetSize{800, 600, 2.0});
    CHECK_AFTER(c.WaitFor(
              [&] {
                return c.View(V).shmSetups[0] > setups && c.View(V).shm[0].w == 1600 &&
                       c.View(V).shm[0].h == 1200;
              },
              15, "1600x1200 frames"),
          "SetSize(800x600 @2x) -> %dx%d frames", c.View(V).shm[0].w,
          c.View(V).shm[0].h);
    c.Drain(0.5);
    DumpFrame(c, V, "example-2x.png");
    c.SendStruct(DHANYA_MSG_SET_SIZE, V, DhanyaSetSize{1024, 768, 1.0});
    c.WaitFor([&] { return c.View(V).shm[0].w == 1024; }, 15, "1024x768 again");
  }

  // 7. Input: click a link, type into a field, IME, a <select> popup, wheel.
  c.SendStr(DHANYA_MSG_LOAD_URI, V, pages.Url("/input.html"));
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "input-ready" && !c.View(V).loading; },
                  30, "input page"),
        "input page loaded");
  c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{1});
  c.Drain(0.5);
  c.Mouse(V, DHANYA_MOUSE_MOVE, 100, 100, DHANYA_BUTTON_NONE, 0);
  c.WaitFor([&] { return c.View(V).cursor == "pointer"; }, 5, "pointer cursor");
  Check(c.View(V).cursor == "pointer", "cursor over the link: %s", c.View(V).cursor.c_str());
  c.Click(V, 100, 100);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "clicked"; }, 10, "click"),
        "click on link ran its handler (title \"%s\")", c.View(V).title.c_str());
  CHECK_AFTER(c.WaitFor([&] { return Contains(c.View(V).url, "#clicked"); }, 10, "#clicked"),
        "link navigated to #clicked");
  Check(c.View(V).lastSameDocument, "#clicked is a same-document navigation");

  c.Click(V, 200, 325);
  c.Drain(0.3);
  c.Type(V, "hi");
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "typed:hi"; }, 10, "typed:hi"),
        "typing into the field (title \"%s\")", c.View(V).title.c_str());
  c.Press(V, "Backspace", 8);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "typed:h"; }, 10, "typed:h"),
        "Backspace (title \"%s\")", c.View(V).title.c_str());
  c.Type(V, "i");
  c.WaitFor([&] { return c.View(V).title == "typed:hi"; }, 10, "typed:hi again");
  // IME: compose, then commit.
  c.Send(DHANYA_MSG_IME_SET_COMPOSITION, V, [&](DhanyaWriter& w) {
    DhanyaImeSetComposition sc{1};
    dhanya_write_struct(&w, &sc);
    dhanya_write_cstr(&w, "\xe3\x81\x82");  // あ
  });
  c.Drain(0.3);
  c.SendStr(DHANYA_MSG_IME_COMMIT, V, "\xe3\x81\x82");
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "typed:hi\xe3\x81\x82"; }, 10,
                  "IME commit"),
        "IME composition + commit (title \"%s\")", c.View(V).title.c_str());
  Check(c.View(V).imeRanges > 0, "ImeRange events (%d)", c.View(V).imeRanges);
  c.Press(V, "ArrowLeft", 37);
  c.Type(V, "x");
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "typed:hix\xe3\x81\x82"; }, 10,
                        "ArrowLeft"),
              "ArrowLeft moves the caret (title \"%s\")", c.View(V).title.c_str());
  c.Press(V, "Enter", 13);
  CHECK_AFTER(c.WaitFor([&] { return Contains(c.View(V).title, "submitted:"); }, 10, "submit"),
        "Enter submits the form (title \"%s\")", c.View(V).title.c_str());

  // <select>: a PET_POPUP layer.
  int popupFrames = c.View(V).frames[1];
  c.Click(V, 60, 440);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).popupShown; }, 10, "popup"), "select opens a popup");
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).frames[1] > popupFrames; }, 10, "popup frames"),
        "popup layer frames (%d)", c.View(V).frames[1] - popupFrames);
  c.Press(V, "Escape", 27);
  CHECK_AFTER(c.WaitFor([&] { return !c.View(V).popupShown; }, 10, "popup hide"),
        "Escape closes the popup");

  DhanyaWheel wheel{500, 600, 0, 3, DHANYA_WHEEL_DELTA_LINE, 0};
  c.SendStruct(DHANYA_MSG_WHEEL, V, wheel);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "scrolled"; }, 10, "scroll"),
        "wheel scrolls the page");

  // 7a. Accessibility.
  TestAccessibility(c, pages, V, useShared);

  // 7b. Context menus: link, selection, <input>; select-all, copy, paste.
  {
    c.SendStr(DHANYA_MSG_LOAD_URI, V, pages.Url("/menu.html"));
    CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "menu-ready" && !c.View(V).loading; },
                          30, "menu page"),
                "menu page loaded");
    int f0 = c.View(V).frames[0];
    c.WaitFor([&] { return c.View(V).frames[0] > f0; }, 5, "menu page frame");
    c.Drain(0.3);

    const ContextMenu* m = c.OpenMenu(V, 40, 35);
    if (Check(m != nullptr, "right-click on a link sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHANYA_CM_TYPE_LINK) && (cm.m.typeFlags & DHANYA_CM_TYPE_PAGE) &&
                Contains(cm.linkUrl, "/target.html"),
            "link menu: type %#x, linkUrl %s", cm.m.typeFlags, cm.linkUrl.c_str());
      Check(Contains(cm.pageUrl, "/menu.html") && Contains(cm.frameUrl, "/menu.html"),
            "link menu: pageUrl %s, frameUrl %s", cm.pageUrl.c_str(), cm.frameUrl.c_str());
      Check(cm.m.x == 40 && cm.m.y == 35, "menu x/y match the mouse (%g,%g)", cm.m.x, cm.m.y);
      c.MenuCommand(V, cm.m.requestId, DHANYA_CM_CANCEL);
      c.Drain(0.3);
    }

    // A selection: double-click a word, then right-click it.
    c.Mouse(V, DHANYA_MOUSE_MOVE, 60, 140, DHANYA_BUTTON_NONE, 0);
    c.Mouse(V, DHANYA_MOUSE_DOWN, 60, 140, DHANYA_BUTTON_LEFT, 1);
    c.Mouse(V, DHANYA_MOUSE_UP, 60, 140, DHANYA_BUTTON_LEFT, 1);
    c.Mouse(V, DHANYA_MOUSE_DOWN, 60, 140, DHANYA_BUTTON_LEFT, 2);
    c.Mouse(V, DHANYA_MOUSE_UP, 60, 140, DHANYA_BUTTON_LEFT, 2);
    c.Drain(0.3);
    m = c.OpenMenu(V, 60, 140);
    if (Check(m != nullptr, "right-click on a selection sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHANYA_CM_TYPE_SELECTION) && cm.selection == "selectme" &&
                (cm.m.editFlags & DHANYA_CM_EDIT_CAN_COPY) &&
                !(cm.m.typeFlags & DHANYA_CM_TYPE_LINK),
            "selection menu: type %#x, edit %#x, selection \"%s\"", cm.m.typeFlags,
            cm.m.editFlags, cm.selection.c_str());
      c.MenuCommand(V, cm.m.requestId, DHANYA_CM_CANCEL);
      c.Drain(0.3);
    }

    // <input>: editable; select all, copy, then paste into the other input.
    c.Click(V, 200, 245);
    c.Drain(0.3);
    m = c.OpenMenu(V, 200, 245);
    if (Check(m != nullptr, "right-click on an <input> sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHANYA_CM_TYPE_EDITABLE) &&
                (cm.m.editFlags & DHANYA_CM_EDIT_CAN_SELECT_ALL),
            "input menu: type %#x, edit %#x (editable, can select all)", cm.m.typeFlags,
            cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHANYA_CM_SELECT_ALL);
      c.Drain(0.3);
    }
    m = c.OpenMenu(V, 200, 245);
    if (Check(m != nullptr, "second menu on the <input>")) {
      ContextMenu cm = *m;
      Check(cm.selection == "copy me" && (cm.m.editFlags & DHANYA_CM_EDIT_CAN_COPY),
            "select-all selected the field (selection \"%s\", edit %#x)",
            cm.selection.c_str(), cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHANYA_CM_COPY);
      c.Drain(0.3);
    }
    c.Click(V, 200, 345);
    c.Drain(0.3);
    m = c.OpenMenu(V, 200, 345);
    if (Check(m != nullptr, "menu on the empty <input>")) {
      ContextMenu cm = *m;
      Check(cm.m.editFlags & DHANYA_CM_EDIT_CAN_PASTE, "clipboard has the copy (edit %#x)",
            cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHANYA_CM_PASTE);
      CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "pasted:copy me"; }, 5, "paste"),
                  "copy + paste through the clipboard (title \"%s\")",
                  c.View(V).title.c_str());
    }

    // Gecko's popup takes focus: edit commands must work while unfocused.
    {
      c.Click(V, 300, 245);
      c.Drain(0.3);
      m = c.OpenMenu(V, 300, 245);
      if (Check(m != nullptr, "menu on #a for the unfocused case")) {
        uint32_t id = m->m.requestId;
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{0});
        c.MenuCommand(V, id, DHANYA_CM_SELECT_ALL);
        c.Drain(0.3);
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{1});
        c.Drain(0.2);
      }
      m = c.OpenMenu(V, 300, 245);
      if (Check(m != nullptr, "second menu on #a")) {
        Check(m->selection == "copy me", "unfocused SELECT_ALL worked (selection \"%s\")",
              m->selection.c_str());
        uint32_t id = m->m.requestId;
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{0});
        c.MenuCommand(V, id, DHANYA_CM_COPY);
        c.Drain(0.3);
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{1});
        c.Drain(0.2);
      }
      c.Click(V, 400, 345);  // caret at the end of #b's "copy me"
      c.Drain(0.3);
      m = c.OpenMenu(V, 400, 345);
      if (Check(m != nullptr, "menu on #b for the unfocused paste")) {
        uint32_t id = m->m.requestId;
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{0});
        c.MenuCommand(V, id, DHANYA_CM_PASTE);
        c.Drain(0.3);
        c.SendStruct(DHANYA_MSG_SET_FOCUS, V, DhanyaBool{1});
        CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "pasted:copy mecopy me"; }, 5,
                              "unfocused paste"),
                    "copy + paste while unfocused (title \"%s\")", c.View(V).title.c_str());
      }
    }

    // An image: media type and srcUrl.
    m = c.OpenMenu(V, 70, 470);
    if (Check(m != nullptr, "right-click on an <img> sends ContextMenu")) {
      Check((m->m.typeFlags & DHANYA_CM_TYPE_MEDIA) && m->m.mediaType == DHANYA_CM_MEDIA_IMAGE &&
                m->srcUrl.compare(0, 15, "data:image/png;") == 0,
            "image menu: type %#x, media %u, src %.30s", m->m.typeFlags, m->m.mediaType,
            m->srcUrl.c_str());
      c.MenuCommand(V, m->m.requestId, DHANYA_CM_CANCEL);
      c.Drain(0.3);
    }

    // View source goes through NEW_WINDOW_REQUEST.
    m = c.OpenMenu(V, 600, 600);
    if (Check(m != nullptr, "menu for view-source")) {
      c.mNewWindows.clear();
      c.MenuCommand(V, m->m.requestId, DHANYA_CM_VIEW_SOURCE);
      CHECK_AFTER(c.WaitFor([&] { return !c.mNewWindows.empty(); }, 5, "view-source request"),
                  "VIEW_SOURCE sends NewWindowRequest");
      if (!c.mNewWindows.empty()) {
        NewWindow nw = c.mNewWindows.back();
        Check(nw.url.compare(0, 12, "view-source:") == 0 && Contains(nw.url, "/menu.html") &&
                  nw.disposition == "new-foreground-tab",
              "  ... for %s (%s)", nw.url.c_str(), nw.disposition.c_str());
        c.SendStruct(DHANYA_MSG_NEW_WINDOW_REPLY, V, DhanyaNewWindowReply{nw.requestId, 0, 0});
        c.mNewWindows.clear();
      }
      c.Drain(0.3);
    }

    // The menu key and Shift+F10, as Gecko forwards them, with focus in #b.
    {
      c.Click(V, 400, 345);
      c.Drain(0.3);
      size_t before = c.mMenus.size();
      c.Press(V, "ContextMenu", 93);
      CHECK_AFTER(c.WaitFor([&] { return c.mMenus.size() > before; }, 5, "menu key"),
                  "the ContextMenu key opens a menu");
      if (c.mMenus.size() > before) {
        const ContextMenu& cm = c.mMenus.back();
        Check(cm.m.typeFlags & DHANYA_CM_TYPE_EDITABLE, "  ... for the focused <input> (type %#x)",
              cm.m.typeFlags);
        c.MenuCommand(V, cm.m.requestId, DHANYA_CM_CANCEL);
        c.Drain(0.3);
      }
      before = c.mMenus.size();
      c.Key(V, DHANYA_KEY_DOWN, "Shift", "ShiftLeft", 16, "", DHANYA_MOD_SHIFT);
      c.Press(V, "F10", 121, DHANYA_MOD_SHIFT);
      c.Key(V, DHANYA_KEY_UP, "Shift", "ShiftLeft", 16, "", 0);
      CHECK_AFTER(c.WaitFor([&] { return c.mMenus.size() > before; }, 5, "Shift+F10"),
                  "Shift+F10 opens a menu");
      if (c.mMenus.size() > before) {
        c.MenuCommand(V, c.mMenus.back().m.requestId, DHANYA_CM_CANCEL);
        c.Drain(0.3);
      }
    }

    // A menu left open is dropped on navigation, and a late answer is ignored.
    m = c.OpenMenu(V, 600, 600);
    if (Check(m != nullptr, "menu on the page background")) {
      uint32_t id = m->m.requestId;
      Check((m->m.typeFlags & DHANYA_CM_TYPE_PAGE) &&
                !(m->m.typeFlags & (DHANYA_CM_TYPE_LINK | DHANYA_CM_TYPE_SELECTION |
                                    DHANYA_CM_TYPE_EDITABLE | DHANYA_CM_TYPE_MEDIA)),
            "page menu: type %#x", m->m.typeFlags);
      c.mMenusClosed.clear();
      c.SendStr(DHANYA_MSG_LOAD_URI, V, pages.Url("/target.html"));
      CHECK_AFTER(c.WaitFor(
                      [&] {
                        return !c.mMenusClosed.empty() && c.View(V).title == "target" &&
                               !c.View(V).loading;
                      },
                      15, "ContextMenuClosed"),
                  "navigation drops the menu (ContextMenuClosed %u)",
                  c.mMenusClosed.empty() ? 0 : c.mMenusClosed[0]);
      Check(c.mMenusClosed.size() == 1 && c.mMenusClosed[0] == id,
            "  ... for the open menu %u", id);
      c.MenuCommand(V, id, DHANYA_CM_BACK);
      c.Drain(1.0);
      Check(Contains(c.View(V).url, "/target.html"), "a stale BACK is ignored (url %s)",
            c.View(V).url.c_str());
      // A real one works.
      f0 = c.View(V).frames[0];
      c.WaitFor([&] { return c.View(V).frames[0] > f0; }, 5, "target frame");
      m = c.OpenMenu(V, 300, 300);
      if (Check(m != nullptr, "menu on the target page")) {
        c.MenuCommand(V, m->m.requestId, DHANYA_CM_BACK);
        CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "menu-ready"; }, 10, "back"),
                    "BACK from the menu (title \"%s\")", c.View(V).title.c_str());
      }
    }

    // x/y stay CSS px at 2x.
    if (!useShared) {
      c.SendStruct(DHANYA_MSG_SET_SIZE, V, DhanyaSetSize{1024, 768, 2.0});
      c.WaitFor([&] { return c.View(V).shm[0].w == 2048; }, 15, "2048x1536");
      c.Drain(0.3);
      m = c.OpenMenu(V, 40, 35);
      if (Check(m != nullptr, "menu at 2x")) {
        Check(m->m.x == 40 && m->m.y == 35 && (m->m.typeFlags & DHANYA_CM_TYPE_LINK),
              "at 2x the menu is at the mouse's CSS px (%g,%g, type %#x)", m->m.x, m->m.y,
              m->m.typeFlags);
        // Hiding the view drops it.
        c.mMenusClosed.clear();
        c.SendStruct(DHANYA_MSG_SET_ACTIVE, V, DhanyaBool{0});
        CHECK_AFTER(c.WaitFor([&] { return !c.mMenusClosed.empty(); }, 5, "closed on hide"),
                    "SetActive(false) drops the menu");
        c.SendStruct(DHANYA_MSG_SET_ACTIVE, V, DhanyaBool{1});
      }
      c.SendStruct(DHANYA_MSG_SET_SIZE, V, DhanyaSetSize{1024, 768, 1.0});
      c.WaitFor([&] { return c.View(V).shm[0].w == 1024; }, 15, "1024x768 again");
    }
  }

  // 7c. DevTools: one more windowless view, Gecko's id. Needs a CEF with
  // CEF_HAS_OSR_DEVTOOLS; the host advertises DHANYA_CAP_DEVTOOLS only then.
  if (!(c.mCaps & DHANYA_CAP_DEVTOOLS)) {
    Say("SKIP DevTools: host doesn't advertise DHANYA_CAP_DEVTOOLS (capabilities %#x)",
         c.mCaps);
  } else {
    auto showDevTools = [&](uint32_t aInspected, uint32_t aId, double aX, double aY) {
      DhanyaShowDevTools d{};
      d.cssWidth = 900;
      d.cssHeight = 500;
      d.devicePixelRatio = 1.0;
      d.inspectX = aX;
      d.inspectY = aY;
      d.devtoolsViewId = aId;
      d.wantsShared = useShared;
      d.frameRate = 60;
      c.SendStruct(DHANYA_MSG_SHOW_DEVTOOLS, aInspected, d);
    };
    const uint32_t D = 40;
    showDevTools(V, D, DHANYA_DEVTOOLS_NO_POINT, DHANYA_DEVTOOLS_NO_POINT);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D).created; }, 20, "DevTools ViewCreated"),
                "ShowDevTools: ViewCreated for DevTools view %u", D);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D).frames[0] > 0; }, 20, "DevTools frames"),
                "DevTools view sends frames (%d)", c.View(D).frames[0]);
    if (!useShared) {
      Check(c.View(D).shm[0].w == 900 && c.View(D).shm[0].h == 500,
            "DevTools frames have its own size (%dx%d)", c.View(D).shm[0].w,
            c.View(D).shm[0].h);
    }
    // The frontend takes a moment to draw its panels.
    c.WaitFor([&] { return DistinctColors(c.View(D).lastFrame) > 8; }, 15, "DevTools UI");
    c.Drain(1.0);
    DumpFrame(c, D, "devtools.png");
    Check(Contains(c.View(D).url, "devtools://"), "DevTools view url %s",
          c.View(D).url.substr(0, 80).c_str());
    Check(!c.View(V).closed && c.View(V).rendererGone < 0, "the inspected view is untouched");

    // Input reaches DevTools: a click and a resize repaint it.
    int f0 = c.View(D).frames[0];
    c.SendStruct(DHANYA_MSG_SET_FOCUS, D, DhanyaBool{1});
    c.Click(D, 200, 15);
    c.SendStruct(DHANYA_MSG_SET_SIZE, D, DhanyaSetSize{700, 400, 1.0});
    CHECK_AFTER(c.WaitFor(
                    [&] {
                      return c.View(D).frames[0] > f0 &&
                             (useShared || c.View(D).shm[0].w == 700);
                    },
                    10, "DevTools resize"),
                "DevTools takes input and SetSize (%dx%d)", c.View(D).shm[0].w,
                c.View(D).shm[0].h);
    c.SendStruct(DHANYA_MSG_SET_FOCUS, D, DhanyaBool{0});

    // Again, with a point: no second view, the open one inspects.
    showDevTools(V, D + 1, 40, 35);
    c.Drain(1.0);
    Check(!c.View(D + 1).created && !c.View(D).closed,
          "a second ShowDevTools reuses the open DevTools");

    c.Send(DHANYA_MSG_CLOSE_DEVTOOLS, V);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D).closed; }, 10, "DevTools closed"),
                "CloseDevTools: ViewClosed for the DevTools view");
    c.Drain(0.5);
    Check(!c.View(V).closed, "  ... and the inspected view stays");

    // Reopen with a new id; it inspects a point right away.
    showDevTools(V, D + 2, 40, 35);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D + 2).created && c.View(D + 2).frames[0] > 0; },
                          20, "DevTools again"),
                "DevTools opens again after closing (view %u)", D + 2);
    // CLOSE_VIEW on the DevTools id closes it too, with no ViewClosed.
    c.Send(DHANYA_MSG_CLOSE_VIEW, D + 2);
    c.Drain(1.0);
    Check(!c.View(D + 2).closed, "CloseView(devtools) sends no ViewClosed");
    showDevTools(V, D + 3, DHANYA_DEVTOOLS_NO_POINT, DHANYA_DEVTOOLS_NO_POINT);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D + 3).created; }, 20, "DevTools after CloseView"),
                "  ... and DevTools opens again after it");

    // Closing the inspected view takes DevTools with it.
    const uint32_t I = 50;
    c.CreateView(I, pages.Url("/menu.html"), 600, 400, 1.0, 0, DHANYA_CONTEXT_PRIVATE, useShared);
    c.WaitFor([&] { return c.View(I).created && c.View(I).title == "menu-ready"; }, 20,
              "private view for DevTools");
    showDevTools(I, I + 1, DHANYA_DEVTOOLS_NO_POINT, DHANYA_DEVTOOLS_NO_POINT);
    CHECK_AFTER(c.WaitFor([&] { return c.View(I + 1).created && c.View(I + 1).frames[0] > 0; },
                          20, "private DevTools"),
                "DevTools for a private view");
    c.Send(DHANYA_MSG_CLOSE_VIEW, I);
    CHECK_AFTER(c.WaitFor([&] { return c.View(I + 1).closed; }, 10, "DevTools follows"),
                "closing the inspected view closes its DevTools (ViewClosed)");
    // DevTools of view V (D+3) is still open; it goes at Shutdown.
  }

  // 7d. Vsync-driven frames: a view created with
  // DHANYA_VIEW_EXTERNAL_BEGIN_FRAME paints only on BEGIN_FRAME.
  {
    Check((c.mCaps & DHANYA_CAP_EXTERNAL_BEGIN_FRAME) && (c.mCaps & DHANYA_CAP_SET_FRAME_RATE),
          "HelloReply advertises BEGIN_FRAME and SET_FRAME_RATE (capabilities %#x)", c.mCaps);
    const uint32_t E = 60;
    c.CreateView(E, pages.Url("/menu.html"), 400, 300, 1.0, 0, 0, useShared,
                 DHANYA_VIEW_EXTERNAL_BEGIN_FRAME);
    CHECK_AFTER(c.WaitFor([&] { return c.View(E).created; }, 20, "vsync view"),
                "ViewCreated with viewFlags after the url");
    c.Drain(2.0);
    Check(c.View(E).frames[0] == 0, "no frames without BEGIN_FRAME (%d)", c.View(E).frames[0]);
    auto beginFrames = [&](uint32_t aView, double aSeconds, int aHz) {
      double end = Now() + aSeconds;
      while (Now() < end) {
        c.Send(DHANYA_MSG_BEGIN_FRAME, aView);
        c.Drain(1.0 / aHz);  // Pump is private
      }
    };
    beginFrames(E, 2.0, 60);
    Check(c.View(E).frames[0] > 0, "BEGIN_FRAME produces frames (%d)", c.View(E).frames[0]);
    c.SendStruct(DHANYA_MSG_SET_FRAME_RATE, E, DhanyaSetFrameRate{144});
    c.SendStruct(DHANYA_MSG_SET_FRAME_RATE, E, DhanyaSetFrameRate{0});  // clamped to 1
    c.SendStruct(DHANYA_MSG_SET_FRAME_RATE, E, DhanyaSetFrameRate{60});
    c.SendStruct(DHANYA_MSG_SET_SIZE, E, DhanyaSetSize{500, 350, 1.0});
    int before = c.View(E).frames[0];
    beginFrames(E, 2.0, 60);
    Check(c.View(E).frames[0] > before, "SET_FRAME_RATE, then a resize repaints on BEGIN_FRAME (%d)",
          c.View(E).frames[0] - before);
    // Harmless: BEGIN_FRAME to a view CEF drives itself, an unknown type.
    c.Send(DHANYA_MSG_BEGIN_FRAME, V);
    c.SendStruct(DHANYA_MSG_SET_FRAME_RATE, V, DhanyaSetFrameRate{60});
    c.Send(63, V);
    c.Send(DHANYA_MSG_CLOSE_VIEW, E);
    c.Drain(0.5);
    Check(!c.mEof, "host ignores BEGIN_FRAME without the flag and unknown types");
  }

  // 7e. Device choosers, with whatever devices this machine has.
  if (!(c.mCaps & DHANYA_CAP_DEVICE_CHOOSER)) {
    Say("this CEF has no device choosers (stock build); skipping them");
  } else {
    struct Api {
      const char* name;
      uint32_t kind;
    } apis[] = {{"usb", DHANYA_DC_KIND_USB},
                {"hid", DHANYA_DC_KIND_HID},
                {"serial", DHANYA_DC_KIND_SERIAL},
                {"bluetooth", DHANYA_DC_KIND_BLUETOOTH}};
    const uint32_t W = 60;
    c.CreateView(W, "about:blank", 800, 600, 1.0, 0, DHANYA_CONTEXT_PRIVATE, useShared);
    c.WaitFor([&] { return c.View(W).created; }, 10, "device view");
    auto reply = [&](uint32_t aRequest, uint32_t aAction, uint32_t aOption) {
      c.SendStruct(DHANYA_MSG_DEVICE_CHOOSER_REPLY, W,
                   DhanyaDeviceChooserReply{aRequest, aAction, aOption});
    };
    auto load = [&](const std::string& aApi) {
      // Through another page, so that a new fragment is a new document.
      c.SendStr(DHANYA_MSG_LOAD_URI, W, "about:blank");
      c.WaitFor([&] { return Contains(c.View(W).url, "about:blank"); }, 10, "blank page");
      c.SendStr(DHANYA_MSG_LOAD_URI, W, pages.Url("/devices.html") + "#" + aApi);
      c.WaitFor([&] { return c.View(W).title == "devices-ready"; }, 20, "devices page");
    };
    // Loads the page and clicks until a chooser shows. Chromium drops early input,
    // and a click after that can be refused without a chooser: then load the page
    // again, so that no old error is left in the title. Null if none shows.
    auto open = [&](const std::string& aApi) -> Chooser* {
      load(aApi);
      size_t before = c.mChoosers.size();
      for (int i = 0; i < 6; ++i) {
        c.Click(W, 100, 100);
        if (c.WaitFor(
                [&] {
                  return c.mChoosers.size() > before ||
                         c.View(W).title.rfind("err:", 0) == 0;
                },
                5, "device chooser")) {
          if (c.mChoosers.size() > before) break;
          Say("    %s: refused without a chooser, again", aApi.c_str());
          load(aApi);
        }
      }
      return c.mChoosers.size() > before ? &c.mChoosers.back() : nullptr;
    };
    for (const Api& api : apis) {
      Chooser* dc = open(api.name);
      if (!Check(dc != nullptr, "%s: the page's request shows a chooser (title \"%s\")",
                 api.name, c.View(W).title.c_str())) {
        continue;
      }
      uint32_t request = dc->m.requestId;
      Check(dc->viewId == W && dc->m.kind == api.kind, "  ... of its kind (%u)", dc->m.kind);
      Check(Contains(dc->origin, "http://127.0.0.1:"), "  ... with its origin (%s)",
            dc->origin.c_str());
      c.WaitFor([&] { return !c.mChoosers.back().options.empty(); }, 2, "a device");
      auto options = c.mChoosers.back().options;
      for (auto& o : options) Say("    %s option %u: %s", api.name, o.first, o.second.c_str());
      // Serial ports exist without Bluetooth, so its adapter may be off.
      if (!options.empty() && api.kind != DHANYA_DC_KIND_SERIAL) {
        Check(!(c.mChoosers.back().m.state & DHANYA_DC_STATE_ADAPTER_OFF),
              "  devices are listed, so the adapter is not reported off");
      }

      // An id that doesn't exist must not grant a neighbour.
      std::string error = std::string("err:") + api.name + ":NotFoundError";
      reply(request, DHANYA_DC_REPLY_SELECT, 0xFFFFFF);
      CHECK_AFTER(c.WaitFor([&] { return c.View(W).title == error; }, 5, "rejection"),
                  "  selecting an unknown device rejects (\"%s\")", c.View(W).title.c_str());

      dc = open(api.name);
      if (!Check(dc != nullptr, "  the chooser shows again")) continue;
      reply(dc->m.requestId, DHANYA_DC_REPLY_CANCEL, 0);
      CHECK_AFTER(c.WaitFor([&] { return c.View(W).title == error; }, 5, "cancel"),
                  "  cancel rejects (\"%s\")", c.View(W).title.c_str());

      // Bluetooth pairing depends on what is nearby: not selected here.
      if (options.empty() || api.kind == DHANYA_DC_KIND_BLUETOOTH) {
        Say("  %s: nothing selected here", api.name);
        continue;
      }
      dc = open(api.name);
      if (!Check(dc != nullptr, "  the chooser shows a third time")) continue;
      c.WaitFor([&] { return !c.mChoosers.back().options.empty(); }, 5, "a device");
      if (c.mChoosers.back().options.empty()) continue;
      reply(c.mChoosers.back().m.requestId, DHANYA_DC_REPLY_SELECT,
            c.mChoosers.back().options.begin()->first);
      std::string ok = std::string("ok:") + api.name + ":";
      CHECK_AFTER(c.WaitFor([&] { return c.View(W).title.rfind(ok, 0) == 0; }, 5, "grant"),
                  "  selecting \"%s\" resolves (\"%s\")",
                  c.mChoosers.back().options.begin()->second.c_str(),
                  c.View(W).title.c_str());
    }
    // Navigating away drops the chooser.
    if (Chooser* dc = open("usb")) {
      (void)dc;
      c.SendStr(DHANYA_MSG_LOAD_URI, W, pages.Url("/target.html"));
      CHECK_AFTER(c.WaitFor([&] { return c.mChoosers.back().closed; }, 10, "chooser closed"),
                  "navigating sends DeviceChooserClose");
    }
    c.Send(DHANYA_MSG_CLOSE_VIEW, W);
    c.Drain(0.3);
  }

  // 8. New windows: window.open keeps its opener.
  int framesBefore = c.View(V).frames[0];
  c.SendStr(DHANYA_MSG_LOAD_URI, V, pages.Url("/opener.html"));
  // Input before the page's first frame is dropped by Chromium.
  c.WaitFor([&] {
    return c.View(V).title == "opener" && !c.View(V).loading &&
           c.View(V).frames[0] > framesBefore;
  }, 30, "opener page painted");
  c.mNewWindows.clear();
  // Chromium holds input until the new page's first contentful paint, which
  // can trail the first frame; retry the click a few times.
  bool requested = false;
  for (int attempt = 0; attempt < 5 && !requested; ++attempt) {
    c.Click(V, 100, 100);
    requested = c.WaitFor([&] { return !c.mNewWindows.empty(); }, 2, "NewWindowRequest");
  }
  Check(requested, "window.open sends NewWindowRequest");
  if (!c.mNewWindows.empty()) {
    NewWindow nw = c.mNewWindows.back();
    Check(nw.gesture && nw.opener == V, "request has the opener and a user gesture");
    const uint32_t P = 7;
    c.SendStruct(DHANYA_MSG_NEW_WINDOW_REPLY, V, DhanyaNewWindowReply{nw.requestId, 1, P});
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).created; }, 10, "adopted view"),
          "adopted window becomes view %u", P);
    c.SendStruct(DHANYA_MSG_SET_SIZE, P, DhanyaSetSize{640, 480, 1.0});
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).title == "child-of-opener"; }, 10,
                    "child title"),
          "opener scripted the adopted window (title \"%s\")", c.View(P).title.c_str());
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).frames[0] > 0; }, 10, "adopted frames"),
          "adopted window paints");
    c.Send(DHANYA_MSG_CLOSE_VIEW, P);

    // Deny closes it again.
    c.mNewWindows.clear();
    c.Click(V, 100, 100);
    if (c.WaitFor([&] { return !c.mNewWindows.empty(); }, 10, "second request")) {
      c.SendStruct(DHANYA_MSG_NEW_WINDOW_REPLY, V,
                   DhanyaNewWindowReply{c.mNewWindows.back().requestId, 0, 0});
      c.Drain(1.0);
      Check(!c.View(8).created, "denied window is not created");
    }
  }

  // 9. Containers and private browsing.
  if (!offline) {
    c.CreateView(2, "https://example.com/", 800, 600, 1.0, 5, 0, useShared);
    c.CreateView(3, "https://example.com/", 800, 600, 1.0, 0, DHANYA_CONTEXT_PRIVATE,
                 useShared);
    CHECK_AFTER(c.WaitFor([&] {
            return c.View(2).title == "Example Domain" && c.View(3).title == "Example Domain";
          }, 60, "container views"),
          "container (ctx 5) and private views load");
    struct stat st;
    Check(stat((root + "/ctx-5").c_str(), &st) == 0 && S_ISDIR(st.st_mode),
          "container data in %s/ctx-5", root.c_str());
    c.Send(DHANYA_MSG_CLOSE_VIEW, 2);
    c.Send(DHANYA_MSG_CLOSE_VIEW, 3);
  }

  // 9a. No DRM unless Gecko allows it (HELLO here doesn't): Widevine is
  // refused in every kind of context and reported once, ClearKey works.
  {
    const struct { uint32_t view, ctx, flags; const char* what; } kinds[] = {
        {20, 0, 0, "default"},
        {21, 6, 0, "container"},
        {22, 0, DHANYA_CONTEXT_PRIVATE, "private"},
    };
    for (auto& k : kinds) {
      size_t before = c.mEmeBlocked.size();
      c.CreateView(k.view, pages.Url("/eme.html"), 400, 300, 1.0, k.ctx, k.flags, false);
      CHECK_AFTER(c.WaitFor([&] { return Contains(c.View(k.view).title, "eme:"); }, 30, "eme page"),
                  "EME answers in a %s view (title \"%s\")", k.what,
                  c.View(k.view).title.c_str());
      Check(c.View(k.view).title == "eme:yes,NotSupportedError,NotSupportedError:true",
            "  ... ClearKey yes, Widevine no");
      c.Drain(0.5);
      Check(c.mEmeBlocked.size() == before + 1 &&
                c.mEmeBlocked.back() == "com.widevine.alpha main " + pages.Url("/eme.html"),
            "  ... one EmeBlocked (%zu)", c.mEmeBlocked.size() - before);
      c.Send(DHANYA_MSG_CLOSE_VIEW, k.view);
    }
  }

  // 9c. The media session reaches Gecko and its actions reach the page.
  if (!(c.mCaps & DHANYA_CAP_MEDIA_SESSION)) {
    Say("SKIP media session: this CEF has no cef-media-session.diff");
  } else {
    const uint32_t M = 30;
    auto action = [&](uint32_t a, double value = 0) {
      DhanyaMediaAction ma{a, value};
      c.Send(DHANYA_MSG_MEDIA_ACTION, M,
             [&](DhanyaWriter& w) { dhanya_write_struct(&w, &ma); });
    };
    ViewState& v = c.View(M);
    c.CreateView(M, pages.Url("/media.html"), 400, 300, 1.0, 0, 0, false);
    c.WaitFor([&] { return v.title == "media-ready" && v.frames[0] > 0; }, 30, "media page");
    Check(!(v.media.flags & DHANYA_MEDIA_CONTROLLABLE), "nothing to control before playing");
    c.Click(M, 100, 100);
    CHECK_AFTER(c.WaitFor([&] {
      return (v.media.flags & (DHANYA_MEDIA_CONTROLLABLE | DHANYA_MEDIA_PLAYING)) ==
             (DHANYA_MEDIA_CONTROLLABLE | DHANYA_MEDIA_PLAYING);
    }, 15, "playing session"), "playing media can be controlled (title \"%s\")", v.title.c_str());
    c.WaitFor([&] { return v.mediaTitle == "Tone" && (v.media.flags & DHANYA_MEDIA_HAS_POSITION); },
              5, "metadata");
    Check(v.mediaTitle == "Tone" && v.mediaArtist == "Dhyana" && v.mediaAlbum == "Tests",
          "its metadata (\"%s\", \"%s\")", v.mediaTitle.c_str(), v.mediaArtist.c_str());
    Check((v.media.flags & DHANYA_MEDIA_HAS_POSITION) && v.media.duration > 29 &&
              v.media.duration < 31,
          "its duration (%.1f s)", v.media.duration);
    Check(v.media.actions & (1u << DHANYA_MEDIA_NEXT_TRACK), "next track is supported");
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHANYA_LAYER_ARTWORK] > 0; }, 10, "artwork"),
                "its artwork, decoded (%dx%d)", v.shm[DHANYA_LAYER_ARTWORK].w,
                v.shm[DHANYA_LAYER_ARTWORK].h);
    CHECK_AFTER(c.WaitFor([&] { return v.audible == 1; }, 10, "audible"), "it is audible");
    action(DHANYA_MEDIA_NEXT_TRACK);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "next"; }, 5, "next"), "next track");
    action(DHANYA_MEDIA_SEEK_TO, 20);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "seek:20"; }, 5, "seek"), "seek to 20 s");
    action(DHANYA_MEDIA_PAUSE);
    CHECK_AFTER(c.WaitFor([&] {
      return v.title == "paused" && !(v.media.flags & DHANYA_MEDIA_PLAYING);
    }, 5, "paused"), "pause");
    CHECK_AFTER(c.WaitFor([&] { return v.audible == 0; }, 10, "silent"), "  ... and silent");
    action(DHANYA_MEDIA_PLAY);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "playing"; }, 5, "playing"), "play again");
    c.SendStr(DHANYA_MSG_LOAD_URI, M, pages.Url("/target.html"));
    CHECK_AFTER(c.WaitFor([&] { return !(v.media.flags & DHANYA_MEDIA_CONTROLLABLE); }, 10,
                          "session end"),
                "leaving the page ends the session");
    c.Send(DHANYA_MSG_CLOSE_VIEW, M);
  }

  // 9d. Picture-in-picture: the video's frames, sized to Gecko's window.
  if (!(c.mCaps & DHANYA_CAP_PIP)) {
    Say("SKIP picture-in-picture: this CEF has no cef-osr-picture-in-picture.diff");
  } else {
    const uint32_t P = 31;
    ViewState& v = c.View(P);
    auto command = [&](uint32_t id) {
      DhanyaPipCommand pc{id};
      c.Send(DHANYA_MSG_PIP_COMMAND, P,
             [&](DhanyaWriter& w) { dhanya_write_struct(&w, &pc); });
    };
    c.CreateView(P, pages.Url("/pip.html"), 400, 300, 1.0, 0, 0, false);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "pip-ready" && v.frames[0] > 0; }, 30, "video"),
                "a playing video");
    DhanyaPipEnter pe{100, 90};
    c.Send(DHANYA_MSG_PIP_ENTER, P, [&](DhanyaWriter& w) { dhanya_write_struct(&w, &pe); });
    CHECK_AFTER(c.WaitFor([&] { return v.pip.active && v.title == "pip-in"; }, 10, "pip"),
                "the video at a point enters picture-in-picture");
    DhanyaPipSize ps{320, 320};
    c.Send(DHANYA_MSG_PIP_SIZE, P, [&](DhanyaWriter& w) { dhanya_write_struct(&w, &ps); });
    CHECK_AFTER(c.WaitFor([&] { return v.shm[DHANYA_LAYER_PIP].w == 320; }, 10, "pip size"),
                "frames fit the window (%dx%d)", v.shm[DHANYA_LAYER_PIP].w,
                v.shm[DHANYA_LAYER_PIP].h);
    Check(v.shm[DHANYA_LAYER_PIP].h == 180, "  ... in the video's shape");
    int before = v.frames[DHANYA_LAYER_PIP];
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHANYA_LAYER_PIP] > before + 5; }, 5, "pip frames"),
                "  ... and keep coming (%d)", v.frames[DHANYA_LAYER_PIP]);
    // A hidden tab goes on playing in the window.
    c.Send(DHANYA_MSG_SET_ACTIVE, P, [&](DhanyaWriter& w) {
      DhanyaBool off{0};
      dhanya_write_struct(&w, &off);
    });
    c.Drain(0.5);
    before = v.frames[DHANYA_LAYER_PIP];
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHANYA_LAYER_PIP] > before + 5; }, 5,
                          "pip frames, tab hidden"),
                "  ... also while its tab is hidden");
    command(DHANYA_PIP_TOGGLE_PLAYBACK);
    CHECK_AFTER(c.WaitFor([&] { return v.pip.active && !v.pip.playing; }, 5, "pip pause"), "pause");
    command(DHANYA_PIP_CLOSE);
    CHECK_AFTER(c.WaitFor([&] { return !v.pip.active && v.title == "pip-out"; }, 10, "pip end"),
                "the video goes back into the page");
    c.Send(DHANYA_MSG_CLOSE_VIEW, P);
  }

  // 9e. Codecs, with --media=<Firefox source>/dom/media/test.
  if (!mediaDir.empty()) checkCodecs();

  // 9b. A private context keeps cookies while used, and starts empty again
  // once its last view is gone.
  {
    c.CreateView(4, pages.Url("/cookie.html"), 400, 300, 1.0, 0, DHANYA_CONTEXT_PRIVATE,
                 false);
    CHECK_AFTER(c.WaitFor([&] { return c.View(4).title == "cookie:"; }, 30, "cookie page"),
                "private view starts without cookies (title \"%s\")",
                c.View(4).title.c_str());
    c.Send(DHANYA_MSG_RELOAD, 4, [&](DhanyaWriter& w) {
      DhanyaReload rl{0};
      dhanya_write_struct(&w, &rl);
    });
    CHECK_AFTER(c.WaitFor([&] { return c.View(4).title == "cookie:p=1"; }, 30, "cookie kept"),
                "private view keeps its cookie across a reload (title \"%s\")",
                c.View(4).title.c_str());
    c.Send(DHANYA_MSG_CLOSE_VIEW, 4);
    c.Drain(0.5);
    c.CreateView(5, pages.Url("/cookie.html"), 400, 300, 1.0, 0, DHANYA_CONTEXT_PRIVATE,
                 false);
    CHECK_AFTER(c.WaitFor([&] { return Contains(c.View(5).title, "cookie:"); }, 30,
                          "second private view"),
                "a new private session has no cookies (title \"%s\")",
                c.View(5).title.c_str());
    Check(c.View(5).title == "cookie:", "  ... and the title is exactly \"cookie:\"");
    c.Send(DHANYA_MSG_CLOSE_VIEW, 5);
  }

  // 10. Backpressure: stop acking while the page animates.
  c.SendStr(DHANYA_MSG_LOAD_URI, V, pages.Url("/animated.html"));
  c.WaitFor([&] { return c.View(V).title == "animated" && !c.View(V).loading; }, 30,
            "animated page");
  c.Drain(0.5);
  c.mAutoAck = false;
  c.mHeldAcks.clear();
  int before = c.View(V).frames[0];
  c.Drain(1.5);
  int sent = c.View(V).frames[0] - before;
  int limit = useShared ? int(DHANYA_DMABUF_RING) : 2;
  Check(sent >= 1 && sent <= limit, "no ack: host sent %d frame(s), at most %d", sent, limit);
  // Other views, such as devtools, may have frames waiting too.
  auto held = std::find_if(c.mHeldAcks.begin(), c.mHeldAcks.end(),
                           [&](const PendingAck& a) { return a.viewId == V; });
  if (held != c.mHeldAcks.end()) {
    before = c.View(V).frames[0];
    c.Ack(*held);
    c.mHeldAcks.erase(held);
    CHECK_AFTER(c.WaitFor([&] { return c.View(V).frames[0] > before; }, 3, "frame after ack"),
          "an ack releases the held frame");
  }
  c.mAutoAck = true;
  for (const PendingAck& a : c.mHeldAcks) c.Ack(a);
  c.mHeldAcks.clear();
  c.Drain(0.5);

  // 11. The renderer: sandboxed, and its death is reported.
  {
    std::vector<pid_t> renderers = FindDescendants(c.Pid(), "--type=renderer");
    Check(!renderers.empty(), "found %zu renderer process(es)", renderers.size());
    if (!renderers.empty()) {
      std::string seccomp = StatusField(renderers[0], "Seccomp");
      std::string nnp = StatusField(renderers[0], "NoNewPrivs");
      Check(seccomp == "2", "renderer %d runs under seccomp-bpf (Seccomp: %s, "
            "NoNewPrivs: %s)", renderers[0], seccomp.c_str(), nnp.c_str());
      char a[64] = {0}, b[64] = {0};
      readlink(("/proc/" + std::to_string(c.Pid()) + "/ns/pid").c_str(), a, 63);
      readlink(("/proc/" + std::to_string(renderers[0]) + "/ns/pid").c_str(), b, 63);
      Check(strcmp(a, b) != 0, "renderer has its own PID namespace (%s vs %s)", b, a);
      for (pid_t p : renderers) kill(p, SIGKILL);
      CHECK_AFTER(c.WaitFor([&] { return c.View(V).rendererGone >= 0; }, 10, "RendererGone"),
            "killing the renderer sends RendererGone (status %d)", c.View(V).rendererGone);
      Check(c.View(V).rendererGone == DHANYA_RENDERER_KILLED ||
                c.View(V).rendererGone == DHANYA_RENDERER_CRASHED,
            "status is killed/crashed");
      c.View(V).title.clear();
      c.Send(DHANYA_MSG_RELOAD, V, [&](DhanyaWriter& w) {
        DhanyaReload rl{0};
        dhanya_write_struct(&w, &rl);
      });
      CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "animated"; }, 30, "reload"),
            "Reload brings the page back after the crash");
    }
  }

  // 11b. Passwords and autofill.
  TestAutofill(c, pages);

  // 12. Shutdown.
  {
    c.Send(DHANYA_MSG_SHUTDOWN, 0);
    double elapsed = 0;
    int code = WaitExit(c.Pid(), 5, &elapsed);
    Check(code == 0, "Shutdown: host exited with %d after %.0f ms", code, elapsed * 1000);
    if (code < 0) kill(c.Pid(), SIGKILL);
    c.CloseSocket();
  }

  // 12b. A language without a dictionary: none is wanted, so none is fetched.
  {
    Client c3;
    std::string root3 = root + "-de";
    if (c3.Spawn(host, root3, ozone, "de")) {
      c3.Send(DHANYA_MSG_HELLO, 0, [&](DhanyaWriter& w) {
        dhanya_write_struct(&w, &hello);
        dhanya_write_cstr(&w, "spelling-test");
      });
      c3.WaitFor([&] { return c3.mHello; }, 30, "HelloReply (3)");
      c3.CreateView(1, DataUrl("<title>de</title>"), 400, 300, 1, 0, 0, false);
      c3.WaitFor([&] { return c3.View(1).title == "de"; }, 30, "German page");
      c3.Drain(1.0);
      std::string opened = OpenDictionary(c3.Pid());
      c3.Send(DHANYA_MSG_SHUTDOWN, 0);
      double elapsed = 0;
      if (WaitExit(c3.Pid(), 8, &elapsed) < 0) kill(c3.Pid(), SIGKILL);
      c3.CloseSocket();
      std::string prefs = ReadFile(root3 + "/ctx-0/Preferences");
      if (prefs.empty()) prefs = ReadFile(root3 + "/Default/Preferences");
      Check(!prefs.empty() && !Contains(prefs, "\"dictionaries\":[\""),
            "no dictionary is wanted for German");
      Check(opened.empty(), "and English isn't used for it (%s)", opened.c_str());
    }
  }
  // 12c. Trackers, in a host of their own.
  TestTrackers(host, root + "-trackers", ozone);

  // 13. EOF: Gecko going away takes the host with it.
  {
    Client c2;
    std::string root2 = root + "-eof";
    if (c2.Spawn(host, root2, ozone)) {
      c2.Send(DHANYA_MSG_HELLO, 0, [&](DhanyaWriter& w) {
        dhanya_write_struct(&w, &hello);
        dhanya_write_cstr(&w, "eof-test");
      });
      c2.WaitFor([&] { return c2.mHello; }, 30, "HelloReply (2)");
      c2.CreateView(1, DataUrl("<title>eof</title>"), 400, 300, 1, 0, 0, false);
      c2.WaitFor([&] { return c2.View(1).title == "eof"; }, 30, "eof page");
      std::vector<pid_t> helpers = FindDescendants(c2.Pid(), "dhanya-cef-helper");
      c2.CloseSocket();
      double elapsed = 0;
      int code = WaitExit(c2.Pid(), 8, &elapsed);
      Check(code == 0, "EOF: host exited with %d after %.0f ms", code, elapsed * 1000);
      if (code < 0) kill(c2.Pid(), SIGKILL);
      size_t alive = 0;
      for (int tries = 0; tries < 20; ++tries) {
        alive = 0;
        for (pid_t p : helpers) alive += kill(p, 0) == 0;
        if (!alive) break;
        usleep(100000);
      }
      Check(!helpers.empty() && alive == 0,
            "all %zu helper processes are gone after the host exits", helpers.size());
    }
  }

  printf("\n%d/%d checks passed\n", gChecks - gFailures, gChecks);
  return gFailures ? 1 : 0;
}
