# Dhanya engine core

XPCOM interfaces that let a tab be backed by a web engine other than Gecko,
plus the registry service and a scriptable mock backend for tests. This is
the contract between the engine core, the engine-tabs UI
(`src/zen/engine-tabs/`) and the backends (`backends/cef/`, later
`backends/wpe/`). Everything runs in the parent process only.

Code identifiers keep the upstream `Zen`/`zen` prefix (`nsIZenEngine*`,
`zen.engines.*` prefs) to keep upstream merges simple.

The interfaces cover only what milestones M1 to M3 need. Later features
(find, print, devtools, edit commands, POST loads, cookie copy, JS dialogs,
choosers, permissions, downloads, context menu, sign-in handoff) will get
separate interfaces that a view or delegate also implements, so adding them
won't change these.

## Cost when unused

- The service is created on first use. It adds no startup observer and no
  startup category entry, and has no static initializers. It adds its own
  `xpcom-shutdown` observer when it is created.
- A category backend is instantiated only the first time it is asked for.
- Nothing is instantiated while the pref `zen.engines.<id>.enabled` is
  `false`. The pref defaults to `true`, except for `mock`, where it defaults
  to `false`.
- `available` must be cheap; `init()` loads libraries and starts the engine.

## Interfaces

| Interface | File | Implemented by |
|---|---|---|
| `nsIZenEngineService` | `nsIZenEngineService.idl` | C++ service, contract `@mozilla.org/zen/engine-service;1` |
| `nsIZenEngineBackend` | `nsIZenEngineBackend.idl` | each backend (C++; JS allowed via `registerBackend`) |
| `nsIZenEngineContext` | `nsIZenEngineContext.idl` | each backend |
| `nsIZenEngineView`, `nsIZenEngineIME`, `nsIZenEngineHistoryEntry` | `nsIZenEngineView.idl` | each backend |
| `nsIZenEngineViewDelegate` | `nsIZenEngineViewDelegate.idl` | JS, by `<zen-engine-browser>` |
| `nsIZenEngineMockView` | `backends/mock/nsIZenEngineMockView.idl` | the mock's views only |

Engine ids: `"mock"`, `"blink"`, `"webkit"`.

### Service

```js
const svc = Cc["@mozilla.org/zen/engine-service;1"].getService(Ci.nsIZenEngineService);
svc.availableEngines;          // e.g. ["blink", "mock"]
const backend = svc.getBackend("blink");  // null if not built/not available
```

- `getBackend(id)` returns `null`, and never throws, when:
  - the id is unknown,
  - the backend is disabled by its pref,
  - it isn't built,
  - its constructor fails,
  - or its `available` is false.
- `availableEngines` lists the ids `getBackend` would return a backend for,
  known ids first in the order blink, webkit, mock.
- `registerBackend(id, backend)` / `unregisterBackend(id)` add or remove an
  explicit registration, which wins over the category entry. Meant for tests
  and JS-implemented backends.

### How a backend registers itself

In the backend's own `components.conf`, with no change to this folder:

```python
Classes = [
    {
        'cid': '{...}',
        'interfaces': ['nsIZenEngineBackend'],
        'contract_ids': ['@mozilla.org/zen/engine-backend;1?engine=blink'],
        'type': 'zen::CefBackend',
        'headers': ['mozilla/CefBackend.h'],
        'categories': {'zen-engine-backends': 'blink'},
        'processes': ProcessSelector.MAIN_PROCESS_ONLY,
    },
]
```

When first asked for an id whose pref allows it, the service looks up the
category entry (entry = engine id, value = the first contract id) and calls
`do_GetService` on it. The backend
is a singleton. Constants for these names are in `nsZenEngineService.h`
(`ZEN_ENGINE_BACKEND_CATEGORY`, `ZEN_ENGINE_BACKEND_CONTRACTID_PREFIX`).
`available` should be cheap and must not start the engine; `init()` does.

### Differences from the spec's TypeScript sketch

XPIDL can't express object arguments, so the spec's shapes became:

- `createView(ctx, opts)`: `opts` is an optional plain JS object
  (`[implicit_jscontext]`, `jsval`). Known keys: `initialURL`, `width`,
  `height`, `devicePixelRatio`, `active`. The mock ignores them.
- `history` became `historyEntries` (array of `nsIZenEngineHistoryEntry`
  with `url`, `title`) and `historyIndex` (-1 when empty). Also added:
  `currentURL`, `title`.
- Input events are flat arguments:
  - `sendMouse(type, x, y, button, modifiers, clickCount)`
  - `sendWheel(x, y, deltaX, deltaY, deltaMode, modifiers)`
  - `sendKey(type, key, code, keyCode, text, modifiers, repeat)`

  Coordinates are CSS pixels relative to the element. The constants are on
  `nsIZenEngineView`: `MODIFIER_*`, `BUTTON_*`, `WHEEL_DELTA_*`.
- `ime` returns an `nsIZenEngineIME` with `setComposition(text, cursor)`,
  `commit(text)` and `cancel()`.
- `delegate` is read-only; set it with `setDelegate(d)`, which also accepts
  null to clear it.
- `close()` releases the delegate, and no callback fires afterwards.
- `nsIZenEngineContext` adds `userContextId`, `isPrivate` and the
  `CLEAR_COOKIES` / `CLEAR_CACHE` / `CLEAR_STORAGE` / `CLEAR_ALL` flags.
  `dataDir` is null for private contexts. `clearData` returns a Promise.
- Left out until later milestones:
  - on the backend: `stale`;
  - on the context: `importCookies` / `exportCookies`;
  - on the view: `find`, `stopFind`, `print`, `openDevTools`, `executeEditCommand`;
  - on the delegate: `onTooltip`, `onFullscreenRequest` and every request method except `onNewWindowRequest`.
- The delegate has no `onFrame`: frames stay in C++. Instead it has
  **`onFirstPaint()`**, an addition to the spec.
- `onStatusMessage(null)` arrives as `null` in JS.
- A JS delegate may leave out methods it doesn't need. Engines ignore the
  failure.
- `onNewWindowRequest` is `[implicit_jscontext] Promise`. In JS, return a
  Promise or a plain value; XPConnect wraps it. Its `req` is a plain JS
  object:

| Method | Resolves to | `req` |
|---|---|---|
| `onNewWindowRequest` | `"tab" \| "popup" \| "deny"` | `{ url, disposition, userGesture }` |

## Mock backend (`backends/mock/`)

Always built. `getBackend("mock")` returns it only while the pref
**`zen.engines.mock.enabled`** is `true` (default `false`, read live).
`createView` throws `NS_ERROR_NOT_AVAILABLE` while the pref is off. A null
`ctx` uses `getContext(0, false)`.

### Navigation and history

History works like a browser's:

- **`loadURI(url)`**
  1. Synchronously drops the forward entries, appends `{ url, title: "Mock: " + url }` and makes it current. So `historyEntries`, `historyIndex`, `canGoBack`, `canGoForward`, `currentURL` and `title` are updated as soon as `loadURI` returns.
  2. Then, **asynchronously** (one main-thread runnable, never during the call), fires in this order:
     1. `onLoadingStateChanged(true, canGoBack, canGoForward)`
     2. `onURLChanged(url, false)`
     3. `onTitleChanged("Mock: " + url)`
     4. `onLoadingStateChanged(false, canGoBack, canGoForward)`

     `canGoBack` and `canGoForward` are the values right after step 1, the same in both state callbacks.
- **`goBack()` / `goForward()`**: move the index and fire the same four callbacks for that entry, with its stored title. They do nothing, firing no callbacks, when there's no entry that way.
- **`reload()`**: fires the four callbacks for the current entry. History is unchanged.
- **`stop()`** does nothing.
- Each call queues its own sequence; nothing is coalesced.
- If the view is closed or its delegate cleared before the runnable runs, the remaining callbacks are skipped. Navigation methods throw `NS_ERROR_NOT_AVAILABLE` after `close()`.

No other callbacks fire on their own. In particular, **`onFirstPaint` is never fired automatically**; tests use `emit("onFirstPaint", "[]")`.

`setSize`, `setActive`, `setZoom`, `setMuted`, `setFocus` and the IME methods are accepted and ignored.

### `nsIZenEngineMockView` (QI the view)

```js
const mock = view.QueryInterface(Ci.nsIZenEngineMockView);
```

- `recordedInputJSON`: JSON array of every `send*` call, oldest first.
  Nothing else is recorded: no IME, focus, size or edit commands.

  ```json
  [{"method":"sendMouse","type":"mousedown","x":10,"y":20.5,"button":0,"modifiers":0,"clickCount":1},
   {"method":"sendWheel","x":1,"y":2,"deltaX":0,"deltaY":-3,"deltaMode":0,"modifiers":0},
   {"method":"sendKey","type":"keydown","key":"a","code":"KeyA","keyCode":65,"text":"a","modifiers":2,"repeat":false}]
  ```
- `clearRecordedInput()` empties it.
- `emit(callbackName, argsJSON)` calls the delegate method **synchronously** with the JSON array's items as arguments. For example:
  - `emit("onTitleChanged", '["Hi"]')`
  - `emit("onNewWindowRequest", '[{"url":"https://a.test/"}]')`

  It accepts every `nsIZenEngineViewDelegate` method name. Missing trailing arguments become `undefined`, then `false`, `NaN` or a void string; `null` strings stay null. It throws `NS_ERROR_INVALID_ARG` for an unknown name or non-array JSON, and `NS_ERROR_NOT_AVAILABLE` without a delegate or after `close()`. An exception from the delegate propagates.

  Side effect: `onTitleChanged` also sets the current history entry's title.
- `emittedRequestCount` / `lastRequestResult`: how many successful `onNewWindowRequest` calls `emit` made, and the Promise the last one returned.

## Building and tests

`moz.build` always builds the service and the mock. `backends/cef` is added
only `if CONFIG["ZEN_ENGINE_BLINK"]`, which is set in `src/zen/moz.configure`.

The gtests in `gtest/` cover the service registry and the mock's history and
callbacks. Run them with `./mach gtest 'ZenEngine*:ZenMock*'` (or
`npm run test:gtest`, which runs every `Zen*` suite).

The mock's pref `zen.engines.mock.enabled` has no default in `prefs/`, so
tests must set it themselves.
