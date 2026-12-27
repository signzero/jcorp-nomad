#!/usr/bin/env node
/* The whole app against the stand-in board, the way a family would use it.

     node tools/apptest/app.e2e.js                 iPhone, iPad and Mac, then the speed run
     node tools/apptest/app.e2e.js iphone speed    only those (iphone, ipad, mac, listen, odd, speed)
     SHOTS=/some/folder ...                        keep pictures of every screen there

   Needs Playwright with Chromium. What should be on screen is worked out from the board's own
   answers, never from the app's code. Leaves with an error if anything failed. */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), zlib = require('zlib');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(path.join(require('child_process').execSync('npm root -g').toString().trim(), 'playwright')));
}
const ROOT = path.join(__dirname, '..', '..'), SHOTS = process.env.SHOTS || '';
const SIZES = {
  iphone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  ipad: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  mac: { viewport: { width: 1440, height: 900 } },
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0, passed = 0, part = '';
const ok = (what, good, more) => {
  if (good) passed++; else failed++;
  console.log(`${good ? 'ok   ' : 'FAIL '} ${part}: ${what}${good || more === undefined ? '' : '\n        ' + (typeof more === 'string' ? more : JSON.stringify(more)).slice(0, 500)}`);
  return good;
};
/** One step. A crash in it is a failure of that step, not of the run. */
async function step(what, page, f) {
  try { await f(); } catch (e) {
    ok(what + ' (stopped)', false, String(e.message || e).split('\n').slice(0, 4).join(' | '));
    if (SHOTS && page) await page.screenshot({ path: path.join(SHOTS, `${part}-failed-${what.replace(/\W+/g, '-')}.png`) }).catch(() => {});
  }
}

/* ---------- the board ---------- */
async function board(...args) {
  const p = spawn('python3', [path.join(ROOT, 'tools/appserver/server.py'), '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((go, no) => { p.stdout.on('data', d => { const m = /stand-in: (http:\/\/[^/]+)/.exec(d); if (m) go(m[1]); }); p.on('exit', c => no(new Error('the stand-in board stopped, code ' + c))); });
  const get = async u => { const t = await (await fetch(url + u)).text(); return u.includes('/api/index') ? t : JSON.parse(t); };
  return { url, get, set: q => get('/_board?' + q), stop: () => p.kill() };
}
/** What is on the card, read straight from the board: [{key, name, rating, kind}] */
async function truth(b) {
  const out = [];
  for (const [bucket, kind] of [['/Movies', 'movie'], ['/Shows', 'show']]) {
    const rows = (await b.get('/api/index?path=' + encodeURIComponent(bucket))).split('\n').filter(Boolean).slice(1).map(l => JSON.parse(l));
    const facts = await b.get('/media?file=' + encodeURIComponent(bucket + '/backseat.json')).catch(() => ({}));    // --bare has none
    const f = facts.titles || {};
    const keys = kind === 'movie' ? rows.filter(r => r.n.endsWith('.mp4')).map(r => r.p)
      : [...new Set(rows.filter(r => r.n.endsWith('.mp4')).map(r => r.p.split('/').slice(0, 3).join('/')))];
    for (const key of keys) out.push({ key, kind, rating: f[key]?.rating, name: f[key]?.title, eps: Object.keys(f[key]?.episodes || {}).sort() });
  }
  return out;
}

/* ---------- the app ---------- */
async function phone(browser, b, size, noise) {
  const ctx = await browser.newContext(SIZES[size]), page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => noise.push('error: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) noise.push('console: ' + m.text()); });
  await page.goto(b.url + '/app.html');
  return { ctx, page };
}
const visible = (page, sel) => page.locator(sel).filter({ visible: true }).first();
const nav = (page, name) => visible(page, `nav button:has-text("${name}")`).click();
const openTitle = async (page, key) => {
  await page.evaluate(k => { location.hash = '#/t/' + encodeURIComponent(k); }, key);
  await visible(page, '#main h1').waitFor();
};
const video = page => page.evaluate(() => { const v = document.querySelector('#player video'); return v && { t: v.currentTime, d: v.duration, paused: v.paused, src: decodeURIComponent(v.currentSrc), open: !document.querySelector('#player').hidden }; });
async function until(f, ms = 15000, every = 150) {
  const end = Date.now() + ms;
  let last;
  do { last = await f(); if (last) return last; await sleep(every); } while (Date.now() < end);
  return last;
}
const playing = (page, from = 0) => until(async () => { const v = await video(page); return v && !v.paused && v.t > from + 0.5 && v; });
/** Drag along the bar to a share of the film, as a finger or mouse would. */
async function seek(page, share) {
  await wakeUp(page);
  const r = await page.locator('#player [role=slider]').boundingBox();
  await page.mouse.move(r.x + r.width * 0.02, r.y + r.height / 2);
  await page.mouse.down();
  await page.mouse.move(r.x + r.width * share, r.y + r.height / 2, { steps: 5 });
  await page.mouse.up();
}
const wakeUp = page => page.evaluate(() => document.querySelector('#player').dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true })));
async function closePlayer(page) {
  await wakeUp(page);
  await page.locator('#player').getByLabel('Close player').click();
  await until(async () => page.evaluate(() => document.querySelector('#player').hidden));
}
async function addPerson(page, name, level, face = 0) {
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.locator(`[data-face="${face}"]`).click();
  await page.locator(`[data-level="${level}"]`).click();
  await page.getByRole('button', { name: 'Save' }).click();
}
async function become(page, name) {
  if (!await page.locator('#who').isVisible()) await visible(page, 'nav .who, header .me').click();
  await page.locator('#who').getByRole('button', { name }).click();
  await page.locator('#app').waitFor();
}
/** Every title on a Movies or Shows page, scrolled to its end. */
async function listed(page, tab) {
  await nav(page, tab);
  await visible(page, '#main h1').waitFor();
  let n = -1;
  for (let i = 0; i < 60; i++) {
    const now = await page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); return document.querySelectorAll('#main .grid [data-go]').length; });
    if (now === n && !await page.locator('#main .more').count()) break;
    n = now;
    await sleep(80);
  }
  return page.evaluate(() => [...document.querySelectorAll('#main .grid [data-go]')].map(b => decodeURIComponent(b.dataset.go.replace(/^#?\/t\//, ''))));
}
const same = (a, b) => { const x = new Set(a), y = new Set(b); return { missing: [...y].filter(k => !x.has(k)), extra: [...x].filter(k => !y.has(k)), twice: a.length - x.size }; };
const clean = d => !d.missing.length && !d.extra.length && !d.twice;
async function layout(page, name, size) {
  await sleep(250);
  const r = await page.evaluate(() => {
    const seen = [...document.querySelectorAll('button,select,input,a')].filter(e => { const b = e.getBoundingClientRect(), s = getComputedStyle(e); return b.width && s.visibility !== 'hidden' && !e.closest('[hidden]') && b.bottom > 0 && b.top < innerHeight; });
    return {
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nameless: seen.filter(e => !(e.getAttribute('aria-label') || e.textContent.trim() || e.labels?.length)).map(e => e.outerHTML.slice(0, 90)),
      small: seen.filter(e => e.tagName !== 'A').map(e => [e, e.getBoundingClientRect()]).filter(([e, b]) => (b.height < 28 || b.width < 28)).map(([e, b]) => `${Math.round(b.width)}x${Math.round(b.height)} ${e.outerHTML.slice(0, 70)}`),
    };
  });
  ok(`${name}: fits the width, buttons have names and are big enough to tap`, r.wide <= 0 && !r.nameless.length && !r.small.length, r);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${size}-${name}.png`) });
}

/* ---------- a family evening, at one size ---------- */
async function family(browser, size) {
  part = size;
  const b = await board('--titles', '40'), noise = [];
  const all = await truth(b), of = (kind, pass) => all.filter(t => t.kind === kind && pass(t.rating)).map(t => t.key);
  const progress = async who => { const p = (await b.get('/api/people')).people.find(x => x.name === who); return b.get('/api/progress?who=' + p.id); };
  const film = all.find(t => t.key.includes('Salt Road')).key, show = all.find(t => t.key.endsWith('Post')), grown = all.find(t => t.key.includes('Night Ferry'));
  const { ctx, page } = await phone(browser, b, size, noise);
  let second;
  try {
    await step('first run', page, async () => {
      await page.getByRole('heading', { name: 'Add the first person' }).waitFor();
      await layout(page, 'first-run', size);
      await addPerson(page, 'Mum', 2, 0);
      await page.locator('#main .hero').waitFor();
      ok('adding the first person leads to the home screen', true);
      const p = (await b.get('/api/people')).people;
      ok('she is saved on the board', p.length === 1 && p[0].name === 'Mum' && p[0].level === 2 && p[0].face === 0, p);
      await layout(page, 'home', size);
    });
    await step('add people', page, async () => {
      for (const [n, l, f] of [['Tāma O\'B', 0, 4], ['Aria', 1, 2]]) {
        if (!await page.locator('#who').isVisible()) await visible(page, 'nav .who, header .me').click();
        await page.getByRole('button', { name: 'Add a person' }).click();
        await addPerson(page, n, l, f);
        await page.locator('#who').getByRole('button', { name: n }).waitFor();
      }
      await layout(page, 'who', size);
      const p = (await b.get('/api/people')).people.map(x => [x.name, x.level, x.face]);
      ok('two more people, with an accent and an apostrophe', JSON.stringify(p) === JSON.stringify([['Mum', 2, 0], ["Tāma O'B", 0, 4], ['Aria', 1, 2]]), p);
    });
    await step('levels', page, async () => {
      for (const [n, pass] of [["Tāma O'B", r => r === 'G'], ['Aria', r => r === 'G' || r === 'PG'], ['Mum', () => true]]) {
        await become(page, n);
        await visible(page, '#main .hero, #main h1').waitFor();
        for (const [tab, kind] of [['Movies', 'movie'], ['Shows', 'show']]) {
          const d = same(await listed(page, tab), of(kind, pass));
          ok(`${n} sees exactly the ${tab.toLowerCase()} for their level`, clean(d), d);
          if (n === 'Mum' || kind === 'movie') await layout(page, `${tab.toLowerCase()}-${n.slice(0, 4)}`, size);
        }
        if (pass('M')) continue;
        // no way in through any other door
        await nav(page, 'Home');
        const home = await page.evaluate(() => [...document.querySelectorAll('#main [data-go],#main [data-play]')].map(e => decodeURIComponent(e.dataset.play || e.dataset.go)).join('\n'));
        const leak = all.filter(t => !pass(t.rating) && home.includes(t.key)).map(t => t.key);
        ok(`${n}: nothing else on the home screen`, !leak.length, leak);
        await page.evaluate(k => { location.hash = '#/t/' + encodeURIComponent(k); }, grown.key);
        await sleep(300);
        ok(`${n}: a grown-up film's own address doesn't open it`, !await page.locator('#main [data-play]').count(), await page.locator('#main').innerText());
        await nav(page, 'Search');
        await page.getByRole('searchbox').fill('night ferry');
        await sleep(400);
        ok(`${n}: search doesn't find it`, !await page.locator('#found [data-go*="Night%20Ferry"], #found [data-go*="Night Ferry"]').count());
      }
    });
    await step('play', page, async () => {
      await openTitle(page, film);
      await layout(page, 'title', size);
      await visible(page, '#main .acts [data-play]').click();
      const v = await playing(page);
      ok('a film plays from its .m3u8, by its own address', v && /\/Movies\/.*Salt Road \(2021\)\.m3u8$/.test(v.src), v || await video(page));
      await layout(page, 'player', size);
      await seek(page, 0.4);
      const w = await until(async () => { const x = await video(page); return x && x.t > 200 && !x.paused && x; });
      ok('dragging along the bar moves the film', w && Math.abs(w.t - w.d * 0.4) < 40, w || await video(page));
      await sleep(1500);
      await closePlayer(page);
      const saved = await until(async () => (await progress('Mum')).items.find(i => i.f === film));
      ok('the place is on the board', saved && saved.s === 0 && Math.abs(saved.p - 240) < 45 && Math.abs(saved.d - 600) < 2 && Math.abs(saved.t - Date.now() / 1000) < 60, saved);
      ok('whole seconds, as the contract says', saved && [saved.p, saved.d, saved.t].every(Number.isInteger), saved);
      ok('the title page now offers to resume', await visible(page, '#main .acts [data-play]:has-text("Resume")').isVisible());
      ok('Back from the player stayed on the title', (await page.evaluate(() => location.hash)).startsWith('#/t/'));
    });
    await step('resume on a second phone', page, async () => {
      second = await phone(browser, b, size, noise);
      await become(second.page, 'Mum');
      ok('home has a Keep watching shelf', await visible(second.page, '#main h2:has-text("Keep watching")').waitFor().then(() => true));
      await openTitle(second.page, film);
      await visible(second.page, '#main .acts [data-play]:has-text("Resume")').click();
      const at = (await progress('Mum')).items.find(i => i.f === film).p, v = await playing(second.page, 30);
      ok('it carries on from the same place', v && v.t > at - 12 && v.t < at + 30, { at, v: v || await video(second.page) });
      await second.page.goBack();
      ok("the phone's Back closes the player only", await until(async () => (await second.page.evaluate(() => document.querySelector('#player').hidden && location.hash)).toString().startsWith('#/t/')));
    });
    await step('my list', page, async () => {
      await openTitle(page, show.key);
      await visible(page, '#main [data-list]').click();
      ok('it is on the board', await until(async () => (await progress('Mum')).list[0] === show.key));
      await second.page.reload();
      await second.page.evaluate(() => { location.hash = '#/'; });
      const row = visible(second.page, '#main section:has(h2:text-is("My list"))');
      ok('and on the other phone after opening it again', await row.waitFor().then(() => row.innerText()).then(t => t.includes('Kererū')), 'no Kererū in My list');
      await become(second.page, 'Aria');
      ok("but not in someone else's list", !(await progress('Aria')).list.length && !await second.page.locator('#main h2:text-is("My list")').count());
      await visible(page, '#main [data-list]').click();
      ok('taking it off again', await until(async () => !(await progress('Mum')).list.length));
    });
    await step('next episode', page, async () => {
      await openTitle(page, show.key);
      ok('the episodes are there', await page.locator('#main [data-ep]').count() === show.eps.length, await page.locator('#main [data-ep]').count());
      await layout(page, 'show', size);
      await visible(page, '#main [data-ep="0"]').click();
      await playing(page);
      await seek(page, 0.85);
      ok('a card for the next one comes up near the end', await until(() => page.locator('#player .p-next').isVisible(), 12000));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${size}-next.png`) });
      const v = await until(async () => { const x = await video(page); return x && x.src.includes('S01E02') && x.t > 0.3 && !x.paused && x; }, 25000);
      ok('and the next one starts by itself', v, v || await video(page));
      const first = await until(async () => (await progress('Mum')).items.find(i => i.f.includes('S01E01 First') && i.s === 1));
      ok('the first is marked watched', first, (await progress('Mum')).items);
      await sleep(6500);
      await closePlayer(page);
      ok('the title page offers episode 2', await visible(page, '#main .acts [data-play]').innerText().then(t => /2/.test(t)), await visible(page, '#main .acts').innerText());
    });
    await step('search', page, async () => {
      await nav(page, 'Search');
      await layout(page, 'search', size);
      for (const [q, want] of [['kereru', 'Kererū Post'], ['TOTARA', 'Tōtara'], ['cafe zoe', 'Café Zoë'], ['bakers', "The Baker's Dozen"], ['110%', '110% Effort'], ['#9', 'Agent #9'], ['salt vin', 'Salt & Vinegar'], ['too many berries', 'Kererū Post'], ['2042', '2042']]) {
        await page.getByRole('searchbox').fill(q);
        const hit = await until(() => page.evaluate(w => [...document.querySelectorAll('#found [data-go]')].slice(0, 5).some(e => e.innerText.normalize().includes(w)), want), 2500);
        ok(`"${q}" finds ${want}`, hit, hit ? '' : (await page.locator('#found').innerText()).slice(0, 200));
      }
      await page.getByRole('searchbox').fill('<img src=x onerror=alert(1)>');
      await sleep(300);
      ok('odd typing is shown as typed', !await page.locator('#found img').count());
      for (const t of all.filter(x => /[%#&;]/.test(x.key)).slice(0, 5)) {
        await openTitle(page, t.key);
        ok(`${t.key.split('/').pop()} opens`, await page.locator('#main [data-play]').count() > 0, await page.locator('#main').innerText());
      }
    });
    await step('board offline and back', page, async () => {
      const other = all.find(t => t.key.includes('Low Orbit')).key;
      await b.set('storage=0');
      await openTitle(page, other);
      await visible(page, '#main .acts [data-play]').click();
      await playing(page);
      await seek(page, 0.3);
      await until(async () => (await video(page)).t > 150);
      await closePlayer(page);
      await sleep(800);
      ok("a film still plays while the board can't save, and this phone keeps the place", await visible(page, '#main .acts [data-play]:has-text("Resume")').isVisible());
      await b.set('storage=1');
      ok('once it can, the place gets there by itself', await until(async () => (await progress('Mum')).items.find(i => i.f === other), 70000, 1000));
      await ctx.setOffline(true);
      await nav(page, 'Movies');
      ok('off the Wi-Fi the library still shows', await page.locator('#main .grid [data-go]').count() > 5);
      await openTitle(page, film);
      await visible(page, '#main .acts [data-play]').click();
      ok('and the player says what is wrong', await until(async () => await page.locator('#player .p-msg').isVisible() && (await page.locator('#player .p-msg').innerText()).trim().length > 15, 45000), await video(page));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${size}-offline.png`) });
      await ctx.setOffline(false);
      ok('back on the Wi-Fi the film starts by itself', await until(() => playing(page), 45000), await video(page));
      await closePlayer(page);
    });
  } finally {
    ok('no errors in the console', !noise.length, [...new Set(noise)].join('\n        '));
    await ctx.close();
    if (second) await second.ctx.close();
    b.stop();
  }
}

/* ---------- boards that aren't quite ready ---------- */
async function odd(browser) {
  part = 'odd';
  const noise = [];
  await step('index still being built', null, async () => {
    const b = await board('--titles', '12', '--building', '9', '--family'), { ctx, page } = await phone(browser, b, 'iphone', noise);
    await become(page, 'Mum');
    ok('says the card is being read', await page.getByRole('heading', { name: /getting the card ready/i }).waitFor().then(() => true));
    ok('and carries on by itself', await page.locator('#main .hero').waitFor({ timeout: 25000 }).then(() => true));
    await ctx.close(); b.stop();
  });
  await step('no backseat.json', null, async () => {
    const b = await board('--titles', '30', '--bare', '--family'), { ctx, page } = await phone(browser, b, 'iphone', noise);
    const all = await truth(b);
    await become(page, 'Mum');
    for (const [tab, kind] of [['Movies', 'movie'], ['Shows', 'show']]) {
      const d = same(await listed(page, tab), all.filter(t => t.kind === kind).map(t => t.key));
      ok(`grown-ups still see every one of the ${tab.toLowerCase()}`, clean(d), d);
    }
    await become(page, 'Aria');
    await sleep(500);
    ok('children see none of them, and are told so', !await page.locator('#main [data-play],#main [data-go^="/t/"]').count() && /Nothing here/.test(await page.locator('#main').innerText()), await page.locator('#main').innerText());
    await openTitleQuiet(page, all[0].key);
    ok('not by address either', !await page.locator('#main [data-play]').count());
    await ctx.close(); b.stop();
  });
  await step('a script refused, then nobody known', null, async () => {
    const b = await board('--titles', '30', '--family'), ctx = await browser.newContext(SIZES.iphone), page = await ctx.newPage();
    let no = 2, hide = true;
    await page.route('**/app/screens.js*', r => no-- > 0 ? r.fulfill({ status: 503, body: '' }) : r.continue());
    await page.route('**/api/people', r => hide ? r.fulfill({ status: 503, body: '{}' }) : r.continue());
    await page.goto(b.url + '/app.html');
    const watch = page.getByRole('button', { name: 'Just watch' });
    ok('comes back by itself from a refused script', await watch.waitFor({ timeout: 15000 }).then(() => true, () => false));
    await watch.click();
    await page.locator('#app').waitFor();
    hide = false;
    ok("and asks who's watching once it knows", await page.locator('#who').getByRole('button', { name: 'Aria' }).waitFor({ timeout: 20000 }).then(() => true, () => false));
    await become(page, 'Aria');
    await nav(page, 'Search');
    const id = (await b.get('/api/people')).people.find(p => p.name === 'Aria').id;
    await page.locator('#q').fill('a');
    await fetch(b.url + '/api/people?id=' + id, { method: 'DELETE' });
    await page.evaluate(async () => { const { store } = await import('/app/store.js'); await store.refresh(); });
    ok('a child taken off elsewhere is asked who they are', await page.locator('#who').getByRole('button', { name: 'Mum' }).waitFor({ timeout: 4000 }).then(() => true, () => false));
    await ctx.close(); b.stop();
  });
  await step('a busy board', null, async () => {
    const b = await board('--titles', '30', '--fail', '0.3', '--family'), { ctx, page } = await phone(browser, b, 'iphone', noise);
    await page.locator('#who').getByRole('button', { name: 'Mum' }).waitFor({ timeout: 40000 });
    await become(page, 'Mum');
    ok('three answers in ten are 503: the library still arrives', await page.locator('#main .hero').waitFor({ timeout: 60000 }).then(() => true));
    const pics = await until(() => page.evaluate(() => { const on = [...document.querySelectorAll('#main .im')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.top < innerHeight && r.left < innerWidth && r.right > 0; }); return on.length && on.every(e => e.querySelector('img')) && on.length; }), 25000);
    ok('and so do the pictures on screen', pics, 'some never came');
    await openTitle(page, (await truthSteady(b)).find(t => t.key.includes('Salt Road')).key);
    await visible(page, '#main .acts [data-play]').click();
    // a set needs five or six answers in a row to start, so one in ten is already a rough start
    await b.set('fail=0.1');
    ok('one in ten: a film still plays', await until(() => playing(page), 60000), [await video(page), await page.locator('#player .p-msg').innerText()]);
    await ctx.close(); b.stop();
  });
  ok('no errors in the console', !noise.length, [...new Set(noise)].join('\n        '));
}
const openTitleQuiet = async (page, key) => { await page.evaluate(k => { location.hash = '#/t/' + encodeURIComponent(k); }, key); await sleep(400); };
const truthSteady = async b => { await b.set('fail=0'); const t = await truth(b); await b.set('fail=0.3'); return t; };

/* ---------- audiobooks and podcasts ---------- */
async function listen(browser) {
  part = 'listen';
  const b = await board('--titles', '12', '--family', '--sound'), noise = [], { ctx, page } = await phone(browser, b, 'iphone', noise);
  const BOOK = '/Audiobooks/Ngaio Birch/The Lantern Keeper', POD = '/Podcasts/Why Is It Wet';
  const places = async () => (await b.get('/api/progress?who=1')).items;
  const heard = p => p.evaluate(() => { const v = document.querySelector('#player audio'); return { t: v.currentTime, d: v.duration, paused: v.paused, rate: v.playbackRate, src: decodeURIComponent(v.currentSrc), name: document.querySelector('.p-name').innerText }; });
  const sounding = (p, from = 0) => until(async () => { const v = await heard(p); return !v.paused && v.t > from + 0.5 && v; });
  let second;
  try {
    await step('the section', page, async () => {
      await become(page, 'Mum');
      await visible(page, 'nav button:has-text("Listen")').waitFor();
      ok('home stays about films and shows', !(await page.locator('#main').innerText()).includes('Lantern'));
      await nav(page, 'Listen');
      await page.locator('#main .grid').first().waitFor();
      const names = await page.locator('#main .grid .cap').allInnerTexts();
      ok('every book and podcast once, whatever its files look like', JSON.stringify(names) === JSON.stringify(['Goat on a Boat', 'The Lantern Keeper', 'Midnight Tramline', 'Why Is It Wet?']), names);
      await layout(page, 'listen', 'iphone');
    });
    await step('a book', page, async () => {
      await openTitle(page, BOOK);
      ok('its parts by name', /The Lamp Goes Out/.test(await page.locator('#main').innerText()) && await page.locator('#main [data-ep]').count() === 6);
      await layout(page, 'book', 'iphone');
      await visible(page, '#main [data-ep="1"]').click();
      const v = await sounding(page);
      ok('tapping a part plays it', v && /02 - The Lamp Goes Out\.mp3$/.test(v.src), v || await heard(page));
      await layout(page, 'audio', 'iphone');
      await page.locator('[data-do=rate]').click();
      ok('it can be read faster', (await heard(page)).rate === 1.25, await heard(page));
      await seek(page, 0.5);
      await sounding(page, 61);     // the player has let go of that jump, so the next one is ours
      // the locked screen: the page is hidden but the sound goes on
      await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
      await page.evaluate(() => { document.querySelector('#player audio').currentTime = 118; });
      const n = await until(async () => { const x = await heard(page); return /03 - /.test(x.src) && x.t > 1 && !x.paused && x; }, 12000);
      ok('hidden, it goes on to the next part, still at that speed', n && n.rate === 1.25, n || await heard(page));
      await page.evaluate(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
      ok('and keeps playing when the screen is back', await until(async () => { const x = await heard(page); return x.t > n.t + 1 && !x.paused; }));
      await sleep(5500);
      await closePlayer(page);
      const at = await until(async () => { const p = (await places()).filter(i => i.f.startsWith('/Audiobooks')); return p.length === 1 && p[0].d === 3 && p; });
      ok('the board keeps one place for the whole book', at && at[0].f === BOOK && at[0].s === 0 && at[0].p > 3, await places());
      ok('the page offers part 3', /Resume Part 3 of 6/.test(await visible(page, '#main .acts').innerText()), await visible(page, '#main .acts').innerText());
      await layout(page, 'book-begun', 'iphone');
      await nav(page, 'Home');
      ok('home has it under Keep listening', await visible(page, '#main section:has(h2:text-is("Keep listening")) :text("Lantern")').isVisible());
      await layout(page, 'home-listening', 'iphone');
    });
    await step('on another phone', page, async () => {
      second = await phone(browser, b, 'iphone', noise);
      await become(second.page, 'Mum');
      await openTitle(second.page, BOOK);
      await visible(second.page, '#main .acts [data-play]:has-text("Resume")').click();
      const v = await sounding(second.page, 2);
      ok('it carries on in the same part', v && /03 - /.test(v.src), v || await heard(second.page));
      await closePlayer(second.page);
      await visible(second.page, '#main [data-seen]').click();
      ok('a whole book can be marked finished', await until(async () => (await places()).some(i => i.f === BOOK && i.s === 1)), await places());
      await visible(second.page, '#main [data-seen]').click();
      ok('and not finished', await until(async () => !(await places()).some(i => i.f === BOOK)), await places());
    });
    await step('the last part', page, async () => {
      await openTitle(page, BOOK);
      await visible(page, '#main [data-ep="5"]').click();
      await sounding(page);
      await page.evaluate(() => { document.querySelector('#player audio').currentTime = 118; });
      ok('the player closes at the end of the book', await until(() => page.evaluate(() => document.querySelector('#player').hidden), 12000));
      ok('and the book is finished', await until(async () => (await places()).some(i => i.f === BOOK && i.s === 1)), await places());
    });
    await step('one long file, and discs', page, async () => {
      await openTitle(page, '/Audiobooks/Sam Rook/Midnight Tramline.m4b');
      ok('the folder around it is the author', /Sam Rook/.test(await page.locator('#main .meta').innerText()));
      await visible(page, '#main .acts [data-play]').click();
      ok('an .m4b plays', await sounding(page), await heard(page));
      await closePlayer(page);
      await openTitle(page, '/Audiobooks/Goat on a Boat');
      ok('two discs are one book of six parts', await page.locator('#main [data-ep]').count() === 6 && /Part 6/.test(await page.locator('#main .eps').innerText()), await page.locator('#main .eps').innerText());
    });
    await step('a podcast', page, async () => {
      await openTitle(page, POD);
      const names = await page.locator('#main .ep .cap').allInnerTexts();
      ok('newest first', JSON.stringify(names) === JSON.stringify(['Snow Day?', 'Frogs & Other Swimmers?', 'Rivers?', 'Rain?']), names);
      await layout(page, 'podcast', 'iphone');
      await visible(page, '#main .acts [data-play]').click();
      ok('plays the newest', /Snow Day/.test((await sounding(page)).src), await heard(page));
      await page.evaluate(() => { document.querySelector('#player audio').currentTime = 118; });
      ok('then the next one not heard', await until(async () => /Frogs/.test((await heard(page)).src) && !(await heard(page)).paused, 12000), await heard(page));
      await closePlayer(page);
      ok('the first is marked, under its own name', await until(async () => (await places()).some(i => i.f === POD + '/2026-12-25 Snow Day.mp3' && i.s === 1)), await places());
    });
    await step('a film afterwards', page, async () => {
      await openTitle(page, (await truth(b)).find(t => t.key.includes('Salt Road')).key);
      await visible(page, '#main .acts [data-play]').click();
      const v = await playing(page);
      ok('has its picture, its controls and normal speed back', v && await page.evaluate(() => { const p = document.querySelector('#player'); return !p.classList.contains('aud') && p.querySelector('[data-do=rate]').hidden && !p.querySelector('[data-do=lock]').hidden && p.querySelector('video').playbackRate === 1 && p.querySelector('audio').paused; }));
      await closePlayer(page);
    });
    await step('search, and the other sizes', page, async () => {
      await nav(page, 'Search');
      for (const [q, want] of [['lantern', 'The Lantern Keeper'], ['ngaio', 'The Lantern Keeper'], ['frogs', 'Why Is It Wet?']]) {
        await page.getByRole('searchbox').fill(q);
        ok(`"${q}" finds ${want}`, await until(async () => (await page.locator('#found').innerText()).includes(want), 2500), await page.locator('#found').innerText());
      }
      for (const [name, width, height] of [['small', 320, 568], ['side', 844, 390], ['ipad', 820, 1180], ['mac', 1440, 900]]) {
        await page.setViewportSize({ width, height });
        await nav(page, 'Listen');
        await page.locator('#main .grid').first().waitFor();
        await layout(page, 'listen-' + name, 'at');
        await openTitle(page, BOOK);
        await layout(page, 'book-' + name, 'at');
        await visible(page, '#main [data-ep="1"]').click();
        await sounding(page);
        await layout(page, 'audio-' + name, 'at');
        await closePlayer(page);
      }
    });
  } finally {
    ok('no errors in the console', !noise.length, [...new Set(noise)].join('\n        '));
    await ctx.close();
    if (second) await second.ctx.close();
    b.stop();
  }
}

/* ---------- speed: 300 titles over 4 Mbit/s, on a processor slowed four times ---------- */
async function speed(browser) {
  part = 'speed';
  const app = path.join(ROOT, 'SD_Card_Template'), shell = ['app.html', ...fs.readdirSync(path.join(app, 'app')).filter(f => /\.(js|css)$/.test(f) && f !== 'listen.js').map(f => 'app/' + f)];
  const gz = shell.reduce((n, f) => n + zlib.gzipSync(fs.readFileSync(path.join(app, f)), { level: 9 }).length, 0);
  ok(`what the first screen needs is ${(gz / 1024).toFixed(1)} KB gzipped, under 60`, gz < 60 * 1024);
  const b = await board('--titles', '300', '--slow', '4', '--family'), noise = [];
  for (const k of ['Movies', 'Shows']) console.log(`      index of /${k}: ${Math.round((await b.get('/api/index?path=%2F' + k)).length / 1024)} KB, facts ${Math.round(JSON.stringify(await b.get(`/media?file=%2F${k}%2Fbackseat.json`)).length / 1024)} KB`);
  const ctx = await browser.newContext(SIZES.iphone), page = await ctx.newPage();
  page.on('pageerror', e => noise.push(e.message));
  await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.addInitScript(() => {
    window.__m = { long: 0 };
    new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.duration > __m.long) { __m.long = e.duration; __m.when = e.startTime; } }).observe({ type: 'longtask', buffered: true });
    const look = () => {
      const t = performance.now(), on = s => { const e = document.querySelector(s); return e && e.getBoundingClientRect().height > 0; };
      if (!__m.who && on('#who button')) __m.who = t;
      if (!__m.titles && on('#main [data-play]')) __m.titles = t;
      if (!__m.pics) { const p = [...document.querySelectorAll('#main .im,#main img')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.top < innerHeight && r.bottom > 0 && r.left < innerWidth && r.right > 0; }); if (p.length && p.every(e => e.tagName === 'IMG' ? e.complete : e.querySelector('img'))) __m.pics = t; }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  const show = ms => ms ? (ms / 1000).toFixed(1) + ' s' : 'never';
  const measure = async (what, act, limits) => {
    await b.set('reset=1');
    await act();
    await until(async () => (await page.evaluate(() => __m.pics)), 40000);
    const m = await page.evaluate(() => __m), at = await b.get('/_board');
    await sleep(3000);
    const end = await b.get('/_board'), last = await page.evaluate(() => __m);
    console.log(`      ${what}: first screen ${show(m.who || m.titles)}, titles ${show(m.titles)}, their pictures ${show(m.pics)}; ${at.requests} requests and ${Math.round(at.bytes / 1024)} KB by then, ${end.requests} and ${Math.round(end.bytes / 1024)} KB after 3 s more; longest task ${Math.round(last.long)} ms`);
    ok(`${what}: titles within ${limits.titles} s`, m.titles && m.titles < limits.titles * 1000, show(m.titles));
    ok(`${what}: no task over ${limits.task} ms`, last.long < limits.task, `${Math.round(last.long)} ms, at ${show(last.when)}`);
    return end;
  };
  await step('opening', page, async () => {
    await page.goto(b.url + '/app.html');
    await page.locator('#who').getByRole('button', { name: 'Mum' }).waitFor();
    console.log(`      never seen this phone before: "Who's watching" after ${show(await page.evaluate(() => __m.who))}`);
    // choose at once, then load the page as a phone that has nothing kept but the person
    await page.locator('#who').getByRole('button', { name: 'Mum' }).click();
    await page.locator('#main .hero').waitFor({ timeout: 40000 });
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('bslib')) localStorage.removeItem(k); });
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.clearBrowserCache');
    await measure('nothing kept', () => page.goto(b.url + '/app.html?1'), { titles: 6, task: 200 });
    await sleep(2500);
    const again = await measure('second visit', () => page.goto(b.url + '/app.html?2'), { titles: 1.5, task: 200 });
    ok('a second visit asks for little', again.bytes < 400 * 1024, `${Math.round(again.bytes / 1024)} KB, ${JSON.stringify(again.by)}`);
  });
  await step('scrolling', page, async () => {
    await page.evaluate(() => { __m.long = 0; });
    const got = await listed(page, 'Movies');
    const all = await truth(b);
    const d = same(got, all.filter(t => t.kind === 'movie').map(t => t.key));
    ok(`all ${got.length} films can be scrolled to`, clean(d), d);
    ok('scrolling: no task over 200 ms', (await page.evaluate(() => __m.long)) < 200, await page.evaluate(() => __m.long));
    await b.set('slow=0');
    ok('pictures come in at the end of the list', await until(() => page.evaluate(() => [...document.querySelectorAll('#main .grid .im')].slice(-3).some(e => e.querySelector('img')))), 'none');
    await b.set('slow=4');
    await nav(page, 'Search');
    await page.evaluate(() => { __m.long = 0; });
    await page.getByRole('searchbox').pressSequentially('the light', { delay: 60 });
    await sleep(500);
    ok('typing a search: no task over 200 ms', (await page.evaluate(() => __m.long)) < 200, await page.evaluate(() => __m.long));
  });
  await step('a film first', page, async () => {
    await b.set('slow=2&reset=1');
    const film = (await truth(b)).find(t => t.key.includes('Salt Road'));
    await nav(page, 'Movies');
    await openTitle(page, film.key);
    const t0 = Date.now();
    await visible(page, '#main .acts [data-play]').click();
    const v = await until(() => playing(page), 30000);
    ok('on a 2 Mbit/s link a film starts within 6 s', v && Date.now() - t0 < 6000, `${Date.now() - t0} ms`);
    console.log(`      the film started after ${show(Date.now() - t0)}`);
    await b.set('reset=1');
    await sleep(6000);
    const by = (await b.get('/_board')).by;
    ok('no pictures or lists are fetched while it plays', !Object.keys(by).some(k => /jpg|index|json/.test(k)), by);
  });
  ok('no errors in the console', !noise.length, noise.join(' | '));
  await ctx.close();
  b.stop();
}

(async () => {
  const want = process.argv.slice(2).length ? process.argv.slice(2) : ['iphone', 'ipad', 'mac', 'listen', 'odd', 'speed'];
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  for (const w of want) {
    const browser = await chromium.launch();
    try { await (w === 'odd' ? odd(browser) : w === 'listen' ? listen(browser) : w === 'speed' ? speed(browser) : family(browser, w)); }
    catch (e) { ok('the run itself', false, e.stack); }
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
