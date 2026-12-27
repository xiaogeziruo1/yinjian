"""AudioForge local server.

Run:  python serve.py     (Ctrl+C to stop)

- Desktop: http://127.0.0.1:8765/  (PWA install + offline cache work here)
- Phone on the same WiFi: http://<LAN-IP>:8765/  (app works, but plain HTTP is
  not a secure context, so "Add to Home Screen" offline caching needs HTTPS)
"""
import http.server
import mimetypes
import os
import socket
import socketserver
import threading
import webbrowser

PORT = int(os.environ.get("AUDIOFORGE_PORT", "8765"))
ROOT = os.path.dirname(os.path.abspath(__file__))
URL = "http://127.0.0.1:%d/" % PORT

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")


def lan_ip():
    """只查询本机网卡地址，不向任何外部地址发包。"""
    try:
        ip = socket.gethostbyname(socket.gethostname())
        return ip if ip and not ip.startswith("127.") else "127.0.0.1"
    except Exception:
        return "127.0.0.1"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # Service Worker 必须拿到最新版本，避免旧缓存卡住更新
        if self.path.endswith("sw.js") or self.path.endswith(".webmanifest"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("0.0.0.0", PORT), Handler) as server:
        print("AudioForge")
        print("  Desktop : " + URL)
        print("  Phone   : http://%s:%d/   (same WiFi)" % (lan_ip(), PORT))
        print("  Note    : PWA offline install needs HTTPS or localhost;")
        print("            LAN http works for the app itself.")
        print("Press Ctrl+C to stop.")
        if not os.environ.get("AUDIOFORGE_NO_BROWSER"):
            threading.Timer(0.5, lambda: webbrowser.open(URL)).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")
