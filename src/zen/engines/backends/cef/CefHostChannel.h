/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefHostChannel_h
#define mozilla_zen_CefHostChannel_h

#include "mozilla/Mutex.h"
#include "mozilla/UniquePtrExtensions.h"
#include "nsISupportsImpl.h"
#include "nsTArray.h"
#include "prthread.h"

namespace zen {

/**
 * @brief One SOCK_SEQPACKET connection to dhanya-cef-host (see
 * HOST_PROTOCOL.md). It knows datagrams and SCM_RIGHTS fds, not message
 * types.
 *
 * Its own thread ("ZenCefHostIO") polls the socket and hands every datagram
 * to the listener on that thread. Send() works from any thread and never
 * blocks: it writes with MSG_DONTWAIT and queues what the socket can't take
 * yet, which the I/O thread flushes.
 */
class CefHostChannel final {
 public:
  NS_INLINE_DECL_THREADSAFE_REFCOUNTING(CefHostChannel)

  /** Called on the I/O thread only. */
  class Listener {
   public:
    /** One datagram, and the fds that came with it (now owned by the
     * callee). */
    virtual void OnChannelMessage(const uint8_t* aData, size_t aLength,
                                  nsTArray<mozilla::UniqueFileHandle>&& aFds) = 0;
    /** EOF, a socket error or a malformed datagram. Called at most once;
     * nothing is received afterwards. */
    virtual void OnChannelClosed() = 0;

   protected:
    virtual ~Listener() = default;
  };

  /** Max datagram size, header included (HOST_PROTOCOL.md: 64 KiB). */
  static constexpr size_t kMaxMessage = 64 * 1024;
  /** Max fds per datagram. */
  static constexpr size_t kMaxFds = 4;

  /**
   * Takes over aSocket (a SOCK_SEQPACKET socket) and starts the I/O thread.
   * aListener must stay valid until Close() returns. Returns null if the
   * thread can't start.
   */
  static already_AddRefed<CefHostChannel> Open(
      mozilla::UniqueFileHandle aSocket, Listener* aListener);

  /**
   * Sends one datagram. Any thread. Returns false once the channel is
   * closed.
   * @param aCoalesceKey Non-zero: if the previous datagram still waiting in
   * the queue has the same key, it is replaced instead of sending both
   * (mouse moves, resizes).
   */
  bool Send(nsTArray<uint8_t>&& aData, uint64_t aCoalesceKey = 0);

  /**
   * Stops the I/O thread and closes the socket; the peer sees EOF. Waits for
   * the thread, which only takes as long as the callback that may be
   * running. No listener call happens after it returns. Not on the I/O
   * thread.
   */
  void Close();

  bool IsClosed();

  /** Datagrams queued because the socket was full (for tests). */
  size_t QueuedForTesting();

 private:
  CefHostChannel(mozilla::UniqueFileHandle aSocket, int aWakeFd,
                 Listener* aListener);
  ~CefHostChannel();

  static void ThreadMain(void* aArg);
  void Run();
  /** Returns false on a fatal socket error. Lock held. */
  bool FlushLocked() MOZ_REQUIRES(mLock);
  /** Reads every pending datagram; false on EOF or error. */
  bool ReadAll();
  void Wake();

  struct Pending {
    nsTArray<uint8_t> mData;
    uint64_t mKey;
  };

  const mozilla::UniqueFileHandle mSocket;
  const int mWakeFd;  // eventfd
  Listener* const mListener;
  PRThread* mThread = nullptr;

  mozilla::Mutex mLock{"CefHostChannel"};
  nsTArray<Pending> mQueue MOZ_GUARDED_BY(mLock);
  bool mClosing MOZ_GUARDED_BY(mLock) = false;
  bool mBroken MOZ_GUARDED_BY(mLock) = false;
};

}  // namespace zen

#endif  // mozilla_zen_CefHostChannel_h
