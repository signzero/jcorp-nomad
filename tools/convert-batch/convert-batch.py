#!/usr/bin/env python3
"""Converts the films and episodes in BATCH/list.json, two at a time, into BATCH/card.
Reads the originals, never writes beside them.

    . env.sh; caffeinate -i python3 convert-batch.py [--plan]

--plan only prints what would be converted and its name on the card.
Media may still be arriving: a file starts only when its size has settled and its last seconds
can be read. The first title runs alone and is checked before the rest. Safe to stop and start
again: finished titles are kept. Ends when nothing on the list is left to do.
Exit codes: 0 all done, 1 something failed, 3 first title not right, 4 already running.
"""
import fcntl, json, os, re, subprocess, sys, threading, time

HOME = os.path.expanduser("~/dev/backseat-media")
MEDIA = os.environ.get("MEDIA", "/Volumes/media")
BATCH = os.environ.get("BATCH", HOME + "/mini1")
ENCODER = os.environ.get("ENCODER", HOME + "/backseat-encode.sh")
SETTLE = int(os.environ.get("SETTLE", "120"))      # seconds a file must have been left alone
LAST_WAIT = int(os.environ.get("LAST_WAIT", "300"))
# BATCH/list.json, in order: [[folder under MEDIA, or other spellings of it...], show name, or null for a film]
# It is read again before each title, so it can grow while this runs: replace it with a rename.
VIDEO = (".mkv", ".mp4", ".m4v", ".avi", ".ts", ".mov", ".webm")
QUALITY = re.compile(r"[ .\[(_-]+(WEB|WEBDL|WEB-DL|WEBRip|Blu-?ray|BDRip|BRRip|HDTV|SDTV|DVD|DVDRip|HDRip|PROPER|REPACK|\d{3,4}p)\b.*$", re.I)
PLAIN = str.maketrans("\u2018\u2019\u2013\u2014+", "''---", "\u201c\u201d\u2026")    # keep names plain for the board; + can be read as a space
say_lock = threading.Lock()


def say(text):
    with say_lock:
        line = time.strftime("%H:%M ") + text
        print(line, flush=True)
        if "--plan" not in sys.argv:
            with open(BATCH + "/run.log", "a") as f:
                f.write(line + "\n")


def probe(path):
    """Length and tracks. The picture's own length where it is stated: another language's sound
    can run on long after the film ends."""
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                        "format=duration:stream=codec_type,codec_name,duration:stream_disposition=attached_pic:"
                        "stream_tags=language,DURATION,DURATION-eng", "-of", "json", path],
                       capture_output=True, text=True, timeout=120)
    try:
        j = json.loads(r.stdout or "{}")
        streams = j.get("streams", [])
        for s in streams:
            if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic"):
                tags = s.get("tags", {})
                for text in (s.get("duration"), tags.get("DURATION"), tags.get("DURATION-eng")):
                    parts = [float(x) for x in text.split(":")] if text else []
                    length = sum(x * 60 ** n for n, x in enumerate(reversed(parts)))
                    if length > 0:
                        return length, streams
                break
        return float(j["format"]["duration"]), streams
    except (KeyError, ValueError):
        return 0.0, []


def scan():
    """[(card path without ending, source)], in list order. Raises OSError when the NAS is away."""
    os.listdir(MEDIA)
    with open(BATCH + "/list.json") as f:
        todo = json.load(f)
    found, order = {}, []
    for folders, show in todo:
        files = []
        for folder in folders:
            try:
                top = os.path.join(MEDIA, folder)
                files += [os.path.join(top, n) for n in os.listdir(top)]
            except FileNotFoundError:
                pass
        rows = []
        for path in files:
            name, ext = os.path.splitext(os.path.basename(path))
            if name.startswith(".") or ext.lower() not in VIDEO or re.search(r"\bsample\b", name, re.I):
                continue
            if show is None:
                card = "Movies/%s/%s" % ((os.path.basename(folders[0]),) * 2)
            else:
                m = re.search(r"\bS(\d{1,2})[ .]?E(\d{1,3})((?:-?E\d+)*)|\b(\d{1,2})x(\d{2,3})\b", name, re.I)
                if not m:
                    say("NAME not understood, left out: " + path)
                    continue
                season, ep, more = int(m[1] or m[4]), int(m[2] or m[5]), m[3] or ""
                title = QUALITY.sub("", " " + name[m.end():])
                if " " not in name:
                    title = title.replace(".", " ").replace("_", " ")
                title = re.sub(r"\s+", " ", re.sub(r'[?"*<>|:\\]', "", title)).strip(" -")
                card = "Shows/%s/Season %d/%s S%02dE%02d%s %s" % (show, season, show, season, ep, more.upper(), title)
                card = card.strip()
            rows.append((card.translate(PLAIN), path))
        for card, path in sorted(rows):
            # two copies of one episode: the bigger one
            key = re.sub(r"( S\d\dE\d\d\S*).*$", r"\1", card) if show else card
            if key not in found:
                order.append(key)
                found[key] = (card, path)
            elif os.path.getsize(path) > os.path.getsize(found[key][1]):
                found[key] = (card, path)
    return [found[k] for k in order]


sizes, good = {}, set()


def ready(path):
    """Settled, and readable to the end: a half-copied file already states its full length."""
    try:
        st = os.stat(path)
    except OSError:
        return "gone"
    now, key = time.time(), (path, st.st_size, st.st_mtime)
    if key in good:
        return ""
    size, since = sizes.get(path, (None, 0))
    if size != st.st_size:
        sizes[path] = (st.st_size, now)
        if now - st.st_mtime < SETTLE or size is not None:
            return "still arriving"
    elif now - max(since, 0) < 10 or now - st.st_mtime < SETTLE and now - since < SETTLE:
        return "still arriving"
    try:
        length, _ = probe(path)
        if length < 30:
            return "no length"
        r = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(length - 20), "-i", path, "-map", "0:v:0",
                            "-f", "framemd5", "-"], capture_output=True, text=True, timeout=180)
    except subprocess.TimeoutExpired:
        return "too slow to read"
    if sum(1 for l in r.stdout.splitlines() if l and l[0] != "#") < 24:
        return "its end can't be read"
    good.add(key)
    return ""


def link(path, to):
    os.makedirs(os.path.dirname(to), exist_ok=True)
    if os.path.lexists(to):
        os.remove(to)
    os.symlink(path, to)


def check(card, path):
    """What is wrong with a finished set, or nothing."""
    out = os.path.join(BATCH, "card", card)
    want, src = probe(path)
    got, streams = probe(out + ".mp4")
    if got < want - 5 - want * 0.01:
        return "length %.0f s, source %.0f s" % (got, want)
    if [s["codec_type"] for s in streams].count("audio") != 1:
        return "no sound track"
    r = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-ss", str(got / 3), "-i", out + ".mp4", "-t", "60", "-vn",
                        "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True)
    m = re.search(r"mean_volume: (-?[\d.]+|-inf)", r.stderr)
    if not m or float(m[1]) < -60:
        return "silent"
    text = {"subrip", "ass", "ssa", "mov_text", "webvtt"}
    english = any(s["codec_type"] == "subtitle" and s.get("codec_name") in text and
                  s.get("tags", {}).get("language", "").lower().startswith("en") for s in src)
    subs = os.path.isfile(out + ".sub.en.m3u8")
    say("checked %s: %.0f s of %.0f s, sound %s dB, subtitles %s" % (os.path.basename(card), got, want, m[1],
        "yes" if subs else "MISSING though the source has English ones" if english else "none in the source"))
    return ""


def english(path):
    """Whether a subtitle file with no language in its name reads as English."""
    with open(path, "rb") as f:
        raw = f.read(200000)
    text = raw.decode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8", "replace").lower()
    words = re.findall(r"[^\W\d_]+", text)
    return sum(w in ("the", "you", "and", "to", "of", "it", "that") for w in words) > len(words) * 0.08


def convert(card, path):
    base, folder = os.path.basename(card), os.path.dirname(card)
    src = os.path.join(BATCH, "src", card) + os.path.splitext(path)[1]
    plain = os.path.join(BATCH, "plain", folder)
    link(path, src)
    stem = os.path.splitext(os.path.basename(path))[0]
    for n in os.listdir(os.path.dirname(path)):             # subtitles beside the film
        if n.startswith(stem + ".") and n.lower().endswith((".srt", ".vtt")):
            if not re.search(r"\.(en|eng|english)\.", n[len(stem):].lower()) and not english(os.path.join(os.path.dirname(path), n)):
                say("left out subtitles that aren't English: " + n)
                continue
            link(os.path.join(os.path.dirname(path), n), os.path.join(BATCH, "src", card) + n[len(stem):].lower())
    begin = time.time()
    with open(os.path.join(BATCH, "log-%s.txt" % base), "w") as log:
        ok = subprocess.run([ENCODER, "encode", plain, src], stdout=log, stderr=log).returncode == 0
        ok = ok and subprocess.run([ENCODER, "package", os.path.join(BATCH, "card", folder), os.path.join(plain, base + ".mp4")],
                                   stdout=log, stderr=log).returncode == 0
    wrong = "" if ok else "see log-%s.txt" % base
    if ok:
        wrong = check(card, path)
    out = os.path.join(BATCH, "card", card)
    if wrong and ok:                                        # don't offer a bad set for copying
        os.path.exists(out + ".m3u8") and os.remove(out + ".m3u8")
        os.path.exists(os.path.join(plain, base + ".mp4")) and os.remove(os.path.join(plain, base + ".mp4"))
    with say_lock, open(BATCH + "/done.txt", "a") as f:
        if wrong:
            f.write(time.strftime("%H:%M ") + "FAILED " + base + "\n")
        else:
            f.write(time.strftime("%H:%M ") + "DONE %s %ds %d\n" % (base, time.time() - begin, os.path.getsize(out + ".mp4")))
    if wrong:
        say("FAILED %s: %s" % (base, wrong))
        return False
    os.remove(os.path.join(plain, base + ".mp4"))
    say("DONE %s in %.1f min" % (base, (time.time() - begin) / 60))
    return True


def finished(card):
    return os.path.isfile(os.path.join(BATCH, "card", card) + ".m3u8")


def main():
    if "--plan" in sys.argv:
        for card, path in scan():
            print("%s\n    <- %s" % (card, path[len(MEDIA) + 1:]))
        return 0
    os.makedirs(BATCH + "/card", exist_ok=True)
    lock = open(BATCH + "/lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("already running")
        return 4
    tries, active, results, idle = {}, {}, {}, None
    say("started")
    first = not any(files for _, _, files in os.walk(BATCH + "/card"))      # after a restart the check is done

    def work(card, path):
        try:
            results[card] = convert(card, path)
        except Exception as e:
            say("FAILED %s: %r" % (card, e))
            results[card] = False

    while True:
        for card in [c for c, t in active.items() if not t.is_alive()]:
            del active[card]
            if results.pop(card, False):
                first = False
            else:
                tries[card] = tries.get(card, 0) + 1
                if first and tries[card] >= 2:
                    say("STOPPED: the first title isn't right")
                    return 3
        try:
            items = scan()
        except OSError as e:
            say("NAS away, waiting: %s" % e)
            time.sleep(60)
            continue
        with open(BATCH + "/queue.txt", "w") as f:
            f.writelines(c + os.path.splitext(p)[1] + "\n" for c, p in items)
        left = [(c, p) for c, p in items if not finished(c) and c not in active and tries.get(c, 0) < 3]
        waiting = []
        for card, path in left:
            if len(active) >= (1 if first else 2):
                break
            why = ready(path)
            if why:
                waiting.append("%s (%s)" % (os.path.basename(card), why))
                continue
            say("converting " + os.path.basename(card))
            active[card] = threading.Thread(target=work, args=(card, path))
            active[card].start()
        if active:
            idle = None
        else:
            idle = idle or time.time()
            if time.time() - idle > LAST_WAIT:
                break
        time.sleep(5 if active else 15)
    bad = [c for c, n in tries.items() if n >= 3]
    say("FINISHED: %d titles ready. Failed: %s. Never became ready: %s" % (
        sum(finished(c) for c, _ in items), "; ".join(bad) or "none", "; ".join(waiting) or "none"))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
