// node --test tools/apptest/store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, isFinished } from '../../SD_Card_Template/app/store.js';

const T0 = Date.UTC(2026, 11, 26) / 1000;

class FakeStorage {
  constructor(max = Infinity) { this.m = new Map(); this.max = max; }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) {
    let size = 0;
    for (const [a, b] of this.m) if (a !== k) size += a.length + b.length;
    if (size + k.length + v.length > this.max) throw new Error('QuotaExceededError');
    this.m.set(k, String(v));
  }
  removeItem(k) { this.m.delete(k); }
}

// the board, as the contract describes it
class Board {
  constructor() {
    this.people = [{ id: 1, name: 'Aria', face: 2, level: 1 }, { id: 2, name: 'Mum', face: 0, level: 2 }];
    this.rev = 5; this.prog = { 1: new Map(), 2: new Map() }; this.lists = { 1: [], 2: [] };
    this.log = []; this.mode = 'ok';
  }
  async handle(url, o = {}) {
    const body = o.body ? JSON.parse(o.body) : null, m = o.method || 'GET';
    this.log.push({ url, m, body, keepalive: !!o.keepalive });
    if (this.mode === 'dead') throw new TypeError('Load failed');
    if (this.mode === 'busy') return { ok: false, status: 503, json: async () => ({}) };
    if (this.gate) await this.gate;
    const ok = v => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(v)) });
    const no = s => ({ ok: false, status: s, json: async () => ({}) });
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/people') {
      let id;
      if (m === 'POST') {
        if (!body.name) return no(400);
        id = body.id || Math.max(0, ...this.people.map(p => p.id)) + 1;
        const p = { ...body, id }, i = this.people.findIndex(x => x.id === id);
        if (i < 0) { this.people.push(p); this.prog[id] = new Map(); this.lists[id] = []; } else this.people[i] = p;
        this.rev++;
      } else if (m === 'DELETE') this.remove(Number(u.searchParams.get('id')));
      return ok({ rev: this.rev, people: this.people, ...(id ? { id } : {}) });
    }
    const who = body ? body.who : Number(u.searchParams.get('who'));
    if (!this.prog[who]) return no(404);
    if (u.pathname === '/api/progress') {
      if (m === 'GET') return ok({ rev: this.rev, items: [...this.prog[who].values()], list: this.lists[who] });
      if (body.items.length > 20 || body.items.some(i => i.f === '/bad')) return no(400);
      for (const i of body.items) {
        const had = this.prog[who].get(i.f);
        if (had && had.t >= i.t) continue;
        if (i.s === 2) this.prog[who].delete(i.f); else this.prog[who].set(i.f, i);
      }
      return ok({ rev: ++this.rev });
    }
    const l = this.lists[who].filter(k => k !== body.f);
    this.lists[who] = body.on ? [body.f, ...l] : l;
    return ok({ rev: ++this.rev, list: this.lists[who] });
  }
  remove(id) { this.people = this.people.filter(p => p.id !== id); delete this.prog[id]; delete this.lists[id]; this.rev++; }
  posts(path = '/api/progress') { return this.log.filter(x => x.m === 'POST' && x.url === path); }
}

class World {
  constructor() { this.t = T0 * 1000; this.jobs = new Map(); this.n = 0; }
  make(board, storage, extra = {}) {
    const page = new EventTarget(); page.document = new EventTarget();
    const w = this, state = { hidden: false, beacons: [] };
    const s = new Store({
      storage, page, fetch: (u, o) => board.handle(u, o), now: () => w.t,
      later: (f, ms) => { w.jobs.set(++w.n, { f, at: w.t + ms }); return w.n; }, cancel: id => w.jobs.delete(id),
      hidden: () => state.hidden, beacon: (u, b) => { state.beacons.push(JSON.parse(b)); return true; }, ...extra
    });
    return Object.assign(s, { page, state });
  }
  async settle() { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); }
  async run(ms) {
    const end = this.t + ms;
    for (;;) {
      await this.settle();
      const next = [...this.jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.jobs.delete(next[0]); this.t = Math.max(this.t, next[1].at); next[1].f();
    }
    this.t = end; await this.settle();
  }
}
async function ready(id = 1) {
  const w = new World(), b = new Board(), db = new FakeStorage(), s = w.make(b, db);
  await s.start(); if (id) await s.choose(id);
  b.log.length = 0;
  return { w, b, db, s };
}
const UP = '/Movies/Up (2009)/Up (2009).mp4';

test('finished follows the contract', () => {
  assert.equal(isFinished(5760 - 180, 5760), false);
  assert.equal(isFinished(5760 - 170, 5760), true);       // 3 % of 96 min = 173 s
  assert.equal(isFinished(1320 - 59, 1320), true);
  assert.equal(isFinished(1320 - 61, 1320), false);
  assert.equal(isFinished(14400 - 310, 14400), false);    // at most 5 minutes
  assert.equal(isFinished(0, 40), false);                 // a short clip isn't finished at the start
  assert.equal(isFinished(100, 0), false);
});

test('reads people, picks a person, remembers them after a reload', async () => {
  const { w, b, db, s } = await ready();
  assert.deepEqual(s.people.map(p => p.name), ['Aria', 'Mum']);
  const again = w.make(b, db);
  assert.equal(again.who.name, 'Aria');
  await again.choose(null);
  assert.equal(w.make(b, db).who, null);
});

test('a place is on the phone at once, and goes to the board about every 20 s', async () => {
  const { w, b, db, s } = await ready();
  for (let p = 5; p <= 60; p += 5) { s.note(UP, { p, d: 5760, s: 0 }); assert.equal(s.progress(UP).p, p); await w.run(5000); }
  assert.ok(b.posts().length >= 3 && b.posts().length <= 4, 'posts: ' + b.posts().length);
  assert.ok(b.posts().every(x => x.keepalive));
  assert.equal(w.make(b, db).progress(UP).p, 60);
  await w.run(20000);
  assert.equal(b.prog[1].get(UP).p, 60);
});

test('flush sends now, and the queue survives a reload while the board is away', async () => {
  const { w, b, db, s } = await ready();
  b.mode = 'dead';
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.flush();
  assert.equal(b.prog[1].size, 0);
  b.mode = 'ok';
  const again = w.make(b, db);
  await again.start(); await w.run(2000);
  assert.equal(b.prog[1].get(UP).p, 100);
  assert.equal(again._waiting().length, 0);
});

test('newest t wins both ways', async () => {
  const { w, b, s } = await ready();
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.flush();
  b.prog[1].set(UP, { f: UP, p: 900, d: 5760, s: 0, t: T0 + 500 }); await s.refresh();
  assert.equal(s.progress(UP).p, 900);
  b.prog[1].set(UP, { f: UP, p: 7, d: 5760, s: 0, t: T0 - 500 }); await s.refresh();
  assert.equal(s.progress(UP).p, 900);
  await w.run(3000);
  assert.equal(b.prog[1].get(UP).p, 900, 'the board is told again');
});

test('a wrong clock still lets the newest action win', async () => {
  const { w, b, s } = await ready();
  b.prog[1].set(UP, { f: UP, p: 900, d: 5760, s: 0, t: T0 + 9000 }); await s.refresh();
  s.note(UP, { p: 1000, d: 5760, s: 0 });
  assert.equal(s.progress(UP).t, T0 + 9001);
  await s.flush();
  assert.equal(b.prog[1].get(UP).p, 1000);
  w.t = 1000 * 1000;      // 1970
  s.note('/Movies/New.mp4', { p: 50, d: 5760, s: 0 });
  assert.equal(s.recent()[0][0], '/Movies/New.mp4');
  s.note('/Movies/New.mp4', { p: 60, d: 5760, s: 0 });
  assert.equal(s.recent()[0][1].p, 60);
});

test('batches of at most 20, and one bad entry does not block the rest', async () => {
  const { b, s } = await ready();
  for (let i = 0; i < 44; i++) s.note('/Movies/' + i + '.mp4', { p: 100, d: 5000, s: 0 });
  s.note('/bad', { p: 1, d: 2, s: 0 });
  await s.flush();
  assert.equal(b.prog[1].size, 44);
  assert.ok(b.posts().every(x => x.body.items.length <= 20));
  b.log.length = 0; await s.flush();
  assert.equal(b.posts().length, 0);
});

test('backs off when the board is busy, says offline, and recovers', async () => {
  const { w, b, s } = await ready();
  const seen = []; s.addEventListener('change', e => { if (e.detail.what === 'offline') seen.push(s.offline); });
  b.mode = 'busy';
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.flush();
  assert.equal(s.offline, false, 'one busy answer is not offline');
  for (let i = 0; i < 24; i++) { await w.run(5000); s.note(UP, { p: 105 + i * 5, d: 5760, s: 0 }); s.flush(); }
  assert.equal(s.offline, true);
  assert.ok(b.posts().length <= 7, 'posts while busy: ' + b.posts().length);
  b.mode = 'ok'; await w.run(90000);
  assert.deepEqual(seen, [true, false]);
  assert.equal(b.prog[1].get(UP).p, 220);
});

test('a place noted while a send is on its way is not lost', async () => {
  const { b, s } = await ready();
  let open; b.gate = new Promise(r => { open = r; });
  s.note(UP, { p: 100, d: 5760, s: 0 }); const f = s.flush();
  s.note(UP, { p: 130, d: 5760, s: 0 }); s.flush();
  open(); await f;
  assert.equal(b.prog[1].get(UP).p, 130);
});

test('hiding the page sends with keepalive, once, and keeps the entry until an answer', async () => {
  const { w, b, db, s } = await ready();
  s.note(UP, { p: 321, d: 5760, s: 0 });
  s.state.hidden = true;
  let open; b.gate = new Promise(r => { open = r; });
  s.page.document.dispatchEvent(new Event('visibilitychange'));
  s.page.dispatchEvent(new Event('pagehide')); s.flush();
  assert.equal(b.posts().length, 1);
  assert.equal(b.posts()[0].keepalive, true);
  assert.equal(w.make(b, db)._waiting().length, 1);
  open(); await w.settle();
  assert.equal(s._waiting().length, 0);
});

test('sendBeacon is the fallback', async () => {
  const { w, b, s } = await ready();
  s.note(UP, { p: 321, d: 5760, s: 0 });
  b.mode = 'dead'; s.state.hidden = true; s.flush(); await w.settle();
  assert.equal(s.state.beacons[0].items[0].p, 321);
  assert.equal(s._waiting().length, 1);
});

test('forget reaches the board, and other phones drop it', async () => {
  const { w, b, s } = await ready();
  const other = w.make(b, new FakeStorage()); await other.start(); await other.choose(1);
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.flush(); await other.refresh();
  assert.equal(other.progress(UP).p, 100);
  w.t += 5000; s.forget(UP);
  assert.equal(s.progress(UP), null); assert.equal(s.recent().length, 0);
  await s.flush(); await other.refresh();
  assert.equal(b.prog[1].size, 0); assert.equal(other.progress(UP), null);
  s.note(UP, { p: 8, d: 5760, s: 0 }); assert.equal(s.progress(UP).p, 8);
});

test('a board that went back to an older copy is told again', async () => {
  const { w, b, s } = await ready();
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.flush();
  b.prog[1].clear(); b.rev = 2;
  await s.refresh(); await w.run(3000);
  assert.equal(b.prog[1].get(UP).p, 100);
});

test('a guest stays on the phone and apart from everyone', async () => {
  const { w, b, db, s } = await ready(null);
  s.note(UP, { p: 100, d: 5760, s: 0 }); await s.toggleList('/Shows/Bluey'); await s.flush(); await w.run(60000);
  assert.equal(b.posts().length + b.posts('/api/list').length, 0);
  assert.equal(w.make(b, db).progress(UP).p, 100);
  await s.choose(1);
  assert.equal(s.progress(UP), null); assert.deepEqual(s.list, []);
});

test('My list: at once here, queued while away, merged with the board', async () => {
  const { w, b, db, s } = await ready();
  b.lists[1] = ['/Shows/A'];
  b.mode = 'dead';
  assert.equal(await s.toggleList(UP), true); await w.run(100);
  b.mode = 'ok';
  const again = w.make(b, db); await again.start(); await w.settle();
  assert.deepEqual(again.list, [UP, '/Shows/A']);
  await w.run(3000);
  assert.deepEqual(b.lists[1], [UP, '/Shows/A']);
  assert.equal(await again.toggleList(UP), false); await w.run(100);
  assert.deepEqual(b.lists[1], ['/Shows/A']);
});

test('saving and removing people; a removed person leaves nothing behind', async () => {
  const { w, b, db, s } = await ready();
  const p = await s.savePerson({ name: 'Leo', face: 3, level: 1 });
  assert.equal(p.id, 3);
  await assert.rejects(s.savePerson({ name: '' }), e => e.status === 400);
  s.note(UP, { p: 100, d: 5760, s: 0 });
  b.remove(1);                                  // on another phone
  await s.flush(); await w.run(2000);
  assert.equal(s.who, null);
  assert.equal([...db.m.keys()].filter(k => /:1(:|$)/.test(k)).length, 0);
  await s.removePerson(3);
  assert.deepEqual(s.people.map(x => x.id), [2]);
});

test('two tabs do not undo each other', async () => {
  const { w, b, db, s } = await ready();
  const two = w.make(b, db); await two.start();
  const tell = (from, to) => { const old = db.setItem.bind(db); from._db.set = (k, v) => { old(k, v); to.page.dispatchEvent(Object.assign(new Event('storage'), { key: k, newValue: v })); return true; }; };
  tell(s, two);
  s.note(UP, { p: 500, d: 5760, s: 0 });
  two.note('/Movies/B.mp4', { p: 40, d: 5000, s: 0 });
  assert.equal(two.progress(UP).p, 500);
  two.note(UP, { p: 700, d: 5760, s: 0 });
  const third = w.make(b, db);
  assert.equal(third.progress(UP).p, 700); assert.equal(third.progress('/Movies/B.mp4').p, 40);
  s.note(UP, { p: 710, d: 5760, s: 0 });        // s never heard about 700, still goes after it
  assert.equal(third._newest(1, UP).p, 710);
});

test('full or blocked storage never breaks anything', async () => {
  const b = new Board(), w = new World();
  for (const storage of [new FakeStorage(700), null, { get length() { throw 1; }, key() { throw 1; }, getItem() { throw 1; }, setItem() { throw 1; }, removeItem() { throw 1; } }]) {
    const s = w.make(b, storage); await s.start(); await s.choose(1);
    for (let i = 0; i < 30; i++) { w.t += 1000; s.note('/Movies/' + i + '.mp4', { p: i + 10, d: 5000, s: 0 }); await s.flush(); }
    assert.equal(s.progress('/Movies/29.mp4').p, 39);
    assert.equal(b.prog[1].get('/Movies/29.mp4').p, 39);
  }
});

test('keeps at most 400 files', async () => {
  const { w, s } = await ready();
  for (let i = 0; i < 420; i++) { w.t += 1000; s.note('/Movies/' + i + '.mp4', { p: 100, d: 5000, s: 0 }); if (i % 20 === 19) await s.flush(); }
  assert.ok(s.recent().length <= 400); assert.ok(s.progress('/Movies/419.mp4'));
});

test('first start with no board: resolves, then fills in by itself', async () => {
  const w = new World(), b = new Board(); b.mode = 'busy';
  const s = w.make(b, new FakeStorage()); await s.start();
  assert.deepEqual(s.people, []);
  b.mode = 'ok'; await w.run(4000);
  assert.equal(s.people.length, 2);
});
