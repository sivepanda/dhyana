/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Shared bits of dhanya-cef-host: logging and the outgoing message queue.

#ifndef DhanyaHostCommon_h
#define DhanyaHostCommon_h

#include <stdint.h>

#include <memory>
#include <string>
#include <vector>

#include "DhanyaHostIpc.h"

namespace dhanya {

// stderr, prefixed. Level 0 always, 1 with DHANYA_CEF_HOST_LOG=1.
void Log(int aLevel, const char* aFmt, ...) __attribute__((format(printf, 2, 3)));

// Builds one message. Strings are UTF-8.
class Msg {
 public:
  Msg(uint32_t aType, uint32_t aViewId);
  template <typename T>
  Msg& Struct(const T& aValue) {
    dhanya_write_bytes(&mW, &aValue, sizeof aValue);
    return *this;
  }
  Msg& Str(const std::string& aStr) {
    dhanya_write_str(&mW, aStr.data(), uint32_t(aStr.size()));
    return *this;
  }
  Msg& Bytes(const void* aData, uint32_t aLen) {
    dhanya_write_bytes(&mW, aData, aLen);
    return *this;
  }
  uint32_t Room() const { return dhanya_writer_room(&mW); }
  bool Overflowed() const { return mW.overflow != 0; }

  // Queues the message for the writer thread. Takes ownership of aFds
  // (closed after sending). Returns false if it did not fit.
  bool Send(std::vector<int> aFds = {});

 private:
  std::unique_ptr<uint8_t[]> mBuf;  // not zero-filled: Send copies mW.len
  DhanyaWriter mW;
};

// Set by main(). Only meaningful after the HELLO from Gecko.
struct HostConfig {
  std::string rootCache;
  std::string ozone;  // "x11" or "headless"
  std::string locale;
  std::string exeDir;
  bool sharedTextureSupported = false;
  uint32_t geckoFlags = 0;  // DHANYA_GECKO_*, from HELLO
};
extern HostConfig gConfig;

// Starts an orderly shutdown (Shutdown message or EOF). UI thread.
void BeginShutdown(const char* aWhy);

}  // namespace dhanya

#endif
