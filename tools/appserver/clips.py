"""Pictures and short clips for the stand-in board, made once with ffmpeg and kept in a cache folder."""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ENCODE = os.path.join(HERE, "..", "format-test", "backseat-encode.sh")
COLOURS = [("0x2f4a86", "0xe8705a"), ("0x0a1230", "0x3f6b94"), ("0x1f9f9a", "0xfdf0c0"), ("0x5b2377", "0xa03f7d"),
           ("0xd98d2b", "0x7a3d14"), ("0x24323c", "0xa9b8ae"), ("0x58c1d9", "0xffe9c9"), ("0x0d3b35", "0xb7d77a"),
           ("0x7a1d33", "0xf0603a"), ("0x143a5a", "0xf0b25c"), ("0x221a55", "0xf08a4b"), ("0xff9ecb", "0x4db8dd")]
CUES = [(1, 4, "First words, at one second."), (5, 9, "- Is it still going?\n- <i>It is.</i>"),
        (65, 70, "One minute and five seconds in."), (300, 306, "Five minutes. K\u0101 pai.")]
# seconds, size, video kbit/s, extra noise
CLIPS = {"film": (600, "640x360", 160, 0), "episode": (240, "640x360", 160, 0),
         "short": (75, "640x360", 160, 0), "heavy": (180, "1280x720", 1600, 14)}


def stamp(t, comma):
    return "%02d:%02d:%02d%s000" % (t // 3600, t // 60 % 60, t % 60, "," if comma else ".")


def vtt():
    return ("WEBVTT\n\n" + "\n\n".join("%s --> %s\n%s" % (stamp(a, 0), stamp(b, 0), t) for a, b, t in CUES) + "\n").encode()


def srt():
    return "\r\n\r\n".join("%d\r\n%s --> %s\r\n%s" % (i, stamp(a, 1), stamp(b, 1), t.replace("\n", "\r\n"))
                           for i, (a, b, t) in enumerate(CUES, 1)).encode() + b"\r\n"


def run(*cmd):
    done = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    if done.returncode:
        sys.exit("could not make the sample clips: %s\n%s" % (" ".join(cmd[:4]), done.stdout.decode(errors="replace")[-2000:]))


def picture(out, size, i, name="", quality=4):
    a, b = COLOURS[i % len(COLOURS)]
    w, h = map(int, size.split("x"))
    vf = "noise=alls=9:allf=t"
    r = h // 5
    vf += ",drawbox=x=%d:y=%d:w=%d:h=%d:color=%s@0.6:t=fill" % ((i * 53) % (w - r), h // 4 + (i * 31) % (h // 4), r, r, b)
    if name and TEXT:
        lines, line = [], ""
        for word in name.split():
            if line and len(line) + len(word) > 11:
                lines.append(line)
                line = word
            else:
                line = (line + " " + word).strip()
        text = "\n".join((lines + [line])[:5])
        tf = out + ".txt"
        with open(tf, "w", encoding="utf-8") as f:
            f.write(text)
        vf += ",drawtext=textfile='%s':expansion=none:fontcolor=white:fontsize=%d:line_spacing=6:x=%d:y=h-th-%d:shadowx=2:shadowy=2" % (tf, w // 8, w // 14, h // 14)
    run("ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
        "gradients=s=%s:c0=%s:c1=%s:x0=0:y0=0:x1=%d:y1=%d:d=1:r=1" % (size, a, b, w // 3, h),
        "-vf", vf, "-frames:v", "1", "-q:v", str(quality), "-update", "1", out)
    if os.path.exists(out + ".txt"):
        os.remove(out + ".txt")


def clip(folder, name):
    seconds, size, rate, noise = CLIPS[name]
    raw = os.path.join(folder, "in", name)
    os.makedirs(raw)
    src = os.path.join(raw, "clip.mp4")
    vf = "drawbox=x=0:y=ih-60:w=iw*mod(t\\,60)/60+1:h=60:color=0xff6426:t=fill"
    if TEXT:
        vf = "drawtext=text='%s %%{pts\\:hms}':fontsize=h/9:fontcolor=white:box=1:boxcolor=black@0.6:x=(w-tw)/2:y=h/3" % name
    if noise:
        vf = "noise=alls=%d:allf=t," % noise + vf
    run("ffmpeg", "-nostdin", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=s=%s:r=24:d=%d" % (size, seconds),
        "-f", "lavfi", "-i", "sine=f=330:beep_factor=3:r=48000:d=%d" % seconds,
        "-map", "0:v", "-map", "1:a", "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high",
        "-pix_fmt", "yuv420p", "-b:v", "%dk" % rate, "-maxrate", "%dk" % (rate * 1.5), "-bufsize", "%dk" % (rate * 1.5),
        "-g", "48", "-sc_threshold", "0", "-c:a", "aac", "-b:a", "64k", "-ac", "2", "-movflags", "+faststart", src)
    with open(os.path.join(raw, "clip.en.vtt"), "wb") as f:
        f.write(vtt())
    run("bash", ENCODE, "package", os.path.join(folder, "hls-" + name), src)


def sound(folder):
    """Two minutes as an .mp3, and as an .m4b with three chapters."""
    tone = ("-f", "lavfi", "-i", "sine=f=262:beep_factor=4:r=44100:d=120")
    run("ffmpeg", "-nostdin", "-v", "error", "-y", *tone, "-c:a", "libmp3lame", "-b:a", "64k", os.path.join(folder, "sound.mp3"))
    notes = os.path.join(folder, "chapters.txt")
    with open(notes, "w") as f:
        f.write(";FFMETADATA1\ntitle=Midnight Tramline\nartist=Sam Rook\n" + "".join(
            "[CHAPTER]\nTIMEBASE=1/1\nSTART=%d\nEND=%d\ntitle=%s\n" % (a, a + 40, t) for a, t in ((0, "Chapter 1"), (40, "Chapter 2: The Depot"), (80, "The End"))))
    run("ffmpeg", "-nostdin", "-v", "error", "-y", *tone, "-i", notes, "-map", "0:a", "-map_metadata", "1", "-map_chapters", "1",
        "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", "-f", "mp4", os.path.join(folder, "sound.m4b"))


def make(cache=None):
    """Returns {poster, wide, still, blank_poster, vtt, srt, film, episode, short, heavy}."""
    cache = cache or os.path.join(tempfile.gettempdir(), "backseat-appserver")
    key = hashlib.sha1()
    for p in (os.path.abspath(__file__), ENCODE):
        with open(p, "rb") as f:
            key.update(f.read())
    folder = os.path.join(cache, key.hexdigest()[:12])
    from fakelib import FILMS, SHOWS
    if not os.path.exists(os.path.join(folder, "done")):
        if not shutil.which("ffmpeg"):
            sys.exit("ffmpeg is needed once, to make the sample clips and posters")
        global TEXT
        TEXT = b" drawtext " in subprocess.run(["ffmpeg", "-hide_banner", "-filters"], stdout=subprocess.PIPE,
                                               stderr=subprocess.DEVNULL).stdout
        print("Making sample clips and posters (once, about a minute)...", flush=True)
        os.makedirs(cache, exist_ok=True)
        work = tempfile.mkdtemp(prefix="making-", dir=cache)
        try:
            for name in CLIPS:
                clip(work, name)
            for i, row in enumerate(FILMS + SHOWS):
                picture(os.path.join(work, "poster%d.jpg" % i), "400x600", i, row[1])
            for i in range(12):
                picture(os.path.join(work, "blank%d.jpg" % i), "400x600", i)
                picture(os.path.join(work, "wide%d.jpg" % i), "1280x720", i, quality=7)
                picture(os.path.join(work, "still%d.jpg" % i), "400x225", i, quality=5)
                picture(os.path.join(work, "square%d.jpg" % i), "600x600", i, quality=5)
            sound(work)
            open(os.path.join(work, "done"), "w").close()
            try:
                os.rename(work, folder)
            except OSError:                      # another copy of the server got there first
                pass
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def data(name):
        with open(os.path.join(folder, name), "rb") as f:
            return f.read()

    out = {"vtt": vtt(), "srt": srt(),
           "poster": {row[1]: data("poster%d.jpg" % i) for i, row in enumerate(FILMS + SHOWS)}}
    for kind, stem in (("blank_poster", "blank"), ("wide", "wide"), ("still", "still"), ("square", "square")):
        out[kind] = [data("%s%d.jpg" % (stem, i)) for i in range(12)]
    out.update(mp3=os.path.join(folder, "sound.mp3"), m4b=os.path.join(folder, "sound.m4b"))
    for name in CLIPS:
        hls = os.path.join(folder, "hls-" + name)
        out[name] = {"mp4": os.path.join(folder, "in", name, "clip.mp4"), "hls": os.path.join(hls, "clip.mp4"),
                     "lists": {f[4:]: data(os.path.join("hls-" + name, f)).decode()
                               for f in sorted(os.listdir(hls)) if not f.endswith(".mp4")}}
    return out
