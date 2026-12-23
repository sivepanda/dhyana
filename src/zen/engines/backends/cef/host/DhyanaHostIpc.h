/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Message framing for DhyanaHostProtocol.h: a writer and a reader over
 * caller-owned buffers, and sendmsg/recvmsg with SCM_RIGHTS fds.
 *
 * Header-only, C and C++, no allocation, no Mozilla or CEF types, so
 * libxul, dhyana-cef-host and the test client all include it as is.
 *
 *   uint8_t buf[DHYANA_MAX_MESSAGE];
 *   DhyanaWriter w;
 *   dhyana_writer_init(&w, buf, sizeof buf, DHYANA_MSG_LOAD_URI, viewId);
 *   dhyana_write_str(&w, url, urlLen);
 *   uint32_t len = dhyana_writer_finish(&w, seq);   // 0: did not fit
 *   dhyana_ipc_send(fd, buf, len, NULL, 0, MSG_DONTWAIT);
 *
 *   int fds[DHYANA_MAX_FDS]; unsigned nfds;
 *   ssize_t n = dhyana_ipc_recv(fd, buf, sizeof buf, fds, &nfds);
 *   DhyanaReader r; DhyanaMsgHeader h;
 *   if (n > 0 && dhyana_reader_init(&r, buf, (uint32_t)n, &h)) {
 *     DhyanaReload body;
 *     dhyana_read_struct(&r, &body, sizeof body);
 *     if (!r.error) { ... }
 *   }
 */

#ifndef DhyanaHostIpc_h
#define DhyanaHostIpc_h

#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <unistd.h>

#include "DhyanaHostProtocol.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct DhyanaWriter {
  uint8_t* buf;
  uint32_t cap;
  uint32_t len;
  int overflow;
} DhyanaWriter;

static inline void dhyana_writer_init(DhyanaWriter* w, uint8_t* buf,
                                      uint32_t cap, uint32_t type,
                                      uint32_t viewId) {
  DhyanaMsgHeader h;
  w->buf = buf;
  w->cap = cap < DHYANA_MAX_MESSAGE ? cap : DHYANA_MAX_MESSAGE;
  w->len = 0;
  w->overflow = w->cap < sizeof(DhyanaMsgHeader);
  if (w->overflow) return;
  h.type = type;
  h.viewId = viewId;
  h.bodyLen = 0;
  h.seq = 0;
  memcpy(buf, &h, sizeof h);
  w->len = sizeof h;
}

/* Bytes still free in the message. */
static inline uint32_t dhyana_writer_room(const DhyanaWriter* w) {
  return w->overflow ? 0 : w->cap - w->len;
}

static inline void dhyana_write_bytes(DhyanaWriter* w, const void* p,
                                      uint32_t n) {
  if (w->overflow) return;
  if (n > w->cap - w->len) {
    w->overflow = 1;
    return;
  }
  if (n) memcpy(w->buf + w->len, p, n);
  w->len += n;
}

#define dhyana_write_struct(w, s) dhyana_write_bytes((w), (s), sizeof(*(s)))

static inline void dhyana_write_u32(DhyanaWriter* w, uint32_t v) {
  dhyana_write_bytes(w, &v, sizeof v);
}

/* uint32 length + UTF-8 bytes. */
static inline void dhyana_write_str(DhyanaWriter* w, const char* s,
                                    uint32_t n) {
  if (w->overflow) return;
  if ((uint64_t)n + 4 > (uint64_t)(w->cap - w->len)) {
    w->overflow = 1;
    return;
  }
  dhyana_write_u32(w, n);
  dhyana_write_bytes(w, s, n);
}

static inline void dhyana_write_cstr(DhyanaWriter* w, const char* s) {
  dhyana_write_str(w, s ? s : "", s ? (uint32_t)strlen(s) : 0);
}

/* Fills in bodyLen and seq. Returns the datagram length, 0 on overflow. */
static inline uint32_t dhyana_writer_finish(DhyanaWriter* w, uint32_t seq) {
  DhyanaMsgHeader h;
  if (w->overflow) return 0;
  memcpy(&h, w->buf, sizeof h);
  h.bodyLen = w->len - (uint32_t)sizeof h;
  h.seq = seq;
  memcpy(w->buf, &h, sizeof h);
  return w->len;
}

typedef struct DhyanaReader {
  const uint8_t* p;
  uint32_t len;
  uint32_t pos;
  int error;
} DhyanaReader;

/* Checks the header and points the reader at the body. */
static inline int dhyana_reader_init(DhyanaReader* r, const uint8_t* buf,
                                     uint32_t len, DhyanaMsgHeader* h) {
  r->p = buf;
  r->len = 0;
  r->pos = 0;
  r->error = 1;
  if (len < sizeof(DhyanaMsgHeader)) return 0;
  memcpy(h, buf, sizeof *h);
  if (h->bodyLen != len - sizeof(DhyanaMsgHeader)) return 0;
  r->p = buf + sizeof(DhyanaMsgHeader);
  r->len = h->bodyLen;
  r->error = 0;
  return 1;
}

static inline void dhyana_read_bytes(DhyanaReader* r, void* out, uint32_t n) {
  if (r->error || n > r->len - r->pos) {
    r->error = 1;
    memset(out, 0, n);
    return;
  }
  memcpy(out, r->p + r->pos, n);
  r->pos += n;
}

#define dhyana_read_struct(r, s, n) dhyana_read_bytes((r), (s), (n))

static inline uint32_t dhyana_read_u32(DhyanaReader* r) {
  uint32_t v;
  dhyana_read_bytes(r, &v, sizeof v);
  return v;
}

/* Points *s into the message (not NUL-terminated). Empty on error. */
static inline void dhyana_read_str(DhyanaReader* r, const char** s,
                                   uint32_t* n) {
  uint32_t len = dhyana_read_u32(r);
  if (r->error || len > r->len - r->pos) {
    r->error = 1;
    *s = "";
    *n = 0;
    return;
  }
  *s = (const char*)(r->p + r->pos);
  *n = len;
  r->pos += len;
}

/*
 * One datagram, with up to DHYANA_MAX_FDS fds. flags: MSG_DONTWAIT for a
 * non-blocking send; MSG_NOSIGNAL is always added. Returns 0 on success,
 * else -1 with errno (EAGAIN when the socket is full).
 */
static inline int dhyana_ipc_send(int sock, const void* buf, uint32_t len,
                                  const int* fds, unsigned nfds, int flags) {
  struct msghdr msg;
  struct iovec iov;
  union {
    char buf[CMSG_SPACE(sizeof(int) * DHYANA_MAX_FDS)];
    struct cmsghdr align;
  } ctl;
  ssize_t n;
  if (nfds > DHYANA_MAX_FDS || len > DHYANA_MAX_MESSAGE) {
    errno = EINVAL;
    return -1;
  }
  memset(&msg, 0, sizeof msg);
  iov.iov_base = (void*)buf;
  iov.iov_len = len;
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  if (nfds) {
    struct cmsghdr* c;
    memset(&ctl, 0, sizeof ctl);
    msg.msg_control = ctl.buf;
    msg.msg_controllen = CMSG_SPACE(sizeof(int) * nfds);
    c = CMSG_FIRSTHDR(&msg);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof(int) * nfds);
    memcpy(CMSG_DATA(c), fds, sizeof(int) * nfds);
  }
  do {
    n = sendmsg(sock, &msg, flags | MSG_NOSIGNAL);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  if ((uint32_t)n != len) {
    errno = EMSGSIZE;
    return -1;
  }
  return 0;
}

/*
 * Receives one datagram into buf (cap >= DHYANA_MAX_MESSAGE) and its fds
 * (close-on-exec) into fds[DHYANA_MAX_FDS]. Returns its length, 0 on EOF,
 * or -1 with errno; a truncated message is an error (EMSGSIZE) and any fds
 * that came with it are closed.
 */
static inline ssize_t dhyana_ipc_recv(int sock, void* buf, uint32_t cap,
                                      int* fds, unsigned* nfds) {
  struct msghdr msg;
  struct iovec iov;
  union {
    char buf[CMSG_SPACE(sizeof(int) * DHYANA_MAX_FDS)];
    struct cmsghdr align;
  } ctl;
  struct cmsghdr* c;
  ssize_t n;
  *nfds = 0;
  memset(&msg, 0, sizeof msg);
  iov.iov_base = buf;
  iov.iov_len = cap;
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = ctl.buf;
  msg.msg_controllen = sizeof ctl.buf;
  do {
    n = recvmsg(sock, &msg, MSG_CMSG_CLOEXEC);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  for (c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
    if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
      unsigned k = (unsigned)((c->cmsg_len - CMSG_LEN(0)) / sizeof(int));
      unsigned i;
      for (i = 0; i < k; ++i) {
        int fd;
        memcpy(&fd, CMSG_DATA(c) + i * sizeof(int), sizeof fd);
        if (*nfds < DHYANA_MAX_FDS) {
          fds[(*nfds)++] = fd;
        } else {
          close(fd);
        }
      }
    }
  }
  if (msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) {
    unsigned i;
    for (i = 0; i < *nfds; ++i) close(fds[i]);
    *nfds = 0;
    errno = EMSGSIZE;
    return -1;
  }
  return n;
}

#ifdef __cplusplus
}
#endif

#endif /* DhyanaHostIpc_h */
