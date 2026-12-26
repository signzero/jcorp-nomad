#!/usr/bin/env python3
"""Fill in a Backseat card's extras: names, stories, ratings, lengths and pictures.

  make_library.py CARD SOURCE [SOURCE...]        e.g. make_library.py /Volumes/CAR /Volumes/media
  make_library.py --dry-run CARD SOURCE          only say what would happen

CARD is the prepared card: the folder holding Movies and Shows with the .mp4 files already in it.
SOURCE is where the originals live, Plex, Radarr and Sonarr style: movies/Name (Year)/..., and
tv/Show/Season 01/... with their .nfo files and pictures. It is only ever read.

Written to the card:
  Movies/backseat.json, Shows/backseat.json   facts for the app
  X.jpg, X.wide.jpg beside each film          poster 400x600, wide picture 1280x720
  poster.jpg, wide.jpg in each show, X.jpg beside each episode (400x225)

RATINGS decide what children can see, so they are never guessed. A title whose rating is missing
or unknown gets none (only grown-ups see it) and is added to overrides.json on the card with
"rating": "" for you to fill in: G, PG or M. Whatever you write in overrides.json always wins:

  { "Up (2009)": {"rating": "G"}, "Some Show": {"rating": "PG", "title": "A Nicer Name"} }

null there removes a fact. Then run this again; it is safe to run as often as you like. Pictures
already on the card are kept (--redo-pictures makes them again).

--tmdb asks themoviedb.org for whatever is still missing. It needs TMDB_API_KEY in the
environment, is off by default, and sends titles and years, nothing else about you.
Needs Python 3.8 or later and ffmpeg; no other packages.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

VIDEO = (".mkv", ".mp4", ".m4v", ".avi", ".mov", ".ts", ".m2ts", ".mpg", ".mpeg", ".wmv", ".webm")
IMAGE = (".jpg", ".jpeg", ".png", ".webp", ".tbn")
# what: width, height, about how many bytes
SIZES = {"poster": (400, 600, 40000), "wide": (1280, 720, 100000), "still": (400, 225, 15000)}
FACTS = ("title", "year", "mins", "rating", "genres", "plot", "added")
TMDB = os.environ.get("TMDB_API_URL", "https://api.themoviedb.org/3")
TMDB_PICS = os.environ.get("TMDB_IMAGE_URL", "https://image.tmdb.org/t/p")

# ---------------------------------------------------------------- ratings
COUNTRY = {"nz": "nz", "new zealand": "nz", "au": "au", "australia": "au", "us": "us", "usa": "us",
           "united states": "us", "united states of america": "us", "gb": "uk", "uk": "uk", "united kingdom": "uk"}
RATINGS = {
    "nz": {"G": "G", "PG": "PG", "M": "M", "R": "M", "13": "M", "16": "M", "18": "M", "R13": "M", "R15": "M", "R16": "M",
           "R18": "M", "RP13": "M", "RP16": "M", "RP18": "M"},
    "au": {"G": "G", "P": "G", "C": "G", "PG": "PG", "M": "M", "MA": "M", "MA15+": "M", "MA15": "M", "AV15+": "M",
           "R": "M", "R18+": "M", "R18": "M", "X18+": "M"},
    "uk": {"U": "G", "UC": "G", "PG": "PG", "12": "M", "12A": "M", "15": "M", "18": "M", "R18": "M"},
    # TV-Y7 is for sevens and up, so it isn't put in the little kids' level
    "us": {"G": "G", "PG": "PG", "PG-13": "M", "R": "M", "NC-17": "M", "TV-Y": "G", "TV-G": "G", "TV-Y7": "PG",
           "TV-Y7-FV": "PG", "TV-PG": "PG", "TV-14": "M", "TV-MA": "M"},
}
# With no country given: only marks that mean the same wherever they are used.
RATINGS[""] = {k: v for c in ("us", "uk", "au", "nz") for k, v in RATINGS[c].items() if k not in ("P", "C", "13", "16")}
STRICT = {"G": 0, "PG": 1, "M": 2}


def rating_of(text):
    """'NZ:M', 'Rated PG-13 for language', 'gb/U', 'US:PG / Australia:PG' -> G, PG, M or None.
    New Zealand's own rating is used when there is one, otherwise the strictest of those known."""
    known = {}
    for part in re.split(r"\s+/\s+|\s*[|,]\s*", (text or "").strip()):
        m = re.match(r"^([A-Za-z][A-Za-z ]+?)\s*[:/]\s*(.+)$", part)
        country = ""
        if m:
            country, part = COUNTRY.get(m.group(1).lower(), "?"), m.group(2)
        mark = re.sub(r"\s+for\b.*$", "", re.sub(r"^rated\s+", "", part.strip(), flags=re.I), flags=re.I).upper()
        mark = re.sub(r"^(R|RP|MA|AV|X)[\s-]+(\d)", r"\1\2", re.sub(r"\s+\+", "+", mark))
        mark = re.sub(r"^(TV)[\s_]+", "TV-", re.sub(r"^PG\s?13$", "PG-13", mark))
        value = RATINGS.get(country, {}).get(mark)
        if value:
            known.setdefault(country, []).append(value)
    if "nz" in known:
        return max(known["nz"], key=STRICT.get)
    every = [v for vs in known.values() for v in vs]
    return max(every, key=STRICT.get) if every else None


# ---------------------------------------------------------------- names
def nfc(s):
    return unicodedata.normalize("NFC", s)


def plain(s):
    """For comparing names: no accents, punctuation or case, & as and."""
    s = unicodedata.normalize("NFKD", s).lower().replace("&", " and ").replace("\u2019", "'").replace("'", "")
    return " ".join(re.findall(r"\w+", "".join(c for c in s if not unicodedata.combining(c)).replace("_", " ")))


def split_year(name):
    """'Up (2009)' -> ('Up', 2009); 'Up.2009.1080p.BluRay' -> ('Up', 2009); '2042' -> ('2042', None)"""
    m = re.match(r"^(.+?)\s*[\(\[]((?:19|20)\d\d)[\)\]]", name)
    if not m and " " not in name:
        name = re.sub(r"[._]+", " ", name).strip()
        m = re.match(r"^(.+?)\s((?:19|20)\d\d)(?=\s|$)", name)
    return (m.group(1).strip(), int(m.group(2))) if m else (name.strip(), None)


def episode_no(name):
    """(season, episode) from S01E02, 1x02; None if it says neither"""
    m = re.search(r"(?<![a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})", name, re.I) or re.search(r"(?<![a-z0-9])(\d{1,2})x(\d{2,3})(?!\d)", name, re.I)
    return (int(m.group(1)), int(m.group(2))) if m else None


def season_no(folder):
    m = re.match(r"^(?:season|series|s)[ ._-]*(\d{1,2})$", folder.strip(), re.I)
    return int(m.group(1)) if m else 0 if folder.strip().lower() == "specials" else None


def stem(p):
    return os.path.splitext(os.path.basename(p))[0]


def listing(folder):
    """(files, folders) without hidden ones and without the usual side folders"""
    files, dirs = [], []
    try:
        with os.scandir(folder) as it:
            for e in sorted(it, key=lambda e: e.name.lower()):
                if e.name.startswith((".", "@", "#recycle")):
                    continue
                (dirs if e.is_dir() else files).append(e.path)
    except OSError as e:
        warn("could not read %s (%s)" % (folder, e.strerror))
    return files, dirs


def warn(text):
    print("warning: " + text, file=sys.stderr)


# ---------------------------------------------------------------- the originals
EXTRAS = re.compile(r"^(extras?|samples?|trailers?|featurettes|behind the scenes|deleted scenes|interviews|shorts|scenes|other|subs?|subtitles)$", re.I)


class Source:
    """Films and shows found on the NAS. Nothing here writes."""

    def __init__(self, roots, movie_dirs, show_dirs):
        self.films, self.shows = [], []
        for root in roots:
            for kind, folder in self.sort_out(root):
                (movie_dirs if kind == "m" else show_dirs).append(folder)
        for d in movie_dirs:
            self.scan_films(d)
        for d in show_dirs:
            for folder in listing(d)[1]:
                self.shows.append({"dir": folder, "name": os.path.basename(folder)})

    @staticmethod
    def kind(folder):
        name = os.path.basename(folder.rstrip("/")).lower()
        if re.search(r"movie|film", name):
            return "m"
        if re.search(r"\btv\b|show|series|episodes", name) and season_no(name) is None:
            return "s"
        return None

    def sort_out(self, root):
        k = self.kind(root)
        if k:
            return [(k, root)]
        found = [(self.kind(d), d) for d in listing(root)[1]]
        found = [x for x in found if x[0]]
        if found:
            return found
        for d in listing(root)[1][:30]:        # neither name helps: look for seasons
            files, dirs = listing(d)
            if any(season_no(os.path.basename(x)) is not None for x in dirs) or any(f.lower().endswith("tvshow.nfo") for f in files) \
                    or any(episode_no(os.path.basename(f)) for f in files):
                return [("s", root)]
        return [("m", root)]

    def scan_films(self, folder, depth=0):
        files, dirs = listing(folder)
        videos = [f for f in files if f.lower().endswith(VIDEO) and not re.search(r"(^|[-. ])(sample|trailer)$", stem(f), re.I)]
        for v in videos:
            self.films.append({"video": v, "files": files, "alone": len(videos) == 1 and depth > 0})
        if depth < 3:
            for d in dirs:
                if not EXTRAS.match(os.path.basename(d)):
                    self.scan_films(d, depth + 1)

    def film(self, card_name):
        """The original of a film on the card: the same file name, else the same folder name,
        else the same title and year. Two different candidates are no match."""
        title, year = split_year(card_name)
        tests = (lambda f: plain(stem(f["video"])) == plain(card_name),
                 lambda f: f["alone"] and plain(os.path.basename(os.path.dirname(f["video"]))) == plain(card_name),
                 lambda f: any(plain(t) == plain(title) and y == year and y for t, y in
                               (split_year(stem(f["video"])), split_year(os.path.basename(os.path.dirname(f["video"]))) if f["alone"] else ("", None))))
        for test in tests:
            hits = [f for f in self.films if test(f)]
            if len(hits) == 1:
                return hits[0], None
            if hits:
                return None, "%d originals match" % len(hits)
        return None, "no original found"

    def show(self, card_name):
        title, year = split_year(card_name)
        for test in (lambda s: plain(s["name"]) == plain(card_name),
                     lambda s: plain(split_year(s["name"])[0]) == plain(title) and (not year or split_year(s["name"])[1] in (year, None))):
            hits = [s for s in self.shows if test(s)]
            if len(hits) == 1:
                return self.fill_show(hits[0]), None
            if hits:
                return None, "%d originals match" % len(hits)
        return None, "no original found"

    def fill_show(self, show):
        if "eps" in show:
            return show
        show["files"], dirs = listing(show["dir"])
        show["eps"], show["byname"] = {}, {}
        for d in [None] + [d for d in dirs if season_no(os.path.basename(d)) is not None or not EXTRAS.match(os.path.basename(d))]:
            files, sub = listing(d) if d else (show["files"], [])
            for m in sub:                                    # old Kodi keeps stills in metadata/
                if os.path.basename(m).lower() == "metadata":
                    files = files + listing(m)[0]
            for v in (f for f in files if f.lower().endswith(VIDEO)):
                ep = {"video": v, "files": files}
                no = episode_no(os.path.basename(v))
                show["byname"][plain(stem(v))] = ep
                if no:
                    show["eps"].setdefault(no, ep)
        return show


def picture_in(files, video, names, tails):
    """The first picture that exists: <video>-poster.jpg and the like, then poster.jpg"""
    have = {}
    for f in files:
        base, ext = os.path.splitext(os.path.basename(f))
        if ext.lower() in IMAGE:
            have.setdefault(nfc(base).lower(), f)
    want = ([nfc(stem(video)).lower() + t for t in tails] if video else []) + list(names)
    return next((have[w] for w in want if w in have), None)


# ---------------------------------------------------------------- .nfo files
def read_nfo(path, root):
    """The facts in a Kodi, Jellyfin, Radarr or Sonarr .nfo. Some hold several <episodedetails>,
    some end in a web address, some have a bare &: all of those are read. Returns a list."""
    try:
        with open(path, "rb") as f:
            raw = f.read(2 << 20)
    except OSError:
        return []
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            pass
    out = []
    for block in re.findall(r"<%s[\s>].*?</%s>" % (root, root), text, re.S | re.I):
        try:
            x = ET.fromstring(block)
        except ET.ParseError:
            try:
                x = ET.fromstring(re.sub(r"&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)", "&amp;", block))
            except ET.ParseError:
                warn("could not read %s" % path)
                continue

        def one(*tags):
            for t in tags:
                v = " ".join((x.findtext(t) or "").split())
                if v:
                    return v
            return None
        facts = {"title": one("title"), "plot": one("plot", "outline")}
        m = re.match(r"\d{4}", one("year", "premiered", "releasedate", "aired") or "")
        if m and int(m.group()) > 1880:
            facts["year"] = int(m.group())
        said = one("mpaa", "certification", "customrating")
        facts["rating"], facts["said"] = rating_of(said), said
        facts["genres"] = list(dict.fromkeys(g.strip() for e in x.findall("genre") for g in re.split(r"[/,|]", e.text or "") if g.strip()))[:4]
        m = re.match(r"\d+", one("runtime") or "")
        if m and 0 < int(m.group()) < 1000:
            facts["mins"] = int(m.group())
        out.append({k: v for k, v in facts.items() if v})
    return out


def nfo_near(files, video, names, root):
    have = {nfc(os.path.basename(f)).lower(): f for f in files if f.lower().endswith(".nfo")}
    for name in ([nfc(stem(video)).lower() + ".nfo"] if video else []) + list(names):
        if name in have:
            got = read_nfo(have[name], root)
            if got:
                return got
    return []


# ---------------------------------------------------------------- ffmpeg
def length_mins(video):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "file:" + video],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    try:
        return max(1, round(float(r.stdout.decode().split()[0]) / 60))
    except (ValueError, IndexError):
        return None


def make_picture(data, out, what, video=None):
    """A plain (not progressive) sRGB JPEG filling the size, about as big as asked. The picture
    goes in through a pipe, because ffmpeg reads a % in a file name as a pattern."""
    w, h, goal = SIZES[what]
    tmp = os.path.join(os.path.dirname(out), ".backseat-picture.jpg")
    src = ["-i", "pipe:0"]
    if video:
        src = ["-ss", str(max(1, (length_mins(video) or 1) * 60 // 5)), "-i", "file:" + video]
    vf = "scale=%d:%d:force_original_aspect_ratio=increase:flags=lanczos:out_color_matrix=bt601:out_range=full,format=yuvj444p,crop=%d:%d,setsar=1,format=yuvj420p" % (w, h, w, h)
    try:
        for q in (3, 5, 7, 10, 14, 20):
            r = subprocess.run(["ffmpeg", "-v", "error", "-y"] + src + ["-map", "0:v:0", "-map_metadata", "-1", "-vf", vf, "-frames:v", "1",
                               "-c:v", "mjpeg", "-huffman", "optimal", "-q:v", str(q), "-f", "mjpeg", tmp],
                               input=data or b"", stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            if r.returncode or not os.path.exists(tmp) or not os.path.getsize(tmp):
                return False
            if os.path.getsize(tmp) <= goal * 1.25:
                break
        os.replace(tmp, out)
        return True
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ---------------------------------------------------------------- themoviedb.org
class Tmdb:
    def __init__(self, key):
        self.key, self.stopped, self.cache = key, False, {}

    def get(self, path, **q):
        if self.stopped:
            return None
        head = {"Accept": "application/json"}
        if self.key.startswith("eyJ"):
            head["Authorization"] = "Bearer " + self.key
        else:
            q["api_key"] = self.key
        url = TMDB + path + "?" + urllib.parse.urlencode(q)
        for attempt in range(3):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers=head), timeout=20) as r:
                    return json.load(r)
            except urllib.error.HTTPError as e:
                if e.code == 429 and attempt < 2:
                    time.sleep(min(30, int(e.headers.get("Retry-After") or 2)))
                    continue
                if e.code == 401:
                    warn("themoviedb.org refused TMDB_API_KEY; carrying on without it")
                    self.stopped = True
                return None
            except (OSError, ValueError):
                if attempt == 2:
                    warn("themoviedb.org can't be reached; carrying on without it")
                    self.stopped = True
                time.sleep(1)
        return None

    def picture(self, path, size):
        if not path or self.stopped:
            return None
        try:
            with urllib.request.urlopen("%s/%s%s" % (TMDB_PICS, size, path), timeout=30) as r:
                return r.read(20 << 20)
        except OSError:
            return None

    def find(self, kind, title, year):
        """Facts for a film or show, only when the title is the same and so is the year."""
        k = (kind, plain(title), year)
        if k in self.cache:
            return self.cache[k]
        self.cache[k] = None
        q = {"query": title}
        if year:
            q["year" if kind == "movie" else "first_air_date_year"] = year
        date, name = ("release_date", "title") if kind == "movie" else ("first_air_date", "name")
        hits = [r for r in (self.get("/search/" + kind, **q) or {}).get("results", [])
                if plain(title) in (plain(r.get(name) or ""), plain(r.get("original_" + name) or ""))
                and (not year or (r.get(date) or "").startswith(str(year)))]
        if len(hits) != 1:
            return None
        extra = "release_dates" if kind == "movie" else "content_ratings"
        d = self.get("/%s/%d" % (kind, hits[0]["id"]), append_to_response=extra)
        if not d:
            return None
        marks = []
        for r in (d.get(extra) or {}).get("results", []):
            c = r.get("iso_3166_1", "")
            if COUNTRY.get(c.lower()):
                for m in [r.get("rating")] + [x.get("certification") for x in r.get("release_dates", [])]:
                    if m:
                        marks.append("%s:%s" % (c, m))
        facts = {"title": d.get(name), "plot": d.get("overview"), "genres": [g["name"] for g in d.get("genres", [])][:4],
                 "rating": rating_of(" / ".join(marks)), "said": " / ".join(marks)}
        if (d.get(date) or "")[:4].isdigit():
            facts["year"] = int(d[date][:4])
        self.cache[k] = {"id": d["id"], "facts": {k2: v for k2, v in facts.items() if v},
                         "poster": d.get("poster_path"), "wide": d.get("backdrop_path")}
        return self.cache[k]

    def season(self, show, number):
        k = ("season", show, number)
        if k not in self.cache:
            d = self.get("/tv/%d/season/%d" % (show, number)) or {}
            self.cache[k] = {e["episode_number"]: e for e in d.get("episodes", [])}
        return self.cache[k]


# ---------------------------------------------------------------- the card
def load_json(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            got = json.load(f)
    except FileNotFoundError:
        return {}
    except ValueError as e:
        sys.exit("error: %s is not valid JSON (%s). Nothing was written; fix it and run this again." % (path, e))
    if not isinstance(got, dict):
        sys.exit("error: %s should be a { ... } list of titles. Nothing was written." % path)
    return got


def save_json(path, data, indent=None):
    text = json.dumps(data, ensure_ascii=False, indent=indent, separators=None if indent else (",", ":")) + "\n"
    try:
        with open(path, encoding="utf-8") as f:
            if f.read() == text:
                return False
    except (OSError, ValueError):
        pass
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".part")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    return True


def card_videos(folder):
    out, (files, dirs) = [], listing(folder)
    out += [f for f in files if f.lower().endswith((".mp4", ".m4v"))]
    for d in dirs:
        out += card_videos(d)
    return out


class Maker:
    def __init__(self, opts):
        self.o = opts
        self.card = os.path.abspath(opts.card)
        self.source = Source([os.path.abspath(s) for s in opts.sources], [os.path.abspath(d) for d in opts.movies],
                             [os.path.abspath(d) for d in opts.shows])
        self.tmdb = None
        if opts.tmdb:
            key = os.environ.get("TMDB_API_KEY", "").strip()
            if not key:
                sys.exit("error: --tmdb needs TMDB_API_KEY in the environment")
            self.tmdb = Tmdb(key)
        self.over_path = opts.overrides or os.path.join(self.card, "overrides.json")
        self.overrides = load_json(self.over_path)
        self.over = {}
        for k, v in self.overrides.items():
            if isinstance(v, dict):
                self.over[nfc(k).strip("/").lower()] = v
                if v.get("rating") not in (None, "", "G", "PG", "M"):
                    sys.exit('error: %s: the rating of "%s" must be G, PG or M. Nothing was written.' % (self.over_path, k))
        self.used_over = set()
        self.pics, self.failed, self.unrated, self.lost, self.no_poster = 0, [], [], [], []
        self.counts = {"films": 0, "shows": 0, "episodes": 0}

    def key(self, path):
        # the names a phone gets back from the board are the composed kind (one letter, not letter + mark)
        return nfc(path[len(self.card):].replace(os.sep, "/"))

    def picture(self, out, what, found=None, web=None, video=None):
        """found: a file on the NAS, web: a function that downloads one, video: take a frame"""
        if os.path.exists(out) and os.path.getsize(out) and not self.o.redo_pictures:
            return True
        if not (found or web or video):
            return False
        self.o.verbose and print("  picture %s" % self.key(out))
        if self.o.dry_run:
            self.pics += 1
            return True
        data = None
        if found:
            try:
                with open(found, "rb") as f:
                    data = f.read()
            except OSError:
                warn("could not read %s" % found)
        elif web:
            data = web()
        if (data or video) and make_picture(data, out, what, None if data else video):
            self.pics += 1
            return True
        if data or video:
            self.failed.append(self.key(out))
        return False

    def override(self, facts, *names):
        for n in names:
            n = nfc(n).strip("/").lower()
            if n in self.over:
                self.used_over.add(n)
                for k, v in self.over[n].items():
                    if v is None:
                        facts.pop(k, None)
                    elif v != "" and k != "episodes":
                        facts[k] = v
        return facts

    def finish(self, facts, key, name, said, video):
        self.override(facts, key, name)
        facts.setdefault("added", int(os.path.getmtime(video)))
        if facts.get("rating") not in STRICT:
            facts.pop("rating", None)
            self.unrated.append((name, said))
        return {k: facts[k] for k in FACTS + ("episodes",) if facts.get(k)}

    def old(self, bucket):
        if self.o.fresh:
            return {}
        path = os.path.join(self.card, bucket, "backseat.json")
        try:
            with open(path, encoding="utf-8") as f:
                got = json.load(f)["titles"]
            return {nfc(k): v for k, v in got.items() if isinstance(v, dict)}
        except FileNotFoundError:
            return {}
        except (ValueError, KeyError, TypeError, AttributeError, OSError):
            warn("%s could not be read and will be made again" % path)
            return {}

    def films(self):
        old, out = self.old("Movies"), {}
        for v in card_videos(os.path.join(self.card, "Movies")):
            self.counts["films"] += 1
            key, name, base = self.key(v), nfc(stem(v)), os.path.splitext(v)[0]
            self.o.verbose and print(key)
            src, why = self.source.film(name)
            files, original = (src["files"], src["video"]) if src else ([], None)
            alone = ("movie.nfo",) if src and src["alone"] else ()
            nfo = (nfo_near(files, original, alone, "movie") or [{}])[0] if src else {}
            title, year = split_year(name)
            said = nfo.pop("said", None)
            facts = dict({"title": title, "year": year}, **{k: x for k, x in old.get(key, {}).items() if x})
            facts.update(nfo)
            facts["mins"] = old.get(key, {}).get("mins") or length_mins(v) or nfo.get("mins")
            pics = {}
            if src:
                near = src["alone"]
                pics["poster"] = picture_in(files, original, ("poster", "folder", "cover", "movie") if near else (), ("-poster", ""))
                pics["wide"] = picture_in(files, original, ("fanart", "backdrop", "background", "fanart1", "landscape") if near else (),
                                          ("-fanart", "-backdrop", "-background", "-landscape"))
            else:
                self.lost.append((name, why))
            web = None
            need = [w for w, p in (("poster", base + ".jpg"), ("wide", base + ".wide.jpg")) if not pics.get(w) and not os.path.exists(p)]
            if self.tmdb and (need or not all(facts.get(k) for k in ("rating", "plot", "genres", "year"))):
                web = self.tmdb.find("movie", facts["title"], facts.get("year"))
                if web:
                    said = said or web["facts"].get("said")
                    for k, x in web["facts"].items():
                        if k != "said" and not facts.get(k):
                            facts[k] = x
            for what, out_path, size in (("poster", base + ".jpg", "w780"), ("wide", base + ".wide.jpg", "w1280")):
                get = (lambda p=web[what], s=size: self.tmdb.picture(p, s)) if web and web[what] else None
                if not self.picture(out_path, what, pics.get(what), get) and what == "poster":
                    self.no_poster.append(name)
            out[key] = self.finish(facts, key, name, said, v)
        return out

    def shows(self):
        old, out = self.old("Shows"), {}
        for folder in listing(os.path.join(self.card, "Shows"))[1]:
            videos = card_videos(folder)
            if not videos:
                continue
            self.counts["shows"] += 1
            key, name = self.key(folder), nfc(os.path.basename(folder))
            self.o.verbose and print(key)
            was = old.get(key, {})
            src, why = self.source.show(name)
            files = src["files"] if src else []
            nfo = (nfo_near(files, None, ("tvshow.nfo",), "tvshow") or [{}])[0]
            nfo.pop("mins", None)
            said = nfo.pop("said", None)
            title, year = split_year(name)
            facts = dict({"title": title, "year": year}, **{k: x for k, x in was.items() if x and k != "episodes"})
            facts.update(nfo)
            if not src:
                self.lost.append((name, why))
            pics = {"poster": picture_in(files, None, ("poster", "folder", "cover", "show", "season01-poster", "season-all-poster"), ()),
                    "wide": picture_in(files, None, ("fanart", "backdrop", "background", "fanart1", "landscape"), ())}
            posters = [os.path.join(folder, n + ".jpg") for n in ("poster", "folder", os.path.basename(folder))]
            have_poster = any(os.path.exists(p) for p in posters) and not self.o.redo_pictures
            wide = os.path.join(folder, "wide.jpg")
            old_eps = {nfc(k): x for k, x in (was.get("episodes") or {}).items() if isinstance(x, dict)}
            web = None
            if self.tmdb:
                web = self.tmdb.find("tv", facts["title"], facts.get("year"))
                if web:
                    said = said or web["facts"].get("said")
                    for k, x in web["facts"].items():
                        if k != "said" and not facts.get(k):
                            facts[k] = x
            if not have_poster:
                get = (lambda: self.tmdb.picture(web["poster"], "w780")) if web and web["poster"] else None
                if not self.picture(posters[0], "poster", pics["poster"], get):
                    self.no_poster.append(name)
            self.picture(wide, "wide", pics["wide"], (lambda: self.tmdb.picture(web["wide"], "w1280")) if web and web["wide"] else None)

            eps, mine = {}, {}
            for n in (key, name):
                for k, x in (self.over.get(nfc(n).strip("/").lower(), {}).get("episodes") or {}).items():
                    mine[nfc(k).lower()] = x
            for v in videos:
                self.counts["episodes"] += 1
                ep_key, base = self.key(v), os.path.splitext(v)[0]
                no = episode_no(os.path.basename(v))
                ep = (src["byname"].get(plain(stem(v))) or (src["eps"].get(no) if no else None)) if src else None
                got = [e for e in (nfo_near(ep["files"], ep["video"], (), "episodedetails") if ep else [])]
                f = dict(old_eps.get(ep_key, {}))
                if got:
                    f["title"] = " / ".join(e["title"] for e in got if e.get("title")) or f.get("title")
                    f["plot"] = got[0].get("plot") or f.get("plot")
                f["mins"] = f.get("mins") or length_mins(v) or (got[0].get("mins") if got else None)
                still = picture_in(ep["files"], ep["video"], (), ("-thumb", "-still", "")) if ep else None
                on_web = None
                if web and no and not (f.get("title") and f.get("plot") and (still or os.path.exists(base + ".jpg"))):
                    on_web = self.tmdb.season(web["id"], no[0]).get(no[1])
                if on_web:
                    f["title"], f["plot"] = f.get("title") or on_web.get("name"), f.get("plot") or on_web.get("overview")
                get = (lambda p=on_web["still_path"]: self.tmdb.picture(p, "w500")) if on_web and on_web.get("still_path") else None
                self.picture(base + ".jpg", "still", still, get, v if self.o.stills and not still and not get else None)
                for k, x in (mine.get(ep_key.lower()) or mine.get(nfc(stem(v)).lower()) or {}).items():
                    f[k] = x
                f = {k: f[k] for k in ("title", "mins", "plot") if f.get(k)}
                if f:
                    eps[ep_key] = f
            facts["episodes"] = eps
            out[key] = self.finish(facts, key, name, said, videos[0])
        return out

    def run(self):
        done = []
        for bucket, work in (("Movies", self.films), ("Shows", self.shows)):
            folder = os.path.join(self.card, bucket)
            if not os.path.isdir(folder):
                continue
            titles = work()
            if not self.o.dry_run and save_json(os.path.join(folder, "backseat.json"), {"v": 1, "titles": titles}):
                done.append(bucket + "/backseat.json")
        asked = [n for n, _ in self.unrated if nfc(n).lower() not in self.over]
        if asked and not self.o.dry_run:
            for n in asked:
                self.overrides[n] = {"rating": ""}
            save_json(self.over_path, self.overrides, indent=2)
        self.summary(done)

    def summary(self, done):
        c = self.counts
        print("\n%s%d films, %d shows (%d episodes) on the card" % ("DRY RUN, nothing written. " if self.o.dry_run else "", c["films"], c["shows"], c["episodes"]))
        print("%s: %d pictures%s" % ("Would make" if self.o.dry_run else "Made", self.pics, "".join(", " + d for d in done)))

        def block(head, lines):
            if lines:
                print("\n" + head)
                for l in lines:
                    print("  " + l)
        block("NO RATING, so only grown-ups will see these. Fill in G, PG or M in %s and run this again:" % self.over_path,
              ["%s%s" % (n, '   (the original says "%s")' % s if s else "") for n, s in self.unrated])
        block("No original found for these, so only what the card says is used:", ["%s   (%s)" % x for x in self.lost])
        block("No poster (the app draws a card with the name on it):", self.no_poster)
        block("Pictures that could not be made:", self.failed)
        block("In overrides.json but not on the card (a spelling mistake?):", sorted(set(self.over) - self.used_over))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("card", help="the prepared card folder, holding Movies and Shows")
    ap.add_argument("sources", nargs="*", help="folders with the originals; movies and tv folders inside are found by name")
    ap.add_argument("--movies", action="append", default=[], metavar="DIR", help="a folder of films, whatever it is called")
    ap.add_argument("--shows", action="append", default=[], metavar="DIR", help="a folder of shows, whatever it is called")
    ap.add_argument("--dry-run", action="store_true", help="say what would be done, write nothing")
    ap.add_argument("--stills", action="store_true", help="take a frame from the video for episodes that have no picture")
    ap.add_argument("--redo-pictures", action="store_true", help="make every picture again, also ones already on the card")
    ap.add_argument("--fresh", action="store_true", help="forget the facts already on the card (overrides.json still counts)")
    ap.add_argument("--overrides", metavar="FILE", help="your own corrections (default: overrides.json on the card)")
    ap.add_argument("--tmdb", action="store_true", help="look up what is missing on themoviedb.org (needs TMDB_API_KEY)")
    ap.add_argument("-v", "--verbose", action="store_true", help="name every title and picture")
    o = ap.parse_args()
    if not os.path.isdir(os.path.join(o.card, "Movies")) and not os.path.isdir(os.path.join(o.card, "Shows")):
        sys.exit("error: %s has no Movies or Shows folder, is it the card?" % o.card)
    card = os.path.realpath(o.card)
    for s in o.sources + o.movies + o.shows:
        if not os.path.isdir(s):
            sys.exit("error: %s is not there. Is the NAS connected?" % s)
        if os.path.commonpath([card, os.path.realpath(s)]) in (card, os.path.realpath(s)):
            sys.exit("error: the card and the originals must be different places (%s)" % s)
    if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        sys.exit("error: ffmpeg is not installed")
    Maker(o).run()


if __name__ == "__main__":
    main()
