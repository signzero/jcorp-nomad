// Starts the app, keeps the library fresh, moves between screens and answers taps.
import { store } from './store.js';
import { openPlayer } from './player.js';
import { parseSteps, filmSteps, showSteps, pack, unpack, allowed, stateOf, playlist, media, oneSlot } from './library.js';
import * as S from './screens.js';
import { pictures, drop, hold, soon } from './screens-art.js';

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const calm = matchMedia('(prefers-reduced-motion:reduce)');
const main = $('#main'), whoBox = $('#who'), app = $('#app');
const pause = ms => new Promise(r => setTimeout(r, ms));
const remember = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); return true; } catch { return false; } };
const recall = k => { try { return localStorage.getItem(k); } catch { return null; } };

/* ================= the library ================= */
const BOX = 'bslib:2:', TOO_BIG = 1.1e6;                       // letters, about 2 MB of Safari's 5
const STEPS = { Movies: filmSteps, Shows: showSteps, Audiobooks: 'bookSteps', Podcasts: 'podSteps' };
const roots = Object.keys(STEPS);
const lib = Object.fromEntries(roots.map(k => [k, { titles: null, skipped: 0, tags: [], state: 'loading' }]));

function openBox() {
  try { for (const k of Object.keys(localStorage)) if (k.startsWith('bslib:') && !k.startsWith(BOX)) localStorage.removeItem(k); } catch { /* blocked */ }
  for (const k of roots) try {
    const b = JSON.parse(recall(BOX + k));
    if (b) Object.assign(lib[k], { titles: unpack(b.t), skipped: b.s, tags: b.tags });
  } catch { remember(BOX + k, null); }
}
function fillBox(k) {
  const { titles, skipped, tags } = lib[k];
  const text = JSON.stringify({ t: pack(titles), s: skipped, tags });
  // too big for this phone: ask for it again next time rather than keep half of it
  if (text.length > TOO_BIG || !remember(BOX + k, text)) remember(BOX + k, null);
}

/** Lets a long job breathe: at most 8 ms at a time between frames. */
async function gently(job) {
  const line = new MessageChannel();
  for (;;) {
    const t = performance.now();
    let r;
    do r = job.next(); while (!r.done && performance.now() - t < 8);
    if (r.done) { line.port1.close(); return r.value; }
    await new Promise(go => { line.port1.onmessage = go; line.port2.postMessage(0); });
  }
}

const down = () => Object.assign(new Error('no answer'), { down: true });
/** {same} when the tag still fits, {gone} for a 404, {building} for a 202, or {text, tag}. */
async function ask(url, tag) {
  for (let i = 0; ; i++) {
    const stop = new AbortController();
    let timer = setTimeout(() => stop.abort(), 12000);
    try {
      const r = await fetch(url, { cache: 'no-store', signal: stop.signal, headers: tag ? { 'If-None-Match': tag } : {} });
      if (r.status === 503 && i < 4) { await pause(700 * (i + 1) * (1 + Math.random() / 2)); continue; }
      const now = r.headers.get('ETag') || '';
      if (r.status === 304 || (r.ok && tag && now === tag)) { if (r.status !== 304) stop.abort(); return { same: true, tag }; }
      if (r.status === 202) return { building: true };
      if (r.status === 404) return tag === '404' ? { same: true, tag } : { gone: true, tag: '404' };
      if (!r.ok) throw down();
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(), 90000);          // a big index on a busy hotspot
      return { text: await r.text(), tag: now };
    } catch { throw down(); } finally { clearTimeout(timer); }
  }
}

let tried = 0;
// some browsers remember that a script was refused, so a second try asks by another name
const listening = () => import('./listen.js' + (tried ? '?' + tried : '')).catch(() => { tried++; throw down(); });

async function loadRoot(k) {
  const root = '/' + k, me = lib[k], facts = media(root + '/backseat.json'), index = '/api/index?path=' + encodeURIComponent(root);
  const tags = me.titles ? me.tags : [];
  let [ix, fx] = await Promise.all([ask(index, tags[0]), ask(facts, tags[1]).catch(() => ({ failed: true }))]);
  if (ix.building) { me.state = 'building'; return false; }
  if (ix.same && (fx.same || fx.failed)) { me.state = 'ok'; if (fx.failed) throw down(); return false; }
  if (ix.same) ix = await ask(index);
  if (fx.same && fx.tag !== '404') fx = await ask(facts);
  if (fx.failed && me.titles) throw down();                   // don't swap known ratings for none
  let json = null;
  if (fx.text) try { json = JSON.parse(fx.text); } catch { /* a broken file is no facts */ }
  const entries = ix.text ? await gently(parseSteps(ix.text, root)) : [];
  let steps = STEPS[k];
  if (typeof steps === 'string') steps = entries.length ? (await listening())[steps] : function* () { return { titles: [], skipped: 0 }; };
  const got = await gently(steps(entries, json, root));
  Object.assign(me, got, { state: 'ok', tags: [ix.tag, fx.failed ? '' : fx.tag] });
  setTimeout(() => (window.requestIdleCallback || (f => f()))(() => fillBox(k)), 1500);
  if (fx.failed) setTimeout(check, 6000);
  return true;
}

const WAITS = [3, 5, 8, 15, 30];
let checking = null, again = 0, misses = 0, checked = 0, playing = null;
/** Ask the board if anything changed. Runs one at a time and tries again by itself. */
function check() {
  if (playing) return;
  return checking ||= (async () => {
    clearTimeout(again);
    let wait = 0;
    for (const k of roots) {
      const was = lib[k].state;
      try { if (await loadRoot(k) || was !== lib[k].state) changed(); if (lib[k].state === 'building') wait = 4; else if (!wait) misses = 0; }
      catch { lib[k].state = 'down'; wait = WAITS[Math.min(misses++, WAITS.length - 1)]; changed(); break; }
    }
    checked = Date.now();
    checking = null;
    if (wait) again = setTimeout(check, wait * 1000);
  })();
}

/* ================= who and what ================= */
// The page iPhones and Macs open by themselves on joining the Wi-Fi: it forgets everything
// when it closes and leaves no way back in. Only there is "Safari" missing from the name
// (and in the app kept on the Home Screen, which is fine).
let sheet = /iPhone|iPad|Macintosh/.test(navigator.userAgent) && /AppleWebKit/.test(navigator.userAgent) && !/Safari|Chrome/.test(navigator.userAgent) && !navigator.standalone && !matchMedia('(display-mode:standalone)').matches;
let guest = false, ed = null, manage = false, drive = 90, sort = 'new', genre = '', q = '', season = {}, view = null, route = null;
const inside = () => !!store.who || guest;
const day = new Date().toDateString();

function context() {
  const who = store.who, level = who ? who.level : 2, admin = level > 2 || (!!who && level === 2 && !store.people.some(p => p.level > 2)), seen = new Map(), get = p => store.progress(p);
  const all = roots.flatMap(k => lib[k].titles || []);
  return {
    titles: all.filter(t => allowed(t, level)), any: all.length, unrated: all.filter(t => !t.r).length, skipped: roots.reduce((n, k) => n + lib[k].skipped, 0),
    who, level, admin, known: store.known, name: who?.name || '', face: who ? who.face : 5, people: store.people, list: store.list, get, day, drive, sort, genre, q, manage,
    at: t => { let s = seen.get(t); if (!s) seen.set(t, s = stateOf(t, get)); return s; },
    rows: new Map(),
    shown: (id, n) => Math.max(n, view.counts[id] || 0),
    atLeast: (id, n) => { if (n > (view.counts[id] || 0)) view.counts[id] = n; },
  };
}
const status = () => {
  const s = roots.map(k => lib[k].state);
  return s.includes('building') ? 'building' : s.includes('down') ? 'down' : s.includes('loading') ? 'loading' : 'ok';
};

/* ================= moving about ================= */
const views = new Map();
const newView = () => ({ y: 0, left: {}, counts: {}, back: null });
let c = null, tag = 0, depth = 0;
const hash = () => { const i = location.href.indexOf('#'); return i < 0 ? '/' : location.href.slice(i + 1) || '/'; };
const parts = r => r.replace(/^\/+/, '').split('/');
const keyOf = r => { try { return decodeURIComponent(parts(r)[1] || ''); } catch { return ''; } };
const box = () => inside() && parts(route)[0] !== 'who' ? main : whoBox;

function keepView() {
  if (!view) return;
  view.y = scrollY;
  for (const el of $$('[data-row]')) if (el.scrollLeft) view.left[el.dataset.row] = el.scrollLeft; else delete view.left[el.dataset.row];
  view.tall = [...main.querySelectorAll('.home>section')].map(x => x.offsetHeight - parseFloat(getComputedStyle(x).paddingTop));
}
function stamp(d) {                                           // names this history entry, so its place can be found again
  depth = d;
  tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  history.replaceState({ v: tag, d }, '');
  views.set(tag, view = newView());
  if (views.size > 60) views.delete(views.keys().next().value);
}
function go(to, { replace = false, from = null } = {}) {
  if (to === route && !replace) { scrollTo({ top: 0, behavior: calm.matches ? 'auto' : 'smooth' }); return; }
  keepView();
  if (view) view.back = from;
  history[replace ? 'replaceState' : 'pushState'](null, '', '#' + to);
  stamp(replace ? depth : depth + 1);
  show(true);
}
const back = () => { if (depth > 0) history.back(); else go('/', { replace: true }); };

addEventListener('popstate', e => {
  const s = e.state, r = hash();
  if (playing || (s?.v === tag && r === route)) return;       // the player's own entry
  if (!s?.v && r === route) return;
  keepView();
  if (s?.v && views.has(s.v)) { tag = s.v; depth = s.d; view = views.get(tag); }
  else if (s?.v) { tag = s.v; depth = s.d; views.set(tag, view = newView()); }
  else stamp(depth + 1);
  show(true);
});

/** Draw the current address. moved: a new screen, not the same one with newer facts. */
function show(moved) {
  route = hash();
  if (guest && store.people.length) guest = false;             // "Just watch" was for when nobody was known
  const [r, rest] = parts(route), onWho = sheet || r === 'who' || !inside();
  $('#toast').hidden = $('#toast').hidden || moved;
  c = context();
  if (onWho && store.known && !store.people.length && !ed) ed = { id: 0, old: '', name: '', face: 0, level: 3, first: true };
  if (!onWho && ed) ed = null;
  if (moved && !onWho) manage = false;
  whoBox.hidden = !onWho; app.hidden = onWho;
  const into = onWho ? whoBox : main;
  drop(main);
  let name = '';
  if (onWho) { into.innerHTML = String(sheet ? S.sheet(location.host) : ed ? S.editor(c, ed) : store.known ? S.people(c) : S.notice('nobody', c)); main.textContent = ''; name = "Who's watching"; }
  else {
    const t = r === 't' ? c.titles.find(x => x.key === keyOf(route)) : null, st = status(), late = st !== 'ok' && !(r === 't' && t);
    let out;
    if (!c.any || (r === 't' && !t && late)) out = st === 'loading' ? S.waiting() : S.notice(st === 'ok' ? 'empty' : st, c);
    else if (r === 't') out = t ? S.title(c, t, season[t.key]) : S.notice('gone', c);
    else if (!c.titles.length) out = st === 'loading' ? S.waiting() : S.notice(st === 'ok' ? 'level' : st, c);
    else out = r === 'movies' ? S.browse(c, 'movie') : r === 'shows' ? S.browse(c, 'show') : r === 'listen' ? S.listen(c) : r === 'search' ? S.finder(c) : S.home(c);
    into.innerHTML = String(out);
    name = t ? t.t : { movies: 'Movies', shows: 'Shows', listen: 'Listen', search: 'Search' }[r] || '';
    const tab = r === 't' ? null : ['movies', 'shows', 'listen', 'search'].includes(r) ? r : '';
    app.classList.toggle('deep', !!t);
    $('nav').innerHTML = String(S.nav(c, tab));
    $('header .me').innerHTML = String(S.meFace(c));
    $('header .me').setAttribute('aria-label', (c.name || 'Guest') + ". Change who's watching");
    say();
  }
  document.title = name ? name + ' · Backseat' : 'Backseat';
  // sideways first: hidden rows can't be moved, and pictures look at where rows are
  for (const el of $$('[data-row]')) { const x = view.left[el.dataset.row]; if (x) el.scrollLeft = x; }
  for (const el of $$('.chips')) centre(el);
  // shelves off screen aren't laid out, so say how tall they were or the place would be off
  if (view.y && view.tall) main.querySelectorAll('.home>section').forEach((x, i) => { if (view.tall[i]) x.style.containIntrinsicSize = `auto ${view.tall[i]}px`; });
  scrollTo(0, view.y);
  watchEnds(into);
  pictures(into);
  hero();
  if (moved && ready) {
    const old = view.back && [...into.querySelectorAll('[data-go],[data-play]')].find(b => (b.dataset.go || b.dataset.play) === view.back);
    (old || into.querySelector('h1'))?.focus({ preventScroll: true });
  }
}
const centre = el => { const on = el.querySelector('[aria-pressed=true]'); if (on && on.offsetLeft + on.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = on.offsetLeft - el.clientWidth / 2; };

let due = 0;
/** Something changed underneath: draw again soon, in the same place. */
function changed() {
  if (due || playing || !ready) return;
  due = requestAnimationFrame(() => {
    due = 0;
    if (playing) return;
    if (sheet) return;
    if (ed && !whoBox.hidden) {                                // leave someone typing alone
      if (ed.first && store.people.length && !ed.name) ed = null; else return;
    }
    if (inside() && document.activeElement?.id === 'q') { c = context(); return refind(); }
    const f = document.activeElement?.closest?.('[data-go],[data-play],[data-list],[data-seen],[data-season],[data-who]'), at = f && [...box().querySelectorAll('button')].indexOf(f);
    keepView();
    show(false);
    if (f && at >= 0) box().querySelectorAll('button')[at]?.focus({ preventScroll: true });
  });
}

/* ================= long rows and grids, a piece at a time ================= */
const ends = new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) grow(e.target); }, { rootMargin: '1200px 0px' });
const watchEnds = el => { ends.disconnect(); for (const m of el.querySelectorAll('.more')) ends.observe(m); };
const add = (where, how, row, from, to) => {
  const t = document.createElement('template');
  t.innerHTML = row.items.slice(from, to).map(row.draw).join('');
  const fresh = [...t.content.children];
  where[how](t.content);
  fresh.forEach(pictures);
};
function grow(mark) {
  const id = mark.dataset.more, row = c.rows.get(id);
  if (!row || !mark.isConnected) return;
  const from = c.shown(id, row.step), to = from + row.step;
  view.counts[id] = to;
  add(mark, 'before', row, from, to);
  ends.unobserve(mark);
  if (to < row.items.length) ends.observe(mark); else mark.remove();
}
let ticking = false;
document.addEventListener('scroll', e => {
  const el = e.target;
  if (!el.dataset?.row || ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    if (el.id === 'hero' || el.dataset.row === 'hero') return dots();
    const row = c.rows.get(el.dataset.row), n = el.childElementCount;
    if (row && n < row.items.length && el.scrollLeft + el.clientWidth * 2 > el.scrollWidth) { view.counts[el.dataset.row] = n + 8; add(el, 'append', row, n, n + 8); }
  });
}, { capture: true, passive: true });

/* ================= the big pictures ================= */
let beat = 0, touched = false;
const heroEl = () => main.querySelector('.hero');
const heroAt = el => Math.round(el.scrollLeft / Math.max(1, el.clientWidth + 12));
function dots() { const el = heroEl(); if (!el) return; const next = el.children[heroAt(el) + 1]; if (next) soon(next); $$('.dots button').forEach((d, i) => { const on = i === heroAt(el); d.classList.toggle('on', on); on ? d.setAttribute('aria-current', 'true') : d.removeAttribute('aria-current'); }); }
function slide(i) {
  const el = heroEl();
  if (!el) return;
  const n = el.children.length, s = el.children[(i + n) % n];
  el.scrollTo({ left: s.offsetLeft - el.children[0].offsetLeft, behavior: calm.matches ? 'auto' : 'smooth' });
}
function hero() {
  clearInterval(beat);
  const el = heroEl();
  if (!el) return;
  dots();
  // moves on by itself until someone takes over
  if (el.children.length > 1 && !calm.matches && !touched) beat = setInterval(() => {
    if (touched) clearInterval(beat); else if (!playing && !document.hidden && scrollY < 200 && !el.contains(document.activeElement)) slide(heroAt(el) + 1);
  }, 7000);
}
main.addEventListener('pointerdown', e => { if (e.target.closest('.stage,.dots')) touched = true; }, { passive: true });
main.addEventListener('keydown', e => {
  const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (d && e.target === heroEl()) { e.preventDefault(); touched = true; slide(heroAt(e.target) + d); }
});

/* ================= small words ================= */
let gone = 0;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(gone);
  gone = setTimeout(() => { t.hidden = true; }, 3200);
}
function say() {
  const text = status() === 'down' ? "Can't reach the board" : store.offline ? 'Not saving right now' : '';
  for (const el of $$('.use')) if (el.textContent !== text) el.textContent = text;
}

/* ================= playing ================= */
/** Runs inside the tap itself, so the film may start with sound. */
function play(key, ep, over) {
  const t = c.titles.find(x => x.key === key);
  if (!t || playing) return;
  const st = stateOf(t, c.get), i = ep ?? st.i, slot = oneSlot(t), p = slot ? null : c.get(t.eps[i].path);
  let items = playlist(t), index = i;
  // after a podcast episode comes the next one they haven't heard
  if (t.k === 'pod') { items = items.filter((x, j) => j === i || (j > i && c.get(x.path)?.s !== 1)); index = 0; }
  playing = { key };
  hold(true);
  clearInterval(beat);
  try {
    openPlayer({
      items, index, from: over || p?.s === 1 ? 0 : null,
      onClose: at => {
        playing = null;
        if (Number.isInteger(at) && t.eps[at]) season[key] = undefined;
        hold(false);
        keepView();
        show(false);
        if (Date.now() - checked > 60000 || status() !== 'ok') check();
      },
    });
  } catch (e) { playing = null; hold(false); console.error(e); toast("That didn't start. Try again."); }
}

/* ================= people ================= */
async function pick(id) {
  guest = false;
  const p = store.choose(id);                                 // draws at once, places follow
  season = {}; q = ''; genre = ''; touched = false; ed = null;
  enter();
  await p;
}
function enter() {
  if (parts(hash())[0] === 'who') go('/', { replace: true }); else { view = newView(); views.set(tag, view); show(true); }
}
async function save() {
  const name = $('#pn').value.trim().replace(/\s+/g, ' ');
  if (ed.busy) return;
  if (!name) { toast('Give them a name first'); $('#pn').focus(); return; }
  if (store.people.some(p => p.id !== ed.id && p.name.toLowerCase() === name.toLowerCase())) return toast('That name is taken');
  const mine = ed, btn = $('.form [type=submit]');
  Object.assign(mine, { name, busy: true });
  btn.disabled = true; btn.textContent = 'Saving';
  try {
    const { id, face, level } = mine, p = await store.savePerson({ id, name, face, level });
    if (ed !== mine) return;
    ed = null; manage = false;
    if (mine.first && p) pick(p.id); else show(true);
  } catch (e) {
    mine.busy = false;
    if (ed === mine && btn.isConnected) { btn.disabled = false; btn.textContent = 'Save'; }
    toast(e?.status === 409 ? 'There is room for eight people' : e?.status === 400 ? "The board can't use that name" : e?.status === 404 ? 'They were removed on another phone' : "Couldn't save that. The board isn't answering.");
  }
}
async function remove() {
  if (!ed.sure) { ed.name = $('#pn').value; ed.sure = true; show(false); return; }
  const id = ed.id;
  try { await store.removePerson(id); ed = null; show(true); } catch { toast("Couldn't remove them. The board isn't answering."); }
}
const press = (sel, on) => $$(sel).forEach(b => b.setAttribute('aria-pressed', b === on));

/* ================= taps ================= */
document.addEventListener('click', e => {
  const b = e.target.closest?.('button,[data-go]');
  if (!b || b.closest('#player')) return;
  const d = b.dataset;
  if (d.go) go(d.go, { from: d.go });
  else if (d.play) play(d.play, d.ep == null ? undefined : +d.ep, d.over);
  else if ('back' in d) back();
  else if (d.who) {
    const p = store.people.find(x => x.id === +d.who);
    if (!p) return;
    if (manage) { ed = { ...p, old: p.name }; view.y = 0; show(true); } else pick(p.id);
  }
  else if ('add' in d) { ed = { id: 0, old: '', name: '', face: store.people.length % 8, level: 2 }; view.y = 0; show(true); $('#pn').focus(); }
  else if ('manage' in d) { manage = !manage; show(false); }
  else if (d.face) { ed.face = +d.face; press('[data-face]', b); }
  else if (d.level) { ed.level = +d.level; press('[data-level]', b); }
  else if ('drop' in d) { ed = null; view.y = 0; show(true); }
  else if ('del' in d) remove();
  else if ('guest' in d) { guest = true; ed = null; store.choose(null); enter(); }
  else if (d.genre) { q = d.genre; if (parts(route)[0] === 'search') { $('#q').value = q; refind(true); } else go('/search', { from: null }); }
  else if (d.g != null) { genre = d.g; view.counts = {}; keepView(); view.y = Math.min(view.y, 0); show(false); }
  else if (d.season != null) { season[keyOf(route)] = +d.season; view.counts = {}; keepView(); show(false); }
  else if (d.min) { drive = +d.min; press('[data-min]', b); c = { ...c, drive }; delete view.counts.fit; const f = $('#fit'); drop(f); f.innerHTML = [S.driveRow(c)].flat().join(''); f.scrollLeft = 0; pictures(f); }
  else if (d.step) { touched = true; slide(heroAt(heroEl()) + +d.step); }
  else if (d.dot) { touched = true; slide(+d.dot); }
  else if (d.list) store.toggleList(d.list).then(on => toast(on ? 'Added to your list' : 'Removed from your list'));
  else if (d.seen != null) mark(d.seen === '1');
  else if ('stay' in d) { sheet = false; show(true); }
  else if ('again' in d) { misses = 0; store.refresh(); for (const k of roots) if (!lib[k].titles) lib[k].state = 'loading'; show(false); check(); }
});
function mark(on) {
  const t = c.titles.find(x => x.key === keyOf(route));
  if (!t) return;
  if (oneSlot(t)) return on ? store.note(t.key, { p: 0, d: t.eps.length, s: 1 }) : store.forget(t.key);
  const sn = t.k === 'show' ? season[t.key] ?? t.eps[c.at(t).i].s : 0;
  if (t.k === 'show') season[t.key] = sn;                     // stay on the season that was marked
  for (const e of t.eps) if (e.s === sn) {
    if (on) { const p = store.progress(e.path); if (p?.s !== 1) store.note(e.path, { p: 0, d: p?.d || (e.mins || 0) * 60, s: 1 }); } else store.forget(e.path);
  }
}

let typing = 0;
function refind(top) {
  c = { ...c, q };
  view.counts = {};
  const f = $('#found');
  drop(f);
  f.innerHTML = String(S.found(c));
  watchEnds(f);
  pictures(f);
  if (top) scrollTo(0, 0);
}
document.addEventListener('input', e => {
  if (e.target.id === 'q') { q = e.target.value; clearTimeout(typing); typing = setTimeout(() => { if ($('#found')) refind(true); }, 140); }
  else if (e.target.id === 'pn' && ed) ed.name = e.target.value;
});
document.addEventListener('change', e => { if (e.target.id === 'sort') { sort = e.target.value; view.counts = {}; show(false); } });
document.addEventListener('submit', e => { e.preventDefault(); if (ed) save(); });
document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'q') e.target.blur(); });
document.addEventListener('touchstart', () => {}, { passive: true });   // lets :active show on iPhones

/* ================= start ================= */
let ready = false, told = false;
store.addEventListener('change', e => {
  const what = e.detail?.what;
  if (what === 'offline') { if (ready) say(); if (store.offline && !told && ready && inside() && !playing && status() !== 'down') { told = true; toast("Can't save places on the board right now. This device is keeping them."); } if (!store.offline) told = false; }
  else changed();
});
const wake = () => { if (!document.hidden && Date.now() - checked > 60000) check(); };
document.addEventListener('visibilitychange', wake);
addEventListener('pageshow', e => { if (e.persisted) { wake(); changed(); } });
addEventListener('online', () => check());
setInterval(() => { if (document.hidden || playing) return; if (store.who) store.refresh(); if (Date.now() - checked > 180000) check(); }, 60000);   // places from other devices, titles just added

history.scrollRestoration = 'manual';
openBox();
stamp(history.state?.d || 0);
if (!store.people.length) await store.start(); else store.start();
ready = true;
show(false);
$('#boot')?.remove();
check();
