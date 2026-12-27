/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Shared bits of dhyana-cef-host: logging and the outgoing message queue.

#ifndef DhyanaHostCommon_h
#define DhyanaHostCommon_h

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include <memory>
#include <string>
#include <vector>

#include "DhyanaHostIpc.h"

// For globals with a constructor or destructor. Firefox's static analysis,
// which production builds run, wants them marked (MOZ_RUNINIT, which isn't
// available here). They cost this process nothing that matters.
#ifdef __clang__
#define HOST_GLOBAL __attribute__((annotate("moz_global_var")))
#else
#define HOST_GLOBAL
#endif

namespace dhyana {

// snprintf that knows the array's size.
template <size_t N>
__attribute__((format(printf, 2, 3))) int Format(char (&aBuf)[N],
                                                 const char* aFmt, ...) {
  char* out = aBuf;
  va_list ap;
  va_start(ap, aFmt);
  int length = vsnprintf(out, N, aFmt, ap);
  va_end(ap);
  return length;
}

// stderr, prefixed. Level 0 always, 1 with DHYANA_CEF_HOST_LOG=1.
void Log(int aLevel, const char* aFmt, ...) __attribute__((format(printf, 2, 3)));

// Builds one message. Strings are UTF-8.
class Msg {
 public:
  Msg(uint32_t aType, uint32_t aViewId);
  template <typename T>
  Msg& Struct(const T& aValue) {
    dhyana_write_bytes(&mW, &aValue, sizeof aValue);
    return *this;
  }
  Msg& Str(const std::string& aStr) {
    dhyana_write_str(&mW, aStr.data(), uint32_t(aStr.size()));
    return *this;
  }
  Msg& Bytes(const void* aData, uint32_t aLen) {
    dhyana_write_bytes(&mW, aData, aLen);
    return *this;
  }
  uint32_t Room() const { return dhyana_writer_room(&mW); }
  bool Overflowed() const { return mW.overflow != 0; }

  // Queues the message for the writer thread. Takes ownership of aFds
  // (closed after sending). Returns false if it did not fit.
  bool Send(std::vector<int> aFds = {});

 private:
  std::unique_ptr<uint8_t[]> mBuf;  // not zero-filled: Send copies mW.len
  DhyanaWriter mW;
};

// Set by main(). Only meaningful after the HELLO from Gecko.
struct HostConfig {
  std::string rootCache;
  std::string ozone;  // "x11" or "headless"
  std::string locale;
  std::string exeDir;
  // The DRM render node Gecko draws with: the only card anything here may
  // open. Empty if Gecko has none.
  std::string renderNode;
  bool hardwareVideo = false;  // decode video on renderNode
  bool sharedTextureSupported = false;
  uint32_t geckoFlags = 0;  // DHYANA_GECKO_*, from HELLO
};
extern HostConfig gConfig;

// Starts an orderly shutdown (Shutdown message or EOF). UI thread.
void BeginShutdown(const char* aWhy);

}  // namespace dhyana

#endif
