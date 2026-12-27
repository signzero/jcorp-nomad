/* The player. openPlayer() must be called straight from a tap: see docs/backseat-app.md.

   One <video> is made once and used for everything. Safari lets an element that was started
   by a tap start again by itself later, which is what makes the next episode play.

   Two ideas hold it together:
   - `want` is a place we have asked for but not reached. While it is set the video's own
     time is never trusted or saved. A tick checks whether it took and asks again if not.
     iPhones can ignore a seek made too early, and drop to 0 after the phone has slept.
   - `intent` is whether the person wants it playing, whatever the video is doing. */
import { store, isFinished } from './store.js';

const LOCK_HOLD = 1200, HIDE = 3000, SPIN = 600, SLOW = 8000, DEAD = 20000;
const RETRY = [1, 2, 4, 8, 15, 30], NEXT_AT = 15, SUBS = 'backseat:subs', TURNED = 'backseat:turned';
const IC = {
  play: 'M7 4.5v15l12.5-7.5z', pause: 'M6 4h4.5v16H6zM13.5 4H18v16h-4.5z', back: 'M15 5l-7 7 7 7',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3', next: 'M5 5v14l10-7zM19 5v14',
  full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', turn: 'M3 9h18v10H3zM8 5.5a6 6 0 0 1 8 0M16.5 2.5v3h-3', subs: 'M3 5h18v14H3zM7 11h4M14 11h3M7 15h6M16 15h1', check: 'M4 12.5l5.5 5.5L20 7'
};
const icon = (n, f) => `<svg viewBox="0 0 24 24" aria-hidden="true"${f ? ' class="f"' : ''}><path d="${IC[n]}"/></svg>`;
const clock = s => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const spoken = s => { s = Math.floor(s || 0); const m = Math.floor(s / 60); return `${m} minute${m === 1 ? '' : 's'} ${s % 60} seconds`; };
const now = () => performance.now();
const pref = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* blocked: this visit only */ } }
};

(() => {      // the page may already link the style sheet
  if (typeof document === 'undefined') return;
  const href = new URL('player.css', import.meta.url).href;
  if ([...document.querySelectorAll('link[rel~=stylesheet]')].some(l => l.href.split('?')[0] === href)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet'; l.href = href;
  document.head.append(l);
})();

let root, v, film, sound, $ = {}, fileTrack = null;     // made once: v is whichever of the two is in use
let P = null;                              // what is open, or null
let backing = false;                       // our history.back() hasn't landed yet

/* ---------- the page parts, made once ---------- */

function build() {
  root = document.getElementById('player');
  if (!root) { root = document.createElement('div'); root.id = 'player'; document.body.append(root); }
  root.tabIndex = -1;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Player');
  root.innerHTML = `
<video class="p-vid" playsinline webkit-playsinline x-webkit-airplay="allow" preload="auto"></video><audio preload="auto"></audio>
<div class="p-cover"></div><div class="p-tap"></div>
<div class="p-ui">
  <div class="p-top"><button class="p-btn sq" data-do="close" aria-label="Close player">${icon('back')}</button>
    <span class="p-name"><b></b><small></small></span>
    <button class="p-btn sq" data-do="subs" aria-label="Subtitles" aria-haspopup="menu" aria-expanded="false" hidden>${icon('subs')}</button>
    <button class="p-btn sq" data-do="full" aria-label="Full screen">${icon('full')}</button>
    <button class="p-btn sq" data-do="lock" aria-label="Lock the screen" title="Lock the screen">${icon('lock')}</button></div>
  <div class="p-mid"><div class="p-ctl"><button data-do="back10" aria-label="Back 10 seconds">−10</button>
    <button class="p-pp" data-do="toggle" aria-label="Play">${icon('play', 1)}</button>
    <button data-do="on30" aria-label="Forward 30 seconds">+30</button></div></div>
  <div class="p-bot"><div class="p-bar" role="slider" tabindex="0" aria-label="Position" aria-valuemin="0"><i></i><u class="p-buf"></u><u class="p-pos"></u><b class="p-dot"></b><span class="p-tip" hidden></span></div>
    <div class="p-tm"><span></span><span></span></div>
    <div class="p-row"><button class="p-btn p-turn" data-do="turn">${icon('turn')}<span></span></button><button class="p-btn" data-do="rate" aria-label="Speed" hidden></button><button class="p-btn" data-do="next">${icon('next')}<span></span></button></div></div>
</div>
<div class="p-subs" hidden><span></span></div>
<div class="p-spin" role="status" aria-label="Loading" hidden></div>
<div class="p-msg" role="status" hidden><span></span><button class="p-btn go" data-do="again">Try again</button></div>
<div class="p-next" hidden><i></i><span><small></small><b></b></span><button class="p-btn go" data-do="next">Play</button></div>
<div class="p-menu" role="menu" aria-label="Subtitles" hidden></div>
<div class="p-lock" hidden><button class="p-hold"><b>Hold to unlock</b></button></div>`;
  const q = s => root.querySelector(s);
  v = film = q('video');
  sound = q('audio');
  $ = {
    cover: q('.p-cover'), tap: q('.p-tap'), title: q('.p-name b'), sub: q('.p-name small'), pp: q('.p-pp'),
    subs: q('.p-subs'), line: q('.p-subs span'), subsBtn: q('[data-do=subs]'), full: q('[data-do=full]'),
    bar: q('.p-bar'), buf: q('.p-buf'), pos: q('.p-pos'), dot: q('.p-dot'), tip: q('.p-tip'),
    at: q('.p-tm span'), left: q('.p-tm span+span'), row: q('.p-row'), rate: q('[data-do=rate]'), turn: q('[data-do=turn]'), more: q('.p-row [data-do=next]'), lockBtn: q('[data-do=lock]'), spin: q('.p-spin'),
    msg: q('.p-msg'), text: q('.p-msg span'), again: q('.p-msg button'), next: q('.p-next'), nextPic: q('.p-next i'), nextIn: q('.p-next small'),
    nextName: q('.p-next b'), menu: q('.p-menu'), lock: q('.p-lock'), hold: q('.p-hold')
  };
  wireVideo(film);
  wireVideo(sound);
  wireTouch();
}

/* ---------- opening, changing episode, closing ---------- */

export function openPlayer({ items, index = 0, from = null, onClose, onChange } = {}) {
  if (!items || !items.length) throw new Error('openPlayer needs at least one item');
  if (!root) build();
  const old = P;
  if (old) {            // opened over itself: take over its place in the history
    stopItem();
    P = null;
    if (old.onClose) old.onClose(old.index);
  }
  const me = P = {
    items, index: Math.min(Math.max(0, index), items.length - 1), onClose, onChange,
    id: old ? old.id : 'p' + Date.now().toString(36), locked: false, focus: old ? old.focus : document.activeElement,
    hash: location.hash, timer: 0, hideAt: 0, lastTick: now(), redo: backing
  };
  root.hidden = false;
  const aud = !!items[0].audio;
  root.className = aud ? 'aud' : '';
  v = aud ? sound : film;
  $.rate.hidden = !aud;
  $.turn.hidden = aud;
  turn(!aud && pref.get(TURNED) === '1');
  $.more.lastChild.textContent = !aud || !items[0].part ? 'Next episode' : 'Next part';
  $.lockBtn.hidden = aud;
  $.lock.hidden = true;
  document.documentElement.classList.add('bs-playing');
  $.full.hidden = aud || !canFull();
  startItem(me.index, from);              // play() happens in here, still inside the tap
  if (!old) {
    try { history.pushState({ ...(history.state || {}), backseatPlayer: me.id }, ''); me.entry = true; } catch (e) { /* no Back button for it */ }
    pageEvents(true);
  } else me.entry = old.entry;
  me.timer = setInterval(tick, 250);
  mediaKeys(true);
  root.focus({ preventScroll: true });
  wake();
  return { close() { if (P === me) finish(); } };
}

/* A book in many files has one place for the whole book, or a long one would fill the board's
   400 places by itself: under the book's key, d is the part (from 1) and p the place in it. */
function placeOf(it) {
  const x = store.progress(it.slot || it.path);
  if (!it.slot || !x) return x;
  return x.s === 0 && x.d === it.part ? { ...x, d: 0 } : { p: 0, d: 0, s: 0, t: x.t };
}
function keep(it, { p, d, s }) {
  if (!it.slot) return store.note(it.path, { p, d, s });
  const last = it.part === it.parts;
  store.note(it.slot, s ? { p: 0, d: last ? it.part : it.part + 1, s: last ? 1 : 0 } : { p, d: it.part, s: 0 });
}
// a story's last minute isn't credits: sound is finished when it ends
const over = (p, d) => P.it.audio ? d > 0 && d - p < 5 : isFinished(p, d);

function startItem(index, from) {
  const it = P.items[index], had = placeOf(it);
  P.index = index;
  const saved = had && had.s !== 1 && had.p > 5 && (it.audio || !isFinished(had.p, had.d)) ? had.p : 0;
  const start = from == null ? saved : Math.max(0, Number(from) || 0);
  Object.assign(P, {
    it, dur: had && had.d || 0, want: null, place: start, moved: false, played: 0, okSince: null, dead: false, durFrom: null, kick: 0, intent: true, blocked: false, stuck: false,
    lastCt: 0, lastMove: now(), lastLife: now(), lastNote: now(), tries: 0, retryAt: 0, probing: 0, ended: false, earlyEnd: -1,
    skip: 0, dirty: false, drag: null, cues: [], subPick: 0,
    ask: from == null && !store.current() ? { until: now() + 30000, t: had ? had.t : 0 } : null
  });
  if (start > 0) P.want = { t: start, why: 'resume', tries: 0, at: 0, sent: false };
  $.title.textContent = it.title || '';
  $.sub.textContent = it.sub || '';
  $.sub.hidden = !it.sub;
  const pic = it.still ? `url("${String(it.still).replace(/["\\\n]/g, encodeURIComponent)}")` : '';
  $.cover.style.backgroundImage = pic;
  $.cover.classList.remove('off');
  const nx = P.items[index + 1];
  $.row.classList.toggle('bare', !nx && !it.audio);      // then it holds the Sideways button at most
  $.more.hidden = !nx;
  $.next.hidden = true;
  if (nx) {
    $.nextName.textContent = nx.title || '';
    // an episode's title is often the show's name, with its own name in the second line
    if (nx.sub && nx.title === it.title) $.nextName.textContent = nx.sub;
    $.nextPic.style.backgroundImage = nx.still ? `url("${String(nx.still).replace(/["\\\n]/g, encodeURIComponent)}")` : '';
  }
  say('');
  $.menu.hidden = true;
  v.src = it.src;
  if (it.audio) speed();
  run();
  if (!it.audio && it.path && /^\/media\?/.test(it.src)) better(it);
  subsStart();
  mediaInfo();
  paint();
}

function goNext() {
  const at = P.index + 1;
  if (at >= P.items.length) return;
  save(true);
  stopItem(true);
  startItem(at, null);
  wake();
  if (P.onChange) P.onChange(at);
}

// let go of what is playing. With keep, a new address follows straight away
function stopItem(keep) {
  clearTimeout(P.skipTimer); clearTimeout(P.probeTimer);
  P.probing = 0; P.want = null; P.intent = false;
  subsStop();
  if (keep) return;
  clearInterval(P.timer);
  v.pause();
  v.removeAttribute('src');
  v.load();                 // without this the board keeps sending
}

function finish(viaBack) {
  if (!P) return;
  const me = P;
  settleSkip();
  save(true);
  const nativeFull = v.webkitDisplayingFullscreen;
  stopItem();
  P = null;
  if (nativeFull && v.webkitExitFullscreen) try { v.webkitExitFullscreen(); } catch (e) { /* already out */ }
  const fe = document.fullscreenElement || document.webkitFullscreenElement;
  if (fe && fe === root) try { const r = (document.exitFullscreen || document.webkitExitFullscreen).call(document); if (r && r.catch) r.catch(() => {}); } catch (e) { /* already out */ }
  pageEvents(false);
  mediaKeys(false);
  root.hidden = true;
  $.cover.style.backgroundImage = '';
  document.documentElement.classList.remove('bs-playing');
  const done = () => {
    if (!P && me.focus && me.focus.isConnected && me.focus.focus) me.focus.focus({ preventScroll: true });
    if (me.onClose) me.onClose(me.index);
  };
  if (viaBack || !me.entry || !history.state || history.state.backseatPlayer !== me.id) return done();
  // closed with a button: take our entry off the history, and only then let the screens go on
  let once = false;
  const gone = () => { if (once) return; once = true; backing = false; removeEventListener('popstate', gone); clearTimeout(t); done(); };
  const t = setTimeout(gone, 600);
  addEventListener('popstate', gone);
  backing = true;
  history.back();
}

/* ---------- playing, seeking, saving ---------- */

function run() {
  P.intent = true; P.blocked = false;
  P.lastMove = P.lastLife = now();
  play();
}
function play() {
  const me = P, it = P.it;
  P.kick = now();
  let r;
  try { r = v.play(); } catch (e) { return; }
  if (r && r.catch) r.catch(e => {
    if (P !== me || me.it !== it || e.name !== 'NotAllowedError') return;   // anything else also arrives as an error event
    me.intent = false; me.blocked = true;      // Safari wants a tap: the big play button is it
    wake(); paint();
  });
}

function toggle() {
  if (P.intent) { P.intent = P.leftPlaying = false; v.pause(); settleSkip(); save(true); wake(); paint(); }
  else if (P.dead || v.error || !v.currentSrc && !v.src) { P.intent = true; retryNow(); }
  else {
    if (P.ended) { P.ended = false; if (v.ended) seekTo(0); }
    run(); wake(); paint();
  }
}

const here = () => (P.want ? P.want.t : P.place);
const length = () => P.dur || (Number.isFinite(v.duration) ? v.duration : 0);

function seekTo(t, why = 'seek') {
  const d = length();
  t = Math.max(0, d ? Math.min(t, d - 1) : t);
  P.want = { t, why, tries: 0, at: 0, sent: false };
  P.ended = false; P.stuck = false; P.dirty = true;
  if ($.again.dataset.jump) say('');
  settle();
  paint();
}

// taps on -10 and +30 add up and make one seek once they stop
function skip(by) {
  const d = length();
  const t = Math.max(0, Math.min((P.skip ? P.skipTo : here()) + by, d ? d - 1 : Infinity));
  P.skip = 1; P.skipTo = t;
  clearTimeout(P.skipTimer);
  P.skipTimer = setTimeout(settleSkip, 450);
  wake(); paint();
}
function settleSkip() {
  if (!P || !P.skip) return;
  clearTimeout(P.skipTimer);
  P.skip = 0;
  seekTo(P.skipTo);
}

/* Get to `want`, make sure it took, ask again if it didn't. */
function settle() {
  const w = P.want;
  if (!w || v.readyState < 1 || v.error || P.retryAt || P.probing) return;
  const t = now(), d = Number.isFinite(v.duration) ? v.duration : 0;
  const goal = d ? Math.min(w.t, Math.max(0, d - 1)) : w.t;
  if (w.sent && !v.seeking && v.readyState >= 2) {
    const off = v.currentTime - goal;
    if (off > -4 && off < 4 + (t - w.at) / 1000 * (v.playbackRate || 1)) {
      P.want = null;
      P.place = P.lastCt = v.currentTime;
      P.lastMove = t;
      if (w.why === 'seek') save(true);
      return;
    }
  }
  if (w.sent && (v.seeking || t - w.at < 600 + 400 * w.tries)) return;
  // an iPhone says how far it can go; before that it may ignore us
  if (!w.sent && v.readyState < 2 && !(v.seekable.length && v.seekable.end(v.seekable.length - 1) >= goal - 1)) return;
  if (w.tries >= 6) {           // give in, but say so and leave the saved place alone
    P.want = null; P.stuck = w.t; P.held = 0; P.place = v.currentTime;
    say(`Couldn't go to ${clock(w.t)}.`, 'Go there', w.t);
    return;
  }
  w.sent = true; w.tries++; w.at = t;
  try { v.currentTime = goal; } catch (e) { /* too early: comes round again */ }
}

/* Never save a place we don't trust: not while still on the way to the saved one, and not
   for a film opened by mistake and closed again within a few seconds. */
function save(send) {
  if (!P || (P.ask && !P.dirty && !P.ended)) return;
  const w = P.want;
  if ((w && w.why === 'resume' && !P.dirty) || P.stuck !== false || !(P.played >= 5 || P.dirty || P.ended)) return;
  const d = length(), p = P.ended ? d : here();
  if (!(d > 0)) return;
  keep(P.it, { p, d, s: P.ended || over(p, d) ? 1 : 0 });
  P.lastNote = now();
  if (send) store.flush();
}

/* Started before the board had said how far they got elsewhere. Until it does nothing is
   saved, and if they got further on another device this film goes there. */
function catchUp() {
  if (P.dirty || P.ended || now() > P.ask.until) { P.ask = null; return; }
  if (!store.current()) return;
  const n = placeOf(P.it), old = P.ask.t, x = P.it.slot && store.progress(P.it.slot);
  P.ask = null;
  if (x && x.t > old && x.s === 0 && x.d !== P.it.part && P.items[x.d - 1]) { stopItem(true); startItem(x.d - 1, null); return; }   // on another part by now
  if (!n || n.t <= old || n.s === 1 || n.p <= 5 || over(n.p, n.d) || Math.abs(n.p - here()) < 10) return;
  seekTo(n.p, 'resume');
  P.dirty = false;
}

/* ---------- four times a second ---------- */

function tick() {
  if (!P) return;
  const t = now(), ct = v.currentTime, away = document.hidden && !floating();
  // the page was asleep: what we know about waiting is stale
  if (t - P.lastTick > 3000 && !floating()) P.lastMove = P.lastLife = t;
  P.lastTick = t;

  if ((P.retryAt || P.probing) && !v.error && !v.paused && ct > here() + 0.2 && ct < here() + 10) { P.retryAt = P.probing = 0; say(''); }   // it came back by itself
  if (P.retryAt && t >= P.retryAt && !away) { P.retryAt = 0; probe(); }
  if (P.ask) catchUp();
  settle();

  if (!P.want && !v.seeking && v.readyState >= 2 && !v.error && !P.retryAt && !P.probing) {
    if (ct < 1 && P.place > 10) {          // fell back to the start by itself
      seekTo(P.place, 'lost');
    } else if (ct !== P.lastCt) {
      if (ct > P.lastCt && !v.paused) {
        if (!P.moved) P.hideAt = t + HIDE;        // counted from the first picture
        P.moved = true; P.played += 0.25; P.lastMove = t;
        if (P.stuck !== false && (P.held += 0.25) > 120) P.stuck = false;    // watching on from here is a choice too
        if (!P.stuck && $.msg.dataset.kind !== 'jump') say('');
        if (P.okSince == null) P.okSince = t;
        if (t - P.okSince > 10000) P.tries = 0;
        $.cover.classList.add('off');
      }
      P.place = P.lastCt = ct;
      if (t - P.lastNote > 5000) save(false);
    } else if (v.paused) $.cover.classList.add('off');
  }
  const d = v.duration;
  if (Number.isFinite(d) && d > 0 && v.readyState >= 1 && (!P.dur || d > P.dur || (P.durFrom !== P.it && !v.error))) { P.dur = d; P.durFrom = P.it; }

  if (P.intent && !away && !P.retryAt && !P.probing && !P.ended) {
    const still = t - P.lastMove;
    if (still > SPIN) P.okSince = null;
    if (v.paused && still > 1500 && t - P.kick > 3000) play();
    if (still > SLOW && (v.seeking || v.readyState < 3) && $.msg.hidden) { say('The Wi-Fi is slow. Still loading.', 'Try again'); lookUp(); }
    // no picture and nothing arriving: open it again. While data still trickles in, leave it be
    if (still > DEAD && t - P.lastLife > DEAD) trouble();
  }
  const last = length() - here(), nx = P.items[P.index + 1];
  $.next.hidden = !(nx && !P.it.audio && P.moved && !P.want && !P.skip && !P.drag && length() > NEXT_AT * 2 && last <= NEXT_AT);
  if (!$.next.hidden) $.nextIn.textContent = `Next in ${Math.max(0, Math.ceil(last))}`;
  $.row.style.visibility = $.next.hidden ? '' : 'hidden';

  const busy = P.it.audio || !P.moved || P.drag || !$.menu.hidden || !$.msg.hidden || !P.intent;
  if (!busy && P.hideAt && t > P.hideAt && !P.locked) idle(true);
  if (P.locked && P.lockHideAt && t > P.lockHideAt && !P.holding) { $.lock.classList.add('calm'); P.lockHideAt = 0; }
  drawSubs();
  paint();
}

/* ---------- when the Wi-Fi or the phone lets go ---------- */

function trouble(first) {
  if (!P || P.retryAt || P.probing || P.dead) return;
  if (!P.want && P.place > 1) P.want = { t: P.place, why: 'lost', tries: 0, at: 0, sent: false };
  const gap = RETRY[Math.min(P.tries, RETRY.length - 1)] * 1000;
  P.tries++;
  if (P.tries > 1) say(first || `Lost the ${P.it.audio ? 'sound' : 'film'}. Getting it back.`, 'Try again');
  P.retryAt = now() + gap;
}

const GONE = "Can't reach the server. Check this device is still on its Wi-Fi.";
// a long wait: slow, or not there at all? Only the words change, the film is left to load
async function lookUp() {
  const me = P, stop = new AbortController(), t = setTimeout(() => stop.abort(), 6000);
  try { await fetch(me.it.src, { method: 'HEAD', cache: 'no-store', signal: stop.signal }); }
  catch (e) { if (P === me && $.msg.dataset.kind === 'wait' && !$.msg.hidden) setText($.text, GONE); }
  clearTimeout(t);
}

// ask for a scrap of the file first: the answer says what is wrong
async function probe() {
  const me = P, n = P.probing = (P.probeNo = (P.probeNo || 0) + 1);
  const stop = new AbortController(), timer = P.probeTimer = setTimeout(() => stop.abort(), 6000);
  let status = 0;
  try {
    // the playlist itself is never refused, so ask for the film behind it
    const r = await fetch(me.it.src.replace(/\.m3u8$/i, '.mp4'), { headers: { Range: 'bytes=0-1' }, cache: 'no-store', signal: stop.signal });
    status = r.status;
    if (r.body && r.body.cancel) r.body.cancel().catch(() => {}); else stop.abort();
  } catch (e) { /* no answer */ }
  clearTimeout(timer);
  if (P !== me || me.probing !== n) return;
  me.probing = 0;
  if (status === 200 || status === 206) {
    // the board is fine and the file is there, yet it keeps failing
    me.fine = (me.fine || 0) + 1;
    if (me.fine > 4 && !me.moved) { me.dead = true; me.intent = false; say("This one won't play on this device.", 'Try again'); wake(); return; }
    return reload();
  }
  if (status === 404) { me.dead = true; me.intent = false; say("This isn't on the server any more.", 'Try again'); wake(); return; }
  if (!status) me.tries = Math.max(me.tries, 1);
  me.fine = 0;
  trouble(status ? 'The server is busy. Trying again.' : GONE);
  if (status === 503 && P.retryAt) P.retryAt = Math.min(P.retryAt, now() + 3000);
}

/* The list on this phone can be older than the card: a film kept there as a plain file may
   have been remade for streaming since, and only that version starts quickly. */
async function better(it) {
  const u = it.path.split('/').map(encodeURIComponent).join('/').replace(/\.\w+$/, '.m3u8');
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 5000);
  let there = false;
  try { const r = await fetch(u, { cache: 'no-store', signal: stop.signal }); there = r.ok && (await r.text()).startsWith('#EXTM3U'); } catch (e) { /* stay with what we have */ }
  clearTimeout(timer);
  if (!there || !P || P.it !== it || P.moved) return;
  it.src = u;
  P.dead = false; P.retryAt = P.probing = P.tries = P.fine = 0;
  say('');
  reload();
}

function reload() {
  if (P.want) { P.want.sent = false; P.want.tries = 0; }
  P.lastMove = P.lastLife = now();
  $.cover.classList.remove('off');
  v.src = P.it.src;
  if (P.it.audio) speed();
  if (P.intent) run(); else v.load();
}

function retryNow() {
  P.dead = false; P.retryAt = 0; P.probing = 0; P.tries = 0; P.fine = 0;
  if (!P.want && P.place > 1) P.want = { t: P.place, why: 'lost', tries: 0, at: 0, sent: false };
  say('');
  P.intent = true;
  reload();
}

function say(text, button, jump) {
  $.msg.hidden = !text;
  $.text.textContent = text;
  $.again.textContent = button || 'Try again';
  $.msg.dataset.kind = jump != null ? 'jump' : text ? 'wait' : '';
  if (jump != null) $.again.dataset.jump = jump; else delete $.again.dataset.jump;
}

/* ---------- the video's own events ---------- */

// what may go on playing while the page is out of sight. Sound does, with the screen locked too
const floating = () => !!((P && P.it.audio) || document.pictureInPictureElement === v || v.webkitPresentationMode === 'picture-in-picture'
  || v.webkitDisplayingFullscreen || v.webkitCurrentPlaybackTargetIsWireless);

function wireVideo(el) {
  const on = (names, f) => names.split(' ').forEach(n => el.addEventListener(n, e => { if (P && v === el) f(e); }));
  on('loadedmetadata', () => { subsPick(); });
  on('loadedmetadata loadeddata canplay durationchange seeked playing', () => { settle(); });
  on('progress', () => { P.lastLife = now(); });
  on('seeking', () => {        // moved by the iPhone's own full-screen controls
    if (!P.want && v.currentTime > 1 && v.webkitDisplayingFullscreen) { P.place = P.lastCt = v.currentTime; P.dirty = true; }
  });
  on('playing', () => { P.intent = true; P.blocked = false; mediaState(); });
  on('play', () => { if (!P.intent && !P.blocked) { P.intent = true; wake(); } });
  on('pause', () => {
    mediaState();
    if (!P.intent || v.ended || v.error || P.retryAt || P.probing) return;
    if (document.hidden && floating()) P.leftPlaying = false;
    P.intent = false; P.sysPause = now();     // a call, headphones out, another app
    save(true); wake(); paint();
  });
  on('error', () => {
    if (!v.error || v.error.code === 1 || !v.getAttribute('src')) return;
    trouble();
  });
  on('ended', () => {
    const d = length(), at = Math.max(P.place, v.currentTime);
    // a lost connection can look like the end. Believe it the second time at the same spot
    if (d && d - at > 20 && Math.abs(P.earlyEnd - at) > 5) { P.earlyEnd = at; P.place = at; P.want = null; return trouble(); }
    if (P.want) return;
    P.ended = true; P.moved = true;
    save(true);
    if (P.items[P.index + 1]) return goNext();
    if (!P.locked) return finish();
    P.intent = false;           // locked: stay here, or a small child is out in the app
    $.cover.classList.remove('off');
    paint();
  });
  if (el === sound) return;
  v.addEventListener('webkitbeginfullscreen', () => { if (P) { P.nativeFull = true; drawSubs(); } });
  v.addEventListener('webkitendfullscreen', () => {
    if (!P) return;
    P.nativeFull = false;
    const again = P.intent || now() - (P.sysPause || -1e9) < 800;    // leaving it pauses the film by itself
    setTimeout(() => { if (P && again && v.paused && !P.ended) run(); }, 250);
    drawSubs(); wake();
  });
  if (v.textTracks && v.textTracks.addEventListener) v.textTracks.addEventListener('addtrack', () => { if (P) subsPick(); });
}

/* ---------- how fast a book or podcast is read ---------- */

const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75], RATE = 'backseat:rate';
function speed(next) {
  let r = RATES.includes(+pref.get(RATE)) ? +pref.get(RATE) : 1;
  if (next) pref.set(RATE, r = RATES[(RATES.indexOf(r) + 1) % RATES.length]);
  v.defaultPlaybackRate = v.playbackRate = r;       // a new address goes back to the default one
  $.rate.textContent = r + '×';
  $.rate.setAttribute('aria-label', `Speed ${r}, change`);
  if (next) mediaState();
}

/* ---------- drawing ---------- */

function setText(el, t) { if (el.textContent !== t) el.textContent = t; }

function paint() {
  if (!P) return;
  const d = length(), t = P.drag ? P.drag.t : P.skip ? P.skipTo : here(), pc = d ? Math.min(100, t / d * 100) : 0;
  $.pos.style.width = pc + '%';
  $.dot.style.left = pc + '%';
  let b = 0;
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= t + 1) b = Math.max(b, v.buffered.end(i));
  $.buf.style.width = (d ? Math.min(100, b / d * 100) : 0) + '%';
  setText($.at, clock(t));
  setText($.left, d ? '-' + clock(d - t) : '');
  $.bar.setAttribute('aria-valuemax', Math.round(d));
  $.bar.setAttribute('aria-valuenow', Math.round(t));
  $.bar.setAttribute('aria-valuetext', spoken(t));
  const on = P.intent;
  if ($.pp.dataset.on !== String(on)) {
    $.pp.dataset.on = on;
    $.pp.innerHTML = icon(on ? 'pause' : 'play', 1);
    $.pp.setAttribute('aria-label', on ? 'Pause' : 'Play');
  }
  const since = P.intent ? P.lastMove : P.want && v.seeking ? P.want.at : Infinity;
  $.spin.hidden = P.dead || P.ended || now() - since < SPIN;
}

function idle(on) {
  root.classList.toggle('idle', on);
  if (on) { P.hideAt = 0; if (root.contains(document.activeElement)) root.focus({ preventScroll: true }); }
}
function wake() { if (!P) return; root.classList.remove('idle'); P.hideAt = now() + HIDE; }

/* ---------- touch, mouse, keys ---------- */

const ACT = {
  close: () => finish(),
  toggle,
  back10: () => skip(-10),
  on30: () => skip(30),
  next: goNext,
  rate: () => speed(true),
  lock,
  full,
  turn: () => { const on = !root.classList.contains('turned'); pref.set(TURNED, on ? '1' : '0'); turn(on); },
  subs: () => { $.menu.hidden = !$.menu.hidden; $.subsBtn.setAttribute('aria-expanded', String(!$.menu.hidden)); if (!$.menu.hidden) subsMenu(); },
  again: () => { const j = $.again.dataset.jump; if (j != null) { say(''); seekTo(Number(j)); } else retryNow(); }
};

function wireTouch() {
  root.addEventListener('click', e => {
    if (!P || P.locked) return;
    const b = e.target.closest('button');
    if (e.detail) root.focus({ preventScroll: true });     // or Space would press the last button again
    if (b && b.dataset.do) {
      wake();
      if (b.dataset.do !== 'subs') $.menu.hidden = true;
      ACT[b.dataset.do]();
    } else if (b && b.dataset.sub != null) { subsChoose(b.dataset.sub); wake(); }
    else if (e.target === $.tap || !e.target.closest('.p-bar,.p-msg,.p-next,.p-menu')) {
      if (!$.menu.hidden) { $.menu.hidden = true; return wake(); }
      if (root.classList.contains('idle')) wake();
      else if (P.intent && $.msg.hidden && !P.it.audio) idle(true);
    }
  });
  root.addEventListener('pointermove', e => { if (P && !P.locked && e.pointerType === 'mouse') wake(); });
  root.addEventListener('contextmenu', e => e.preventDefault());
  for (const n of ['touchmove', 'gesturestart', 'gesturechange', 'dblclick'])      // no scrolling, no zoom
    root.addEventListener(n, e => { if (e.cancelable && !(e.target.closest && e.target.closest('.p-menu') && !P?.locked)) e.preventDefault(); }, { passive: false });
  root.addEventListener('touchstart', e => { if (P && P.locked && e.cancelable) e.preventDefault(); }, { passive: false });

  /* scrubbing: the time follows the finger, the film moves once when it lifts */
  const along = e => {      // how far along the bar, and how long the bar is; sideways it runs down the screen
    const r = $.bar.getBoundingClientRect();
    return r.height > r.width ? [e.clientY - r.top, r.height] : [e.clientX - r.left, r.width];
  };
  const at = e => { const [x, w] = along(e); return Math.max(0, Math.min(1, x / w)) * length(); };
  const show = e => {
    P.drag.t = at(e);
    const [x, w] = along(e), half = 40;
    $.tip.hidden = false;
    $.tip.textContent = clock(P.drag.t);
    $.tip.style.left = Math.max(half, Math.min(w - half, x)) + 'px';
    paint();
  };
  const end = go => e => {
    if (!P || !P.drag || P.drag.id !== e.pointerId) return;
    if (go) show(e);
    const t = P.drag.t;
    P.drag = null; $.tip.hidden = true; $.bar.classList.remove('drag');
    wake();
    if (go) seekTo(t); else paint();
  };
  $.bar.addEventListener('pointerdown', e => {
    if (!P || P.locked || P.drag || !length() || e.button) return;
    settleSkipOff();
    P.drag = { id: e.pointerId, t: 0 };
    try { $.bar.setPointerCapture(e.pointerId); } catch (x) { /* works without */ }
    $.bar.classList.add('drag');
    wake(); show(e);
  });
  $.bar.addEventListener('pointermove', e => { if (P && P.drag && P.drag.id === e.pointerId) { wake(); show(e); } });
  $.bar.addEventListener('pointerup', end(true));
  $.bar.addEventListener('pointercancel', end(false));

  /* the lock */
  const hold = on => {
    if (!P || !P.locked) return;
    clearTimeout(P.holdTimer);
    P.holding = on;
    $.hold.classList.toggle('on', on);
    $.hold.firstChild.textContent = on ? 'Keep holding' : 'Hold to unlock';
    P.lockHideAt = now() + HIDE;
    if (on) P.holdTimer = setTimeout(unlock, LOCK_HOLD);
  };
  let finger = null;
  $.lock.addEventListener('pointerdown', () => { if (P) { $.lock.classList.remove('calm'); P.lockHideAt = now() + HIDE; } });
  $.hold.addEventListener('pointerdown', e => {
    if (e.button || finger != null || $.lock.classList.contains('calm')) return;
    finger = e.pointerId; hold(true);
  });
  $.hold.addEventListener('pointermove', e => {     // a touch stays tied to the button even when it slides off
    if (e.pointerId !== finger || !P || !P.holding) return;
    const r = $.hold.getBoundingClientRect();
    if (e.clientX < r.left - 12 || e.clientX > r.right + 12 || e.clientY < r.top - 12 || e.clientY > r.bottom + 12) hold(false);
  });
  for (const n of ['pointerup', 'pointercancel', 'pointerleave'])
    $.hold.addEventListener(n, e => { if (e.pointerId === finger) { finger = null; hold(false); } });
  $.hold.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) hold(true); });
  $.hold.addEventListener('keyup', () => hold(false));
  $.hold.addEventListener('blur', () => hold(false));
}
const settleSkipOff = () => { clearTimeout(P.skipTimer); P.skip = 0; };

function lock() {
  P.locked = true;
  $.menu.hidden = true;
  root.classList.add('locked');
  root.classList.remove('idle');
  $.lock.hidden = false;
  $.lock.classList.remove('calm');
  P.lockHideAt = now() + HIDE;
  $.hold.focus({ preventScroll: true });
}
function unlock() {
  if (!P) return;
  clearTimeout(P.holdTimer);
  P.locked = P.holding = false;
  $.hold.classList.remove('on');
  $.hold.firstChild.textContent = 'Hold to unlock';
  $.lock.hidden = true;
  root.classList.remove('locked');
  root.focus({ preventScroll: true });
  wake();
}

function keys(e) {
  if (!P || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (P.locked) {
    if (e.target !== $.hold || !(k === 'Enter' || k === ' ')) e.preventDefault();
    $.lock.classList.remove('calm'); P.lockHideAt = now() + HIDE;
    return;
  }
  const onButton = e.target.closest && e.target.closest('button') && root.contains(e.target);
  if (k === ' ' || k === 'k') { if (onButton && k === ' ') return wake(); if (!e.repeat) toggle(); }
  else if (k === 'ArrowLeft') skip(-10);
  else if (k === 'ArrowRight') skip(30);
  else if (k === 'ArrowUp' || k === 'ArrowDown') { v.volume = Math.max(0, Math.min(1, v.volume + (k === 'ArrowUp' ? 0.1 : -0.1))); wake(); }
  else if (k === 'f') { if (!e.repeat) full(); }
  else if (k === 'm') { if (!e.repeat) v.muted = !v.muted; wake(); }
  else if (k === 'Escape') {
    if (!$.menu.hidden) { $.menu.hidden = true; wake(); }
    else if (document.fullscreenElement || document.webkitFullscreenElement) return;     // the browser leaves full screen
    else finish();
  } else { if (k === 'Tab') wake(); return; }
  e.preventDefault();
}

/* ---------- full screen ---------- */

const elementFull = () => root.requestFullscreen || root.webkitRequestFullscreen;
// iPhone: only the bare video can, in the phone's own player
const canFull = () => !!((document.fullscreenEnabled || document.webkitFullscreenEnabled) && elementFull() || v.webkitEnterFullscreen);

function full() {
  try {
    if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else if ((document.fullscreenEnabled || document.webkitFullscreenEnabled) && elementFull()) { const r = elementFull().call(root); if (r && r.catch) r.catch(() => {}); }
    else if (v.webkitEnterFullscreen && v.readyState >= 1) v.webkitEnterFullscreen();
  } catch (e) { /* not right now */ }
}

/* An iPhone with its rotation lock on never turns the page, so the player can turn itself. The
   style sheet only does it while the screen is upright: turn the phone for real and it's normal. */
function turn(on) {
  root.classList.toggle('turned', on);
  $.turn.lastChild.textContent = on ? 'Upright' : 'Sideways';
}

/* ---------- subtitles ----------
   Files (.vtt, .srt) are read here and drawn over the picture, big enough for a phone held
   upright. The same lines also sit in a text track, which the iPhone's own full-screen
   player and picture in picture show instead. Tracks inside a stream are drawn by Safari. */

const streamTracks = () => Array.from(P && P.it.audio ? [] : v.textTracks || []).filter(t => t !== fileTrack && (t.kind === 'subtitles' || t.kind === 'captions'));
const LANG = { en: 'English', mi: 'Māori', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian', ja: 'Japanese', zh: 'Chinese' };
function subsAll() {
  const name = (label, lang, i) => label || LANG[String(lang || '').slice(0, 2)] || lang || (i ? 'Subtitles ' + (i + 1) : 'Subtitles');
  const files = (P.it.subs || []).map((s, i) => ({ name: name(s.label, s.lang, i), lang: s.lang || '', src: s.src }));
  return files.concat(streamTracks().map((t, i) => ({ name: name(t.label, t.language, i), lang: t.language || '', track: t })));
}
function subsNow(all) {      // the remembered choice: 'off', or 'language|name'
  const want = pref.get(SUBS);
  if (!want || want === 'off') return -1;
  const cut = want.indexOf('|'), lang = want.slice(0, cut), name = want.slice(cut + 1);
  let i = all.findIndex(s => s.lang === lang && s.name === name);
  if (i < 0) i = all.findIndex(s => (lang ? s.lang.slice(0, 2) === lang.slice(0, 2) : s.name === name));
  return i;
}
function subsStart() { P.subSrc = null; subsPick(); }
function subsStop() {
  P.cues = []; P.subSrc = null; P.subPick++;
  $.subs.hidden = true;
  if (fileTrack) { fileTrack.mode = 'hidden'; for (const c of Array.from(fileTrack.cues || [])) fileTrack.removeCue(c); fileTrack.mode = 'disabled'; }
}
function subsPick() {
  const all = subsAll(), i = subsNow(all), s = all[i];
  $.subsBtn.hidden = !all.length;
  for (const x of all) if (x.track) { const m = x === s ? 'showing' : 'disabled'; if (x.track.mode !== m) x.track.mode = m; }
  const src = s && s.src || null;
  if (src === P.subSrc) return;
  subsStop();
  P.subSrc = src;
  if (src) subsLoad(src, s, P.subPick);
}
async function subsLoad(src, s, pick) {
  const me = P;
  for (let go = 0; go < 6; go++) {
    if (P !== me || me.subPick !== pick) return;
    try {
      const r = await fetch(src);
      if (r.status === 404) return;
      if (!r.ok) throw new Error('busy');
      const raw = await r.arrayBuffer();
      if (P !== me || me.subPick !== pick) return;
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch (e) { text = new TextDecoder('windows-1252').decode(raw); }
      me.cues = parseCues(text);
      if (window.VTTCue && v.addTextTrack) {
        if (!fileTrack) fileTrack = v.addTextTrack('subtitles', 'Subtitles', s.lang || 'en');
        fileTrack.mode = 'hidden';
        for (const c of me.cues) fileTrack.addCue(new VTTCue(c.a, c.b, c.text));
      }
      return drawSubs();
    } catch (e) { await new Promise(r => setTimeout(r, 2000 * (go + 1))); }
  }
}
export function parseCues(text) {
  const T = '(?:(\\d+):)?(\\d{1,2}):(\\d{2})[.,](\\d{1,3})', re = new RegExp('^\\s*' + T + '\\s*-->\\s*' + T), out = [];
  const sec = (h, m, s, f) => (h || 0) * 3600 + m * 60 + +s + f.padEnd(3, '0') / 1000;
  for (const block of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)) {
    const lines = block.split('\n'), i = lines.findIndex(l => re.test(l));
    if (i < 0) continue;
    const m = re.exec(lines[i]);
    const say = lines.slice(i + 1).join('\n').replace(/<[^>]*>|\{\\[^}]*\}/g, '')
      .replace(/&(lt|gt|amp|nbsp|quot|#39|lrm|rlm);/g, (x, n) => ({ lt: '<', gt: '>', amp: '&', nbsp: '\u00A0', quot: '"', '#39': "'" }[n] || '')).trim();
    const a = sec(m[1], m[2], m[3], m[4]), b = sec(m[5], m[6], m[7], m[8]);
    if (say && b > a) out.push({ a, b, text: say });
  }
  return out;
}
function drawSubs() {
  const native = !!(v.webkitDisplayingFullscreen || document.pictureInPictureElement === v || v.webkitPresentationMode === 'picture-in-picture');
  if (fileTrack && P.cues.length) { const m = native ? 'showing' : 'hidden'; if (fileTrack.mode !== m) fileTrack.mode = m; }
  const t = v.currentTime;
  const text = !P.cues.length || native || P.want ? '' : P.cues.filter(c => c.a <= t && t < c.b).map(c => c.text).join('\n');
  setText($.line, text);
  $.subs.hidden = !text;
}
function subsMenu() {
  const all = subsAll(), i = subsNow(all);
  $.menu.replaceChildren(...['Off', ...all.map(s => s.name)].map((n, k) => {
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(k - 1 === i));
    b.dataset.sub = k - 1;
    b.innerHTML = icon('check');
    b.append(n);
    return b;
  }));
}
function subsChoose(k) {
  const s = subsAll()[Number(k)];
  pref.set(SUBS, s ? s.lang + '|' + s.name : 'off');
  $.menu.hidden = true;
  subsPick();
}

/* ---------- lock screen, headphones, control centre ---------- */

function mediaInfo() {
  const ms = navigator.mediaSession;
  if (!ms || typeof MediaMetadata === 'undefined') return;
  const { still, audio, by } = P.it, title = audio && P.it.sub || P.it.title, sub = audio ? [P.it.title !== title && P.it.title, by !== title && by].filter(Boolean).join(' · ') : P.it.sub;
  try { ms.metadata = new MediaMetadata({ title: title || '', artist: sub || 'Backseat', artwork: still ? [{ src: new URL(still, location.href).href }] : [] }); } catch (e) { /* no picture then */ }
  // with a next button an iPhone's lock screen has no room for back 10 and forward 30
  mediaAct('nexttrack', P.items[P.index + 1] && !audio ? () => P && goNext() : null);
}
function mediaAct(name, f) { try { navigator.mediaSession.setActionHandler(name, f); } catch (e) { /* not on this version */ } }
function mediaKeys(on) {
  const ms = navigator.mediaSession;
  if (!ms) return;
  const f = g => (on ? e => { if (P) g(e); } : null);
  mediaAct('play', f(() => { if (!P.intent) toggle(); }));
  mediaAct('pause', f(() => { if (P.intent) toggle(); }));
  mediaAct('seekbackward', f(e => skip(-(e.seekOffset || 10))));
  mediaAct('seekforward', f(e => skip(e.seekOffset || 30)));
  mediaAct('seekto', f(e => { if (e.seekTime != null) seekTo(e.seekTime); }));
  if (!on) { mediaAct('nexttrack', null); try { ms.metadata = null; ms.playbackState = 'none'; } catch (e) { /* fine */ } }
}
function mediaState() {
  const ms = navigator.mediaSession;
  if (!ms || !P) return;
  try {
    ms.playbackState = v.paused ? 'paused' : 'playing';
    const d = length();
    if (d && ms.setPositionState) ms.setPositionState({ duration: d, position: Math.min(here(), d), playbackRate: v.playbackRate || 1 });
  } catch (e) { /* fine */ }
}

/* ---------- the page: Back, sleep, other apps ---------- */

const onPage = {
  popstate(e) {
    if (e.state && e.state.backseatPlayer === P.id) return;
    if (P.redo) { P.redo = false; try { history.pushState({ ...(e.state || {}), backseatPlayer: P.id }, ''); } catch (x) { /* fine */ } return; }   // opened again before the last close had landed
    if (P.locked) {        // a small hand found Back: put the entry straight back
      try { history.pushState({ ...(e.state || {}), backseatPlayer: P.id }, ''); } catch (x) { /* too many in a row: still playing */ }
      $.lock.classList.remove('calm'); P.lockHideAt = now() + HIDE;
      return;
    }
    finish(true);
  },
  hashchange() { if (P && location.hash !== P.hash) finish(true); },
  visibilitychange() { if (document.hidden) leaving(); else back(); },
  pagehide: leaving,
  pageshow(e) { if (e.persisted) back(); },
  online() { if (P.retryAt) P.retryAt = now(); },
  keydown: keys
};
const relay = Object.fromEntries(Object.keys(onPage).map(k => [k, e => { if (P) onPage[k](e); }]));
function pageEvents(on) {
  for (const k in relay) (k === 'visibilitychange' ? document : window)[on ? 'addEventListener' : 'removeEventListener'](k, relay[k]);
}
function leaving() {
  if (P.leftAt == null) { P.leftAt = Date.now(); P.leftPlaying = P.intent || now() - (P.sysPause || -1e9) < 1500; }
  settleSkip();
  save(true);
}
/* Back from sleep or another app. iPhones pause the film, and sometimes throw its data away.
   Carry on by itself after a short absence, wait for a tap after a long one. */
function back() {
  const gone = P.leftAt == null ? 0 : Date.now() - P.leftAt, go = P.leftPlaying && gone < 120000;
  P.leftAt = null;
  P.lastMove = P.lastLife = P.lastTick = now();
  wake();
  if (P.dead || P.ended) return;
  if (go) P.intent = true;
  if (P.retryAt) { P.retryAt = now(); return; }
  if (v.error || v.networkState === 3) { P.tries = 0; P.want = P.want || { t: P.place, why: 'lost', tries: 0, at: 0, sent: false }; reload(); return; }
  if (go && v.paused) run();
  paint();
}
