#!/usr/bin/env python3
"""Serve tools/engine-spikes/cef/pages on http://localhost:<port> (a secure
context, which WebUSB/HID/Serial/Bluetooth require). /headers echoes the
request headers so client hints (Sec-CH-UA*) can be inspected."""
import http.server, json, os, sys

PAGES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "pages")

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=PAGES, **k)
    def do_GET(self):
        if self.path.startswith("/headers"):
            body = ("<!doctype html><title>headers</title><pre id=h>" +
                    json.dumps(dict(self.headers), indent=1) +
                    "</pre><script>console.log('HEADERS '+document.getElementById('h').textContent.replace(/\\n/g,' '))</script>").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            # Ask for high-entropy hints on the next request.
            self.send_header("Accept-CH", "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Model, Sec-CH-UA-Bitness")
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()
    def log_message(self, fmt, *a):
        sys.stderr.write("serve: " + fmt % a + "\n")

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
