#!/usr/bin/env python3
"""UDisk Share - share a folder on the printer as a small network disk.

Part of the SWU Installer project. Runs on the printer as a Rinkhals app
(port 7138) and serves a folder on the printer through:
  * a web page (list / upload / download / delete / create folder), and
  * WebDAV under /dav/ (mount it as a network drive on Windows/Linux/macOS).

Settings live in Manage apps (app.json properties), stored by Rinkhals in
udisk-share.config next to the app folder and re-read on every request:
  share_enabled  on/off   - turn sharing off without uninstalling the app
  quota_mb       number   - storage limit for the shared folder, in MB
  read_only      on/off   - block uploads, deletes and WebDAV writes

Pure Python standard library, no dependencies (the printer is weak).
Only use it on a trusted network (home Wi-Fi / Tailscale): there is no
password, anyone who can reach port 7138 can see the shared files.
"""
import cgi
import html
import json
import os
import shutil
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.environ.get("UDISK_SHARE_CONFIG", APP_ROOT + ".config")
SHARE_DIR = os.environ.get("UDISK_SHARE_DIR", os.path.join(APP_ROOT, "share"))
PORT = int(os.environ.get("UDISK_SHARE_PORT", "7138"))
VERSION = "1.0.0"
CHUNK = 64 * 1024


def load_settings():
    settings = {"share_enabled": "on", "quota_mb": 512, "read_only": "off"}
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            settings.update({k: v for k, v in data.items() if k in settings})
    except Exception:
        pass
    try:
        settings["quota_mb"] = max(1, int(settings["quota_mb"]))
    except Exception:
        settings["quota_mb"] = 512
    settings["share_enabled"] = str(settings["share_enabled"]).lower() not in ("off", "false", "0", "no")
    settings["read_only"] = str(settings["read_only"]).lower() in ("on", "true", "1", "yes")
    return settings


def safe_path(rel):
    """Resolve rel inside SHARE_DIR, or return None if it escapes."""
    rel = urllib.parse.unquote(rel or "").replace("\\", "/").lstrip("/")
    target = os.path.normpath(os.path.join(SHARE_DIR, rel))
    root = os.path.normpath(SHARE_DIR)
    if target != root and not target.startswith(root + os.sep):
        return None
    return target


def used_bytes():
    total = 0
    for dirpath, _dirnames, filenames in os.walk(SHARE_DIR):
        for name in filenames:
            try:
                total += os.path.getsize(os.path.join(dirpath, name))
            except OSError:
                pass
    return total


def format_bytes(num):
    units = ["B", "KB", "MB", "GB", "TB"]
    value = float(num)
    i = 0
    while value >= 1024 and i < len(units) - 1:
        value /= 1024
        i += 1
    return "%s %s" % (round(value) if value >= 100 else round(value, 1), units[i])


def list_dir(rel):
    target = safe_path(rel)
    entries = []
    if target and os.path.isdir(target):
        for name in sorted(os.listdir(target), key=str.lower):
            full = os.path.join(target, name)
            is_dir = os.path.isdir(full)
            entries.append({
                "name": name,
                "dir": is_dir,
                "size": None if is_dir else os.path.getsize(full),
                "path": (rel.rstrip("/") + "/" + name).lstrip("/"),
            })
    entries.sort(key=lambda e: (not e["dir"], e["name"].lower()))
    return entries


PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UDisk Share</title>
<style>
 body { margin:0; padding:18px; background:#0b1220; color:#eaf2ff;
        font-family:"Segoe UI",system-ui,sans-serif; }
 h1 { margin:0 0 4px; font-size:24px; } h1 span { color:#00e0b8; }
 .sub { color:#93a7c9; margin:0 0 16px; font-size:14px; line-height:1.6; }
 .card { background:#131d33; border:1px solid #26365c; border-radius:14px;
         padding:14px; margin-bottom:12px; }
 a { color:#2ea6ff; text-decoration:none; } a:hover { text-decoration:underline; }
 table { width:100%; border-collapse:collapse; font-size:15px; }
 td { padding:8px 6px; border-bottom:1px solid #26365c; }
 .muted { color:#93a7c9; } .right { text-align:right; white-space:nowrap; }
 button, input[type=submit] { background:#182642; color:#eaf2ff; border:1px solid #26365c;
        border-radius:9px; padding:8px 14px; cursor:pointer; font-size:14px; }
 button:hover, input[type=submit]:hover { border-color:#2ea6ff; }
 input[type=text] { background:#182642; color:#eaf2ff; border:1px solid #26365c;
        border-radius:9px; padding:8px 10px; }
 .bar { height:12px; background:#182642; border-radius:8px; overflow:hidden; }
 .bar div { height:100%; background:linear-gradient(90deg,#2ea6ff,#00e0b8); }
 .warn { background:rgba(255,176,46,.12); border:1px solid #ffb02e; color:#ffd58a;
         border-radius:10px; padding:10px 12px; }
 code { background:rgba(255,255,255,.08); padding:1px 6px; border-radius:6px; }
</style></head><body>
<h1><span>UDisk</span> Share</h1>
<p class="sub">A folder on your printer, shared on your network.<br>
WebDAV address: <code>http://PRINTER-IP:7138/dav/</code>
(Windows: Map network drive &rarr; that address; Linux: Files &rarr; Other Locations &rarr; dav://PRINTER-IP:7138/dav/)</p>
__BODY__
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "UDiskShare/" + VERSION
    protocol_version = "HTTP/1.1"

    # -- helpers ---------------------------------------------------------
    def log_message(self, fmt, *args):
        pass

    def send_body(self, code, body, content_type="text/html; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def settings(self):
        return load_settings()

    def sharing_off(self):
        self.send_body(403, PAGE.replace("__BODY__",
            '<div class="card warn">Sharing is turned <b>off</b> in the app settings. '
            'Open <b>Manage apps &rarr; UDisk Share</b> on the printer screen and set '
            '<b>Share enabled</b> to <b>on</b> to use the disk again.</div>'))

    def read_only_block(self):
        self.send_body(403, "Read-only mode is on (Manage apps -> UDisk Share).",
                       "text/plain; charset=utf-8")

    # -- web UI ----------------------------------------------------------
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path.startswith("/dav"):
            return self.webdav_get(path[4:])
        settings = self.settings()
        if path == "/status":
            used = used_bytes()
            quota = settings["quota_mb"] * 1024 * 1024
            return self.send_body(200, json.dumps({
                "ok": True, "app": "udisk-share", "version": VERSION,
                "share_enabled": settings["share_enabled"],
                "read_only": settings["read_only"],
                "quota_mb": settings["quota_mb"],
                "used_bytes": used, "free_bytes": max(0, quota - used),
            }), "application/json")
        if not settings["share_enabled"]:
            return self.sharing_off()
        if path == "/download":
            rel = urllib.parse.parse_qs(parsed.query).get("path", [""])[0]
            return self.download(rel)
        if path in ("/", "/index.html"):
            rel = urllib.parse.parse_qs(parsed.query).get("path", [""])[0]
            return self.index(rel, settings)
        return self.send_body(404, "Not found", "text/plain")

    def index(self, rel, settings):
        target = safe_path(rel)
        if target is None or not os.path.isdir(target):
            return self.send_body(404, PAGE.replace("__BODY__",
                '<div class="card">Folder not found. <a href="/">Back to the disk root</a></div>'))
        used = used_bytes()
        quota = settings["quota_mb"] * 1024 * 1024
        percent = min(100, int(used * 100 / quota)) if quota else 100
        rows = []
        if rel:
            parent = "/".join(rel.rstrip("/").split("/")[:-1])
            rows.append('<tr><td><a href="/?path=%s">⬆ ..</a></td><td class="right muted">folder</td><td></td></tr>'
                        % urllib.parse.quote(parent))
        for entry in list_dir(rel):
            quoted = urllib.parse.quote(entry["path"])
            if entry["dir"]:
                name = '<a href="/?path=%s">📁 %s</a>' % (quoted, html.escape(entry["name"]))
                size = "folder"
            else:
                name = '<a href="/download?path=%s">📄 %s</a>' % (quoted, html.escape(entry["name"]))
                size = format_bytes(entry["size"])
            delete = ""
            if not settings["read_only"]:
                delete = ('<form method="post" action="/delete" style="display:inline" '
                          'onsubmit="return confirm(\'Delete %s?\')">'
                          '<input type="hidden" name="path" value="%s">'
                          '<button type="submit">Delete</button></form>'
                          % (html.escape(entry["name"], quote=True), html.escape(entry["path"], quote=True)))
            rows.append('<tr><td>%s</td><td class="right muted">%s</td><td class="right">%s</td></tr>'
                        % (name, size, delete))
        if not rows:
            rows.append('<tr><td class="muted">This folder is empty.</td><td></td><td></td></tr>')

        upload = ""
        if settings["read_only"]:
            upload = '<div class="card warn">Read-only mode is on: uploads and deletes are blocked. ' \
                     'Change it in Manage apps &rarr; UDisk Share.</div>'
        else:
            upload = (
                '<div class="card"><form method="post" action="/upload" enctype="multipart/form-data">'
                '<input type="hidden" name="path" value="%s">'
                '<input type="file" name="file" required> '
                '<input type="submit" value="Upload">'
                '</form>'
                '<form method="post" action="/mkdir" style="margin-top:10px">'
                '<input type="hidden" name="path" value="%s">'
                '<input type="text" name="name" placeholder="New folder name" required> '
                '<input type="submit" value="Create folder">'
                '</form></div>' % (html.escape(rel, quote=True), html.escape(rel, quote=True)))

        body = (
            '<div class="card"><b>/%s</b>'
            '<div class="bar" style="margin:10px 0 6px"><div style="width:%d%%"></div></div>'
            '<span class="muted">%s used of %s quota (%d%%)</span></div>'
            '<div class="card"><table>%s</table></div>%s'
            % (html.escape(rel), percent, format_bytes(used), format_bytes(quota),
               percent, "".join(rows), upload))
        return self.send_body(200, PAGE.replace("__BODY__", body))

    def download(self, rel):
        target = safe_path(rel)
        if target is None or not os.path.isfile(target):
            return self.send_body(404, "Not found", "text/plain")
        size = os.path.getsize(target)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition",
                         'attachment; filename="%s"' % os.path.basename(target).replace('"', ""))
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(target, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, CHUNK)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.sharing_off()
        if settings["read_only"]:
            return self.read_only_block()
        if parsed.path == "/upload":
            return self.upload(settings)
        if parsed.path in ("/delete", "/mkdir"):
            length = int(self.headers.get("Content-Length") or 0)
            form = urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8", "replace"))
            rel = form.get("path", [""])[0]
            if parsed.path == "/delete":
                target = safe_path(rel)
                if target and target != os.path.normpath(SHARE_DIR) and os.path.exists(target):
                    if os.path.isdir(target):
                        shutil.rmtree(target, ignore_errors=True)
                    else:
                        os.remove(target)
                parent = "/".join(rel.rstrip("/").split("/")[:-1])
                return self.redirect("/?path=" + urllib.parse.quote(parent))
            name = os.path.basename(form.get("name", [""])[0].strip())
            target = safe_path((rel.rstrip("/") + "/" + name).lstrip("/")) if name else None
            if target:
                os.makedirs(target, exist_ok=True)
            return self.redirect("/?path=" + urllib.parse.quote(rel))
        return self.send_body(404, "Not found", "text/plain")

    def redirect(self, location):
        self.send_response(303)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def upload(self, settings):
        form = cgi.FieldStorage(fp=self.rfile, headers=self.headers,
                                environ={"REQUEST_METHOD": "POST",
                                         "CONTENT_TYPE": self.headers.get("Content-Type", "")})
        rel = form.getvalue("path", "")
        item = form["file"] if "file" in form else None
        if item is None or not getattr(item, "filename", ""):
            return self.send_body(400, "No file in the upload", "text/plain")
        name = os.path.basename(item.filename.replace("\\", "/"))
        target = safe_path((rel.rstrip("/") + "/" + name).lstrip("/"))
        if target is None or not name:
            return self.send_body(400, "Bad file name", "text/plain")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        quota = settings["quota_mb"] * 1024 * 1024
        existing = os.path.getsize(target) if os.path.isfile(target) else 0
        base_used = used_bytes() - existing
        written = 0
        with open(target, "wb") as out:
            while True:
                chunk = item.file.read(CHUNK)
                if not chunk:
                    break
                written += len(chunk)
                if base_used + written > quota:
                    # Over quota: remove the partial file and refuse.
                    out.close()
                    try:
                        os.remove(target)
                    except OSError:
                        pass
                    return self.send_body(413, PAGE.replace("__BODY__",
                        '<div class="card warn">Upload refused: it would exceed the '
                        'storage quota of %s. Delete some files or raise the quota in '
                        'Manage apps &rarr; UDisk Share.</div>' % format_bytes(quota)))
                out.write(chunk)
        return self.redirect("/?path=" + urllib.parse.quote(rel))

    # -- WebDAV ----------------------------------------------------------
    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header("DAV", "1")
        self.send_header("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def dav_href(self, rel, is_dir):
        href = "/dav/" + urllib.parse.quote(rel.lstrip("/"))
        if is_dir and not href.endswith("/"):
            href += "/"
        return href

    def do_PROPFIND(self):
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.send_body(403, "Sharing is disabled", "text/plain")
        rel = urllib.parse.urlparse(self.path).path[4:]
        target = safe_path(rel)
        if target is None or not os.path.exists(target):
            return self.send_body(404, "Not found", "text/plain")
        depth = self.headers.get("Depth", "1")
        items = [(rel.strip("/"), target)]
        if os.path.isdir(target) and depth != "0":
            for entry in list_dir(rel.strip("/")):
                items.append((entry["path"], os.path.join(SHARE_DIR, entry["path"])))
        parts = ['<?xml version="1.0" encoding="utf-8"?>',
                 '<D:multistatus xmlns:D="DAV:">']
        for item_rel, full in items:
            is_dir = os.path.isdir(full)
            parts.append("<D:response><D:href>%s</D:href><D:propstat><D:prop>"
                         % html.escape(self.dav_href(item_rel, is_dir)))
            parts.append("<D:displayname>%s</D:displayname>"
                         % html.escape(os.path.basename(full.rstrip("/")) or "UDisk Share"))
            if is_dir:
                parts.append("<D:resourcetype><D:collection/></D:resourcetype>")
            else:
                parts.append("<D:resourcetype/>")
                parts.append("<D:getcontentlength>%d</D:getcontentlength>" % os.path.getsize(full))
            parts.append("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>")
        parts.append("</D:multistatus>")
        return self.send_body(207, "".join(parts), "application/xml; charset=utf-8")

    def webdav_get(self, rel):
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.send_body(403, "Sharing is disabled", "text/plain")
        target = safe_path(rel)
        if target is None or not os.path.exists(target):
            return self.send_body(404, "Not found", "text/plain")
        if os.path.isdir(target):
            return self.index(rel.strip("/"), settings)
        return self.download(rel)

    def do_PUT(self):
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.send_body(403, "Sharing is disabled", "text/plain")
        if settings["read_only"]:
            return self.read_only_block()
        rel = urllib.parse.urlparse(self.path).path[4:]
        target = safe_path(rel)
        if target is None or target == os.path.normpath(SHARE_DIR):
            return self.send_body(400, "Bad path", "text/plain")
        length = int(self.headers.get("Content-Length") or 0)
        quota = settings["quota_mb"] * 1024 * 1024
        existing = os.path.getsize(target) if os.path.isfile(target) else 0
        if used_bytes() - existing + length > quota:
            # Drain the body so the connection stays usable, then refuse.
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(CHUNK, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            return self.send_body(507, "Storage quota exceeded", "text/plain")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        created = not os.path.exists(target)
        remaining = length
        with open(target, "wb") as out:
            while remaining > 0:
                chunk = self.rfile.read(min(CHUNK, remaining))
                if not chunk:
                    break
                out.write(chunk)
                remaining -= len(chunk)
        return self.send_body(201 if created else 204, b"", "text/plain")

    def do_DELETE(self):
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.send_body(403, "Sharing is disabled", "text/plain")
        if settings["read_only"]:
            return self.read_only_block()
        rel = urllib.parse.urlparse(self.path).path[4:]
        target = safe_path(rel)
        if target is None or target == os.path.normpath(SHARE_DIR) or not os.path.exists(target):
            return self.send_body(404, "Not found", "text/plain")
        if os.path.isdir(target):
            shutil.rmtree(target, ignore_errors=True)
        else:
            os.remove(target)
        return self.send_body(204, b"", "text/plain")

    def do_MKCOL(self):
        settings = self.settings()
        if not settings["share_enabled"]:
            return self.send_body(403, "Sharing is disabled", "text/plain")
        if settings["read_only"]:
            return self.read_only_block()
        rel = urllib.parse.urlparse(self.path).path[4:]
        target = safe_path(rel)
        if target is None:
            return self.send_body(400, "Bad path", "text/plain")
        if os.path.exists(target):
            return self.send_body(405, "Already exists", "text/plain")
        os.makedirs(target, exist_ok=True)
        return self.send_body(201, b"", "text/plain")

    do_HEAD = do_GET


def main():
    os.makedirs(SHARE_DIR, exist_ok=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("UDisk Share %s on port %d, sharing %s" % (VERSION, PORT, SHARE_DIR), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
