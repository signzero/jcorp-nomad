/* People, places and My list. Kept on this phone first and copied to the board when it
   can take it. See docs/backseat-app.md for the contract.

   Every file has its own localStorage entry, so two tabs never overwrite each other's work:
     backseat:p:<person>:<path>  {p,d,s,t,q}   q:1 = the board hasn't got this one yet
     backseat:l:<person>         [title keys]
     backseat:lq:<person>:<key>  {on,n}        a My list change still to send
   Person 0 is a guest: kept on this phone only. */

const PRE = 'backseat:';
const MAX_FILES = 400, MAX_LIST = 60, BATCH = 20;
const SEND_EVERY = 20000, SEND_SOON = 1000, TIMEOUT = 10000;
const FRESH = 90000;             // places read from the board this recently count as the latest
const GAPS = [2, 4, 8, 16, 30, 60];
const CLOCK_OK = Date.UTC(2026, 0, 1) / 1000;
const FORGET = 2;

/* Under a minute or 3 % left, whichever is longer, at most 5 minutes. Clips under 4
   minutes use their last quarter, or a short one would count as watched from the start. */
export function isFinished(p, d) {
  if (!(d > 0)) return false;
  return d - p < Math.min(300, Math.max(60, d * 0.03), d / 4);
}

const parse = s => { try { return JSON.parse(s); } catch (e) { return null; } };
const whole = n => Math.max(0, Math.round(Number(n) || 0));
const okItem = i => !!i && typeof i === 'object' && Number.isFinite(i.t) && Number.isFinite(i.p);

// localStorage that never throws. What it can't keep (full, or blocked) lives in memory.
function safeStorage(real, makeRoom) {
  const mem = new Map();
  return {
    get(k) {
      if (mem.has(k)) return mem.get(k);
      try { return real ? real.getItem(k) : null; } catch (e) { return null; }
    },
    set(k, v) {
      if (real) {
        for (let go = 0; go < 2; go++) {
          try { real.setItem(k, v); mem.delete(k); return true; } catch (e) { if (go || !makeRoom()) break; }
        }
      }
      mem.set(k, v);
      return false;
    },
    del(k) { mem.delete(k); try { if (real) real.removeItem(k); } catch (e) { /* blocked */ } },
    keys() {
      const out = new Set(mem.keys());
      try { for (let i = 0; real && i < real.length; i++) out.add(real.key(i)); } catch (e) { /* blocked */ }
      return [...out].filter(k => k && k.startsWith(PRE));
    }
  };
}

export class Store extends EventTarget {
  /* env, all optional, lets tests stand in for the browser:
     storage, fetch, beacon(url, text), now() in ms, later(fn, ms), cancel(id), hidden(), page */
  constructor(env = {}) {
    super();
    const w = typeof window === 'undefined' ? null : window;
    let real = env.storage;
    if (real === undefined) { try { real = w && w.localStorage; } catch (e) { real = null; } }
    this._db = safeStorage(real, () => this._makeRoom());
    this._fetch = env.fetch || ((u, o) => fetch(u, o));
    this._beacon = env.beacon || ((u, body) => {
      try { return !!navigator.sendBeacon && navigator.sendBeacon(u, new Blob([body], { type: 'application/json' })); }
      catch (e) { return false; }
    });
    this._now = env.now || (() => Date.now());
    this._later = env.later || ((f, ms) => setTimeout(f, ms));
    this._cancel = env.cancel || (id => clearTimeout(id));
    this._hidden = env.hidden || (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
    this._page = env.page === undefined ? w : env.page;

    this.people = [];
    this.known = false;         // whether `people` ever came from the board: empty may just mean no answer
    this.who = null;
    this.list = [];
    this.offline = false;
    this._peopleRev = 0;
    this._items = new Map();    // person id -> Map(path -> item)
    this._fails = 0;
    this._timer = null; this._due = Infinity;
    this._lastSend = 0;
    this._busy = null;          // the send that is running
    this._again = false;
    this._hideSent = '';
    this._lastRefresh = 0;
    this._read = new Map();     // person id -> when the board last told us their places
    this._reading = 0;
    this._load();
  }

  /* ---------- for the screens and the player ---------- */

  /* Uses what this phone remembers straight away and refreshes behind it. Only a phone
     that knows nobody yet waits for the board. Never throws. */
  async start() {
    if (!this._started) {
      this._started = true;
      this._listen();
    }
    const fresh = this.refresh();
    if (!this.people.length) await fresh;
  }

  async choose(id) {
    const p = id == null ? null : this.people.find(x => x.id === id) || null;
    this.who = p;
    if (p) this._db.set(PRE + 'who', String(p.id)); else this._db.del(PRE + 'who');
    this._readList();
    this._fire('who');
    if (!p) return;
    const get = this._getProgress(p.id).catch(() => this._failed(true));
    // a person new to this phone: give the board a moment to say where they are up to
    if (!this._map(p.id).size) await Promise.race([get, new Promise(r => this._later(r, 3000))]);
  }

  // these two need the board, and reject with .status (0 = no answer) when it says no
  async savePerson({ id, name, face, level }) {
    const r = await this._api('/api/people', { id: id || 0, name, face, level });
    this._takePeople(r);
    return this.people.find(p => p.id === (r.id || id)) || null;
  }

  async removePerson(id) {
    this._takePeople(await this._api('/api/people?id=' + encodeURIComponent(id), undefined, 'DELETE'));
  }

  progress(path) {
    const i = this._map(this._id()).get(path);
    return i && i.s !== FORGET ? { p: i.p, d: i.d, s: i.s, t: i.t } : null;
  }

  /* Are these places the board's latest? If not, asks it. A film started on an old place must
     not save over a newer one from another device. */
  current() {
    const id = this._id(), at = this._read.get(id);
    if (!id || (at !== undefined && this._now() - at < FRESH)) return true;
    if (!this._reading && this._now() - this._lastRefresh > 5000) this.refresh();
    return false;
  }

  recent() {
    return [...this._map(this._id())].filter(([, i]) => i.s !== FORGET)
      .map(([f, i]) => [f, { p: i.p, d: i.d, s: i.s, t: i.t }]).sort((a, b) => b[1].t - a[1].t);
  }

  note(path, { p, d, s }) {
    if (!path) return;
    const id = this._id(), old = this._newest(id, path);
    const item = { p: whole(p), d: whole(d), s: s === 1 ? 1 : 0 };
    if (old && old.s === item.s && old.p === item.p && old.d === item.d && Math.abs(this._sec() - old.t) < 60) return;
    this._put(id, path, item, old);
    this._fire('progress');
    // a new title or a changed mark goes soon, a moving place goes with the next batch
    this._plan(!old || old.s !== item.s ? SEND_SOON : Math.max(SEND_SOON, this._lastSend + SEND_EVERY - this._now()));
  }

  forget(path) {
    const id = this._id(), old = this._newest(id, path);
    if (!old || old.s === FORGET) return;
    if (!id) { this._drop(id, path); }
    else { this._put(id, path, { p: 0, d: old.d, s: FORGET }, old); this._plan(SEND_SOON); }
    this._fire('progress');
  }

  /* Send what is waiting, now. Never throws. While the page is being hidden it uses
     requests that outlive the page. */
  flush() {
    if (this._hidden()) { this._sendHidden(); return Promise.resolve(); }
    if (this._fails && this._timer != null) return Promise.resolve();   // backing off: the timer has it
    return this._send();
  }

  // -> true when the title is on the list afterwards
  async toggleList(key) {
    const id = this._id();
    this._readList();
    const on = !this.list.includes(key);
    this.list = on ? [key, ...this.list].slice(0, MAX_LIST) : this.list.filter(k => k !== key);
    this._saveList(id);
    if (id) {
      this._db.set(PRE + 'lq:' + id + ':' + key, JSON.stringify({ on, n: this._now() }));
      this._plan(0);
    }
    this._fire('list');
    return on;
  }

  // ask the board for people and this person's places again. Never throws.
  async refresh() {
    this._lastRefresh = this._now();
    try {
      this._takePeople(await this._api('/api/people'));
      if (this.who) await this._getProgress(this.who.id);
      this._worked();
      if (this._waiting().length || this._listWaiting().length) this._plan(SEND_SOON);
    } catch (e) { this._failed(true); }
  }

  /* ---------- on this phone ---------- */

  _id() { return this.who ? this.who.id : 0; }
  _sec() { return Math.floor(this._now() / 1000); }
  _fire(what) { this.dispatchEvent(new CustomEvent('change', { detail: { what } })); }
  _map(id) { let m = this._items.get(id); if (!m) this._items.set(id, m = new Map()); return m; }
  _key(id, path) { return PRE + 'p:' + id + ':' + path; }

  _split(k) {   // 'backseat:p:3:/Movies/..' -> [3, '/Movies/..']
    const m = /^backseat:p:(\d+):([^]+)$/.exec(k);
    return m && [Number(m[1]), m[2]];
  }

  _load() {
    const saved = parse(this._db.get(PRE + 'people'));
    if (saved && Array.isArray(saved.people)) { this.people = saved.people; this.known = true; this._peopleRev = saved.rev || 0; }
    for (const k of this._db.keys()) {
      const at = this._split(k);
      if (!at) continue;
      const i = parse(this._db.get(k));
      if (okItem(i)) this._map(at[0]).set(at[1], i); else this._db.del(k);
    }
    const last = Number(this._db.get(PRE + 'who'));
    this.who = this.people.find(p => p.id === last) || null;
    this._readList();
  }

  _readList() {
    const l = parse(this._db.get(PRE + 'l:' + this._id()));
    this.list = Array.isArray(l) ? l.filter(k => typeof k === 'string') : [];
  }
  _saveList(id) { this._db.set(PRE + 'l:' + id, JSON.stringify(this.list)); }

  // ours or another tab's, whichever is newer
  _newest(id, path) {
    const a = this._map(id).get(path), b = parse(this._db.get(this._key(id, path)));
    return okItem(b) && (!a || b.t >= a.t) ? b : a || null;
  }

  _put(id, path, item, old) {
    const m = this._map(id);
    let t = this._sec();
    if (t < CLOCK_OK) {   // a clock that is plainly wrong: go after everything known here
      t = CLOCK_OK;
      for (const i of m.values()) if (i.t >= t) t = i.t + 1;
    }
    if (old) t = Math.max(t, old.t + 1);
    item.t = t;
    if (id) item.q = 1;
    m.set(path, item);
    this._db.set(this._key(id, path), JSON.stringify(item));
    if (m.size > MAX_FILES) this._trim(id, MAX_FILES);
  }

  _drop(id, path) { this._map(id).delete(path); this._db.del(this._key(id, path)); }

  _trim(id, keep) {
    const m = this._map(id);
    const old = [...m].filter(([, i]) => !i.q).sort((a, b) => a[1].t - b[1].t);
    let gone = 0;
    while (m.size > keep && old.length) { this._drop(id, old.shift()[0]); gone++; }
    return gone;
  }

  // storage is full: let go of older places the board also has
  _makeRoom() {
    let gone = 0;
    for (const [id, m] of this._items) if (id) gone += this._trim(id, Math.max(10, Math.floor(m.size / 2)));
    return gone > 0;
  }

  _forgetPerson(id) {
    for (const path of [...this._map(id).keys()]) this._drop(id, path);
    this._items.delete(id);
    this._db.del(PRE + 'l:' + id);
    this._db.del(PRE + 'rev:' + id);
    for (const k of this._db.keys()) if (k.startsWith(PRE + 'lq:' + id + ':')) this._db.del(k);
  }

  /* ---------- the board ---------- */

  async _api(url, body, method, keepalive) {
    const stop = typeof AbortController === 'undefined' ? null : new AbortController();
    const timer = stop && this._later(() => stop.abort(), TIMEOUT);
    try {
      const o = { method: method || (body === undefined ? 'GET' : 'POST'), cache: 'no-store' };
      if (stop) o.signal = stop.signal;
      if (body !== undefined) {
        o.headers = { 'Content-Type': 'application/json' };
        o.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      if (keepalive) o.keepalive = true;
      const r = await this._fetch(url, o);
      if (!r.ok) throw Object.assign(new Error('Board said ' + r.status), { status: r.status });
      return await r.json();
    } catch (e) {
      if (e.status === undefined) e = Object.assign(new Error('No answer from the board'), { status: 0 });
      throw e;
    } finally { if (stop) this._cancel(timer); }
  }

  _takePeople(r) {
    if (!r || !Array.isArray(r.people)) throw new Error('Odd reply from the board');
    const before = JSON.stringify([this.known, this.people]), had = this.who;
    this.known = true;
    this.people = r.people;
    this._peopleRev = r.rev || 0;
    this._db.set(PRE + 'people', JSON.stringify({ rev: this._peopleRev, people: this.people }));
    // ids are used again once a person is gone, so nothing of theirs may stay behind
    const ids = new Set(this.people.map(p => p.id));
    const known = new Set(this._items.keys());
    for (const k of this._db.keys()) { const m = /^backseat:(?:lq?|rev):(\d+)/.exec(k); if (m) known.add(Number(m[1])); }
    for (const id of known) if (id && !ids.has(id)) this._forgetPerson(id);
    if (had) this.who = this.people.find(p => p.id === had.id) || null;
    if (had && !this.who) { this._db.del(PRE + 'who'); this._readList(); }
    if (JSON.stringify([this.known, this.people]) !== before) this._fire('people');
    if (had && JSON.stringify(had) !== JSON.stringify(this.who)) this._fire('who');
  }

  async _getProgress(id) {
    let r;
    this._reading++;
    try { r = await this._api('/api/progress?who=' + id); } finally { this._reading--; }
    if (!r || !Array.isArray(r.items)) throw new Error('Odd reply from the board');
    if (!this.people.some(p => p.id === id)) return;
    this._read.set(id, this._now());
    const m = this._map(id), seen = new Set(), revKey = PRE + 'rev:' + id;
    // a lower number than before means the board went back to an older copy
    const wentBack = (r.rev || 0) < Number(this._db.get(revKey) || 0);
    this._db.set(revKey, String(r.rev || 0));
    let changed = false, send = false;
    for (const b of r.items) {
      if (!b || typeof b.f !== 'string' || !okItem(b)) continue;
      seen.add(b.f);
      const mine = this._newest(id, b.f);
      if (!mine || b.t > mine.t) {
        const i = { p: b.p, d: b.d || 0, s: b.s === 1 ? 1 : 0, t: b.t };
        m.set(b.f, i);
        this._db.set(this._key(id, b.f), JSON.stringify(i));
        changed = true;
      } else if (b.t < mine.t && !mine.q) { this._requeue(id, b.f, mine); send = true; }
    }
    for (const [f, i] of [...m]) {
      if (seen.has(f) || i.q) continue;
      if (wentBack) { this._requeue(id, f, i); send = true; }
      else { this._drop(id, f); changed = true; }     // taken off on another phone
    }
    if (changed && this._id() === id) this._fire('progress');
    if (Array.isArray(r.list)) this._takeList(id, r.list);
    if (send) this._plan(SEND_SOON);
  }

  _requeue(id, f, i) { i = { ...i, q: 1 }; this._map(id).set(f, i); this._db.set(this._key(id, f), JSON.stringify(i)); }

  _takeList(id, list) {
    for (const { key, on } of this._listWaiting(id)) {   // changes the board hasn't had yet stay
      list = list.filter(k => k !== key);
      if (on) list.unshift(key);
    }
    const text = JSON.stringify(list);
    if (text === this._db.get(PRE + 'l:' + id)) return;
    this._db.set(PRE + 'l:' + id, text);
    if (this._id() === id) { this.list = list; this._fire('list'); }
  }

  _listWaiting(only) {
    const out = [];
    for (const k of this._db.keys()) {
      const m = /^backseat:lq:(\d+):([^]+)$/.exec(k), v = m && parse(this._db.get(k));
      if (v && (only === undefined || Number(m[1]) === only)) out.push({ k, id: Number(m[1]), key: m[2], on: v.on, n: v.n });
    }
    return out.sort((a, b) => a.n - b.n);
  }

  // [{id, items}] of up to BATCH each. Newest first, so the latest place goes even if little gets out
  _waiting() {
    const out = [];
    for (const [id, m] of this._items) {
      if (!id) continue;
      const q = [...m].filter(([, i]) => i.q).sort((a, b) => b[1].t - a[1].t)
        .map(([f, i]) => ({ f, p: i.p, d: i.d, s: i.s, t: i.t }));
      for (let n = 0; n < q.length; n += BATCH) out.push({ id, items: q.slice(n, n + BATCH) });
    }
    return out;
  }

  _sent(id, items) {
    for (const x of items) {
      const i = this._newest(id, x.f);
      if (!i || i.t !== x.t) continue;      // moved on meanwhile: still to send
      if (i.s === FORGET) { this._drop(id, x.f); continue; }
      const { q, ...done } = i;
      this._map(id).set(x.f, done);
      this._db.set(this._key(id, x.f), JSON.stringify(done));
    }
  }

  _plan(ms) {
    if (!this._id() && !this._waiting().length && !this._listWaiting().length && !this._fails) return;
    if (this._fails && this._timer != null) return;      // backing off
    const due = this._now() + Math.max(0, ms);
    if (this._timer != null && this._due <= due) return;
    this._setTimer(due);
  }

  _setTimer(due) {
    if (this._timer != null) this._cancel(this._timer);
    this._due = due;
    this._timer = this._later(() => {
      this._timer = null; this._due = Infinity;
      if (this._needRefresh) { this._needRefresh = false; this.refresh(); } else this._send();
    }, Math.max(0, due - this._now()));
  }

  _send() {
    if (this._busy) { this._again = true; return this._busy; }
    if (this._timer != null) { this._cancel(this._timer); this._timer = null; this._due = Infinity; }
    this._busy = this._sendAll().then(() => this._worked(), () => this._failed()).then(() => {
      this._busy = null;
      if (this._again) { this._again = false; if (!this._fails) return this._send(); }
    });
    return this._busy;
  }

  async _sendAll() {
    for (const b of this._waiting()) await this._sendBatch(b.id, b.items);
    for (const c of this._listWaiting()) {
      let r;
      try { r = await this._api('/api/list', { who: c.id, f: c.key, on: c.on }, 'POST', true); }
      catch (e) { if (!this._refused(e)) throw e; if (e.status === 404) this._gone(); }
      const now = parse(this._db.get(c.k));
      if (now && now.n === c.n && now.on === c.on) this._db.del(c.k);
      if (r && Array.isArray(r.list)) this._takeList(c.id, r.list);
    }
  }

  async _sendBatch(id, items) {
    this._lastSend = this._now();
    try {
      const r = await this._api('/api/progress', { who: id, items }, 'POST', true);
      if (r && r.rev) this._db.set(PRE + 'rev:' + id, String(r.rev));
      this._sent(id, items);
    } catch (e) {
      if (!this._refused(e)) throw e;
      if (e.status === 404) return this._gone();
      // one bad entry mustn't hold up the rest
      if (items.length > 1) for (const i of items) await this._sendBatch(id, [i]);
      else this._sent(id, items);
    }
  }

  _refused(e) { return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429; }

  // this person was removed on another phone
  _gone() { this._needRefresh = true; this._setTimer(this._now()); }

  _worked() {
    this._fails = 0;
    if (this.offline) { this.offline = false; this._fire('offline'); }
  }

  _failed(refresh) {
    if (refresh) this._needRefresh = true;
    const gap = GAPS[Math.min(this._fails, GAPS.length - 1)] * 1000;
    this._fails++;
    // one busy answer is normal and not worth telling anyone about
    if (this._fails > 1 && !this.offline) { this.offline = true; this._fire('offline'); }
    this._setTimer(this._now() + gap + Math.random() * gap / 4);
  }

  /* The page is going away and may never run again. Everything is already on the phone; this
     is the last chance to tell the board. It stays queued unless an answer comes back. */
  _sendHidden() {
    const batches = this._waiting().slice(0, 4), mark = JSON.stringify(batches);
    if (!batches.length || mark === this._hideSent) return;
    this._hideSent = mark;
    this._lastSend = this._now();
    const keeps = typeof Request === 'undefined' || 'keepalive' in Request.prototype;
    for (const b of batches) {
      const body = JSON.stringify({ who: b.id, items: b.items });
      const beacon = () => this._beacon('/api/progress', body);
      if (!keeps && beacon()) continue;
      try {
        this._fetch('/api/progress', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body })
          .then(r => { if (r.ok) this._sent(b.id, b.items); else this._hideSent = ''; }, () => { this._hideSent = ''; beacon(); });
      } catch (e) { beacon(); }
    }
  }

  _listen() {
    const w = this._page;
    if (!w || !w.addEventListener) return;
    const doc = w.document;
    w.addEventListener('pagehide', () => this._sendHidden());
    const back = () => {
      if (this._hidden()) return this._sendHidden();
      this._hideSent = '';
      if (this._now() - this._lastRefresh < 15000) { if (this._waiting().length) this._plan(SEND_SOON); return; }
      this.refresh();
    };
    if (doc) doc.addEventListener('visibilitychange', back);
    w.addEventListener('pageshow', e => { if (e.persisted) back(); });
    w.addEventListener('storage', e => this._otherTab(e));
  }

  _otherTab(e) {
    if (!e.key || !e.key.startsWith(PRE)) return;
    const at = this._split(e.key);
    if (at) {
      const m = this._map(at[0]), theirs = parse(e.newValue), mine = m.get(at[1]);
      if (okItem(theirs)) { if (mine && mine.t > theirs.t) return; m.set(at[1], theirs); }
      else if (!mine || !mine.q || mine.s === FORGET) m.delete(at[1]);
      if (at[0] === this._id()) this._fire('progress');
    } else if (e.key === PRE + 'l:' + this._id()) { this._readList(); this._fire('list'); }
    else if (e.key === PRE + 'people') {
      const v = parse(e.newValue);
      if (!v || !Array.isArray(v.people)) return;
      this.people = v.people; this._peopleRev = v.rev || 0;
      if (this.who) {
        this.who = v.people.find(p => p.id === this.who.id) || null;
        this._readList();
        this._fire('who');
      }
      this._fire('people');
    }
  }
}

export const store = new Store();
