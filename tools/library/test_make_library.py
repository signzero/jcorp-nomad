#!/usr/bin/env python3
"""python3 tools/library/test_make_library.py   (needs ffmpeg; makes its own tiny films in a temp folder)"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import make_library as ml  # noqa: E402


def ff(*a):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *a], check=True)


class Ratings(unittest.TestCase):
    def test_marks(self):
        for said, want in {
            "G": "G", "NZ:G": "G", "PG": "PG", "Rated PG for mild peril": "PG", "PG-13": "M", "Rated PG-13": "M", "US:PG-13": "M",
            "US:Rated R": "M", "R": "M", "NC-17": "M", "TV-Y": "G", "TV-Y7": "PG", "TV-G": "G", "TV-PG": "PG", "TV-14": "M", "TV-MA": "M",
            "NZ:M": "M", "NZ:R16": "M", "nz/RP13": "M", "NZ:R 16": "M", "AU:MA15+": "M", "Australia:MA 15+": "M", "au/PG": "PG", "AU:C": "G",
            "gb/U": "G", "UK:12A": "M", "United Kingdom:15": "M", "GB:18": "M", "U": "G", "tv-pg": "PG",
            "US:PG / NZ:M": "M", "NZ:G / US:PG": "G", "US:G / AU:PG": "PG",
            # never guessed
            "": None, None: None, "NR": None, "Not Rated": None, "Unrated": None, "Approved": None, "DE:6": None, "Germany:12": None,
            "FR:U": None, "C": None, "P": None, "E": None, "0+": None, "6": None, "US:Banana": None, "CA:PG": None, "X": None,
        }.items():
            self.assertEqual(ml.rating_of(said), want, said)

    def test_names(self):
        self.assertEqual(ml.split_year("Up (2009)"), ("Up", 2009))
        self.assertEqual(ml.split_year("2042"), ("2042", None))
        self.assertEqual(ml.split_year("Up.2009.1080p.BluRay.x264"), ("Up", 2009))
        self.assertEqual(ml.split_year("2042 (1998)"), ("2042", 1998))
        for n, want in {"Show S01E02 x": (1, 2), "show.s1e12": (1, 12), "Show 1x02": (1, 2), "Show 1920x1080": None, "Show": None}.items():
            self.assertEqual(ml.episode_no(n), want, n)
        self.assertEqual(ml.plain("Caf\u00e9 & T\u014dtara's"), ml.plain("cafe and Totaras"))


class Whole(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        t = cls.tmp.name
        cls.clip, cls.jpg = t + "/clip.mp4", t + "/pic.jpg"
        ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=5:d=130", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", cls.clip)
        ff("-f", "lavfi", "-i", "testsrc2=s=2000x3000", "-vf", "noise=alls=30", "-frames:v", "1", "-q:v", "2", cls.jpg)
        ff("-f", "lavfi", "-i", "testsrc2=s=1000x1500", "-frames:v", "1", t + "/pic.png")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def put(self, path, data=None, copy=None):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if copy:
            data = open(copy, "rb").read()
        elif isinstance(data, str):
            data = data.encode()
        with open(path, "wb") as f:
            f.write(data or b"")

    def setUp(self):
        self.d = tempfile.mkdtemp(dir=self.tmp.name)
        nas, card = self.d + "/media", self.d + "/CAR"
        self.nas, self.card = nas, card
        film = "50% %d Off #2 & Baker's K\u0101 (2011)"
        self.film = film
        f = nas + "/movies/" + film
        self.put(f + "/" + film + ".mkv")
        self.put(f + "/" + film + ".nfo", "<?xml version='1.0'?>\n<movie><title>50% Off &amp; More</title><year>2011</year><plot>Ham & eggs\n are off.</plot>"
                 "<mpaa>US:PG-13 / NZ:PG</mpaa><genre>Comedy</genre><genre>Family / Drama</genre><runtime>99</runtime></movie>\nhttps://example.invalid/x")
        self.put(f + "/poster.jpg", copy=self.jpg)
        self.put(f + "/fanart.jpg", copy=self.jpg)
        self.put(nas + "/movies/Odd Mark (2001)/Odd.Mark.2001.1080p.mkv")
        self.put(nas + "/movies/Odd Mark (2001)/movie.nfo", "<movie><title>Odd Mark</title><mpaa>Not Rated</mpaa></movie>")
        self.put(nas + "/movies/Odd Mark (2001)/folder.png", copy=self.tmp.name + "/pic.png")
        for n in ("A", "B"):
            self.put(nas + "/movies/" + n + "/Twice (2000).mkv")
        show = nas + "/tv/Kerer\u016b Post (2024)"
        self.put(show + "/tvshow.nfo", "<tvshow><title>Kerer\u016b Post</title><plot>Birds.</plot><mpaa>TV-Y7</mpaa><premiered>2024-02-03</premiered></tvshow>")
        self.put(show + "/poster.jpg", copy=self.jpg)
        self.put(show + "/Season 01/KP - S01E01E02 - Long Name WEBDL.mkv")
        self.put(show + "/Season 01/KP - S01E01E02 - Long Name WEBDL.nfo",
                 "<episodedetails><title>First</title><plot>One.</plot></episodedetails><episodedetails><title>Second</title></episodedetails>")
        self.put(show + "/Season 01/KP - S01E01E02 - Long Name WEBDL-thumb.jpg", copy=self.jpg)
        for p in ("Movies/%s/%s.mp4" % (film, film), "Movies/Odd Mark (2001).mp4", "Movies/Twice (2000).mp4", "Movies/Home Made.mp4",
                  "Shows/Kerer\u016b Post/Season 1/Kerer\u016b Post S01E01 First.mp4", "Shows/Kerer\u016b Post/Season 1/Kerer\u016b Post S01E03.mp4"):
            self.put(card + "/" + p, copy=self.clip)
        self.put(card + "/Movies/._Odd Mark (2001).mp4", "junk")

    def run_it(self, *a, env=None, code=0):
        r = subprocess.run([sys.executable, HERE + "/make_library.py", *a, self.card, self.nas], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           env=dict(os.environ, **(env or {})))
        out = r.stdout.decode()
        self.assertEqual(r.returncode, code, out)
        return out

    def titles(self, bucket):
        return json.load(open("%s/%s/backseat.json" % (self.card, bucket), encoding="utf-8"))["titles"]

    def snapshot(self, d):
        return {os.path.join(a, f): os.stat(os.path.join(a, f)).st_mtime_ns for a, _, fs in os.walk(d) for f in fs}

    def test_all(self):
        nas, card = self.snapshot(self.nas), self.snapshot(self.card)
        self.run_it("--dry-run")
        self.assertEqual(self.snapshot(self.card), card)
        out = self.run_it("--stills")
        self.assertEqual(self.snapshot(self.nas), nas, "the originals were touched")
        m, key = self.titles("Movies"), "/Movies/%s/%s.mp4" % (self.film, self.film)
        self.assertEqual({k: v for k, v in m[key].items() if k != "added"},
                         {"title": "50% Off & More", "year": 2011, "mins": 2, "rating": "PG", "genres": ["Comedy", "Family", "Drama"], "plot": "Ham & eggs are off."})
        self.assertNotIn("rating", m["/Movies/Odd Mark (2001).mp4"])
        self.assertIn('Odd Mark (2001)   (the original says "Not Rated")', out)
        self.assertIn("Twice (2000)   (2 originals match)", out)
        self.assertEqual(len(m), 4)
        s = self.titles("Shows")["/Shows/Kerer\u016b Post"]
        self.assertEqual((s["rating"], s["year"], s["plot"]), ("PG", 2024, "Birds."))
        self.assertEqual(s["episodes"]["/Shows/Kerer\u016b Post/Season 1/Kerer\u016b Post S01E01 First.mp4"], {"title": "First / Second", "mins": 2, "plot": "One."})
        base = self.card + key[:-4]
        ep = self.card + "/Shows/Kerer\u016b Post/Season 1/Kerer\u016b Post S01E0"
        for p, size, most in ((base + ".jpg", "400,600", 60000), (base + ".wide.jpg", "1280,720", 130000), (ep + "1 First.jpg", "400,225", 20000),
                              (ep + "3.jpg", "400,225", 20000), (self.card + "/Movies/Odd Mark (2001).jpg", "400,600", 60000)):
            got = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "-f", "jpeg_pipe", "-i", "pipe:0"],
                                 input=open(p, "rb").read(), stdout=subprocess.PIPE).stdout.decode().strip()
            self.assertEqual(got, size, p)
            self.assertLess(os.path.getsize(p), most, p)
            self.assertIn(b"\xff\xc0", open(p, "rb").read(), "baseline, not progressive")

        # corrections win, other hand-written things and pictures stay, and a second run changes nothing
        path = self.card + "/overrides.json"
        o = json.load(open(path, encoding="utf-8"))
        self.assertEqual(o["Odd Mark (2001)"], {"rating": ""})
        o["Odd Mark (2001)"]["rating"] = "G"
        o[self.film] = {"title": "Mine", "plot": None}
        o["Typo"] = {"rating": "G"}
        json.dump(o, open(path, "w", encoding="utf-8"))
        self.put(base + ".jpg", "my own picture")
        out = self.run_it()
        m = self.titles("Movies")
        self.assertEqual(m["/Movies/Odd Mark (2001).mp4"]["rating"], "G")
        self.assertEqual((m[key]["title"], m[key].get("plot")), ("Mine", None))
        self.assertEqual(open(base + ".jpg", "rb").read(), b"my own picture")
        self.assertIn("typo", out)
        before = self.snapshot(self.card)
        self.assertIn("Made: 0 pictures", self.run_it())
        self.assertEqual(self.snapshot(self.card), before)
        self.assertEqual([f for f in before if os.path.basename(f).startswith(".") and not f.endswith("._Odd Mark (2001).mp4")], [])
        o["Odd Mark (2001)"]["rating"] = "R16"
        json.dump(o, open(path, "w", encoding="utf-8"))
        self.assertIn("must be G, PG or M", self.run_it(code=1))
        self.put(path, "{ oops")
        self.assertIn("not valid JSON", self.run_it(code=1))
        self.assertEqual(open(path).read(), "{ oops")

    def test_tmdb(self):
        asked, jpg = [], open(self.jpg, "rb").read()

        class Fake(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                u = urllib.parse.urlsplit(self.path)
                q = dict(urllib.parse.parse_qsl(u.query))
                asked.append((u.path, q))
                body = {"/search/movie": {"results": [{"id": 5, "title": q.get("query"), "release_date": "2001-05-05"}, {"id": 6, "title": "Odd Mark Two", "release_date": "2001-01-01"}]},
                        "/movie/5": {"id": 5, "title": "Odd Mark", "overview": "From the web.", "genres": [{"name": "Drama"}], "release_date": "2001-05-05", "backdrop_path": "/b.jpg",
                                     "release_dates": {"results": [{"iso_3166_1": "DE", "release_dates": [{"certification": "0"}]},
                                                                   {"iso_3166_1": "NZ", "release_dates": [{"certification": ""}, {"certification": "R13"}]}]}}}.get(u.path)
                data = jpg if u.path.startswith("/pics") else json.dumps(body or {"results": []}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        at = "http://127.0.0.1:%d" % srv.server_port
        out = self.run_it("--tmdb", env={"TMDB_API_KEY": "secretkey", "TMDB_API_URL": at, "TMDB_IMAGE_URL": at + "/pics", "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"})
        srv.shutdown()
        m = self.titles("Movies")["/Movies/Odd Mark (2001).mp4"]
        self.assertEqual((m["rating"], m["plot"], m["genres"]), ("M", "From the web.", ["Drama"]))
        self.assertTrue(os.path.getsize(self.card + "/Movies/Odd Mark (2001).wide.jpg"))
        self.assertNotIn("secretkey", out)
        self.assertEqual(self.titles("Movies")["/Movies/%s/%s.mp4" % (self.film, self.film)]["rating"], "PG", "the .nfo comes first")
        for path, q in asked:
            self.assertLessEqual(set(q), {"query", "year", "first_air_date_year", "api_key", "append_to_response"}, path)
        self.assertIn("needs TMDB_API_KEY", self.run_it("--tmdb", env={"TMDB_API_KEY": ""}, code=1))


if __name__ == "__main__":
    unittest.main(warnings="ignore")
