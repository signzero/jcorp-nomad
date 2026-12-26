#!/usr/bin/env python3
"""Checks the Board API in docs/backseat-app.md against a running server or a real board.

  python3 tools/appserver/check_api.py [http://127.0.0.1:8980]

It adds its own people, tests with them and takes them away again; nobody else is touched.
"""
import json
import socket
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import quote, urlsplit

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8980").rstrip("/")
bad = 0


def call(method, path, body=None, headers=None, raw=None):
    data = raw if raw is not None else None if body is None else json.dumps(body, ensure_ascii=False).encode()
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=dict(headers or {}))
    if data is not None:
        r.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(r, timeout=20) as a:
            code, text, head = a.status, a.read(), a.headers
    except urllib.error.HTTPError as e:
        code, text, head = e.code, e.read(), e.headers
    try:
        return code, json.loads(text), head
    except ValueError:
        return code, text, head


def ok(what, true, got=None):
    global bad
    print(("ok    " if true else "FAIL  ") + what + ("" if true else "   got: %r" % (got,)))
    bad += not true


def person(**k):
    return dict({"id": 0, "name": "Check Tester", "face": 3, "level": 1}, **k)


mine = []
code, start, _ = call("GET", "/api/people")
ok("people list", code == 200 and isinstance(start.get("people"), list) and "rev" in start, (code, start))
try:
    code, a, _ = call("POST", "/api/people", person(name="K\u0101 \U0001f99c M\u0101ui"))
    ok("add a person with macrons and an emoji", code == 200 and a.get("id", 0) > 0, (code, a))
    me = a["id"]
    mine.append(me)
    ok("reply lists them", {"id": me, "name": "K\u0101 \U0001f99c M\u0101ui", "face": 3, "level": 1} in a["people"], a)
    ok("rev went up", a["rev"] != start["rev"], a)
    code, a, _ = call("POST", "/api/people", person(id=me, name="Fourteen chars", level=0))
    ok("rename to 14 characters", code == 200 and a["id"] == me and any(p["name"] == "Fourteen chars" and p["level"] == 0 for p in a["people"]), (code, a))
    code, a, _ = call("POST", "/api/people", person(id=me, name="\U0001f99c" * 14))
    ok("14 characters of 4 bytes (56 bytes)", code == 200, (code, a))
    for what, body in (("empty name", person(name="")), ("15 characters", person(name="x" * 15)), ("face 8", person(face=8)),
                       ("level 4", person(level=4)), ("no face", {"id": 0, "name": "A", "level": 1}), ("a list", [1])):
        code, a, _ = call("POST", "/api/people", body)
        if code == 200 and isinstance(a, dict) and a.get("id"):
            mine.append(a["id"])
        ok("400 for " + what, code == 400, (code, a))
    code, a, _ = call("POST", "/api/people", raw=b"{nope")
    ok("400 for broken JSON", code == 400, (code, a))
    spare = next(i for i in range(255, 0, -1) if i not in [p["id"] for p in call("GET", "/api/people")[1]["people"]])
    ok("404 editing nobody", call("POST", "/api/people", person(id=spare))[0] == 404)
    ok("404 deleting nobody", call("DELETE", "/api/people?id=%d" % spare)[0] == 404)
    ok("400 deleting without an id", call("DELETE", "/api/people")[0] == 400)
    ok("404 progress of nobody", call("GET", "/api/progress?who=%d" % spare)[0] == 404)
    ok("400 progress without who", call("GET", "/api/progress")[0] == 400)

    now = int(time.time())
    f = "/Movies/50% Off #2 & More's K\u0101 [x] (2011)/50% Off #2 & More's K\u0101 [x] (2011).mp4"

    def note(*items, who=me):
        return call("POST", "/api/progress", {"who": who, "items": list(items)})

    def item(p=100, t=now, s=0, path=f, d=5760):
        return {"f": path, "p": p, "d": d, "s": s, "t": t}

    def read():
        return call("GET", "/api/progress?who=%d" % me)[1]
    first = read()
    ok("a new person has nothing", first["items"] == [] and first["list"] == [], first)
    code, a, _ = note(item())
    ok("note a place", code == 200 and "rev" in a, (code, a))
    ok("read it back unchanged", read()["items"] == [item()], read())
    note(item(p=50, t=now - 60))
    ok("an older time is ignored", read()["items"][0]["p"] == 100, read())
    note(item(p=200, t=now + 1))
    ok("a newer time wins, even going back", read()["items"][0]["p"] == 200, read())
    note(item(s=1, p=5700, t=now + 2))
    ok("watched", read()["items"][0]["s"] == 1, read())
    note(item(s=2, t=now + 3))
    ok("s 2 forgets", read()["items"] == [], read())
    note(item(p=10, t=now + 1))
    ok("(contract is silent) an older note after forgetting stays forgotten", read()["items"] == [], read())
    ok("400 for 21 items", note(*[item(path="/Movies/x%d.mp4" % i) for i in range(21)])[0] == 400)
    ok("404 note for nobody", note(item(), who=spare)[0] == 404)
    ok("400 without items", call("POST", "/api/progress", {"who": me})[0] == 400)
    for n in range(0, 420, 20):
        code, a, _ = note(*[item(path="/Movies/Check %03d/Check %03d.mp4" % (i, i), t=now + 10 + i) for i in range(n, n + 20)])
        if code != 200:
            ok("420 files in posts of 20", False, (code, a))
            break
    got = [i["f"][-7:-4] for i in read()["items"]]
    ok("400 files kept, oldest dropped", len(got) == 400 and "019" not in got and "020" in got and "419" in got, len(got))

    def put(key, on=True):
        return call("POST", "/api/list", {"who": me, "f": key, "on": on})
    code, a, _ = put(f)
    ok("add to the list", code == 200 and a["list"] == [f] and "rev" in a, (code, a))
    put("/Shows/Kerer\u016b Post")
    ok("newest first", put("/Movies/a.mp4")[1]["list"] == ["/Movies/a.mp4", "/Shows/Kerer\u016b Post", f], read()["list"])
    ok("twice is once", put("/Movies/a.mp4")[1]["list"].count("/Movies/a.mp4") == 1)
    ok("take one off", put(f, False)[1]["list"] == ["/Movies/a.mp4", "/Shows/Kerer\u016b Post"])
    for i in range(62):
        a = put("/Movies/L%d.mp4" % i)[1]
    ok("60 in the list at most, oldest dropped", len(a["list"]) == 60 and a["list"][0] == "/Movies/L61.mp4" and "/Movies/a.mp4" not in a["list"], len(a["list"]))
    ok("400 list without on", call("POST", "/api/list", {"who": me, "f": f})[0] == 400)

    code = 200
    while code == 200 and len(mine) < 10:
        code, a, _ = call("POST", "/api/people", person())
        if code == 200:
            mine.append(a["id"])
    ok("409 past 8 people", code == 409 and len(call("GET", "/api/people")[1]["people"]) == 8, (code, a))
    code, a, _ = call("DELETE", "/api/people?id=%d" % me)
    ok("remove a person", code == 200 and all(p["id"] != me for p in a["people"]), (code, a))
    mine.remove(me)
    code, a, _ = call("POST", "/api/people", person())
    if code == 200:
        mine.append(a["id"])
    fresh = call("GET", "/api/progress?who=%d" % a["id"])[1]
    ok("a new person never inherits progress", fresh["items"] == [] and fresh["list"] == [], fresh)
finally:
    for i in mine:
        call("DELETE", "/api/people?id=%d" % i)
ok("everyone else is still here", call("GET", "/api/people")[1]["people"] == start["people"])

print("-- library")
for bucket in ("/Movies", "/Shows"):
    url = "/api/index?path=" + quote(bucket, safe="")
    code, text, head = call("GET", url)
    if code == 202:
        ok(bucket + " index is still being built", True)
        continue
    if code == 404:
        ok(bucket + " isn't on this card", True)
        continue
    text = text if isinstance(text, bytes) else json.dumps(text).encode()
    rows = [json.loads(l) for l in text.decode().splitlines()]
    ok(bucket + " header", code == 200 and rows[0].get("_type") == "dir" and rows[0].get("count") == len(rows) - 1, rows[0])
    ok(bucket + " 304 when unchanged", call("GET", url, headers={"If-None-Match": head["ETag"]})[0] == 304)
    films = [r for r in rows if r.get("t") == "f" and r["n"].endswith(".mp4") and r["sz"] > 9 << 20]
    for row in films[:1]:
        for url in ("/media?file=" + quote(row["p"], safe=""), quote(row["p"])):
            r = urllib.request.Request(BASE + url, headers={"Range": "bytes=0-1"})
            with urllib.request.urlopen(r, timeout=20) as a:
                ok("two bytes of " + url[:40], a.status == 206 and len(a.read()) == 2 and a.headers["Content-Range"].endswith("/%d" % row["sz"]), dict(a.headers))
        r = urllib.request.Request(BASE + url, headers={"Range": "bytes=100-"})
        a = urllib.request.urlopen(r, timeout=20)
        ok("an open range is cut at 8 MB", a.headers["Content-Length"] == str(8 << 20), dict(a.headers))
        a.close()                                  # and gives up early, as a seek does
    lists = [r for r in rows if r.get("t") == "f" and r["n"].endswith(".pieces.m3u8")]
    for row in lists[:1]:
        code, text, head = call("GET", quote(row["p"]))
        ok("playlist by its direct path", code == 200 and head["Content-Type"] == "application/vnd.apple.mpegurl" and text.startswith(b"#EXTM3U"), (code, head["Content-Type"]))
u = urlsplit(BASE)
socket.create_connection((u.hostname, u.port or 80), 5).close()    # a caller that says nothing
ok("still answering", call("GET", "/api/people")[0] == 200)
sys.exit(1 if bad else 0)
