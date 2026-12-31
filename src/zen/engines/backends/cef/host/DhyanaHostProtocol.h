/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * dhyana-cef-host <-> Gecko wire protocol, v2. See ../HOST_PROTOCOL.md.
 *
 * Included by both sides (libxul's CefBackend and dhyana-cef-host), so this
 * file holds plain C types and constants only: nothing from Mozilla or CEF.
 *
 * Every datagram on the SOCK_SEQPACKET socket is
 *
 *     DhyanaMsgHeader | fixed body struct for the type | trailing strings
 *
 * - Integers and doubles are little-endian, structs are packed (no padding;
 *   the static asserts below pin the sizes). Read them with memcpy, not by
 *   casting the receive buffer.
 * - A string is uint32_t byte length + that many UTF-8 bytes, no NUL.
 *   Trailing strings follow the fixed struct in the order the comment on the
 *   struct lists them. A body may be longer than the reader expects; readers
 *   ignore extra bytes, so fields can be appended in a later version.
 * - Up to DHYANA_MAX_FDS file descriptors ride along with SCM_RIGHTS.
 * - Coordinates and sizes are CSS pixels unless a field says "device px".
 * - Modifiers, mouse buttons and wheel delta modes use nsIZenEngineView's
 *   constants (DHYANA_MOD_*, DHYANA_BUTTON_*, DHYANA_WHEEL_* mirror them).
 *
 * DhyanaHostIpc.h has a small reader/writer for these messages.
 */

#ifndef DhyanaHostProtocol_h
#define DhyanaHostProtocol_h

#include <stdint.h>

#define DHYANA_HOST_PROTOCOL_VERSION 1u

/* Largest datagram, header included. */
#define DHYANA_MAX_MESSAGE 65536u
/* File descriptors per message. */
#define DHYANA_MAX_FDS 4u
/* Dirty rects per frame message; past that the sender sends their bounds. */
#define DHYANA_MAX_DIRTY_RECTS 64u
/* Ring size of the dmabuf path. Gecko holds the shown slot, and WebRender
 * keeps a replaced one for the frames still in flight on the GPU (about
 * 3 frames, ~50 ms at 60 Hz, measured), so 3 left the host one slot and
 * capped GPU frames at ~30 fps. Readers take any ringSize up to 8. */
#define DHYANA_DMABUF_RING 6u

/* Command-line switches Gecko passes to dhyana-cef-host. */
#define DHYANA_SWITCH_IPC_FD "--ipc-fd="
#define DHYANA_SWITCH_ROOT_CACHE "--root-cache="
#define DHYANA_SWITCH_OZONE "--ozone=" /* "x11" or "headless" */
#define DHYANA_SWITCH_LOCALE "--locale="
// The DRM render node Gecko draws with. The host and Chromium open no other
// card; without it there are no GPU frames and no hardware video decoding.
#define DHYANA_SWITCH_RENDER_NODE "--render-node="
// "1": Chromium may decode video on that node (VA-API).
#define DHYANA_SWITCH_HARDWARE_VIDEO "--hardware-video="

#ifdef __cplusplus
extern "C" {
#endif

#pragma pack(push, 1)

typedef struct DhyanaMsgHeader {
  uint32_t type;   /* DhyanaMsgType */
  uint32_t viewId; /* 0: the process itself */
  uint32_t bodyLen;
  uint32_t seq; /* per-direction counter, for logs only */
} DhyanaMsgHeader;

typedef enum DhyanaMsgType {
  /* Gecko -> host */
  DHYANA_MSG_HELLO = 1,
  DHYANA_MSG_CREATE_VIEW = 2,
  DHYANA_MSG_CLOSE_VIEW = 3,
  DHYANA_MSG_LOAD_URI = 4,
  DHYANA_MSG_GO_BACK = 5,
  DHYANA_MSG_GO_FORWARD = 6,
  DHYANA_MSG_STOP = 7,
  DHYANA_MSG_RELOAD = 8,
  DHYANA_MSG_SET_SIZE = 9,
  DHYANA_MSG_SET_ACTIVE = 10,
  DHYANA_MSG_SET_FOCUS = 11,
  DHYANA_MSG_SET_ZOOM = 12,
  DHYANA_MSG_SET_MUTED = 13,
  DHYANA_MSG_MOUSE = 14,
  DHYANA_MSG_WHEEL = 15,
  DHYANA_MSG_KEY = 16,
  DHYANA_MSG_IME_SET_COMPOSITION = 17,
  DHYANA_MSG_IME_COMMIT = 18,
  DHYANA_MSG_IME_CANCEL = 19,
  DHYANA_MSG_FRAME_ACK = 20,
  DHYANA_MSG_NEW_WINDOW_REPLY = 21,
  DHYANA_MSG_SHUTDOWN = 22,
  DHYANA_MSG_CONTEXT_MENU_COMMAND = 23,
  DHYANA_MSG_BEGIN_FRAME = 24,    /* if DHYANA_CAP_EXTERNAL_BEGIN_FRAME */
  DHYANA_MSG_SET_FRAME_RATE = 25, /* if DHYANA_CAP_SET_FRAME_RATE */

  /* Gecko -> host, DevTools (64-79) */
  DHYANA_MSG_SHOW_DEVTOOLS = 64,
  DHYANA_MSG_CLOSE_DEVTOOLS = 65,

  /* Gecko -> host, device pickers (80-95) */
  DHYANA_MSG_DEVICE_CHOOSER_REPLY = 80,

  /* Privacy (Gecko -> host 0x200-0x20F, host -> Gecko 0x210-0x21F).
   * Every one is a DhyanaPrivacy and one string. */
  DHYANA_MSG_PRIVACY_POLICY = 0x200, /* "key=value" lines */
  DHYANA_MSG_CLEAR_DATA = 0x201,     /* "key=value" lines */
  /* value: 1 allow, 0 block; a URL to load instead, or empty */
  DHYANA_MSG_NAVIGATION_VERDICT = 0x202,
  /* value: 1 allow, 0 block, 2 answer it here with the string: MIME type (with
   * ";base64" if so encoded), newline, length of the body in bytes, newline,
   * body, then a script for the frame's isolated world or nothing */
  DHYANA_MSG_TRACKER_VERDICT = 0x203,
  /* value: DHYANA_NAVIGATION_*; where it comes from, newline, url */
  DHYANA_MSG_CHECK_NAVIGATION = 0x210,
  DHYANA_MSG_CLEAR_DATA_DONE = 0x211, /* value: DHYANA_CLEAR_* */
  DHYANA_MSG_SECURITY_STATE = 0x212,  /* value: DHYANA_SECURITY_* */
  /* value: DHYANA_TRACKER_*; top-level origin, newline, url */
  DHYANA_MSG_CHECK_TRACKER = 0x213,

  /* Gecko -> host, browser UI (96-143) */
  DHYANA_MSG_UI_COMMAND = 96,

  /* Gecko -> host, media (160-191) */
  DHYANA_MSG_MEDIA_ACTION = 160,
  DHYANA_MSG_PIP_ENTER = 161,
  DHYANA_MSG_PIP_SIZE = 162,
  DHYANA_MSG_PIP_COMMAND = 163,

  /* Gecko -> host, passwords and autofill (144-159) */
  DHYANA_MSG_AUTOFILL_COMMAND = 144,

  /* Gecko -> host, accessibility (192-207) */
  DHYANA_MSG_A11Y_ENABLE = 192,
  DHYANA_MSG_A11Y_ACTION = 193,
  DHYANA_MSG_CARET_BROWSING = 194,

  /* host -> Gecko */
  DHYANA_MSG_HELLO_REPLY = 0x100,
  DHYANA_MSG_VIEW_CREATED = 0x101,
  DHYANA_MSG_URL_CHANGED = 0x102,
  DHYANA_MSG_TITLE_CHANGED = 0x103,
  DHYANA_MSG_FAVICON_CHANGED = 0x104,
  DHYANA_MSG_LOADING_STATE = 0x105,
  DHYANA_MSG_LOAD_PROGRESS = 0x106,
  DHYANA_MSG_LOAD_ERROR = 0x107,
  DHYANA_MSG_HISTORY = 0x108,
  DHYANA_MSG_CURSOR = 0x109,
  DHYANA_MSG_STATUS = 0x10A,
  DHYANA_MSG_AUDIO = 0x10B,
  DHYANA_MSG_NEW_WINDOW_REQUEST = 0x10C,
  DHYANA_MSG_RENDERER_GONE = 0x10D,
  DHYANA_MSG_FRAME_SHM_SETUP = 0x10E, /* carries 1 fd */
  DHYANA_MSG_FRAME_SHM = 0x10F,
  DHYANA_MSG_FRAME_DMABUF_SETUP = 0x110, /* carries planeCount fds */
  DHYANA_MSG_FRAME_DMABUF = 0x111,
  DHYANA_MSG_POPUP_SHOW = 0x112,
  DHYANA_MSG_POPUP_RECT = 0x113,
  DHYANA_MSG_POPUP_HIDE = 0x114,
  DHYANA_MSG_IME_RANGE = 0x115,
  DHYANA_MSG_VIEW_CLOSED = 0x116,
  DHYANA_MSG_CONTEXT_MENU = 0x117,
  DHYANA_MSG_CONTEXT_MENU_CLOSED = 0x118,

  /* host -> Gecko, device pickers (0x150-0x15F) */
  DHYANA_MSG_DEVICE_CHOOSER_SHOW = 0x150,
  DHYANA_MSG_DEVICE_CHOOSER_UPDATE = 0x151,
  DHYANA_MSG_DEVICE_CHOOSER_CLOSE = 0x152,

  /* host -> Gecko, browser UI (0x160-0x18F) */
  DHYANA_MSG_UI_EVENT = 0x160,

  /* host -> Gecko, media (0x1A0-0x1BF) */
  DHYANA_MSG_EME_BLOCKED = 0x1A0,
  DHYANA_MSG_MEDIA_SESSION = 0x1A1,
  DHYANA_MSG_PIP_STATE = 0x1A2,

  /* host -> Gecko, passwords and autofill (0x190-0x19F) */
  DHYANA_MSG_AUTOFILL_EVENT = 0x190,

  /* host -> Gecko, accessibility (0x1C0-0x1CF) */
  DHYANA_MSG_A11Y_UPDATE = 0x1C0
} DhyanaMsgType;

/* nsIZenEngineView constants. */
#define DHYANA_MOD_SHIFT 1u
#define DHYANA_MOD_CONTROL 2u
#define DHYANA_MOD_ALT 4u
#define DHYANA_MOD_META 8u
#define DHYANA_MOD_CAPSLOCK 16u

#define DHYANA_BUTTON_NONE (-1)
#define DHYANA_BUTTON_LEFT 0
#define DHYANA_BUTTON_MIDDLE 1
#define DHYANA_BUTTON_RIGHT 2

#define DHYANA_WHEEL_DELTA_PIXEL 0u
#define DHYANA_WHEEL_DELTA_LINE 1u
#define DHYANA_WHEEL_DELTA_PAGE 2u

/* Frame layers. */
#define DHYANA_LAYER_MAIN 0u
#define DHYANA_LAYER_POPUP 1u
#define DHYANA_LAYER_PIP 2u /* the picture-in-picture video, always shm */
/* One frame: the decoded image of the current MEDIA_SESSION's first artwork.
 * Always shm. */
#define DHYANA_LAYER_ARTWORK 3u

/* DhyanaFrameShmSetup.format */
#define DHYANA_FORMAT_BGRA8 1u /* B,G,R,A bytes; premultiplied alpha */

/* ------------------------------------------------------------------ */
/* Gecko -> host                                                       */
/* ------------------------------------------------------------------ */

/*
 * HELLO, viewId 0. Strings: appVersion. Then, after the string, an optional
 * uint32_t geckoFlags (DHYANA_GECKO_*; absent from older Geckos: read as 0).
 * It follows the string so that older hosts, which ignore extra bytes, still
 * read the string right. The host answers HELLO_REPLY.
 */
typedef struct DhyanaHello {
  uint32_t protocolVersion; /* DHYANA_HOST_PROTOCOL_VERSION */
  uint32_t geckoPid;
} DhyanaHello;

/* geckoFlags: Gecko takes a sync_file fence with FRAME_DMABUF. */
#define DHYANA_GECKO_FRAME_FENCES 1u
/* geckoFlags: PRIVACY_POLICY follows HELLO. The host starts Chromium only
 * once it has read it. */
#define DHYANA_GECKO_SENDS_POLICY 2u

/* The privacy messages, see HOST_PROTOCOL.md "Privacy". */
typedef struct DhyanaPrivacy {
  uint32_t requestId; /* 0 where nothing is answered */
  uint32_t value;
} DhyanaPrivacy;

#define DHYANA_SECURITY_HTTPS 1u
#define DHYANA_SECURITY_CERT_ERROR 2u /* loaded past a certificate warning */
#define DHYANA_SECURITY_MIXED 4u      /* some content came over http */

/* CHECK_NAVIGATION */
#define DHYANA_NAVIGATION_MAIN_FRAME 1u
#define DHYANA_NAVIGATION_PRIVATE 2u
#define DHYANA_NAVIGATION_STRIP 4u /* may get another URL as its answer */
#define DHYANA_NAVIGATION_CONTAINER_SHIFT 8 /* the container id: bits 8-31 */

/* CHECK_TRACKER */
#define DHYANA_TRACKER_IMAGE_OR_MEDIA 1u
#define DHYANA_TRACKER_PRIVATE 2u
#define DHYANA_TRACKER_URL_CUT 4u        /* the URL didn't fit */
#define DHYANA_TRACKER_KIND_SHIFT 3      /* bits 3-5: one of these */
#define DHYANA_TRACKER_KIND_OTHER 0u
#define DHYANA_TRACKER_KIND_SCRIPT 1u
#define DHYANA_TRACKER_KIND_FETCH 2u /* and XMLHttpRequest */
#define DHYANA_TRACKER_KIND_FRAME 3u
#define DHYANA_TRACKER_KIND_IMAGE 4u
#define DHYANA_TRACKER_CONTAINER_SHIFT 8 /* the container id: bits 8-31 */

#define DHYANA_CLEAR_FAILED 0u
#define DHYANA_CLEAR_DONE 1u
/* Stock CEF: only the storage of hosts with cookies could be cleared. */
#define DHYANA_CLEAR_PARTIAL 2u

/* geckoFlags: Gecko answers UI_EVENT requests. Without it the host refuses
 * dialogs, pickers, downloads and permissions itself and sends none. */
#define DHYANA_GECKO_UI (1u << 6)

/* geckoFlags: pages may use DRM (EME key systems other than ClearKey).
 * Absent: the host turns it off. HOST_PROTOCOL.md, "Media". */
#define DHYANA_GECKO_ALLOW_EME (1u << 11)
/* geckoFlags: Gecko shows picture-in-picture videos (DHYANA_LAYER_PIP). */
#define DHYANA_GECKO_PIP (1u << 12)

#define DHYANA_CONTEXT_PRIVATE 1u /* DhyanaCreateView.contextFlags */

/*
 * CREATE_VIEW, viewId = the new view's id (chosen by Gecko, nonzero).
 * Strings: initial url.
 * contextId is the container's userContextId; its data lives in
 * <root-cache>/ctx-<contextId>. With DHYANA_CONTEXT_PRIVATE the context keeps
 * everything in memory (one private context per contextId).
 * The host answers VIEW_CREATED once the browser exists.
 */
typedef struct DhyanaCreateView {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
  uint32_t contextId;
  uint32_t contextFlags;    /* DHYANA_CONTEXT_* */
  uint32_t wantsShared;     /* 1: use the dmabuf path when supported */
  uint32_t backgroundRGBA;  /* 0xRRGGBBAA, shown before the first paint */
  uint32_t frameRate;       /* windowless frame rate, 0 = default (60) */
} DhyanaCreateView;

/* CLOSE_VIEW, GO_BACK, GO_FORWARD, STOP, IME_CANCEL, SHUTDOWN: no body. */

/*
 * CREATE_VIEW, after its url string: an optional uint32_t viewFlags
 * (DHYANA_VIEW_*; absent from older Geckos: read as 0). After the string,
 * not in DhyanaCreateView, so older hosts still read the string right.
 */
#define DHYANA_VIEW_EXTERNAL_BEGIN_FRAME 1u /* frames on BEGIN_FRAME only */

/* BEGIN_FRAME: no body. Gecko sends one per display vsync to a shown view
 * created with DHYANA_VIEW_EXTERNAL_BEGIN_FRAME; the host then calls
 * SendExternalBeginFrame(), so the page renders in step with the display. */

/* SET_FRAME_RATE: the view's window moved to a display of another refresh
 * rate. Body DhyanaSetFrameRate; the host calls SetWindowlessFrameRate. */
typedef struct DhyanaSetFrameRate {
  uint32_t frameRate; /* Hz, 1..240 */
} DhyanaSetFrameRate;

/* LOAD_URI: Strings: url. */

typedef struct DhyanaReload {
  uint32_t bypassCache;
} DhyanaReload;

typedef struct DhyanaSetSize {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
} DhyanaSetSize;

/* SET_ACTIVE, SET_FOCUS, SET_MUTED */
typedef struct DhyanaBool {
  uint32_t value;
} DhyanaBool;

/* SET_ZOOM: page zoom factor, 1.0 = 100%. */
typedef struct DhyanaSetZoom {
  double factor;
} DhyanaSetZoom;

typedef enum DhyanaMouseType {
  DHYANA_MOUSE_DOWN = 0,
  DHYANA_MOUSE_UP = 1,
  DHYANA_MOUSE_MOVE = 2,
  DHYANA_MOUSE_LEAVE = 3,
  DHYANA_MOUSE_ENTER = 4
} DhyanaMouseType;

typedef struct DhyanaMouse {
  double x;
  double y;
  uint32_t type; /* DhyanaMouseType */
  int32_t button; /* DHYANA_BUTTON_* */
  uint32_t modifiers;
  int32_t clickCount;
} DhyanaMouse;

/* Deltas as in DOM WheelEvent: positive deltaY scrolls down. */
typedef struct DhyanaWheel {
  double x;
  double y;
  double deltaX;
  double deltaY;
  uint32_t deltaMode; /* DHYANA_WHEEL_DELTA_* */
  uint32_t modifiers;
} DhyanaWheel;

typedef enum DhyanaKeyType {
  DHYANA_KEY_DOWN = 0,
  DHYANA_KEY_UP = 1,
  DHYANA_KEY_PRESS = 2
} DhyanaKeyType;

/*
 * KEY. Strings: key (DOM KeyboardEvent.key), code (DOM .code), text (the
 * characters the key produces, empty for none).
 * A keydown with text inserts it (the host sends Chromium RawKeyDown + Char),
 * so Gecko must not also send a keypress for it.
 */
typedef struct DhyanaKey {
  uint32_t type; /* DhyanaKeyType */
  uint32_t keyCode; /* DOM KeyboardEvent.keyCode */
  uint32_t modifiers;
  uint32_t repeat;
} DhyanaKey;

/* IME_SET_COMPOSITION. Strings: text. */
typedef struct DhyanaImeSetComposition {
  int32_t cursor; /* caret offset in text, UTF-16 code units */
} DhyanaImeSetComposition;

/* IME_COMMIT: Strings: text. */

/*
 * FRAME_ACK: Gecko is done with a buffer (half of an shm frame, or a dmabuf
 * ring slot) and the host may write it again. Acks for an old generation
 * are ignored.
 */
typedef struct DhyanaFrameAck {
  uint32_t layer; /* DHYANA_LAYER_* */
  uint32_t generation;
  uint32_t index; /* shm half (0/1) or dmabuf slot */
} DhyanaFrameAck;

/*
 * NEW_WINDOW_REPLY, viewId = the opener.
 * allow 0: the host closes the new window.
 * allow 1, newViewId != 0: Gecko made a tab for it; the host binds the new
 *   window (which keeps window.opener) to newViewId and sends VIEW_CREATED
 *   for it. It inherits the opener's size, context and frame path until
 *   Gecko sends SET_SIZE.
 * allow 1, newViewId 0: open the URL in the opener's own view instead.
 */
typedef struct DhyanaNewWindowReply {
  uint32_t requestId;
  uint32_t allow;
  uint32_t newViewId;
} DhyanaNewWindowReply;

/* DhyanaContextMenuCommand.command */
typedef enum DhyanaContextMenuCommandId {
  DHYANA_CM_CANCEL = 0, /* the menu closed without a choice */
  DHYANA_CM_BACK = 1,
  DHYANA_CM_FORWARD = 2,
  DHYANA_CM_RELOAD = 3,
  DHYANA_CM_STOP = 4,
  DHYANA_CM_UNDO = 5,
  DHYANA_CM_REDO = 6,
  DHYANA_CM_CUT = 7,
  DHYANA_CM_COPY = 8,
  DHYANA_CM_PASTE = 9,
  DHYANA_CM_PASTE_PLAIN = 10, /* paste as plain text (match style) */
  DHYANA_CM_DELETE = 11,
  DHYANA_CM_SELECT_ALL = 12,
  DHYANA_CM_REPLACE_MISSPELLING = 13, /* arg: the replacement */
  DHYANA_CM_ADD_TO_DICTIONARY = 14,   /* arg: the word (empty: misspelledWord) */
  DHYANA_CM_VIEW_SOURCE = 15, /* host sends NEW_WINDOW_REQUEST for view-source: */
  DHYANA_CM_INSPECT = 16      /* does nothing; Gecko sends SHOW_DEVTOOLS */
} DhyanaContextMenuCommandId;

/*
 * CONTEXT_MENU_COMMAND: Gecko's answer to CONTEXT_MENU. Strings: arg (empty
 * when the command takes none). Edit commands run in the frame the menu was
 * opened in. Every menu gets exactly one answer; DHYANA_CM_CANCEL when the
 * user picked nothing or Gecko ran the item itself (open/copy/save link,
 * copy image, ...). A command for an unknown or closed requestId is ignored;
 * an unknown command id cancels the menu.
 */
typedef struct DhyanaContextMenuCommand {
  uint32_t requestId;
  uint32_t command; /* DhyanaContextMenuCommandId */
} DhyanaContextMenuCommand;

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
#define DHYANA_DEVTOOLS_NO_POINT (-1.0) /* inspectX/Y: nothing to inspect */
typedef struct DhyanaShowDevTools {
  double cssWidth;
  double cssHeight;
  double devicePixelRatio;
  double inspectX; /* CSS px in the inspected view, or DHYANA_DEVTOOLS_NO_POINT */
  double inspectY;
  uint32_t devtoolsViewId;
  uint32_t wantsShared; /* as in CREATE_VIEW */
  uint32_t frameRate;   /* as in CREATE_VIEW */
} DhyanaShowDevTools;

/* CLOSE_DEVTOOLS, viewId = the inspected view: no body. */

/* DhyanaMediaAction.action, and bits (1 << n) of DhyanaMediaSession.actions.
 * The values match CEF's cef_media_session_action_t. */
typedef enum DhyanaMediaActionId {
  DHYANA_MEDIA_PLAY = 0,
  DHYANA_MEDIA_PAUSE = 1,
  DHYANA_MEDIA_STOP = 2,
  DHYANA_MEDIA_PREVIOUS_TRACK = 3,
  DHYANA_MEDIA_NEXT_TRACK = 4,
  DHYANA_MEDIA_SEEK_BACKWARD = 5, /* value: seconds, positive */
  DHYANA_MEDIA_SEEK_FORWARD = 6,  /* value: seconds, positive */
  DHYANA_MEDIA_SEEK_TO = 7,       /* value: position in seconds */
  DHYANA_MEDIA_SKIP_AD = 8,
  DHYANA_MEDIA_ENTER_PIP = 9,
  DHYANA_MEDIA_EXIT_PIP = 10,
  DHYANA_MEDIA_ACTION_COUNT = 11
} DhyanaMediaActionId;

/* MEDIA_ACTION: do this to the view's media session (a media key, a button
 * of the browser's media controls). Needs DHYANA_CAP_MEDIA_SESSION. */
typedef struct DhyanaMediaAction {
  uint32_t action; /* DhyanaMediaActionId */
  double value;    /* 0 when the action takes none */
} DhyanaMediaAction;

/* PIP_ENTER: put the video at this point (CSS px, as MOUSE) into
 * picture-in-picture. The PIP_* messages need DHYANA_CAP_PIP. */
typedef struct DhyanaPipEnter {
  double x;
  double y;
} DhyanaPipEnter;

/* PIP_SIZE: the space Gecko's window has for the video. Frames of
 * DHYANA_LAYER_PIP fit into it and keep the video's aspect ratio. */
typedef struct DhyanaPipSize {
  uint32_t width; /* device px */
  uint32_t height;
} DhyanaPipSize;

typedef enum DhyanaPipCommandId {
  DHYANA_PIP_TOGGLE_PLAYBACK = 0,
  DHYANA_PIP_CLOSE = 1,          /* the video goes on in the page */
  DHYANA_PIP_CLOSE_AND_PAUSE = 2
} DhyanaPipCommandId;

typedef struct DhyanaPipCommand {
  uint32_t command; /* DhyanaPipCommandId */
} DhyanaPipCommand;

/* A11Y_ENABLE, CARET_BROWSING: DhyanaBool. */

/* A11Y_ACTION. Strings: text (SET_VALUE: the value; SET_SELECTION: the
 * start node's text, then a second string with the end node's). */
#define DHYANA_A11Y_FOCUS 1u
#define DHYANA_A11Y_DEFAULT_ACTION 2u
#define DHYANA_A11Y_SCROLL_INTO_VIEW 3u /* start: 0 nearest, 1 top, 2 bottom */
#define DHYANA_A11Y_SET_VALUE 4u
#define DHYANA_A11Y_SET_SELECTION 5u
typedef struct DhyanaA11yAction {
  uint32_t action;
  uint32_t tree;     /* from the A11Y_UPDATE stream */
  int32_t node;      /* a DOM node id: > 0 */
  int32_t start;     /* SET_SELECTION: UTF-16 offset in node's text */
  int32_t endNode;   /* SET_SELECTION: same tree; == node for a text field */
  int32_t end;
} DhyanaA11yAction;

/* ------------------------------------------------------------------ */
/* host -> Gecko                                                       */
/* ------------------------------------------------------------------ */

/*
 * HELLO_REPLY. Strings: cefVersion, chromiumVersion. Then, after the
 * strings, an optional uint32_t capabilities (DHYANA_CAP_*; absent from
 * older hosts: read as 0). Gecko sends a feature's messages only when its
 * bit is set (HOST_PROTOCOL.md, "Extending the protocol").
 */
typedef struct DhyanaHelloReply {
  uint32_t protocolVersion;
  uint32_t sharedTextureSupported; /* dmabuf ring path is available */
  uint32_t hostPid;
} DhyanaHelloReply;

/* HELLO_REPLY capabilities, one bit per feature. */
#define DHYANA_CAP_EXTERNAL_BEGIN_FRAME (1u << 0) /* BEGIN_FRAME, viewFlags */
#define DHYANA_CAP_SET_FRAME_RATE (1u << 1)       /* SET_FRAME_RATE */
#define DHYANA_CAP_DEVTOOLS (1u << 4) /* SHOW_DEVTOOLS, CLOSE_DEVTOOLS */
#define DHYANA_CAP_DEVICE_CHOOSER (1u << 5) /* DEVICE_CHOOSER_* */
#define DHYANA_CAP_PRIVACY (1u << 16) /* messages 0x200-0x21F */
#define DHYANA_CAP_UI (1u << 6)       /* UI_COMMAND, UI_EVENT */
#define DHYANA_CAP_MEDIA_SESSION (1u << 11) /* AUDIO, MEDIA_* */
#define DHYANA_CAP_PIP (1u << 12)           /* PIP_*, DHYANA_LAYER_PIP */
#define DHYANA_CAP_AUTOFILL (1u << 10) /* AUTOFILL_COMMAND, AUTOFILL_EVENT */

#define DHYANA_CAP_ACCESSIBILITY (1u << 13) /* A11Y_*, CARET_BROWSING */

/* VIEW_CREATED: no body. */

/* VIEW_CLOSED: no body. The page closed itself (window.close()); the view
 * id is free again and Gecko closes the tab. No reply. */

/* URL_CHANGED. Strings: url. */
typedef struct DhyanaUrlChanged {
  uint32_t isSameDocument;
} DhyanaUrlChanged;

/* TITLE_CHANGED, CURSOR (a CSS cursor keyword), STATUS (empty clears):
 * Strings: the text. */

/* FAVICON_CHANGED. Strings: `count` urls. */
typedef struct DhyanaCount {
  uint32_t count;
} DhyanaCount;

typedef struct DhyanaLoadingState {
  uint32_t loading;
  uint32_t canGoBack;
  uint32_t canGoForward;
} DhyanaLoadingState;

typedef struct DhyanaLoadProgress {
  double progress; /* 0.0 .. 1.0 */
} DhyanaLoadProgress;

/* LOAD_ERROR. Strings: url, text. code is Chromium's net error (negative). */
typedef struct DhyanaLoadError {
  int32_t code;
} DhyanaLoadError;

/*
 * HISTORY, sent after each commit and title change.
 * Strings: `count` pairs of (url, title) for entries firstIndex ..
 * firstIndex+count-1, oldest first. Normally firstIndex = 0 and count =
 * totalCount; if the list does not fit a message the host sends a window
 * around the current entry.
 */
typedef struct DhyanaHistory {
  int32_t index; /* current entry, absolute; -1 when empty */
  uint32_t totalCount;
  uint32_t firstIndex;
  uint32_t count;
} DhyanaHistory;

/* AUDIO: DhyanaBool playing: the page makes sound (also while muted with
 * SET_MUTED). Only sent with DHYANA_CAP_MEDIA_SESSION. */

/* A11Y_UPDATE: then the rest of the body is the next piece of a stream of
 * records (DhyanaHostAccessibility.h). Only while A11Y_ENABLE is on. */
#define DHYANA_A11Y_FIRST 1u /* drop what came before */
#define DHYANA_A11Y_LAST 2u  /* the stream is complete: apply it */
typedef struct DhyanaA11yUpdate {
  uint32_t flags;
} DhyanaA11yUpdate;

/*
 * NEW_WINDOW_REQUEST, viewId = the opener. Strings: url, disposition.
 * disposition: "new-foreground-tab", "new-background-tab", "new-popup",
 * "new-window", "current-tab", "off-the-record", ...
 * Gecko answers NEW_WINDOW_REPLY with the same requestId.
 */
typedef struct DhyanaNewWindowRequest {
  uint32_t requestId;
  uint32_t userGesture;
} DhyanaNewWindowRequest;

typedef enum DhyanaRendererGoneStatus {
  DHYANA_RENDERER_ABNORMAL = 0,
  DHYANA_RENDERER_KILLED = 1,
  DHYANA_RENDERER_CRASHED = 2,
  DHYANA_RENDERER_OOM = 3,
  DHYANA_RENDERER_LAUNCH_FAILED = 4
} DhyanaRendererGoneStatus;

/* RENDERER_GONE. Strings: errorString. */
typedef struct DhyanaRendererGone {
  uint32_t status; /* DhyanaRendererGoneStatus */
  int32_t errorCode;
} DhyanaRendererGone;

/*
 * FRAME_SHM_SETUP, with one memfd (sealed against shrinking; map it
 * read-only). Sent before the first frame of a layer and on every resize.
 * The memfd holds two halves of `halfSize` bytes; half i starts at
 * i * halfSize. Each half is a width x height image, `stride` bytes per row.
 * Frames of an older generation are no longer sent; Gecko drops the old
 * mapping once it has the new one.
 */
typedef struct DhyanaFrameShmSetup {
  uint32_t layer;
  uint32_t generation;
  uint32_t width;  /* device px */
  uint32_t height; /* device px */
  uint32_t stride;
  uint32_t format; /* DHYANA_FORMAT_BGRA8 */
  uint64_t halfSize;
} DhyanaFrameShmSetup;

typedef struct DhyanaRect {
  int32_t x;
  int32_t y;
  int32_t width;
  int32_t height;
} DhyanaRect;

/*
 * FRAME_SHM: half `half` holds a new full frame. dirty rects (device px)
 * are what changed since the last frame Gecko got for this layer; the rest
 * of the image is valid too. Followed by `rectCount` DhyanaRect.
 * Gecko answers FRAME_ACK{layer, generation, half} once it no longer reads
 * the half.
 */
typedef struct DhyanaFrameShm {
  uint32_t layer;
  uint32_t generation;
  uint32_t half;
  uint32_t rectCount;
} DhyanaFrameShm;

typedef struct DhyanaPlane {
  uint32_t stride;
  uint32_t offset;
} DhyanaPlane;

/*
 * FRAME_DMABUF_SETUP, one per ring slot, with planeCount dmabuf fds (one per
 * plane, in order). ringSize slots together form the ring of a generation.
 */
typedef struct DhyanaFrameDmabufSetup {
  uint32_t layer;
  uint32_t generation;
  uint32_t slot;
  uint32_t ringSize;
  uint32_t width;  /* device px */
  uint32_t height; /* device px */
  uint32_t fourcc; /* DRM fourcc, e.g. AR24 */
  uint64_t modifier;
  uint32_t planeCount;
  DhyanaPlane planes[4];
} DhyanaFrameDmabufSetup;

/*
 * FRAME_DMABUF: slot `slot` holds a new full frame. Followed by `rectCount`
 * DhyanaRect, as for FRAME_SHM.
 * - With no fd, the GPU copy into the slot has finished (glFinish).
 * - With 1 fd (only if HELLO had DHYANA_GECKO_FRAME_FENCES): a sync_file
 *   fence (EGL_ANDROID_native_fence_sync, eglDupNativeFenceFDANDROID after
 *   the copy) that signals when the copy has finished. Gecko gives it to
 *   whatever reads the slot; it doesn't wait on it itself.
 * The slot is written again only after FRAME_ACK, either way.
 */
typedef struct DhyanaFrameDmabuf {
  uint32_t layer;
  uint32_t generation;
  uint32_t slot;
  uint32_t rectCount;
} DhyanaFrameDmabuf;

/* POPUP_SHOW, POPUP_HIDE: no body. The popup layer's frames are drawn at the
 * last POPUP_RECT while shown. */
/* POPUP_RECT: DhyanaRectF in CSS px, relative to the view. */
typedef struct DhyanaRectF {
  double x;
  double y;
  double width;
  double height;
} DhyanaRectF;

/* IME_RANGE: caret / composition bounds for the candidate window. */
typedef struct DhyanaImeRange {
  DhyanaRectF caret; /* CSS px, relative to the view */
  uint32_t from;     /* composition range, UTF-16 units */
  uint32_t to;
} DhyanaImeRange;

/* DhyanaContextMenu.typeFlags (values match Chromium's) */
#define DHYANA_CM_TYPE_PAGE 1u
#define DHYANA_CM_TYPE_FRAME 2u /* frameUrl is set (also in the main frame) */
#define DHYANA_CM_TYPE_LINK 4u
#define DHYANA_CM_TYPE_MEDIA 8u
#define DHYANA_CM_TYPE_SELECTION 16u
#define DHYANA_CM_TYPE_EDITABLE 32u

/* DhyanaContextMenu.mediaType */
#define DHYANA_CM_MEDIA_NONE 0u
#define DHYANA_CM_MEDIA_IMAGE 1u
#define DHYANA_CM_MEDIA_VIDEO 2u
#define DHYANA_CM_MEDIA_AUDIO 3u
#define DHYANA_CM_MEDIA_CANVAS 4u
#define DHYANA_CM_MEDIA_FILE 5u
#define DHYANA_CM_MEDIA_PLUGIN 6u

/* DhyanaContextMenu.mediaFlags */
#define DHYANA_CM_MEDIAFLAG_IN_ERROR 1u
#define DHYANA_CM_MEDIAFLAG_PAUSED 2u
#define DHYANA_CM_MEDIAFLAG_MUTED 4u
#define DHYANA_CM_MEDIAFLAG_LOOP 8u
#define DHYANA_CM_MEDIAFLAG_CAN_SAVE 16u
#define DHYANA_CM_MEDIAFLAG_HAS_AUDIO 32u
#define DHYANA_CM_MEDIAFLAG_CONTROLS 128u

/* DhyanaContextMenu.editFlags */
#define DHYANA_CM_EDIT_CAN_UNDO 1u
#define DHYANA_CM_EDIT_CAN_REDO 2u
#define DHYANA_CM_EDIT_CAN_CUT 4u
#define DHYANA_CM_EDIT_CAN_COPY 8u
#define DHYANA_CM_EDIT_CAN_PASTE 16u
#define DHYANA_CM_EDIT_CAN_DELETE 32u
#define DHYANA_CM_EDIT_CAN_SELECT_ALL 64u

/* Caps on DhyanaContextMenu strings (bytes, cut on a UTF-8 boundary). A cut
 * string sets DHYANA_CM_TRUNCATED_<field> in `truncated`. */
#define DHYANA_CM_MAX_URL 8192u
#define DHYANA_CM_MAX_TEXT 16384u /* selectionText */
#define DHYANA_CM_MAX_SHORT 1024u /* titleText, misspelledWord, suggestions */
#define DHYANA_CM_MAX_SUGGESTIONS 8u

#define DHYANA_CM_TRUNCATED_LINK 1u
#define DHYANA_CM_TRUNCATED_SRC 2u
#define DHYANA_CM_TRUNCATED_SELECTION 4u
#define DHYANA_CM_TRUNCATED_OTHER 8u /* title, page, frame url, spelling */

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
typedef struct DhyanaContextMenu {
  double x;
  double y;
  uint32_t requestId;
  uint32_t typeFlags;  /* DHYANA_CM_TYPE_* */
  uint32_t mediaType;  /* DHYANA_CM_MEDIA_* */
  uint32_t mediaFlags; /* DHYANA_CM_MEDIAFLAG_* */
  uint32_t editFlags;  /* DHYANA_CM_EDIT_* */
  uint32_t isSpellcheckable;
  uint32_t hasImageContents;
  uint32_t truncated; /* DHYANA_CM_TRUNCATED_* */
  uint32_t suggestionCount;
} DhyanaContextMenu;

/*
 * CONTEXT_MENU_CLOSED: the host dropped menu requestId before Gecko answered
 * (the view navigated, was hidden or closed, its renderer died, or a newer
 * menu replaced it). Gecko hides its menu; no answer is needed and a late
 * one is ignored.
 */
typedef struct DhyanaContextMenuClosed {
  uint32_t requestId;
} DhyanaContextMenuClosed;

/* ------------------------------------------------------------------ */
/* Device choosers (v2)                                                */
/* ------------------------------------------------------------------ */

/* DhyanaDeviceChooserShow.kind */
#define DHYANA_DC_KIND_USB 0u
#define DHYANA_DC_KIND_HID 1u
#define DHYANA_DC_KIND_SERIAL 2u
#define DHYANA_DC_KIND_BLUETOOTH 3u
#define DHYANA_DC_KIND_BLUETOOTH_SCAN 4u /* allow/block; options informative */
#define DHYANA_DC_KIND_OTHER 5u

/* DhyanaDeviceOption.flags */
#define DHYANA_DC_OPTION_PAIRED 1u
#define DHYANA_DC_OPTION_CONNECTED 2u

/* Option names are cut to this many bytes (UTF-8 boundary). */
#define DHYANA_DC_MAX_NAME 256u
/* SHOW carries at most this many options; the rest follow as ADD updates. */
#define DHYANA_DC_MAX_INITIAL 64u

/* One chooser option. Followed on the wire by its name string. */
typedef struct DhyanaDeviceOption {
  uint32_t id;     /* stable for the chooser's life; never 0 */
  int32_t signal;  /* Bluetooth signal level 0..4, -1 = none */
  uint32_t flags;  /* DHYANA_DC_OPTION_* */
} DhyanaDeviceOption;

/* DhyanaDeviceChooserShow.state, DHYANA_DC_UPDATE_STATE value */
#define DHYANA_DC_STATE_ADAPTER_OFF 1u /* Bluetooth adapter is off */
#define DHYANA_DC_STATE_SCANNING 2u    /* scanning for devices */
#define DHYANA_DC_STATE_INITIALIZED 4u /* first enumeration finished */

/*
 * DEVICE_CHOOSER_SHOW: a page called requestDevice()/requestPort() (or
 * Bluetooth requestLEScan()). Strings: origin (of the requesting frame),
 * then `optionCount` times DhyanaDeviceOption + name. Gecko shows its picker
 * and answers DEVICE_CHOOSER_REPLY exactly once, unless the host sends
 * DEVICE_CHOOSER_CLOSE first. A view has at most one chooser at a time.
 */
typedef struct DhyanaDeviceChooserShow {
  uint32_t requestId;
  uint32_t kind;  /* DHYANA_DC_KIND_* */
  uint32_t state; /* DHYANA_DC_STATE_* */
  uint32_t optionCount;
} DhyanaDeviceChooserShow;

/* DhyanaDeviceChooserUpdate.op */
#define DHYANA_DC_UPDATE_ADD 0u    /* option appended; name follows */
#define DHYANA_DC_UPDATE_REMOVE 1u /* option.id is gone */
#define DHYANA_DC_UPDATE_CHANGE 2u /* option.id changed; name follows */
#define DHYANA_DC_UPDATE_STATE 3u  /* state = new DHYANA_DC_STATE_* bits */

/* DEVICE_CHOOSER_UPDATE. Strings: name, for ADD and CHANGE. */
typedef struct DhyanaDeviceChooserUpdate {
  uint32_t requestId;
  uint32_t op;    /* DHYANA_DC_UPDATE_* */
  uint32_t state; /* STATE only */
  DhyanaDeviceOption option; /* ADD, REMOVE, CHANGE */
} DhyanaDeviceChooserUpdate;

/* DEVICE_CHOOSER_CLOSE: the host dropped the chooser (the frame navigated
 * or went away, the view closed). Gecko hides its picker; no reply. */
typedef struct DhyanaDeviceChooserClose {
  uint32_t requestId;
} DhyanaDeviceChooserClose;

/* DhyanaDeviceChooserReply.action */
#define DHYANA_DC_REPLY_SELECT 0u /* grant optionId (ignored for BLUETOOTH_SCAN:
                                     allow) */
#define DHYANA_DC_REPLY_CANCEL 1u /* grant nothing (BLUETOOTH_SCAN: block) */
#define DHYANA_DC_REPLY_RESCAN 2u /* scan again; the chooser stays open */

/*
 * DEVICE_CHOOSER_REPLY, Gecko -> host. SELECT and CANCEL end the chooser; a
 * SELECT whose option is gone cancels. Replies for an unknown or ended
 * requestId are ignored.
 */
typedef struct DhyanaDeviceChooserReply {
  uint32_t requestId;
  uint32_t action; /* DHYANA_DC_REPLY_* */
  uint32_t optionId;
} DhyanaDeviceChooserReply;

/*
 * UI_COMMAND (Gecko -> host) and UI_EVENT (host -> Gecko): browser UI around
 * the page (dialogs, pickers, downloads, permissions, find, print, ...).
 * viewId 0: the process itself (downloads). One string: a piece of a UTF-8
 * JSON object with a "type"; the types are in HOST_PROTOCOL.md, "Browser
 * UI". With DHYANA_UI_MORE the text goes on in the next message of the same
 * type and viewId. Pieces end on a character boundary.
 */
typedef struct DhyanaUI {
  uint32_t flags; /* DHYANA_UI_* */
} DhyanaUI;
#define DHYANA_UI_MORE 1u
#define DHYANA_UI_MAX_PIECE 60000u             /* bytes of text per message */
#define DHYANA_UI_MAX_TEXT (16u * 1024 * 1024) /* bytes of a whole object */

/*
 * EME_BLOCKED: a page asked for a DRM system (requestMediaKeySystemAccess)
 * and was told NotSupportedError. Once per document and system. Strings: the
 * key system ("com.widevine.alpha" or "com.microsoft.playready"), and the
 * URL of the frame that asked (empty if over DHYANA_EME_MAX_URL bytes).
 */
#define DHYANA_EME_MAX_URL 8192u
typedef struct DhyanaEmeBlocked {
  uint32_t isMainFrame;
} DhyanaEmeBlocked;

/* DhyanaMediaSession.flags */
#define DHYANA_MEDIA_CONTROLLABLE 1u /* else: hide the controls */
#define DHYANA_MEDIA_PLAYING 2u
#define DHYANA_MEDIA_HAS_POSITION 4u /* duration, position, rate are set */

#define DHYANA_MEDIA_MAX_TEXT 1024u /* title, artist, album (bytes) */
#define DHYANA_MEDIA_MAX_URL 4096u  /* longer artwork URLs are left out */
#define DHYANA_MEDIA_MAX_ARTWORK 8u

/*
 * MEDIA_SESSION: the view's whole media session state (Chromium's, which
 * includes navigator.mediaSession), after a change. The host downloads the
 * first artwork itself (Chromium's sandbox decodes it) and sends the pixels
 * as DHYANA_LAYER_ARTWORK; Gecko never fetches these URLs. Strings: title, artist,
 * album, then for each of artworkCount images: src, type, sizes ("96x96",
 * empty if unknown).
 */
typedef struct DhyanaMediaSession {
  uint32_t flags;   /* DHYANA_MEDIA_* */
  uint32_t actions; /* bit n: DhyanaMediaActionId n is supported */
  double duration;  /* seconds, -1 if endless */
  double position;  /* seconds, when this was sent */
  double rate;      /* 0 while paused */
  uint32_t artworkCount;
} DhyanaMediaSession;

/*
 * PIP_STATE: a video entered or left picture-in-picture, or what is below
 * changed. While active, its frames come as FRAME_SHM of DHYANA_LAYER_PIP.
 */
typedef struct DhyanaPipState {
  uint32_t active;
  uint32_t playing;
  uint32_t videoWidth; /* the video's own size, px */
  uint32_t videoHeight;
} DhyanaPipState;

/* ------------------------------------------------------------------ */
/* Passwords and autofill. HOST_PROTOCOL.md, "Passwords and autofill".   */
/* ------------------------------------------------------------------ */

/* Caps on the strings below, in bytes. Longer ones drop the message. */
#define DHYANA_AUTOFILL_MAX_JSON 49152u
#define DHYANA_AUTOFILL_MAX_ID 128u
#define DHYANA_AUTOFILL_MAX_ORIGIN 1024u
#define DHYANA_AUTOFILL_MAX_ANCESTORS 32u

/* DhyanaAutofillEvent.kind */
typedef enum DhyanaAutofillKind {
  DHYANA_AUTOFILL_FORMS = 1,  /* the document's forms; no values */
  DHYANA_AUTOFILL_FOCUS = 2,  /* a field got focus or was clicked */
  DHYANA_AUTOFILL_BLUR = 3,   /* it lost focus, or the page scrolled */
  DHYANA_AUTOFILL_INPUT = 4,  /* the user typed; never a password's text */
  DHYANA_AUTOFILL_SUBMIT = 5, /* values of a submitted form */
  DHYANA_AUTOFILL_EDITED = 6  /* a filled generated password was edited */
} DhyanaAutofillKind;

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
typedef struct DhyanaAutofillEvent {
  double x;
  double y;
  double width;
  double height;
  uint32_t kind; /* DhyanaAutofillKind */
} DhyanaAutofillEvent;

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
#  define DHYANA_STATIC_ASSERT(c, m) static_assert(c, m)
#else
#  define DHYANA_STATIC_ASSERT(c, m) _Static_assert(c, m)
#endif
DHYANA_STATIC_ASSERT(sizeof(DhyanaMsgHeader) == 16, "header");
DHYANA_STATIC_ASSERT(sizeof(DhyanaCreateView) == 44, "CreateView");
DHYANA_STATIC_ASSERT(sizeof(DhyanaSetFrameRate) == 4, "SetFrameRate");
DHYANA_STATIC_ASSERT(sizeof(DhyanaMouse) == 32, "Mouse");
DHYANA_STATIC_ASSERT(sizeof(DhyanaWheel) == 40, "Wheel");
DHYANA_STATIC_ASSERT(sizeof(DhyanaFrameShmSetup) == 32, "FrameShmSetup");
DHYANA_STATIC_ASSERT(sizeof(DhyanaFrameDmabufSetup) == 72, "FrameDmabufSetup");
DHYANA_STATIC_ASSERT(sizeof(DhyanaImeRange) == 40, "ImeRange");
DHYANA_STATIC_ASSERT(sizeof(DhyanaContextMenuCommand) == 8, "ContextMenuCommand");
DHYANA_STATIC_ASSERT(sizeof(DhyanaContextMenu) == 52, "ContextMenu");
DHYANA_STATIC_ASSERT(sizeof(DhyanaDeviceOption) == 12, "DeviceOption");
DHYANA_STATIC_ASSERT(sizeof(DhyanaDeviceChooserShow) == 16, "DeviceChooserShow");
DHYANA_STATIC_ASSERT(sizeof(DhyanaDeviceChooserUpdate) == 24, "DeviceChooserUpdate");
DHYANA_STATIC_ASSERT(sizeof(DhyanaDeviceChooserReply) == 12, "DeviceChooserReply");
DHYANA_STATIC_ASSERT(sizeof(DhyanaShowDevTools) == 52, "ShowDevTools");
DHYANA_STATIC_ASSERT(sizeof(DhyanaMediaAction) == 12, "MediaAction");
DHYANA_STATIC_ASSERT(sizeof(DhyanaMediaSession) == 36, "MediaSession");
DHYANA_STATIC_ASSERT(sizeof(DhyanaAutofillEvent) == 36, "AutofillEvent");
#undef DHYANA_STATIC_ASSERT

#endif /* DhyanaHostProtocol_h */
