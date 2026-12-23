# Any copyright is dedicated to the Public Domain.
# https://creativecommons.org/publicdomain/zero/1.0/
"""Pages for browser_blink_trackers_perf.js, in a process of its own: a server
in the browser would share the thread that answers the tracker checks.

Prints its port, and stops when stdin closes."""

import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOSTS = 30
REQUESTS = 100

PAGE = """<!DOCTYPE html><title>loading</title><body><script>
for (let i = 0; i < %d; i++) {
  const s = document.createElement("script");
  s.src = `http://h${i %% %d}.localhost:${location.port}/s${i}.js`;
  document.head.append(s);
}
onload = () => setTimeout(() => {
  const [nav] = performance.getEntriesByType("navigation");
  document.title = JSON.stringify({ run: location.search, ms: nav.loadEventEnd });
});
</script>""" % (REQUESTS, HOSTS)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        page = self.path.startswith("/page")
        body = PAGE.encode() if page else b""
        self.send_response(200)
        self.send_header("Content-Type", "text/html" if page else "text/javascript")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 256


server = Server(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
print(server.server_address[1], flush=True)
sys.stdin.read()
