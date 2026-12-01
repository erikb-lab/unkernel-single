#!/usr/bin/env python3
"""Serve unkernel.html with the cross-origin isolation headers that SMP (SharedArrayBuffer) needs.
Usage: python3 serve.py [file] [port]   then open http://localhost:8080/"""
import sys, http.server, os
f = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "dist", "unkernel.html")
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8080
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] not in ("/", "/index.html", "/unkernel.html"):
            self.send_error(404); return
        d = open(f, "rb").read()
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(d)))
        self.send_header("cross-origin-opener-policy", "same-origin")
        self.send_header("cross-origin-embedder-policy", "require-corp")
        self.end_headers(); self.wfile.write(d)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
