#!/usr/bin/env python3
"""Backseat Listen: puts podcasts and audiobooks on the media server from a Mac at home.

    python3 listen.py          the page, at http://localhost:8766 on this Mac only

Podcasts: paste an RSS feed (or an Apple Podcasts link) and say how many episodes to keep. The
newest ones are fetched and copied to the board, and older ones it put there are taken off again.
It looks for new episodes every hour while it runs, and copies as soon as the board answers.

Audiobooks: an .m4b, or an .mp3 set (a .zip or the loose files). One long file is cut at its own
chapters, without changing the sound. Copy-protected files (Audible's .aax) can't be used.

The board needs no internet: this Mac does the fetching, over the home network. It only ever
removes podcast episodes that it copied itself. Films go first: while this Mac's film uploader
(upload.py) runs, it stops and waits, then carries on where it was. Python 3 and ffmpeg, nothing else to install.

Settings, all optional: BACKSEAT_BOARD (http://192.168.1.84), BACKSEAT_LISTEN_PORT (8766),
BACKSEAT_LISTEN_DATA (the "data" folder beside this file).
"""
import errno, hashlib, hmac, html, http.client, json, os, re, shutil, subprocess, sys, tempfile, threading, time, zipfile
import urllib.error, urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlencode, urljoin, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
BOARD = os.environ.get("BACKSEAT_BOARD", "http://192.168.1.84").rstrip("/")
PORT = int(os.environ.get("BACKSEAT_LISTEN_PORT", "8766"))
DATA = os.environ.get("BACKSEAT_LISTEN_DATA", os.path.join(HERE, "data"))
EVERY, AWAY = 3600, 300                  # seconds between looks, and between tries while the board is off
LOOK, QUIET = 3, 60                                 # seconds: between looks for a film copying, and without one before going on
MOST = 100                               # episodes of one podcast
AGENT = "Mozilla/5.0 (compatible; podcast fetcher)"
SOUND, PICS = (".m4b", ".m4a", ".mp3", ".aac", ".flac", ".wav"), (".jpg", ".jpeg", ".png", ".webp")
LOCKED = (".aax", ".aaxc", ".aa")
NS = {"it": "http://www.itunes.com/dtds/podcast-1.0.dtd", "content": "http://purl.org/rss/1.0/modules/content/"}


class Trouble(Exception):
    """Something to tell the person, in words."""


class Away(Trouble):
    """The board doesn't answer: try again later."""


# ---------------------------------------------------------------- names

def plain(text, most=0):
    """Feed text without its HTML."""
    text = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", text or "")
    text = html.unescape(re.sub(r"<[^>]*>", " ", text))
    text = re.sub(r"[\x00-\x1f\x7f\s]+", " ", text).strip()
    return text if not most or len(text) <= most else text[:most].rsplit(" ", 1)[0].rstrip(",.;: ") + "…"


def filename(text, most=110):
    """A name the card and the board both take: no \\/:*?"<>|, no "..", no "~", no dot at an end."""
    text = re.sub(r"\.{2,}", "…", plain(text)).replace("~", "-")
    text = re.sub(r'\s*[/\\|:]\s*', " - ", text)
    text = re.sub(r"\s+", " ", re.sub(r'[*?"<>\ufffd]', "", text))
    while len(text.encode()) > most:
        text = text[:-1]
    return text.strip(" .-") or "Untitled"


def seconds(text):
    """itunes:duration: 3723, 62:03 or 1:02:03."""
    parts = (text or "").strip().split(":")
    try:
        n = 0
        for p in parts:
            n = n * 60 + float(p)
        return int(n) if len(parts) <= 3 and 0 < n < 360000 else 0
    except ValueError:
        return 0


def numbered(name):
    return [int(x) if x.isdigit() else x.lower() for x in re.split(r"(\d+)", name)]


# ---------------------------------------------------------------- the board

def unanswered(e):
    """Why the board can't be reached, with the system's own words for whoever has to look into it."""
    say = "The media server isn't answering. Is it on, and plugged in to the home network?"
    if e.__class__ is OSError and e.errno == errno.EHOSTUNREACH and sys.platform == "darwin":     # what macOS says when it blocks a program
        say += (" If other programs can open it, this Mac is blocking this page: in System Settings, Privacy & Security, "
                "Local Network, turn on Terminal, then try again.")
    return "%s (%s, %s)" % (say, BOARD, getattr(e, "strerror", None) or str(e) or e.__class__.__name__)


class Filming(Exception):
    """A film started copying, so this copy stops for now."""


def filming():
    """Is this Mac's film uploader running?"""
    try:
        out = subprocess.run(["ps", "-axww", "-o", "args="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return False
    # Python running it, not an editor or a command that only mentions it
    return any(re.match(r"\S*python[\d.]*\s(?:.*[\s/])?upload\.py(?:\s|$)", line, re.I) for line in out.splitlines())


class Board:
    """Uploads the way the board's own page does: /upload with dir, total and offset, so a copy
    that breaks off carries on where it stopped."""

    def __init__(self, url, token=None):
        self.at, self.token, self.moved = urlsplit(url), token, None
        self.waiting = False                      # for films to finish copying

    def films_first(self):
        """Returns once no film has been copying for a while: there are short gaps between films."""
        if not filming():
            return
        self.waiting, quiet = True, time.time()
        try:
            while time.time() - quiet < QUIET:
                time.sleep(LOOK)
                if filming():
                    quiet = time.time()
        finally:
            self.waiting = False

    def ask(self, method, path, body=None, headers=None, wait=30):
        make = http.client.HTTPSConnection if self.at.scheme == "https" else http.client.HTTPConnection
        c = make(self.at.hostname, self.at.port, timeout=wait)
        try:
            head = dict(headers or {})
            if self.token:
                head["X-Admin-Token"] = self.token
            c.request(method, path, body, head)
            r = c.getresponse()
            return r.status, r.read()
        except (OSError, http.client.HTTPException) as e:
            raise Away(unanswered(e)) from e
        finally:
            c.close()

    def patient(self, *a, **k):
        for go in range(8):
            code, body = self.ask(*a, **k)
            if code != 503:
                break
            time.sleep(1 + go)
        if code == 401:
            raise Trouble("The media server wants its admin password. Sign in at the bottom of this page.")
        return code, body

    def form(self, url, **fields):
        return self.patient("POST", url, urlencode(fields).encode(), {"Content-Type": "application/x-www-form-urlencoded"})

    def size(self, path):
        """Bytes of a file on the card, or -1."""
        code, body = self.patient("GET", "/upload-status?" + urlencode({"path": path}))
        if code != 200:
            raise Trouble("The media server couldn't look for a file (%d)." % code)
        return json.loads(body)["size"]

    def put(self, local, path):
        total = os.path.getsize(local)
        folder, name = path.rsplit("/", 1)
        if self.size(path) == total and not path.endswith(".json"):
            return
        go = 0
        while go < 6:
            self.films_first()
            code, body = self.patient("GET", "/upload-status?" + urlencode({"path": path, "total": total}))
            have = max(0, json.loads(body).get("part", 0)) if code == 200 else 0
            if have >= total:                     # all there but never finished: start over
                have = 0
            try:
                code, body = self.send(local, folder, name, total, have)
            except Filming:
                continue
            except Away:
                if go == 5:
                    raise
                time.sleep(2 + go * 2)
                go += 1
                continue
            if code == 200:
                if self.size(path) != total:
                    raise Trouble("A file arrived on the card at the wrong size: " + name)
                return
            if code == 507:
                raise Trouble("The card is full.")
            if code == 401:
                raise Trouble("The media server wants its admin password. Sign in at the bottom of this page.")
            time.sleep(2 + go)
            go += 1
        raise Trouble("The media server refused %s (%d)." % (name, code))

    def send(self, local, folder, name, total, offset):
        mark = "backseat" + os.urandom(8).hex()
        head = ('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\nContent-Type: application/octet-stream\r\n\r\n'
                % (mark, name)).encode()
        tail = ("\r\n--%s--\r\n" % mark).encode()

        def pieces():
            yield head
            with open(local, "rb") as f:
                f.seek(offset)
                left, looked = total - offset, time.time()
                while left > 0:
                    if time.time() - looked > LOOK:
                        if filming():
                            raise Filming()
                        looked = time.time()
                    b = f.read(min(65536, left))
                    if not b:
                        break
                    left -= len(b)
                    yield b
                    if self.moved:
                        self.moved(total - left, total)
            yield tail
        q = urlencode({"dir": folder, "total": total, "offset": offset, "overwrite": 1})
        return self.ask("POST", "/upload?" + q, pieces(), {
            "Content-Type": "multipart/form-data; boundary=" + mark,
            "Content-Length": str(len(head) + total - offset + len(tail))}, wait=90)

    def delete(self, path):
        """True once it's gone. False while someone is listening to it."""
        code, _ = self.form("/delete", filename=path)
        return code in (200, 404)

    def read(self, path):
        code, body = self.patient("GET", "/media?file=" + quote(path))
        if code == 404:
            return None
        if code != 200:
            raise Trouble("The media server couldn't read %s (%d)." % (path, code))
        return body

    def reindex(self, folder):
        self.films_first()
        for _ in range(20):                       # 409: it is already reading some folder
            code, _ = self.form("/api/reindex", path=folder)
            if code != 409:
                return
            time.sleep(3)

    def sign_in(self, password):
        code, body = self.ask("GET", "/auth/challenge")
        ch = json.loads(body) if code == 200 else {}
        if ch.get("mode") == "v2":
            key = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(ch["salt"]), ch["iter"])
            say = {"nonce": ch["nonce"], "proof": hmac.new(key, bytes.fromhex(ch["nonce"]), "sha256").hexdigest(), "remember": True}
        else:
            say = {"password": password, "remember": True}
        code, body = self.ask("POST", "/auth/login", urlencode({"body": json.dumps(say)}).encode(),
                              {"Content-Type": "application/x-www-form-urlencoded"})
        if code != 200:
            raise Trouble("Too many wrong passwords. Wait a minute." if code == 429 else "That password isn't right.")
        self.token = json.loads(body)["token"]
        return self.token

    def facts(self, root, change):
        """backseat.json: change(titles) edits it, and what others wrote there stays."""
        path = root + "/backseat.json"
        old = self.read(path)
        try:
            book = json.loads(old) if old else {}
            if not isinstance(book.get("titles"), dict):
                raise ValueError
        except (ValueError, AttributeError):
            book = {"v": 1, "titles": {}}
        change(book["titles"])
        new = json.dumps(book, ensure_ascii=False, separators=(",", ":")).encode()
        if new == old:
            return
        with tempfile.TemporaryDirectory(dir=DATA) as d:
            f = os.path.join(d, "backseat.json")
            with open(f, "wb") as out:
                out.write(new)
            self.put(f, path)


# ---------------------------------------------------------------- the internet

def fetch(url, most, to=None):
    if urlsplit(url).scheme not in ("http", "https"):
        raise Trouble("That isn't a web address.")
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": AGENT}), timeout=60) as r:
            want, got, out = int(r.headers.get("Content-Length") or 0), 0, open(to, "wb") if to else []
            try:
                while True:
                    b = r.read(262144)
                    if not b:
                        break
                    got += len(b)
                    if got > most:
                        raise Trouble("That file is too big.")
                    out.write(b) if to else out.append(b)
            finally:
                if to:
                    out.close()
            if want and got < want:
                raise Trouble("The download broke off.")
            return r.headers.get("Content-Type", "") if to else b"".join(out)
    except urllib.error.HTTPError as e:
        raise Trouble("The podcast's website answered %d." % e.code) from e
    except (OSError, ValueError, http.client.HTTPException) as e:
        raise Trouble("Couldn't reach the podcast's website.") from e


def feed_address(text):
    text = text.strip()
    m = re.search(r"podcasts\.apple\.com/.*?/id(\d+)", text)
    if m:
        found = json.loads(fetch("https://itunes.apple.com/lookup?id=" + m.group(1), 5e6)).get("results") or [{}]
        if not found[0].get("feedUrl"):
            raise Trouble("Apple doesn't say where that podcast's feed is.")
        return found[0]["feedUrl"]
    if re.search(r"open\.spotify\.com/", text):
        raise Trouble("Spotify doesn't share its feeds. Search the podcast's own website for its RSS link.")
    text = re.sub(r"^(?:feed:(?://)?|pcast://|podcast://)(?=https?:)", "", text)
    text = re.sub(r"^(?:feed|pcast|podcast)://", "https://", text)
    return text if "://" in text else "https://" + text


def read_feed(raw, url):
    """{title, by, plot, art, serial, episodes: [{id, title, on, secs, plot, url, ext}]}, newest first."""
    try:
        ch = ET.fromstring(raw).find("channel")
    except ET.ParseError as e:
        raise Trouble("That address isn't a podcast feed.") from e
    if ch is None:
        raise Trouble("That address isn't a podcast feed.")
    get = lambda n, p: n.findtext(p, "", NS) or ""
    art = ch.find("it:image", NS)
    out = {"title": plain(get(ch, "title"), 120) or "Podcast", "by": plain(get(ch, "it:author"), 80),
           "plot": plain(get(ch, "description") or get(ch, "it:summary"), 900),
           "art": (art.get("href") if art is not None else "") or get(ch, "image/url"),
           "serial": get(ch, "it:type").strip().lower() == "serial", "episodes": []}
    for i in ch.findall("item"):
        enc = i.find("enclosure")
        link = enc.get("url", "").strip() if enc is not None else ""
        kind = enc.get("type", "").lower() if enc is not None else ""
        ext = os.path.splitext(urlsplit(link).path)[1].lower()
        if not link or kind.startswith("video") or ext in (".mp4", ".m4v", ".mov", ".pdf"):
            continue
        if ext not in (".mp3", ".m4a", ".aac"):
            ext = ".m4a" if "mp4" in kind or "m4a" in kind else ".mp3"
        try:
            on = int(parsedate_to_datetime(get(i, "pubDate").strip()).timestamp())
        except (TypeError, ValueError, IndexError, OverflowError):
            on = 0
        link = urljoin(url, link)
        out["episodes"].append({
            "id": get(i, "guid").strip() or link, "title": plain(get(i, "title"), 150) or "Episode", "on": max(on, 0),
            "secs": seconds(get(i, "it:duration")), "url": link, "ext": ext,
            "plot": plain(get(i, "it:subtitle") or get(i, "it:summary") or get(i, "description") or get(i, "content:encoded"), 175)})
    out["episodes"].sort(key=lambda e: -e["on"])        # steady: a feed without dates keeps its order
    return out


# ---------------------------------------------------------------- sound files

def run(*cmd):
    try:
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except FileNotFoundError as e:
        raise Trouble("ffmpeg isn't installed on this Mac.") from e
    if r.returncode:
        raise Trouble("ffmpeg couldn't read that file.")
    return r.stdout


def probe(f):
    d = json.loads(run("ffprobe", "-v", "error", "-of", "json", "-show_format", "-show_chapters", "-show_streams", "file:" + f))
    tags = {k.lower(): plain(v) for k, v in d.get("format", {}).get("tags", {}).items()}
    sound = [s for s in d.get("streams", []) if s.get("codec_type") == "audio"]
    if not sound:
        raise Trouble("There is no sound in " + os.path.basename(f))
    return {"secs": float(d["format"].get("duration") or 0), "tags": tags, "codec": sound[0].get("codec_name"),
            "locked": sound[0].get("codec_tag_string") in ("aavd", "drms"),
            "art": any(s.get("codec_type") == "video" for s in d["streams"]),
            "chapters": [(float(c["start_time"]), float(c["end_time"]), plain(c.get("tags", {}).get("title", ""), 120)) for c in d.get("chapters", [])]}


def cover(src, out):
    """600 pixels at most, whatever it was. False if there is none to be had."""
    try:
        run("ffmpeg", "-v", "error", "-y", "-i", "file:" + src, "-map", "0:v:0", "-frames:v", "1", "-vf",
            "scale='min(600,iw)':-2", "-pix_fmt", "yuvj420p", "-q:v", "4", "-update", "1", "file:" + out)
        return os.path.getsize(out) > 0
    except (Trouble, OSError):
        return False


def minutes(secs):
    return max(1, round(secs / 60)) if secs else None


def generic(title):
    """Names that say nothing: "Track 03", "007", "Chapter"."""
    return not title or re.fullmatch(r"(?i)(?:track|part|chapter|section|file)?[\s_-]*\d*", title) is not None


def make_book(files, work, title="", by=""):
    """Turns what was dropped into {title, by, parts: [(file, title, secs)], art}."""
    sound = [f for f in files if f.lower().endswith(SOUND)]
    if not sound:
        raise Trouble("Audible's files are copy-protected and can't be played here." if any(f.lower().endswith(LOCKED) for f in files)
                      else "There are no MP3 or M4B files in that.")
    sound.sort(key=lambda f: numbered(os.path.relpath(f, work)))
    about = [probe(f) for f in sound]
    if any(a["locked"] for a in about):
        raise Trouble("That file is copy-protected and can't be played here.")
    tags = about[0]["tags"]
    stem = os.path.splitext(os.path.basename(sound[0]))[0]
    name = title or tags.get("album") or (tags.get("title") if len(sound) == 1 else "") or re.sub(r"[\s_-]*(?:track|part)?[\s_-]*\d+$", "", stem, flags=re.I) or stem
    name = re.sub(r"\s*\((?:unabridged|abridged)\)\s*$", "", name, flags=re.I)
    by = by or tags.get("album_artist") or tags.get("artist") or ""
    out, parts = os.path.join(work, "out"), []
    os.makedirs(out)
    cuts = []                                                     # (file, about, start, end, title)
    for f, a in zip(sound, about):
        inside = [c for c in a["chapters"] if c[1] - c[0] > 0.5]
        if len(inside) > 1:
            inside[0] = (0.0,) + inside[0][1:]
            cuts += [(f, a, s, e, t) for s, e, t in inside]
        else:
            t = a["tags"].get("title", "") if len(sound) > 1 else ""
            cuts.append((f, a, 0, None, "" if t.lower() == name.lower() else t))
    wide = max(2, len(str(len(cuts))))
    for i, (f, a, start, end, t) in enumerate(cuts, 1):
        ext = {"aac": ".m4a", "alac": ".m4a", "mp3": ".mp3"}.get(a["codec"]) or os.path.splitext(f)[1].lower()
        t = re.sub(r"^\d{1,3}\s*[-–.:]\s*", "", t)
        t = "" if generic(t) and not re.search(r"(?i)[a-z].*\d", t) else t
        to = os.path.join(out, (str(i).zfill(wide) + (" - " + filename(t, 90) if t else "") if len(cuts) > 1 else filename(name)) + ext)
        # the sound itself is copied, never made again; the file's index goes to the front, so it starts at once
        run("ffmpeg", "-v", "error", "-y", *(["-ss", "%.3f" % start] if start else []), "-i", "file:" + f, *(["-t", "%.3f" % (end - start)] if end else []),
            "-map", "0:a:0", "-c", "copy", "-map_metadata", "-1", "-map_chapters", "-1", *(["-movflags", "+faststart"] if ext == ".m4a" else []), "file:" + to)
        parts.append((to, t, (end - start) if end else a["secs"]))
    art = os.path.join(out, "cover.jpg")
    pics = sorted((f for f in files if f.lower().endswith(PICS)), key=lambda f: (not re.search(r"cover|folder", os.path.basename(f), re.I), -os.path.getsize(f)))
    if not any(cover(p, art) for p in pics[:3] + [f for f, a in zip(sound, about) if a["art"]][:1]):
        art = None
    return {"title": plain(name, 150), "by": plain(by, 80), "parts": parts, "art": art}


def unzip(path, into):
    """Only sound and pictures, under names made here, so nothing in a zip can land elsewhere."""
    out, total = [], 0
    try:
        with zipfile.ZipFile(path) as z:
            infos = [i for i in z.infolist() if not i.is_dir() and not os.path.basename(i.filename).startswith(".") and "__MACOSX" not in i.filename
                     and i.filename.lower().endswith(SOUND + PICS + LOCKED)]
            for n, i in enumerate(sorted(infos, key=lambda i: numbered(i.filename))):
                total += i.file_size
                if total > 20e9 or n > 2000:
                    raise Trouble("That zip is too big.")
                base = os.path.basename(i.filename.replace("\\", "/"))
                folder = os.path.join(into, "%05d" % n)
                os.makedirs(folder)
                to = os.path.join(folder, filename(os.path.splitext(base)[0]) + os.path.splitext(base)[1].lower())
                with z.open(i) as a, open(to, "wb") as b:
                    shutil.copyfileobj(a, b, 1 << 20)
                out.append(to)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as e:
        raise Trouble("That zip can't be opened.") from e
    return out


# ---------------------------------------------------------------- what it remembers, and the work

class Listen:
    def __init__(self):
        os.makedirs(os.path.join(DATA, "work"), exist_ok=True)
        self.path = os.path.join(DATA, "listen.json")
        self.state = {"podcasts": [], "books": [], "token": None}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as f:     # a broken file stops here: starting empty would forget what is ours
                self.state.update(json.load(f))
        self.lock, self.bell = threading.RLock(), threading.Event()
        self.board = Board(BOARD, self.state["token"])
        self.board.moved = self.moving
        self.now, self.share, self.away, self.jobs = None, None, None, []        # away: why the board can't be reached
        for f in os.listdir(os.path.join(DATA, "work")):     # left over from a stop half way
            shutil.rmtree(os.path.join(DATA, "work", f), ignore_errors=True)

    def save(self):
        with self.lock:
            text = json.dumps(self.state, ensure_ascii=False, indent=1)
            fd = os.open(self.path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
            os.replace(self.path + ".tmp", self.path)

    def moving(self, done, total):
        self.share = done / total if total else None

    def doing(self, text):
        self.now, self.share = text, None

    # ---- podcasts
    def add(self, link, keep):
        url = feed_address(link)
        with self.lock:
            if any(p["url"] == url for p in self.state["podcasts"]):
                raise Trouble("That podcast is already here.")
        feed = read_feed(fetch(url, 60e6), url)
        if not feed["episodes"]:
            raise Trouble("That feed has no episodes to listen to.")
        with self.lock:
            used, folder, n = {p["folder"].lower() for p in self.state["podcasts"]}, filename(feed["title"], 90), 2
            while folder.lower() in used:
                folder, n = "%s %d" % (filename(feed["title"], 90), n), n + 1
            self.state["podcasts"].append({"id": os.urandom(4).hex(), "url": url, "title": feed["title"], "folder": folder, "keep": keep,
                                           "episodes": {}, "checked": 0, "error": None, "leaving": False})
            self.save()
        self.bell.set()

    def podcast(self, pid):
        for p in self.state["podcasts"]:
            if p["id"] == pid:
                return p
        raise Trouble("That podcast isn't here any more.")

    def change(self, pid, keep=None, remove=False):
        with self.lock:
            p = self.podcast(pid)
            if remove:
                p["leaving"] = True
            else:
                p["keep"] = keep
            p["checked"] = 0
            self.save()
        self.bell.set()

    def update(self, p):
        root = "/Podcasts/" + p["folder"]
        board = self.board
        if p["leaving"]:
            self.doing("Taking off " + p["title"])
            stuck = [g for g, e in list(p["episodes"].items()) if not self.drop(p, g, root + "/" + e["file"])]
            if stuck:
                raise Trouble("Someone is listening to it. It goes when they stop.")
            if p.get("art"):
                board.delete(root + "/cover.jpg")
            board.facts("/Podcasts", lambda t: t.pop(root, None))
            board.reindex("/Podcasts")
            with self.lock:
                self.state["podcasts"].remove(p)
                self.save()
            return
        self.doing("Looking for new episodes of " + p["title"])
        feed = read_feed(fetch(p["url"], 60e6), p["url"])
        want = feed["episodes"][:p["keep"]]
        if not want:
            raise Trouble("The feed has no episodes just now, so nothing was changed.")
        work = os.path.join(DATA, "work", p["id"])
        os.makedirs(work, exist_ok=True)
        changed, failed = False, []
        try:
            if feed["art"] and p.get("art") != feed["art"] or p.get("art") and board.size(root + "/cover.jpg") < 0:
                try:
                    raw, jpg = os.path.join(work, "art"), os.path.join(work, "cover.jpg")
                    fetch(feed["art"], 30e6, raw)
                    if cover(raw, jpg):
                        board.put(jpg, root + "/cover.jpg")
                        p["art"], changed = feed["art"], True
                except Away:
                    raise
                except Trouble:
                    pass                                    # a podcast without its picture is still a podcast
            for n, e in enumerate(want, 1):
                had = p["episodes"].get(e["id"])
                if had and board.size(root + "/" + had["file"]) == had["size"]:
                    had.update({k: e[k] for k in ("title", "plot", "on")})
                    continue
                self.doing("Fetching %s: %s (%d of %d)" % (p["title"], e["title"], n, len(want)))
                f = os.path.join(work, "episode" + e["ext"])
                try:
                    fetch(e["url"], 2e9, f)
                    secs = probe(f)["secs"]                 # also turns away a web page sent in place of the sound
                except Trouble as why:
                    failed.append("%s: %s" % (e["title"], why))
                    continue
                name = (had or {}).get("file") or self.name(p, e)
                self.doing("Copying %s: %s (%d of %d)" % (p["title"], e["title"], n, len(want)))
                # written down first: a copy cut short here is still known to be ours
                with self.lock:
                    p["episodes"][e["id"]] = {"file": name, "size": os.path.getsize(f), "secs": round(secs) or e["secs"],
                                              "title": e["title"], "plot": e["plot"], "on": e["on"]}
                    self.save()
                board.put(f, root + "/" + name)
                os.remove(f)
                changed = True
        finally:
            shutil.rmtree(work, ignore_errors=True)
        if not failed:                                      # old ones go only once every new one is there
            keep = {e["id"] for e in want}
            for g in [g for g in p["episodes"] if g not in keep]:
                changed = self.drop(p, g, root + "/" + p["episodes"][g]["file"]) or changed
        eps = {root + "/" + e["file"]: {k: v for k, v in (("title", e["title"]), ("mins", minutes(e["secs"])), ("plot", e["plot"]), ("added", e["on"])) if v}
               for e in p["episodes"].values()}
        about = {"title": feed["title"], "by": feed["by"], "plot": feed["plot"], "added": max([e["on"] for e in p["episodes"].values()] + [0]),
                 "order": "old" if feed["serial"] else "", "episodes": eps}
        board.facts("/Podcasts", lambda t: t.__setitem__(root, {**{k: v for k, v in t.get(root, {}).items() if k not in about}, **{k: v for k, v in about.items() if v}}))
        if changed:
            board.reindex("/Podcasts")
        p["title"] = feed["title"]
        if failed:
            raise Trouble("Couldn't fetch " + "; ".join(failed[:3]))

    def name(self, p, e):
        day = time.strftime("%Y-%m-%d ", time.gmtime(e["on"])) if e["on"] else ""
        base, used, n = day + filename(e["title"], 100), {x["file"].lower() for x in p["episodes"].values()}, 2
        out = base + e["ext"]
        while out.lower() in used:
            out, n = "%s (%d)%s" % (base, n, e["ext"]), n + 1
        return out

    def drop(self, p, guid, path):
        if not self.board.delete(path):
            return False
        with self.lock:
            p["episodes"].pop(guid, None)
            self.save()
        return True

    # ---- audiobooks
    def book(self, job):
        self.doing("Preparing " + job["name"])
        files = []
        for f in job["files"]:
            files += unzip(f, os.path.join(job["work"], "zip%d" % len(files))) if f.lower().endswith(".zip") else [f]
        b = make_book(files, job["work"], job["title"], job["by"])
        root = "/Audiobooks/" + (filename(b["by"], 80) + "/" if b["by"] else "") + filename(b["title"], 100)
        eps, size = {}, 0
        if b["art"]:
            self.board.put(b["art"], root + "/cover.jpg")
        for n, (f, t, secs) in enumerate(b["parts"], 1):
            self.doing("Copying %s (%d of %d)" % (b["title"], n, len(b["parts"])))
            path = root + "/" + os.path.basename(f)
            self.board.put(f, path)
            size += os.path.getsize(f)
            eps[path] = {k: v for k, v in (("title", t), ("mins", minutes(secs))) if v}
        fact = {"title": b["title"], "by": b["by"], "added": int(time.time()), "episodes": eps}
        self.board.facts("/Audiobooks", lambda t: t.__setitem__(root, {**t.get(root, {}), **{k: v for k, v in fact.items() if v}}))
        self.board.reindex("/Audiobooks")
        with self.lock:
            self.state["books"] = [x for x in self.state["books"] if x["path"] != root]
            self.state["books"].insert(0, {"path": root, "title": b["title"], "by": b["by"], "parts": len(eps), "mins": minutes(sum(p[2] for p in b["parts"])), "size": size})
            self.save()

    # ---- one thing at a time
    def once(self):
        """One round of everything that is due. Returns seconds until the next look."""
        away, self.away = self.away, None
        try:
            for job in [j for j in list(self.jobs) if not j["error"]]:
                try:
                    self.book(job)
                    self.jobs.remove(job)
                    shutil.rmtree(job["work"], ignore_errors=True)
                except Away:
                    shutil.rmtree(os.path.join(job["work"], "out"), ignore_errors=True)
                    for d in os.listdir(job["work"]):
                        if d.startswith("zip"):
                            shutil.rmtree(os.path.join(job["work"], d), ignore_errors=True)
                    raise
                except Trouble as e:
                    job["error"] = str(e)
                    shutil.rmtree(job["work"], ignore_errors=True)
            for p in [p for p in self.state["podcasts"] if time.time() - p["checked"] >= EVERY - 5]:
                try:
                    self.board.size("/Podcasts/backseat.json")            # before an hour's download, is it there?
                    self.update(p)
                    p["error"] = None
                except Away:
                    raise
                except Trouble as e:
                    p["error"] = str(e)
                p["checked"] = time.time()
                self.save()
        except Away as e:
            self.away = str(e)
            if self.away != away:
                print(time.strftime("%d %b %H:%M ") + self.away, file=sys.stderr, flush=True)
            return AWAY
        finally:
            self.doing(None)
        due = [p["checked"] + EVERY - time.time() for p in self.state["podcasts"]]
        return max(5, min(due + [EVERY]))

    def forever(self):
        while True:
            self.bell.clear()
            try:
                wait = self.once()
            except Exception as e:                          # a fault here mustn't end the work for good
                print("fault: %r" % e, file=sys.stderr, flush=True)
                wait = AWAY
            self.bell.wait(wait)

    def view(self):
        with self.lock:
            return {"now": "Waiting for films to finish copying." if self.board.waiting else self.now, "share": self.share, "away": self.away, "board": BOARD,
                    "podcasts": [{"id": p["id"], "title": p["title"], "keep": p["keep"], "error": p["error"], "leaving": p["leaving"], "checked": p["checked"],
                                  "episodes": [{"title": e["title"], "on": e["on"], "mins": minutes(e["secs"])} for e in sorted(p["episodes"].values(), key=lambda e: -e["on"])]}
                                 for p in self.state["podcasts"]],
                    "books": self.state["books"], "jobs": [{"id": j["id"], "name": j["name"], "error": j["error"]} for j in self.jobs]}


class Page(BaseHTTPRequestHandler):
    listen = None

    def log_message(self, *a):
        pass

    def reply(self, code, body, kind="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        for k, v in (("Content-Type", kind + "; charset=utf-8"), ("Content-Length", str(len(body))), ("Cache-Control", "no-store"), ("Connection", "close")):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def mine(self):
        """Only this Mac's own page may ask: not another website open in the same browser."""
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        origin = self.headers.get("Origin")
        return host in ("localhost", "127.0.0.1") and (not origin or origin == "http://" + self.headers["Host"])

    def do_GET(self):
        if not self.mine():
            return self.reply(403, {"error": "no"})
        if self.path == "/":
            with open(os.path.join(HERE, "page.html"), "rb") as f:
                return self.reply(200, f.read(), "text/html")
        if self.path == "/state":
            return self.reply(200, self.listen.view())
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        if not self.mine() or self.headers.get("X-Backseat") != "1":
            return self.reply(403, {"error": "no"})
        me, url = self.listen, urlsplit(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        n = int(self.headers.get("Content-Length") or 0)
        try:
            if url.path == "/file":
                return self.file(q, n)
            d = json.loads(self.rfile.read(min(n, 100000)) or b"{}")
            if url.path == "/add":
                me.add(str(d["url"]), self.count(d))
            elif url.path == "/keep":
                me.change(d["id"], keep=self.count(d))
            elif url.path == "/remove":
                me.change(d["id"], remove=True)
            elif url.path == "/look":
                with me.lock:
                    for p in me.state["podcasts"]:
                        p["checked"] = 0
                me.bell.set()
            elif url.path == "/book":
                work = self.work(d["id"])
                files = sorted(os.path.join(work, f) for f in os.listdir(work))
                me.jobs.append({"id": d["id"], "name": str(d.get("name") or "the book")[:150], "files": files, "work": work, "error": None,
                                "title": plain(str(d.get("title") or ""), 150), "by": plain(str(d.get("by") or ""), 80)})
                me.bell.set()
            elif url.path == "/forget":
                me.jobs[:] = [j for j in me.jobs if j["id"] != d["id"] or not j["error"]]
            elif url.path == "/signin":
                me.state["token"] = me.board.sign_in(str(d["password"]))
                me.save()
                me.bell.set()
            else:
                return self.reply(404, {"error": "not found"})
            self.reply(200, me.view())
        except Trouble as e:
            self.reply(400, {"error": str(e)})
        except (KeyError, ValueError, TypeError, OSError):
            self.reply(400, {"error": "That didn't work. Try again."})

    def count(self, d):
        n = int(d["keep"])
        if not 1 <= n <= MOST:
            raise Trouble("Choose between 1 and %d episodes." % MOST)
        return n

    def work(self, jid):
        if not re.fullmatch(r"[0-9a-f]{8,32}", str(jid)):
            raise ValueError
        return os.path.join(DATA, "work", "book-" + jid)

    def file(self, q, n):
        work, name = self.work(q["id"]), unquote(q["name"]).replace("\\", "/").rsplit("/", 1)[-1]
        stem, ext = os.path.splitext(name)
        ext = ext.lower()
        if ext in LOCKED:
            raise Trouble("Audible's files are copy-protected and can't be played here.")
        if ext not in SOUND + PICS + (".zip",):
            raise Trouble("That needs to be an MP3 zip, MP3 files or an M4B.")
        if any(j["work"] == work for j in self.listen.jobs):
            raise Trouble("That book is already on its way.")
        if shutil.disk_usage(DATA).free < n * 3:
            raise Trouble("There isn't enough room on this Mac to prepare that.")
        os.makedirs(work, exist_ok=True)
        with open(os.path.join(work, filename(stem) + ext), "wb") as f:
            while n > 0:
                b = self.rfile.read(min(n, 1 << 20))
                if not b:
                    raise ValueError
                f.write(b)
                n -= len(b)
        self.reply(200, {})


def main():
    Page.listen = me = Listen()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Page)
    server.daemon_threads = True
    threading.Thread(target=me.forever, daemon=True).start()
    print("Backseat Listen: http://localhost:%d" % server.server_port, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
