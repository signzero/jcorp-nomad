#!/usr/bin/env python3
"""A stand-in for the Backseat board, so the app can be used and tested without one.

  python3 tools/appserver/server.py                      made-up library of 40 titles, port 8980
  python3 tools/appserver/server.py --titles 300 --slow 4   300 titles over a 4 Mbit/s hotspot
  python3 tools/appserver/server.py --card /Volumes/CAR     a real prepared card instead

Python 3 and its standard library only; ffmpeg is needed the first time, for the sample clips.
See README.md for every option and for changing the board while it runs (/_board).
"""
import argparse
import gzip
import hashlib
import json
import os
import random
import re
import socket
import sys
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import clips  # noqa: E402
import fakelib  # noqa: E402

PAGES = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "SD_Card_Template"))
MEDIA = ("/Movies/", "/Shows/", "/Audiobooks/", "/Podcasts/")
TIMED = (".mp4", ".m4v", ".mov", ".mkv", ".webm", ".ts", ".m2ts", ".avi",
         ".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac", ".m4b")
# what the board's getMimeType() knows; anything else goes out as octet-stream there too
MIME = {".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript",
        ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
        ".ico": "image/x-icon", ".m3u8": "application/vnd.apple.mpegurl", ".ndjson": "application/x-ndjson",
        ".wasm": "application/wasm", ".map": "application/json"}
# and what /media knows (handleRangeRequest)
MEDIA_MIME = {".mp4": "video/mp4", ".m4v": "video/x-m4v", ".webm": "video/webm", ".m4a": "audio/mp4", ".m4b": "audio/mp4",
              ".mp3": "audio/mpeg", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
              ".webp": "image/webp", ".gif": "image/gif"}
CHUNK = 16384


class Refuse(Exception):
    def __init__(self, code, text):
        super().__init__(text)
        self.code = code


class People:
    """The Board API's state. Every method runs under the lock."""
    MAX_PEOPLE, MAX_FILES, MAX_LIST, MAX_ITEMS = 8, 400, 60, 20

    def __init__(self):
        self.lock = threading.Lock()
        self.rev = 1
        self.people, self.progress, self.lists = [], {}, {}

    def _person(self, who):
        for p in self.people:
            if p["id"] == who:
                return p
        raise Refuse(404, "no such person")

    def _bump(self):
        self.rev += 1
        return self.rev

    def all(self):
        return {"rev": self.rev, "people": [dict(p) for p in self.people]}

    def save(self, body):
        if not isinstance(body, dict):
            raise Refuse(400, "bad request")
        pid, name, face, level = (body.get(k) for k in ("id", "name", "face", "level"))
        if not (whole(pid, 0, 255) and whole(face, 0, 7) and whole(level, 0, 3) and isinstance(name, str)):
            raise Refuse(400, "bad request")
        name = name.strip()
        if not 1 <= len(name) <= 14 or len(name.encode("utf-8", "replace")) > 56 or re.search(r"[\x00-\x1f\x7f]", name):
            raise Refuse(400, "bad name")
        if pid:
            self._person(pid).update(name=name, face=face, level=level)
        else:
            if len(self.people) >= self.MAX_PEOPLE:
                raise Refuse(409, "full")
            pid = next(i for i in range(1, 256) if i not in self.progress)
            self.people.append({"id": pid, "name": name, "face": face, "level": level})
            self.progress[pid], self.lists[pid] = {}, []
        self._bump()
        return dict(self.all(), id=pid)

    def remove(self, pid):
        self.people.remove(self._person(pid))
        del self.progress[pid], self.lists[pid]
        self._bump()
        return self.all()

    def items(self, who):
        self._person(who)
        items = sorted(self.progress[who].values(), key=lambda i: -i["t"])
        return {"rev": self.rev, "items": [i for i in items if i["s"] != 2], "list": list(self.lists[who])}

    def note(self, body):
        if not isinstance(body, dict) or not whole(body.get("who"), 1, 255):
            raise Refuse(400, "bad request")
        items = body.get("items")
        if not isinstance(items, list) or not 1 <= len(items) <= self.MAX_ITEMS:
            raise Refuse(400, "bad items")
        for i in items:
            if not (isinstance(i, dict) and path_ok(i.get("f")) and whole(i.get("s"), 0, 2) and whole(i.get("t"), 0, 2**32 - 1)
                    and (i["s"] == 2 or whole(i.get("p"), 0, 10**6) and whole(i.get("d"), 0, 10**6))):
                raise Refuse(400, "bad item")
        self._person(body["who"])
        mine = self.progress[body["who"]]
        for i in items:
            old = mine.get(i["f"])
            if old and old["t"] > i["t"]:
                continue
            mine[i["f"]] = {"f": i["f"], "p": i.get("p", 0), "d": i.get("d", 0), "s": i["s"], "t": i["t"]}
        while len(mine) > self.MAX_FILES:
            del mine[min(mine, key=lambda f: mine[f]["t"])]
        return {"rev": self._bump()}

    def list(self, body):
        if not isinstance(body, dict) or not whole(body.get("who"), 1, 255) or not path_ok(body.get("f")) \
                or not isinstance(body.get("on"), bool):
            raise Refuse(400, "bad request")
        self._person(body["who"])
        mine, key = self.lists[body["who"]], body["f"]
        if key in mine and not body["on"]:
            mine.remove(key)
        elif body["on"] and key not in mine:
            mine.insert(0, key)
            del mine[self.MAX_LIST:]
        return {"rev": self._bump(), "list": list(mine)}


def whole(v, low, high):
    return isinstance(v, int) and not isinstance(v, bool) and low <= v <= high


def path_ok(f):
    return isinstance(f, str) and f.startswith(MEDIA) and len(f.encode("utf-8", "replace")) <= 512


class Pipe:
    """One speed shared by every connection, like the hotspot."""

    def __init__(self, mbit):
        self.lock = threading.Lock()
        self.set(mbit)

    def set(self, mbit):
        self.rate, self.free_at = (mbit or 0) * 125000, 0.0

    def wait(self, n):
        if not self.rate:
            return
        with self.lock:
            now = time.monotonic()
            self.free_at = max(self.free_at, now) + n / self.rate
            delay = self.free_at - now
        time.sleep(delay)


class Card:
    """A real prepared card (or any folder with Movies and Shows in it)."""

    def __init__(self, root):
        self.root = os.path.realpath(root)

    def get(self, path):
        full = os.path.realpath(self.root + path)
        if full.startswith(self.root + os.sep) and os.path.isfile(full):
            return fakelib.Blob(path=full)
        return None

    def names(self, folder):
        try:
            with os.scandir(self.root + folder) as it:
                return [(e.name, e.is_dir()) for e in it]
        except OSError:
            return None


class Made:
    def __init__(self, library):
        self.library = library
        self.get = library.files.get
        self.names = library.tree.get

    def put(self, path, data):
        self.drop(path)
        self.library.add(path, fakelib.Blob(data))

    def drop(self, path):
        folder, name = path.rsplit("/", 1)
        if self.library.files.pop(path, None):
            self.library.tree[folder].remove((name, False))


class Board:
    def __init__(self, opts):
        self.opts, self.store = opts, Card(opts.card) if opts.card else Made(
            fakelib.build(opts.titles, opts.bare, clips.make(opts.cache), sound=opts.sound))
        self.parts = {}              # (path, total) -> bytes so far of an upload
        self.pipe, self.people = Pipe(opts.slow), People()
        self.conns, self.fail, self.storage = opts.conns, opts.fail, True
        self.ready_at = time.monotonic() + opts.building
        self.playing, self.lock = 0, threading.Lock()
        self.count, self.bytes = Counter(), 0
        self.indexes = {}
        if opts.family:
            self.add_family()

    def index(self, bucket):
        """The NDJSON writeNDIndexForDir() writes: a header line, then every file and folder
        under the bucket, a folder's own line first. Dot files are left out, mt is always 0."""
        if bucket in self.indexes:
            return self.indexes[bucket]
        if self.store.names(bucket) is None:
            return None
        rows, sig, sizes = [], 0xCBF29CE484222325, []

        def walk(folder):
            nonlocal sig
            for name, is_dir in self.store.names(folder) or []:
                if name.startswith("."):
                    continue
                full = folder + "/" + name
                size = 0 if is_dir else self.store.get(full).size
                for b in ("%s|%s" % (full, name if is_dir else "%d|0" % size)).encode():
                    sig = (sig ^ b) * 0x100000001B3 & 0xFFFFFFFFFFFFFFFF
                n, p = json.dumps(name, ensure_ascii=False), json.dumps(full, ensure_ascii=False)
                rows.append('{"t":"d","n":%s,"p":%s}\n' % (n, p) if is_dir else
                            '{"t":"f","n":%s,"p":%s,"sz":%d,"mt":0}\n' % (n, p, size))
                if is_dir:
                    walk(full)
        walk(bucket)
        head = '{"_type":"dir","path":"%s","sig":"%016x","count":%d}\n' % (bucket, sig, len(rows))
        body = (head + "".join(rows)).encode("utf-8", "surrogateescape")
        self.indexes[bucket] = body, '"%016x-%d"' % (sig, len(body))
        return self.indexes[bucket]

    def add_family(self):
        for name, face, level in (("Mum", 0, 2), ("Dad", 1, 2), ("Aria", 2, 1), ("Leo", 3, 1), ("Tama", 4, 0)):
            self.people.save({"id": 0, "name": name, "face": face, "level": level})
        now = int(time.time())
        videos = [json.loads(l)["p"] for b in ("/Movies", "/Shows") for l in (self.index(b) or [b""])[0].splitlines()[1:]
                  if l.endswith(b'"mt":0}') and b'.mp4",' in l]
        videos.sort()
        for who in range(1, 6):
            some = random.Random(who).sample(videos, min(4, len(videos)))
            self.people.note({"who": who, "items": [
                {"f": f, "p": 95 * (k + 1), "d": 600, "s": 1 if k == 3 else 0, "t": now - 3600 * (k + 1)} for k, f in enumerate(some)]})

    def control(self, q):
        """/_board?slow=4&fail=0.2&conns=8&building=10&storage=0&reset=1 ; always answers with the counts."""
        if "slow" in q:
            self.pipe.set(float(q["slow"]))
        if "fail" in q:
            self.fail = float(q["fail"])
        if "conns" in q:
            self.conns = int(q["conns"])
        if "building" in q:
            self.ready_at = time.monotonic() + float(q["building"])
        if "storage" in q:
            self.storage = q["storage"] != "0"
        with self.lock:
            out = {"requests": sum(self.count.values()), "by": dict(self.count), "bytes": self.bytes, "playing": self.playing}
            if "reset" in q:
                self.count.clear()
                self.bytes = 0
        return dict(out, slow=self.pipe.rate / 125000, fail=self.fail, conns=self.conns, storage=self.storage)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 120               # a paused player may leave a reply half read for a while
    board = None

    def log_message(self, *a):
        if self.board.opts.verbose:
            sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), a[0] % a[1:]))

    # ---- sending
    def reply(self, code, body=b"", kind="text/plain", **headers):
        if isinstance(body, (dict, list)):
            body, kind = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), "application/json"
            headers.setdefault("Cache_Control", "no-store")
        elif isinstance(body, str):
            body = body.encode()
        self.head(code, len(body), kind, headers)
        self.send(body)

    def head(self, code, length, kind, headers):
        self.close_connection = True         # the board closes after every reply
        self.send_response(code)
        if code != 304:
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(length))
        for k, v in headers.items():
            self.send_header(k.replace("_", "-"), v)
        self.send_header("Connection", "close")
        self.end_headers()

    def send(self, data):
        if self.command == "HEAD":
            return
        for i in range(0, len(data), CHUNK):
            piece = data[i:i + CHUNK]
            self.board.pipe.wait(len(piece))
            self.wfile.write(piece)
            with self.board.lock:
                self.board.bytes += len(piece)

    def busy(self, text="Server busy - retry shortly"):
        self.reply(503, text, Retry_After="1")

    # ---- routing
    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionError, socket.timeout, TimeoutError):
            self.close_connection = True         # the phone went away

    def do_GET(self):
        board, url = self.board, urlsplit(self.path)
        path = unquote(url.path)
        q = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        if path == "/_board":
            return self.reply(200, board.control(q))
        ext = os.path.splitext(path)[1].lower()
        self.tally(path, q)
        if board.fail and ext not in (".html", ".js", ".css") and random.random() < board.fail:
            self.drain()
            return self.busy("SD busy")
        if path.startswith("/api/"):
            return self.api(path, q)
        if path == "/upload-status":
            blob = board.store.get(q["path"])
            part = board.parts.get((q["path"], int(q.get("total") or 0)))
            return self.reply(200, {"size": blob.size if blob else -1, "part": -1 if part is None else len(part), "free": 10**11})
        if path == "/media":
            return self.media("/" + q.get("file", "").lstrip("/"))
        if path in ("/", "/menu"):
            return self.reply(302, Location="/app.html")
        media = path.startswith(MEDIA)
        if ext in TIMED or "Range" in self.headers:
            return self.media(path)
        if media:
            blob = board.store.get(path)
            return self.whole(blob, MIME.get(ext, "application/octet-stream"), "public, max-age=600") if blob else self.missing()
        return self.page(path, ext)

    do_HEAD = do_GET

    def do_POST(self):
        self.tally(urlsplit(self.path).path, {})
        if self.board.fail and random.random() < self.board.fail:
            self.drain()
            return self.busy("SD busy")
        path = unquote(urlsplit(self.path).path)
        if path in ("/upload", "/delete", "/api/reindex"):
            return self.write(path, {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()})
        self.api(path, {})

    def write(self, path, q):
        """/upload (a slice of a file, the way the board takes it), /delete and /api/reindex."""
        board, n = self.board, int(self.headers.get("Content-Length") or 0)
        raw = b""
        while len(raw) < n:
            piece = self.rfile.read(min(n - len(raw), CHUNK))
            if not piece:
                return
            board.pipe.wait(len(piece))
            raw += piece
        if path != "/upload":
            q = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
            if path == "/delete":
                if not board.store.get(q["filename"]):
                    return self.reply(404, {"error": "File not found"})
                with board.lock:
                    board.store.drop(q["filename"])
            board.indexes.clear()
            return self.reply(200, {"status": "ok"})
        head, data = raw.split(b"\r\n\r\n", 1)
        data = data[:data.rindex(b"\r\n--")]
        name = re.search(rb'filename="([^"]*)"', head).group(1).decode()
        full, total, offset = q["dir"] + "/" + name, int(q["total"]), int(q["offset"])
        if ".." in full or "/" in name:
            return self.reply(400, {"error": "Invalid path"})
        if board.store.get(full) and q.get("overwrite") != "1":
            return self.reply(409, {"error": "File already exists"})
        have = b"" if offset == 0 else board.parts.get((full, total), b"")
        if len(have) != offset:
            return self.reply(409, {"error": "offset", "have": len(have)})
        have += data
        board.parts[full, total] = have
        if len(have) < total:
            return self.reply(200, {"status": "partial", "have": len(have)})
        with board.lock:
            board.store.put(full, board.parts.pop((full, total)))
        board.indexes.clear()
        self.reply(200, {"status": "done", "path": full, "size": total})

    def do_DELETE(self):
        self.do_GET()

    def tally(self, path, q):
        kind = path if path.startswith("/api/") else os.path.splitext(q.get("file", path))[1].lower() or path
        with self.board.lock:
            self.board.count[self.command + " " + kind] += 1

    def drain(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(min(n, 65536)) if n > 0 else b""

    def missing(self):
        self.reply(404, "File not found")

    # ---- the API
    def api(self, path, q):
        if path == "/api/index":
            return self.index(q)
        people, method = self.board.people, "GET" if self.command == "HEAD" else self.command
        raw = self.drain()
        try:
            if not self.board.storage and path in ("/api/people", "/api/progress", "/api/list"):
                raise Refuse(503, "storage")
            body = None
            if method == "POST":
                try:
                    body = json.loads(raw)
                except ValueError:
                    raise Refuse(400, "bad json")

            def number(key):
                if not re.fullmatch(r"\d{1,3}", q.get(key, "")) or not 1 <= int(q[key]) <= 255:
                    raise Refuse(400, "bad " + key)
                return int(q[key])
            with people.lock:
                act = {("GET", "/api/people"): people.all,
                       ("POST", "/api/people"): lambda: people.save(body),
                       ("DELETE", "/api/people"): lambda: people.remove(number("id")),
                       ("GET", "/api/progress"): lambda: people.items(number("who")),
                       ("POST", "/api/progress"): lambda: people.note(body),
                       ("POST", "/api/list"): lambda: people.list(body)}.get((method, path))
                if not act:
                    raise Refuse(404, "not found")
                answer = act()
        except Refuse as no:
            extra = {"Retry_After": "2"} if no.code == 503 else {}
            return self.reply(no.code, {"error": str(no)}, **extra)
        self.reply(200, answer)

    def index(self, q):
        path = "/" + q.get("path", "/").strip("/")
        if path + "/" not in MEDIA:
            return self.reply(404, {"error": "no index for this path", "path": path})
        if time.monotonic() < self.board.ready_at:
            return self.reply(202, {"status": "building", "path": path})
        found = self.board.index(path)
        if not found:
            return self.reply(404, {"error": "no index for this path", "path": path})
        body, etag = found
        if self.headers.get("If-None-Match") == etag:
            return self.reply(304, ETag=etag, Cache_Control="no-cache")
        self.reply(200, body, "application/x-ndjson", ETag=etag, Cache_Control="no-cache")

    # ---- files
    def etag(self, blob, path=""):
        if blob.path and not self.board.opts.card:
            path = blob.path
        when = int(os.path.getmtime(blob.path)) if blob.path else int(hashlib.md5(path.encode()).hexdigest()[:7], 16)
        return '"%x-%x"' % (when, blob.size & 0xFFFFFFFF)

    def whole(self, blob, kind, cache):
        etag = self.etag(blob, self.path)
        if self.headers.get("If-None-Match") == etag:
            return self.reply(304, ETag=etag, Cache_Control=cache)
        self.head(200, blob.size, kind, {"ETag": etag, "Cache-Control": cache})
        self.stream(blob, 0, blob.size)

    def stream(self, blob, start, length):
        while length > 0 and self.command != "HEAD":
            piece = blob.read(start, min(length, 262144))
            if not piece:
                break
            self.send(piece)
            start, length = start + len(piece), length - len(piece)

    def page(self, path, ext):
        """The interface, which the board keeps in flash with gzip copies. The board lets
        browsers keep scripts for ten minutes; here that is off unless --cache-pages is given."""
        full = os.path.realpath(PAGES + path)
        if not ext and not os.path.isfile(full) and os.path.isfile(full + ".html"):
            full, ext = full + ".html", ".html"
        if not (full.startswith(PAGES + os.sep) and os.path.isfile(full)) or os.path.basename(full).startswith("."):
            # an address without a dot is a captive-portal check or a typo: the landing page
            return self.missing() if "." in path else self.reply(302, Location="/app.html")
        with open(full, "rb") as f:
            data = f.read()
        kind = MIME.get(ext, "application/octet-stream")
        cache = "public, max-age=600" if self.board.opts.cache_pages and ext != ".html" else "no-cache"
        etag = '"ui-%s"' % hashlib.md5(data).hexdigest()[:12]
        if self.headers.get("If-None-Match") == etag:
            return self.reply(304, ETag=etag, Cache_Control=cache)
        extra = {"ETag": etag, "Cache_Control": cache}
        if ext in (".html", ".js", ".mjs", ".css", ".svg", ".json") and "gzip" in self.headers.get("Accept-Encoding", ""):
            data = gzip.compress(data, 9, mtime=0)
            extra.update(Content_Encoding="gzip", Vary="Accept-Encoding")
        self.reply(200, data, kind, **extra)

    def media(self, path):
        """handleRangeRequest(): 8 replies at most for films and sound, open ranges cut at 8 MB."""
        board, ext = self.board, os.path.splitext(path)[1].lower()
        slot = ext in TIMED and self.command != "HEAD"
        if slot:
            with board.lock:
                if board.playing >= board.conns:
                    slot = None
                else:
                    board.playing += 1
            if slot is None:
                return self.busy()
        try:
            blob = board.store.get(path) if path.startswith(MEDIA) else None
            if blob is None:
                full = os.path.realpath(PAGES + path)
                if not full.startswith(PAGES + os.sep) or not os.path.isfile(full):
                    return self.missing()
                blob = fakelib.Blob(path=full)
            etag, size = self.etag(blob, path), blob.size
            kind = MEDIA_MIME.get(ext, "application/octet-stream")
            common = {"Accept-Ranges": "bytes", "ETag": etag, "Cache-Control": "public, max-age=3600"}
            if self.command == "HEAD":
                return self.head(200, size, "application/octet-stream", common)
            m = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range") or "")
            resume = m and self.headers.get("If-Range")
            if not m or m.group(0) == "bytes=-" or (resume and resume != etag):
                self.head(200, size, kind, common)
                return self.stream(blob, 0, size)
            first, last = m.groups()
            if not first:
                start, end = max(0, size - int(last)), size - 1
            else:
                start = int(first)
                end = int(last) if last else size - 1 if resume else min(size - 1, start + 8 * 1048576 - 1)
            if start >= size:
                return self.reply(416, "Range not satisfiable", Content_Range="bytes */%d" % size)
            end = max(start, min(end, size - 1))
            self.head(206, end - start + 1, kind, dict(common, **{"Content-Range": "bytes %d-%d/%d" % (start, end, size)}))
            self.stream(blob, start, end - start + 1)
        finally:
            if slot:
                with board.lock:
                    board.playing -= 1


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128
    allow_reuse_address = True

    def get_request(self):
        sock, addr = super().get_request()
        # small, so --slow is felt by the phone and a paused player holds the reply open
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
        return sock, addr


def main():
    ap = argparse.ArgumentParser(description="A stand-in for the Backseat board.")
    ap.add_argument("--port", type=int, default=8980)
    ap.add_argument("--host", default="127.0.0.1", help="0.0.0.0 lets a phone on the same Wi-Fi open it")
    ap.add_argument("--titles", type=int, default=40, help="films and shows in the made-up library")
    ap.add_argument("--bare", action="store_true", help="leave out both backseat.json files")
    ap.add_argument("--sound", action="store_true", help="add audiobooks and podcasts")
    ap.add_argument("--card", metavar="DIR", help="serve a real prepared card folder instead")
    ap.add_argument("--family", action="store_true", help="start with five people and some progress")
    ap.add_argument("--slow", type=float, default=0, metavar="MBIT", help="total speed shared by all connections")
    ap.add_argument("--conns", type=int, default=8, help="film replies at once; one more gets 503")
    ap.add_argument("--fail", type=float, default=0, metavar="RATE", help="share of requests answered 503 (0 to 1)")
    ap.add_argument("--building", type=float, default=0, metavar="SECONDS", help="answer 202 for the index this long")
    ap.add_argument("--cache-pages", action="store_true", help="let browsers keep scripts for 10 minutes, as the board does")
    ap.add_argument("--cache", metavar="DIR", help="where the sample clips are kept (default: the temp folder)")
    ap.add_argument("-v", "--verbose", action="store_true", help="print every request")
    opts = ap.parse_args()
    Handler.board = Board(opts)
    server = Server((opts.host, opts.port), Handler)
    print("Backseat stand-in: http://%s:%d/app.html" % (opts.host if opts.host != "0.0.0.0" else "<this computer>", server.server_port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
