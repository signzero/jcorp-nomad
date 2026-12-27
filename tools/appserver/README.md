# Trying the Backseat app without a board

Everything here follows `docs/backseat-app.md`. Python 3 (nothing to install) and ffmpeg.

## The stand-in board

    python3 tools/appserver/server.py                          then open http://127.0.0.1:8980/app.html

The first start takes about a minute: it makes a few sample clips and posters in the temp folder,
packaged by the real `backseat-encode.sh`, and keeps them. All titles are invented.

| Option | What it does |
|---|---|
| `--titles 300` | size of the made-up library (40) |
| `--bare` | no `backseat.json`, so no ratings, plots or years |
| `--sound` | audiobooks and podcasts as well |
| `--family` | five people with some progress, instead of a first run |
| `--card DIR` | a real prepared card folder instead of the made-up library |
| `--slow 4` | 4 Mbit/s in total, shared by every connection |
| `--conns 8` | film replies at once; one more gets 503 |
| `--fail 0.2` | one request in five gets 503 (pages and scripts excepted) |
| `--building 20` | the index answers 202 for 20 seconds |
| `--host 0.0.0.0` | lets a phone on the same Wi-Fi open it |
| `--cache-pages` | let browsers keep scripts for 10 minutes, as the board does (off, so edits show at once) |
| `-v` | print every request |

Change it while it runs, and read the counts: `/_board?slow=2`, `?fail=0`, `?conns=2`, `?building=10`,
`?storage=0` (people, places and lists answer 503), `?storage=1`, `?reset=1` (counts back to 0).

Sample films are 10 minutes, episodes 4, and the first episode of each season 75 seconds, whatever
length their facts claim. `Fast Rain` is a 720p film at about 1.6 Mbit/s, the real thing's size.
People, places and lists are forgotten when it stops. `H.265` files don't play in Chromium.

`python3 tools/appserver/check_api.py [http://192.168.4.1]` checks the Board API, limits and error
codes, on the stand-in or on a real board. It adds its own people and removes them again. On a
real board that writes to flash, and it needs at least one free place among the eight.

## The app's tests

    node tools/apptest/app.e2e.js                  iPhone, iPad, Mac, listening, awkward boards, speed
    SHOTS=/tmp/shots node tools/apptest/app.e2e.js iphone

It starts its own stand-in boards. Chromium only: Safari's own HLS player, subtitles inside a
streaming set, H.265 and the iPhone's full screen still need a real iPhone.

## Filling in a card

    python3 tools/library/make_library.py --dry-run /Volumes/CAR /Volumes/media
    python3 tools/library/make_library.py /Volumes/CAR /Volumes/media

Run it after encoding and packaging. It reads the originals, never writes there, and puts names,
plots, ratings, lengths and pictures on the card. Ratings are never guessed: titles without one are
listed at the end and added to `overrides.json` on the card, where you fill in `G`, `PG` or `M` and
run it again. `--help` tells the rest. Its tests: `python3 tools/library/test_make_library.py`.

## Podcasts and audiobooks

`tools/listen/listen.py` is a page on a Mac at home, http://localhost:8766: paste a podcast's RSS feed
and say how many episodes to keep, or drop in an audiobook. The top of the file explains the rest.
Double-click `Open Listen.command` to start it. Its tests, with a made-up feed and the stand-in
board: `python3 tools/listen/test_listen.py`.

## Films and subtitles

`tools/format-test/backseat-encode.sh` without arguments explains itself: `encode`, `package`, `status`.
