/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// dhyana-cef-host-test: drives dhyana-cef-host over its socket the way
// Gecko does, without Gecko. Spawns the host, loads pages, dumps frames to
// PNG, sends input and checks the events that come back.
//
//   dhyana-cef-host-test --host=<dist/bin/engines/blink/dhyana-cef-host>
//                        [--out=<dir>] [--shared] [--fences] [--offline] [--verbose]
//
// Exit code 0 when every check passed. Only uses DhyanaHostIpc.h, like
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
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "../DhyanaHostAccessibility.h"
#include "../DhyanaHostIpc.h"
#include "../GpuGuard.h"
#include "../TrackerVerdicts.h"
#include "TestExtension.h"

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
#define DHYANA_DMA_BUF_SYNC_READ 1ull
#define DHYANA_DMA_BUF_SYNC_START 0ull
#define DHYANA_DMA_BUF_SYNC_END 4ull
#define DHYANA_DMA_BUF_IOCTL_SYNC _IOW('b', 0, struct DmaBufSync)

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
  size_t urls = 0;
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
  DhyanaMediaSession media{};
  std::string mediaTitle, mediaArtist, mediaAlbum, mediaArtwork;
  DhyanaPipState pip{};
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
  DhyanaDeviceChooserShow m = {};
  std::string origin;
  std::map<uint32_t, std::string> options;  // id -> name
  bool closed = false;
};

struct ContextMenu {
  uint32_t viewId;
  DhyanaContextMenu m;
  std::string linkUrl, titleText, srcUrl, pageUrl, frameUrl, selection, misspelled;
  std::vector<std::string> suggestions;
};

struct AutofillEvent {
  uint32_t viewId;
  DhyanaAutofillEvent e;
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
  DhyanaFrameAck ack;
};

// Reads one stream (DhyanaHostAccessibility.h) into the view's nodes.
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
      case DHYANA_AX_TREE: {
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
      case DHYANA_AX_NODES: {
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
            if (key < DHYANA_AX_FIRST_STRING) {
              i32();
            } else if (key < DHYANA_AX_FIRST_FLOAT) {
              std::string v = str();
              if (key == DHYANA_AX_NAME) n.name = v;
              if (key == DHYANA_AX_VALUE) n.value = v;
            } else if (key < DHYANA_AX_FIRST_LIST) {
              i32();
            } else {
              ints();
            }
          }
          aView.ax[{tree, id}] = n;
        }
        break;
      }
      case DHYANA_AX_LOCATION: {
        uint32_t tree = u32();
        int32_t id = i32();
        AxTestNode unknown;
        auto it = aView.ax.find({tree, id});
        bounds(it == aView.ax.end() ? unknown : it->second);
        break;
      }
      case DHYANA_AX_EVENT:
        u32(), u8(), i32();
        break;
      case DHYANA_AX_SCROLL:
        i32(), i32();
        break;
      case DHYANA_AX_SCROLL_OFFSET:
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
      std::string a1 = std::string(DHYANA_SWITCH_IPC_FD) + std::to_string(fd);
      std::string a2 = std::string(DHYANA_SWITCH_ROOT_CACHE) + aRoot;
      std::string a3 = std::string(DHYANA_SWITCH_OZONE) + aOzone;
      std::string a4 = std::string(DHYANA_SWITCH_LOCALE) + aLocale;
      const char* node = getenv("DHYANA_CEF_RENDER_NODE");
      std::string a5 =
          std::string(DHYANA_SWITCH_RENDER_NODE) + (node ? node : "");
      execl(aHost.c_str(), aHost.c_str(), a1.c_str(), a2.c_str(), a3.c_str(),
            a4.c_str(), a5.c_str(), (char*)nullptr);
      perror("exec dhyana-cef-host");
      _exit(127);
    }
    close(sv[1]);
    mSock = sv[0];
    return mPid > 0;
  }

  pid_t Pid() const { return mPid; }

  void Send(uint32_t aType, uint32_t aViewId,
            const std::function<void(DhyanaWriter&)>& aBody = nullptr) {
    uint8_t buf[DHYANA_MAX_MESSAGE];
    DhyanaWriter w;
    dhyana_writer_init(&w, buf, sizeof buf, aType, aViewId);
    if (aBody) aBody(w);
    uint32_t len = dhyana_writer_finish(&w, ++mSeq);
    if (!len || dhyana_ipc_send(mSock, buf, len, nullptr, 0, 0) != 0) {
      Say("send %#x failed: %s", aType, strerror(errno));
    }
  }

  template <typename T>
  void SendStruct(uint32_t aType, uint32_t aViewId, const T& aBody) {
    Send(aType, aViewId, [&](DhyanaWriter& w) { dhyana_write_struct(&w, &aBody); });
  }

  void SendStr(uint32_t aType, uint32_t aViewId, const std::string& aStr) {
    Send(aType, aViewId,
         [&](DhyanaWriter& w) { dhyana_write_str(&w, aStr.data(), uint32_t(aStr.size())); });
  }

  void CreateView(uint32_t aId, const std::string& aUrl, double aW, double aH,
                  double aDpr, uint32_t aCtx, uint32_t aFlags, bool aShared,
                  int64_t aViewFlags = -1) {
    DhyanaCreateView cv{};
    cv.cssWidth = aW;
    cv.cssHeight = aH;
    cv.devicePixelRatio = aDpr;
    cv.contextId = aCtx;
    cv.contextFlags = aFlags;
    cv.wantsShared = aShared;
    cv.backgroundRGBA = 0xFFFFFFFF;
    cv.frameRate = 60;
    Send(DHYANA_MSG_CREATE_VIEW, aId, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &cv);
      dhyana_write_str(&w, aUrl.data(), uint32_t(aUrl.size()));
      if (aViewFlags >= 0) {
        uint32_t f = uint32_t(aViewFlags);
        dhyana_write_struct(&w, &f);
      }
    });
  }

  void Mouse(uint32_t aView, uint32_t aType, double x, double y, int aButton,
             int aClicks = 1) {
    DhyanaMouse m{x, y, aType, aButton, 0, aClicks};
    SendStruct(DHYANA_MSG_MOUSE, aView, m);
  }

  void Click(uint32_t aView, double x, double y) {
    Mouse(aView, DHYANA_MOUSE_MOVE, x, y, DHYANA_BUTTON_NONE, 0);
    Mouse(aView, DHYANA_MOUSE_DOWN, x, y, DHYANA_BUTTON_LEFT);
    Mouse(aView, DHYANA_MOUSE_UP, x, y, DHYANA_BUTTON_LEFT);
  }

  void RightClick(uint32_t aView, double x, double y) {
    Mouse(aView, DHYANA_MOUSE_MOVE, x, y, DHYANA_BUTTON_NONE, 0);
    Mouse(aView, DHYANA_MOUSE_DOWN, x, y, DHYANA_BUTTON_RIGHT);
    Mouse(aView, DHYANA_MOUSE_UP, x, y, DHYANA_BUTTON_RIGHT);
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
    DhyanaContextMenuCommand cmd{aRequestId, aCommand};
    Send(DHYANA_MSG_CONTEXT_MENU_COMMAND, aView, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &cmd);
      dhyana_write_str(&w, aArg.data(), uint32_t(aArg.size()));
    });
  }

  void Key(uint32_t aView, uint32_t aType, const std::string& aKey,
           const std::string& aCode, uint32_t aKeyCode, const std::string& aText,
           uint32_t aModifiers = 0) {
    DhyanaKey k{aType, aKeyCode, aModifiers, 0};
    Send(DHYANA_MSG_KEY, aView, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &k);
      dhyana_write_str(&w, aKey.data(), uint32_t(aKey.size()));
      dhyana_write_str(&w, aCode.data(), uint32_t(aCode.size()));
      dhyana_write_str(&w, aText.data(), uint32_t(aText.size()));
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
      Key(aView, DHYANA_KEY_DOWN, s, code, kc, s);
      Key(aView, DHYANA_KEY_UP, s, code, kc, "");
    }
  }

  void Press(uint32_t aView, const std::string& aKey, uint32_t aKeyCode,
             uint32_t aModifiers = 0) {
    Key(aView, DHYANA_KEY_DOWN, aKey, aKey, aKeyCode, "", aModifiers);
    Key(aView, DHYANA_KEY_UP, aKey, aKey, aKeyCode, "", aModifiers);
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

  // Until the view shows what it was told to load. The page before
  // can still send its title until then.
  void WaitForPage(uint32_t aView, const std::string& aUrl) {
    size_t seen = View(aView).urls;
    WaitFor([&] { return View(aView).urls != seen; }, 20, aUrl.c_str());
    View(aView).title.clear();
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
  // Stand-ins (HOST_PROTOCOL.md), by a part of the URL.
  std::map<std::string, std::string> mStandIns;
  struct NavigationCheck {
    uint32_t value;
    std::string source, url;
  };
  std::vector<NavigationCheck> mNavigationChecks;

  size_t TrackerChecks(const char* aPart) const {
    size_t n = 0;
    for (const std::string& s : mTrackerChecks) n += s.find(aPart) != s.npos;
    return n;
  }

  void SendPrivacy(uint32_t aType, uint32_t aId, uint32_t aValue,
                   const std::string& aText = "") {
    DhyanaPrivacy body{aId, aValue};
    Send(aType, 0, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &body);
      dhyana_write_str(&w, aText.data(), uint32_t(aText.size()));
    });
  }

  // UI_EVENT texts, whole, as "<view> <json>".
  std::vector<std::string> mUIEvents;
  std::optional<uint32_t> mClearDone;  // DHYANA_CLEAR_*
  std::map<uint32_t, std::string> mUIPieces;

  void SendUICommand(uint32_t aView, const std::string& aJson) {
    Send(DHYANA_MSG_UI_COMMAND, aView, [&](DhyanaWriter& w) {
      DhyanaUI head{0};
      dhyana_write_struct(&w, &head);
      dhyana_write_str(&w, aJson.data(), uint32_t(aJson.size()));
    });
  }
  // The last event of a view with all these parts, or "".
  std::string UIEvent(uint32_t aView, const std::vector<std::string>& aParts,
                      size_t aFrom = 0) const {
    std::string start = std::to_string(aView) + " ";
    for (size_t i = mUIEvents.size(); i > aFrom; --i) {
      const std::string& e = mUIEvents[i - 1];
      bool all = e.compare(0, start.size(), start) == 0;
      for (auto& part : aParts) all = all && e.find(part) != e.npos;
      if (all) return e;
    }
    return "";
  }
  std::string WaitUI(uint32_t aView, const std::vector<std::string>& aParts,
                     size_t aFrom = 0, double aTimeout = 30) {
    WaitFor([&] { return !UIEvent(aView, aParts, aFrom).empty(); }, aTimeout,
            aParts.back().c_str());
    return UIEvent(aView, aParts, aFrom);
  }

  const AutofillEvent* LastAutofill(uint32_t aView, uint32_t aKind) const {
    for (auto it = mAutofill.rbegin(); it != mAutofill.rend(); ++it) {
      if (it->viewId == aView && it->e.kind == aKind) return &*it;
    }
    return nullptr;
  }

  void AutofillCommand(uint32_t aView, const AutofillEvent& aTo,
                       const std::string& aJson) {
    Send(DHYANA_MSG_AUTOFILL_COMMAND, aView, [&](DhyanaWriter& w) {
      for (const std::string* s : {&aTo.frameId, &aTo.documentId, &aTo.origin, &aJson}) {
        dhyana_write_str(&w, s->data(), uint32_t(s->size()));
      }
    });
  }
  bool mHello = false;
  bool mShared = false;
  std::string mCefVersion;
  uint32_t mHostPid = 0;
  bool mEof = false;

  void Ack(const PendingAck& a) { SendStruct(DHYANA_MSG_FRAME_ACK, a.viewId, a.ack); }

  void CloseSocket() {
    close(mSock);
    mSock = -1;
  }

 private:
  bool Pump(int aTimeoutMs) {
    struct pollfd p = {mSock, POLLIN, 0};
    int r = poll(&p, 1, aTimeoutMs);
    if (r <= 0) return false;
    uint8_t buf[DHYANA_MAX_MESSAGE];
    int fds[DHYANA_MAX_FDS];
    unsigned nfds = 0;
    ssize_t n = dhyana_ipc_recv(mSock, buf, sizeof buf, fds, &nfds);
    if (n <= 0) {
      mEof = true;
      return false;
    }
    DhyanaReader rd;
    DhyanaMsgHeader h;
    if (!dhyana_reader_init(&rd, buf, uint32_t(n), &h)) {
      Check(false, "well-formed message from host (%zd bytes)", n);
      for (unsigned i = 0; i < nfds; ++i) close(fds[i]);
      return true;
    }
    Handle(h, rd, fds, nfds);
    return true;
  }

  static std::string Str(DhyanaReader& r) {
    const char* s;
    uint32_t n;
    dhyana_read_str(&r, &s, &n);
    return std::string(s, n);
  }

  void Handle(const DhyanaMsgHeader& h, DhyanaReader& r, int* fds,
              unsigned nfds) {
    ViewState& v = mViews[h.viewId];
    std::vector<int> fdv(fds, fds + nfds);
    auto closeFds = [&] {
      for (int fd : fdv) close(fd);
      fdv.clear();
    };
    switch (h.type) {
      case DHYANA_MSG_HELLO_REPLY: {
        DhyanaHelloReply hr;
        dhyana_read_struct(&r, &hr, sizeof hr);
        mCefVersion = Str(r);
        std::string chromium = Str(r);
        if (!r.error && r.len - r.pos >= 4) dhyana_read_bytes(&r, &mCaps, 4);
        mHello = true;
        mShared = hr.sharedTextureSupported;
        mHostPid = hr.hostPid;
        Say("HelloReply: protocol %u, CEF %s, Chromium %s, shared %u, pid %u",
            hr.protocolVersion, mCefVersion.c_str(), chromium.c_str(),
            hr.sharedTextureSupported, hr.hostPid);
        break;
      }
      case DHYANA_MSG_A11Y_UPDATE: {
        DhyanaA11yUpdate u;
        dhyana_read_struct(&r, &u, sizeof u);
        if (u.flags & DHYANA_A11Y_FIRST) v.axPending.clear();
        if (r.error) break;
        v.axPending.append(reinterpret_cast<const char*>(r.p) + r.pos,
                           r.len - r.pos);
        if (u.flags & DHYANA_A11Y_LAST) {
          ++v.axUpdates;
          if (!ReadAxStream(v.axPending, v)) v.axBroken = true;
        }
        break;
      }
      case DHYANA_MSG_CHECK_NAVIGATION: {
        DhyanaPrivacy p;
        dhyana_read_struct(&r, &p, sizeof p);
        std::string text = Str(r);
        size_t line = text.find('\n');
        if (!Check(!r.error && line != text.npos, "CHECK_NAVIGATION is well formed")) {
          break;
        }
        mNavigationChecks.push_back({p.value, text.substr(0, line), text.substr(line + 1)});
        // As Gecko would strip a parameter named "id", but not from /to/, so
        // that a redirect can have it.
        std::string url = text.substr(line + 1);
        size_t at = p.value & DHYANA_NAVIGATION_STRIP && url.find("/to/") == url.npos
                        ? url.find("id=1&")
                        : url.npos;
        SendPrivacy(DHYANA_MSG_NAVIGATION_VERDICT, p.requestId, 1,
                    at == url.npos ? "" : url.erase(at, 5));
        break;
      }
      case DHYANA_MSG_CHECK_TRACKER: {
        DhyanaPrivacy p;
        dhyana_read_struct(&r, &p, sizeof p);
        std::string text = Str(r);
        size_t line = text.find('\n');
        if (!Check(!r.error && line != text.npos, "CHECK_TRACKER is well formed")) {
          break;
        }
        std::string url = text.substr(line + 1);
        mTrackerChecks.push_back(text.substr(0, line) + " " + url);
        mTrackerValues.push_back(p.value);
        auto standIn = std::find_if(
            mStandIns.begin(), mStandIns.end(),
            [&](auto& s) { return url.find(s.first) != url.npos; });
        if (standIn != mStandIns.end()) {
          SendPrivacy(DHYANA_MSG_TRACKER_VERDICT, p.requestId, 2,
                      standIn->second);
        } else if (mAnswerTrackers) {
          SendPrivacy(DHYANA_MSG_TRACKER_VERDICT, p.requestId,
                      url.find("://tracker.") == url.npos);
        }
        break;
      }
      case DHYANA_MSG_VIEW_CREATED:
        v.created = true;
        if (gVerbose) Say("view %u created", h.viewId);
        break;
      case DHYANA_MSG_VIEW_CLOSED:
        v.closed = true;
        Say("view %u closed itself", h.viewId);
        break;
      case DHYANA_MSG_URL_CHANGED: {
        DhyanaUrlChanged u;
        dhyana_read_struct(&r, &u, sizeof u);
        v.url = Str(r);
        ++v.urls;
        v.lastSameDocument = u.isSameDocument;
        Say("view %u url%s %s", h.viewId, u.isSameDocument ? " (same doc)" : "",
            v.url.substr(0, 100).c_str());
        break;
      }
      case DHYANA_MSG_TITLE_CHANGED:
        v.title = Str(r);
        v.titles.push_back(v.title);
        Say("view %u title \"%s\"", h.viewId, v.title.c_str());
        break;
      case DHYANA_MSG_FAVICON_CHANGED: {
        DhyanaCount c;
        dhyana_read_struct(&r, &c, sizeof c);
        v.favicons.clear();
        for (uint32_t i = 0; i < c.count && !r.error; ++i) v.favicons.push_back(Str(r));
        break;
      }
      case DHYANA_MSG_LOADING_STATE: {
        DhyanaLoadingState s;
        dhyana_read_struct(&r, &s, sizeof s);
        v.loading = s.loading;
        v.canGoBack = s.canGoBack;
        v.canGoForward = s.canGoForward;
        if (gVerbose) Say("view %u loading %u back %u fwd %u", h.viewId, s.loading,
                          s.canGoBack, s.canGoForward);
        break;
      }
      case DHYANA_MSG_LOAD_PROGRESS: {
        DhyanaLoadProgress p;
        dhyana_read_struct(&r, &p, sizeof p);
        v.progress = p.progress;
        break;
      }
      case DHYANA_MSG_LOAD_ERROR: {
        DhyanaLoadError e;
        dhyana_read_struct(&r, &e, sizeof e);
        std::string url = Str(r), text = Str(r);
        ++v.loadErrors;
        Say("view %u load error %d %s %s", h.viewId, e.code, text.c_str(),
            url.substr(0, 100).c_str());
        break;
      }
      case DHYANA_MSG_HISTORY: {
        DhyanaHistory hs;
        dhyana_read_struct(&r, &hs, sizeof hs);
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
      case DHYANA_MSG_CURSOR:
        v.cursor = Str(r);
        if (gVerbose) Say("view %u cursor %s", h.viewId, v.cursor.c_str());
        break;
      case DHYANA_MSG_STATUS:
        v.status = Str(r);
        break;
      case DHYANA_MSG_CONTEXT_MENU: {
        ContextMenu cm{h.viewId, {}, {}, {}, {}, {}, {}, {}, {}, {}};
        dhyana_read_struct(&r, &cm.m, sizeof cm.m);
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
      case DHYANA_MSG_EME_BLOCKED: {
        DhyanaEmeBlocked eb;
        dhyana_read_struct(&r, &eb, sizeof eb);
        std::string system = Str(r), url = Str(r);
        Say("view %u EME blocked: %s", h.viewId, system.c_str());
        mEmeBlocked.push_back(system + (eb.isMainFrame ? " main " : " frame ") + url);
        break;
      }
      case DHYANA_MSG_AUDIO: {
        DhyanaBool b;
        dhyana_read_struct(&r, &b, sizeof b);
        v.audible = int(b.value);
        Say("view %u audible: %d", h.viewId, v.audible);
        break;
      }
      case DHYANA_MSG_MEDIA_SESSION: {
        dhyana_read_struct(&r, &v.media, sizeof v.media);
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
      case DHYANA_MSG_PIP_STATE:
        dhyana_read_struct(&r, &v.pip, sizeof v.pip);
        Say("view %u picture-in-picture: active %u playing %u %ux%u", h.viewId, v.pip.active,
            v.pip.playing, v.pip.videoWidth, v.pip.videoHeight);
        break;
      case DHYANA_MSG_CONTEXT_MENU_CLOSED: {
        DhyanaContextMenuClosed cc;
        dhyana_read_struct(&r, &cc, sizeof cc);
        Say("view %u context menu %u closed by the host", h.viewId, cc.requestId);
        mMenusClosed.push_back(cc.requestId);
        break;
      }
      case DHYANA_MSG_DEVICE_CHOOSER_SHOW: {
        Chooser dc;
        dc.viewId = h.viewId;
        dhyana_read_struct(&r, &dc.m, sizeof dc.m);
        dc.origin = Str(r);
        for (uint32_t i = 0; i < dc.m.optionCount && !r.error; ++i) {
          DhyanaDeviceOption o;
          dhyana_read_struct(&r, &o, sizeof o);
          dc.options[o.id] = Str(r);
        }
        if (r.error) Check(false, "well-formed DeviceChooserShow");
        Say("view %u device chooser %u kind %u for %s, %zu option(s)", h.viewId,
            dc.m.requestId, dc.m.kind, dc.origin.c_str(), dc.options.size());
        mChoosers.push_back(std::move(dc));
        break;
      }
      case DHYANA_MSG_DEVICE_CHOOSER_UPDATE: {
        DhyanaDeviceChooserUpdate u;
        dhyana_read_struct(&r, &u, sizeof u);
        std::string name;
        bool named = u.op == DHYANA_DC_UPDATE_ADD || u.op == DHYANA_DC_UPDATE_CHANGE;
        if (named) name = Str(r);
        if (r.error || mChoosers.empty() || mChoosers.back().m.requestId != u.requestId) {
          Check(false, "DeviceChooserUpdate is well-formed and for the open chooser");
          break;
        }
        Chooser& dc = mChoosers.back();
        if (named) dc.options[u.option.id] = name;
        if (u.op == DHYANA_DC_UPDATE_REMOVE) dc.options.erase(u.option.id);
        if (u.op == DHYANA_DC_UPDATE_STATE) dc.m.state = u.state;
        break;
      }
      case DHYANA_MSG_DEVICE_CHOOSER_CLOSE: {
        DhyanaDeviceChooserClose cl;
        dhyana_read_struct(&r, &cl, sizeof cl);
        for (Chooser& dc : mChoosers) {
          if (dc.m.requestId == cl.requestId) dc.closed = true;
        }
        break;
      }
      case DHYANA_MSG_AUTOFILL_EVENT: {
        AutofillEvent ev{h.viewId, {}, {}, {}, {}, {}, {}};
        dhyana_read_struct(&r, &ev.e, sizeof ev.e);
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
      case DHYANA_MSG_NEW_WINDOW_REQUEST: {
        DhyanaNewWindowRequest q;
        dhyana_read_struct(&r, &q, sizeof q);
        NewWindow nw{h.viewId, q.requestId, Str(r), Str(r), q.userGesture != 0};
        Say("view %u new window request %u: %s (%s, gesture %d)", h.viewId,
            q.requestId, nw.url.c_str(), nw.disposition.c_str(), nw.gesture);
        mNewWindows.push_back(nw);
        break;
      }
      case DHYANA_MSG_RENDERER_GONE: {
        DhyanaRendererGone g;
        dhyana_read_struct(&r, &g, sizeof g);
        v.rendererGone = int(g.status);
        Say("view %u renderer gone: status %u code %d", h.viewId, g.status,
            g.errorCode);
        break;
      }
      case DHYANA_MSG_FRAME_SHM_SETUP: {
        DhyanaFrameShmSetup s;
        dhyana_read_struct(&r, &s, sizeof s);
        if (s.layer > DHYANA_LAYER_ARTWORK || fdv.size() != 1) {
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
      case DHYANA_MSG_FRAME_SHM: {
        DhyanaFrameShm f;
        dhyana_read_struct(&r, &f, sizeof f);
        if (f.layer > DHYANA_LAYER_ARTWORK) break;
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
      case DHYANA_MSG_FRAME_DMABUF_SETUP: {
        DhyanaFrameDmabufSetup s;
        dhyana_read_struct(&r, &s, sizeof s);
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
      case DHYANA_MSG_FRAME_DMABUF: {
        DhyanaFrameDmabuf f;
        dhyana_read_struct(&r, &f, sizeof f);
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
          DmaBufSync sync{DHYANA_DMA_BUF_SYNC_START | DHYANA_DMA_BUF_SYNC_READ};
          ioctl(sl.fd, DHYANA_DMA_BUF_IOCTL_SYNC, &sync);
          const uint8_t* base = static_cast<const uint8_t*>(sl.map) + sl.offset;
          v.lastFrame.resize(size_t(sl.w) * sl.h * 4);
          for (int y = 0; y < sl.h; ++y) {
            memcpy(&v.lastFrame[size_t(y) * sl.w * 4], base + size_t(y) * sl.stride,
                   size_t(sl.w) * 4);
          }
          sync.flags = DHYANA_DMA_BUF_SYNC_END | DHYANA_DMA_BUF_SYNC_READ;
          ioctl(sl.fd, DHYANA_DMA_BUF_IOCTL_SYNC, &sync);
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
      case DHYANA_MSG_POPUP_SHOW:
        v.popupShown = true;
        ++v.popupShows;
        Say("view %u popup shown", h.viewId);
        break;
      case DHYANA_MSG_POPUP_HIDE:
        v.popupShown = false;
        Say("view %u popup hidden", h.viewId);
        break;
      case DHYANA_MSG_POPUP_RECT: {
        DhyanaRectF rc;
        dhyana_read_struct(&r, &rc, sizeof rc);
        Say("view %u popup rect %.0f,%.0f %.0fx%.0f", h.viewId, rc.x, rc.y,
            rc.width, rc.height);
        break;
      }
      case DHYANA_MSG_CLEAR_DATA_DONE: {
        DhyanaPrivacy done;
        dhyana_read_struct(&r, &done, sizeof done);
        mClearDone = done.value;
        break;
      }
      case DHYANA_MSG_UI_EVENT: {
        DhyanaUI head;
        dhyana_read_struct(&r, &head, sizeof head);
        std::string& text = mUIPieces[h.viewId];
        text += Str(r);
        if (head.flags & DHYANA_UI_MORE) break;
        if (gVerbose) Say("UI event, view %u: %.300s", h.viewId, text.c_str());
        mUIEvents.push_back(std::to_string(h.viewId) + " " + text);
        text.clear();
        break;
      }
      case DHYANA_MSG_IME_RANGE:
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
  void Set(const char* aPath, const std::string& aBody) {
    pthread_mutex_lock(&mLock);
    mPages[aPath] = aBody;
    pthread_mutex_unlock(&mLock);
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
      pthread_mutex_lock(&self->mLock);
      auto it = self->mPages.find(path.substr(0, path.find('?')));
      if (it == self->mPages.end()) it = self->mPages.find(path);
      std::string body = it == self->mPages.end() ? "not found" : it->second;
      pthread_mutex_unlock(&self->mLock);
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
  if (!(c.mCaps & DHYANA_CAP_AUTOFILL)) {
    Say("host has no autofill (CEF without the isolated world patch); skipped");
    return;
  }
  for (bool isPrivate : {false, true}) {
    const uint32_t V = isPrivate ? 41 : 40;
    const char* name = isPrivate ? "private" : "normal";
    c.CreateView(V, aPages.Url("/login.html"), 600, 400, 1.0, isPrivate ? 9 : 0,
                 isPrivate ? DHYANA_CONTEXT_PRIVATE : 0, false);
    bool got = c.WaitFor(
        [&] { return c.LastAutofill(V, DHYANA_AUTOFILL_FORMS) != nullptr; }, 20, "forms");
    Check(got, "autofill (%s): the form is reported", name);
    if (!got) return;
    c.WaitFor([&] { return c.View(V).title == "u= p= extra=0"; }, 10, "login page");
    Check(c.View(V).title == "u= p= extra=0",
          "autofill (%s): the page sees no trace of the script (\"%s\")", name,
          c.View(V).title.c_str());
    AutofillEvent forms = *c.LastAutofill(V, DHYANA_AUTOFILL_FORMS);
    std::string origin = aPages.Url("");
    Check(forms.origin == origin && forms.ancestors.empty(),
          "autofill (%s): origin %s, no ancestors", name, forms.origin.c_str());
    c.AutofillCommand(V, forms, R"({"op":"capture","on":true})");

    c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
    c.Drain(0.5);
    c.Click(V, 50, 25);
    c.Drain(0.3);
    c.Type(V, "bob");
    c.Click(V, 50, 75);
    c.Drain(0.3);
    c.Type(V, "zq9");
    c.WaitFor([&] { return Contains(c.View(V).title, "u=bob p=zq9"); }, 10, "typing");
    c.Drain(0.5);
    const AutofillEvent* focus = c.LastAutofill(V, DHYANA_AUTOFILL_FOCUS);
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
    const AutofillEvent* submit = c.LastAutofill(V, DHYANA_AUTOFILL_SUBMIT);
    if (isPrivate) {
      Check(!submit, "autofill (private): submitted values never reach Gecko");
    } else {
      Check(submit && Contains(submit->json, "made-up"),
            "autofill: submitted values are reported");
    }
    c.Send(DHYANA_MSG_CLOSE_VIEW, V);
  }
}

// Nothing until asked, then the tree, and actions.
void TestAccessibility(Client& c, PageServer& pages, uint32_t V, bool useShared) {
  const uint32_t X = 70;
  const double dpr = 2;
  c.CreateView(X, pages.Url("/a11y.html"), 600, 400, dpr, 0, 0, useShared);
  c.WaitFor([&] { return c.View(X).title == "a11y-ready" && !c.View(X).loading; }, 20,
            "a11y page");
  Check(c.mCaps & DHYANA_CAP_ACCESSIBILITY, "the host advertises accessibility");
  c.Drain(1.0);
  Check(c.View(X).axUpdates == 0 && c.View(V).axUpdates == 0,
        "no accessibility updates before A11Y_ENABLE");
  auto find = [&](const char* aName, uint8_t aRole) {
    for (const auto& [id, node] : c.View(X).ax) {
      if (node.name == aName && node.role == aRole) return id;
    }
    return std::pair<uint32_t, int32_t>{0, 0};
  };
  c.SendStruct(DHYANA_MSG_A11Y_ENABLE, X, DhyanaBool{1});
  CHECK_AFTER(c.WaitFor([&] { return find("Field", DHYANA_AX_ROLE_TEXT_FIELD).second; }, 15,
                        "a11y tree"),
              "A11Y_ENABLE brings the tree (%zu nodes)", c.View(X).ax.size());
  auto heading = find("Hello heading", DHYANA_AX_ROLE_HEADING);
  auto button = find("Press me", DHYANA_AX_ROLE_BUTTON);
  auto field = find("Field", DHYANA_AX_ROLE_TEXT_FIELD);
  auto far = find("Far away", DHYANA_AX_ROLE_STATIC_TEXT);
  Check(heading.second > 0 && button.second > 0 && far.second > 0,
        "heading, button and text are in it");
  AxTestNode h = c.View(X).ax[heading];
  Say("heading bounds at dpr 2: %g,%g %gx%g in %d", h.x, h.y, h.w, h.h, h.container);
  Check(h.x == 40 * dpr && h.y == 60 * dpr && h.w == 300 * dpr && h.h == 50 * dpr,
        "bounds are in device pixels");
  Check(c.View(V).axUpdates == 0, "the other view stays silent");

  auto act = [&](uint32_t aAction, std::pair<uint32_t, int32_t> aNode, int32_t aStart,
                 int32_t aEnd, const char* aText) {
    DhyanaA11yAction a{aAction, aNode.first, aNode.second, aStart, aNode.second, aEnd};
    c.Send(DHYANA_MSG_A11Y_ACTION, X, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &a);
      dhyana_write_cstr(&w, aText);
      dhyana_write_cstr(&w, aText);
    });
  };
  auto title = [&](const char* aTitle) {
    return c.WaitFor([&] { return c.View(X).title == aTitle; }, 10, aTitle);
  };
  c.SendStruct(DHYANA_MSG_SET_FOCUS, X, DhyanaBool{1});
  act(DHYANA_A11Y_DEFAULT_ACTION, button, 0, 0, "");
  CHECK_AFTER(title("pressed"), "the default action clicks the button");
  act(DHYANA_A11Y_SET_VALUE, field, 0, 0, "new value");
  CHECK_AFTER(title("input:new value"), "set value (title \"%s\")", c.View(X).title.c_str());
  act(DHYANA_A11Y_FOCUS, field, 0, 0, "");
  CHECK_AFTER(c.WaitFor([&] { return c.View(X).axFocus == field.second; }, 10, "a11y focus"),
              "focus reaches the tree");
  act(DHYANA_A11Y_SET_SELECTION, field, 1, 3, "new value");
  CHECK_AFTER(title("selected:1-3"), "set selection (title \"%s\")",
              c.View(X).title.c_str());
  act(DHYANA_A11Y_SCROLL_INTO_VIEW, far, 0, 0, "");
  CHECK_AFTER(title("a11y-scrolled"), "scroll into view");
  act(DHYANA_A11Y_DEFAULT_ACTION, {far.first, 999999}, 0, 0, "");  // no such node
  act(DHYANA_A11Y_DEFAULT_ACTION, button, 0, 0, "");
  CHECK_AFTER(title("pressed"), "an unknown node is skipped, the next action runs");

  c.SendStruct(DHYANA_MSG_A11Y_ENABLE, X, DhyanaBool{0});
  c.Drain(1.0);
  int before = c.View(X).axUpdates;
  c.SendStr(DHYANA_MSG_LOAD_URI, X, pages.Url("/menu.html"));
  title("menu-ready");
  c.Drain(1.0);
  Check(c.View(X).axUpdates == before, "silent again when turned off");
  c.SendStruct(DHYANA_MSG_A11Y_ENABLE, X, DhyanaBool{1});
  CHECK_AFTER(c.WaitFor([&] { return find("menu link", DHYANA_AX_ROLE_LINK).second; }, 15,
                        "tree again"),
              "and the whole tree comes again when turned on");
  Check(!c.View(X).axBroken, "every stream was well-formed");
  c.Send(DHYANA_MSG_CLOSE_VIEW, X);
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
  Check(dhyana::HostOfURL("https://u:p@a.test:8443/x?y@z:1") == "a.test" &&
            dhyana::HostOfURL("ws://[::1]:9/") == "[::1]" &&
            dhyana::HostOfURL("https://a.test") == "a.test" &&
            dhyana::HostOfURL("http://a.test?@b.test/") == "a.test" &&
            dhyana::HostOfURL("null").empty(),
        "trackers: the host of a URL");
  dhyana::TrackerVerdicts v;
  std::string log;
  auto then = [&](const dhyana::TrackerVerdict& aVerdict) {
    log += aVerdict.allow ? '+' : '-';
  };
  const dhyana::TrackerVerdict yes{true, nullptr}, no;
  uint32_t a = v.Check(false, "a", then);
  Check(a && !v.Check(false, "a", then) && log.empty(), "trackers: a URL is asked once");
  Check(v.Check(true, "a", then) > a, "trackers: private windows ask for themselves");
  Check(v.Answer(a, yes) && log == "++",
        "trackers: one answer for all who wait");
  Check(!v.Answer(a, no) && !v.Answer(999, yes) && log == "++",
        "trackers: unknown answers do nothing");
  Check(!v.Check(false, "a", then) && log == "+++", "trackers: the answer is kept");
  uint32_t b = v.Check(false, "b", then);
  Check(v.Fail(b) && log == "+++-" && v.Check(false, "b", then) > b,
        "trackers: no answer blocks, and isn't kept");
  uint32_t c = v.Check(false, "c", then);
  v.Forget();
  log.clear();
  uint32_t c2 = v.Check(false, "c", then);
  Check(c2 && c2 != c && v.Answer(c, yes) && log == "+" && v.Size() == 0,
        "trackers: an answer from before a change is used, not kept");
  Check(v.Answer(c2, no) && v.Size() == 1 && !v.Check(false, "c", then) &&
            log == "+--",
        "trackers: the newer one is kept");
  v.Answer(v.Check(true, "p", then), yes);
  v.ForgetPrivate();
  Check(v.Size() == 1 && v.Check(true, "p", then), "trackers: private answers are dropped");
  v.Answer(v.Check(false, std::string(3000, 'x'), then), yes);
  Check(v.Size() == 1, "trackers: long URLs aren't kept");
  for (int i = 0; i < 5000; ++i) {
    v.Answer(v.Check(false, std::to_string(i), then), yes);
  }
  Check(v.Size() == v.kMaxKnown && v.Check(false, "0", then) &&
            !v.Check(false, "4999", then),
        "trackers: the oldest answers go first");

  dhyana::StandInPtr s = dhyana::ParseStandIn("image/png;base64\n4\nAAAA");
  Check(s && s->isBase64 && s->mimeType == "image/png" && s->body == "AAAA" &&
            s->script.empty(),
        "stand-ins: a picture");
  s = dhyana::ParseStandIn("text/javascript\n3\na\nb(send) => {}");
  Check(s && !s->isBase64 && s->body == "a\nb" && s->script == "(send) => {}",
        "stand-ins: a script, and one for the frame");
  bool refused = true;
  for (const char* bad : {"", "a", "a\n", "a\n\nb", "a\n5\nbbbb", "a\n-1\nb",
                          "a\n99999999999999999999\nb"}) {
    refused = refused && !dhyana::ParseStandIn(bad);
  }
  Check(refused, "stand-ins: malformed ones are refused");
}

bool StartWithPolicy(Client& c, const std::string& aHost,
                     const std::string& aRoot, const char* aOzone,
                     const std::string& aPolicy, uint32_t aFlags = 0) {
  DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
  if (!Check(c.Spawn(aHost, aRoot, aOzone), "spawn host with a policy")) return false;
  c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
    dhyana_write_struct(&w, &hello);
    dhyana_write_cstr(&w, "policy-test");
    dhyana_write_u32(&w, DHYANA_GECKO_SENDS_POLICY | aFlags);
  });
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, aPolicy);
  return c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (policy)");
}

void StopHost(Client& c) {
  c.Send(DHYANA_MSG_SHUTDOWN, 0);
  double took = 0;
  if (WaitExit(c.Pid(), 8, &took) < 0) kill(c.Pid(), SIGKILL);
  c.CloseSocket();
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
    return StartWithPolicy(c, aHost, aRootDir, aOzone, aPolicy);
  };
  auto stop = StopHost;
  // Views 1-3: normal, container 3, private.
  auto load = [&](Client& c, uint32_t aView, const std::string& aUrl, const char* aTitle,
                  double aTimeout = 30) {
    c.View(aView).title.clear();
    if (c.View(aView).created) {
      c.SendStr(DHYANA_MSG_LOAD_URI, aView, aUrl);
    } else {
      c.CreateView(aView, aUrl, 400, 300, 1.0, aView == 2 ? 3 : 0,
                   aView == 3 ? DHYANA_CONTEXT_PRIVATE : 0, false);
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
      c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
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
      Check(c.mTrackerValues[i] ==
                (DHYANA_TRACKER_IMAGE_OR_MEDIA |
                 DHYANA_TRACKER_KIND_IMAGE << DHYANA_TRACKER_KIND_SHIFT),
            "trackers: an image is said to be one (%#x)", c.mTrackerValues[i]);
    }
    if (Contains(c.mTrackerChecks[i], "/t/fetch")) {
      Check(c.mTrackerValues[i] == DHYANA_TRACKER_KIND_FETCH
                                       << DHYANA_TRACKER_KIND_SHIFT,
            "trackers: a fetch is said to be one (%#x)", c.mTrackerValues[i]);
      Check(c.mTrackerChecks[i].rfind(pages.Url("top", ""), 0) == 0,
            "trackers: the top-level site is given (%s)", c.mTrackerChecks[i].c_str());
    }
  }

  // Answers are kept until the policy comes again.
  size_t before = c.TrackerChecks("/t/clean");
  load(c, 1, pages.Url("top", "/trackers.html"), "done", 60);
  Check(c.TrackerChecks("/t/clean") == before && pages.Requests("/t/clean").size() == 2,
        "trackers: a second load doesn't ask again");
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy);
  load(c, 1, pages.Url("top", "/trackers.html"), "done", 60);
  Check(c.TrackerChecks("/t/clean") == before + 1, "trackers: it does after a policy");

  for (uint32_t view : {1, 2, 3}) {
    cookies(c, view, "check-trackers=1\ncheck-trackers.private=1\n", "cookies with checks");
  }
  Check(c.TrackerChecks("/c/fetch") > 0, "trackers: those requests were held");

  // CEF continues a request whose callback is dropped, so nothing may drop one.
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy);
  c.mAnswerTrackers = false;
  size_t asked = c.TrackerChecks("/t/script");
  c.CreateView(4, pages.Url("top", "/trackers.html"), 400, 300, 1.0, 0, 0, false);
  c.WaitFor([&] { return c.TrackerChecks("/t/script") > asked; }, 10, "a held script");
  c.Send(DHYANA_MSG_CLOSE_VIEW, 4);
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
  c.SendStr(DHYANA_MSG_LOAD_URI, 1, pages.Url("top", "/trackers.html"));
  c.Drain(0.5);
  stop(c);
  Check(pages.Requests("/t/script").empty() && pages.Requests("/t/fetch").empty(),
        "trackers: stopping the host lets nothing go");
}

// Link tracking parameters: Gecko gives a page another URL.
// What the page says when all has loaded: every kind of request that a
// stand-in answers, and one that has none.
const char kStandInsPage[] =
    R"(<!doctype html><title>loading</title><body><script>
const at = what => `http://tracker.localhost:${location.port}/i/${what}`;
const load = (tag, set) => new Promise(done => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(set)) element.setAttribute(name, value);
  element.onload = () => done(element);
  element.onerror = () => done(null);
  document.body.append(element);
});
(async () => {
  const results = [];
  const integrity = "SRI";
  await load("script", {id: "plain", src: at("script.js?1")});
  await load("script", {id: "cors", src: at("script.js?2"), crossorigin: "anonymous"});
  await load("script", {id: "credentials", src: at("script.js?3"), crossorigin: "use-credentials"});
  await load("script", {id: "sri", src: at("script.js?4"), crossorigin: "anonymous", integrity});
  await load("script", {id: "changed", src: at("script.js?5"), crossorigin: "anonymous",
                        integrity: integrity.replace(/.....$/, "AAAA=")});
  await load("script", {id: "module", type: "module", src: at("script.js?6")});
  await load("script", {id: "blocked", src: at("none.js")});
  results.push((self.standIns ?? []).map(id => id ?? "module").join());
  const image = await load("img", {src: at("pixel.png")});
  results.push(image && image.naturalWidth);
  results.push(await fetch(at("list.xml")).then(r => r.text(), () => "refused"));
  results.push(!!await load("iframe", {src: at("frame.html")}));
  results.push(!!document.querySelector("#placeholder") + " " + typeof self.isolated);
  document.title = results.join(" | ");
})();
</script>)";

void TestStandIns(const std::string& aHost, const std::string& aRoot,
                  const char* aOzone) {
  PageServer pages;
  std::string page = kStandInsPage;
  page.replace(page.find("SRI"), 3,
               "sha256-Q1f7dY3AtM5EmyYSHWCYmRnmdRNkbCzEaE5wETHmfjs=");
  if (!Check(pages.Start({{"/i/page", page}}), "stand-ins: page server"))
    return;
  Client c;
  if (!StartWithPolicy(c, aHost, aRoot + "-stand-ins", aOzone,
                       "proxy.mode=direct\ndoh.mode=off\ncheck-navigations=1\n"
                       "check-trackers=1",
                       DHYANA_GECKO_UI)) {
    Say("SKIP: this CEF can't check for trackers");
    return;
  }
  auto standIn = [](const std::string& aType, const std::string& aBody,
                    const std::string& aScript = "") {
    return aType + "\n" + std::to_string(aBody.size()) + "\n" + aBody + aScript;
  };
  c.mStandIns = {
      {"/i/script.js",
       standIn("text/javascript",
               "(self.standIns ??= []).push(document.currentScript?.id)",
               "(send) => { self.isolated = 1;"
               " const p = document.createElement('p'); p.id = 'placeholder';"
               " document.body.append(p); send('hello');"
               " return json => send('got ' + json); }")},
      {"/i/pixel.png", standIn("image/png;base64",
                               "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAA"
                               "ADUlEQVR42mNkYPhfDwAChwGA60e6"
                               "kgAAAABJRU5ErkJggg==")},
      {"/i/list.xml", standIn("text/xml", "<a>\xC3\xA9</a>")},
      {"/i/frame.html", standIn("text/html", "<!doctype html><body>")},
  };
  c.CreateView(1, pages.Url("top", "/i/page"), 400, 300, 1.0, 0, 0, false);
  c.WaitFor([&] { return Contains(c.View(1).title, "|"); }, 30,
            "the stand-ins");
  const std::string title = c.View(1).title;
  Check(title ==
            "plain,cors,credentials,sri,module | 1 | <a>\xC3\xA9</a> | true | "
            "true undefined",
        "stand-ins: %s", title.c_str());
  for (const char* path : {"/i/script.js?1", "/i/script.js?6", "/i/none.js",
                           "/i/pixel.png", "/i/list.xml", "/i/frame.html"}) {
    Check(pages.Requests(path).empty() && c.TrackerChecks(path),
          "stand-ins: the tracker never hears of %s", path);
  }
  size_t hellos = 0;
  for (const std::string& e : c.mUIEvents) hellos += Contains(e, "\"hello\"");
  Check(hellos == 1, "stand-ins: a frame runs a script once (%zu)", hellos);
  std::string event = c.UIEvent(1, {"\"standIn\"", "\"hello\""});
  size_t at = event.find("\"frame\":\"");
  if (Check(at != event.npos, "stand-ins: which frame it is")) {
    at += 9;
    c.SendUICommand(1, "{\"type\":\"standIn\",\"json\":\"more\",\"frame\":\"" +
                           event.substr(at, event.find('"', at) - at) + "\"}");
    Check(!c.WaitUI(1, {"\"standIn\"", "\"got more\""}).empty(),
          "stand-ins: Gecko can talk to the script");
  }
  StopHost(c);
}

void TestStripping(const std::string& aHost, const std::string& aRoot, const char* aOzone) {
  PageServer pages;
  const char* page = "<script>document.title = 'at ' + location.search</script>";
  if (!Check(pages.Start({{"/s/page", page},
                          {"/s/post", page},
                          {"/s/frame", ""},
                          {"/s/frames", "<iframe src='/s/frame?id=1&f'></iframe>"
                                        "<script>onload = () => document.title = 'framed'"
                                        "</script>"},
                          {"/s/form", "<form method=post><input name=a value=b></form><script>"
                                      "const form = document.forms[0];"
                                      "form.action = `http://two.localhost:${location.port}"
                                      "/s/post?id=1&p`; form.submit()</script>"},
                          {"/s/link", "<script>location.href = "
                                      "`http://two.localhost:${location.port}/s/page?id=1&l`"
                                      "</script>"},
                          {"/s/quiet", "<meta name=referrer content=no-referrer><script>"
                                       "location.href = `http://two.localhost:${location.port}"
                                       "/s/page?id=1&q`</script>"}}),
             "stripping: page server")) {
    return;
  }
  const std::string base = "proxy.mode=direct\ndoh.mode=off\n";
  Client c;
  if (!StartWithPolicy(c, aHost, aRoot + "-strip", aOzone, base + "strip-queries=1")) return;
  auto load = [&](uint32_t aView, const std::string& aUrl, const char* aTitle) {
    c.mNavigationChecks.clear();
    c.View(aView).title.clear();
    if (c.View(aView).created) {
      c.SendStr(DHYANA_MSG_LOAD_URI, aView, aUrl);
    } else {
      c.CreateView(aView, aUrl, 400, 300, 1.0, aView == 2 ? 3 : 0,
                   aView == 3 ? DHYANA_CONTEXT_PRIVATE : 0, false);
    }
    return c.WaitFor([&] { return c.View(aView).title == aTitle; }, 20, aTitle);
  };
  auto source = [&](const char* aUrlPart) -> std::string {
    for (auto& check : c.mNavigationChecks) {
      if (Contains(check.url, aUrlPart)) return check.source;
    }
    return "not asked";
  };
  const uint32_t kMain = DHYANA_NAVIGATION_MAIN_FRAME | DHYANA_NAVIGATION_STRIP;

  Check(load(1, pages.Url("one", "/s/page?id=1&a"), "at ?a"), "stripping: Gecko's own load");
  Check(pages.Requests("/s/page?id=1&a").empty(), "stripping: the server never sees it");
  Check(source("id=1") == "", "stripping: it comes from nowhere (%s)",
        source("id=1").c_str());
  Check(!c.mNavigationChecks.empty() && c.mNavigationChecks[0].value == kMain,
        "stripping: asked for a page");

  Check(load(1, pages.Url("one", "/s/link"), "at ?l"), "stripping: a page's own navigation");
  Check(source("id=1&l") == pages.Url("one", "/"), "stripping: it comes from the page (%s)",
        source("id=1&l").c_str());

  Check(load(1, pages.Url("one", "/s/quiet"), "at ?q") &&
            source("id=1&q") == pages.Url("one", "/s/quiet"),
        "stripping: also without a referrer (%s)", source("id=1&q").c_str());
  Check(load(1, pages.Url("one", "/s/page?own"), "at ?own") && source("?own") == "",
        "stripping: Gecko's load isn't the page's");

  Check(load(1, pages.Url("one", "/to/two/s/page?id=1&r"), "at ?r"), "stripping: a redirect");
  Check(pages.Requests("/s/page?id=1&r").empty(), "stripping: the redirect's server neither");
  Check(source("two.localhost") == pages.Url("one", "/to/two/s/page?id=1&r"),
        "stripping: it comes from the URL before (%s)", source("two.localhost").c_str());

  Check(load(1, pages.Url("one", "/s/form"), "at ?p"), "stripping: a form");
  std::vector<std::string> posts = pages.Requests("/s/post?p");
  Check(posts.size() == 1 && posts[0].rfind("POST ", 0) == 0 && Contains(posts[0], "a=b"),
        "stripping: the form is still posted, once");

  Check(load(1, pages.Url("one", "/s/frames"), "framed"), "stripping: a page with a frame");
  Check(pages.Requests("/s/frame?id=1&f").size() == 1 && source("/s/frame") == "not asked",
        "stripping: frames keep their URL");

  Check(load(2, pages.Url("one", "/s/page?id=1&c"), "at ?c") &&
            c.mNavigationChecks[0].value == (kMain | 3u << DHYANA_NAVIGATION_CONTAINER_SHIFT),
        "stripping: a container is named");
  Check(load(3, pages.Url("one", "/s/page?id=1&s"), "at ?id=1&s") && c.mNavigationChecks.empty(),
        "stripping: not in private windows unless Gecko wants it");
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, base + "strip-queries.private=1");
  Check(load(3, pages.Url("one", "/s/page?id=1&s"), "at ?s") &&
            c.mNavigationChecks[0].value == (kMain | DHYANA_NAVIGATION_PRIVATE),
        "stripping: then in those");
  Check(load(1, pages.Url("one", "/s/page?id=1&n"), "at ?id=1&n"), "stripping: only in those");
  StopHost(c);
}

// Chromium deletes what sites stored that only pass visitors on, except those
// the visitor has used.
// Third-party cookies: allowed on sites without protection, and else kept apart
// for each top-level site if the policy says so.
void TestSiteCookies(const std::string& aHost, const std::string& aRoot,
                     const char* aOzone) {
  PageServer pages;
  pages.mExtraHeaders["/p/frame"] =
      "Set-Cookie: http=1; SameSite=None; Secure\r\n";
  const char* top = R"(<title>loading</title><script>
onmessage = e => { document.title = e.data; };
const frame = document.createElement("iframe");
frame.src = `http://third.localhost:${location.port}/p/frame`;
onload = () => document.body.append(frame);
</script><body>)";
  const char* frame = R"(<script>
const sorted = () => document.cookie.split("; ").sort().join("+") || "none";
const before = sorted();
document.cookie = "js=1; SameSite=None; Secure";
const told = [before, sorted()].join(" ");
if (parent == self) { document.title = "alone " + before; }
else { parent.postMessage("frame " + told, "*"); }
</script>)";
  if (!Check(pages.Start(
                 {{"/p/top", top}, {"/p/frame", frame}, {"/p/look", R"(<script>
document.title = "alone " + (document.cookie || "none");
</script>)"}}),
             "site cookies: page server")) {
    return;
  }
  const std::string base =
      "proxy.mode=direct\ndoh.mode=off\ncookies=1\ncookies.private=1\n";
  auto load = [&](Client& c, uint32_t aView, const char* aSite,
                  const char* aPath) {
    const std::string url = pages.Url(aSite, aPath);
    c.View(aView).title.clear();
    if (c.View(aView).created) {
      c.SendStr(DHYANA_MSG_LOAD_URI, aView, url);
    } else {
      c.CreateView(aView, url, 400, 300, 1.0, aView == 2 ? 3 : 0,
                   aView == 3 ? DHYANA_CONTEXT_PRIVATE : 0, false);
    }
    c.WaitForPage(aView, url);
    c.WaitFor(
        [&] {
          return Contains(c.View(aView).title, "frame ") ||
                 Contains(c.View(aView).title, "alone ");
        },
        20, "cookies");
    return c.View(aView).title;
  };
  auto policy = [&](Client& c, const std::string& aText) {
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, aText);
    c.Drain(0.5);
  };
  const std::string blocked = "frame none none";
  {
    Client c;
    if (!StartWithPolicy(c, aHost, aRoot + "-site-cookies", aOzone,
                         base + "unprotected=open.localhost")) {
      return;
    }
    for (uint32_t view : {1, 2}) {
      std::string title = load(c, view, "closed", "/p/top");
      Check(title == blocked, "site cookies: blocked elsewhere (view %u: %s)",
            view, title.c_str());
      title = load(c, view, "open", "/p/top");
      Check(title == "frame http=1 http=1+js=1",
            "site cookies: allowed on a site without protection (view %u: %s)",
            view, title.c_str());
    }
    std::string title = load(c, 3, "open", "/p/top");
    Check(title == blocked,
          "site cookies: private windows have a list of their own (%s)",
          title.c_str());
    policy(c, base + "unprotected.private=open.localhost");
    title = load(c, 3, "open", "/p/top");
    Check(title == "frame http=1 http=1+js=1",
          "site cookies: which counts there (%s)", title.c_str());
    title = load(c, 1, "open", "/p/top");
    Check(title == blocked, "site cookies: blocked again at once (%s)",
          title.c_str());
    StopHost(c);
  }

  Client c;
  if (!StartWithPolicy(c, aHost, aRoot + "-partitions", aOzone,
                       base + "partition-cookies=1")) {
    return;
  }
  std::string title = load(c, 1, "one", "/p/top");
  if (title == blocked && !getenv("DHYANA_TEST_PATCHED_CEF")) {
    Say("SKIP: this CEF can't keep third-party cookies apart");
    StopHost(c);
    return;
  }
  for (uint32_t view : {1, 2, 3}) {
    if (view != 1) title = load(c, view, "one", "/p/top");
    Check(title == "frame http=1 http=1+js=1",
          "partitions: a third party has cookies (view %u: %s)", view,
          title.c_str());
    title = load(c, view, "two", "/p/top");
    Check(title == "frame http=1 http=1+js=1",
          "partitions: none from the other site (view %u: %s)", view,
          title.c_str());
    title = load(c, view, "one", "/p/top");
    Check(title == "frame http=1+js=1 http=1+js=1",
          "partitions: they are kept (view %u: %s)", view, title.c_str());
    title = load(c, view, "third", "/p/look");
    Check(title == "alone none",
          "partitions: its own pages don't see them (view %u: %s)", view,
          title.c_str());
  }
  load(c, 1, "third", "/p/frame");
  title = load(c, 1, "new", "/p/top");
  Check(title == "frame http=1 http=1+js=1",
        "partitions: nor does it see its own pages' there (%s)", title.c_str());
  policy(c, base + "partition-cookies=1\nunprotected=new.localhost");
  title = load(c, 1, "new", "/p/top");
  Check(title == "frame http=1+js=1 http=1+js=1",
        "partitions: a site without protection has the real ones, once (%s)",
        title.c_str());
  StopHost(c);
}

void TestBounces(const std::string& aHost, const std::string& aRoot, const char* aOzone) {
  PageServer pages;
  pages.mExtraHeaders["/to/end/b/end"] = "Set-Cookie: b=1; Path=/; Max-Age=9999\r\n";
  if (!Check(pages.Start({{"/b/start", "<title>start</title>"},
                          {"/b/end", "<title>end</title>"},
                          {"/b/used", "<title>unused</title><script>onclick = () => document.title = "
                                      "'used ' + navigator.userActivation.hasBeenActive"
                                      "</script>"},
                          {"/b/cookie", "<script>document.title = 'has:' + document.cookie"
                                        "</script>"}}),
             "bounces: page server")) {
    return;
  }
  setenv("DHYANA_CEF_HOST_TEST_BOUNCES", "1", 1);
  Client c;
  bool started = StartWithPolicy(c, aHost, aRoot + "-bounces", aOzone,
                                 "proxy.mode=direct\ndoh.mode=off\ncookies=1\n"
                                 "bounce-exceptions=excepted.localhost");
  unsetenv("DHYANA_CEF_HOST_TEST_BOUNCES");
  if (!started) return;
  auto load = [&](const std::string& aUrl, const char* aTitle) {
    c.View(1).title.clear();
    if (c.View(1).created) {
      c.SendStr(DHYANA_MSG_LOAD_URI, 1, aUrl);
    } else {
      c.CreateView(1, aUrl, 400, 300, 1.0, 0, 0, false);
    }
    c.WaitForPage(1, aUrl);
    return c.WaitFor([&] { return Contains(c.View(1).title, aTitle); }, 20, aTitle);
  };
  // The user uses one of the two sites that then pass them on.
  Check(load(pages.Url("used", "/b/used"), "unused"), "bounces: a site the user uses");
  // Chromium drops input until a page's first paint.
  auto clicked = [&] { return c.View(1).title == "used true"; };
  for (int attempt = 0; attempt < 5 && !clicked(); ++attempt) {
    c.Click(1, 100, 100);
    c.WaitFor(clicked, 2, "a click");
  }
  Check(clicked(), "bounces: they click there (%s)", c.View(1).title.c_str());
  for (const char* site : {"used", "bounce", "excepted"}) {
    Check(load(pages.Url("start", "/b/start"), "start"), "bounces: a page");
    Check(load(pages.Url(site, "/to/end/b/end"), "end"), "bounces: %s passes them on", site);
    Check(load(pages.Url(site, "/b/cookie"), "has:b=1"), "bounces: %s has a cookie (%s)", site,
          c.View(1).title.c_str());
    Check(load(pages.Url("start", "/b/start"), "start"), "bounces: and away");
  }
  c.Drain(8);
  Check(load(pages.Url("used", "/b/cookie"), "has:") && c.View(1).title == "has:b=1",
        "bounces: the site they use keeps its cookie (%s)", c.View(1).title.c_str());
  Check(load(pages.Url("bounce", "/b/cookie"), "has:") && c.View(1).title == "has:",
        "bounces: the other's is gone (%s)", c.View(1).title.c_str());
  bool kept = load(pages.Url("excepted", "/b/cookie"), "has:") &&
              c.View(1).title == "has:b=1";
  if (kept || getenv("DHYANA_TEST_PATCHED_CEF")) {
    Check(kept, "bounces: an exception keeps it (%s)", c.View(1).title.c_str());
  } else {
    Say("SKIP: this CEF has no exceptions for bounces");
  }
  StopHost(c);
}

// Reads back what it drew in every way there is. The title has, in order:
// bytes changed in 2D, the largest change, whether a second read is the same,
// bytes changed in a one-color canvas, in WebGL (-1: no WebGL), in a worker;
// processors in the page and the worker; hashes of toDataURL and toBlob.
const char kReadBackPage[] = R"js(<!DOCTYPE html><title></title><script>
const common = `
  const W = 64, H = 64;
  function expected() {
    const out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
      out.set([(x >> 3) * 30, (y >> 3) * 30, 90, 255], (y * W + x) * 4);
    return out;
  }
  function draw(ctx) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      ctx.fillStyle = "rgb(" + x * 30 + "," + y * 30 + ",90)";
      ctx.fillRect(x * 8, y * 8, 8, 8);
    }
  }
  function changes(a, b) {
    let n = 0, max = 0;
    for (let i = 0; i < a.length; i++) if (a[i] != b[i]) {
      n++; max = Math.max(max, i % 4 == 3 ? 999 : Math.abs(a[i] - b[i]));
    }
    return [n, max];
  }`;
(0, eval)(common + ";Object.assign(self, {W, H, expected, draw, changes})");
function hash(bytes) {
  let h = 5381;
  for (const b of bytes) h = (h * 33 + b) >>> 0;
  return h;
}
function webgl() {
  const gl = new OffscreenCanvas(W, H).getContext("webgl", {antialias: false});
  if (!gl) return -1;
  gl.enable(gl.SCISSOR_TEST);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    gl.scissor(x * 8, y * 8, 8, 8);
    gl.clearColor(x * 30 / 255, y * 30 / 255, 90 / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  const got = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, got);
  return changes(got, expected())[0];
}
function worker() {
  const code = common + `
    const ctx = new OffscreenCanvas(W, H).getContext("2d");
    draw(ctx);
    postMessage([changes(ctx.getImageData(0, 0, W, H).data, expected())[0],
                 navigator.hardwareConcurrency]);`;
  return new Promise(resolve => {
    new Worker(URL.createObjectURL(new Blob([code]))).onmessage = e => resolve(e.data);
  });
}
(async () => {
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgb(10,20,30)";
  ctx.fillRect(0, 0, W, H);
  const plain = ctx.getImageData(0, 0, W, H).data;
  const one = changes(plain, plain.map((_, i) => [10, 20, 30, 255][i % 4]))[0];
  draw(ctx);
  const first = ctx.getImageData(0, 0, W, H).data;
  const again = changes(first, ctx.getImageData(0, 0, W, H).data)[0] == 0 ? 1 : 0;
  const url = hash(new TextEncoder().encode(canvas.toDataURL()));
  const blob = await new Promise(resolve => canvas.toBlob(resolve));
  const blobHash = hash(new Uint8Array(await blob.arrayBuffer()));
  const [inWorker, processors] = await worker();
  document.title = ["read", ...changes(first, expected()), again, one, webgl(), inWorker,
                    navigator.hardwareConcurrency, processors, url, blobHash].join(" ");
})().catch(e => { document.title = "read failed: " + e; });
</script>)js";

// Asks for the loosest policy, then shows what another site was told.
const char kReferrerPage[] = R"(<!DOCTYPE html><meta name=referrer content=unsafe-url>
<title></title><script>
const other = `http://other.localhost:${location.port}`;
const load = src => new Promise(resolve => {
  const image = new Image();
  image.onload = image.onerror = resolve;
  image.src = src;
});
Promise.all([load("/r/same"), load(other + "/r/other"),
             load("/to/other/r/redirected")]).then(() => {
  location.href = other + "/r/landed.html";
});
</script>)";

struct ReadBack {
  int changed = -1, most = 0, again = 0, oneColor = -1, webgl = -1, worker = -1;
  int processors = 0, workerProcessors = 0;
  unsigned url = 0, blob = 0;
};

void TestFingerprinting(const std::string& aHost, const std::string& aRoot,
                        const char* aOzone) {
  PageServer pages;
  if (!Check(pages.Start({{"/read.html", kReadBackPage},
                          {"/ref.html?secret", kReferrerPage},
                          {"/r/same", ""},
                          {"/r/other", ""},
                          {"/r/redirected", ""},
                          {"/r/landed.html",
                           "<script>document.title = 'from ' + document.referrer</script>"}}),
             "fingerprinting: page server")) {
    return;
  }
  uint32_t nextView = 0;
  auto read = [&](Client& c, const char* aSite, bool aPrivate) {
    ReadBack r;
    uint32_t view = ++nextView;
    c.CreateView(view, pages.Url(aSite, "/read.html"), 400, 300, 1.0, 0,
                 aPrivate ? DHYANA_CONTEXT_PRIVATE : 0, false);
    c.WaitFor([&] { return Contains(c.View(view).title, "read "); }, 30, "read back");
    const std::string& title = c.View(view).title;
    int got = sscanf(title.c_str(), "read %d %d %d %d %d %d %d %d %u %u", &r.changed, &r.most,
                     &r.again, &r.oneColor, &r.webgl, &r.worker, &r.processors,
                     &r.workerProcessors, &r.url, &r.blob);
    Check(got == 10, "fingerprinting (%s, %s): %s", aSite, aPrivate ? "private" : "normal",
          title.c_str());
    return r;
  };
  // The same in a tab that is open already.
  auto visit = [&](Client& c, uint32_t aView, const char* aSite) {
    ReadBack r;
    c.View(aView).title.clear();
    c.SendStr(DHYANA_MSG_LOAD_URI, aView, pages.Url(aSite, "/read.html"));
    c.WaitFor([&] { return Contains(c.View(aView).title, "read "); }, 30,
              "read back");
    int again;
    if (sscanf(c.View(aView).title.c_str(), "read %d %d %d", &r.changed,
               &r.most, &again) != 3) {
      r.changed = -1;
    }
    return r;
  };
  const std::string policy = "proxy.mode=direct\ndoh.mode=off\n";
  const int processors = int(sysconf(_SC_NPROCESSORS_ONLN));
  Client c;
  if (!StartWithPolicy(c, aHost, aRoot, aOzone, policy)) return;

  ReadBack normal = read(c, "one", false);
  Check(normal.changed == 0 && normal.worker == 0 && normal.webgl <= 0 && normal.oneColor == 0,
        "fingerprinting: a normal tab reads what it drew");
  Check(normal.processors == processors, "fingerprinting: a normal tab sees %d processors",
        normal.processors);

  ReadBack one = read(c, "one", true);
  if (one.changed == 0 && one.processors == processors && one.url == normal.url &&
      !getenv("DHYANA_TEST_PATCHED_CEF")) {
    Say("CEF without the private fingerprinting patch; the rest is skipped");
    StopHost(c);
    return;
  }
  Check(one.changed > 0 && one.changed <= 255 && one.most <= 3,
        "fingerprinting: private getImageData has a little noise (%d bytes, by %d at most)",
        one.changed, one.most);
  Check(one.again == 1, "fingerprinting: reading twice gives the same");
  // Sites that go without. The renderer of the first one exists already.
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
                policy +
                    "noise-exceptions.private=canvas@one.localhost,"
                    "processors@quiet.localhost");
  c.Drain(0.5);
  ReadBack noCanvas = read(c, "one", true),
           noProcessors = read(c, "quiet", true);
  if (noCanvas.changed == 0 || getenv("DHYANA_TEST_PATCHED_CEF")) {
    Check(noCanvas.changed == 0 && noCanvas.worker == 0 &&
              noCanvas.url == normal.url &&
              noCanvas.processors == one.processors,
          "fingerprinting: a site without canvas noise");
    Check(noProcessors.changed > 0 && noProcessors.processors == processors &&
              noProcessors.workerProcessors == processors,
          "fingerprinting: a site that sees all processors");
    // Chromium has a process ready for the next site, with the list from when
    // it was started. It hears of changes with its first page, which may have
    // read something by then: so what counts is the second visit.
    int wrong = 0;
    const uint32_t open = nextView;
    for (int i = 0; i < 8; ++i) {
      const std::string site = "visit" + std::to_string(i);
      const bool excepted = i % 2 == 0;
      c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
                    policy + "noise-exceptions.private=" +
                        (excepted ? "canvas@" + site + ".localhost"
                                  : "canvas@x.localhost"));
      c.Drain(0.3);
      visit(c, open, site.c_str());
      ReadBack r = visit(c, open, site.c_str());
      if (r.changed < 0 || (r.changed == 0) != excepted) ++wrong;
    }
    Check(wrong == 0,
          "fingerprinting: an open tab follows at the second visit (%d of 8 "
          "wrong)",
          wrong);
  } else {
    Say("SKIP: this CEF has no exceptions from fingerprinting protection");
  }
  c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy);
  c.Drain(0.5);
  Check(one.oneColor == 0, "fingerprinting: one color stays exact");
  Check(one.worker > 0, "fingerprinting: noise in workers");
  if (normal.webgl < 0) {
    Say("no WebGL here; its noise isn't tested");
  } else {
    Check(one.webgl > 0, "fingerprinting: noise in WebGL readPixels");
  }
  Check(one.url != normal.url && one.blob != normal.blob,
        "fingerprinting: noise in toDataURL and toBlob");
  const int tier = processors >= 8 ? 8 : 4;
  Check(one.processors == tier && one.workerProcessors == tier,
        "fingerprinting: %d processors in a private page, %d in its worker", one.processors,
        one.workerProcessors);
  ReadBack same = read(c, "one", true);
  Check(same.url == one.url, "fingerprinting: the same site gets the same noise again");
  ReadBack two = read(c, "two", true);
  Check(two.url != one.url, "fingerprinting: another site gets other noise");

  // Referrers, in normal tabs too.
  for (bool isPrivate : {false, true}) {
    const char* name = isPrivate ? "private" : "normal";
    uint32_t view = ++nextView;
    c.CreateView(view, pages.Url("one", "/ref.html?secret"), 400, 300, 1.0, 0,
                 isPrivate ? DHYANA_CONTEXT_PRIVATE : 0, false);
    std::string origin = pages.Url("one", "/");
    c.WaitFor([&] { return Contains(c.View(view).title, "from "); }, 30, "referrers");
    Check(c.View(view).title == "from " + origin, "referrer (%s): a link tells %s", name,
          c.View(view).title.c_str());
    for (const char* path : {"/r/same", "/r/other", "/r/redirected"}) {
      std::vector<std::string> all = pages.Requests(path);
      std::string want = "Referer: " + origin;
      want += strcmp(path, "/r/same") == 0 ? "ref.html?secret\r\n" : "\r\n";
      Check(!all.empty() && Contains(all.back(), want.c_str()), "referrer (%s): %s", name, path);
    }
  }
  StopHost(c);

  // Strict protection: normal windows too, with a CEF that can.
  Client strict;
  if (!StartWithPolicy(strict, aHost, aRoot, aOzone, policy + "fingerprinting=1\n")) return;
  ReadBack drawn = read(strict, "one", false);
  if (drawn.changed == 0 && !getenv("DHYANA_TEST_PATCHED_CEF")) {
    Say("SKIP: this CEF has no noise for normal windows");
  } else {
    Check(drawn.changed > 0 && drawn.most <= 3 && drawn.worker > 0 && drawn.again == 1 &&
              drawn.processors == tier && drawn.workerProcessors == tier,
          "fingerprinting: the same in normal tabs when Gecko wants it");
    Check(read(strict, "two", false).url != drawn.url, "fingerprinting: other noise there");
  }
  StopHost(strict);

  Client later;
  if (!StartWithPolicy(later, aHost, aRoot, aOzone, policy)) return;
  ReadBack next = read(later, "one", true);
  Check(next.url != one.url, "fingerprinting: the next session gets other noise");
  StopHost(later);
}

// "/" and "?" come back when the page doesn't use them (quick find), with what
// is typed right after them; other characters never do.
void TestFindKeys(const std::string& aHost, const std::string& aRoot,
                  const char* aOzone) {
  const uint32_t V = 1;
  PageServer pages;
  if (!Check(pages.Start({}), "find keys: page server")) return;
  pages.Set(
      "/find-keys.html",
      "<title>find-keys</title><input id=i style='width:300px;height:100px'>"
      "<script>addEventListener('keydown',e=>{if(document.title=='down')"
      "e.preventDefault()});addEventListener('keypress',e=>{"
      "if(document.title=='press')e.preventDefault()});"
      "addEventListener('click',e=>{if(e.clientY>200)"
      "document.title=e.clientX>300?'press':'down'});"
      "i.oninput=()=>document.title='typed '+i.value</script>");
  Client c;
  if (!Check(c.Spawn(aHost, aRoot, aOzone), "find keys: spawn host")) return;
  c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
    DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    dhyana_write_struct(&w, &hello);
    dhyana_write_cstr(&w, "find-keys-test");
    dhyana_write_u32(&w, DHYANA_GECKO_UI);
  });
  if (!Check(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (find keys)"),
             "find keys: HelloReply")) {
    return;
  }
  c.CreateView(V, pages.Url("/find-keys.html"), 600, 400, 1.0, 0, 0, false);
  c.WaitFor(
      [&] { return c.View(V).title == "find-keys" && !c.View(V).loading; }, 20,
      "find keys page");
  c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
  auto type = [&](const char* aKey, const char* aCode, uint32_t aKeyCode,
                  uint32_t aMods = 0) {
    c.Key(V, DHYANA_KEY_DOWN, aKey, aCode, aKeyCode, aKey, aMods);
    c.Key(V, DHYANA_KEY_UP, aKey, aCode, aKeyCode, "", aMods);
  };
  auto slash = [&] { type("/", "Slash", 191); };
  size_t from = c.mUIEvents.size();
  c.Type(V, "a");
  c.Drain(0.5);
  Check(c.UIEvent(V, {"keyUnhandled"}, from).empty(),
        "a letter on its own isn't handed back");
  slash();
  c.Type(V, "b");
  std::string e =
      c.WaitUI(V, {"\"keyUnhandled\"", "\"key\":\"b\"", "\"text\":true"}, from);
  Check(!e.empty() &&
            !c.UIEvent(V, {"keyUnhandled", "\"code\":\"Slash\""}, from).empty(),
        "an unused \"/\" comes back, and the letter after it");
  from = c.mUIEvents.size();
  type("?", "Slash", 191, DHYANA_MOD_SHIFT);
  Check(!c.WaitUI(V, {"\"keyUnhandled\"", "\"key\":\"?\""}, from).empty(),
        "so does \"?\"");
  from = c.mUIEvents.size();
  type("k", "KeyK", 75, DHYANA_MOD_CONTROL);
  Check(!c.WaitUI(V, {"\"keyUnhandled\"", "\"code\":\"KeyK\""}, from).empty(),
        "an unused shortcut comes back");
  c.Drain(0.3);
  Check(c.UIEvent(V, {"keyUsed"}, from).empty(), "and isn't told as used");
  c.Click(V, 100, 300);
  c.WaitFor([&] { return c.View(V).title == "down"; }, 5, "keydown mode");
  from = c.mUIEvents.size();
  slash();
  c.Drain(0.5);
  Check(c.UIEvent(V, {"keyUnhandled"}, from).empty(),
        "not if the page uses the keydown");
  from = c.mUIEvents.size();
  type("k", "KeyK", 75, DHYANA_MOD_CONTROL);
  Check(!c.WaitUI(V, {"\"keyUsed\"", "\"code\":\"KeyK\""}, from).empty() &&
            c.UIEvent(V, {"keyUnhandled"}, from).empty(),
        "a shortcut that the page uses is told");
  c.Click(V, 400, 300);
  c.WaitFor([&] { return c.View(V).title == "press"; }, 5, "keypress mode");
  from = c.mUIEvents.size();
  slash();
  c.Drain(0.5);
  Check(c.UIEvent(V, {"keyUnhandled"}, from).empty(), "nor the keypress");
  c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/find-keys.html"));
  c.WaitFor(
      [&] { return c.View(V).title == "find-keys" && !c.View(V).loading; }, 20,
      "find keys page");
  from = c.mUIEvents.size();
  for (int i = 0;
       i < 20 && c.UIEvent(V, {"\"textInput\"", "\"on\":true"}, from).empty();
       ++i) {
    c.Click(V, 50, 50);
    c.Drain(0.3);
  }
  from = c.mUIEvents.size();
  type("?", "Slash", 191, DHYANA_MOD_SHIFT);
  c.WaitFor([&] { return c.View(V).title.rfind("typed ", 0) == 0; }, 5,
            "typing");
  c.Drain(0.3);
  Check(c.UIEvent(V, {"keyUnhandled"}, from).empty() &&
            c.View(V).title == "typed ?",
        "nor a text field (\"%s\")", c.View(V).title.c_str());
  c.Send(DHYANA_MSG_SHUTDOWN, 0);
  double took = 0;
  int code = WaitExit(c.Pid(), 15, &took);
  Check(code == 0, "find keys: host exits after Shutdown (%d, %.1f s)", code,
        took);
}

// Vim navigation: `navigate` scrolls what the user last clicked, the frame
// around a frame that can't scroll, and reports a focused <select>.
void TestNavigation(const std::string& aHost, const std::string& aRoot,
                    const char* aOzone) {
  const uint32_t V = 1;
  PageServer pages;
  if (!Check(pages.Start({}), "navigation: page server")) return;
  pages.Set("/navigation.html",
            "<title>navigation</title><style>body{margin:0;height:3000px}"
            "#box{width:200px;height:100px;overflow:auto}#box div{height:400px}"
            "iframe{display:block;height:100px;border:0}</style>"
            "<div id=box><div>box</div></div>"
            "<iframe src=/frame.html></iframe><select id=s><option>a</select>"
            "<a href=/frame.html style='position:absolute;left:400px;top:20px;"
            "width:90px'>link</a>"
            "<script>let show=()=>document.title=`${Math.round(box.scrollTop)} "
            "${Math.round(scrollY)} ${document.activeElement.localName}`;"
            "addEventListener('scroll',show,true);"
            "addEventListener('keydown',()=>s.focus())</script>");
  pages.Set("/frame.html", "<body>frame");
  Client c;
  if (!Check(c.Spawn(aHost, aRoot, aOzone), "navigation: spawn host")) return;
  c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
    DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    dhyana_write_struct(&w, &hello);
    dhyana_write_cstr(&w, "navigation-test");
    dhyana_write_u32(&w, DHYANA_GECKO_UI);
  });
  if (!Check(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (navigation)"),
             "navigation: HelloReply")) {
    return;
  }
  c.CreateView(V, pages.Url("/navigation.html"), 600, 400, 1.0, 0, 0, false);
  c.WaitFor(
      [&] { return c.View(V).title == "navigation" && !c.View(V).loading; }, 20,
      "navigation page");
  c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
  c.Drain(0.5);
  auto run = [&](const std::string& aCommand, const char* aTitle,
                 const char* aWhat, bool aEverywhere = false) {
    std::string json;
    for (char ch : aCommand) json += ch == '\'' ? "\\\"" : std::string(1, ch);
    c.SendUICommand(V, "{\"type\":\"navigate\",\"everywhere\":" +
                           std::string(aEverywhere ? "true" : "false") +
                           ",\"command\":\"" + json + "\"}");
    if (!aTitle) return;
    c.WaitFor([&] { return c.View(V).title == aTitle; }, 5, aWhat);
    c.Drain(0.3);
    Check(c.View(V).title == aTitle, "%s (\"%s\")", aWhat,
          c.View(V).title.c_str());
  };
  const std::string down =
      "{'op':'scroll','axis':'y','by':1,'unit':'line','smooth':false}";
  run(down, "0 60 body", "a line down the page");
  run("{'op':'edge','end':false,'smooth':false}", "0 0 body", "to its start");
  c.Click(V, 50, 50);
  c.Drain(0.5);
  run(down, "60 0 body", "what was clicked scrolls");
  run("{'op':'edge','end':true,'smooth':true}", "300 0 body",
      "smoothly to its end");
  run(down, "300 60 body", "then the page around it");
  run("{'op':'edge','end':false,'smooth':false}", "0 60 body", "back");
  c.Click(V, 50, 70);  // the frame, 60 px further up now
  c.Drain(0.5);
  run(down, "0 120 iframe", "a frame that can't scroll hands it on");
  size_t from = c.mUIEvents.size();
  run("{'op':'start','blur':true}", nullptr, "start", true);
  c.Drain(0.3);
  Check(c.UIEvent(V, {"navigateField"}, from).empty(), "no field yet");
  run("{'op':'edge','end':false,'smooth':false}", "0 0 iframe", "to the top");
  c.Click(V, 300, 50);
  c.Key(V, DHYANA_KEY_DOWN, "x", "KeyX", 88, "x");
  Check(!c.WaitUI(V, {"\"navigateField\""}, from).empty(),
        "a <select> with the focus is reported");
  // Link hints: the frames, what each has, and where one is.
  from = c.mUIEvents.size();
  c.SendUICommand(
      V,
      "{\"type\":\"navigate\",\"everywhere\":true,\"tell\":true,"
      "\"command\":\"{\\\"op\\\":\\\"findHints\\\",\\\"id\\\":7}\"}");
  std::string frames =
      c.WaitUI(V, {"\"navigateAnswer\"", "\"frames\":["}, from);
  Check(!frames.empty(), "hints: the frames asked");
  std::string found =
      c.WaitUI(V, {"\"kind\":\"hints\"", "\\\"count\\\":2}"}, from);
  Check(!found.empty() &&
            !c.WaitUI(V, {"\"kind\":\"hints\"", "\\\"count\\\":0}"}, from)
                 .empty(),
        "hints: two in the page, none in the frame");
  size_t at = found.find("\"frame\":\"");
  if (at != std::string::npos) {
    at += 9;
    const std::string frame = found.substr(at, found.find('"', at) - at);
    c.SendUICommand(V, "{\"type\":\"navigate\",\"frame\":\"" + frame +
                           "\",\"command\":\"{\\\"op\\\":\\\"hitHint\\\","
                           "\\\"index\\\":0}\"}");
    Check(
        !c.WaitUI(V, {"\"kind\":\"click\"", "\"x\":", "\"y\":"}, from).empty(),
        "hints: the point to click");
  }
  c.Mouse(V, DHYANA_MOUSE_MOVE, 430, 28, DHYANA_BUTTON_NONE, 0);
  c.Mouse(V, DHYANA_MOUSE_DOWN, 430, 28, DHYANA_BUTTON_MIDDLE);
  c.Mouse(V, DHYANA_MOUSE_UP, 430, 28, DHYANA_BUTTON_MIDDLE);
  c.WaitFor([&] { return !c.mNewWindows.empty(); }, 5, "middle click");
  Check(!c.mNewWindows.empty(), "the middle button asks for a new tab");
  c.Send(DHYANA_MSG_SHUTDOWN, 0);
  double took = 0;
  int code = WaitExit(c.Pid(), 15, &took);
  Check(code == 0, "navigation: host exits after Shutdown (%d, %.1f s)", code,
        took);
}

// Chrome extensions, with one of our own from a store on this machine.
// A picture of the whole page, however much of it is shown.
void TestFullPage(const std::string& aHost, const std::string& aRoot,
                  const char* aOzone) {
  const uint32_t V = 1;
  PageServer pages;
  if (!Check(pages.Start({}), "full page: page server")) return;
  pages.Set("/tall.html",
            "<title>tall</title><style>body{margin:0;height:3000px;"
            "background:linear-gradient(#f00,#00f)}</style><script>"
            "let show=()=>document.title=`at ${scrollY} of ${innerHeight}`;"
            "addEventListener('scroll',show);addEventListener('resize',show);"
            "addEventListener('click',()=>scrollTo(0,1000))</script>");
  Client c;
  if (!Check(c.Spawn(aHost, aRoot, aOzone), "full page: spawn host")) return;
  c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
    DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    dhyana_write_struct(&w, &hello);
    dhyana_write_cstr(&w, "full-page-test");
    dhyana_write_u32(&w, DHYANA_GECKO_UI);
  });
  if (!Check(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (full page)"),
             "full page: HelloReply")) {
    return;
  }
  c.CreateView(V, pages.Url("/tall.html"), 600, 400, 2.0, 0, 0, false);
  c.WaitFor([&] { return c.View(V).title == "tall" && !c.View(V).loading; }, 20,
            "tall page");
  c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
  c.Drain(0.5);
  c.Click(V, 50, 50);
  Check(c.WaitFor([&] { return c.View(V).title == "at 1000 of 400"; }, 5,
                  "it scrolls"),
        "full page: scrolled down (\"%s\")", c.View(V).title.c_str());
  c.Drain(0.5);

  std::string path = gOut + "/full-page.png";
  remove(path.c_str());
  c.SendUICommand(V,
                  "{\"type\":\"savePage\",\"saveId\":7,\"format\":\"png\","
                  "\"path\":\"" +
                      path + "\"}");
  std::string saved = c.WaitUI(V, {"\"saveId\":7"});
  Check(saved.find("\"ok\":true") != saved.npos, "full page: %s",
        saved.c_str());
  uint8_t head[24] = {};
  long size = 0;
  if (FILE* f = fopen(path.c_str(), "rb")) {
    if (fread(head, 1, sizeof head, f) != sizeof head) head[0] = 0;
    fseek(f, 0, SEEK_END);
    size = ftell(f);
    fclose(f);
  }
  auto number = [&](int aAt) {
    return head[aAt] << 24 | head[aAt + 1] << 16 | head[aAt + 2] << 8 |
           head[aAt + 3];
  };
  Check(!memcmp(head, "\x89PNG", 4), "full page: a PNG (%ld bytes)", size);
  Check(number(16) == 1200 && number(20) == 6000,
        "full page: all of it, in device pixels (%dx%d)", number(16),
        number(20));
  c.Drain(0.5);
  Check(c.View(V).title == "at 1000 of 400",
        "full page: the page is as before (\"%s\")", c.View(V).title.c_str());

  c.SendUICommand(V,
                  "{\"type\":\"savePage\",\"saveId\":8,\"format\":\"png\","
                  "\"path\":\"/nonexistent/a.png\"}");
  saved = c.WaitUI(V, {"\"saveId\":8"});
  Check(saved.find("\"ok\":false") != saved.npos,
        "full page: no file, no picture");
}

void TestExtensions(const std::string& aHost, const std::string& aRoot,
                    const char* aOzone) {
#ifdef MOZILLA_OFFICIAL
  Say("SKIP: extensions: a release build only takes them from Google's store");
  return;
#endif
  const std::string id = kTestExtensionId;
  const std::string idPart = "\"id\":\"" + id + "\"";
  auto update = [&](const PageServer& s, const char* aVersion) {
    return "<?xml version='1.0'?><gupdate xmlns='http://www.google.com/update2/response' "
           "protocol='2.0'><app appid='" + id + "'><updatecheck codebase='" +
           s.Url("/" ) + aVersion + ".crx' version='" + aVersion + "'/></app></gupdate>";
  };
  auto bytes = [](const unsigned char* aData, size_t aSize) {
    return std::string(reinterpret_cast<const char*>(aData), aSize);
  };
  PageServer pages;
  if (!Check(pages.Start({{"/one.html", "<title>one</title>one"},
                          {"/two.html", "<title>two</title>two"},
                          {"/three.html", "<title>three</title>three"},
                          {"/secret.html", "<title>secret</title>secret"},
                          {"/0.9.crx", bytes(kTestExtension0, sizeof kTestExtension0)},
                          {"/3.0.crx", bytes(kTestExtension3, sizeof kTestExtension3)},
                          {"/1.0.crx", bytes(kTestExtension1, sizeof kTestExtension1)},
                          {"/2.0.crx", bytes(kTestExtension2, sizeof kTestExtension2)}}),
             "extensions: page server")) {
    return;
  }
  pages.Set("/update.xml", update(pages, "0.9"));
  auto policy = [&](const std::string& aEntry) {
    std::string text = "proxy.mode=direct\ndoh.mode=off\ncookies=1\n";
    if (aEntry == "off") return text;
    return text + "extensions={" + (aEntry.empty() ? "" : "\"" + id + "\":{" + aEntry +
           ",\"testUpdateUrl\":\"" + pages.Url("/update.xml") + "\"}") + "}";
  };
  const std::string kAsked = "\"activeTab\",\"scripting\",\"storage\",\"tabs\"";
  auto start = [&](Client& c, const std::string& aEntry) {
    DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    if (!Check(c.Spawn(aHost, aRoot, aOzone), "extensions: spawn host")) return false;
    c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
      dhyana_write_struct(&w, &hello);
      dhyana_write_cstr(&w, "extensions-test");
      dhyana_write_u32(&w, DHYANA_GECKO_SENDS_POLICY | DHYANA_GECKO_UI);
    });
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy(aEntry));
    return Check(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply (extensions)"),
                 "extensions: host is up");
  };
  auto stop = [&](Client& c) {
    c.Send(DHYANA_MSG_SHUTDOWN, 0);
    double took = 0;
    int code = WaitExit(c.Pid(), 8, &took);
    Check(code == 0, "extensions: host exits cleanly (%d)", code);
    if (code < 0) kill(c.Pid(), SIGKILL);
    c.CloseSocket();
  };
  auto open = [&](Client& c, uint32_t aView, const char* aPage, const char* aTitle,
                  uint32_t aContext = 0, uint32_t aFlags = 0) {
    c.CreateView(aView, pages.Url(aPage), 400, 300, 1.0, aContext, aFlags, false);
    return c.WaitFor([&] { return c.View(aView).title == aTitle; }, 30, aPage);
  };
  auto tab = [&](Client& c, uint32_t aView, int aWindow, int aIndex, bool aActive) {
    c.SendUICommand(aView, "{\"type\":\"extensionTab\",\"windowId\":" +
                               std::to_string(aWindow) + ",\"index\":" +
                               std::to_string(aIndex) + ",\"active\":" +
                               (aActive ? "true" : "false") + "}");
  };
  // Runs a command of popup.js in a view of its own, as Gecko shows a popup.
  uint32_t popup = 100;
  auto run = [&](Client& c, const std::string& aCommand,
                 const std::function<void()>& aMeanwhile = nullptr) {
    uint32_t view = ++popup;
    std::string name = aCommand.substr(0, aCommand.find(','));
    c.CreateView(view, "chrome-extension://" + id + "/popup.html#" + aCommand, 200, 200, 1.0,
                 0, 0, false);
    if (aMeanwhile) aMeanwhile();
    c.WaitFor([&] {
      const std::string& t = c.View(view).title;
      return t.compare(0, name.size(), name) == 0 && t.size() > name.size() &&
             (t[name.size()] == '=' || t[name.size()] == '!');
    }, 20, aCommand.c_str());
    std::string title = c.View(view).title;
    c.Send(DHYANA_MSG_CLOSE_VIEW, view);
    return title;
  };
  auto expect = [&](const std::string& aGot, const std::string& aWanted, const char* aWhat) {
    Check(aGot == aWanted, "extensions: %s (%s)", aWhat, aGot.c_str());
  };

  {
    Client c;
    if (!start(c, "\"enabled\":true")) return;
    c.SendUICommand(0, "{\"type\":\"features\"}");
    if (Contains(c.WaitUI(0, {"\"features\""}), "\"extensions\":false")) {
      Say("SKIP: this CEF has no extension support");
      stop(c);
      return;
    }
    // One that asks for nothing still needs the user, but only a yes. It is
    // installed without any tab.
    c.SendUICommand(0, "{\"type\":\"extensionList\"}");
    std::string none = c.WaitUI(0, {"\"extension\"", "\"version\":\"0.9\""}, 0, 60);
    Check(Contains(none, "\"needsApproval\":true") && Contains(none, "\"enabled\":false") &&
              Contains(none, "\"permissions\":[]"),
          "extensions: one without permissions waits too (%.300s)", none.c_str());
    size_t before = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":true,\"approved\":[]"));
    Check(!c.WaitUI(0, {"\"extension\"", "\"enabled\":true", "\"needsApproval\":false"}, before)
               .empty(),
          "extensions: and runs once approved");
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy(""));
    c.WaitUI(0, {"\"extensionRemoved\"", idPart}, before);
    pages.Set("/update.xml", update(pages, "1.0"));
    before = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":true"));

    // Installing, and the user's approval.
    open(c, 1, "/one.html", "one");
    tab(c, 1, 7, 0, true);
    c.SendUICommand(0, "{\"type\":\"extensionWindow\",\"windowId\":7}");
    std::string e = c.WaitUI(0, {"\"extension\"", idPart}, before, 60);
    Check(Contains(e, "\"needsApproval\":true") && Contains(e, "\"enabled\":false"),
          "extensions: a new one waits for approval");
    Check(Contains(e, kAsked.c_str()) && Contains(e, "Dhyana host test") &&
              Contains(e, "\"version\":\"1.0\"") && !Contains(e, "\"warnings\":[]"),
          "extensions: Gecko hears what it asks for (%.600s)", e.c_str());
    size_t from = before;
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
                  policy("\"enabled\":true,\"approved\":[\"storage\",\"tabs\"]"));
    c.WaitUI(0, {"\"extension\"", idPart}, c.mUIEvents.size());
    c.Drain(1);
    Check(c.UIEvent(0, {"\"extension\"", "\"enabled\":true"}, from).empty() &&
              c.UIEvent(1, {"\"extensionAction\"", "\"badge\":\"1.0\""}).empty(),
          "extensions: approving less than it asks for isn't enough");
    const std::string approved = "\"approved\":[" + kAsked + "]";
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":true," + approved));
    Check(!c.WaitUI(0, {"\"extension\"", "\"enabled\":true", "\"needsApproval\":false"}, from).empty(),
          "extensions: runs once approved");
    Check(!c.WaitUI(1, {"\"extensionAction\"", idPart, "\"badge\":\"1.0\""}).empty(),
          "extensions: its badge is reported");

    // Tabs.
    open(c, 2, "/two.html", "two");
    tab(c, 2, 7, 1, false);
    Check(!c.WaitUI(1, {"\"extensionAction\"", "created:7"}).empty(),
          "extensions: tabs.onCreated");
    expect(run(c, "active"), "active=/one.html self:none",
           "a popup finds the active tab, and isn't one itself");
    expect(run(c, "all"), "all=7/0/true/false/one.html 7/1/false/false/two.html",
           "tabs.query lists the tabs");
    expect(run(c, "match,*://*/two*"), "match=/two.html", "tabs.query by URL");
    tab(c, 1, 7, 0, false);
    tab(c, 2, 7, 1, true);
    Check(!c.WaitUI(2, {"\"extensionAction\"", "activated:7"}).empty(),
          "extensions: tabs.onActivated");
    expect(run(c, "active"), "active=/two.html self:none", "the active tab changed");
    c.SendStr(DHYANA_MSG_LOAD_URI, 2, pages.Url("/two.html?again"));
    Check(!c.WaitUI(2, {"\"extensionAction\"", "complete:/two.html"}).empty(),
          "extensions: tabs.onUpdated");
    from = c.mUIEvents.size();
    expect(run(c, "select,0"), "select=/one.html", "tabs.update answers");
    Check(!c.UIEvent(1, {"\"extensionActivateTab\""}, from).empty(),
          "extensions: Gecko is told to select it");

    // A tab made by the extension: Gecko opens the view and names it.
    std::string made = run(c, "create," + pages.Url("/three.html"), [&] {
      std::string ask = c.WaitUI(0, {"\"extensionCreateTab\"", "/three.html"});
      size_t at = ask.find("\"request\":");
      if (!Check(at != ask.npos && Contains(ask, "\"active\":false"),
                 "extensions: Gecko is asked for a tab")) {
        return;
      }
      int request = atoi(ask.c_str() + at + 10);
      c.CreateView(3, pages.Url("/three.html"), 400, 300, 1.0, 0, 0, false);
      tab(c, 3, 7, 2, false);
      c.SendUICommand(3, "{\"type\":\"extensionCreateTabReply\",\"request\":" +
                             std::to_string(request) + "}");
    });
    expect(made.substr(0, 10), "create=7/2", "tabs.create gets the new tab");
    std::string refused = run(c, "create,http://refused.test/", [&] {
      std::string ask = c.WaitUI(0, {"\"extensionCreateTab\"", "refused.test"});
      c.SendUICommand(0, "{\"type\":\"extensionCreateTabReply\",\"request\":" +
                             std::to_string(atoi(ask.c_str() + ask.find("\"request\":") + 10)) +
                             "}");
    });
    expect(refused.substr(0, 7), "create!", "tabs.create fails if Gecko refuses");
    std::string closed = run(c, "close,2", [&] {
      Check(!c.WaitUI(3, {"\"extensionCloseTab\""}).empty(),
            "extensions: Gecko is asked to close a tab");
      c.Send(DHYANA_MSG_CLOSE_VIEW, 3);
    });
    expect(closed, "close=2", "tabs.remove answers once it is gone");
    Check(!c.WaitUI(1, {"\"extensionAction\"", "removed:7"}).empty(),
          "extensions: tabs.onRemoved");

    // The button.
    expect(run(c, "inject").substr(0, 7), "inject!", "no access to the page without a click");
    c.SendUICommand(2, "{\"type\":\"extensionClick\"," + idPart + "}");
    Check(!c.WaitUI(2, {"\"extensionClicked\"", "/popup.html\""}).empty(),
          "extensions: a click returns the popup");
    expect(run(c, "inject"), "inject=two", "the click gives access to the page");
    expect(run(c, "capture"), "capture=data:image/jpeg", "captureVisibleTab");
    run(c, "nopopup");
    c.SendUICommand(2, "{\"type\":\"extensionClick\"," + idPart + "}");
    Check(!c.WaitUI(2, {"\"extensionAction\"", "clicked:/two.html"}).empty(),
          "extensions: action.onClicked without a popup");

    // A popup says how large it wants to be, within Chromium's limits.
    c.CreateView(50, "chrome-extension://" + id + "/popup.html#active", 25, 25, 1.0, 0, 0, false);
    c.SendUICommand(50, "{\"type\":\"extensionPopup\",\"maxWidth\":800,\"maxHeight\":600}");
    Check(!c.WaitUI(50, {"\"extensionPopupSize\"", "\"height\":130", "\"width\":240"}).empty(),
          "extensions: a popup reports its size");
    c.Send(DHYANA_MSG_CLOSE_VIEW, 50);
    c.CreateView(51, "chrome-extension://" + id + "/popup.html#grow", 25, 25, 1.0, 0, 0, false);
    c.SendUICommand(51, "{\"type\":\"extensionPopup\",\"maxWidth\":800,\"maxHeight\":600}");
    Check(!c.WaitUI(51, {"\"extensionPopupSize\"", "\"width\":800"}).empty(),
          "extensions: which has a limit");
    c.Send(DHYANA_MSG_CLOSE_VIEW, 51);

    // Clearing every site's data leaves the extension's own.
    expect(run(c, "keep,it"), "keep=it", "an extension stores something");
    c.mClearDone.reset();
    c.SendPrivacy(DHYANA_MSG_CLEAR_DATA, 77, 0, "context=0\nkinds=storage,cookies\nsite=\nfrom=0");
    c.WaitFor([&] { return c.mClearDone.has_value(); }, 30, "ClearDataDone (extensions)");
    expect(run(c, "kept"), "kept=it", "it survives clearing all sites");

    // Private views, only if the user allows it.
    open(c, 4, "/secret.html", "secret", 0, DHYANA_CONTEXT_PRIVATE);
    tab(c, 4, 8, 0, true);
    Check(!Contains(run(c, "all"), "secret"), "extensions: private tabs are hidden");
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
                  policy("\"enabled\":true,\"private\":true," + approved));
    c.WaitUI(0, {"\"extension\"", "\"privateAllowed\":true"});
    c.Drain(1);
    Check(Contains(run(c, "all"), "secret"), "extensions: unless allowed there");

    // Other containers have it too, with data of their own.
    open(c, 5, "/one.html", "one", 3);
    Check(!c.WaitUI(0, {"\"extension\"", "\"userContextId\":3", "\"enabled\":true"}, 0, 60)
               .empty(),
          "extensions: a container gets it, approved");

    from = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":false," + approved));
    Check(!c.WaitUI(0, {"\"extension\"", "\"enabled\":false"}, from).empty(),
          "extensions: disabling");
    from = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":true," + approved));
    Check(!c.WaitUI(0, {"\"extension\"", "\"enabled\":true"}, from).empty(),
          "extensions: enabling");

    // An update that asks for more.
    pages.Set("/update.xml", update(pages, "2.0"));
    from = c.mUIEvents.size();
    run(c, "update");
    e = c.WaitUI(0, {"\"extension\"", "\"version\":\"2.0\"", "\"userContextId\":0"}, from, 60);
    Check(Contains(e, "\"needsApproval\":true") && Contains(e, "\"enabled\":false") &&
              Contains(e, "\"history\""),
          "extensions: an update that asks for more waits (%.500s)", e.c_str());
    stop(c);
  }
  {
    // Chromium itself would grant it now.
    Client c;
    if (!start(c, "\"enabled\":true,\"approved\":[" + kAsked + "]")) return;
    open(c, 1, "/one.html", "one");
    tab(c, 1, 7, 0, true);
    std::string e = c.WaitUI(0, {"\"extension\"", "\"version\":\"2.0\""});
    c.Drain(2);
    Check(Contains(e, "\"needsApproval\":true") &&
              c.UIEvent(0, {"\"extension\"", "\"enabled\":true"}).empty(),
          "extensions: it still waits after a restart");
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0,
                  policy("\"enabled\":true,\"approved\":[\"history\"," + kAsked + "]"));
    Check(!c.WaitUI(1, {"\"extensionAction\"", "\"badge\":\"2.0\""}).empty(),
          "extensions: and runs once approved");
    stop(c);
  }
  {
    Client c;
    if (!start(c, "off")) return;
    c.CreateView(1, "chrome-extension://" + id + "/popup.html#all", 200, 200, 1.0, 0, 0, false);
    c.Drain(3);
    Check(c.View(1).title.compare(0, 4, "all=") != 0, "extensions: none runs while the feature is off");
    stop(c);
  }
  {
    Client c;
    if (!start(c, "\"enabled\":true,\"approved\":[\"history\"," + kAsked + "]")) return;
    open(c, 1, "/one.html", "one");
    tab(c, 1, 7, 0, true);
    Check(!c.WaitUI(1, {"\"extensionAction\"", "\"badge\":\"2.0\""}).empty(),
          "extensions: it is back with the feature");
    size_t from = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy(""));
    Check(!c.WaitUI(0, {"\"extensionRemoved\"", idPart}, from, 60).empty(),
          "extensions: removing");

    // One that asks for something never allowed.
    pages.Set("/update.xml", update(pages, "3.0"));
    from = c.mUIEvents.size();
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy("\"enabled\":true"));
    std::string e = c.WaitUI(0, {idPart, "\"extension"}, from, 60);
    Check(Contains(e, "\"extensionFailed\"") && Contains(e, "\"reason\":18"),
          "extensions: a blocked permission stops it (%.500s)", e.c_str());
    stop(c);
  }
}

}  // namespace

std::string ReadProc(pid_t aPid, const char* aFile) {
  std::string path = "/proc/" + std::to_string(aPid) + "/" + aFile, out;
  if (FILE* f = fopen(path.c_str(), "re")) {
    char buf[65536];
    while (size_t n = fread(buf, 1, sizeof buf, f)) out.append(buf, n);
    fclose(f);
  }
  return out;
}

// The vendor files that keep NVIDIA's libraries from being loaded.
void TestVendorFiles(const std::string& aRoot) {
  std::string dir = aRoot + "/vendors";
  mkdir(dir.c_str(), 0755);
  auto write = [&](const char* aName, const char* aText) {
    if (FILE* f = fopen((dir + "/" + aName).c_str(), "w")) {
      fputs(aText, f);
      fclose(f);
    }
  };
  write("10_nvidia.json", "{\"library_path\": \"libEGL_nvidia.so.0\"}");
  write("20_other.json", "{\"library_path\": \"libGLX_nvidia.so.0\"}");
  write("60_b.json", "{\"library_path\": \"libb.so\"}");
  write("50_mesa.json", "{\"library_path\": \"libEGL_mesa.so.0\"}");
  write("readme.txt", "no");
  std::string files =
      dhyana::VendorFilesWithoutNvidia({"/nonexistent", dir});
  Check(files == dir + "/50_mesa.json:" + dir + "/60_b.json",
        "vendor files without NVIDIA's: %s", files.c_str());
  Check(dhyana::VendorFilesWithoutNvidia({"/nonexistent"}).empty(),
        "no vendor files where there are none");
  Check(dhyana::DrmDriver("").empty() && dhyana::DrmDriver("/dev/null").empty(),
        "no driver without a card");
}

// The host opens the card it was told to use and no other, and it and its
// helpers stay clear of NVIDIA's libraries unless that card is NVIDIA's.
void TestOnlyNamedCard(pid_t aHost) {
  const char* env = getenv("DHYANA_CEF_RENDER_NODE");
  const std::string node = env ? env : "";
  const bool nvidia = dhyana::DrmDriver(node.c_str()) == "nvidia";
  int looked = 0;
  std::string wrong;
  DIR* proc = opendir("/proc");
  while (dirent* e = proc ? readdir(proc) : nullptr) {
    pid_t pid = atoi(e->d_name);
    if (pid <= 0) continue;
    std::string stat = ReadProc(pid, "stat");
    size_t paren = stat.rfind(')');
    int parent = 0;
    if (paren != std::string::npos) {
      sscanf(stat.c_str() + paren + 1, " %*c %d", &parent);
    }
    if (pid != aHost && parent != aHost) continue;
    std::string fds = "/proc/" + std::to_string(pid) + "/fd";
    DIR* d = opendir(fds.c_str());
    while (dirent* fd = d ? readdir(d) : nullptr) {
      char target[PATH_MAX];
      ssize_t n = readlink((fds + "/" + fd->d_name).c_str(), target,
                           sizeof target - 1);
      std::string file(target, n > 0 ? size_t(n) : 0);
      bool card = file.rfind("/dev/dri/", 0) == 0;
      bool nvidiaFile = file.rfind("/dev/nvidia", 0) == 0;
      if ((card && file != node) || (nvidiaFile && !nvidia)) {
        wrong += " " + file;
      }
    }
    if (d) closedir(d);
    // Empty for the sandboxed helpers.
    std::string maps = ReadProc(pid, "maps");
    looked += !maps.empty();
    for (const char* lib : {"libEGL_nvidia", "libGLX_nvidia", "libnvidia-"}) {
      if (!nvidia && maps.find(lib) != std::string::npos) {
        wrong += std::string(" ") + lib;
      }
    }
  }
  if (proc) closedir(proc);
  Check(looked > 0 && wrong.empty(),
        "%d processes use card '%s' and nothing of another:%s", looked,
        node.c_str(), wrong.c_str());
}

int main(int argc, char* argv[]) {
  std::string host;
  bool shared = false, offline = false, fences = false;
  bool codecsOnly = false, onlyAx = false, onlyTrackers = false;
  bool onlyFindKeys = false;
  bool onlyNavigation = false;
  bool onlyFullPage = false;
  bool onlyFingerprinting = false;
  bool onlyExtensions = false;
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
    else if (!strcmp(argv[i], "--find-keys"))
      onlyFindKeys = true;
    else if (!strcmp(argv[i], "--navigation"))
      onlyNavigation = true;
    else if (!strcmp(argv[i], "--full-page"))
      onlyFullPage = true;
    else if (!strcmp(argv[i], "--trackers")) onlyTrackers = true;
    else if (!strcmp(argv[i], "--fingerprinting")) onlyFingerprinting = true;
    else if (!strcmp(argv[i], "--extensions")) onlyExtensions = true;
    else if (!strcmp(argv[i], "--verbose")) gVerbose = true;
  }
  if (host.empty()) {
    fprintf(stderr, "usage: %s --host=<dhyana-cef-host> [--out=dir] [--shared] [--fences] "
                    "[--offline] [--accessibility] [--trackers] [--fingerprinting] "
                    "[--extensions] [--verbose]\n", argv[0]);
    return 2;
  }
  signal(SIGPIPE, SIG_IGN);
  mkdir(gOut.c_str(), 0755);
  char rootTmpl[] = "/tmp/dhyana-cef-host-test-XXXXXX";
  std::string root = mkdtemp(rootTmpl);
  // Each run's profiles take 150 MB, often of memory.
  struct RemoveRoot {
    std::string mPath;
    ~RemoveRoot() { RemoveAll(mPath); }
    static void RemoveAll(const std::string& aPath) {
      struct stat info;
      if (!lstat(aPath.c_str(), &info) && S_ISDIR(info.st_mode)) {
        if (DIR* dir = opendir(aPath.c_str())) {
          while (dirent* entry = readdir(dir)) {
            std::string name = entry->d_name;
            if (name != "." && name != "..") RemoveAll(aPath + "/" + name);
          }
          closedir(dir);
        }
      }
      remove(aPath.c_str());
    }
  } removeRoot{root};
  root += "/engines/blink";
  const char* display = getenv("DISPLAY");
  const char* ozone = display && *display ? "x11" : "headless";
  Say("host %s, root %s, ozone %s%s", host.c_str(), root.c_str(), ozone,
      shared ? ", wants shared textures" : "");

  // The host only takes extensions from this machine with this set.
  setenv("DHYANA_CEF_HOST_TEST_EXTENSIONS", "1", 1);
  if (onlyExtensions || onlyFindKeys || onlyNavigation || onlyFullPage) {
    if (onlyExtensions) TestExtensions(host, root, ozone);
    if (onlyFindKeys) TestFindKeys(host, root, ozone);
    if (onlyNavigation) TestNavigation(host, root, ozone);
    if (onlyFullPage) TestFullPage(host, root, ozone);
    printf("\n%d/%d checks passed\n", gChecks - gFailures, gChecks);
    return gFailures ? 1 : 0;
  }
  if (onlyTrackers || onlyFingerprinting) {
    if (onlyTrackers) TestTrackers(host, root, ozone);
    if (onlyTrackers) TestStandIns(host, root, ozone);
    if (onlyTrackers) TestStripping(host, root, ozone);
    if (onlyTrackers) TestSiteCookies(host, root, ozone);
    if (onlyTrackers) TestBounces(host, root, ozone);
    if (onlyFingerprinting) TestFingerprinting(host, root, ozone);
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

  TestVendorFiles(gOut);

  Client c;
  double t0 = Now();
  if (!Check(c.Spawn(host, root, ozone), "spawn host")) return 1;

  // 1. Hello
  DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
  c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
    dhyana_write_struct(&w, &hello);
    dhyana_write_cstr(&w, "dhyana-cef-host-test");
    dhyana_write_u32(&w, DHYANA_GECKO_PIP | (fences ? DHYANA_GECKO_FRAME_FENCES : 0u));
  });
  CHECK_AFTER(c.WaitFor([&] { return c.mHello; }, 30, "HelloReply"),
        "HelloReply after %.0f ms", (Now() - t0) * 1000);
  if (!c.mHello) return 1;
  TestOnlyNamedCard(c.Pid());
  if (shared && !c.mShared) Say("host has no shared texture support; CPU path only");
  bool useShared = shared && c.mShared;

  // 1b. A tab closed while Chromium still starts doesn't take the host along.
  {
    const uint32_t A = 90, B = 91;
    c.CreateView(A, pages.Url("/target.html"), 400, 300, 1.0, 0, 0, false);
    c.Send(DHYANA_MSG_CLOSE_VIEW, A);
    c.CreateView(B, pages.Url("/animated.html"), 400, 300, 1.0, 0, 0, false);
    CHECK_AFTER(c.WaitFor([&] { return c.View(B).title == "animated"; }, 30,
                          "a page after an early close"),
                "closing a view before its browser exists leaves the others");
    c.Send(DHYANA_MSG_CLOSE_VIEW, B);
  }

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
      if (k.patchedOnly && !plays && !(c.mCaps & DHYANA_CAP_DEVTOOLS)) {
        Say("%s doesn't play in stock CEF", k.what);
      } else {
        Check(plays, "%s plays (%s)", k.what, k.file);
      }
    }
    Say("%s", got.c_str());
    c.Send(DHYANA_MSG_CLOSE_VIEW, K);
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
    c.Send(DHYANA_MSG_SHUTDOWN, 0);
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
    Check(c.View(V).dmabufSetups[0] == int(DHYANA_DMABUF_RING),
          "dmabuf ring of %d slots, %dx%d", c.View(V).dmabufSetups[0],
          c.View(V).dmabufW, c.View(V).dmabufH);
    Check(c.View(V).dmabufReadbacks > 0, "dmabuf slots map and read back (%d)",
          c.View(V).dmabufReadbacks);
    if (fences) {
      Check(c.View(V).fences > 0 && c.View(V).framesWithoutFence == 0,
            "with DHYANA_GECKO_FRAME_FENCES every FrameDmabuf has a fence (%d, %d without)",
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
    c.SendStr(DHYANA_MSG_LOAD_URI, V, "https://en.wikipedia.org/wiki/Chromium_(web_browser)");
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
    c.Send(DHYANA_MSG_GO_BACK, V);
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
    c.SendStruct(DHYANA_MSG_SET_SIZE, V, DhyanaSetSize{800, 600, 2.0});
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
    c.SendStruct(DHYANA_MSG_SET_SIZE, V, DhyanaSetSize{1024, 768, 1.0});
    c.WaitFor([&] { return c.View(V).shm[0].w == 1024; }, 15, "1024x768 again");
  }

  // 7. Input: click a link, type into a field, IME, a <select> popup, wheel.
  c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/input.html"));
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "input-ready" && !c.View(V).loading; },
                  30, "input page"),
        "input page loaded");
  c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
  c.Drain(0.5);
  c.Mouse(V, DHYANA_MOUSE_MOVE, 100, 100, DHYANA_BUTTON_NONE, 0);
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
  c.Send(DHYANA_MSG_IME_SET_COMPOSITION, V, [&](DhyanaWriter& w) {
    DhyanaImeSetComposition sc{1};
    dhyana_write_struct(&w, &sc);
    dhyana_write_cstr(&w, "\xe3\x81\x82");  // あ
  });
  c.Drain(0.3);
  c.SendStr(DHYANA_MSG_IME_COMMIT, V, "\xe3\x81\x82");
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

  DhyanaWheel wheel{500, 600, 0, 3, DHYANA_WHEEL_DELTA_LINE, 0};
  c.SendStruct(DHYANA_MSG_WHEEL, V, wheel);
  CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "scrolled"; }, 10, "scroll"),
        "wheel scrolls the page");

  // 7a. Accessibility.
  TestAccessibility(c, pages, V, useShared);

  // 7b. Context menus: link, selection, <input>; select-all, copy, paste.
  {
    c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/menu.html"));
    CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "menu-ready" && !c.View(V).loading; },
                          30, "menu page"),
                "menu page loaded");
    int f0 = c.View(V).frames[0];
    c.WaitFor([&] { return c.View(V).frames[0] > f0; }, 5, "menu page frame");
    c.Drain(0.3);

    const ContextMenu* m = c.OpenMenu(V, 40, 35);
    if (Check(m != nullptr, "right-click on a link sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHYANA_CM_TYPE_LINK) && (cm.m.typeFlags & DHYANA_CM_TYPE_PAGE) &&
                Contains(cm.linkUrl, "/target.html"),
            "link menu: type %#x, linkUrl %s", cm.m.typeFlags, cm.linkUrl.c_str());
      Check(Contains(cm.pageUrl, "/menu.html") && Contains(cm.frameUrl, "/menu.html"),
            "link menu: pageUrl %s, frameUrl %s", cm.pageUrl.c_str(), cm.frameUrl.c_str());
      Check(cm.m.x == 40 && cm.m.y == 35, "menu x/y match the mouse (%g,%g)", cm.m.x, cm.m.y);
      c.MenuCommand(V, cm.m.requestId, DHYANA_CM_CANCEL);
      c.Drain(0.3);
    }

    // A selection: double-click a word, then right-click it.
    c.Mouse(V, DHYANA_MOUSE_MOVE, 60, 140, DHYANA_BUTTON_NONE, 0);
    c.Mouse(V, DHYANA_MOUSE_DOWN, 60, 140, DHYANA_BUTTON_LEFT, 1);
    c.Mouse(V, DHYANA_MOUSE_UP, 60, 140, DHYANA_BUTTON_LEFT, 1);
    c.Mouse(V, DHYANA_MOUSE_DOWN, 60, 140, DHYANA_BUTTON_LEFT, 2);
    c.Mouse(V, DHYANA_MOUSE_UP, 60, 140, DHYANA_BUTTON_LEFT, 2);
    c.Drain(0.3);
    m = c.OpenMenu(V, 60, 140);
    if (Check(m != nullptr, "right-click on a selection sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHYANA_CM_TYPE_SELECTION) && cm.selection == "selectme" &&
                (cm.m.editFlags & DHYANA_CM_EDIT_CAN_COPY) &&
                !(cm.m.typeFlags & DHYANA_CM_TYPE_LINK),
            "selection menu: type %#x, edit %#x, selection \"%s\"", cm.m.typeFlags,
            cm.m.editFlags, cm.selection.c_str());
      c.MenuCommand(V, cm.m.requestId, DHYANA_CM_CANCEL);
      c.Drain(0.3);
    }

    // <input>: editable; select all, copy, then paste into the other input.
    c.Click(V, 200, 245);
    c.Drain(0.3);
    m = c.OpenMenu(V, 200, 245);
    if (Check(m != nullptr, "right-click on an <input> sends ContextMenu")) {
      ContextMenu cm = *m;
      Check((cm.m.typeFlags & DHYANA_CM_TYPE_EDITABLE) &&
                (cm.m.editFlags & DHYANA_CM_EDIT_CAN_SELECT_ALL),
            "input menu: type %#x, edit %#x (editable, can select all)", cm.m.typeFlags,
            cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHYANA_CM_SELECT_ALL);
      c.Drain(0.3);
    }
    m = c.OpenMenu(V, 200, 245);
    if (Check(m != nullptr, "second menu on the <input>")) {
      ContextMenu cm = *m;
      Check(cm.selection == "copy me" && (cm.m.editFlags & DHYANA_CM_EDIT_CAN_COPY),
            "select-all selected the field (selection \"%s\", edit %#x)",
            cm.selection.c_str(), cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHYANA_CM_COPY);
      c.Drain(0.3);
    }
    c.Click(V, 200, 345);
    c.Drain(0.3);
    m = c.OpenMenu(V, 200, 345);
    if (Check(m != nullptr, "menu on the empty <input>")) {
      ContextMenu cm = *m;
      Check(cm.m.editFlags & DHYANA_CM_EDIT_CAN_PASTE, "clipboard has the copy (edit %#x)",
            cm.m.editFlags);
      c.MenuCommand(V, cm.m.requestId, DHYANA_CM_PASTE);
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
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{0});
        c.MenuCommand(V, id, DHYANA_CM_SELECT_ALL);
        c.Drain(0.3);
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
        c.Drain(0.2);
      }
      m = c.OpenMenu(V, 300, 245);
      if (Check(m != nullptr, "second menu on #a")) {
        Check(m->selection == "copy me", "unfocused SELECT_ALL worked (selection \"%s\")",
              m->selection.c_str());
        uint32_t id = m->m.requestId;
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{0});
        c.MenuCommand(V, id, DHYANA_CM_COPY);
        c.Drain(0.3);
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
        c.Drain(0.2);
      }
      c.Click(V, 400, 345);  // caret at the end of #b's "copy me"
      c.Drain(0.3);
      m = c.OpenMenu(V, 400, 345);
      if (Check(m != nullptr, "menu on #b for the unfocused paste")) {
        uint32_t id = m->m.requestId;
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{0});
        c.MenuCommand(V, id, DHYANA_CM_PASTE);
        c.Drain(0.3);
        c.SendStruct(DHYANA_MSG_SET_FOCUS, V, DhyanaBool{1});
        CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "pasted:copy mecopy me"; }, 5,
                              "unfocused paste"),
                    "copy + paste while unfocused (title \"%s\")", c.View(V).title.c_str());
      }
    }

    // An image: media type and srcUrl.
    m = c.OpenMenu(V, 70, 470);
    if (Check(m != nullptr, "right-click on an <img> sends ContextMenu")) {
      Check((m->m.typeFlags & DHYANA_CM_TYPE_MEDIA) && m->m.mediaType == DHYANA_CM_MEDIA_IMAGE &&
                m->srcUrl.compare(0, 15, "data:image/png;") == 0,
            "image menu: type %#x, media %u, src %.30s", m->m.typeFlags, m->m.mediaType,
            m->srcUrl.c_str());
      c.MenuCommand(V, m->m.requestId, DHYANA_CM_CANCEL);
      c.Drain(0.3);
    }

    // View source goes through NEW_WINDOW_REQUEST.
    m = c.OpenMenu(V, 600, 600);
    if (Check(m != nullptr, "menu for view-source")) {
      c.mNewWindows.clear();
      c.MenuCommand(V, m->m.requestId, DHYANA_CM_VIEW_SOURCE);
      CHECK_AFTER(c.WaitFor([&] { return !c.mNewWindows.empty(); }, 5, "view-source request"),
                  "VIEW_SOURCE sends NewWindowRequest");
      if (!c.mNewWindows.empty()) {
        NewWindow nw = c.mNewWindows.back();
        Check(nw.url.compare(0, 12, "view-source:") == 0 && Contains(nw.url, "/menu.html") &&
                  nw.disposition == "new-foreground-tab",
              "  ... for %s (%s)", nw.url.c_str(), nw.disposition.c_str());
        c.SendStruct(DHYANA_MSG_NEW_WINDOW_REPLY, V, DhyanaNewWindowReply{nw.requestId, 0, 0});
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
        Check(cm.m.typeFlags & DHYANA_CM_TYPE_EDITABLE, "  ... for the focused <input> (type %#x)",
              cm.m.typeFlags);
        c.MenuCommand(V, cm.m.requestId, DHYANA_CM_CANCEL);
        c.Drain(0.3);
      }
      before = c.mMenus.size();
      c.Key(V, DHYANA_KEY_DOWN, "Shift", "ShiftLeft", 16, "", DHYANA_MOD_SHIFT);
      c.Press(V, "F10", 121, DHYANA_MOD_SHIFT);
      c.Key(V, DHYANA_KEY_UP, "Shift", "ShiftLeft", 16, "", 0);
      CHECK_AFTER(c.WaitFor([&] { return c.mMenus.size() > before; }, 5, "Shift+F10"),
                  "Shift+F10 opens a menu");
      if (c.mMenus.size() > before) {
        c.MenuCommand(V, c.mMenus.back().m.requestId, DHYANA_CM_CANCEL);
        c.Drain(0.3);
      }
    }

    // A menu left open is dropped on navigation, and a late answer is ignored.
    m = c.OpenMenu(V, 600, 600);
    if (Check(m != nullptr, "menu on the page background")) {
      uint32_t id = m->m.requestId;
      Check((m->m.typeFlags & DHYANA_CM_TYPE_PAGE) &&
                !(m->m.typeFlags & (DHYANA_CM_TYPE_LINK | DHYANA_CM_TYPE_SELECTION |
                                    DHYANA_CM_TYPE_EDITABLE | DHYANA_CM_TYPE_MEDIA)),
            "page menu: type %#x", m->m.typeFlags);
      c.mMenusClosed.clear();
      c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/target.html"));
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
      c.MenuCommand(V, id, DHYANA_CM_BACK);
      c.Drain(1.0);
      Check(Contains(c.View(V).url, "/target.html"), "a stale BACK is ignored (url %s)",
            c.View(V).url.c_str());
      // A real one works.
      f0 = c.View(V).frames[0];
      c.WaitFor([&] { return c.View(V).frames[0] > f0; }, 5, "target frame");
      m = c.OpenMenu(V, 300, 300);
      if (Check(m != nullptr, "menu on the target page")) {
        c.MenuCommand(V, m->m.requestId, DHYANA_CM_BACK);
        CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "menu-ready"; }, 10, "back"),
                    "BACK from the menu (title \"%s\")", c.View(V).title.c_str());
      }
    }

    // x/y stay CSS px at 2x.
    if (!useShared) {
      c.SendStruct(DHYANA_MSG_SET_SIZE, V, DhyanaSetSize{1024, 768, 2.0});
      c.WaitFor([&] { return c.View(V).shm[0].w == 2048; }, 15, "2048x1536");
      c.Drain(0.3);
      m = c.OpenMenu(V, 40, 35);
      if (Check(m != nullptr, "menu at 2x")) {
        Check(m->m.x == 40 && m->m.y == 35 && (m->m.typeFlags & DHYANA_CM_TYPE_LINK),
              "at 2x the menu is at the mouse's CSS px (%g,%g, type %#x)", m->m.x, m->m.y,
              m->m.typeFlags);
        // Hiding the view drops it.
        c.mMenusClosed.clear();
        c.SendStruct(DHYANA_MSG_SET_ACTIVE, V, DhyanaBool{0});
        CHECK_AFTER(c.WaitFor([&] { return !c.mMenusClosed.empty(); }, 5, "closed on hide"),
                    "SetActive(false) drops the menu");
        c.SendStruct(DHYANA_MSG_SET_ACTIVE, V, DhyanaBool{1});
      }
      c.SendStruct(DHYANA_MSG_SET_SIZE, V, DhyanaSetSize{1024, 768, 1.0});
      c.WaitFor([&] { return c.View(V).shm[0].w == 1024; }, 15, "1024x768 again");
    }
  }

  // 7c. DevTools: one more windowless view, Gecko's id. Needs a CEF with
  // CEF_HAS_OSR_DEVTOOLS; the host advertises DHYANA_CAP_DEVTOOLS only then.
  if (!(c.mCaps & DHYANA_CAP_DEVTOOLS)) {
    Say("SKIP DevTools: host doesn't advertise DHYANA_CAP_DEVTOOLS (capabilities %#x)",
         c.mCaps);
  } else {
    auto showDevTools = [&](uint32_t aInspected, uint32_t aId, double aX, double aY) {
      DhyanaShowDevTools d{};
      d.cssWidth = 900;
      d.cssHeight = 500;
      d.devicePixelRatio = 1.0;
      d.inspectX = aX;
      d.inspectY = aY;
      d.devtoolsViewId = aId;
      d.wantsShared = useShared;
      d.frameRate = 60;
      c.SendStruct(DHYANA_MSG_SHOW_DEVTOOLS, aInspected, d);
    };
    const uint32_t D = 40;
    showDevTools(V, D, DHYANA_DEVTOOLS_NO_POINT, DHYANA_DEVTOOLS_NO_POINT);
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
    c.SendStruct(DHYANA_MSG_SET_FOCUS, D, DhyanaBool{1});
    c.Click(D, 200, 15);
    c.SendStruct(DHYANA_MSG_SET_SIZE, D, DhyanaSetSize{700, 400, 1.0});
    CHECK_AFTER(c.WaitFor(
                    [&] {
                      return c.View(D).frames[0] > f0 &&
                             (useShared || c.View(D).shm[0].w == 700);
                    },
                    10, "DevTools resize"),
                "DevTools takes input and SetSize (%dx%d)", c.View(D).shm[0].w,
                c.View(D).shm[0].h);
    c.SendStruct(DHYANA_MSG_SET_FOCUS, D, DhyanaBool{0});

    // Again, with a point: no second view, the open one inspects.
    showDevTools(V, D + 1, 40, 35);
    c.Drain(1.0);
    Check(!c.View(D + 1).created && !c.View(D).closed,
          "a second ShowDevTools reuses the open DevTools");

    c.Send(DHYANA_MSG_CLOSE_DEVTOOLS, V);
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
    c.Send(DHYANA_MSG_CLOSE_VIEW, D + 2);
    c.Drain(1.0);
    Check(!c.View(D + 2).closed, "CloseView(devtools) sends no ViewClosed");
    showDevTools(V, D + 3, DHYANA_DEVTOOLS_NO_POINT, DHYANA_DEVTOOLS_NO_POINT);
    CHECK_AFTER(c.WaitFor([&] { return c.View(D + 3).created; }, 20, "DevTools after CloseView"),
                "  ... and DevTools opens again after it");

    // Closing the inspected view takes DevTools with it.
    const uint32_t I = 50;
    c.CreateView(I, pages.Url("/menu.html"), 600, 400, 1.0, 0, DHYANA_CONTEXT_PRIVATE, useShared);
    c.WaitFor([&] { return c.View(I).created && c.View(I).title == "menu-ready"; }, 20,
              "private view for DevTools");
    showDevTools(I, I + 1, DHYANA_DEVTOOLS_NO_POINT, DHYANA_DEVTOOLS_NO_POINT);
    CHECK_AFTER(c.WaitFor([&] { return c.View(I + 1).created && c.View(I + 1).frames[0] > 0; },
                          20, "private DevTools"),
                "DevTools for a private view");
    c.Send(DHYANA_MSG_CLOSE_VIEW, I);
    CHECK_AFTER(c.WaitFor([&] { return c.View(I + 1).closed; }, 10, "DevTools follows"),
                "closing the inspected view closes its DevTools (ViewClosed)");
    // DevTools of view V (D+3) is still open; it goes at Shutdown.
  }

  // 7d. Vsync-driven frames: a view created with
  // DHYANA_VIEW_EXTERNAL_BEGIN_FRAME paints only on BEGIN_FRAME.
  {
    Check((c.mCaps & DHYANA_CAP_EXTERNAL_BEGIN_FRAME) && (c.mCaps & DHYANA_CAP_SET_FRAME_RATE),
          "HelloReply advertises BEGIN_FRAME and SET_FRAME_RATE (capabilities %#x)", c.mCaps);
    const uint32_t E = 60;
    c.CreateView(E, pages.Url("/menu.html"), 400, 300, 1.0, 0, 0, useShared,
                 DHYANA_VIEW_EXTERNAL_BEGIN_FRAME);
    CHECK_AFTER(c.WaitFor([&] { return c.View(E).created; }, 20, "vsync view"),
                "ViewCreated with viewFlags after the url");
    c.Drain(2.0);
    Check(c.View(E).frames[0] == 0, "no frames without BEGIN_FRAME (%d)", c.View(E).frames[0]);
    auto beginFrames = [&](uint32_t aView, double aSeconds, int aHz) {
      double end = Now() + aSeconds;
      while (Now() < end) {
        c.Send(DHYANA_MSG_BEGIN_FRAME, aView);
        c.Drain(1.0 / aHz);  // Pump is private
      }
    };
    beginFrames(E, 2.0, 60);
    Check(c.View(E).frames[0] > 0, "BEGIN_FRAME produces frames (%d)", c.View(E).frames[0]);
    c.SendStruct(DHYANA_MSG_SET_FRAME_RATE, E, DhyanaSetFrameRate{144});
    c.SendStruct(DHYANA_MSG_SET_FRAME_RATE, E, DhyanaSetFrameRate{0});  // clamped to 1
    c.SendStruct(DHYANA_MSG_SET_FRAME_RATE, E, DhyanaSetFrameRate{60});
    c.SendStruct(DHYANA_MSG_SET_SIZE, E, DhyanaSetSize{500, 350, 1.0});
    int before = c.View(E).frames[0];
    beginFrames(E, 2.0, 60);
    Check(c.View(E).frames[0] > before, "SET_FRAME_RATE, then a resize repaints on BEGIN_FRAME (%d)",
          c.View(E).frames[0] - before);
    // Harmless: BEGIN_FRAME to a view CEF drives itself, an unknown type.
    c.Send(DHYANA_MSG_BEGIN_FRAME, V);
    c.SendStruct(DHYANA_MSG_SET_FRAME_RATE, V, DhyanaSetFrameRate{60});
    c.Send(63, V);
    c.Send(DHYANA_MSG_CLOSE_VIEW, E);
    c.Drain(0.5);
    Check(!c.mEof, "host ignores BEGIN_FRAME without the flag and unknown types");
  }

  // 7e. Device choosers, with whatever devices this machine has.
  if (!(c.mCaps & DHYANA_CAP_DEVICE_CHOOSER)) {
    Say("this CEF has no device choosers (stock build); skipping them");
  } else {
    struct Api {
      const char* name;
      uint32_t kind;
    } apis[] = {{"usb", DHYANA_DC_KIND_USB},
                {"hid", DHYANA_DC_KIND_HID},
                {"serial", DHYANA_DC_KIND_SERIAL},
                {"bluetooth", DHYANA_DC_KIND_BLUETOOTH}};
    const uint32_t W = 60;
    c.CreateView(W, "about:blank", 800, 600, 1.0, 0, DHYANA_CONTEXT_PRIVATE, useShared);
    c.WaitFor([&] { return c.View(W).created; }, 10, "device view");
    auto reply = [&](uint32_t aRequest, uint32_t aAction, uint32_t aOption) {
      c.SendStruct(DHYANA_MSG_DEVICE_CHOOSER_REPLY, W,
                   DhyanaDeviceChooserReply{aRequest, aAction, aOption});
    };
    auto load = [&](const std::string& aApi) {
      // Through another page, so that a new fragment is a new document.
      c.SendStr(DHYANA_MSG_LOAD_URI, W, "about:blank");
      c.WaitFor([&] { return Contains(c.View(W).url, "about:blank"); }, 10, "blank page");
      c.SendStr(DHYANA_MSG_LOAD_URI, W, pages.Url("/devices.html") + "#" + aApi);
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
      if (!options.empty() && api.kind != DHYANA_DC_KIND_SERIAL) {
        Check(!(c.mChoosers.back().m.state & DHYANA_DC_STATE_ADAPTER_OFF),
              "  devices are listed, so the adapter is not reported off");
      }

      // An id that doesn't exist must not grant a neighbour.
      std::string error = std::string("err:") + api.name + ":NotFoundError";
      reply(request, DHYANA_DC_REPLY_SELECT, 0xFFFFFF);
      CHECK_AFTER(c.WaitFor([&] { return c.View(W).title == error; }, 5, "rejection"),
                  "  selecting an unknown device rejects (\"%s\")", c.View(W).title.c_str());

      dc = open(api.name);
      if (!Check(dc != nullptr, "  the chooser shows again")) continue;
      reply(dc->m.requestId, DHYANA_DC_REPLY_CANCEL, 0);
      CHECK_AFTER(c.WaitFor([&] { return c.View(W).title == error; }, 5, "cancel"),
                  "  cancel rejects (\"%s\")", c.View(W).title.c_str());

      // Bluetooth pairing depends on what is nearby: not selected here.
      if (options.empty() || api.kind == DHYANA_DC_KIND_BLUETOOTH) {
        Say("  %s: nothing selected here", api.name);
        continue;
      }
      dc = open(api.name);
      if (!Check(dc != nullptr, "  the chooser shows a third time")) continue;
      c.WaitFor([&] { return !c.mChoosers.back().options.empty(); }, 5, "a device");
      if (c.mChoosers.back().options.empty()) continue;
      reply(c.mChoosers.back().m.requestId, DHYANA_DC_REPLY_SELECT,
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
      c.SendStr(DHYANA_MSG_LOAD_URI, W, pages.Url("/target.html"));
      CHECK_AFTER(c.WaitFor([&] { return c.mChoosers.back().closed; }, 10, "chooser closed"),
                  "navigating sends DeviceChooserClose");
    }
    c.Send(DHYANA_MSG_CLOSE_VIEW, W);
    c.Drain(0.3);
  }

  // 8. New windows: window.open keeps its opener.
  int framesBefore = c.View(V).frames[0];
  c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/opener.html"));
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
    c.SendStruct(DHYANA_MSG_NEW_WINDOW_REPLY, V, DhyanaNewWindowReply{nw.requestId, 1, P});
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).created; }, 10, "adopted view"),
          "adopted window becomes view %u", P);
    c.SendStruct(DHYANA_MSG_SET_SIZE, P, DhyanaSetSize{640, 480, 1.0});
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).title == "child-of-opener"; }, 10,
                    "child title"),
          "opener scripted the adopted window (title \"%s\")", c.View(P).title.c_str());
    CHECK_AFTER(c.WaitFor([&] { return c.View(P).frames[0] > 0; }, 10, "adopted frames"),
          "adopted window paints");
    c.Send(DHYANA_MSG_CLOSE_VIEW, P);

    // Deny closes it again.
    c.mNewWindows.clear();
    c.Click(V, 100, 100);
    if (c.WaitFor([&] { return !c.mNewWindows.empty(); }, 10, "second request")) {
      c.SendStruct(DHYANA_MSG_NEW_WINDOW_REPLY, V,
                   DhyanaNewWindowReply{c.mNewWindows.back().requestId, 0, 0});
      c.Drain(1.0);
      Check(!c.View(8).created, "denied window is not created");
    }
  }

  // 9. Containers and private browsing.
  if (!offline) {
    c.CreateView(2, "https://example.com/", 800, 600, 1.0, 5, 0, useShared);
    c.CreateView(3, "https://example.com/", 800, 600, 1.0, 0, DHYANA_CONTEXT_PRIVATE,
                 useShared);
    CHECK_AFTER(c.WaitFor([&] {
            return c.View(2).title == "Example Domain" && c.View(3).title == "Example Domain";
          }, 60, "container views"),
          "container (ctx 5) and private views load");
    struct stat st;
    Check(stat((root + "/ctx-5").c_str(), &st) == 0 && S_ISDIR(st.st_mode),
          "container data in %s/ctx-5", root.c_str());
    c.Send(DHYANA_MSG_CLOSE_VIEW, 2);
    c.Send(DHYANA_MSG_CLOSE_VIEW, 3);
  }

  // 9a. No DRM unless Gecko allows it (HELLO here doesn't): Widevine is
  // refused in every kind of context and reported once, ClearKey works.
  {
    const struct { uint32_t view, ctx, flags; const char* what; } kinds[] = {
        {20, 0, 0, "default"},
        {21, 6, 0, "container"},
        {22, 0, DHYANA_CONTEXT_PRIVATE, "private"},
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
      c.Send(DHYANA_MSG_CLOSE_VIEW, k.view);
    }
  }

  // 9c. The media session reaches Gecko and its actions reach the page.
  if (!(c.mCaps & DHYANA_CAP_MEDIA_SESSION)) {
    Say("SKIP media session: this CEF has no cef-media-session.diff");
  } else {
    const uint32_t M = 30;
    auto action = [&](uint32_t a, double value = 0) {
      DhyanaMediaAction ma{a, value};
      c.Send(DHYANA_MSG_MEDIA_ACTION, M,
             [&](DhyanaWriter& w) { dhyana_write_struct(&w, &ma); });
    };
    ViewState& v = c.View(M);
    c.CreateView(M, pages.Url("/media.html"), 400, 300, 1.0, 0, 0, false);
    c.WaitFor([&] { return v.title == "media-ready" && v.frames[0] > 0; }, 30, "media page");
    Check(!(v.media.flags & DHYANA_MEDIA_CONTROLLABLE), "nothing to control before playing");
    c.Click(M, 100, 100);
    CHECK_AFTER(c.WaitFor([&] {
      return (v.media.flags & (DHYANA_MEDIA_CONTROLLABLE | DHYANA_MEDIA_PLAYING)) ==
             (DHYANA_MEDIA_CONTROLLABLE | DHYANA_MEDIA_PLAYING);
    }, 15, "playing session"), "playing media can be controlled (title \"%s\")", v.title.c_str());
    c.WaitFor([&] { return v.mediaTitle == "Tone" && (v.media.flags & DHYANA_MEDIA_HAS_POSITION); },
              5, "metadata");
    Check(v.mediaTitle == "Tone" && v.mediaArtist == "Dhyana" && v.mediaAlbum == "Tests",
          "its metadata (\"%s\", \"%s\")", v.mediaTitle.c_str(), v.mediaArtist.c_str());
    Check((v.media.flags & DHYANA_MEDIA_HAS_POSITION) && v.media.duration > 29 &&
              v.media.duration < 31,
          "its duration (%.1f s)", v.media.duration);
    Check(v.media.actions & (1u << DHYANA_MEDIA_NEXT_TRACK), "next track is supported");
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHYANA_LAYER_ARTWORK] > 0; }, 10, "artwork"),
                "its artwork, decoded (%dx%d)", v.shm[DHYANA_LAYER_ARTWORK].w,
                v.shm[DHYANA_LAYER_ARTWORK].h);
    CHECK_AFTER(c.WaitFor([&] { return v.audible == 1; }, 10, "audible"), "it is audible");
    action(DHYANA_MEDIA_NEXT_TRACK);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "next"; }, 5, "next"), "next track");
    action(DHYANA_MEDIA_SEEK_TO, 20);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "seek:20"; }, 5, "seek"), "seek to 20 s");
    action(DHYANA_MEDIA_PAUSE);
    CHECK_AFTER(c.WaitFor([&] {
      return v.title == "paused" && !(v.media.flags & DHYANA_MEDIA_PLAYING);
    }, 5, "paused"), "pause");
    CHECK_AFTER(c.WaitFor([&] { return v.audible == 0; }, 10, "silent"), "  ... and silent");
    action(DHYANA_MEDIA_PLAY);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "playing"; }, 5, "playing"), "play again");
    c.SendStr(DHYANA_MSG_LOAD_URI, M, pages.Url("/target.html"));
    CHECK_AFTER(c.WaitFor([&] { return !(v.media.flags & DHYANA_MEDIA_CONTROLLABLE); }, 10,
                          "session end"),
                "leaving the page ends the session");
    c.Send(DHYANA_MSG_CLOSE_VIEW, M);
  }

  // 9d. Picture-in-picture: the video's frames, sized to Gecko's window.
  if (!(c.mCaps & DHYANA_CAP_PIP)) {
    Say("SKIP picture-in-picture: this CEF has no cef-osr-picture-in-picture.diff");
  } else {
    const uint32_t P = 31;
    ViewState& v = c.View(P);
    auto command = [&](uint32_t id) {
      DhyanaPipCommand pc{id};
      c.Send(DHYANA_MSG_PIP_COMMAND, P,
             [&](DhyanaWriter& w) { dhyana_write_struct(&w, &pc); });
    };
    c.CreateView(P, pages.Url("/pip.html"), 400, 300, 1.0, 0, 0, false);
    CHECK_AFTER(c.WaitFor([&] { return v.title == "pip-ready" && v.frames[0] > 0; }, 30, "video"),
                "a playing video");
    DhyanaPipEnter pe{100, 90};
    c.Send(DHYANA_MSG_PIP_ENTER, P, [&](DhyanaWriter& w) { dhyana_write_struct(&w, &pe); });
    CHECK_AFTER(c.WaitFor([&] { return v.pip.active && v.title == "pip-in"; }, 10, "pip"),
                "the video at a point enters picture-in-picture");
    DhyanaPipSize ps{320, 320};
    c.Send(DHYANA_MSG_PIP_SIZE, P, [&](DhyanaWriter& w) { dhyana_write_struct(&w, &ps); });
    CHECK_AFTER(c.WaitFor([&] { return v.shm[DHYANA_LAYER_PIP].w == 320; }, 10, "pip size"),
                "frames fit the window (%dx%d)", v.shm[DHYANA_LAYER_PIP].w,
                v.shm[DHYANA_LAYER_PIP].h);
    Check(v.shm[DHYANA_LAYER_PIP].h == 180, "  ... in the video's shape");
    int before = v.frames[DHYANA_LAYER_PIP];
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHYANA_LAYER_PIP] > before + 5; }, 5, "pip frames"),
                "  ... and keep coming (%d)", v.frames[DHYANA_LAYER_PIP]);
    // A hidden tab goes on playing in the window.
    c.Send(DHYANA_MSG_SET_ACTIVE, P, [&](DhyanaWriter& w) {
      DhyanaBool off{0};
      dhyana_write_struct(&w, &off);
    });
    c.Drain(0.5);
    before = v.frames[DHYANA_LAYER_PIP];
    CHECK_AFTER(c.WaitFor([&] { return v.frames[DHYANA_LAYER_PIP] > before + 5; }, 5,
                          "pip frames, tab hidden"),
                "  ... also while its tab is hidden");
    command(DHYANA_PIP_TOGGLE_PLAYBACK);
    CHECK_AFTER(c.WaitFor([&] { return v.pip.active && !v.pip.playing; }, 5, "pip pause"), "pause");
    command(DHYANA_PIP_CLOSE);
    CHECK_AFTER(c.WaitFor([&] { return !v.pip.active && v.title == "pip-out"; }, 10, "pip end"),
                "the video goes back into the page");
    c.Send(DHYANA_MSG_CLOSE_VIEW, P);
  }

  // 9e. Codecs, with --media=<Firefox source>/dom/media/test.
  if (!mediaDir.empty()) checkCodecs();

  // 9b. A private context keeps cookies while used, and starts empty again
  // once its last view is gone.
  {
    c.CreateView(4, pages.Url("/cookie.html"), 400, 300, 1.0, 0, DHYANA_CONTEXT_PRIVATE,
                 false);
    CHECK_AFTER(c.WaitFor([&] { return c.View(4).title == "cookie:"; }, 30, "cookie page"),
                "private view starts without cookies (title \"%s\")",
                c.View(4).title.c_str());
    c.Send(DHYANA_MSG_RELOAD, 4, [&](DhyanaWriter& w) {
      DhyanaReload rl{0};
      dhyana_write_struct(&w, &rl);
    });
    CHECK_AFTER(c.WaitFor([&] { return c.View(4).title == "cookie:p=1"; }, 30, "cookie kept"),
                "private view keeps its cookie across a reload (title \"%s\")",
                c.View(4).title.c_str());
    c.Send(DHYANA_MSG_CLOSE_VIEW, 4);
    c.Drain(0.5);
    c.CreateView(5, pages.Url("/cookie.html"), 400, 300, 1.0, 0, DHYANA_CONTEXT_PRIVATE,
                 false);
    CHECK_AFTER(c.WaitFor([&] { return Contains(c.View(5).title, "cookie:"); }, 30,
                          "second private view"),
                "a new private session has no cookies (title \"%s\")",
                c.View(5).title.c_str());
    Check(c.View(5).title == "cookie:", "  ... and the title is exactly \"cookie:\"");
    c.Send(DHYANA_MSG_CLOSE_VIEW, 5);
  }

  // 10. Backpressure: stop acking while the page animates.
  c.SendStr(DHYANA_MSG_LOAD_URI, V, pages.Url("/animated.html"));
  c.WaitFor([&] { return c.View(V).title == "animated" && !c.View(V).loading; }, 30,
            "animated page");
  c.Drain(0.5);
  c.mAutoAck = false;
  c.mHeldAcks.clear();
  int before = c.View(V).frames[0];
  c.Drain(1.5);
  int sent = c.View(V).frames[0] - before;
  int limit = useShared ? int(DHYANA_DMABUF_RING) : 2;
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
      Check(c.View(V).rendererGone == DHYANA_RENDERER_KILLED ||
                c.View(V).rendererGone == DHYANA_RENDERER_CRASHED,
            "status is killed/crashed");
      c.View(V).title.clear();
      c.Send(DHYANA_MSG_RELOAD, V, [&](DhyanaWriter& w) {
        DhyanaReload rl{0};
        dhyana_write_struct(&w, &rl);
      });
      CHECK_AFTER(c.WaitFor([&] { return c.View(V).title == "animated"; }, 30, "reload"),
            "Reload brings the page back after the crash");
    }
  }

  // 11b. Passwords and autofill.
  TestAutofill(c, pages);

  // 12. Shutdown.
  {
    c.Send(DHYANA_MSG_SHUTDOWN, 0);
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
      c3.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
        dhyana_write_struct(&w, &hello);
        dhyana_write_cstr(&w, "spelling-test");
      });
      c3.WaitFor([&] { return c3.mHello; }, 30, "HelloReply (3)");
      c3.CreateView(1, DataUrl("<title>de</title>"), 400, 300, 1, 0, 0, false);
      c3.WaitFor([&] { return c3.View(1).title == "de"; }, 30, "German page");
      c3.Drain(1.0);
      std::string opened = OpenDictionary(c3.Pid());
      c3.Send(DHYANA_MSG_SHUTDOWN, 0);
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
  TestStandIns(host, root, ozone);
  TestStripping(host, root, ozone);
  TestSiteCookies(host, root, ozone);
  TestBounces(host, root, ozone);
  TestFingerprinting(host, root + "-fingerprinting", ozone);
  TestFindKeys(host, root + "-find-keys", ozone);
  TestNavigation(host, root + "-navigation", ozone);
  TestFullPage(host, root + "-full-page", ozone);
  TestExtensions(host, root + "-extensions", ozone);

  // 13. EOF: Gecko going away takes the host with it.
  {
    Client c2;
    std::string root2 = root + "-eof";
    if (c2.Spawn(host, root2, ozone)) {
      c2.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) {
        dhyana_write_struct(&w, &hello);
        dhyana_write_cstr(&w, "eof-test");
      });
      c2.WaitFor([&] { return c2.mHello; }, 30, "HelloReply (2)");
      c2.CreateView(1, DataUrl("<title>eof</title>"), 400, 300, 1, 0, 0, false);
      c2.WaitFor([&] { return c2.View(1).title == "eof"; }, 30, "eof page");
      std::vector<pid_t> helpers = FindDescendants(c2.Pid(), "dhyana-cef-helper");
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
