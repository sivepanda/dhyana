/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// ?page   a page that puts what its cross-site frame saw in its title
// ?frame  sets a cookie, then reports whether it comes back
// ?echo   the request's Cookie and Sec-GPC headers
// ?data   puts the storage it finds in its title, then fills it
// ?icon   a 1x1 PNG

const PATH = "/browser/zen/tests/engine_tabs_blink/blink_privacy.sjs";

const PAGE = `<!DOCTYPE html><title>waiting</title>
<iframe src="http://localhost:8888${PATH}?frame"></iframe>
<script>
  onmessage = e => {
    document.title = JSON.stringify({
      ...e.data,
      jsGpc: navigator.globalPrivacyControl,
    });
  };
</script>`;

const FRAME = `<!DOCTYPE html><script>
  (async () => {
    await fetch("?echo");
    let seen = await (await fetch("?echo")).json();
    parent.postMessage(seen, "*");
  })();
</script>`;

const DATA = `<!DOCTYPE html><title>waiting</title><script>
  let found = { cookie: document.cookie, ls: localStorage.getItem("zen") };
  document.cookie = "zen=kept; max-age=9999";
  localStorage.setItem("zen", "kept");
  document.title = JSON.stringify(found);
</script>`;

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function handleRequest(request, response) {
  let header = name => (request.hasHeader(name) ? request.getHeader(name) : "");
  response.setHeader("Cache-Control", "no-store");
  switch (request.queryString.split("&")[0]) {
    case "icon":
      response.setHeader("Content-Type", "image/png");
      response.write(atob(PNG));
      break;
    case "echo":
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Set-Cookie", "third=party; max-age=9999");
      response.write(
        JSON.stringify({ cookie: header("Cookie"), gpc: header("Sec-GPC") })
      );
      break;
    default:
      response.setHeader("Content-Type", "text/html");
      response.write(
        { page: PAGE, frame: FRAME, data: DATA }[
          request.queryString.split("&")[0]
        ]
      );
  }
}
