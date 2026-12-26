#!/usr/bin/env python3
"""Keeps BATCH/card/ready.txt: one checked title a line, path without ending; ALL once the batch has ended."""
import os, re, time
B = os.environ.get("BATCH", os.path.expanduser("~/dev/backseat-media/mini1"))


def lines(name):
    try:
        with open(os.path.join(B, name), encoding="utf-8") as f:
            return f.read().splitlines()
    except OSError:
        return []


old = None
while True:
    cards = {}
    for d, _, files in os.walk(B + "/card"):
        for n in files:
            if n.endswith(".mp4") and os.path.isfile(os.path.join(d, n[:-4] + ".m3u8")):
                cards[n[:-4]] = os.path.relpath(os.path.join(d, n[:-4]), B + "/card")
    done = (re.match(r"\d\d:\d\d DONE (.*) \d+s \d+$", l) for l in lines("done.txt"))
    out = [cards[b] for b in dict.fromkeys(m[1] for m in done if m) if b in cards]
    if "FINISHED:" in (lines("run.log") or [""])[-1]:
        out.append("ALL")
    if out != old:
        with open(B + "/ready.tmp", "w", encoding="utf-8") as f:
            f.write("".join(l + "\n" for l in out))
        os.replace(B + "/ready.tmp", B + "/card/ready.txt")
        old = out
    time.sleep(10)
