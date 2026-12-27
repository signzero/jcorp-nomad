// node tools/apptest/player.e2e.js [name part]     needs playwright (Chromium), ffmpeg
// Plays short made-up clips from its own little server, which can be slow, busy or gone.
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync } = require('child_process');
const assert = require('assert/strict');
let pw; for (const m of ['playwright', '/opt/node22/lib/node_modules/playwright']) { try { pw = require(m); break; } catch (e) { /* next */ } }

const REPO = path.resolve(__dirname, '../..'), APP = path.join(REPO, 'SD_Card_Template');
const CARD = path.join(os.tmpdir(), 'backseat-player-e2e');
const SHOTS = process.env.SHOTS;

function clips() {
  const make = (name, secs) => {
    if (fs.existsSync(path.join(CARD, name + '.m3u8'))) return;
    const src = path.join(CARD, 'src'); fs.mkdirSync(src, { recursive: true });
    const f = path.join(src, name + '.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=24:d=${secs}`, '-f', 'lavfi', '-i', `sine=440:d=${secs}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '400k', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', f]);
    execFileSync('bash', [path.join(REPO, 'tools/format-test/backseat-encode.sh'), 'package', CARD, f], { env: { ...process.env, CODEC: 'h264' } });
  };
  make('Film One', 600); make('Ep 1', 40); make('Ep 2', 60); make('Ep 3', 40);
  fs.writeFileSync(path.join(CARD, 'one.en.vtt'), 'WEBVTT\n\n00:00.000 --> 09:00.000\nHello &amp; <i>welcome</i>\n');
  fs.writeFileSync(path.join(CARD, 'one.srt'), '1\r\n00:00:00,000 --> 00:09:00,000\r\nKia ora\r\n');
}

const net = { mode: 'ok', slow: 0, late: 0, open: new Set(), log: [], posts: [], prog: {}, reset() { this.mode = 'ok'; this.slow = 0; this.late = 0; this.log = []; this.posts = []; this.prog = {}; } };
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>t</title>
<body style="height:3000px;margin:0;background:#121113;color:#fff"><button id="go" style="padding:30px">Open</button><div id="player" hidden></div>
<script type="module">
import {openPlayer} from '/app/player.js'; import {store} from '/app/store.js';
Object.assign(window,{openPlayer,store,shut:[],changed:[],hashes:0}); addEventListener('hashchange',()=>hashes++);
await store.start(); await store.choose(1);
go.onclick=()=>{ window.h=openPlayer({...window.args,onClose:i=>shut.push([i,document.querySelector('#player').hidden,history.state&&history.state.backseatPlayer||null]),onChange:i=>changed.push(i)}) };
window.ready=1;</script>`;
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.m3u8': 'application/vnd.apple.mpegurl', '.mp4': 'video/mp4', '.vtt': 'text/vtt' };

const server = http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'), p = decodeURIComponent(u.pathname);
  if (p === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  if (p === '/favicon.ico') return r.end();
  const media = !p.startsWith('/app/') && !p.startsWith('/api/');
  if (!p.startsWith('/app/') && net.mode === 'dead') return q.socket.destroy();
  if (!p.startsWith('/app/') && net.mode === 'busy') { r.statusCode = 503; return r.end(); }
  if (p.startsWith('/api/')) {
    r.setHeader('content-type', 'application/json');
    if (p === '/api/people') return r.end('{"rev":1,"people":[{"id":1,"name":"Aria","face":2,"level":2}]}');
    let b = ''; for await (const c of q) b += c;
    if (q.method === 'POST') { const j = JSON.parse(b); net.posts.push(j); for (const i of j.items || []) if (!(net.prog[i.f]?.t >= i.t)) net.prog[i.f] = i; return r.end('{"rev":3}'); }
    await wait(net.late);
    return r.end(JSON.stringify({ rev: 2, items: Object.values(net.prog), list: [] }));
  }
  const f = media ? path.join(CARD, p) : path.join(APP, p);
  if (!fs.existsSync(f)) { r.statusCode = 404; return r.end(); }
  const size = fs.statSync(f).size, m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
  const a = m ? +m[1] : 0, z = m && m[2] ? Math.min(+m[2], size - 1) : size - 1;
  if (media) net.log.push({ p, a, z, at: Date.now() });
  r.writeHead(m ? 206 : 200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'content-length': z - a + 1, 'accept-ranges': 'bytes', 'cache-control': 'no-store', ...(m ? { 'content-range': `bytes ${a}-${z}/${size}` } : {}) });
  if (media) { net.open.add(r); r.on('close', () => net.open.delete(r)); }
  const s = fs.createReadStream(f, { start: a, end: z, highWaterMark: 16384 });
  r.on('close', () => s.destroy());
  try { for await (const c of s) {
    while (net.mode === 'stall' && media && !r.destroyed) await wait(50);
    if (net.mode === 'dead' && media) return r.destroy();
    if (net.slow && media) await wait(c.length * 8 / net.slow);     // kbit/s
    if (r.destroyed) return;
    if (!r.write(c)) await new Promise(d => { r.once('drain', d); r.once('close', d); });
  } } catch (e) { return; }      // the browser hung up
  r.end();
}).on('clientError', () => {});
const wait = ms => new Promise(r => setTimeout(r, ms));

const item = (n, x = {}) => ({ path: `/Movies/${n}.mp4`, src: `/${encodeURIComponent(n)}.m3u8`, title: 'Our Show', sub: 'S1 E1, ' + n, ...x });
const film = x => [item('Film One', { title: 'Film One', sub: '2015', ...x })];
const eps = () => [1, 2, 3].map(i => item('Ep ' + i));

let base, browser;
async function open(args, { saved, phone = true, before, stay } = {}) {
  net.reset();
  const c = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 750 }, hasTouch: phone, isMobile: phone });
  const p = await c.newPage();
  p.errors = []; p.on('pageerror', e => p.errors.push(e.message));
  await p.goto(base); await p.waitForFunction('window.ready', null, { timeout: 8000 });
  await p.evaluate(([a, s]) => { window.args = a; for (const [f, i] of Object.entries(s || {})) store.note(f, i); }, [args, saved]);
  // remember every picture and time the person could have seen, and every seek
  await p.evaluate(() => { window.seen = []; window.seeks = []; });
  if (before) await before(p);
  await p.evaluate(() => { const go = document.querySelector('#go'); go.addEventListener('click', () => {
    const v = window.v = document.querySelector('#player video');
    v.addEventListener('seeking', () => seeks.push(v.currentTime));
    setInterval(() => { if (document.querySelector('.p-cover.off') && !v.paused) seen.push(v.currentTime); }, 50);
  }, { once: true }); });
  await p.click('#go');
  if (!stay) await playing(p);
  return p;
}
const playing = (p, ms = 15000) => p.waitForFunction(() => document.querySelector('.p-cover.off') && !v.paused && !v.seeking && v.readyState > 2, null, { timeout: ms });
const ct = p => p.evaluate(() => v.currentTime);
const tap = (p, s) => p.locator(s).tap();
const center = async (p, s) => { const b = await p.locator(s).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, b }; };
const shot = (p, n) => SHOTS && p.screenshot({ path: path.join(SHOTS, n + '.png') });
const near = (a, b, by = 2, why = '') => assert.ok(Math.abs(a - b) <= by, `${why} ${a} should be near ${b}`);

const tests = {
  async 'starts from the tap, with sound, controls hide and come back'() {
    const p = await open({ items: film() });
    assert.equal(await p.evaluate(() => v.muted), false);
    await shot(p, 'playing');
    await p.waitForSelector('#player.idle', { timeout: 6000 });
    await p.touchscreen.tap(195, 200);
    assert.equal(await p.evaluate(() => document.querySelector('#player').classList.contains('idle')), false);
    assert.equal(await p.evaluate(() => v.paused), false, 'a tap only shows the controls');
    await tap(p, '.p-pp'); assert.equal(await p.evaluate(() => v.paused), true);
    await wait(3600); assert.equal(await p.evaluate(() => document.querySelector('#player').classList.contains('idle')), false, 'stay while paused');
    return p;
  },
  async 'goes to the saved place without showing the opening'() {
    const p = await open({ items: film() }, { saved: { '/Movies/Film One.mp4': { p: 300, d: 600, s: 0 } } });
    near(await ct(p), 300, 3);
    assert.ok(await p.evaluate(() => Math.min(...seen) > 290), 'nothing before the place was seen');
    assert.equal(await p.evaluate(() => seeks.length), 1);
    return p;
  },
  async 'a newer place from another device wins, even when it arrives late'() {
    const f = '/Movies/Film One.mp4';
    const p = await open({ items: film() }, { saved: { [f]: { p: 30, d: 600, s: 0 } }, stay: true, before: async p => {
      await p.evaluate(() => { store._read.clear(); store._lastRefresh = -1e9; });
      net.prog = { [f]: { f, p: 400, d: 600, s: 0, t: Math.floor(Date.now() / 1000) + 5 } }; net.late = 7000;
    } });
    await wait(6000);
    assert.ok(!net.posts.some(x => (x.items || []).some(i => i.p < 300 && i.p > 31)), 'nothing older was sent');
    await p.waitForFunction(() => v.currentTime > 399 && !v.seeking, null, { timeout: 9000 });
    await wait(6500);
    assert.ok(await p.evaluate(f => store.progress(f).p, f) >= 400);
    return p;
  },
  async 'asks again when an early seek is ignored, and never saves 0 meanwhile'() {
    const p = await open({ items: film() }, { saved: { '/Movies/Film One.mp4': { p: 300, d: 600, s: 0 } }, stay: true, before: p => p.evaluate(() => {
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime'); window.ignored = 0;
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...d, set(x) { if (x > 5 && ignored < 2) { ignored++; return; } d.set.call(this, x); } });
      window.low = 1e9; const f = store.note; store.note = function (a, i) { low = Math.min(low, i.p); return f.call(this, a, i); };
    }) });
    await p.waitForFunction(() => v.currentTime > 299, null, { timeout: 15000 }); await playing(p);
    await tap(p, '.p-pp');
    assert.equal(await p.evaluate(() => ignored), 2);
    assert.ok(await p.evaluate(() => low >= 299));
    assert.ok(await p.evaluate(() => Math.min(...seen) > 290));
    return p;
  },
  async 'gives in after many ignored seeks, says so, and keeps the saved place'() {
    const p = await open({ items: film() }, { saved: { '/Movies/Film One.mp4': { p: 300, d: 600, s: 0 } }, stay: true, before: p => p.evaluate(() => {
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime'); window.block = true;
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...d, set(x) { if (!block) d.set.call(this, x); } });
    }) });
    await p.waitForSelector('.p-msg:not([hidden])', { timeout: 25000 });
    assert.match(await p.textContent('.p-msg'), /5:00/);
    await wait(5500);
    assert.equal(await p.evaluate(() => store.progress('/Movies/Film One.mp4').p), 300);
    await p.evaluate(() => { block = false; }); await tap(p, '.p-msg button');
    await p.waitForFunction(() => v.currentTime > 299, null, { timeout: 8000 });
    return p;
  },
  async 'from wins over the saved place; watched starts over; opened by mistake changes nothing'() {
    let p = await open({ items: film(), from: 0 }, { saved: { '/Movies/Film One.mp4': { p: 300, d: 600, s: 0 } } });
    assert.ok(await ct(p) < 5); await p.context().close();
    p = await open({ items: film() }, { saved: { '/Movies/Film One.mp4': { p: 600, d: 600, s: 1 } } });
    assert.ok(await ct(p) < 5);
    await tap(p, '[data-do=close]');
    assert.equal(await p.evaluate(() => store.progress('/Movies/Film One.mp4').s), 1);
    return p;
  },
  async 'scrubbing previews the time and moves once'() {
    const p = await open({ items: film() }, { phone: false });
    await p.mouse.move(600, 300);
    const { b, y } = await center(p, '.p-bar'); await p.evaluate(() => { seeks.length = 0; });
    await p.mouse.move(b.x + 10, y); await p.mouse.down();
    for (let i = 1; i <= 10; i++) { await p.mouse.move(b.x + b.width * i / 20, y); await wait(40); }
    assert.equal(await p.textContent('.p-tip'), '5:00'); assert.equal(await p.textContent('.p-tm span'), '5:00');
    await shot(p, 'scrub');
    assert.equal(await p.evaluate(() => seeks.length), 0);
    await p.mouse.up(); await wait(1500);
    assert.equal(await p.evaluate(() => seeks.length), 1); near(await ct(p), 300, 3);
    await p.waitForFunction(() => store.progress('/Movies/Film One.mp4')?.p >= 299);
    assert.ok(net.posts.length >= 1, 'told the board');
    return p;
  },
  async 'skips in a row make one seek'() {
    const p = await open({ items: film() });
    const from = await ct(p); await p.evaluate(() => { seeks.length = 0; });
    for (let i = 0; i < 4; i++) { await tap(p, '[data-do=on30]'); await wait(120); }
    await tap(p, '[data-do=back10]'); await wait(1500);
    assert.equal(await p.evaluate(() => seeks.length), 1); near(await ct(p), from + 110, 4);
    return p;
  },
  async 'next episode: card, countdown, plays by itself, marks watched'() {
    const p = await open({ items: eps(), index: 0, from: 20 });
    assert.equal(await p.isVisible('.p-next'), false); assert.equal(await p.isVisible('.p-row'), true);
    await p.waitForSelector('.p-next:not([hidden])', { timeout: 9000 }); await shot(p, 'next');
    assert.match(await p.textContent('.p-next small'), /^Next in 1\d$/); assert.match(await p.textContent('.p-next b'), /Ep 2/);
    await p.waitForFunction(() => changed.length === 1, null, { timeout: 20000 }); await playing(p);
    assert.equal(await p.evaluate(() => v.muted), false);
    assert.equal(await p.evaluate(() => store.progress('/Movies/Ep 1.mp4').s), 1);
    assert.match(await p.textContent('.p-name small'), /Ep 2/);
    await tap(p, '.p-row [data-do=next]'); await p.waitForFunction(() => changed.length === 2); await playing(p);
    assert.equal(await p.isVisible('.p-row [data-do=next]'), false, 'no next on the last one');
    await p.waitForFunction(() => shut.length === 1, null, { timeout: 60000 });
    assert.deepEqual(await p.evaluate(() => shut[0]), [2, true, null]);
    return p;
  },
  async 'lock: taps, keys and Back do nothing, only a long hold opens it'() {
    const p = await open({ items: film() });
    await tap(p, '[data-do=lock]'); await shot(p, 'locked');
    for (const [x, y] of [[40, 40], [195, 422], [300, 422], [195, 750], [100, 740]]) await p.touchscreen.tap(x, y);
    await p.keyboard.press('Space'); await p.keyboard.press('Escape'); await p.keyboard.press('ArrowRight');
    await tap(p, '.p-hold'); await tap(p, '.p-hold'); await wait(700);
    assert.ok(await ct(p) < 12); assert.equal(await p.evaluate(() => v.paused), false);
    await p.goBack().catch(() => {}); await wait(400);
    assert.equal(await p.evaluate(() => document.querySelector('#player').hidden), false, 'Back while locked');
    await wait(3400); assert.equal(await p.isVisible('.p-hold'), false, 'the button hides too');
    const c = await center(p, '#player'); await p.touchscreen.tap(c.x, 200); await wait(300);
    const h = await center(p, '.p-hold'), cdp = await p.context().newCDPSession(p);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', h.x, h.y); await wait(700); await touch('touchEnd'); await wait(700);
    assert.ok(await p.evaluate(() => document.querySelector('#player').classList.contains('locked')), 'half a hold');
    await touch('touchStart', h.x, h.y); await wait(300); await touch('touchMove', h.x, h.y - 300); await wait(1300);
    assert.ok(await p.evaluate(() => document.querySelector('#player').classList.contains('locked')), 'slid off'); await touch('touchEnd');
    await touch('touchStart', h.x, h.y); await wait(1400); await touch('touchEnd');
    assert.equal(await p.evaluate(() => document.querySelector('#player').classList.contains('locked')), false);
    await tap(p, '.p-pp'); assert.equal(await p.evaluate(() => v.paused), true);
    return p;
  },
  async 'stall: spinner soon, plain words later, carries on by itself'() {
    const p = await open({ items: film() });
    await tap(p, '[data-do=on30]'); net.mode = 'stall'; await tap(p, '[data-do=on30]');
    for (let i = 0; i < 8; i++) await tap(p, '[data-do=on30]');
    await p.waitForSelector('.p-spin:not([hidden])', { timeout: 4000 });
    await p.waitForSelector('.p-msg:not([hidden])', { timeout: 12000 }); await shot(p, 'slow');
    net.mode = 'ok'; await p.waitForFunction(() => !v.seeking && v.currentTime > 290, null, { timeout: 25000 });
    await p.waitForFunction(() => document.querySelector('.p-spin').hidden && document.querySelector('.p-msg').hidden, null, { timeout: 5000 });
    return p;
  },
  async 'Wi-Fi gone: keeps the place, retries, comes back there'() {
    const p = await open({ items: film(), from: 100 });
    net.mode = 'dead'; await tap(p, '[data-do=on30]'); await wait(500);
    for (let i = 0; i < 6; i++) await tap(p, '[data-do=on30]');
    await p.waitForSelector('.p-msg:not([hidden])', { timeout: 40000 }); await wait(4000); await shot(p, 'gone');
    await p.waitForFunction(() => /Can't reach/.test(document.querySelector('.p-msg').textContent), null, { timeout: 9000 });
    net.mode = 'busy'; await wait(5000);
    net.mode = 'ok'; await tap(p, '.p-msg button'); await playing(p, 30000);
    near(await ct(p), 310, 6);
    await p.waitForFunction(() => document.querySelector('.p-msg').hidden);
    return p;
  },
  async 'media dropped after sleep: falls to 0 or errors, returns to the place'() {
    const p = await open({ items: film(), from: 200 });
    await wait(1000);
    await p.evaluate(() => { v.src = v.src; v.play(); });     // what a dropped session looks like
    await p.waitForFunction(() => v.currentTime > 199, null, { timeout: 10000 }); await playing(p);
    await p.evaluate(() => { v.src = '/none.mp4'; });          // and an error
    await p.waitForFunction(() => v.currentTime > 199, null, { timeout: 15000 });
    assert.ok(await p.evaluate(() => store.progress('/Movies/Film One.mp4')?.p ?? 200) >= 199);
    return p;
  },
  async 'ended fired early is not the end'() {
    const p = await open({ items: eps(), index: 1, from: 10 });
    await wait(600); await p.evaluate(() => { v.pause(); v.dispatchEvent(new Event('ended')); });
    await p.waitForFunction(() => !v.paused && v.currentTime > 9.5, null, { timeout: 9000 });
    assert.deepEqual(await p.evaluate(() => changed), []);
    assert.notEqual(await p.evaluate(() => store.progress('/Movies/Ep 2.mp4')?.s), 1);
    return p;
  },
  async 'missing file: says so and can be closed'() {
    const p = await open({ items: [item('Gone')] }, { stay: true });
    await p.waitForFunction(() => /isn't on the server/.test(document.querySelector('.p-msg').textContent), null, { timeout: 9000 });
    await tap(p, '[data-do=close]'); await p.waitForFunction(() => shut.length === 1);
    return p;
  },
  async 'play refused: a big play button, and it works'() {
    const p = await open({ items: film() }, { stay: true, before: p => p.evaluate(() => {
      const f = HTMLMediaElement.prototype.play; let n = 0;
      HTMLMediaElement.prototype.play = function () { return n++ ? f.call(this) : Promise.reject(new DOMException('no', 'NotAllowedError')); };
    }) });
    await wait(500); assert.equal(await p.getAttribute('.p-pp', 'aria-label'), 'Play');
    await tap(p, '.p-pp'); await playing(p);
    return p;
  },
  async 'phone Back closes, the board is let go, the place is kept'() {
    const p = await open({ items: film(), from: 50 }); net.slow = 600;
    await tap(p, '[data-do=on30]'); await wait(1200);
    await p.goBack().catch(() => {}); await p.waitForFunction(() => shut.length === 1);
    assert.deepEqual(await p.evaluate(() => [document.querySelector('#player').hidden, v.getAttribute('src'), hashes, document.documentElement.className]), [true, null, 0, '']);
    await wait(500); assert.equal(net.open.size, 0, 'connections still open');
    near(await p.evaluate(() => store.progress('/Movies/Film One.mp4').p), 80, 4); near(net.prog['/Movies/Film One.mp4'].p, 80, 4);
    return p;
  },
  async 'closing with the button leaves the history as it was, twice'() {
    const p = await open({ items: film() }); const n = await p.evaluate(() => history.length);
    await tap(p, '[data-do=close]'); await p.waitForFunction(() => shut.length === 1);
    assert.deepEqual(await p.evaluate(() => shut[0]), [0, true, null]);
    await p.click('#go'); await playing(p); assert.equal(await p.evaluate(() => history.length), n);
    await p.evaluate(() => h.close()); await p.waitForFunction(() => shut.length === 2);
    await p.click('#go'); await p.evaluate(() => { h.close(); go.click(); }); await wait(900);     // reopened before Back landed
    assert.equal(await p.evaluate(() => document.querySelector('#player').hidden), false);
    await p.evaluate(() => { location.hash = '#/movies'; }); await p.waitForFunction(() => document.querySelector('#player').hidden);
    return p;
  },
  async 'subtitles: files, choice remembered, off'() {
    const subs = [{ src: '/one.en.vtt', label: 'English', lang: 'en' }, { src: '/one.srt', label: 'Māori', lang: 'mi' }];
    const p = await open({ items: film({ subs }) });
    assert.equal(await p.isVisible('.p-subs'), false);
    await tap(p, '[data-do=subs]'); await shot(p, 'menu'); await p.getByText('English').tap();
    await p.waitForFunction(() => document.querySelector('.p-subs span').textContent === 'Hello & welcome'); await shot(p, 'subs');
    await p.setViewportSize({ width: 844, height: 390 }); await wait(300); await shot(p, 'landscape'); await p.waitForSelector('#player.idle'); await shot(p, 'landscape-subs');
    await p.touchscreen.tap(422, 60); await tap(p, '[data-do=close]'); await p.waitForFunction(() => shut.length === 1);
    await p.evaluate(() => go.click()); await p.waitForSelector('.p-subs:not([hidden])', { timeout: 8000 });
    await tap(p, '[data-do=subs]'); await p.getByText('Māori').tap(); await p.waitForFunction(() => document.querySelector('.p-subs span').textContent === 'Kia ora');
    await tap(p, '[data-do=subs]'); await p.getByText('Off').tap(); await wait(400); assert.equal(await p.isVisible('.p-subs'), false);
    return p;
  },
  async 'keys on a Mac'() {
    const p = await open({ items: film() }, { phone: false }); const st = f => p.evaluate(f);
    await p.click('[data-do=on30]'); await wait(900); near(await ct(p), 31, 4);
    await p.keyboard.press('Space'); assert.equal(await st(() => v.paused), true, 'space after a click on +30 still means pause');
    await p.keyboard.press('Space'); assert.equal(await st(() => v.paused), false);
    await p.keyboard.press('ArrowRight'); await p.keyboard.press('ArrowLeft'); await wait(1200); near(await ct(p), 53, 5);
    await p.keyboard.press('m'); assert.equal(await st(() => v.muted), true); await p.keyboard.press('m');
    await p.keyboard.press('f'); await p.waitForFunction(() => document.fullscreenElement?.id === 'player');
    await p.keyboard.press('f'); await p.waitForFunction(() => !document.fullscreenElement);
    await p.keyboard.press('Escape'); await p.waitForFunction(() => shut.length === 1);
    return p;
  },
  async 'page hidden: the place goes to the phone and the board; carries on after'() {
    const p = await open({ items: film(), from: 100 }); await wait(5500); const n = net.posts.length;
    const hide = on => p.evaluate(h => { Object.defineProperty(document, 'hidden', { value: h, configurable: true }); Object.defineProperty(document, 'visibilityState', { value: h ? 'hidden' : 'visible', configurable: true }); if (h) v.pause(); document.dispatchEvent(new Event('visibilitychange')); }, on);
    await hide(true); await wait(500);
    assert.ok(net.posts.length > n); near(net.prog['/Movies/Film One.mp4'].p, await ct(p), 1.5);
    await wait(1500); await hide(false); await playing(p); near(await ct(p), 106, 4);
    return p;
  },
  async 'turns sideways on an upright phone, and remembers'() {
    let p = await open({ items: eps().map(x => ({ ...x, subs: [{ src: '/one.en.vtt', lang: 'en', label: 'English' }] })) });
    await p.setViewportSize({ width: 320, height: 568 });
    const [l, r] = [await p.locator('[data-do=turn]').boundingBox(), await p.locator('.p-row [data-do=next]').boundingBox()];
    assert.ok(l.x >= 0 && l.x + l.width + 6 <= r.x && r.x + r.width <= 320, 'the buttons fit a small phone');
    await p.setViewportSize({ width: 390, height: 844 }); await wait(400); await shot(p, 'upright'); await tap(p, '[data-do=turn]');
    const box = () => p.locator('#player').boundingBox();
    assert.deepEqual(await box(), { x: 0, y: 0, width: 390, height: 844 }, 'fills the screen exactly');
    assert.equal(await p.evaluate(() => v.offsetWidth > v.offsetHeight), true);
    for (const s of ['[data-do=close]', '[data-do=turn]', '.p-row [data-do=next]', '.p-pp', '.p-bar']) {
      const b = await p.locator(s).boundingBox();
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= 390 && b.y + b.height <= 844, s + ' is on the screen');
    }
    await tap(p, '[data-do=subs]'); await wait(300); await shot(p, 'sideways-menu'); await p.locator('.p-menu button').last().tap();
    await p.waitForSelector('.p-subs:not([hidden])'); await wait(300); await shot(p, 'sideways');
    const { b } = await center(p, '.p-bar'); assert.ok(b.height > b.width);
    await p.touchscreen.tap(b.x + b.width / 2, b.y + b.height * 0.5); await wait(900);
    near(await ct(p), await p.evaluate(() => v.duration / 2), 3, 'the bar follows the finger down the screen');
    await p.setViewportSize({ width: 844, height: 390 }); await wait(200);      // turned for real
    assert.deepEqual(await box(), { x: 0, y: 0, width: 844, height: 390 });
    assert.equal(await p.locator('[data-do=turn]').isVisible(), false); await shot(p, 'landscape');
    await p.setViewportSize({ width: 390, height: 844 });
    await p.locator('#player').evaluate(() => document.querySelector('[data-do=close]').click()); await p.waitForFunction(() => shut.length === 1);
    await p.click('#go'); await playing(p);
    assert.equal(await p.evaluate(() => document.querySelector('#player').classList.contains('turned')), true, 'remembered');
    await tap(p, '[data-do=turn]'); assert.equal(await p.evaluate(() => v.offsetWidth < v.offsetHeight), true);
    return p;
  },
  async 'a film turns sideways and back too, and so does the last episode'() {
    for (const a of [{ items: film() }, { items: eps(), index: 2 }]) {
      const p = await open(a), wide = () => p.evaluate(() => v.offsetWidth > v.offsetHeight);
      await tap(p, '[data-do=turn]'); assert.equal(await wide(), true); await shot(p, 'film-sideways');
      assert.equal(await p.locator('.p-row [data-do=next]').isVisible(), false);
      await p.setViewportSize({ width: 844, height: 390 }); assert.equal(await p.locator('.p-row').isVisible(), false, 'no empty row');
      await p.setViewportSize({ width: 390, height: 844 });
      await tap(p, '[data-do=turn]'); assert.equal(await wide(), false); assert.deepEqual(p.errors, []); await p.context().close();
    }
    const l = await open({ items: eps(), index: 1, from: 46 });      // the last one starting by itself
    await l.waitForFunction(() => changed.length === 1, null, { timeout: 25000 }); await playing(l);
    assert.equal(await l.locator('[data-do=turn]').isVisible(), true); await l.context().close();
    const p = await open({ items: film() }, { phone: false }); assert.equal(await p.locator('.p-row').isVisible(), false);
    return p;
  },
  async 'plain MP4 works too'() {
    const p = await open({ items: film({ src: '/src/Film%20One.mp4' }) }, { saved: { '/Movies/Film One.mp4': { p: 300, d: 600, s: 0 } } });
    near(await ct(p), 300, 3); assert.ok(await p.evaluate(() => Math.min(...seen) > 290));
    return p;
  }
};

(async () => {
  clips();
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}/`;
  browser = await pw.chromium.launch();
  let bad = 0;
  for (const [name, f] of Object.entries(tests)) {
    if (process.argv[2] && !name.includes(process.argv[2])) continue;
    const t = Date.now();
    try {
      const p = await f(); assert.deepEqual(p.errors, []); console.log('ok   ', name, `${((Date.now() - t) / 1000).toFixed(1)} s`);
    } catch (e) { bad++; console.log('FAIL ', name, '\n      ', String(e.stack).split('\n').slice(0, 9).join('\n       ')); }
    for (const c of browser.contexts()) await c.close();
  }
  await browser.close(); server.closeAllConnections(); server.close();
  console.log(bad ? `${bad} failed` : 'all good'); process.exit(bad ? 1 : 0);
})();
