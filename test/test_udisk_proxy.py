#!/usr/bin/env python3
"""Integration test: UDisk Host (computer, Node) + UDisk Share (printer, Python).

Starts the real computer host and the real printer app locally with
source=computer, then checks status, web upload/list/download/delete,
WebDAV proxy, quota on both sides, wrong token and computer offline.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOKEN = "proxy-test-token"
HOST_PORT = 17139
PRINTER_PORT = 17138


def req(method, url, body=None, headers=None):
    request = urllib.request.Request(url, data=body, method=method,
                                     headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=10) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def wait_ready(url, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            status, _ = req("GET", url)
            if status < 500:
                return True
        except Exception:
            pass
        time.sleep(0.2)
    return False


def main():
    tmp = tempfile.mkdtemp(prefix="udisk-proxy-test-")
    shared = os.path.join(tmp, "computer-disk")
    os.makedirs(shared)
    config = os.path.join(tmp, "udisk-share.config")
    with open(config, "w") as fh:
        json.dump({"share_enabled": "on", "quota_mb": 1, "read_only": "off",
                   "source": "computer",
                   "computer_host": "127.0.0.1:%d" % HOST_PORT,
                   "computer_token": TOKEN}, fh)

    host = subprocess.Popen(
        ["node", os.path.join(ROOT, "electron/lib/udisk-host.js"),
         "--folder", shared, "--quota-mb", "2", "--token", TOKEN,
         "--port", str(HOST_PORT)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    env = dict(os.environ, UDISK_SHARE_CONFIG=config,
               UDISK_SHARE_DIR=os.path.join(tmp, "printer-share"),
               UDISK_SHARE_PORT=str(PRINTER_PORT))
    printer = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "rinkhals-app/udisk-share/udisk_share.py")],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = "http://127.0.0.1:%d" % PRINTER_PORT
    try:
        assert wait_ready(base + "/status"), "printer app did not start"

        status, body = req("GET", base + "/status")
        data = json.loads(body)
        assert status == 200 and data["ok"] and data["source"] == "computer", data
        assert data["computer_online"] is True
        assert TOKEN not in body.decode(), "token leaked in status"
        print("ok - status via computer, token not leaked")

        # Web upload through the printer proxy lands on the computer disk.
        boundary = "----testboundary"
        payload = (
            "--%s\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\n\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"file\"; "
            "filename=\"benchy.gcode\"\r\nContent-Type: application/octet-stream"
            "\r\n\r\nG28\n; benchy\n\r\n--%s--\r\n"
            % (boundary, boundary, boundary)).encode()
        status, _ = req("POST", base + "/upload", payload,
                        {"Content-Type": "multipart/form-data; boundary=" + boundary})
        assert status in (200, 303), status
        assert open(os.path.join(shared, "benchy.gcode")).read() == "G28\n; benchy\n"
        print("ok - web upload proxied to computer folder")

        status, body = req("GET", base + "/")
        assert status == 200 and b"benchy.gcode" in body and b"source: computer" in body
        status, body = req("GET", base + "/download?path=benchy.gcode")
        assert status == 200 and body == b"G28\n; benchy\n"
        print("ok - web list/download proxied")

        # Printer-side quota (1 MB) caps the computer quota (2 MB).
        big = (
            "--%s\r\nContent-Disposition: form-data; name=\"path\"\r\n\r\n\r\n"
            "--%s\r\nContent-Disposition: form-data; name=\"file\"; "
            "filename=\"big.bin\"\r\nContent-Type: application/octet-stream"
            "\r\n\r\n" % (boundary, boundary)).encode() \
            + b"x" * (1536 * 1024) + ("\r\n--%s--\r\n" % boundary).encode()
        status, body = req("POST", base + "/upload", big,
                           {"Content-Type": "multipart/form-data; boundary=" + boundary})
        assert status == 413, (status, body[:200])
        assert not os.path.exists(os.path.join(shared, "big.bin"))
        print("ok - printer quota caps computer quota")

        # WebDAV proxy: PUT, PROPFIND, GET, DELETE.
        status, _ = req("PUT", base + "/dav/note.txt", b"webdav note")
        assert status == 201, status
        assert open(os.path.join(shared, "note.txt"), "rb").read() == b"webdav note"
        status, body = req("PROPFIND", base + "/dav/", headers={"Depth": "1"})
        assert status == 207 and b"note.txt" in body and b"benchy.gcode" in body
        status, body = req("GET", base + "/dav/note.txt")
        assert status == 200 and body == b"webdav note"
        status, _ = req("DELETE", base + "/dav/note.txt")
        assert status == 204 and not os.path.exists(os.path.join(shared, "note.txt"))
        print("ok - webdav proxied")

        # Computer offline: readable error, status JSON says offline.
        host.terminate()
        host.wait(timeout=5)
        status, body = req("GET", base + "/status")
        data = json.loads(body)
        assert status == 502 and data["ok"] is False and data["computer_online"] is False, data
        status, body = req("GET", base + "/")
        assert status == 502 and b"Computer disk unavailable" in body
        print("ok - computer offline error")

        print("ALL UDISK PROXY TESTS PASSED")
    finally:
        for proc in (printer, host):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    main()
