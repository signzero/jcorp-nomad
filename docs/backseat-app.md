# The Backseat app: how the parts fit

One page at `/app.html`, for iPhones, iPads and Macs (Safari), on a hotspot carrying about
10 Mbit/s for up to five films. No internet, no HTTPS (so no service worker or wake lock).
Look and behaviour follow the mockup: `docs/mockup.html`. Plain ES modules, no framework, no
build step, no blur effects, no web fonts. Everything the first screen needs, artwork aside,
stays under 60 KB gzipped.

## Files and owners

| Part | Files |
|---|---|
| Board | `firmware/**` |
| Screens | `SD_Card_Template/app.html`, `app/app.css`, `app/main.js`, `app/library.js`, `app/listen.js`, `app/screens*.js`, `app/faces.js` |
| Player | `SD_Card_Template/app/player.js`, `app/player.css`, `app/store.js` |
| Tools and tests | `tools/library/**`, `tools/appserver/**`, `tools/apptest/**`, `tools/listen/**`, `tools/format-test/backseat-encode.sh` |

## Board API

JSON, no sign-in. The board has no clock, so times come from the phones: `t` is `Date.now()`
as a number of **seconds**. Errors: 400 bad request, 404 no such person, 409 full, 503 storage
missing or busy (the app then keeps going on localStorage and retries).

- `GET /api/people` -> `{"rev":7,"people":[{"id":1,"name":"Aria","face":2,"level":1}]}`.
  `id` 1-255, never reused while its progress exists. `name` 1-14 characters (UTF-8, up to 56
  bytes). `face` 0-7. `level` 0 little kids (G), 1 kids (up to PG), 2 everyone, 3 the same
  plus the way in to Settings (with nobody at 3, every 2 gets it). At most 8 people. This only
  tidies the screens: what guards Settings is the admin password.
- `POST /api/people` body `{"id":0,"name":"Aria","face":2,"level":1}`: id 0 adds, otherwise
  edits. Reply is the same as GET, plus `"id"` of the one saved.
- `DELETE /api/people?id=1` removes the person with their progress and list. Reply as GET.
- `GET /api/progress?who=1` -> `{"rev":12,"items":[{"f":"/Movies/Up (2009)/Up (2009).mp4","p":1310,"d":5760,"s":0,"t":1798280000}],"list":["/Movies/..."]}`.
  `f` = the video file's path (always the `.mp4`, also when `.m3u8` is played), `p` place in
  seconds, `d` length in seconds, `s` 0 watching, 1 watched. `list` is My list, newest first,
  of title keys (below).
- `POST /api/progress` body `{"who":1,"items":[...as above...]}`, up to 20 items. For each
  file the newest `t` wins, an older one is ignored. `"s":2` forgets the file (`p` and
  `d` may be left out). Reply `{"rev":13}`.
- `POST /api/list` body `{"who":1,"f":"<title key>","on":true}`. Reply `{"rev":14,"list":[...]}`.

Limits: 400 files and 60 list entries per person; past that the oldest goes. Writes must
survive power being cut at any moment: the last good state comes back, at worst missing the
last few seconds. Phones post about every 20 seconds while playing, plus on pause, seek end,
close and hide; writes to flash are gathered so wear stays low.

`/` , `/menu` and the captive-portal page lead to `/app.html` on a Backseat build. The old
pages stay reachable by their own names; `/admin.html` is the way in for settings.

## Library

Titles come from the existing index, `GET /api/index?path=/Movies` and `/Shows`
(NDJSON: header line, then entries `{n,t,p?,sz,mt}`; 202 = still building, 503 = retry; see
`NomadIndex` in `nomad-utils.js`). `/media?file=<path>` serves posters and plain files. HLS
playlists must be opened by their direct path (`/Movies/A%20B/A%20B.m3u8`, each part encoded),
because the pieces are named relative to them.

A film: `/Movies/Name (Year).mp4` or `/Movies/Name (Year)/Name (Year).mp4`. An episode:
`/Shows/Show/Season 1/Show S01E02 Title.mp4` and the usual variants. Beside a video, same name:
- `X.m3u8`: play this, not the mp4. `X.pieces.m3u8`, `X.sub.*` belong to it and aren't titles.
- `X.jpg` poster 2:3; `X.wide.jpg` 16:9 picture; a show has `poster.jpg`/`folder.jpg`/`Show.jpg`
  and `wide.jpg` in its folder; an episode's `X.jpg` is its still.
- `X.en.vtt` / `X.srt`: subtitles, only for a plain mp4.

**Title key** (My list, routes): a film's `.mp4` path, a show's folder path.

Extra facts live in `/Movies/backseat.json` and `/Shows/backseat.json`, both optional:
`{"v":1,"titles":{"<title key>":{"title":"Up","year":2009,"mins":96,"rating":"G","genres":["Family"],"plot":"...","added":1798000000,"episodes":{"<path>":{"title":"Pilot","mins":22,"plot":"..."}}}}}`.
`rating` is `G`, `PG` or `M` (M covers anything above PG). With no rating a title shows only to
level 2 and up, and the app says so once on the profile editor. Every other missing fact is simply not
shown. `added` is what "New on the card" goes by: the index has no dates. Titles with no picture get a drawn card in their own colour with the name on it.

### Listen: audiobooks and podcasts

`/Audiobooks` and `/Podcasts` are optional: with neither, the app has no Listen tab. Each is one
recursive index like `/Shows`. `app/listen.js` turns them into titles; it is fetched after the
first screen, so it isn't part of the 60 KB. Plays `mp3 m4a m4b aac flac wav`; `ogg opus wma aax`
are counted as files that can't be played.

- A folder of files is one book, with its `CD 1`, `CD 2` folders merged. A folder around books is
  the author. An `.m4b` loose in `/Audiobooks`, or in an author's folder, is a book by itself.
- Each folder in `/Podcasts` is a podcast. Newest first, by a `2026-12-25 ` at the start of the
  file name or the episode's `added`.
- `cover.jpg` (square), `folder.jpg`, or the only picture in the folder.
- `backseat.json` as above, plus `"by"` (author or maker) and, for a podcast told in order,
  `"order":"old"`. An episode may have `"added"`.
- Title keys: the book's or podcast's folder, or the file for a book that is a single loose file.

**A book of several files has one place, not one for each**, or a long book would use up the 400.
Under the book's title key, `d` is the part (from 1), `p` the seconds into that part, and `s` 1 means
the whole book is finished. Podcast episodes and one-file books are kept like films.

## Between the screens and the player

`app/store.js` (player's owner) exports `store`, an `EventTarget`:
- `await store.start()`: reads people, picks up the last person on this phone.
- `store.known`: false until the board has said who there is, so an empty `people` can be told
  from no answer. `store.refresh()` asks again. `store.current()`: whether the places are the
  board's latest; until they are the player saves nothing, then moves to a newer place.
- `store.people`, `store.who` (person or null), `await store.choose(id|null)`,
  `await store.savePerson({id,name,face,level})`, `await store.removePerson(id)`.
- `store.progress(path)` -> `{p,d,s,t}` or null (a Map lookup, call it freely);
  `store.recent()` -> `[path, item]` pairs, newest first.
- `store.note(path, {p,d,s})` keeps it on the phone at once and sends it when due;
  `store.forget(path)`; `store.flush()`.
- `store.list` (array of title keys), `await store.toggleList(key)`.
- `store.offline` true while the board can't save. Fires `change` after anything changes,
  with `event.detail.what` = `people|who|progress|list|offline`.
Finished = under 60 s or 3 % left (whichever is longer, at most 5 minutes, and never
more than the last quarter).

`app/player.js` exports `openPlayer({ items, index, from, onClose, onChange })`:
`items` is `[{path, src, title, sub, still, subs:[{src,label,lang}]}]` (a film is one item, a
show is all its episodes in order); `src` is the m3u8 or mp4 address; `from` is a place in
seconds or null for the saved one. It must be called straight from a tap, so playback may
start with sound. Returns `{close()}`. It owns `#player`, resume, next episode, screen lock,
subtitles, full screen and saving. On a phone held upright a Sideways button turns the player by
style sheet, for iPhones with the rotation lock on; the choice is remembered. An item with `audio: true` plays in an `<audio>` element, which
goes on with an iPhone's screen locked, and has a speed button; it may add `by`, and for a book in
parts `slot` (the title key its place is kept under), `part` and `parts`. `onChange(index)` runs when the episode changes, `onClose(index)` after it has gone.

Router (screens' owner): `#/` home, `#/movies`, `#/shows`, `#/listen`, `#/search`, `#/t/<encoded key>`,
`#/who`. The player adds one history entry, so the phone's Back closes it.

## Stand-in board

`python3 tools/appserver/server.py [--port 8980] [--titles 300] [--slow 4]` serves
`SD_Card_Template` and this API from memory, with a made-up library and short real clips, so
the app can be used without a board.
