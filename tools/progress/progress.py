#!/usr/bin/env python3
"""Backseat progress: what every computer is converting, what is copying, and what is waiting.

    python3 progress.py                         the page, at http://localhost:8765 on this Mac only
    python3 progress.py --share 192.168.1.195:8771
                                                on a second computer: no page, only its own progress
                                                as JSON (titles, percentages, times) for the first

It only looks. It reads the batch folders in ~/dev/backseat-media/<batch>/ (queue.txt, done.txt,
log-<title>.txt, publish.log and the finished files in card/). The page also fetches the other
computers' progress, and asks the media server how far the file being copied is, every 15 seconds
and only during a copy. It never starts, stops or changes a job.

computers.json beside this file names the computers, for example
    {"this": "MacBook Pro", "others": {"Mac mini": "http://192.168.1.195:8771"}}

Uses nothing but Python itself, plus ffprobe once a title for its length.
"""
import glob, json, os, re, shutil, subprocess, sys, threading, time, urllib.error, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get("BACKSEAT_MEDIA", os.path.dirname(HERE))
BOARD = os.environ.get("BACKSEAT_BOARD", "http://192.168.1.84")
PORT = int(os.environ.get("BACKSEAT_PORT", "8765"))
ASK_EVERY = float(os.environ.get("BACKSEAT_ASK_EVERY", "15"))
SHARE = sys.argv[sys.argv.index("--share") + 1] if "--share" in sys.argv else None
MEMO = os.path.join(HERE, "memo.json")      # film lengths, what is on the card, speeds seen
FRESH = 25                                  # a log quiet for longer than this has stopped
FINISHING = 900                             # subtitles are read from the NAS without a word
AWAY = 30                                   # seconds without an answer before a computer counts as away
RATE = 1.9e6                                # bytes a second to the card, until a copy has been watched

try:
    with open(os.path.join(HERE, "computers.json")) as f:
        COMPUTERS = json.load(f)
except (OSError, ValueError):
    COMPUTERS = {}
ME = COMPUTERS.get("this", "This Mac")
OTHERS = {} if SHARE else COMPUTERS.get("others", {})

lock = threading.Lock()
memo = {"length": {}, "card": {}, "speed": {}, "rate": None}
length_tried, queues = {}, {}
board = {"seen": None, "free": None, "error": None, "asked": False}
parts = {}                                  # card path -> [(time, bytes)] while it copies
heard = {}                                  # other computer -> (time, its answer)
latest = {"state": None}


def load_memo():
    try:
        with open(MEMO) as f:
            memo.update(json.load(f))
    except (OSError, ValueError):
        pass


def save_memo():
    try:
        with lock:
            text = json.dumps(memo, indent=1)
        with open(MEMO + ".tmp", "w") as f:
            f.write(text)
        os.replace(MEMO + ".tmp", MEMO)
    except OSError:
        pass


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def read_queue(path):
    """The queue is rewritten every few seconds, so a read can catch it half done."""
    rows = [r for r in dict.fromkeys(l.strip() for l in read(path).splitlines()) if os.path.splitext(r)[1]]
    old, short = queues.get(path, ([], 0))
    if len(rows) < len(old) and short < 3:      # believe a shorter list once it has stayed short
        queues[path] = (old, short + 1)
        return old
    queues[path] = (rows, 0)
    return rows


def ends(path, n=6000):
    """The start and the end of a log, which can be megabytes long."""
    with open(path, "rb") as f:
        head = f.read(n)
        f.seek(max(0, os.fstat(f.fileno()).st_size - n))
        return head.decode("utf-8", "replace"), f.read(n).decode("utf-8", "replace")


def seconds(text):
    h, m, s = text.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def names(rel):
    """The title in words, from its path in the queue."""
    base = os.path.splitext(os.path.basename(rel))[0]
    nice = lambda s: s.replace(" - ", ": ")
    m = re.match(r"(.*?) S(\d+)E(\d+)((?:-?E\d+)*)\s*(.*)$", base)
    if rel.startswith("Shows/") and m:
        return {"title": nice(m[1]), "season": int(m[2]), "episode": int(m[3]),
                "more": "Season %d, episode %d%s" % (int(m[2]), int(m[3]), ": " + m[5] if m[5] else "")}
    m = re.match(r"(.*) \((\d{4})\)$", base)
    return {"title": nice(m[1]), "more": m[2]} if m else {"title": nice(base), "more": ""}


STAT = re.compile(r"frame=.*?(?=frame=|[\r\n]|$)")


def read_log(path):
    """Where a conversion is, from ffmpeg's own progress lines. None when there is no log."""
    try:
        age = time.time() - os.path.getmtime(path)
        head, tail = ends(path)
    except OSError:
        return None
    # the first of two passes writes no file, so its lines say size=N/A
    two = "size=N/A" in head
    out = {"age": age, "passes": 2 if two else 1, "pass": 1, "at": 0, "speed": None, "phase": "starting"}
    last = False
    for line in STAT.findall(tail):
        out["phase"] = "converting"
        t = re.search(r"time=(\d+:\d\d:\d\d(?:\.\d+)?)", line)
        s = re.search(r"speed=\s*([\d.]+(?:e[+-]?\d+)?)x", line)
        if t:
            out["at"] = seconds(t[1])
        if s:
            out["speed"] = float(s[1])
        out["pass"] = 2 if two and "size=N/A" not in line else 1
        last = "Lsize=" in line and out["pass"] == out["passes"]
    if "FAILED" in tail or "error: " in tail or "\nstopped" in tail:
        out["phase"] = "failed"
    elif last or "package: " in tail:
        out["phase"] = "finishing"
    return out


def running(log):
    if not log or log["phase"] == "failed":
        return False
    return log["age"] < (FINISHING if log["phase"] == "finishing" else FRESH)


def by_number(path):
    return [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", os.path.basename(path))]


def batches():
    return sorted((os.path.dirname(q) for q in glob.glob(os.path.join(ROOT, "*", "queue.txt"))), key=by_number)


def look_here():
    """Every title queued on this computer: waiting, converting, failed or converted."""
    items = {}
    for d in batches():
        done, failed = {}, {}
        for line in read(d + "/done.txt").splitlines():
            m = re.match(r"\d\d:\d\d DONE (.*) (\d+)s (\d+)$", line)
            if m:
                done[m[1]] = int(m[2])
                failed.pop(m[1], None)
            m = re.match(r"\d\d:\d\d FAILED (?:try \d+ )?(.*)$", line)
            if m:
                failed[m[1]] = failed.get(m[1], 0) + 1
        for rel in read_queue(d + "/queue.txt"):
            stem = os.path.splitext(rel)[0]
            base = os.path.basename(stem)
            it = dict(names(rel), id=stem, state="waiting", src=os.path.join(d, "src", rel), length=memo["length"].get(stem) or memo["length"].get(rel))
            top, film = (os.path.join(d, "card", stem + e) for e in (".m3u8", ".mp4"))
            try:
                it["when"] = os.path.getmtime(top)
                # the list file appears a little before the last check, which can still turn it down
                if base in done or time.time() - it["when"] > 300:
                    it["size"] = os.path.getsize(film)
                    it["state"], it["file"] = "ready", film
            except OSError:
                pass
            if it["state"] == "waiting":
                log = read_log(os.path.join(d, "log-" + base + ".txt"))
                if running(log):
                    it["state"] = "converting"
                    it.update({k: log[k] for k in ("pass", "passes", "speed", "phase")})
                    if it["length"]:
                        whole = it["length"] * log["passes"]
                        at = min(log["at"], it["length"]) + it["length"] * (log["pass"] - 1)
                        it["part"] = 0.99 if log["phase"] == "finishing" else min(at / whole, 0.99)
                        if log["speed"]:
                            it["left"] = (whole - at) / log["speed"]
                elif base in failed:
                    it["state"], it["tries"] = "failed", failed[base]
                elif log and log["at"]:
                    it["note"] = "Stopped partway, will start again"
            old = items.get(stem)
            if old and old["state"] in ("converting", "ready") and it["state"] in ("waiting", "failed"):
                continue
            items[stem] = it
    items = list(items.values())
    guess_lengths(items)
    return {"items": items, "left": time_left(items)}


def guess_lengths(items):
    """A title that hasn't started has no length yet: go by the same show, else by its kind."""
    known = {}
    for i in items:
        if i["length"]:
            known.setdefault(i["title"], []).append(i["length"])
    for i in items:
        if not i["length"]:
            same = known.get(i["title"])
            i["guess"] = sum(same) / len(same) if same and "season" in i else 2400 if "season" in i else 6000


def long(i):
    return i["length"] or i["guess"]


def todo(items):
    # a title that failed three times is left alone until someone queues it again
    return [i for i in items if i["state"] == "waiting" or i["state"] == "failed" and i["tries"] < 3]


def time_left(items):
    """Seconds until this computer has converted its list, or None when that can't be said."""
    active = [i for i in items if i["state"] == "converting"]
    speeds = [i["speed"] / i["passes"] for i in active if i["phase"] == "converting" and i["speed"]]
    if speeds:                                  # a title that is starting or finishing counts as the others do
        now, was = sum(speeds) / len(speeds) * len(active), memo["speed"].get("here")
        memo["speed"]["here"] = was + (now - was) * 0.05 if was else now
    speed = memo["speed"].get("here")
    rest = sum(long(i) for i in todo(items)) + sum(long(i) * (1 - i.get("part", 0)) for i in active)
    if not rest:
        return 0
    return max([rest / speed] + [i.get("left", 0) for i in active]) if speed else None


def uploading():
    """What the uploader is sending right now, from the list of running programs."""
    try:
        out = subprocess.run(["ps", "-axww", "-o", "args="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    return [l for l in out.splitlines() if "upload.py" in l]


def look():
    """Everything the page shows: this computer's titles, the others', and where each file has got to."""
    mine = look_here()
    computers = [{"name": ME, "left": mine["left"], "away": False}]
    items = {i["id"]: dict(i, computer=ME) for i in mine["items"]}
    for name in OTHERS:
        at, theirs = heard.get(name, (None, {"items": [], "left": None}))
        away = not at or time.time() - at > AWAY
        computers.append({"name": name, "left": None if away else theirs["left"], "away": away, "seen": at})
        for i in theirs["items"]:
            i = dict(i, computer=name)
            if away and i["state"] == "converting":
                i.update(state="waiting", note="Was converting when last seen")
            old = items.get(i["id"])
            if not old or old["state"] in ("waiting", "failed"):
                items[i["id"]] = i
    items = list(items.values())

    sent = {}
    for log in glob.glob(os.path.join(ROOT, "*", "publish*.log")):
        for m in re.finditer(r"^\S+ sent (/.*\.mp4) (\d+) places", read(log), re.M):
            sent[m[1]] = int(m[2])
    ready = [i for i in items if i["state"] == "ready"]
    going = uploading() if ready else []
    for i in ready:
        card = i["card"] = "/" + i["id"] + ".mp4"
        if i["size"] in (sent.get(card), memo["card"].get(card)):
            i["state"] = "card"
            continue
        i["going"] = any(card + " " in l + " " for l in going)
        if i["computer"] != ME:
            i["file"], i["there"] = None, True      # until it has been fetched from the other computer
            for f in glob.glob(os.path.join(glob.escape(ROOT), "*", "card", glob.escape(i["id"]) + ".mp4*")):
                try:
                    have = os.path.getsize(f)
                    if f.endswith(".part") and time.time() - os.path.getmtime(f) < 60:
                        i.update(state="fetching", have=have)
                    elif f.endswith(".mp4") and have == i["size"]:
                        i.update(state="ready", file=f, there=False)
                        break
                except OSError:
                    pass
        seen = parts.get(card)
        if seen:
            i["state"], i["have"] = "copying", seen[-1][1]
            first = next(p for p in seen if p[0] > seen[-1][0] - 90)
            if seen[-1][0] - first[0] > 0:
                i["rate"] = (seen[-1][1] - first[1]) / (seen[-1][0] - first[0])
        elif i["going"]:
            i["state"] = "copying"

    # the card takes one file at a time, so it can be what everything waits for
    made = [i for i in items if i.get("size") and i["length"]]
    dense = sum(i["size"] for i in made) / sum(i["length"] for i in made) if made else 170000
    to_send = [i for i in items if i["state"] in ("converting", "copying", "ready", "fetching")] + todo(items)
    need = sum((i.get("size") or long(i) * dense) - (i.get("have") or 0) * (i["state"] == "copying") for i in to_send)
    convert = [c["left"] for c in computers]
    end = max(convert + [need / (memo["rate"] or RATE)]) if None not in convert else None
    return {"now": time.time(), "items": items, "computers": computers, "left": end, "need": need, "board": dict(board)}


def show(state):
    """The same without folder names."""
    return dict(state, items=[{k: v for k, v in i.items() if k not in ("src", "file", "card")} for i in state["items"]])


def every(wait, job):
    def loop():
        while True:
            try:
                job()
            except Exception as e:
                print(time.strftime("%H:%M"), job.__name__, repr(e), flush=True)
            time.sleep(wait)
    threading.Thread(target=loop, daemon=True).start()


def refresh():
    latest["state"] = look_here() if SHARE else look()


def find_lengths():
    """Length of each title, asked once and remembered."""
    tool = shutil.which("ffprobe") or next((p for p in (
        "/opt/homebrew/bin/ffprobe", "/opt/homebrew/opt/ffmpeg-full/bin/ffprobe", "/usr/local/bin/ffprobe") if os.path.exists(p)), None)
    for i in (latest["state"] or {"items": []})["items"]:
        path = i.get("file") or i.get("src")
        if not tool or i["length"] or not path or not os.path.lexists(path) or time.time() - length_tried.get(path, 0) < 1800:
            continue
        length_tried[path] = time.time()
        try:
            r = subprocess.run([tool, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                               capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
            with lock:
                memo["length"][i["id"]] = float(r.stdout.strip())
            save_memo()
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass


def ask_board():
    """How far the file being copied is. One small question, and none when nothing is copying."""
    now = time.time()
    pending = [i for i in latest["state"]["items"] if i["state"] in ("ready", "copying") and i.get("size")] if latest["state"] else []
    due = [i for i in pending if i.get("going")] or [i for i in pending if i["card"] in parts]
    if not due and now - (board["seen"] or 0) > 60:     # one that was copied without a note in the log
        here = [i for i in pending if not i.get("there")]
        due = here[int(now / 60) % len(here):] if here else []
    board["asked"] = bool(due)
    if not due:
        return
    it = due[0]
    card = it["card"]
    try:
        with urllib.request.urlopen("%s/upload-status?path=%s&total=%d" % (BOARD, urllib.parse.quote(card), it["size"]), timeout=12) as r:
            j = json.loads(r.read())
    except urllib.error.HTTPError as e:
        board["error"] = "sign-in" if e.code == 401 else "busy"
        return
    except (OSError, ValueError):
        board["error"] = "away"
        return
    board.update(seen=now, error=None)
    if j.get("free", -1) >= 0:
        board["free"] = j["free"]
    if j["size"] == it["size"]:
        parts.pop(card, None)
        with lock:
            memo["card"][card] = it["size"]
        save_memo()
    elif j.get("part", -1) >= 0:
        seen = parts.setdefault(card, [])
        seen.append((now, j["part"]))
        del seen[:-40]
        if it.get("rate", 0) > 0 and seen[-1][0] - seen[0][0] > 60:
            memo["rate"] = it["rate"]
    else:
        parts.pop(card, None)


def ask_others():
    for name, url in OTHERS.items():
        try:
            with urllib.request.urlopen(url + "/state", timeout=5) as r:
                heard[name] = (time.time(), json.loads(r.read()))
        except (OSError, ValueError):
            pass


class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        # only the address it was started for, so no website can read this through a browser
        if self.headers.get("Host", "") not in ([SHARE] if SHARE else ["localhost:%d" % PORT, "127.0.0.1:%d" % PORT]):
            return self.reply(403, "text/plain", b"Not this address")
        path = self.path.split("?")[0]
        if path == "/state" and latest["state"]:
            return self.reply(200, "application/json", json.dumps(show(latest["state"])).encode())
        if path == "/" and not SHARE:
            with open(os.path.join(HERE, "page.html"), "rb") as f:
                return self.reply(200, "text/html; charset=utf-8", f.read())
        self.reply(404, "text/plain", b"Not here")

    def reply(self, code, kind, body):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    load_memo()
    if "--once" in sys.argv:
        print(json.dumps(show(look_here() if SHARE else look()), indent=1))
        sys.exit()
    host, port = SHARE.split(":") if SHARE else ("127.0.0.1", PORT)
    try:
        server = ThreadingHTTPServer((host, int(port)), Page)
    except OSError as e:
        sys.exit("can't start on %s:%s, perhaps it is already running: %s" % (host, port, e))
    refresh()
    every(3, refresh)
    every(10, find_lengths)
    every(300, save_memo)
    if not SHARE:
        every(ASK_EVERY, ask_board)
        every(5, ask_others)
    print("ready on http://%s:%s" % ("localhost" if not SHARE else host, port), flush=True)
    server.serve_forever()
