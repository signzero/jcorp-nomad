"""A made-up library for the stand-in board. Every title, name and picture is invented.

build(count, bare, clips) -> Library, holding files (path -> Blob) in a FAT-like order.
Many titles share the same bytes, so 300 films cost one clip of memory.
"""
import json
import os
import random
import unicodedata
from urllib.parse import quote

FILMS = [
    # folder name, title, year, rating, genres, mins, oddities
    ("Salt Road (2021)", "Salt Road", 2021, "PG", ["Adventure"], 104, ""),
    ("Low Orbit (2024)", "Low Orbit", 2024, "PG", ["Sci-fi", "Family"], 101, "subs"),
    ("Tin Robot Summer (2023)", "Tin Robot Summer", 2023, "G", ["Family"], 88, "plain vtt"),
    ("Night Ferry (2019)", "Night Ferry", 2019, "M", ["Mystery"], 96, ""),
    ("Bath Time Pirates (2022)", "Bath Time Pirates", 2022, "G", ["Family", "Animation"], 62, ""),
    ("The Baker's Dozen (2018)", "The Baker's Dozen", 2018, "PG", ["Comedy"], 97, "plain srt"),
    ("110% Effort (2015)", "110% Effort", 2015, "PG", ["Comedy", "Sport"], 93, ""),
    ("Agent #9 (2016)", "Agent #9", 2016, "M", ["Action"], 112, ""),
    ("Salt & Vinegar (2020)", "Salt & Vinegar", 2020, "PG", ["Comedy", "Romance"], 99, ""),
    ("T\u014dtara (2017)", "T\u014dtara", 2017, "G", ["Family", "Nature"], 71, ""),
    ("The Last Kiosk", "The Last Kiosk", None, "PG", ["Comedy"], 99, "loose"),
    ("2042 (1998)", "2042", 1998, "M", ["Sci-fi"], 124, ""),
    ("Paper Moons (2018)", "Paper Moons", 2018, "PG", ["Drama"], 111, "loose nopic"),
    ("What If... Everyone Hums (2021)", "What If... Everyone Hums?", 2021, "PG", ["Musical"], 95, ""),
    ("Gravel (2022)", "Gravel", 2022, None, ["Comedy"], 93, ""),
    ("The Biscuit Heist (2020)", "The Biscuit Heist", 2020, "G", ["Comedy", "Family"], 78, "plain"),
    ("Caf\u00e9 Zo\u00eb (2014)", "Caf\u00e9 Zo\u00eb", 2014, "PG", ["Romance"], 102, "nfd"),
    ("50% Off #2 & More; Cheap+Cheerful [Uncut] (2011)", "50% Off #2 & More; Cheap+Cheerful", 2011, "M", ["Comedy"], 90, "nopic"),
    ("Southerly (2020)", "Southerly", 2020, "M", ["Drama"], 118, "nofacts nopic"),
    ("The Extraordinarily Long and Winding Journey of Bartholomew Pip and His Reluctant Goat (2013)",
     "The Extraordinarily Long and Winding Journey of Bartholomew Pip and His Reluctant Goat", 2013, "G", ["Adventure", "Family"], 109, ""),
    ("Fast Rain (2024)", "Fast Rain", 2024, "M", ["Action"], 107, "heavy"),
]

SHOWS = [
    # folder, title, year, rating, genres, episode names, layout
    ("Kerer\u016b Post", "Kerer\u016b Post", 2024, "G", ["Family", "Animation"],
     ["First Letter", "Too Many Berries", "The Wrong Tree", "Windy Day", "Parcel for Ruru", "Holiday Round"], "season", (6,)),
    ("Harbour Heights", "Harbour Heights", 2024, "PG", ["Comedy"],
     ["Quorum", "The Lift", "Bins", "Rooftop", "Proxy Vote", "Water Pressure", "New Tenant", "The Lift, Again", "Parking"], "season0", (5, 4)),
    ("Moa Hunters Club", "Moa Hunters Club", 2023, "G", ["Family"],
     ["The Footprint", "Feather", "Camp", "The Cave", "Big Bird", "Tracks", "Proof", "Home Time"], "x", (4, 4)),
    ("Signal Hill (2021)", "Signal Hill", 2021, "M", ["Sci-fi"], ["Carrier", "Noise Floor", "Echo", "Dish Nine"], "flat", (4,)),
    ("Nana's 100% Real Kitchen", "Nana's 100% Real Kitchen", 2019, None, ["Food"],
     ["Scones", "Salt & Fire", "Soup #3", "Pav"], "bare-episode nopic", (4,)),
    ("The Long Paddock", "The Long Paddock", 2022, "PG", ["Drama"],
     ["Gate", "Dust", "The Ford", "Strays", "Rain Radar", "Home Block"], "dash specials", (6,)),
]

ADJ = ("Quiet Crooked Second Borrowed Paper Midnight Lucky Northern Hollow Painted Runaway Golden "
       "Secret Wooden Electric Faraway Tiny Broken Winter Salty").split()
NOUN = ("Lighthouse Caravan Orchard Compass Tramline Harbour Kettle Postcard Bridge Marble Lantern "
        "Umbrella Station Piano Glacier Tractor Island Balloon Ladder Whistle Quarry Submarine").split()
PLOTS = ["Two cousins borrow something they should have asked for, and spend a long weekend giving it back.",
         "The new neighbour has a boat, a parrot and no explanation for either.",
         "One summer job, three secrets and a van that only turns left.",
         "Nobody in town remembers building the thing in the park, but it has started to hum."]
GENRES = ["Family", "Adventure", "Comedy", "Drama", "Animation", "Mystery", "Sci-fi", "Action"]


class Blob:
    __slots__ = ("data", "path", "size")

    def __init__(self, data=None, path=None):
        self.data, self.path = data, path
        self.size = len(data) if data is not None else os.path.getsize(path)

    def read(self, start, length):
        if self.data is not None:
            return self.data[start:start + length]
        with open(self.path, "rb") as f:
            f.seek(start)
            return f.read(length)


class Library:
    def __init__(self):
        self.files = {}          # path -> Blob
        self.tree = {}           # folder -> [(name, is_dir)]
        self.keys = {"film": [], "show": []}

    def add(self, path, blob):
        self.files[path] = blob
        folder, name = path.rsplit("/", 1)
        self._folder(folder)
        self.tree[folder].append((name, False))

    def _folder(self, folder):
        if folder in self.tree:
            return
        self.tree[folder] = []
        if "/" in folder[1:]:
            up, name = folder.rsplit("/", 1)
            self._folder(up)
            self.tree[up].append((name, True))

    def finish(self, rnd):
        for folder in self.tree:             # a card lists names in the order they were written
            rnd.shuffle(self.tree[folder])


def build(count, bare, clips, seed=7, sound=False):
    rnd = random.Random(seed)
    lib = Library()
    for bucket in ("/Movies", "/Shows"):
        lib._folder(bucket)
    films, shows = _pick(count, rnd)
    facts = {"/Movies": {}, "/Shows": {}}
    posters, wides, stills = clips["poster"], clips["wide"], clips["still"]

    for i, (folder, title, year, rating, genres, mins, odd) in enumerate(films):
        odd = odd.split()
        name = unicodedata.normalize("NFD", folder) if "nfd" in odd else folder
        base = "/Movies/" + name if "loose" in odd else "/Movies/%s/%s" % (name, name)
        _video(lib, base, clips["heavy" if "heavy" in odd else "film"],
               hls="plain" not in odd, subs="subs" in odd)
        if "vtt" in odd:
            lib.add(base + ".en.vtt", Blob(clips["vtt"]))
        if "srt" in odd:
            lib.add(base + ".srt", Blob(clips["srt"]))
        if "nopic" not in odd:
            lib.add(base + ".jpg", Blob(posters.get(title) or clips["blank_poster"][i % len(clips["blank_poster"])]))
            if i % 3 != 2:
                lib.add(base + ".wide.jpg", Blob(wides[i % len(wides)]))
        key = base + ".mp4"
        lib.keys["film"].append(key)
        if "nofacts" not in odd:
            facts["/Movies"][key] = _drop_empty({
                "title": title, "year": year, "mins": mins, "rating": rating, "genres": genres,
                "plot": PLOTS[i % len(PLOTS)], "added": 1790000000 + (i * 7919) % 8000000})

    for i, (folder, title, year, rating, genres, names, layout, seasons) in enumerate(shows):
        root, layout, eps, n = "/Shows/" + folder, layout.split(), {}, 0
        if "nopic" not in layout:
            pic = Blob(posters.get(title) or clips["blank_poster"][(i + 3) % len(clips["blank_poster"])])
            lib.add("%s/%s" % (root, ("poster.jpg", "folder.jpg", folder + ".jpg")[i % 3]), pic)
            if i % 2 == 0:
                lib.add(root + "/wide.jpg", Blob(wides[(i + 2) % len(wides)]))
        for s, size in enumerate(seasons, 1):
            for e in range(1, size + 1):
                ep = names[n % len(names)]
                if "season" in layout:
                    p = "Season %d/%s S%02dE%02d %s" % (s, title, s, e, ep)
                elif "season0" in layout:
                    p = "Season %02d/%s - S%02dE%02d - %s" % (s, title, s, e, ep)
                elif "x" in layout:
                    p = "Season %d/%s %dx%02d %s" % (s, title, s, e, ep)
                elif "flat" in layout:
                    p = "%s S%02dE%02d %s" % (title, s, e, ep)
                elif "dash" in layout:
                    p = "S%02d/%s.S%02dE%02d.%s" % (s, title.replace(" ", "."), s, e, ep.replace(" ", "."))
                else:
                    p = "Season %d/Episode %d" % (s, e)
                base = root + "/" + p
                # every season starts with a short one, so the next-episode card is quick to reach
                _video(lib, base, clips["short" if e == 1 else "episode"], hls=n % 5 != 4, subs=False)
                if (n + i) % 4 != 3 and "nopic" not in layout:
                    lib.add(base + ".jpg", Blob(stills[(n + i) % len(stills)]))
                eps[base + ".mp4"] = {"title": ep, "mins": 11 + (i * 11) % 40, "plot": PLOTS[(n + 1) % len(PLOTS)]}
                n += 1
        if "specials" in layout:
            base = root + "/Specials/%s S00E01 Behind the Gate" % title
            _video(lib, base, clips["episode"], hls=True, subs=False)
            eps[base + ".mp4"] = {"title": "Behind the Gate", "mins": 9}
        lib.keys["show"].append(root)
        facts["/Shows"][root] = _drop_empty({
            "title": title, "year": year, "rating": rating, "genres": genres,
            "plot": PLOTS[(i + 2) % len(PLOTS)], "added": 1790000000 + (i * 104729) % 8000000, "episodes": eps})

    if sound:
        _sound(lib, clips, facts)

    if not bare:
        for bucket, titles in facts.items():
            lib.add(bucket + "/backseat.json",
                    Blob(json.dumps({"v": 1, "titles": titles}, ensure_ascii=False, separators=(",", ":")).encode()))
    lib.finish(rnd)
    return lib


def _sound(lib, clips, facts):
    """Audiobooks and podcasts in the shapes people have them in."""
    mp3, m4b, square = Blob(path=clips["mp3"]), Blob(path=clips["m4b"]), [Blob(b) for b in clips["square"]]
    book = "/Audiobooks/Ngaio Birch/The Lantern Keeper"
    eps = {}
    for i, t in enumerate(["Opening", "The Lamp Goes Out", "Aunt Moana's Map", "Low Tide", "The Second Key", "Home"], 1):
        p = "%s/%02d - %s.mp3" % (book, i, t)
        lib.add(p, mp3)
        eps[p] = {"title": t, "mins": 2}
    lib.add(book + "/cover.jpg", square[0])
    facts["/Audiobooks"] = {book: {"title": "The Lantern Keeper", "by": "Ngaio Birch", "rating": "G", "added": 1797000000, "episodes": eps,
                                   "plot": "The lighthouse has gone dark, and only Pip knows why."}}
    for d in (1, 2):                                    # nothing known about this one
        for i in range(1, 4):
            lib.add("/Audiobooks/Goat on a Boat/CD %d/Track %02d.mp3" % (d, i), mp3)
    lib.add("/Audiobooks/Sam Rook/Midnight Tramline.m4b", m4b)
    pod = "/Podcasts/Why Is It Wet"
    eps = {}
    for i, (day, t) in enumerate([("2026-12-04", "Rain"), ("2026-12-11", "Rivers"), ("2026-12-18", "Frogs & Other Swimmers"), ("2026-12-25", "Snow Day")]):
        p = "%s/%s %s.mp3" % (pod, day, t)
        lib.add(p, mp3)
        eps[p] = {"title": t + "?", "mins": 2, "plot": "A question from a listener, and a wet answer."}
    lib.add(pod + "/cover.jpg", square[1])
    facts["/Podcasts"] = {pod: {"title": "Why Is It Wet?", "by": "Puddle Radio", "rating": "G", "episodes": eps}}


def _pick(count, rnd):
    count = max(1, count)
    n_show = max(1, round(count * 0.3)) if count > 1 else 0
    films, shows = list(FILMS[:count - n_show]), list(SHOWS[:n_show])
    used = {f[1] for f in films}
    while len(films) < count - n_show:
        t = _name(rnd, used)
        year = rnd.randint(1968, 2025)
        films.append(("%s (%d)" % (t, year), t, year, rnd.choice(["G", "PG", "PG", "M", "M", None]),
                      rnd.sample(GENRES, 2), rnd.randint(62, 170), rnd.choice(["", "", "", "", "loose", "nopic", "plain"])))
    while len(shows) < n_show:
        t = _name(rnd, used)
        shows.append((t, t, rnd.randint(1990, 2025), rnd.choice(["G", "PG", "M"]), rnd.sample(GENRES, 1),
                      ["Part %d" % (k + 1) for k in range(8)], rnd.choice(["season", "season0", "x", "flat"]),
                      tuple(rnd.randint(3, 10) for _ in range(rnd.randint(1, 3)))))
    return films, shows


def _name(rnd, used):
    while True:
        t = "The %s %s" % (rnd.choice(ADJ), rnd.choice(NOUN))
        if t in used:
            t += " " + rnd.choice(["Returns", "Two", "at Sea", "and Me"])
        if t not in used:
            used.add(t)
            return t


def _video(lib, base, clip, hls, subs):
    """One video as backseat-encode.sh leaves it: .mp4, and for HLS .m3u8 and .pieces.m3u8."""
    if not hls:
        lib.add(base + ".mp4", Blob(path=clip["mp4"]))
        return
    lib.add(base + ".mp4", Blob(path=clip["hls"]))
    url = quote(base.rsplit("/", 1)[1], safe="")
    for suffix, text in clip["lists"].items():
        if suffix.startswith(".sub.") and not subs:
            continue
        if suffix == ".m3u8" and not subs:
            text = "\n".join(l.replace(',SUBTITLES="subs"', "") for l in text.split("\n") if "TYPE=SUBTITLES" not in l)
        lib.add(base + suffix, Blob(text.replace("clip.", url + ".").encode()))


def _drop_empty(d):
    return {k: v for k, v in d.items() if v is not None}
