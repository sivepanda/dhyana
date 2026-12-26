/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefHostChannel.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include "mozilla/Logging.h"
#include "mozilla/UniquePtr.h"
#include "nsCOMPtr.h"

namespace zen {

using mozilla::MutexAutoLock;
using mozilla::UniqueFileHandle;

static mozilla::LazyLogModule gChannelLog("ZenCefHost");
#define CH_LOG(...) MOZ_LOG(gChannelLog, mozilla::LogLevel::Debug, (__VA_ARGS__))

already_AddRefed<CefHostChannel> CefHostChannel::Open(UniqueFileHandle aSocket,
                                                      Listener* aListener) {
  if (!aSocket || !aListener) {
    return nullptr;
  }
  int flags = fcntl(aSocket.get(), F_GETFL);
  if (flags < 0 || fcntl(aSocket.get(), F_SETFL, flags | O_NONBLOCK) < 0) {
    return nullptr;
  }
  int wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
  if (wake < 0) {
    return nullptr;
  }
  RefPtr<CefHostChannel> channel =
      new CefHostChannel(std::move(aSocket), wake, aListener);
  // The thread holds a reference until it ends (taken over in ThreadMain).
  CefHostChannel* threadRef = do_AddRef(channel).take();
  channel->mThread =
      PR_CreateThread(PR_USER_THREAD, ThreadMain, threadRef, PR_PRIORITY_NORMAL,
                      PR_GLOBAL_THREAD, PR_JOINABLE_THREAD, 256 * 1024);
  if (!channel->mThread) {
    RefPtr<CefHostChannel> dropped = dont_AddRef(threadRef);
    return nullptr;
  }
  return channel.forget();
}

CefHostChannel::CefHostChannel(UniqueFileHandle aSocket, int aWakeFd,
                               Listener* aListener)
    : mSocket(std::move(aSocket)), mWakeFd(aWakeFd), mListener(aListener) {}

CefHostChannel::~CefHostChannel() {
  MOZ_ASSERT(!mThread, "Close() must run before the last release");
  close(mWakeFd);
}

void CefHostChannel::ThreadMain(void* aArg) {
  PR_SetCurrentThreadName("ZenCefHostIO");
  RefPtr<CefHostChannel> self = dont_AddRef(static_cast<CefHostChannel*>(aArg));
  self->Run();
}

void CefHostChannel::Wake() {
  uint64_t one = 1;
  // EAGAIN only when the counter is about to overflow: already awake.
  (void)!write(mWakeFd, &one, sizeof(one));
}

bool CefHostChannel::Send(nsTArray<uint8_t>&& aData, uint64_t aCoalesceKey) {
  MOZ_ASSERT(aData.Length() <= kMaxMessage);
  MutexAutoLock lock(mLock);
  if (mClosing || mBroken) {
    return false;
  }
  if (mQueue.IsEmpty()) {
    ssize_t n = send(mSocket.get(), aData.Elements(), aData.Length(),
                     MSG_DONTWAIT | MSG_NOSIGNAL);
    if (n >= 0) {
      return true;
    }
    if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
      // The I/O thread sees the same error (POLLERR/POLLHUP) and reports it.
      mBroken = true;
      Wake();
      return false;
    }
    mQueue.AppendElement(Pending{std::move(aData), aCoalesceKey});
    Wake();  // Start polling for POLLOUT.
    return true;
  }
  if (aCoalesceKey && mQueue.LastElement().mKey == aCoalesceKey) {
    mQueue.LastElement().mData = std::move(aData);
    return true;
  }
  mQueue.AppendElement(Pending{std::move(aData), aCoalesceKey});
  return true;
}

bool CefHostChannel::FlushLocked() {
  size_t sent = 0;
  for (; sent < mQueue.Length(); ++sent) {
    const auto& data = mQueue[sent].mData;
    ssize_t n = send(mSocket.get(), data.Elements(), data.Length(),
                     MSG_DONTWAIT | MSG_NOSIGNAL);
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
        break;
      }
      mQueue.RemoveElementsAt(0, sent);
      return false;
    }
  }
  mQueue.RemoveElementsAt(0, sent);
  return true;
}

bool CefHostChannel::ReadAll() {
  // One extra byte so an oversized datagram shows up as MSG_TRUNC.
  static constexpr size_t kBufSize = kMaxMessage + 1;
  auto buf = std::make_unique<uint8_t[]>(kBufSize);
  alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int) * kMaxFds)];
  for (;;) {
    struct iovec iov = {buf.get(), kBufSize};
    struct msghdr msg = {};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control;
    msg.msg_controllen = sizeof(control);
    ssize_t n = recvmsg(mSocket.get(), &msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
    if (n < 0) {
      if (errno == EINTR) {
        continue;
      }
      return errno == EAGAIN || errno == EWOULDBLOCK;
    }
    nsTArray<UniqueFileHandle> fds;
    for (struct cmsghdr* c = CMSG_FIRSTHDR(&msg); c;
         c = CMSG_NXTHDR(&msg, c)) {
      if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
        size_t count = (c->cmsg_len - CMSG_LEN(0)) / sizeof(int);
        const int* in = reinterpret_cast<const int*>(CMSG_DATA(c));
        for (size_t i = 0; i < count; ++i) {
          fds.AppendElement(UniqueFileHandle(in[i]));
        }
      }
    }
    if (n == 0) {
      CH_LOG("host channel: EOF");
      return false;  // SOCK_SEQPACKET: 0 bytes is EOF, not an empty message.
    }
    if (msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) {
      CH_LOG("host channel: truncated datagram, closing");
      return false;
    }
    mListener->OnChannelMessage(buf.get(), size_t(n), std::move(fds));
  }
}

void CefHostChannel::Run() {
  bool open = true;
  while (open) {
    bool wantWrite;
    {
      MutexAutoLock lock(mLock);
      if (mClosing) {
        return;  // Close() asked; no OnChannelClosed.
      }
      if (mBroken) {
        break;
      }
      wantWrite = !mQueue.IsEmpty();
    }
    struct pollfd fds[2] = {
        {mSocket.get(), short(POLLIN | (wantWrite ? POLLOUT : 0)), 0},
        {mWakeFd, POLLIN, 0},
    };
    int r = poll(fds, 2, -1);
    if (r < 0) {
      if (errno == EINTR) {
        continue;
      }
      break;
    }
    if (fds[1].revents & POLLIN) {
      uint64_t count;
      (void)!read(mWakeFd, &count, sizeof(count));
    }
    if (fds[0].revents & POLLIN) {
      open = ReadAll();
    }
    if (open && (fds[0].revents & POLLOUT)) {
      MutexAutoLock lock(mLock);
      open = FlushLocked();
    }
    if (open && (fds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) &&
        !(fds[0].revents & POLLIN)) {
      open = false;
    }
  }
  {
    MutexAutoLock lock(mLock);
    mBroken = true;
    mQueue.Clear();
    if (mClosing) {
      return;
    }
  }
  mListener->OnChannelClosed();
}

void CefHostChannel::Close() {
  PRThread* thread;
  {
    MutexAutoLock lock(mLock);
    if (mClosing) {
      return;
    }
    mClosing = true;
    thread = mThread;
  }
  MOZ_RELEASE_ASSERT(PR_GetCurrentThread() != thread);
  Wake();
  if (thread) {
    PR_JoinThread(thread);
    mThread = nullptr;
  }
  // The thread is gone, so nothing else touches the socket. shutdown() makes
  // the peer see EOF even if a forked child still holds a copy.
  shutdown(mSocket.get(), SHUT_RDWR);
}

bool CefHostChannel::IsClosed() {
  MutexAutoLock lock(mLock);
  return mClosing || mBroken;
}

size_t CefHostChannel::QueuedForTesting() {
  MutexAutoLock lock(mLock);
  return mQueue.Length();
}

}  // namespace zen
