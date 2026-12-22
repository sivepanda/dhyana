"""Test origin on 127.0.0.1:8787. Prints /report bodies and served paths."""
import base64, hashlib, http.server, json, os, sys, threading
PAGES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pages")
WORK = "for(const p of ['blockme','wrblock','plain'])"
F = "Promise.all(['blockme','wrblock','plain'].map(p=>fetch('/'+p+'-w.json').then(()=>p+' LOADED',()=>p+' blocked'))).then(r=>r.join(', '))"
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def out(self, body, ct="text/html", code=200):
        b = body if isinstance(body, bytes) else body.encode()
        self.send_response(code); self.send_header("Content-Type", ct)
        self.send_header("Content-Length", str(len(b))); self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*"); self.end_headers(); self.wfile.write(b)
    def do_OPTIONS(self): self.out("")
    def do_POST(self):
        d = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        print("REPORT", d.decode(), flush=True); self.out("")
    def do_GET(self):
        p = self.path.split("?")[0]
        if self.headers.get("Upgrade", "").lower() == "websocket":
            k = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {k}\r\n\r\n".encode())
            self.wfile.flush(); print("SERVED", "ws", p, flush=True); self.rfile.read(2); self.close_connection = True; return
        print("SERVED", p, flush=True)
        if p == "/worker.js": return self.out(F + ".then(postMessage)", "text/javascript")
        if p == "/sw.js": return self.out("oninstall=()=>skipWaiting();onactivate=e=>e.waitUntil(clients.claim());onmessage=e=>" + F + ".then(r=>e.ports[0].postMessage(r))", "text/javascript")
        f = os.path.join(PAGES, os.path.basename(p))
        if os.path.isfile(f): return self.out(open(f, "rb").read())
        if p.startswith("/files/"):
            f = os.path.join(sys.argv[1], os.path.basename(p))
            return self.out(open(f, "rb").read(), "application/xml" if f.endswith("xml") else "application/x-chrome-extension")
        self.out("FRAMEOK" if p.endswith(".html") else "1", "text/javascript" if p.endswith(".js") else "text/html")
class S(http.server.ThreadingHTTPServer): daemon_threads = True
S(("127.0.0.1", 8787), H).serve_forever()
