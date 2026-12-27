// Audiobooks and podcasts out of the card's index. Fetched only when the card has some, after
// the films, so it isn't part of what the first screen waits for. No DOM, like library.js.
import { natural, same, fold, spaced, tidy, cut, split, pic, PICS, readFacts, factsOf, cleanName } from './library.js';

const SOUND = ['m4b', 'm4a', 'mp3', 'aac', 'flac', 'wav'], SOUND_CANT = new Set('ogg oga opus wma aax aa ape'.split(' '));
const DISC = /^(?:cd|dis[ck]|part|vol(?:ume)?|side)[\s._-]*\d+$/i, DATED = /^(\d{4})-(\d\d)-(\d\d)[\s._-]+(?=\S)/;

function* sounds(entries) {
  const all = new Map();
  let n = 0, cant = 0;
  for (const e of entries) {
    if (++n % 1000 === 0) yield;
    if (e.dir || /(?:^|\/)\./.test(e.path)) continue;
    const [dir, name] = cut(e.path), [stem, ext] = split(name), k = same(dir);
    if (!all.has(k)) all.set(k, { dir, files: new Map(), tracks: [] });
    const f = all.get(k);
    f.files.set(same(name), e.path);
    if (SOUND.includes(ext)) f.tracks.push({ path: e.path, stem, ext }); else if (SOUND_CANT.has(ext)) cant++;
  }
  for (const f of all.values()) f.tracks.sort((a, b) => natural.compare(a.path, b.path));
  return { all, cant };
}
/** A cover by its usual names, or the only picture in the folder. */
const coverIn = (f, ...stems) => {
  const p = pic(f, ...stems, 'cover', 'folder', 'poster');
  if (p || !f) return p;
  const pics = [...f.files.values()].filter(x => PICS.includes(split(x)[1]));
  return pics.length === 1 ? pics[0] : null;
};
const heard = (key, k, name, x, poster, eps) => ({
  key, k, t: x.t || name.t, y: x.y || name.y, mins: null, r: x.r, g: x.g, plot: x.plot, added: x.added, poster, wide: null,
  by: x.by, seasons: [{ s: null, name: '' }], eps,
});
const part = (path, t, a, by) => ({ path, hls: false, t: a?.t || t, s: 0, n: null, n2: null, mins: a?.mins || null, plot: (a?.plot || '').slice(0, 180), still: null, subs: [], on: a?.added || by || 0 });
const aboutOf = fx => {
  const m = new Map();
  if (fx?.episodes && typeof fx.episodes === 'object') for (const p of Object.keys(fx.episodes)) m.set(same(p), factsOf(fx.episodes[p]));
  return m;
};
/** "03 - The Door" in "The House" to "The Door"; '' when the file is only numbered. */
const trackName = (stem, book) => {
  const low = book.toLowerCase(), number = x => tidy(x.replace(/^(?:track\s*)?\d{1,3}(?:\s*of\s*\d+)?(?:\s*[-–.:)]\s*|\s+|$)/i, ''));
  const title = x => (x.toLowerCase().startsWith(low) && !/^[\p{L}\p{N}]/u.test(x.slice(book.length)) ? tidy(x.slice(book.length)) : null);
  const s = tidy(spaced(stem)), cutFirst = title(s);
  if (cutFirst !== null) return number(cutFirst);
  const rest = number(s), after = title(rest);
  return after === null ? rest : number(after);
};

/** One folder of files is one book, its CD 1, CD 2 folders included. Each .m4b is a book of its
    own unless they are numbered. A folder around books is the author. */
export function* bookSteps(entries, facts, root = '/Audiobooks') {
  const { all, cant } = yield* sounds(entries), known = readFacts(facts), titles = [], sets = new Map(), top = same(root);
  const add = (key, dir, tracks, stem) => {
    const k = same(key);
    if (!sets.has(k)) sets.set(k, { key, dir, tracks: [], stem });
    sets.get(k).tracks.push(...tracks);
  };
  for (const f of all.values()) {
    if (!f.tracks.length) continue;
    const [up, own] = cut(f.dir), loose = same(f.dir) === top;
    if (!loose && DISC.test(spaced(own)) && same(up) !== top) { add(up, up, f.tracks); continue; }
    // one .m4b in "Sam Rook" is a book by Sam Rook, unless the two names say the same
    const alone = t => f.tracks.length > 1 || (same(up) === top && !fold(t.stem).includes(fold(own)) && !fold(own).includes(fold(t.stem)));
    const single = f.tracks.filter(t => loose || (t.ext === 'm4b' && !/^\d|\d$/.test(t.stem.trim()) && alone(t)));
    for (const t of single) add(t.path, f.dir, [t], t.stem);
    const rest = f.tracks.filter(t => !single.includes(t));
    if (rest.length) add(f.dir, f.dir, rest);
  }
  for (const b of sets.values()) {
    yield;
    const fx = known.get(same(b.key)), x = factsOf(fx), about = aboutOf(fx), f = all.get(same(b.dir)), name = cleanName(b.stem ?? cut(b.key)[1]);
    b.tracks.sort((p, q) => natural.compare(p.path, q.path));
    const author = b.stem ? b.dir : cut(b.dir)[0];
    x.by ||= author.length > root.length ? spaced(cut(author)[1]) : '';
    const poster = b.stem ? pic(f, b.stem) || (same(b.dir) === top ? null : coverIn(f)) : coverIn(f, cut(b.dir)[1]) || coverIn(all.get(same(cut(b.tracks[0].path)[0])));
    titles.push(heard(b.key, 'book', name, x, poster, b.tracks.map(t => part(t.path, b.tracks.length > 1 ? trackName(t.stem, name.t) : '', about.get(same(t.path))))));
  }
  return { titles, skipped: cant };
}

/** Each folder in /Podcasts is a podcast. Newest first, by the date its file name starts with
    or the one in backseat.json; "order":"old" turns it round for a story told in parts. */
export function* podSteps(entries, facts, root = '/Podcasts') {
  const { all, cant } = yield* sounds(entries), known = readFacts(facts), titles = [], sets = new Map(), depth = root.split('/').length;
  for (const f of all.values()) for (const t of f.tracks) {
    const key = t.path.split('/').slice(0, depth + 1).join('/'), k = same(key);
    if (!sets.has(k)) sets.set(k, { key, tracks: [] });
    sets.get(k).tracks.push(t);
  }
  for (const p of sets.values()) {
    yield;
    const fx = known.get(same(p.key)), x = factsOf(fx), about = aboutOf(fx), own = cut(p.key)[1], stem = p.tracks[0].path === p.key ? split(own)[0] : own;
    const eps = p.tracks.map(t => {
      const m = DATED.exec(t.stem);
      return part(t.path, tidy(spaced(m ? t.stem.slice(m[0].length) : t.stem)), about.get(same(t.path)), m ? Date.UTC(+m[1], m[2] - 1, +m[3], 12) / 1000 : 0);
    }).sort((a, b) => b.on - a.on || natural.compare(b.path, a.path));
    if (fx?.order === 'old') eps.reverse();
    titles.push(heard(p.key, 'pod', cleanName(stem), x, coverIn(all.get(same(p.key)), own), eps));
  }
  return { titles, skipped: cant };
}
