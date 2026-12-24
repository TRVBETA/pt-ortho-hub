"""
PT Ortho Study Hub — Local Static Server + Disk Auto-Save + Fast Per-Slide PDF Engine
Serves the parent `PT Ortho/` directory on http://127.0.0.1:4141/hub/
- Atomic disk auto-save: GET/POST /api/progress -> hub/progress_autosave.json
- Instant per-slide PDF rendering & selectable text via PyMuPDF (if installed):
    GET /api/pdf/info?path=Lec/...pdf
    GET /api/pdf/slide?path=Lec/...pdf&page=1&dpi=144
    GET /api/pdf/text?path=Lec/...pdf&page=1
"""
import http.server
import json
import os
import socket
import sys
import threading
import urllib.parse
import webbrowser

try:
    import pymupdf
    HAS_PYMUPDF = True
except ImportError:
    HAS_PYMUPDF = False

PORT = 4141
HOST = "127.0.0.1"
HUB_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(HUB_DIR)
PROGRESS_FILE = os.path.join(HUB_DIR, "progress_autosave.json")
SAVE_LOCK = threading.Lock()
PDF_LOCK = threading.Lock()


def resolve_safe_pdf(rel_path):
    """Resolve a relative PDF path safely inside ROOT_DIR (prevents path traversal)."""
    if not rel_path:
        return None
    norm = os.path.normpath(rel_path.replace("/", os.sep)).lstrip(os.sep)
    full = os.path.abspath(os.path.join(ROOT_DIR, norm))
    root_abs = os.path.abspath(ROOT_DIR)
    if not full.startswith(root_abs + os.sep):
        return None
    if not full.lower().endswith(".pdf") or not os.path.isfile(full):
        return None
    return full


class QuietThreadingHTTPServer(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


class HubRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Accept-Ranges", "none")
        super().end_headers()

    def log_message(self, format, *args):
        pass

    def _send_bytes(self, code, content_type, data, cache_header=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if cache_header:
            self.send_header("Cache-Control", cache_header)
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, code, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(code, "application/json; charset=utf-8", raw)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path in ("/", "/index.html"):
            self.send_response(302)
            self.send_header("Location", "/hub/")
            self.end_headers()
            return

        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True, "root": os.path.basename(ROOT_DIR), "pymupdf": HAS_PYMUPDF})
            return

        if parsed.path == "/api/progress":
            with SAVE_LOCK:
                if os.path.exists(PROGRESS_FILE):
                    try:
                        with open(PROGRESS_FILE, "r", encoding="utf-8") as f:
                            data = json.load(f)
                        self._send_json(200, {"ok": True, "data": data})
                        return
                    except Exception as e:
                        self._send_json(500, {"ok": False, "error": str(e)})
                        return
                self._send_json(200, {"ok": True, "data": None})
            return

        if parsed.path == "/api/pdf/info":
            if not HAS_PYMUPDF:
                self._send_json(501, {"ok": False, "error": "PyMuPDF not installed"})
                return
            pdf_path = resolve_safe_pdf((qs.get("path") or [""])[0])
            if not pdf_path:
                self._send_json(404, {"ok": False, "error": "PDF not found"})
                return
            try:
                with PDF_LOCK:
                    doc = pymupdf.open(pdf_path)
                    n = len(doc)
                    rect = doc[0].rect if n > 0 else pymupdf.Rect(0, 0, 720, 540)
                    w, h = float(rect.width), float(rect.height)
                    doc.close()
                self._send_json(200, {"ok": True, "numPages": n, "width": w, "height": h})
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        if parsed.path == "/api/pdf/slide":
            if not HAS_PYMUPDF:
                self._send_json(501, {"ok": False, "error": "PyMuPDF not installed"})
                return
            pdf_path = resolve_safe_pdf((qs.get("path") or [""])[0])
            if not pdf_path:
                self._send_json(404, {"ok": False, "error": "PDF not found"})
                return
            try:
                page_num = max(1, int((qs.get("page") or ["1"])[0]))
                dpi = max(72, min(220, int((qs.get("dpi") or ["144"])[0])))
                with PDF_LOCK:
                    doc = pymupdf.open(pdf_path)
                    idx = min(len(doc) - 1, page_num - 1)
                    page = doc[idx]
                    pix = page.get_pixmap(dpi=dpi, alpha=False)
                    png_bytes = pix.tobytes("png")
                    doc.close()
                self._send_bytes(200, "image/png", png_bytes)
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        if parsed.path == "/api/pdf/text":
            if not HAS_PYMUPDF:
                self._send_json(501, {"ok": False, "error": "PyMuPDF not installed"})
                return
            pdf_path = resolve_safe_pdf((qs.get("path") or [""])[0])
            if not pdf_path:
                self._send_json(404, {"ok": False, "error": "PDF not found"})
                return
            try:
                page_num = max(1, int((qs.get("page") or ["1"])[0]))
                with PDF_LOCK:
                    doc = pymupdf.open(pdf_path)
                    idx = min(len(doc) - 1, page_num - 1)
                    page = doc[idx]
                    rect = page.rect
                    pw, ph = float(rect.width) or 1.0, float(rect.height) or 1.0
                    d = page.get_text("dict")
                    spans = []
                    for block in d.get("blocks", []):
                        if block.get("type") != 0:
                            continue
                        for line in block.get("lines", []):
                            for sp in line.get("spans", []):
                                txt = sp.get("text", "")
                                if not txt or not txt.strip():
                                    continue
                                x0, y0, x1, y1 = sp["bbox"]
                                spans.append({
                                    "t": txt,
                                    "x": round(x0 / pw * 100, 3),
                                    "y": round(y0 / ph * 100, 3),
                                    "w": round((x1 - x0) / pw * 100, 3),
                                    "h": round((y1 - y0) / ph * 100, 3)
                                })
                    doc.close()
                self._send_json(200, {"ok": True, "spans": spans})
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/progress":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                data = json.loads(body.decode("utf-8"))
                with SAVE_LOCK:
                    tmp = PROGRESS_FILE + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump(data, f, ensure_ascii=False, indent=2)
                    os.replace(tmp, PROGRESS_FILE)
                self._send_json(200, {"ok": True})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})


def is_port_in_use(host, port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex((host, port)) == 0


def main():
    no_browser = "--no-browser" in sys.argv
    url = f"http://{HOST}:{PORT}/hub/"

    if is_port_in_use(HOST, PORT):
        print(f"PT Ortho Study Hub is already running at {url}")
        if not no_browser:
            webbrowser.open(url)
        return

    server = QuietThreadingHTTPServer((HOST, PORT), HubRequestHandler)
    print("=====================================================")
    print("  PT Ortho Study Hub — Running with Auto-Save to Disk")
    print(f"  URL:  {url}")
    print(f"  Save: {PROGRESS_FILE}")
    print(f"  PDF Engine: {'PyMuPDF Instant Per-Slide' if HAS_PYMUPDF else 'PDF.js Browser'}")
    print("  Keep this window open while studying (Ctrl+C to stop)")
    print("=====================================================")
    if not no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down PT Ortho Study Hub...")
        server.server_close()


if __name__ == "__main__":
    main()
