// The card's index turned into films, shows, seasons and episodes. No DOM in here, so
// tools/apptest/library.test.mjs can run it in plain node.

/* ---------- text that is safe to put in a page ---------- */
const CODES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => CODES[c]);
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
export const safe = s => new Safe(s);
const put = v => v instanceof Safe ? v.s : Array.isArray(v) ? v.map(put).join('') : v == null || v === false ? '' : esc(v);
/** html`<b>${name}</b>`: everything filled in is escaped, unless it came from html`` itself. */
export const html = (parts, ...vals) => {
  let out = parts[0];
  for (let i = 0; i < vals.length; i++) out += put(vals[i]) + parts[i + 1];
  return new Safe(out);
};

/* ---------- addresses ---------- */
export const media = path => '/media?file=' + encodeURIComponent(path);
export const direct = path => path.split('/').map(encodeURIComponent).join('/');
export const routeOf = key => '/t/' + encodeURIComponent(key);

export const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const same = s => s.normalize('NFC').toLowerCase();
export const fold = s => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/* ---------- reading the index ---------- */
const clean = s => typeof s === 'string' && s.length > 0 && !/[\u0000-\u001f\ufffd]/.test(s);

/** NDJSON to [{path, dir}]. A damaged line is skipped. Yields now and then so the caller can pause. */
export function* parseSteps(text, root) {
  const out = [];
  let at = 0, first = true, n = 0;
  while (at < text.length) {
    let end = text.indexOf('\n', at);
    if (end < 0) end = text.length;
    const line = text.slice(at, end).trim();
    at = end + 1;
    if (!line) continue;
    if (++n % 250 === 0) yield;
    let e = null;
    try { e = JSON.parse(line); } catch {
      const brace = line.indexOf('{', 1);
      if (brace > 0) try { e = JSON.parse(line.slice(brace)); } catch { /* lost */ }
    }
    const wasFirst = first;
    first = false;
    if (!e || typeof e !== 'object') continue;
    if (wasFirst && !e.t) continue;                          // the header
    const path = clean(e.p) ? e.p : e.p === undefined && clean(e.n) ? root + '/' + e.n : null;
    if (!path) continue;
    out.push({ path: ('/' + path).replace(/\/+/g, '/').replace(/(.)\/$/, '$1'), dir: e.t === 'd' });
  }
  return out;
}

/* ---------- names ---------- */
const TAG = /[\s.(\-]+(?:2160p|1080[pi]|720p|576p|480p|4k|uhd|hdr(?:10)?|blu-?ray|b[dr]rip|web-?(?:dl|rip)|hdtv|dvd(?:rip|scr)?|x26[45]|h\.?26[45]|hevc|xvid|aac(?:2\.0)?|ac3|dts|10bit|remux|proper|repack)(?=$|[\s.)\-])/i;
const okYear = y => y >= 1890 && y <= 2039;
export const spaced = s => {
  s = s.replace(/_+/g, ' ');
  if (!/\s/.test(s) && /\./.test(s)) s = s.replace(/(^|\.)((?:\p{L}\.){2,})/gu, (m, a, b) => (a ? ' ' : '') + b.replace(/\./g, '\u0001') + '.')
    .replace(/\.+/g, ' ').replace(/\u0001/g, '.');
  return s.replace(/\s+/g, ' ').trim();
};
export const tidy = s => s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ').replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').replace(/^[\s\-–_,:]+|[\s\-–_,:]+$/g, '');

/** "Up.2009.1080p.x264" or "Up (2009)" to {t:"Up", y:2009}. A bare year stays in the title
    unless the name is plainly a release name: "Wonder Woman 1984" is a title. */
export function cleanName(stem) {
  const release = !/\s/.test(stem) && /\./.test(stem);
  let s = spaced(stem), y = null, m, last = null;
  for (const re = /[([](\d{4})[)\]]/g; (m = re.exec(s));) if (okYear(+m[1]) && tidy(s.slice(0, m.index))) last = m;
  if (last) { y = +last[1]; s = s.slice(0, last.index); }
  const tag = TAG.exec(s);
  if (tag && tidy(s.slice(0, tag.index))) s = s.slice(0, tag.index);
  if (!y && (tag || release) && (m = /^(.*\S)\s+(\d{4})$/.exec(tidy(s))) && okYear(+m[2])) { s = m[1]; y = +m[2]; }
  s = tidy(s);
  if ((m = /^(.+), (The|A|An)$/i.exec(s))) s = m[2] + ' ' + m[1];
  return { t: s || stem, y };
}

/** Season, episode and title from a file name. Whatever isn't there stays null or ''. */
export function parseEpisode(stem, show = '') {
  const s = spaced(stem).replace(/\{[^}]*\}/g, ' ').trim();
  const out = { s: null, n: null, n2: null, t: '' };
  const head = x => {                                       // a name with the show's own name taken off the front
    x = tidy(x);
    const w = show && x.toLowerCase().startsWith(show.toLowerCase()) && !/^[\p{L}\p{N}]/u.test(x.slice(show.length)) ? x.slice(show.length) : x;
    return tidy(w.replace(/^\s*\(\d{4}\)/, ''));
  };
  const name = x => { const t = TAG.exec(' ' + x); return tidy(t ? (' ' + x).slice(0, t.index) : x).replace(/^\.\s*/, ''); };
  let m;
  if ((m = /(?:^|[\s\-[(])s(\d{1,4})[\s-]*e(\d{1,4})(?:[\s]*-?[\s]*e(\d{1,4})|-(\d{1,3})(?![\dp]))?/i.exec(s))) {
    out.s = +m[1]; out.n = +m[2]; out.n2 = m[3] || m[4] ? +(m[3] || m[4]) : null;
  } else if ((m = /(?:^|[\s\-[(])(\d{1,2})x(\d{2,3})(?:-(?:\d{1,2}x)?(\d{2,3}))?(?!\d)/i.exec(s))) {
    out.s = +m[1]; out.n = +m[2]; out.n2 = m[3] ? +m[3] : null;
  } else if ((m = /(?:^|[\s\-(])(?:(?:episode|ep\.?)\s*|e)(\d{1,4})(?!\d)/i.exec(s))) out.n = +m[1];
  if (m) {
    out.t = name(s.slice(m.index + m[0].length).replace(/^[\])]/, '')) || name(head(s.slice(0, m.index)));
    if (/^(?:season|series)\s*\d+$/i.test(out.t)) out.t = '';
    return out;
  }
  const rest = head(s);
  if ((m = /^(\d{1,3})(?:\s*[-–.:)]\s*(\S.*)?|)$/.exec(rest) || /^(0\d{1,2})\s+(.+)$/.exec(rest))) {
    out.n = +m[1]; out.t = name(m[2] || '');
  } else out.t = name(rest) || name(s) || stem;
  return out;
}

const seasonOf = seg => {
  const s = spaced(seg);
  if (/^(?:specials?|extras?)$/i.test(s)) return 0;
  const m = /(?:^|[\s\-(])(?:season|series|staffel|saison|temporada|stagione)\s*(\d{1,4})\b/i.exec(s) || /(?:^|[\s\-])s(\d{1,3})$/i.exec(s) || /^(\d{1,2})$/.exec(s);
  return m ? +m[1] : null;
};

/* ---------- files that belong together ---------- */
const PLAYS = ['mp4', 'm4v', 'mov'], CANT = new Set('mkv avi wmv webm ts m2ts mts flv mpg mpeg vob divx ogv 3gp'.split(' '));
export const PICS = ['jpg', 'jpeg', 'png', 'webp'];
const ASIDE = /^(?:extras?|featurettes?|trailers?|samples?|behind the scenes|deleted scenes|interviews)$/i;
export const cut = p => { const i = p.lastIndexOf('/'); return [p.slice(0, i), p.slice(i + 1)]; };
export const split = n => { const i = n.lastIndexOf('.'); return i > 0 ? [n.slice(0, i), n.slice(i + 1).toLowerCase()] : [n, '']; };

function* folders(entries) {
  const all = new Map();
  let n = 0;
  for (const e of entries) {
    if (++n % 1000 === 0) yield;
    if (e.dir) continue;
    const [dir, name] = cut(e.path);
    if (/(?:^|\/)\./.test(e.path)) continue;
    const k = same(dir);
    let f = all.get(k);
    if (!f) all.set(k, f = { dir, files: new Map(), subs: [], vids: [], cant: 0 });
    f.files.set(same(name), e.path);
  }
  for (const f of all.values()) {
    const vids = new Map(), cant = new Set(), aside = f.dir.split('/').slice(3).some(s => ASIDE.test(s));
    for (const path of f.files.values()) {
      if (++n % 1000 === 0) yield;
      const name = cut(path)[1], [stem, ext] = split(name), k = same(stem);
      if (ext === 'vtt' || ext === 'srt') { f.subs.push({ path, k, ext }); continue; }
      const rank = PLAYS.indexOf(ext);
      if (rank < 0 && !CANT.has(ext)) continue;
      if (aside || /-(?:trailer|sample|featurette|behindthescenes|deleted|interview)$/i.test(stem) || k === 'sample') continue;
      const side = /^(.+)\.(?:sub|pieces)\d*(?:\..*)?$/.exec(k);
      if (side && PLAYS.some(x => f.files.has(side[1] + '.' + x))) continue;
      if (rank < 0) { cant.add(k); continue; }
      const had = vids.get(k);
      if (!had || rank < had.rank) vids.set(k, { path, stem, k, rank, hls: f.files.has(k + '.m3u8') });
    }
    f.vids = [...vids.values()];
    for (const k of cant) if (!vids.has(k)) f.cant++;
    f.subs.sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : a.ext === 'vtt' ? -1 : 1);
  }
  return all;
}

export const pic = (f, ...stems) => {
  if (f) for (const s of stems) for (const x of PICS) { const p = f.files.get(same(s) + '.' + x); if (p) return p; }
  return null;
};

let langs = null;
const langName = code => {
  try { langs ||= new Intl.DisplayNames(['en'], { type: 'language' }); const n = langs.of(code); return n === code ? code.toUpperCase() : n; } catch { return code.toUpperCase(); }
};
/** Subtitles beside a plain file: X.srt, X.en.vtt, X.en.sdh.srt. "Up 2.srt" isn't Up's. */
function subsFor(f, vid) {
  if (vid.hls || !f.subs.length) return [];
  const out = [], seen = new Set();
  for (const s of f.subs) {
    if (s.k !== vid.k && !s.k.startsWith(vid.k + '.')) continue;
    if (f.vids.some(v => v !== vid && v.k.length > vid.k.length && (s.k === v.k || s.k.startsWith(v.k + '.')))) continue;
    if (seen.has(s.k)) continue;
    seen.add(s.k);
    const bits = s.k.slice(vid.k.length).split('.').filter(Boolean);
    const lang = bits.find(b => /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(b) && !/^(?:sdh|cc|hi)$/.test(b)) || '';
    const note = bits.some(b => /^(?:sdh|cc)$/.test(b)) ? ' (SDH)' : bits.includes('forced') ? ' (forced)' : '';
    out.push({ path: s.path, label: (lang ? langName(lang) : out.length ? 'Subtitles ' + (out.length + 1) : 'Subtitles') + note, lang: lang || 'en' });
  }
  return out;
}

/* ---------- facts from backseat.json ---------- */
const RATINGS = ['G', 'PG', 'M'];
const str = (v, max) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi ? Math.round(v) : null;
export const readFacts = json => {
  const t = json && typeof json === 'object' && json.titles, map = new Map();
  if (t && typeof t === 'object') for (const k of Object.keys(t)) if (t[k] && typeof t[k] === 'object') map.set(same(k.replace(/(.)\/$/, '$1')), t[k]);
  return map;
};
export const factsOf = f => ({
  t: str(f?.title, 200),
  y: num(f?.year, 1870, 2100),
  mins: num(f?.mins, 1, 1500),
  r: RATINGS.includes(f?.rating) ? f.rating : null,
  g: (Array.isArray(f?.genres) ? f.genres : []).map(x => str(x, 30)).filter(Boolean).slice(0, 5),
  plot: str(f?.plot, 1200),
  added: num(f?.added, 1, 1e11) || 0,
  by: str(f?.by, 80),
});

/* ---------- films ---------- */
/** root is /Movies. Returns {titles, skipped}: skipped counts videos an iPhone can't play. */
export function* filmSteps(entries, facts, root = '/Movies') {
  const map = yield* folders(entries), known = readFacts(facts), titles = [];
  let skipped = 0;
  for (const f of map.values()) {
    skipped += f.cant;
    const own = f.vids.length === 1 && same(f.dir) !== same(root), folder = own ? cleanName(cut(f.dir)[1]) : null;
    for (const v of f.vids) {
      if (titles.length % 100 === 99) yield;
      const x = factsOf(known.get(same(v.path)));
      let name = cleanName(v.stem);
      if (folder && (/^(?:movie|video|film|index|main|title[\s_]?t?\d+)$/i.test(name.t) || (!name.y && fold(name.t) === fold(folder.t)))) name = folder;
      titles.push({
        key: v.path, k: 'movie', t: x.t || name.t, y: x.y || name.y, mins: x.mins, r: x.r, g: x.g, plot: x.plot, added: x.added,
        poster: pic(f, v.stem, v.stem + '-poster') || (own ? pic(f, 'poster', 'folder', 'cover') : null),
        wide: pic(f, v.stem + '.wide', v.stem + '-fanart') || (own ? pic(f, 'wide', 'fanart', 'backdrop') : null),
        seasons: [], eps: [{ path: v.path, hls: v.hls, t: '', s: 0, n: null, n2: null, mins: x.mins, plot: '', still: null, subs: subsFor(f, v) }],
      });
    }
  }
  return { titles, skipped };
}

/* ---------- shows ---------- */
export function* showSteps(entries, facts, root = '/Shows') {
  const map = yield* folders(entries), known = readFacts(facts), shows = new Map(), depth = root.split('/').length;
  const loose = map.get(same(root));
  let skipped = 0, n = 0;
  const show = (key, t, y) => {
    const k = same(key);
    if (!shows.has(k)) shows.set(k, { key, t, y, dir: map.get(k), raw: [] });
    return shows.get(k);
  };
  for (const f of map.values()) {
    if (f === loose) continue;
    skipped += f.cant;
    if (!f.vids.length) continue;
    const segs = f.dir.split('/'), top = segs[depth], name = cleanName(top);
    const sh = show(segs.slice(0, depth + 1).join('/'), name.t, name.y), inner = segs.slice(depth + 1);
    let season = null;
    for (const seg of inner) { const s = seasonOf(seg); if (s != null) season = s; }
    for (const v of f.vids) {
      if (++n % 250 === 0) yield;
      sh.raw.push({ v, f, e: parseEpisode(v.stem, name.t), season, folder: inner.length && season == null ? spaced(inner[inner.length - 1]) : '' });
    }
  }
  if (loose) {                                                // "Show S01E02.mp4" straight in /Shows
    skipped += loose.cant;
    for (const v of loose.vids) {
      const m = /^(.*?)[\s._\-([]*(?:s\d{1,4}[\s._-]*e\d|\d{1,2}x\d{2})/i.exec(v.stem), name = cleanName((m && m[1]) || v.stem);
      const home = m && m[1] ? [...shows.values()].find(s => fold(s.t) === fold(name.t)) : null;
      (home || show(m && m[1] ? root + '/' + name.t : v.path, name.t, name.y)).raw.push({ v, f: loose, e: m ? parseEpisode(v.stem, name.t) : { s: null, n: null, n2: null, t: '' }, season: null, folder: '' });
    }
  }
  const titles = [];
  for (const sh of shows.values()) {
    yield;
    const fx = known.get(same(sh.key)), x = factsOf(fx), about = new Map();
    if (fx?.episodes && typeof fx.episodes === 'object') for (const p of Object.keys(fx.episodes)) about.set(same(p), factsOf(fx.episodes[p]));
    const seasons = new Map(), dirName = cut(sh.key)[1];
    for (const r of sh.raw) {
      const s = r.e.s ?? r.season, k = s != null ? 's' + s : 'f' + same(r.folder);
      if (!seasons.has(k)) seasons.set(k, { s, name: s === 0 ? 'Specials' : s != null ? 'Season ' + s : r.folder || 'Episodes', raw: [] });
      seasons.get(k).raw.push(r);
    }
    const order = x => x.s === 0 ? 1e6 : x.s ?? 1e5;
    const list = [...seasons.values()].sort((a, b) => order(a) - order(b) || natural.compare(a.name, b.name));
    const eps = [];
    list.forEach((se, i) => {
      se.raw.sort((a, b) => (a.e.n ?? 1e6) - (b.e.n ?? 1e6) || natural.compare(a.v.path, b.v.path));
      for (const { v, f, e } of se.raw) {
        const a = about.get(same(v.path));
        eps.push({
          path: v.path, hls: v.hls, t: a?.t || e.t, s: i, n: e.n, n2: e.n2, mins: a?.mins || x.mins, plot: (a?.plot || '').slice(0, 180),
          still: pic(f, v.stem, v.stem + '-thumb'), subs: subsFor(f, v),
        });
      }
    });
    const flat = same(dirName).replace(/\s+/g, '-'), low = same(dirName).replace(/\s+/g, '_');
    titles.push({
      key: sh.key, k: 'show', t: x.t || sh.t, y: x.y || sh.y, mins: null, r: x.r, g: x.g, plot: x.plot, added: x.added,
      poster: pic(sh.dir, 'poster', 'folder', 'cover', dirName) || pic(loose, dirName, flat, low),
      wide: pic(sh.dir, 'wide', dirName + '.wide', 'fanart', 'backdrop'),
      seasons: list.map(({ s, name }) => ({ s, name })), eps,
    });
  }
  return { titles, skipped };
}

/* ---------- audiobooks and podcasts (read by listen.js) ---------- */
export const isAudio = t => t.k === 'book' || t.k === 'pod';
/** A book in many files keeps one place for the whole book, under its own key: d is the part. */
export const oneSlot = t => t.k === 'book' && t.eps.length > 1;

/** Runs one of the *Steps above to the end in one go. */
export const runNow = gen => { let r; do r = gen.next(); while (!r.done); return r.value; };

/* ---------- a small copy for the phone ---------- */
const FIELDS = ['key', 'k', 't', 'y', 'mins', 'r', 'g', 'plot', 'added', 'poster', 'wide', 'by'];
/** Plain arrays, with each show's folder left out of its episodes' paths. */
export const pack = titles => titles.map(t => {
  const base = t.k !== 'movie' ? t.key : cut(t.key)[0], sh = p => p && p.startsWith(base + '/') ? '.' + p.slice(base.length) : p;
  return [...FIELDS.map(f => f === 'key' || !(f === 'poster' || f === 'wide') ? t[f] : sh(t[f])), t.seasons.map(s => [s.s, s.name]),
    t.eps.map(e => {
      const stem = split(e.path)[0];
      const row = [sh(e.path), e.hls ? 1 : 0, e.t, e.s, e.n, e.mins, e.still === stem + '.jpg' ? 1 : sh(e.still), e.n2, e.plot, e.subs.map(s => [sh(s.path), s.label, s.lang]), e.on];
      while (row.length > 5 && (!row[row.length - 1] || row[row.length - 1].length === 0)) row.pop();
      return row;
    })];
});
export const unpack = rows => rows.map(r => {
  const t = {};
  FIELDS.forEach((f, i) => { t[f] = r[i]; });
  if (t.by === null) delete t.by;
  const base = t.k !== 'movie' ? t.key : cut(t.key)[0], full = p => typeof p === 'string' && p[0] === '.' ? base + p.slice(1) : p ?? null;
  t.poster = full(t.poster); t.wide = full(t.wide);
  t.seasons = r[FIELDS.length].map(([s, name]) => ({ s, name }));
  t.eps = r[FIELDS.length + 1].map(e => {
    const path = full(e[0]);
    return { path, hls: !!e[1], t: e[2], s: e[3], n: e[4] ?? null, mins: e[5] ?? null, still: e[6] === 1 ? split(path)[0] + '.jpg' : full(e[6]),
      n2: e[7] ?? null, plot: e[8] ?? '', subs: (e[9] || []).map(([p, label, lang]) => ({ path: full(p), label, lang })), ...(e[10] ? { on: e[10] } : {}) };
  });
  return t;
});

/* ---------- questions the screens ask ---------- */
const RANK = { G: 0, PG: 1, M: 2 };
/** Level 2 sees everything; without a rating nobody else does. */
export const allowed = (t, level) => level >= 2 || (t.r != null && RANK[t.r] <= level);

const sortName = t => t.t.replace(/^(?:the|an?)\s+(?=\S)/i, '');
export const byName = (a, b) => natural.compare(sortName(a), sortName(b)) || natural.compare(a.key, b.key);
export const byAdded = (a, b) => b.added - a.added || byName(a, b);
/** Films by length, shows by one episode. No length goes last. */
export const oneSitting = t => t.k === 'movie' ? t.mins : t.eps.find(e => e.mins)?.mins ?? null;
export const byLength = (a, b) => (oneSitting(a) ?? 1e9) - (oneSitting(b) ?? 1e9) || byName(a, b);
export const genresOf = titles => {
  const n = new Map();
  for (const t of titles) for (const g of t.g) n.set(g, (n.get(g) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || natural.compare(a[0], b[0])).map(x => x[0]);
};

/** Where this person is in a title: {live, done, i, pos, at, len}. get(path) is store.progress.
    i is the episode to play; live means part way through, or the next one is waiting. */
export function stateOf(t, get) {
  if (t.k === 'movie') {
    const p = get(t.key), len = p?.d || (t.mins || 0) * 60;
    return { live: !!p && p.s === 0 && p.p > 0, done: !!p && p.s === 1, i: 0, pos: p && p.s === 0 ? p.p : 0, at: p?.t || 0, len };
  }
  if (oneSlot(t)) {
    const x = get(t.key), n = t.eps.length, done = x?.s === 1, i = x && !done ? Math.min(n, Math.max(1, x.d)) - 1 : 0, pos = x && !done ? x.p : 0;
    const len = (t.eps[i].mins || 0) * 60, all = t.eps.every(e => e.mins);
    return { live: !!x && !done && (pos > 0 || i > 0), done, i, pos, at: x?.t || 0, len, share: (i + (len ? Math.min(1, pos / len) : 0)) / n,
      left: all ? Math.max(60, t.eps.slice(i).reduce((a, e) => a + e.mins * 60, -pos)) : 0 };
  }
  if (t.k === 'pod') {                                        // the one they're part way through, or the first not heard
    const got = t.eps.map(e => get(e.path)), on = got.map((p, i) => [p, i]).filter(([p]) => p?.s === 0 && p.p > 0).sort((a, b) => b[0].t - a[0].t)[0];
    const i = on ? on[1] : Math.max(0, got.findIndex(p => p?.s !== 1)), p = got[i];
    return { live: !!on, done: got.every(p => p?.s === 1), i, pos: on ? p.p : 0, at: p?.t || 0, len: p?.d || (t.eps[i].mins || 0) * 60 };
  }
  let last = -1, at = -1, seen = 0;
  const got = t.eps.map((e, i) => {
    const p = get(e.path);
    if (p) { if (p.t > at || (p.t === at && i > last)) { last = i; at = p.t; } if (p.s === 1) seen++; }
    return p;
  });
  const done = seen === t.eps.length && seen > 0;
  let i = 0, live = false;
  if (last >= 0 && !done) {
    if (got[last].s === 0) { i = last; live = got[last].p > 0 || last > 0; }
    else {
      i = got.findIndex((p, j) => j > last && p?.s !== 1);
      live = i > 0;
      if (i < 0) i = got.findIndex(p => p?.s !== 1);
    }
  }
  const p = got[i];
  return { live, done, i, pos: p && p.s === 0 ? p.p : 0, at: Math.max(at, 0), len: p?.d || (t.eps[i].mins || 0) * 60 };
}

/** One part or episode for its row: {done, pos, len}. */
export function epStateOf(t, i, st, get) {
  if (oneSlot(t)) return { done: st.done || i < st.i, pos: i === st.i ? st.pos : 0, len: (t.eps[i].mins || 0) * 60 };
  const p = get(t.eps[i].path);
  return { done: p?.s === 1, pos: p && p.s === 0 ? p.p : 0, len: p?.d || 0 };
}

/** What fits in a drive of so many minutes: [{t, mins, eps}], unwatched and longest first. */
export function fits(titles, get, drive) {
  const out = [];
  for (const t of titles) {
    const st = stateOf(t, get);
    if (t.k === 'movie') {
      if (!t.mins) continue;
      const mins = Math.max(1, Math.round(t.mins - st.pos / 60));
      if (mins <= drive) out.push({ t, mins, eps: 0, left: st.pos > 0, done: st.done });
    } else {
      let mins = 0, n = 0;
      for (let i = st.i; i < t.eps.length; i++) {
        const m = t.eps[i].mins;
        if (!m) break;
        const need = i === st.i ? Math.max(1, Math.round(m - st.pos / 60)) : m;
        if (mins + need > drive) break;
        mins += need; n++;
      }
      if (n) out.push({ t, mins, eps: n, left: false, done: st.done });
    }
  }
  return out.sort((a, b) => a.done - b.done || b.mins - a.mins || byName(a.t, b.t));
}

const folded = new WeakMap();
const hay = t => {
  let h = folded.get(t);
  if (!h) folded.set(t, h = { t: fold(t.t), g: [...t.g, t.by || ''].map(fold), e: null });
  return h;
};
/** [{t, ep}]: ep is the episode that matched, when the show's own name didn't. */
export function search(titles, q) {
  const words = fold(q).split(' ').filter(Boolean), out = [];
  if (!words.length) return out;
  const all = words.join(' ');
  for (const t of titles) {
    const h = hay(t);
    let score = h.t.startsWith(all) ? 0 : (' ' + h.t).includes(' ' + all) ? 1 : words.every(w => h.t.includes(w)) ? 2 : h.g.some(g => g.startsWith(all)) ? 3 : -1, ep = null;
    if (score < 0 && t.k !== 'movie' && all.length > 1) {
      h.e ||= t.eps.map(e => fold(e.t));
      const i = h.e.findIndex(e => words.every(w => e.includes(w)));
      if (i >= 0) { score = 4; ep = t.eps[i]; }
    }
    if (score >= 0) out.push({ t, ep, score });
  }
  return out.sort((a, b) => a.score - b.score || byName(a.t, b.t));
}

export const alike = (titles, t, max = 12) => titles.filter(x => x !== t && isAudio(x) === isAudio(t)).map(x => [x, x.g.filter(g => t.g.includes(g)).length])
  .filter(x => x[1]).sort((a, b) => b[1] - a[1] || (b[0].r === t.r) - (a[0].r === t.r) || byName(a[0], b[0])).slice(0, max).map(x => x[0]);

/* ---------- words ---------- */
export const time = m => { m = Math.max(1, Math.round(m)); return m < 60 ? m + ' min' : Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + m % 60 + 'm' : ''); };
export const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
const total = t => t.eps.every(e => e.mins) ? t.eps.reduce((n, e) => n + e.mins, 0) : 0;
export const day = s => new Date(s * 1000).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', ...(new Date(s * 1000).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
export const span = t => t.k === 'book' ? (total(t) ? time(total(t)) : t.eps.length > 1 ? plural(t.eps.length, 'part') : '') : t.k === 'movie' ? (t.mins ? time(t.mins) : '') : t.seasons.length > 1 ? plural(t.seasons.length, 'season') : plural(t.eps.length, 'episode');
export const code = (t, i) => {
  const e = t.eps[i], s = t.seasons[e.s]?.s;
  if (t.k === 'book') return t.eps.length > 1 ? `Part ${i + 1} of ${t.eps.length}` : '';
  return e.n == null ? '' : s ? `S${s} E${e.n}` : s === 0 ? `Special ${e.n}` : `Episode ${e.n}`;
};
export const epName = e => {
  const n = e.n == null ? '' : e.n2 ? e.n + '–' + e.n2 : String(e.n);
  return !e.t ? 'Episode ' + (n || '') : n ? `${n}. ${e.t}` : e.t;
};
export const timeLeft = st => st.left ? time(st.left / 60) + ' left' : st.len > st.pos && st.pos > 0 ? time((st.len - st.pos) / 60) + ' left' : '';

/** What the player wants: every episode in order, or the one film. */
export const playlist = t => t.eps.map((e, i) => ({
  path: e.path, ...(isAudio(t) ? { audio: 1, by: t.by, ...(oneSlot(t) ? { slot: t.key, part: i + 1, parts: t.eps.length } : {}) } : {}), src: e.hls ? direct(split(e.path)[0] + '.m3u8') : media(e.path),
  title: t.t, sub: t.k === 'movie' ? (t.y ? String(t.y) : '') : t.k === 'book' ? e.t || code(t, i) || t.by || '' : [code(t, i), e.t].filter(Boolean).join(', '),
  still: e.still || t.wide || t.poster ? media(e.still || t.wide || t.poster) : null,
  subs: e.subs.map(s => ({ src: media(s.path), label: s.label, lang: s.lang })),
}));
