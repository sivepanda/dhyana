/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * dhanya-cef-host <-> Gecko wire protocol, v2. See ../HOST_PROTOCOL.md.
 *
 * Included by both sides (libxul's CefBackend and dhanya-cef-host), so this
 * file holds plain C types and constants only: nothing from Mozilla or CEF.
 *
 * Every datagram on the SOCK_SEQPACKET socket is
 *
 *     DhanyaMsgHeader | fixed body struct for the type | trailing strings
 *
 * - Integers and doubles are little-endian, structs are packed (no padding;
 *   the static asserts below pin the sizes). Read them with memcpy, not by
 *   casting the receive buffer.
 * - A string is uint32_t byte length + that many UTF-8 bytes, no NUL.
 *   Trailing strings follow the fixed struct in the order the comment on the
 *   struct lists them. A body may be longer than the reader expects; readers
 *   ignore extra bytes, so fields can be appended in a later version.
 * - Up to DHANYA_MAX_FDS file descriptors ride along with SCM_RIGHTS.
 * - Coordinates and sizes are CSS pixels unless a field says "device px".
 * - Modifiers, mouse buttons and wheel delta modes use nsIZenEngineView's
 *   constants (DHANYA_MOD_*, DHANYA_BUTTON_*, DHANYA_WHEEL_* mirror them).
 *
 * DhanyaHostIpc.h has a small reader/writer for these messages.
 */

#ifndef DhanyaHostProtocol_h
#define DhanyaHostProtocol_h

#include <stdint.h>

#define DHANYA_HOST_PROTOCOL_VERSION 1u

/* Largest datagram, header included. */
#define DHANYA_MAX_MESSAGE 65536u
/* File descriptors per message. */
#define DHANYA_MAX_FDS 4u
/* Dirty rects per frame message; past that the sender sends their bounds. */
#define DHANYA_MAX_DIRTY_RECTS 64u
/* Ring size of the dmabuf path. Gecko holds the shown slot, and WebRender
 * keeps a replaced one for the frames still in flight on the GPU (about
 * 3 frames, ~50 ms at 60 Hz, measured), so 3 left the host one slot and
 * capped GPU frames at ~30 fps. Readers take any ringSize up to 8. */
#define DHANYA_DMABUF_RING 6u

/* Command-line switches Gecko passes to dhanya-cef-host. */
#define DHANYA_SWITCH_IPC_FD "--ipc-fd="
#define DHANYA_SWITCH_ROOT_CACHE "--root-cache="
#define DHANYA_SWITCH_OZONE "--ozone=" /* "x11" or "headless" */
#define DHANYA_SWITCH_LOCALE "--locale="

#ifdef __cplusplus
extern "C" {
#endif

#pragma pack(push, 1)

typedef struct DhanyaMsgHeader {
  uint32_t type;   /* DhanyaMsgType */
  uint32_t viewId; /* 0: the process itself */
  uint32_t bodyLen;
  uint32_t seq; /* per-direction counter, for logs only */
} DhanyaMsgHeader;

typedef enum DhanyaMsgType {
  /* Gecko -> host */
  DHANYA_MSG_HELLO = 1,
  DHANYA_MSG_CREATE_VIEW = 2,
  DHANYA_MSG_CLOSE_VIEW = 3,
  DHANYA_MSG_LOAD_URI = 4,
  DHANYA_MSG_GO_BACK = 5,
  DHANYA_MSG_GO_FORWARD = 6,
  DHANYA_MSG_STOP = 7,
  DHANYA_MSG_RELOAD = 8,
  DHANYA_MSG_SET_SIZE = 9,
  DHANYA_MSG_SET_ACTIVE = 10,
  DHANYA_MSG_SET_FOCUS = 11,
  DHANYA_MSG_SET_ZOOM = 12,
  DHANYA_MSG_SET_MUTED = 13,
  DHANYA_MSG_MOUSE = 14,
  DHANYA_MSG_WHEEL = 15,
  DHANYA_MSG_KEY = 16,
  DHANYA_MSG_IME_SET_COMPOSITION = 17,
  DHANYA_MSG_IME_COMMIT = 18,
  DHANYA_MSG_IME_CANCEL = 19,
  DHANYA_MSG_FRAME_ACK = 20,
  DHANYA_MSG_NEW_WINDOW_REPLY = 21,
  DHANYA_MSG_SHUTDOWN = 22,
  DHANYA_MSG_CONTEXT_MENU_COMMAND = 23,
  DHANYA_MSG_BEGIN_FRAME = 24,    /* if DHANYA_CAP_EXTERNAL_BEGIN_FRAME */
  DHANYA_MSG_SET_FRAME_RATE = 25, /* if DHANYA_CAP_SET_FRAME_RATE */

  /* Gecko -> host, DevTools (64-79) */
  DHANYA_MSG_SHOW_DEVTOOLS = 64,
  DHANYA_MSG_CLOSE_DEVTOOLS = 65,

  /* Gecko -> host, device pickers (80-95) */
  DHANYA_MSG_DEVICE_CHOOSER_REPLY = 80,

  /* Privacy (Gecko -> host 0x200-0x20F, host -> Gecko 0x210-0x21F).
   * Every one is a DhanyaPrivacy and one string. */
  DHANYA_MSG_PRIVACY_POLICY = 0x200,     /* "key=value" lines */
  DHANYA_MSG_CLEAR_DATA = 0x201,         /* "key=value" lines */
  DHANYA_MSG_NAVIGATION_VERDICT = 0x202, /* value: 1 allow, 0 block */
  DHANYA_MSG_TRACKER_VERDICT = 0x203,    /* value: 1 allow, 0 block */
  DHANYA_MSG_CHECK_NAVIGATION = 0x210,   /* value: 1 main frame; url */
  DHANYA_MSG_CLEAR_DATA_DONE = 0x211,    /* value: DHANYA_CLEAR_* */
  DHANYA_MSG_SECURITY_STATE = 0x212,     /* value: DHANYA_SECURITY_* */
  /* value: DHANYA_TRACKER_*; top-level origin, newline, url */
  DHANYA_MSG_CHECK_TRACKER = 0x213,

  /* Gecko -> host, browser UI (96-143) */
  DHANYA_MSG_UI_COMMAND = 96,

  /* Gecko -> host, media (160-191) */
  DHANYA_MSG_MEDIA_ACTION = 160,
  DHANYA_MSG_PIP_ENTER = 161,
  DHANYA_MSG_PIP_SIZE = 162,
  DHANYA_MSG_PIP_COMMAND = 163,

  /* Gecko -> host, passwords and autofill (144-159) */
  DHANYA_MSG_AUTOFILL_COMMAND = 144,

  /* Gecko -> host, accessibility (192-207) */
  DHANYA_MSG_A11Y_ENABLE = 192,
  DHANYA_MSG_A11Y_ACTION = 193,
  DHANYA_MSG_CARET_BROWSING = 194,

  /* host -> Gecko */
  DHANYA_MSG_HELLO_REPLY = 0x100,
  DHANYA_MSG_VIEW_CREATED = 0x101,
  DHANYA_MSG_URL_CHANGED = 0x102,
  DHANYA_MSG_TITLE_CHANGED = 0x103,
  DHANYA_MSG_FAVICON_CHANGED = 0x104,
  DHANYA_MSG_LOADING_STATE = 0x105,
  DHANYA_MSG_LOAD_PROGRESS = 0x106,
  DHANYA_MSG_LOAD_ERROR = 0x107,
  DHANYA_MSG_HISTORY = 0x108,
  DHANYA_MSG_CURSOR = 0x109,
  DHANYA_MSG_STATUS = 0x10A,
  DHANYA_MSG_AUDIO = 0x10B,
  DHANYA_MSG_NEW_WINDOW_REQUEST = 0x10C,
  DHANYA_MSG_RENDERER_GONE = 0x10D,
  DHANYA_MSG_FRAME_SHM_SETUP = 0x10E, /* carries 1 fd */
  DHANYA_MSG_FRAME_SHM = 0x10F,
  DHANYA_MSG_FRAME_DMABUF_SETUP = 0x110, /* carries planeCount fds */
  DHANYA_MSG_FRAME_DMABUF = 0x111,
  DHANYA_MSG_POPUP_SHOW = 0x112,
  DHANYA_MSG_POPUP_RECT = 0x113,
  DHANYA_MSG_POPUP_HIDE = 0x114,
  DHANYA_MSG_IME_RANGE = 0x115,
  DHANYA_MSG_VIEW_CLOSED = 0x116,
  DHANYA_MSG_CONTEXT_MENU = 0x117,
  DHANYA_MSG_CONTEXT_MENU_CLOSED = 0x118,

  /* host -> Gecko, device pickers (0x150-0x15F) */
  DHANYA_MSG_DEVICE_CHOOSER_SHOW = 0x150,
  DHANYA_MSG_DEVICE_CHOOSER_UPDATE = 0x151,
  DHANYA_MSG_DEVICE_CHOOSER_CLOSE = 0x152,

  /* host -> Gecko, browser UI (0x160-0x18F) */
  DHANYA_MSG_UI_EVENT = 0x160,

  /* host -> Gecko, media (0x1A0-0x1BF) */
  DHANYA_MSG_EME_BLOCKED = 0x1A0,
  DHANYA_MSG_MEDIA_SESSION = 0x1A1,
  DHANYA_MSG_PIP_STATE = 0x1A2,

  /* host -> Gecko, passwords and autofill (0x190-0x19F) */
  DHANYA_MSG_AUTOFILL_EVENT = 0x190,

  /* host -> Gecko, accessibility (0x1C0-0x1CF) */
  DHANYA_MSG_A11Y_UPDATE = 0x1C0
} DhanyaMsgType;

/* nsIZenEngineView constants. */
#define DHANYA_MOD_SHIFT 1u
#define DHANYA_MOD_CONTROL 2u
#define DHANYA_MOD_ALT 4u
#define DHANYA_MOD_META 8u
#define DHANYA_MOD_CAPSLOCK 16u

#define DHANYA_BUTTON_NONE (-1)
#define DHANYA_BUTTON_LEFT 0
#define DHANYA_BUTTON_MIDDLE 1
#define DHANYA_BUTTON_RIGHT 2

#define DHANYA_WHEEL_DELTA_PIXEL 0u
#define DHANYA_WHEEL_DELTA_LINE 1u
#define DHANYA_WHEEL_DELTA_PAGE 2u

/* Frame layers. */
#define DHANYA_LAYER_MAIN 0u
#define DHANYA_LAYER_POPUP 1u
#define DHANYA_LAYER_PIP 2u /* the picture-in-picture video, always shm */
/* One frame: the decoded image of the current MEDIA_SESSION's first artwork.
 * Always shm. */
#define DHANYA_LAYER_ARTWORK 3u

/* DhanyaFrameShmSetup.format */
#define DHANYA_FORMAT_BGRA8 1u /* B,G,R,A bytes; premultiplied alpha */

/* ------------------------------------------------------------------ */
/* Gecko -> host                                                       */
/* ------------------------------------------------------------------ */

/*
 * HELLO, viewId 0. Strings: appVersion. Then, after the string, an optional
 * uint32_t geckoFlags (DHANYA_GECKO_*; absent from older Geckos: read as 0).
 * It follows the string so that older hosts, which ignore extra bytes, still
 * read the string right. The host answers HELLO_REPLY.
 */
typedef struct DhanyaHello {
  uint32_t protocolVersion; /* DHANYA_HOST_PROTOCOL_VERSION */
  uint32_t geckoPid;
} DhanyaHello;

/* geckoFlags: Gecko takes a sync_file fence with FRAME_DMABUF. */
#define DHANYA_GECKO_FRAME_FENCES 1u
/* geckoFlags: PRIVACY_POLICY follows HELLO. The host starts Chromium only
 * once it has read it. */
#define DHANYA_GECKO_SENDS_POLICY 2u

/* The privacy messages, see HOST_PROTOCOL.md "Privacy". */
typedef struct DhanyaPrivacy {
  uint32_t requestId; /* 0 where nothing is answered */
  uint32_t value;
} DhanyaPrivacy;

#define DHANYA_SECURITY_HTTPS 1u
#define DHANYA_SECURITY_CERT_ERROR 2u /* loaded past a certificate warning */
#define DHANYA_SECURITY_MIXED 4u      /* some content came over http */

/* CHECK_TRACKER */
#define DHANYA_TRACKER_IMAGE_OR_MEDIA 1u
#define DHANYA_TRACKER_PRIVATE 2u
#define DHANYA_TRACKER_URL_CUT 4u        /* the URL didn't fit */
#define DHANYA_TRACKER_CONTAINER_SHIFT 8 /* the container id: bits 8-31 */

#define DHANYA_CLEAR_FAILED 0u
#define DHANYA_CLEAR_DONE 1u
/* Stock CEF: only the storage of hosts with cookies could be cleared. */
#define DHANYA_CLEAR_PARTIAL 2u

/* geckoFlags: Gecko answers UI_EVENT requests. Without it the host refuses
 * dialogs, pickers, downloads and permissions itself and sends none. */
#define DHANYA_GECKO_UI (1u << 6)

/* geckoFlags: pages may use DRM (EME key systems other than ClearKey).
 * Absent: the host turns it off. HOST_PROTOCOL.md, "Media". */
#define DHANYA_GECKO_ALLOW_EME (1u << 11)
/* geckoFlags: Gecko shows picture-in-picture videos (DHANYA_LAYER_PIP). */
#define DHANYA_GECKO_PIP (1u << 12)

#define DHANYA_CONTEXT_PRIVATE 1u /* DhanyaCreateView.contextFlags */

/*
 * CREATE_VIEW, viewId = the new view's id (chosen by Gecko, nonzero).
 * Strings: initial url.
 * contextId is the container's userContextId; its data lives in
 * <root-cache>/ctx-<contextId>. With DHANYA_CONTEXT_PRIVATE the context keeps
 * everything in memory (one private context per contextId).
 * The host answers VIEW_CREATED once the browser exists.
 */
typedef struct DhanyaCreateView {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
  uint32_t contextId;
  uint32_t contextFlags;    /* DHANYA_CONTEXT_* */
  uint32_t wantsShared;     /* 1: use the dmabuf path when supported */
  uint32_t backgroundRGBA;  /* 0xRRGGBBAA, shown before the first paint */
  uint32_t frameRate;       /* windowless frame rate, 0 = default (60) */
} DhanyaCreateView;

/* CLOSE_VIEW, GO_BACK, GO_FORWARD, STOP, IME_CANCEL, SHUTDOWN: no body. */

/*
 * CREATE_VIEW, after its url string: an optional uint32_t viewFlags
 * (DHANYA_VIEW_*; absent from older Geckos: read as 0). After the string,
 * not in DhanyaCreateView, so older hosts still read the string right.
 */
#define DHANYA_VIEW_EXTERNAL_BEGIN_FRAME 1u /* frames on BEGIN_FRAME only */

/* BEGIN_FRAME: no body. Gecko sends one per display vsync to a shown view
 * created with DHANYA_VIEW_EXTERNAL_BEGIN_FRAME; the host then calls
 * SendExternalBeginFrame(), so the page renders in step with the display. */

/* SET_FRAME_RATE: the view's window moved to a display of another refresh
 * rate. Body DhanyaSetFrameRate; the host calls SetWindowlessFrameRate. */
typedef struct DhanyaSetFrameRate {
  uint32_t frameRate; /* Hz, 1..240 */
} DhanyaSetFrameRate;

/* LOAD_URI: Strings: url. */

typedef struct DhanyaReload {
  uint32_t bypassCache;
} DhanyaReload;

typedef struct DhanyaSetSize {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
} DhanyaSetSize;

/* SET_ACTIVE, SET_FOCUS, SET_MUTED */
typedef struct DhanyaBool {
  uint32_t value;
} DhanyaBool;

/* SET_ZOOM: page zoom factor, 1.0 = 100%. */
typedef struct DhanyaSetZoom {
  double factor;
} DhanyaSetZoom;

typedef enum DhanyaMouseType {
  DHANYA_MOUSE_DOWN = 0,
  DHANYA_MOUSE_UP = 1,
  DHANYA_MOUSE_MOVE = 2,
  DHANYA_MOUSE_LEAVE = 3,
  DHANYA_MOUSE_ENTER = 4
} DhanyaMouseType;

typedef struct DhanyaMouse {
  double x;
  double y;
  uint32_t type; /* DhanyaMouseType */
  int32_t button; /* DHANYA_BUTTON_* */
  uint32_t modifiers;
  int32_t clickCount;
} DhanyaMouse;

/* Deltas as in DOM WheelEvent: positive deltaY scrolls down. */
typedef struct DhanyaWheel {
  double x;
  double y;
  double deltaX;
  double deltaY;
  uint32_t deltaMode; /* DHANYA_WHEEL_DELTA_* */
  uint32_t modifiers;
} DhanyaWheel;

typedef enum DhanyaKeyType {
  DHANYA_KEY_DOWN = 0,
  DHANYA_KEY_UP = 1,
  DHANYA_KEY_PRESS = 2
} DhanyaKeyType;

/*
 * KEY. Strings: key (DOM KeyboardEvent.key), code (DOM .code), text (the
 * characters the key produces, empty for none).
 * A keydown with text inserts it (the host sends Chromium RawKeyDown + Char),
 * so Gecko must not also send a keypress for it.
 */
typedef struct DhanyaKey {
  uint32_t type; /* DhanyaKeyType */
  uint32_t keyCode; /* DOM KeyboardEvent.keyCode */
  uint32_t modifiers;
  uint32_t repeat;
} DhanyaKey;

/* IME_SET_COMPOSITION. Strings: text. */
typedef struct DhanyaImeSetComposition {
  int32_t cursor; /* caret offset in text, UTF-16 code units */
} DhanyaImeSetComposition;

/* IME_COMMIT: Strings: text. */

/*
 * FRAME_ACK: Gecko is done with a buffer (half of an shm frame, or a dmabuf
 * ring slot) and the host may write it again. Acks for an old generation
 * are ignored.
 */
typedef struct DhanyaFrameAck {
  uint32_t layer; /* DHANYA_LAYER_* */
  uint32_t generation;
  uint32_t index; /* shm half (0/1) or dmabuf slot */
} DhanyaFrameAck;

/*
 * NEW_WINDOW_REPLY, viewId = the opener.
 * allow 0: the host closes the new window.
 * allow 1, newViewId != 0: Gecko made a tab for it; the host binds the new
 *   window (which keeps window.opener) to newViewId and sends VIEW_CREATED
 *   for it. It inherits the opener's size, context and frame path until
 *   Gecko sends SET_SIZE.
 * allow 1, newViewId 0: open the URL in the opener's own view instead.
 */
typedef struct DhanyaNewWindowReply {
  uint32_t requestId;
  uint32_t allow;
  uint32_t newViewId;
} DhanyaNewWindowReply;

/* DhanyaContextMenuCommand.command */
typedef enum DhanyaContextMenuCommandId {
  DHANYA_CM_CANCEL = 0, /* the menu closed without a choice */
  DHANYA_CM_BACK = 1,
  DHANYA_CM_FORWARD = 2,
  DHANYA_CM_RELOAD = 3,
  DHANYA_CM_STOP = 4,
  DHANYA_CM_UNDO = 5,
  DHANYA_CM_REDO = 6,
  DHANYA_CM_CUT = 7,
  DHANYA_CM_COPY = 8,
  DHANYA_CM_PASTE = 9,
  DHANYA_CM_PASTE_PLAIN = 10, /* paste as plain text (match style) */
  DHANYA_CM_DELETE = 11,
  DHANYA_CM_SELECT_ALL = 12,
  DHANYA_CM_REPLACE_MISSPELLING = 13, /* arg: the replacement */
  DHANYA_CM_ADD_TO_DICTIONARY = 14,   /* arg: the word (empty: misspelledWord) */
  DHANYA_CM_VIEW_SOURCE = 15, /* host sends NEW_WINDOW_REQUEST for view-source: */
  DHANYA_CM_INSPECT = 16      /* does nothing; Gecko sends SHOW_DEVTOOLS */
} DhanyaContextMenuCommandId;

/*
 * CONTEXT_MENU_COMMAND: Gecko's answer to CONTEXT_MENU. Strings: arg (empty
 * when the command takes none). Edit commands run in the frame the menu was
 * opened in. Every menu gets exactly one answer; DHANYA_CM_CANCEL when the
 * user picked nothing or Gecko ran the item itself (open/copy/save link,
 * copy image, ...). A command for an unknown or closed requestId is ignored;
 * an unknown command id cancels the menu.
 */
typedef struct DhanyaContextMenuCommand {
  uint32_t requestId;
  uint32_t command; /* DhanyaContextMenuCommandId */
} DhanyaContextMenuCommand;

/*
 * SHOW_DEVTOOLS, viewId = the inspected view. Opens Chrome DevTools for it
 * as another windowless view, devtoolsViewId (chosen by Gecko like a
 * CREATE_VIEW id, nonzero, unused). The host answers VIEW_CREATED
 * (devtoolsViewId) once it exists; from then on devtoolsViewId takes the
 * ordinary per-view messages (SET_SIZE, input, FRAME_ACK, ...) and sends
 * frames, cursor, title and so on like any view. It uses the inspected
 * view's context; a private context keeps DevTools' own state in memory.
 *
 * If DevTools is already open for the view, the host focuses it and
 * inspects the point (if any); devtoolsViewId and the size are ignored, and
 * no VIEW_CREATED follows.
 *
 * The DevTools view goes away on CLOSE_DEVTOOLS, CLOSE_VIEW(devtoolsViewId),
 * the inspected view closing or crashing, or the frontend closing itself;
 * the host sends VIEW_CLOSED(devtoolsViewId) for all but CLOSE_VIEW.
 */
#define DHANYA_DEVTOOLS_NO_POINT (-1.0) /* inspectX/Y: nothing to inspect */
typedef struct DhanyaShowDevTools {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
  double inspectX; /* CSS px in the inspected view, or DHANYA_DEVTOOLS_NO_POINT */
  double inspectY;
  uint32_t devtoolsViewId;
  uint32_t wantsShared; /* as in CREATE_VIEW */
  uint32_t frameRate;   /* as in CREATE_VIEW */
} DhanyaShowDevTools;

/* CLOSE_DEVTOOLS, viewId = the inspected view: no body. */

/* DhanyaMediaAction.action, and bits (1 << n) of DhanyaMediaSession.actions.
 * The values match CEF's cef_media_session_action_t. */
typedef enum DhanyaMediaActionId {
  DHANYA_MEDIA_PLAY = 0,
  DHANYA_MEDIA_PAUSE = 1,
  DHANYA_MEDIA_STOP = 2,
  DHANYA_MEDIA_PREVIOUS_TRACK = 3,
  DHANYA_MEDIA_NEXT_TRACK = 4,
  DHANYA_MEDIA_SEEK_BACKWARD = 5, /* value: seconds, positive */
  DHANYA_MEDIA_SEEK_FORWARD = 6,  /* value: seconds, positive */
  DHANYA_MEDIA_SEEK_TO = 7,       /* value: position in seconds */
  DHANYA_MEDIA_SKIP_AD = 8,
  DHANYA_MEDIA_ENTER_PIP = 9,
  DHANYA_MEDIA_EXIT_PIP = 10,
  DHANYA_MEDIA_ACTION_COUNT = 11
} DhanyaMediaActionId;

/* MEDIA_ACTION: do this to the view's media session (a media key, a button
 * of the browser's media controls). Needs DHANYA_CAP_MEDIA_SESSION. */
typedef struct DhanyaMediaAction {
  uint32_t action; /* DhanyaMediaActionId */
  double value;    /* 0 when the action takes none */
} DhanyaMediaAction;

/* PIP_ENTER: put the video at this point (CSS px, as MOUSE) into
 * picture-in-picture. The PIP_* messages need DHANYA_CAP_PIP. */
typedef struct DhanyaPipEnter {
  double x;
  double y;
} DhanyaPipEnter;

/* PIP_SIZE: the space Gecko's window has for the video. Frames of
 * DHANYA_LAYER_PIP fit into it and keep the video's aspect ratio. */
typedef struct DhanyaPipSize {
  uint32_t width; /* device px */
  uint32_t height;
} DhanyaPipSize;

typedef enum DhanyaPipCommandId {
  DHANYA_PIP_TOGGLE_PLAYBACK = 0,
  DHANYA_PIP_CLOSE = 1,          /* the video goes on in the page */
  DHANYA_PIP_CLOSE_AND_PAUSE = 2
} DhanyaPipCommandId;

typedef struct DhanyaPipCommand {
  uint32_t command; /* DhanyaPipCommandId */
} DhanyaPipCommand;

/* A11Y_ENABLE, CARET_BROWSING: DhanyaBool. */

/* A11Y_ACTION. Strings: text (SET_VALUE: the value; SET_SELECTION: the
 * start node's text, then a second string with the end node's). */
#define DHANYA_A11Y_FOCUS 1u
#define DHANYA_A11Y_DEFAULT_ACTION 2u
#define DHANYA_A11Y_SCROLL_INTO_VIEW 3u /* start: 0 nearest, 1 top, 2 bottom */
#define DHANYA_A11Y_SET_VALUE 4u
#define DHANYA_A11Y_SET_SELECTION 5u
typedef struct DhanyaA11yAction {
  uint32_t action;
  uint32_t tree;     /* from the A11Y_UPDATE stream */
  int32_t node;      /* a DOM node id: > 0 */
  int32_t start;     /* SET_SELECTION: UTF-16 offset in node's text */
  int32_t endNode;   /* SET_SELECTION: same tree; == node for a text field */
  int32_t end;
} DhanyaA11yAction;

/* ------------------------------------------------------------------ */
/* host -> Gecko                                                       */
/* ------------------------------------------------------------------ */

/*
 * HELLO_REPLY. Strings: cefVersion, chromiumVersion. Then, after the
 * strings, an optional uint32_t capabilities (DHANYA_CAP_*; absent from
 * older hosts: read as 0). Gecko sends a feature's messages only when its
 * bit is set (HOST_PROTOCOL.md, "Extending the protocol").
 */
typedef struct DhanyaHelloReply {
  uint32_t protocolVersion;
  uint32_t sharedTextureSupported; /* dmabuf ring path is available */
  uint32_t hostPid;
} DhanyaHelloReply;

/* HELLO_REPLY capabilities, one bit per feature. */
#define DHANYA_CAP_EXTERNAL_BEGIN_FRAME (1u << 0) /* BEGIN_FRAME, viewFlags */
#define DHANYA_CAP_SET_FRAME_RATE (1u << 1)       /* SET_FRAME_RATE */
#define DHANYA_CAP_DEVTOOLS (1u << 4) /* SHOW_DEVTOOLS, CLOSE_DEVTOOLS */
#define DHANYA_CAP_DEVICE_CHOOSER (1u << 5) /* DEVICE_CHOOSER_* */
#define DHANYA_CAP_PRIVACY (1u << 16) /* messages 0x200-0x21F */
#define DHANYA_CAP_UI (1u << 6)       /* UI_COMMAND, UI_EVENT */
#define DHANYA_CAP_MEDIA_SESSION (1u << 11) /* AUDIO, MEDIA_* */
#define DHANYA_CAP_PIP (1u << 12)           /* PIP_*, DHANYA_LAYER_PIP */
#define DHANYA_CAP_AUTOFILL (1u << 10) /* AUTOFILL_COMMAND, AUTOFILL_EVENT */

#define DHANYA_CAP_ACCESSIBILITY (1u << 13) /* A11Y_*, CARET_BROWSING */

/* VIEW_CREATED: no body. */

/* VIEW_CLOSED: no body. The page closed itself (window.close()); the view
 * id is free again and Gecko closes the tab. No reply. */

/* URL_CHANGED. Strings: url. */
typedef struct DhanyaUrlChanged {
  uint32_t isSameDocument;
} DhanyaUrlChanged;

/* TITLE_CHANGED, CURSOR (a CSS cursor keyword), STATUS (empty clears):
 * Strings: the text. */

/* FAVICON_CHANGED. Strings: `count` urls. */
typedef struct DhanyaCount {
  uint32_t count;
} DhanyaCount;

typedef struct DhanyaLoadingState {
  uint32_t loading;
  uint32_t canGoBack;
  uint32_t canGoForward;
} DhanyaLoadingState;

typedef struct DhanyaLoadProgress {
  double progress; /* 0.0 .. 1.0 */
} DhanyaLoadProgress;

/* LOAD_ERROR. Strings: url, text. code is Chromium's net error (negative). */
typedef struct DhanyaLoadError {
  int32_t code;
} DhanyaLoadError;

/*
 * HISTORY, sent after each commit and title change.
 * Strings: `count` pairs of (url, title) for entries firstIndex ..
 * firstIndex+count-1, oldest first. Normally firstIndex = 0 and count =
 * totalCount; if the list does not fit a message the host sends a window
 * around the current entry.
 */
typedef struct DhanyaHistory {
  int32_t index; /* current entry, absolute; -1 when empty */
  uint32_t totalCount;
  uint32_t firstIndex;
  uint32_t count;
} DhanyaHistory;

/* AUDIO: DhanyaBool playing: the page makes sound (also while muted with
 * SET_MUTED). Only sent with DHANYA_CAP_MEDIA_SESSION. */

/* A11Y_UPDATE: then the rest of the body is the next piece of a stream of
 * records (DhanyaHostAccessibility.h). Only while A11Y_ENABLE is on. */
#define DHANYA_A11Y_FIRST 1u /* drop what came before */
#define DHANYA_A11Y_LAST 2u  /* the stream is complete: apply it */
typedef struct DhanyaA11yUpdate {
  uint32_t flags;
} DhanyaA11yUpdate;

/*
 * NEW_WINDOW_REQUEST, viewId = the opener. Strings: url, disposition.
 * disposition: "new-foreground-tab", "new-background-tab", "new-popup",
 * "new-window", "current-tab", "off-the-record", ...
 * Gecko answers NEW_WINDOW_REPLY with the same requestId.
 */
typedef struct DhanyaNewWindowRequest {
  uint32_t requestId;
  uint32_t userGesture;
} DhanyaNewWindowRequest;

typedef enum DhanyaRendererGoneStatus {
  DHANYA_RENDERER_ABNORMAL = 0,
  DHANYA_RENDERER_KILLED = 1,
  DHANYA_RENDERER_CRASHED = 2,
  DHANYA_RENDERER_OOM = 3,
  DHANYA_RENDERER_LAUNCH_FAILED = 4
} DhanyaRendererGoneStatus;

/* RENDERER_GONE. Strings: errorString. */
typedef struct DhanyaRendererGone {
  uint32_t status; /* DhanyaRendererGoneStatus */
  int32_t errorCode;
} DhanyaRendererGone;

/*
 * FRAME_SHM_SETUP, with one memfd (sealed against shrinking; map it
 * read-only). Sent before the first frame of a layer and on every resize.
 * The memfd holds two halves of `halfSize` bytes; half i starts at
 * i * halfSize. Each half is a width x height image, `stride` bytes per row.
 * Frames of an older generation are no longer sent; Gecko drops the old
 * mapping once it has the new one.
 */
typedef struct DhanyaFrameShmSetup {
  uint32_t layer;
  uint32_t generation;
  uint32_t width;  /* device px */
  uint32_t height; /* device px */
  uint32_t stride;
  uint32_t format; /* DHANYA_FORMAT_BGRA8 */
  uint64_t halfSize;
} DhanyaFrameShmSetup;

typedef struct DhanyaRect {
  int32_t x;
  int32_t y;
  int32_t width;
  int32_t height;
} DhanyaRect;

/*
 * FRAME_SHM: half `half` holds a new full frame. dirty rects (device px)
 * are what changed since the last frame Gecko got for this layer; the rest
 * of the image is valid too. Followed by `rectCount` DhanyaRect.
 * Gecko answers FRAME_ACK{layer, generation, half} once it no longer reads
 * the half.
 */
typedef struct DhanyaFrameShm {
  uint32_t layer;
  uint32_t generation;
  uint32_t half;
  uint32_t rectCount;
} DhanyaFrameShm;

typedef struct DhanyaPlane {
  uint32_t stride;
  uint32_t offset;
} DhanyaPlane;

/*
 * FRAME_DMABUF_SETUP, one per ring slot, with planeCount dmabuf fds (one per
 * plane, in order). ringSize slots together form the ring of a generation.
 */
typedef struct DhanyaFrameDmabufSetup {
  uint32_t layer;
  uint32_t generation;
  uint32_t slot;
  uint32_t ringSize;
  uint32_t width;  /* device px */
  uint32_t height; /* device px */
  uint32_t fourcc; /* DRM fourcc, e.g. AR24 */
  uint64_t modifier;
  uint32_t planeCount;
  DhanyaPlane planes[4];
} DhanyaFrameDmabufSetup;

/*
 * FRAME_DMABUF: slot `slot` holds a new full frame. Followed by `rectCount`
 * DhanyaRect, as for FRAME_SHM.
 * - With no fd, the GPU copy into the slot has finished (glFinish).
 * - With 1 fd (only if HELLO had DHANYA_GECKO_FRAME_FENCES): a sync_file
 *   fence (EGL_ANDROID_native_fence_sync, eglDupNativeFenceFDANDROID after
 *   the copy) that signals when the copy has finished. Gecko gives it to
 *   whatever reads the slot; it doesn't wait on it itself.
 * The slot is written again only after FRAME_ACK, either way.
 */
typedef struct DhanyaFrameDmabuf {
  uint32_t layer;
  uint32_t generation;
  uint32_t slot;
  uint32_t rectCount;
} DhanyaFrameDmabuf;

/* POPUP_SHOW, POPUP_HIDE: no body. The popup layer's frames are drawn at the
 * last POPUP_RECT while shown. */
/* POPUP_RECT: DhanyaRectF in CSS px, relative to the view. */
typedef struct DhanyaRectF {
  double x;
  double y;
  double width;
  double height;
} DhanyaRectF;

/* IME_RANGE: caret / composition bounds for the candidate window. */
typedef struct DhanyaImeRange {
  DhanyaRectF caret; /* CSS px, relative to the view */
  uint32_t from;     /* composition range, UTF-16 units */
  uint32_t to;
} DhanyaImeRange;

/* DhanyaContextMenu.typeFlags (values match Chromium's) */
#define DHANYA_CM_TYPE_PAGE 1u
#define DHANYA_CM_TYPE_FRAME 2u /* frameUrl is set (also in the main frame) */
#define DHANYA_CM_TYPE_LINK 4u
#define DHANYA_CM_TYPE_MEDIA 8u
#define DHANYA_CM_TYPE_SELECTION 16u
#define DHANYA_CM_TYPE_EDITABLE 32u

/* DhanyaContextMenu.mediaType */
#define DHANYA_CM_MEDIA_NONE 0u
#define DHANYA_CM_MEDIA_IMAGE 1u
#define DHANYA_CM_MEDIA_VIDEO 2u
#define DHANYA_CM_MEDIA_AUDIO 3u
#define DHANYA_CM_MEDIA_CANVAS 4u
#define DHANYA_CM_MEDIA_FILE 5u
#define DHANYA_CM_MEDIA_PLUGIN 6u

/* DhanyaContextMenu.mediaFlags */
#define DHANYA_CM_MEDIAFLAG_IN_ERROR 1u
#define DHANYA_CM_MEDIAFLAG_PAUSED 2u
#define DHANYA_CM_MEDIAFLAG_MUTED 4u
#define DHANYA_CM_MEDIAFLAG_LOOP 8u
#define DHANYA_CM_MEDIAFLAG_CAN_SAVE 16u
#define DHANYA_CM_MEDIAFLAG_HAS_AUDIO 32u
#define DHANYA_CM_MEDIAFLAG_CONTROLS 128u

/* DhanyaContextMenu.editFlags */
#define DHANYA_CM_EDIT_CAN_UNDO 1u
#define DHANYA_CM_EDIT_CAN_REDO 2u
#define DHANYA_CM_EDIT_CAN_CUT 4u
#define DHANYA_CM_EDIT_CAN_COPY 8u
#define DHANYA_CM_EDIT_CAN_PASTE 16u
#define DHANYA_CM_EDIT_CAN_DELETE 32u
#define DHANYA_CM_EDIT_CAN_SELECT_ALL 64u

/* Caps on DhanyaContextMenu strings (bytes, cut on a UTF-8 boundary). A cut
 * string sets DHANYA_CM_TRUNCATED_<field> in `truncated`. */
#define DHANYA_CM_MAX_URL 8192u
#define DHANYA_CM_MAX_TEXT 16384u /* selectionText */
#define DHANYA_CM_MAX_SHORT 1024u /* titleText, misspelledWord, suggestions */
#define DHANYA_CM_MAX_SUGGESTIONS 8u

#define DHANYA_CM_TRUNCATED_LINK 1u
#define DHANYA_CM_TRUNCATED_SRC 2u
#define DHANYA_CM_TRUNCATED_SELECTION 4u
#define DHANYA_CM_TRUNCATED_OTHER 8u /* title, page, frame url, spelling */

/*
 * CONTEXT_MENU: the page wants a context menu (right click, menu key,
 * long press). x/y are in the same space as MOUSE x/y (CSS px relative to
 * the view). Strings, in order: linkUrl, titleText (an image's title or alt
 * text, often empty; CEF has no link text), srcUrl, pageUrl, frameUrl, selectionText,
 * misspelledWord, then `suggestionCount` dictionary suggestions.
 * Gecko shows its menu and answers CONTEXT_MENU_COMMAND with requestId.
 * A newer CONTEXT_MENU replaces an unanswered one (the old one is closed
 * with CONTEXT_MENU_CLOSED).
 */
typedef struct DhanyaContextMenu {
  double x;
  double y;
  uint32_t requestId;
  uint32_t typeFlags;  /* DHANYA_CM_TYPE_* */
  uint32_t mediaType;  /* DHANYA_CM_MEDIA_* */
  uint32_t mediaFlags; /* DHANYA_CM_MEDIAFLAG_* */
  uint32_t editFlags;  /* DHANYA_CM_EDIT_* */
  uint32_t isSpellcheckable;
  uint32_t hasImageContents;
  uint32_t truncated; /* DHANYA_CM_TRUNCATED_* */
  uint32_t suggestionCount;
} DhanyaContextMenu;

/*
 * CONTEXT_MENU_CLOSED: the host dropped menu requestId before Gecko answered
 * (the view navigated, was hidden or closed, its renderer died, or a newer
 * menu replaced it). Gecko hides its menu; no answer is needed and a late
 * one is ignored.
 */
typedef struct DhanyaContextMenuClosed {
  uint32_t requestId;
} DhanyaContextMenuClosed;

/* ------------------------------------------------------------------ */
/* Device choosers (v2)                                                */
/* ------------------------------------------------------------------ */

/* DhanyaDeviceChooserShow.kind */
#define DHANYA_DC_KIND_USB 0u
#define DHANYA_DC_KIND_HID 1u
#define DHANYA_DC_KIND_SERIAL 2u
#define DHANYA_DC_KIND_BLUETOOTH 3u
#define DHANYA_DC_KIND_BLUETOOTH_SCAN 4u /* allow/block; options informative */
#define DHANYA_DC_KIND_OTHER 5u

/* DhanyaDeviceOption.flags */
#define DHANYA_DC_OPTION_PAIRED 1u
#define DHANYA_DC_OPTION_CONNECTED 2u

/* Option names are cut to this many bytes (UTF-8 boundary). */
#define DHANYA_DC_MAX_NAME 256u
/* SHOW carries at most this many options; the rest follow as ADD updates. */
#define DHANYA_DC_MAX_INITIAL 64u

/* One chooser option. Followed on the wire by its name string. */
typedef struct DhanyaDeviceOption {
  uint32_t id;     /* stable for the chooser's life; never 0 */
  int32_t signal;  /* Bluetooth signal level 0..4, -1 = none */
  uint32_t flags;  /* DHANYA_DC_OPTION_* */
} DhanyaDeviceOption;

/* DhanyaDeviceChooserShow.state, DHANYA_DC_UPDATE_STATE value */
#define DHANYA_DC_STATE_ADAPTER_OFF 1u /* Bluetooth adapter is off */
#define DHANYA_DC_STATE_SCANNING 2u    /* scanning for devices */
#define DHANYA_DC_STATE_INITIALIZED 4u /* first enumeration finished */

/*
 * DEVICE_CHOOSER_SHOW: a page called requestDevice()/requestPort() (or
 * Bluetooth requestLEScan()). Strings: origin (of the requesting frame),
 * then `optionCount` times DhanyaDeviceOption + name. Gecko shows its picker
 * and answers DEVICE_CHOOSER_REPLY exactly once, unless the host sends
 * DEVICE_CHOOSER_CLOSE first. A view has at most one chooser at a time.
 */
typedef struct DhanyaDeviceChooserShow {
  uint32_t requestId;
  uint32_t kind;  /* DHANYA_DC_KIND_* */
  uint32_t state; /* DHANYA_DC_STATE_* */
  uint32_t optionCount;
} DhanyaDeviceChooserShow;

/* DhanyaDeviceChooserUpdate.op */
#define DHANYA_DC_UPDATE_ADD 0u    /* option appended; name follows */
#define DHANYA_DC_UPDATE_REMOVE 1u /* option.id is gone */
#define DHANYA_DC_UPDATE_CHANGE 2u /* option.id changed; name follows */
#define DHANYA_DC_UPDATE_STATE 3u  /* state = new DHANYA_DC_STATE_* bits */

/* DEVICE_CHOOSER_UPDATE. Strings: name, for ADD and CHANGE. */
typedef struct DhanyaDeviceChooserUpdate {
  uint32_t requestId;
  uint32_t op;    /* DHANYA_DC_UPDATE_* */
  uint32_t state; /* STATE only */
  DhanyaDeviceOption option; /* ADD, REMOVE, CHANGE */
} DhanyaDeviceChooserUpdate;

/* DEVICE_CHOOSER_CLOSE: the host dropped the chooser (the frame navigated
 * or went away, the view closed). Gecko hides its picker; no reply. */
typedef struct DhanyaDeviceChooserClose {
  uint32_t requestId;
} DhanyaDeviceChooserClose;

/* DhanyaDeviceChooserReply.action */
#define DHANYA_DC_REPLY_SELECT 0u /* grant optionId (ignored for BLUETOOTH_SCAN:
                                     allow) */
#define DHANYA_DC_REPLY_CANCEL 1u /* grant nothing (BLUETOOTH_SCAN: block) */
#define DHANYA_DC_REPLY_RESCAN 2u /* scan again; the chooser stays open */

/*
 * DEVICE_CHOOSER_REPLY, Gecko -> host. SELECT and CANCEL end the chooser; a
 * SELECT whose option is gone cancels. Replies for an unknown or ended
 * requestId are ignored.
 */
typedef struct DhanyaDeviceChooserReply {
  uint32_t requestId;
  uint32_t action; /* DHANYA_DC_REPLY_* */
  uint32_t optionId;
} DhanyaDeviceChooserReply;

/*
 * UI_COMMAND (Gecko -> host) and UI_EVENT (host -> Gecko): browser UI around
 * the page (dialogs, pickers, downloads, permissions, find, print, ...).
 * viewId 0: the process itself (downloads). One string: a piece of a UTF-8
 * JSON object with a "type"; the types are in HOST_PROTOCOL.md, "Browser
 * UI". With DHANYA_UI_MORE the text goes on in the next message of the same
 * type and viewId. Pieces end on a character boundary.
 */
typedef struct DhanyaUI {
  uint32_t flags; /* DHANYA_UI_* */
} DhanyaUI;
#define DHANYA_UI_MORE 1u
#define DHANYA_UI_MAX_PIECE 60000u             /* bytes of text per message */
#define DHANYA_UI_MAX_TEXT (16u * 1024 * 1024) /* bytes of a whole object */

/*
 * EME_BLOCKED: a page asked for a DRM system (requestMediaKeySystemAccess)
 * and was told NotSupportedError. Once per document and system. Strings: the
 * key system ("com.widevine.alpha" or "com.microsoft.playready"), and the
 * URL of the frame that asked (empty if over DHANYA_EME_MAX_URL bytes).
 */
#define DHANYA_EME_MAX_URL 8192u
typedef struct DhanyaEmeBlocked {
  uint32_t isMainFrame;
} DhanyaEmeBlocked;

/* DhanyaMediaSession.flags */
#define DHANYA_MEDIA_CONTROLLABLE 1u /* else: hide the controls */
#define DHANYA_MEDIA_PLAYING 2u
#define DHANYA_MEDIA_HAS_POSITION 4u /* duration, position, rate are set */

#define DHANYA_MEDIA_MAX_TEXT 1024u /* title, artist, album (bytes) */
#define DHANYA_MEDIA_MAX_URL 4096u  /* longer artwork URLs are left out */
#define DHANYA_MEDIA_MAX_ARTWORK 8u

/*
 * MEDIA_SESSION: the view's whole media session state (Chromium's, which
 * includes navigator.mediaSession), after a change. The host downloads the
 * first artwork itself (Chromium's sandbox decodes it) and sends the pixels
 * as DHANYA_LAYER_ARTWORK; Gecko never fetches these URLs. Strings: title, artist,
 * album, then for each of artworkCount images: src, type, sizes ("96x96",
 * empty if unknown).
 */
typedef struct DhanyaMediaSession {
  uint32_t flags;   /* DHANYA_MEDIA_* */
  uint32_t actions; /* bit n: DhanyaMediaActionId n is supported */
  double duration;  /* seconds, -1 if endless */
  double position;  /* seconds, when this was sent */
  double rate;      /* 0 while paused */
  uint32_t artworkCount;
} DhanyaMediaSession;

/*
 * PIP_STATE: a video entered or left picture-in-picture, or what is below
 * changed. While active, its frames come as FRAME_SHM of DHANYA_LAYER_PIP.
 */
typedef struct DhanyaPipState {
  uint32_t active;
  uint32_t playing;
  uint32_t videoWidth; /* the video's own size, px */
  uint32_t videoHeight;
} DhanyaPipState;

/* ------------------------------------------------------------------ */
/* Passwords and autofill. HOST_PROTOCOL.md, "Passwords and autofill".   */
/* ------------------------------------------------------------------ */

/* Caps on the strings below, in bytes. Longer ones drop the message. */
#define DHANYA_AUTOFILL_MAX_JSON 49152u
#define DHANYA_AUTOFILL_MAX_ID 128u
#define DHANYA_AUTOFILL_MAX_ORIGIN 1024u
#define DHANYA_AUTOFILL_MAX_ANCESTORS 32u

/* DhanyaAutofillEvent.kind */
typedef enum DhanyaAutofillKind {
  DHANYA_AUTOFILL_FORMS = 1,  /* the document's forms; no values */
  DHANYA_AUTOFILL_FOCUS = 2,  /* a field got focus or was clicked */
  DHANYA_AUTOFILL_BLUR = 3,   /* it lost focus, or the page scrolled */
  DHANYA_AUTOFILL_INPUT = 4,  /* the user typed; never a password's text */
  DHANYA_AUTOFILL_SUBMIT = 5, /* values of a submitted form */
  DHANYA_AUTOFILL_EDITED = 6  /* a filled generated password was edited */
} DhanyaAutofillKind;

/*
 * AUTOFILL_EVENT. Strings: frameId, documentId, origin, ancestorOrigins,
 * json.
 * - frameId, origin and ancestorOrigins (parent first, top last, separated
 *   by '\n'; empty for the main frame) are the browser process's own. An
 *   opaque origin is "null".
 * - documentId and json come from the renderer: untrusted.
 * - x/y/width/height: the field, CSS px relative to the view (FOCUS, INPUT).
 * The host drops SUBMIT and EDITED for private contexts.
 */
typedef struct DhanyaAutofillEvent {
  double x;
  double y;
  double width;
  double height;
  uint32_t kind; /* DhanyaAutofillKind */
} DhanyaAutofillEvent;

/*
 * AUTOFILL_COMMAND: no struct. Strings: frameId, documentId, origin, json.
 * The host delivers json to the frame only if the frame's document still has
 * that origin (which can't be "null"); the renderer only if documentId is
 * still its document. Otherwise it is dropped without an answer.
 */

#pragma pack(pop)

#ifdef __cplusplus
}
#endif

#if defined(__cplusplus)
#  define DHANYA_STATIC_ASSERT(c, m) static_assert(c, m)
#else
#  define DHANYA_STATIC_ASSERT(c, m) _Static_assert(c, m)
#endif
DHANYA_STATIC_ASSERT(sizeof(DhanyaMsgHeader) == 16, "header");
DHANYA_STATIC_ASSERT(sizeof(DhanyaCreateView) == 44, "CreateView");
DHANYA_STATIC_ASSERT(sizeof(DhanyaSetFrameRate) == 4, "SetFrameRate");
DHANYA_STATIC_ASSERT(sizeof(DhanyaMouse) == 32, "Mouse");
DHANYA_STATIC_ASSERT(sizeof(DhanyaWheel) == 40, "Wheel");
DHANYA_STATIC_ASSERT(sizeof(DhanyaFrameShmSetup) == 32, "FrameShmSetup");
DHANYA_STATIC_ASSERT(sizeof(DhanyaFrameDmabufSetup) == 72, "FrameDmabufSetup");
DHANYA_STATIC_ASSERT(sizeof(DhanyaImeRange) == 40, "ImeRange");
DHANYA_STATIC_ASSERT(sizeof(DhanyaContextMenuCommand) == 8, "ContextMenuCommand");
DHANYA_STATIC_ASSERT(sizeof(DhanyaContextMenu) == 52, "ContextMenu");
DHANYA_STATIC_ASSERT(sizeof(DhanyaDeviceOption) == 12, "DeviceOption");
DHANYA_STATIC_ASSERT(sizeof(DhanyaDeviceChooserShow) == 16, "DeviceChooserShow");
DHANYA_STATIC_ASSERT(sizeof(DhanyaDeviceChooserUpdate) == 24, "DeviceChooserUpdate");
DHANYA_STATIC_ASSERT(sizeof(DhanyaDeviceChooserReply) == 12, "DeviceChooserReply");
DHANYA_STATIC_ASSERT(sizeof(DhanyaShowDevTools) == 52, "ShowDevTools");
DHANYA_STATIC_ASSERT(sizeof(DhanyaMediaAction) == 12, "MediaAction");
DHANYA_STATIC_ASSERT(sizeof(DhanyaMediaSession) == 36, "MediaSession");
DHANYA_STATIC_ASSERT(sizeof(DhanyaAutofillEvent) == 36, "AutofillEvent");
#undef DHANYA_STATIC_ASSERT

#endif /* DhanyaHostProtocol_h */
