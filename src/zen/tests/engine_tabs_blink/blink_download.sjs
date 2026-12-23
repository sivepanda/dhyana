/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// ?name=x&size=n: an attachment of n bytes "x".
// ?name=x&size=n&hold=key: sends half, and the rest after ?release=key.

function handleRequest(request, response) {
  let params = new URLSearchParams(request.queryString);
  if (params.has("release")) {
    setState(params.get("release"), "go");
    response.write("ok");
    return;
  }
  let size = Number(params.get("size") || 1000);
  response.setHeader("Content-Type", "application/octet-stream", false);
  response.setHeader("Cache-Control", "no-store", false);
  response.setHeader(
    "Content-Disposition",
    `attachment; filename="${params.get("name") || "file.bin"}"`,
    false
  );
  response.setHeader("Content-Length", String(size), false);
  let key = params.get("hold");
  if (!key) {
    response.write("x".repeat(size));
    return;
  }
  response.processAsync();
  let half = Math.floor(size / 2);
  response.write("x".repeat(half));
  let timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
  let tries = 0;
  timer.initWithCallback(
    () => {
      if (getState(key) !== "go" && ++tries < 300) {
        return;
      }
      timer.cancel();
      try {
        response.write("x".repeat(size - half));
        response.finish();
      } catch {
        // The client went away.
      }
    },
    100,
    Ci.nsITimer.TYPE_REPEATING_SLACK
  );
}
