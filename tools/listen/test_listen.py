#!/usr/bin/env python3
"""Tests for listen.py: a made-up podcast website and the stand-in board. Needs ffmpeg.

    python3 tools/listen/test_listen.py
"""
import errno, http.server, json, os, re, shutil, subprocess, sys, tempfile, threading, time, unittest, unittest.mock, urllib.request, zipfile
from urllib.parse import quote

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp()
os.environ["BACKSEAT_LISTEN_DATA"] = os.path.join(TMP, "data")
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import listen  # noqa: E402

DAY = 86400


def tone(name, secs, *more):
    f = os.path.join(TMP, name)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=%d" % secs, *more, f], check=True, stdin=subprocess.DEVNULL)
    return f


class Site(http.server.BaseHTTPRequestHandler):
    episodes, broken, hits, kind = [], set(), [], "episodic"

    def log_message(self, *a):
        pass

    def do_GET(self):
        Site.hits.append(self.path)
        if self.path == "/feed":
            items = "".join("<item><title>%s</title><guid>g%d</guid><pubDate>%s</pubDate><itunes:duration>1:05</itunes:duration>"
                            "<description><![CDATA[<p>About <b>%d</b> &amp; more</p>]]></description><enclosure url='/ep%d.mp3?x=1' type='audio/mpeg' length='1'/></item>"
                            % (t, n, time.strftime("%a, %d %b %Y 10:00:00 +0000", time.gmtime(1797000000 + n * DAY)), n, n) for n, t in Site.episodes)
            return self.out(("<?xml version='1.0'?><rss xmlns:itunes='http://www.itunes.com/dtds/podcast-1.0.dtd'><channel><title>Wet: A Show...</title>"
                             "<itunes:author>Puddle &amp; Co</itunes:author><itunes:type>%s</itunes:type><itunes:image href='http://127.0.0.1:%d/art.png'/>%s"
                             "<item><title>A film</title><enclosure url='/v.mp4' type='video/mp4'/></item></channel></rss>" % (Site.kind, self.server.server_port, items)).encode())
        m = re.match(r"/ep(\d+)\.mp3", self.path)
        if m and int(m.group(1)) in Site.broken:
            return self.out(b"<html>come back later</html>")
        if m:
            with open(SOUND, "rb") as f:
                return self.out(f.read() + b"\0" * int(m.group(1)))
        if self.path == "/art.png":
            with open(ART, "rb") as f:
                return self.out(f.read())
        self.send_error(404)

    def out(self, b):
        self.send_response(200)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)


SOUND = tone("s.mp3", 65)
ART = os.path.join(TMP, "art.png")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=1400x1400", "-frames:v", "1", ART], check=True)


class Work(unittest.TestCase):
    def setUp(self):
        shutil.rmtree(listen.DATA, ignore_errors=True)
        card = tempfile.mkdtemp(dir=TMP)
        self.board = subprocess.Popen([sys.executable, os.path.join(HERE, "../appserver/server.py"), "--port", "0", "--titles", "2"], stdout=subprocess.PIPE, text=True)
        for line in self.board.stdout:
            m = re.search(r"(http://[^/]+)/app", line)
            if m:
                break
        self.url = listen.BOARD = m.group(1)
        self.site = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
        threading.Thread(target=self.site.serve_forever, daemon=True).start()
        self.feed = "http://127.0.0.1:%d/feed" % self.site.server_port
        Site.episodes, Site.broken, Site.hits, Site.kind = [(1, "One"), (2, "Two / Half"), (3, "Wait... What?"), (4, "Four")], set(), [], "episodic"
        self.me = listen.Listen()

    def tearDown(self):
        self.board.kill()
        self.board.wait()
        self.board.stdout.close()
        self.site.shutdown()
        self.site.server_close()

    def card(self, root="/Podcasts"):
        try:
            with urllib.request.urlopen(self.url + "/api/index?path=" + root) as r:
                rows = [json.loads(x) for x in r.read().splitlines()[1:]]
        except urllib.error.HTTPError:
            return []
        return sorted(x["p"][len(root) + 1:] for x in rows if x["t"] == "f")

    def facts(self, root="/Podcasts"):
        with urllib.request.urlopen(self.url + "/media?file=" + quote(root + "/backseat.json")) as r:
            return json.loads(r.read())["titles"]

    def again(self):
        for p in self.me.state["podcasts"]:
            p["checked"] = 0
        self.me.once()
        self.assertFalse(self.me.away)
        return self.me.state["podcasts"][0]["error"] if self.me.state["podcasts"] else None

    def test_a_podcast(self):
        self.me.add("feed:" + self.feed, 2)
        self.assertIsNone(self.again())
        d = "Wet - A Show…/"
        four, three = d + "2026-12-15 Four.mp3", d + "2026-12-14 Wait… What.mp3"
        self.assertEqual(self.card(), sorted([four, three, d + "cover.jpg", "backseat.json"]))
        f = self.facts()["/Podcasts/" + d[:-1]]
        self.assertEqual((f["title"], f["by"], len(f["episodes"]), "order" in f), ("Wet: A Show...", "Puddle & Co", 2, False))
        self.assertEqual(f["episodes"]["/Podcasts/" + three], {"title": "Wait... What?", "mins": 1, "plot": "About 3 & more", "added": 1797000000 // DAY * DAY + 3 * DAY + 36000})
        # nothing new: nothing is fetched twice
        Site.hits.clear()
        self.assertIsNone(self.again())
        self.assertEqual(Site.hits, ["/feed"])
        # a new one comes, the oldest goes, and a file someone else put there stays
        self.me.board.put(SOUND, "/Podcasts/" + d + "mine.mp3")
        Site.episodes.append((5, "Five"))
        self.assertIsNone(self.again())
        self.assertEqual(self.card(), sorted([four, d + "2026-12-16 Five.mp3", d + "cover.jpg", d + "mine.mp3", "backseat.json"]))
        # more, then fewer
        pid = self.me.state["podcasts"][0]["id"]
        self.me.change(pid, keep=4)
        self.again()
        self.assertEqual(len(self.card()), 7)
        self.me.change(pid, keep=1)
        self.again()
        self.assertEqual(self.card(), sorted([d + "2026-12-16 Five.mp3", d + "cover.jpg", d + "mine.mp3", "backseat.json"]))
        # remembered after a restart, and taken off when asked, all but what isn't ours
        self.me = listen.Listen()
        self.me.change(pid, remove=True)
        self.again()
        self.assertEqual((self.card(), self.facts(), self.me.state["podcasts"]), (["Wet - A Show…/mine.mp3", "backseat.json"], {}, []))

    def test_trouble_never_empties_the_card(self):
        self.me.add(self.feed, 2)
        self.again()
        before = self.card()
        Site.episodes.append((5, "Five"))
        Site.broken = {5}
        self.assertIn("Five", self.again())
        self.assertEqual(self.card(), before)
        keep, Site.episodes = Site.episodes, []
        self.assertIn("no episodes", self.again())
        self.assertEqual(self.card(), before)
        Site.episodes, Site.broken = keep, set()
        self.assertIsNone(self.again())
        self.assertEqual(len(self.card()), len(before))
        # a different card: everything comes back
        for f in before:
            self.me.board.delete("/Podcasts/" + f)
        self.assertIsNone(self.again())
        self.assertEqual(len(self.card()), 4)
        # the board is off: it waits, and says so
        self.board.kill()
        self.board.wait()
        self.me.state["podcasts"][0]["checked"] = 0
        self.assertEqual((self.me.once(), "Connection refused" in self.me.view()["away"], self.me.state["podcasts"][0]["checked"]), (listen.AWAY, True, 0))

    def test_a_copy_that_breaks_off_carries_on(self):
        real, calls = self.me.board.send, []

        def flaky(local, folder, name, total, offset):
            calls.append(offset)
            if len(calls) == 1:                    # the first half arrives, then the line drops
                with open(local, "rb") as f:
                    half = f.read(total // 2)
                body = b'--x\r\nContent-Disposition: form-data; name="file"; filename="' + name.encode() + b'"\r\n\r\n' + half + b"\r\n--x--\r\n"
                self.me.board.ask("POST", "/upload?" + listen.urlencode({"dir": folder, "total": total, "offset": 0}), body, {"Content-Type": "multipart/form-data; boundary=x"})
                raise listen.Away("gone")
            return real(local, folder, name, total, offset)
        self.me.board.send = flaky
        self.me.board.put(SOUND, "/Podcasts/X/a.mp3")
        self.assertEqual(calls, [0, os.path.getsize(SOUND) // 2])
        with open(SOUND, "rb") as f:
            self.assertEqual(self.me.board.read("/Podcasts/X/a.mp3"), f.read())

    def test_films_go_first(self):
        real, films, looks = listen.filming, [], (listen.LOOK, listen.QUIET)
        fake = os.path.join(TMP, "upload.py")
        with open(fake, "w") as f:
            f.write("import time; time.sleep(3)")
        big = os.path.join(TMP, "big.mp3")
        with open(big, "wb") as f:
            f.write(os.urandom(3 << 20))
        sends, send = [], self.me.board.send

        def watched(local, folder, name, total, offset):
            sends.append((offset, bool(films) and films[0].poll() is None))
            return send(local, folder, name, total, offset)

        def moved(done, total):                    # a film starts part way through
            if not films and done > total // 3:
                films.append(subprocess.Popen([sys.executable, fake]))
                until = time.time() + 5
                while not real() and time.time() < until:
                    time.sleep(0.05)
                time.sleep(0.1)
        try:
            self.assertFalse(real())
            listen.LOOK, listen.QUIET = 0.05, 0.5
            self.me.board.send, self.me.board.moved = watched, moved
            t = threading.Thread(target=self.me.board.put, args=(big, "/Podcasts/X/big.mp3"))
            t.start()
            time.sleep(2.5)
            self.assertEqual(self.me.view()["now"], "Waiting for films to finish copying.")
            t.join(20)
            self.assertFalse(t.is_alive())
        finally:
            listen.LOOK, listen.QUIET = looks
            for f in films:
                f.wait()
        self.assertEqual((len(sends), sends[0], sends[1][1]), (2, (0, False), False))    # stopped, and went on after the film
        with open(big, "rb") as f:
            self.assertEqual(self.me.board.read("/Podcasts/X/big.mp3"), f.read())

    def test_a_mac_that_blocks_it_says_where_to_look(self):
        for system, err, hint in (("darwin", OSError(errno.EHOSTUNREACH, "No route to host"), True), ("darwin", OSError(errno.EHOSTDOWN, "Host is down"), False),
                                  ("linux", OSError(errno.EHOSTUNREACH, "No route to host"), False), ("darwin", TimeoutError("timed out"), False)):
            with unittest.mock.patch.object(sys, "platform", system):
                say = listen.unanswered(err)
            self.assertEqual(("Local Network" in say, (err.strerror or "timed out") in say), (hint, True), say)

    def test_serial(self):
        Site.kind = "serial"
        self.me.add(self.feed, 3)
        self.again()
        self.assertEqual([f["order"] for f in self.facts().values()], ["old"])

    def drop(self, files, title="", by=""):
        work = os.path.join(listen.DATA, "work", "book-" + os.urandom(4).hex())
        os.makedirs(work)
        self.me.jobs.append({"id": "aa", "name": "it", "files": [shutil.copy(f, work) for f in files], "work": work, "error": None, "title": title, "by": by})
        self.me.once()
        return self.me.jobs[0]["error"] if self.me.jobs else None

    def test_one_long_m4b(self):
        notes = os.path.join(TMP, "n.txt")
        with open(notes, "w") as f:
            f.write(";FFMETADATA1\ntitle=The Hut (Unabridged)\nartist=Jo: Bell\n" + "".join("[CHAPTER]\nTIMEBASE=1/1\nSTART=%d\nEND=%d\ntitle=%s\n" % x for x in ((0, 20, "Opening Credits"), (20, 70, "Chapter 1"), (70, 90, "003"))))
        book = tone("b.m4b", 90, "-i", notes, "-i", ART, "-map", "0:a", "-map", "2:v", "-c:v", "mjpeg", "-disposition:v", "attached_pic", "-map_metadata", "1", "-map_chapters", "1", "-f", "mp4")
        self.assertIsNone(self.drop([book]))
        d = "Jo - Bell/The Hut/"
        self.assertEqual(self.card("/Audiobooks"), sorted([d + "01 - Opening Credits.m4a", d + "02 - Chapter 1.m4a", d + "03.m4a", d + "cover.jpg", "backseat.json"]))
        f = self.facts("/Audiobooks")["/Audiobooks/" + d[:-1]]
        self.assertEqual((f["title"], f["by"], [e.get("title") for e in f["episodes"].values()]), ("The Hut", "Jo: Bell", ["Opening Credits", "Chapter 1", None]))
        part = os.path.join(TMP, "p.m4a")
        with open(part, "wb") as out:
            out.write(self.me.board.read("/Audiobooks/" + d + "02 - Chapter 1.m4a"))
        self.assertAlmostEqual(listen.probe(part)["secs"], 50, delta=0.2)
        with open(part, "rb") as f:
            self.assertLess(f.read().index(b"moov"), 100)          # the table comes first, so it starts at once

    def test_a_zip_of_mp3s(self):
        z = os.path.join(TMP, "book.zip")
        with zipfile.ZipFile(z, "w") as f:
            for n in (10, 2, 1):
                f.write(tone("t.mp3", 5, "-metadata", "title=Track %d" % n, "-metadata", "album=Kea Days", "-metadata", "artist=Mo"), "Kea Days/Kea Days - Track %d.mp3" % n)
            f.write(ART, "Kea Days/cover.png")
            f.write(ART, "../../evil.png")
            f.writestr("__MACOSX/Kea Days/._x.mp3", "junk")
            f.writestr("Kea Days/readme.txt", "hi")
        self.assertIsNone(self.drop([z]))
        self.assertEqual(self.card("/Audiobooks"), sorted(["Mo/Kea Days/%s" % x for x in ("01 - Track 1.mp3", "02 - Track 2.mp3", "03 - Track 10.mp3", "cover.jpg")] + ["backseat.json"]))
        self.assertFalse(os.path.exists(os.path.join(TMP, "evil.png")))
        self.assertEqual(os.listdir(os.path.join(listen.DATA, "work")), [])

    def test_what_cant_be_used(self):
        junk = os.path.join(TMP, "x.aax")
        open(junk, "wb").close()
        self.assertIn("copy-protected", self.drop([junk]))
        self.me.jobs.clear()
        bad = os.path.join(TMP, "x.zip")
        with open(bad, "wb") as f:
            f.write(b"no")
        self.assertIn("zip", self.drop([bad]))
        for url, why in ((self.feed.replace("feed", "art.png"), "isn't a podcast"), ("file:///etc/passwd", "web address"), ("https://open.spotify.com/show/1", "Spotify")):
            with self.assertRaisesRegex(listen.Trouble, why):
                self.me.add(url, 3)

    def test_the_page(self):
        listen.Page.listen = self.me
        s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), listen.Page)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        at = "http://127.0.0.1:%d" % s.server_port

        def ask(path, body=None, **head):
            try:
                with urllib.request.urlopen(urllib.request.Request(at + path, body, {k.replace("_", "-"): v for k, v in head.items()})) as r:
                    return r.status, r.read()
            except urllib.error.HTTPError as e:
                return e.code, e.read()
        self.assertIn(b"Podcasts and audiobooks", ask("/")[1])
        add = json.dumps({"url": self.feed, "keep": 1}).encode()
        self.assertEqual(ask("/add", add)[0], 403)
        self.assertEqual(ask("/add", add, X_Backseat="1", Origin="http://evil.example")[0], 403)
        self.assertEqual(ask("/state", Host="evil.example")[0], 403)
        self.assertEqual(ask("/add", add, X_Backseat="1")[0], 200)
        self.assertEqual(ask("/add", add, X_Backseat="1")[0], 400)
        self.assertEqual(ask("/keep", json.dumps({"id": self.me.state["podcasts"][0]["id"], "keep": 0}).encode(), X_Backseat="1")[0], 400)
        self.assertEqual(ask("/file?id=../../x&name=a.mp3", b"x", X_Backseat="1")[0], 400)
        with open(SOUND, "rb") as f:
            self.assertEqual(ask("/file?id=0123456789abcdef&name=..%2F..%2FA%20Tale.mp3", f.read(), X_Backseat="1")[0], 200)
        self.assertEqual(ask("/book", json.dumps({"id": "0123456789abcdef", "name": "A Tale"}).encode(), X_Backseat="1")[0], 200)
        self.me.once()
        self.assertEqual(self.card("/Audiobooks"), ["A Tale/A Tale.mp3", "backseat.json"])
        self.assertNotIn(b"token", ask("/state")[1])
        s.shutdown()
        s.server_close()


if __name__ == "__main__":
    try:
        unittest.main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
