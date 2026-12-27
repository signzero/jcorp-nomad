// node --test tools/apptest/library.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../SD_Card_Template/app/library.js';

const eq = assert.deepEqual;
const f = path => ({ path, dir: false });
const films = (paths, facts, root) => L.runNow(L.filmSteps(paths.map(f), facts, root));
const shows = (paths, facts) => L.runNow(L.showSteps(paths.map(f), facts));
const parse = (text, root = '/Movies') => L.runNow(L.parseSteps(text, root));
const progress = o => p => o[p] || null;

test('escaping', () => {
  assert.equal(L.esc(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(L.esc(null), '');
  const bad = '"><script>1</script>';
  assert.equal(String(L.html`<b title="${bad}">${bad}</b>`), `<b title="${L.esc(bad)}">${L.esc(bad)}</b>`);
  assert.equal(String(L.html`<i>${[L.html`<b>${'<'}</b>`, '<', 0]}</i>${null}${false}`), '<i><b>&lt;</b>&lt;0</i>');
});

test('addresses keep awkward characters', () => {
  const p = "/Movies/50% Off #2 & 'More'/トトロ?.m3u8";
  assert.equal(decodeURIComponent(L.media(p).split('file=')[1]), p);
  assert.equal(L.direct(p).split('/').length, 4);
  assert.equal(decodeURIComponent(L.direct(p)), p);
  assert.ok(!/[ #?]/.test(L.direct(p)));
  assert.equal(decodeURIComponent(L.routeOf(p).slice(3)), p);
});

test('index: header, damaged lines, missing paths, CRLF', () => {
  const out = parse('{"sig":"abc","count":3}\r\n{"t":"f","n":"Up.mp4","p":"/Movies/Up.mp4","sz":1,"mt":0}\r\n'
    + '{"t":"f","n":"bro\n' + 'junk{"t":"d","n":"A","p":"/Movies/A"}\n{"t":"f","n":"B.mp4"}\n{"t":"f","n":"x\\u0001","p":"/Movies/x\\u0001"}\n\n');
  eq(out, [{ path: '/Movies/Up.mp4', dir: false }, { path: '/Movies/A', dir: true }, { path: '/Movies/B.mp4', dir: false }]);
  eq(parse(''), []);
  eq(parse('{"t":"f","n":"A.mp4","p":"/Movies/A.mp4"}'), [{ path: '/Movies/A.mp4', dir: false }]);
});

test('film names', () => {
  for (const [stem, t, y] of [
    ['Up (2009)', 'Up', 2009], ['1917 (2019)', '1917', 2019], ['2012', '2012', null], ['2001 A Space Odyssey', '2001 A Space Odyssey', null],
    ['Wonder Woman 1984', 'Wonder Woman 1984', null], ['Blade Runner 2049 (2017)', 'Blade Runner 2049', 2017], ['Up.2009.1080p.BluRay.x264-GRP', 'Up', 2009],
    ['Blade.Runner.2049.2017.2160p', 'Blade Runner 2049', 2017], ['Mr. Nobody (2009)', 'Mr. Nobody', 2009], ['The_Red_Boat', 'The Red Boat', null],
    ['Up (2009) [1080p] {tmdb-14160}', 'Up', 2009], ['Matrix, The (1999)', 'The Matrix', 1999], ['Up [Uncut] (2009)', 'Up', 2009],
    ['となりのトトロ (1988)', 'となりのトトロ', 1988], ['What If... Everyone Hums (2021)', 'What If... Everyone Hums', 2021],
    ['E.T.the.Alien.1982.720p', 'E.T. the Alien', 1982], ['(2009)', '(2009)', null], ['Heat 720p', 'Heat', null],
  ]) eq(L.cleanName(stem), { t, y }, stem);
});

test('films: folders, loose files, sidecars, pictures, subtitles', () => {
  const { titles, skipped } = films([
    '/Movies/Up (2009)/Up (2009).mp4', '/Movies/Up (2009)/Up (2009).m3u8', '/Movies/Up (2009)/Up (2009).pieces.m3u8',
    '/Movies/Up (2009)/Up (2009).sub.mp4', '/Movies/Up (2009)/Up (2009).sub.en.vtt', '/Movies/Up (2009)/Up (2009).en.vtt',
    '/Movies/Up (2009)/Up (2009).JPG', '/Movies/Up (2009)/Up (2009).wide.jpg', '/Movies/Up (2009)/Up (2009)-trailer.mp4',
    '/Movies/Up (2009)/Extras/Making of.mp4', '/Movies/Up (2009)/._Up (2009).mp4',
    '/Movies/Heat.mp4', '/Movies/Heat.srt', '/Movies/Heat.en.vtt', '/Movies/Heat.en.srt', '/Movies/Heat 2.srt', '/Movies/Heat.fr.forced.srt', '/Movies/folder.jpg',
    '/Movies/Old/Old.mkv', '/Movies/Both.mkv', '/Movies/Both.mp4',
    '/Movies/Big Fish (2003)/movie.mp4', '/Movies/Big Fish (2003)/poster.png',
    '/Movies/Pixar/Cars.mp4', '/Movies/Pixar/Cars 2.mp4', '/Movies/Pixar/Cars 2.jpg', '/Movies/Pixar/poster.jpg', '/Movies/backseat.json',
    '/Movies/The Sub.sub.mp4',
  ]);
  const by = Object.fromEntries(titles.map(t => [t.t, t]));
  eq(Object.keys(by).sort(), ['Big Fish', 'Both', 'Cars', 'Cars 2', 'Heat', 'The Sub.sub', 'Up']);
  assert.equal(skipped, 1);
  const up = by.Up;
  eq([up.key, up.y, up.poster, up.wide, up.eps[0].hls, up.eps[0].subs], ['/Movies/Up (2009)/Up (2009).mp4', 2009, '/Movies/Up (2009)/Up (2009).JPG', '/Movies/Up (2009)/Up (2009).wide.jpg', true, []]);
  eq([up.mins, up.r, up.g, up.plot, up.added], [null, null, [], '', 0]);
  eq(by.Heat.eps[0].subs.map(s => [s.path, s.label, s.lang]), [['/Movies/Heat.srt', 'Subtitles', 'en'], ['/Movies/Heat.en.vtt', 'English', 'en'], ['/Movies/Heat.fr.forced.srt', 'French (forced)', 'fr']]);
  assert.equal(by.Heat.poster, null);
  eq([by['Big Fish'].y, by['Big Fish'].poster], [2003, '/Movies/Big Fish (2003)/poster.png']);
  eq([by.Cars.poster, by['Cars 2'].poster], [null, '/Movies/Pixar/Cars 2.jpg']);
  const [one] = L.playlist(up);
  eq([one.src, one.sub, one.path], ['/Movies/Up%20(2009)/Up%20(2009).m3u8', '2009', up.key]);
  assert.equal(L.playlist(by.Heat)[0].src, '/media?file=%2FMovies%2FHeat.mp4');
});

test('episode names', () => {
  for (const [stem, show, s, n, n2, t] of [
    ['Bluey S01E02 Hospital', 'Bluey', 1, 2, null, 'Hospital'], ['Harbour Heights - S02E10 - The Lift, Again', 'Harbour Heights', 2, 10, null, 'The Lift, Again'],
    ['The.Long.Paddock.S01E03.The.Ford.1080p.WEB-DL.x264', 'The Long Paddock', 1, 3, null, 'The Ford'], ['Moa Hunters Club 1x04 The Cave', 'Moa Hunters Club', 1, 4, null, 'The Cave'],
    ['Show S01E01-E02 Pilot', 'Show', 1, 1, 2, 'Pilot'], ['Show S01E01E02', 'Show', 1, 1, 2, ''], ['Show S01E05-1080p', 'Show', 1, 5, null, ''],
    ['Episode 12', 'Show', null, 12, null, ''], ['ep03 Camp', 'Show', null, 3, null, 'Camp'], ['05 - Camping', 'Bluey', null, 5, null, 'Camping'], ['07', 'Bluey', null, 7, null, ''],
    ['Bluey - 05 - Camping', 'Bluey', null, 5, null, 'Camping'], ['Bluey - Camping', 'Bluey', null, null, null, 'Camping'], ['99 Problems', 'Show', null, null, null, '99 Problems'],
    ['Lost and Found', 'Lost', null, null, null, 'and Found'], ['Losties', 'Lost', null, null, null, 'Losties'], ['s1e2', 'Show', 1, 2, null, ''],
    ['Kererū Post S01E05 Parcel for Ruru', 'Kererū Post', 1, 5, null, 'Parcel for Ruru'],
  ]) eq(L.parseEpisode(stem, show), { s, n, n2, t }, stem);
});

test('shows: seasons, natural order, specials, loose episodes', () => {
  const { titles, skipped } = shows([
    '/Shows/Bluey/Season 10/Bluey S10E01 A.mp4', '/Shows/Bluey/Season 2/Bluey S02E10 J.mp4', '/Shows/Bluey/Season 2/Bluey S02E02 B.mp4', '/Shows/Bluey/Season 2/Bluey S02E02 B.jpg',
    '/Shows/Bluey/Season 2/Bluey S02E02 B.m3u8', '/Shows/Bluey/Season 2/Bluey S02E02 B.pieces.m3u8',
    '/Shows/Bluey/Specials/Bluey S00E01 X.mp4', '/Shows/Bluey/poster.jpg', '/Shows/Bluey/wide.jpg',
    '/Shows/Signal Hill (2021)/Signal Hill S01E02 Two.mp4', '/Shows/Signal Hill (2021)/Signal Hill S01E01 One.mp4', '/Shows/Signal Hill (2021).jpg',
    '/Shows/Nana/Season 1/Episode 10.mp4', '/Shows/Nana/Season 1/Episode 9.mp4', '/Shows/Nana/Season 1/Episode 1.mp4',
    '/Shows/Tapes/Holiday/tape 10.mp4', '/Shows/Tapes/Holiday/tape 2.mp4', '/Shows/Tapes/Party/cake.mp4',
    '/Shows/Lone S01E02.mp4', '/Shows/Lone S01E01.mp4', '/Shows/Signal Hill S01E03 Three.mp4', '/Shows/Mystery Tape.mp4', '/Shows/Empty/notes.txt', '/Shows/Mk/S01E01.mkv',
  ]);
  const by = Object.fromEntries(titles.map(t => [t.t, t]));
  eq(Object.keys(by).sort(), ['Bluey', 'Lone', 'Mystery Tape', 'Nana', 'Signal Hill', 'Tapes']);
  assert.equal(skipped, 1);
  eq(by.Bluey.seasons.map(s => s.name), ['Season 2', 'Season 10', 'Specials']);
  eq(by.Bluey.eps.map((_, i) => L.code(by.Bluey, i)), ['S2 E2', 'S2 E10', 'S10 E1', 'Special 1']);
  eq([by.Bluey.key, by.Bluey.poster, by.Bluey.wide, by.Bluey.eps[0].hls, by.Bluey.eps[0].still, by.Bluey.eps[1].still],
    ['/Shows/Bluey', '/Shows/Bluey/poster.jpg', '/Shows/Bluey/wide.jpg', true, '/Shows/Bluey/Season 2/Bluey S02E02 B.jpg', null]);
  eq([by['Signal Hill'].y, by['Signal Hill'].poster, by['Signal Hill'].eps.map(e => e.t)], [2021, '/Shows/Signal Hill (2021).jpg', ['One', 'Two', 'Three']]);
  eq(by.Nana.eps.map(L.epName), ['Episode 1', 'Episode 9', 'Episode 10']);
  eq(by.Tapes.seasons.map(s => s.name), ['Holiday', 'Party']);
  eq(by.Tapes.eps.map(L.epName), ['tape 2', 'tape 10', 'cake']);
  assert.equal(L.span(by.Bluey), '3 seasons');
  assert.equal(L.span(by['Mystery Tape']), '1 episode');
  eq([by.Lone.key, by['Mystery Tape'].key], ['/Shows/Lone', '/Shows/Mystery Tape.mp4']);
});

test('facts are matched whatever the accents, and bad ones are dropped', () => {
  const nfd = 'Kererū'.normalize('NFD');
  const { titles } = shows([`/Shows/${nfd}/S01E01.mp4`, `/Shows/${nfd}/S01E02 File Name.mp4`], { v: 1, titles: {
    '/Shows/Kererū': { title: 'Kererū Post', year: 2024, rating: 'G', genres: ['Family', 7, ''], added: 5, mins: 11, episodes: { '/Shows/Kererū/S01E01.mp4': { title: 'First Letter', mins: 12 } } } } });
  const [t] = titles;
  eq([t.t, t.y, t.r, t.g, t.added, t.mins], ['Kererū Post', 2024, 'G', ['Family'], 5, null]);
  eq(t.eps.map(e => [e.t, e.mins]), [['First Letter', 12], ['File Name', 11]]);
  const bad = films(['/Movies/A.mp4'], { titles: { '/Movies/A.mp4': { title: 5, year: '2009', mins: -3, rating: 'R', genres: 'Drama', plot: null, added: 'x' } } }).titles[0];
  eq([bad.t, bad.y, bad.mins, bad.r, bad.g, bad.plot, bad.added], ['A', null, null, null, [], '', 0]);
  for (const junk of [null, 5, 'x', { titles: null }, { titles: [null] }, { titles: { '/Movies/A.mp4': null } }]) assert.equal(films(['/Movies/A.mp4'], junk).titles[0].t, 'A');
});

test('levels', () => {
  const t = r => ({ r });
  eq([null, 'G', 'PG', 'M'].map(r => [0, 1, 2].map(l => L.allowed(t(r), l))), [[false, false, true], [true, true, true], [false, true, true], [false, false, true]]);
});

test('the phone copy gives back the same library', () => {
  const a = films(['/Movies/Up (2009)/Up (2009).mp4', '/Movies/Up (2009)/Up (2009).srt', '/Movies/.Heat/x.mp4', '/Movies/Heat.mp4', '/Movies/Heat.jpg'], { titles: { '/Movies/Heat.mp4': { mins: 100 } } }).titles;
  const b = shows(['/Shows/A/Season 1/A S01E01 x.mp4', '/Shows/A/Season 1/A S01E01 x.jpg', '/Shows/A/Season 1/A S01E02-E03.mp4', '/Shows/A/Season 1/A S01E02-E03.en.srt', '/Shows/A/poster.jpg', '/Shows/Lone.mp4'],
    { titles: { '/Shows/A': { episodes: { '/Shows/A/Season 1/A S01E01 x.mp4': { plot: 'p' } } } } }).titles;
  for (const x of [a, b]) eq(L.unpack(JSON.parse(JSON.stringify(L.pack(x)))), x);
});

test('where someone is', () => {
  const [t] = shows(['/Shows/A/S01E01.mp4', '/Shows/A/S01E02.mp4', '/Shows/A/S02E01.mp4'], { titles: { '/Shows/A': { mins: 10 } } }).titles, e = t.eps.map(x => x.path);
  const st = o => { const s = L.stateOf(t, progress(o)); return [s.live, s.done, s.i, s.pos]; };
  eq(st({}), [false, false, 0, 0]);
  eq(st({ [e[1]]: { p: 60, d: 600, s: 0, t: 5 } }), [true, false, 1, 60]);
  eq(st({ [e[0]]: { p: 0, d: 600, s: 1, t: 5 } }), [true, false, 1, 0]);
  eq(st({ [e[2]]: { p: 0, d: 600, s: 1, t: 5 } }), [false, false, 0, 0]);
  eq(st({ [e[0]]: { s: 1, t: 1 }, [e[1]]: { s: 1, t: 2 }, [e[2]]: { s: 1, t: 3 } }), [false, true, 0, 0]);
  const [m] = films(['/Movies/A.mp4']).titles;
  const s = L.stateOf(m, progress({ '/Movies/A.mp4': { p: 1310, d: 5760, s: 0, t: 1 } }));
  assert.equal(L.timeLeft(s), '1h 14m left');
  assert.equal(L.timeLeft(L.stateOf(m, progress({}))), '');
  assert.equal(L.stateOf(m, progress({ '/Movies/A.mp4': { p: 0, d: 1, s: 1, t: 1 } })).done, true);
});

test('what fits the drive', () => {
  const a = films(['/Movies/A.mp4', '/Movies/B.mp4', '/Movies/C.mp4'], { titles: { '/Movies/A.mp4': { mins: 100 }, '/Movies/B.mp4': { mins: 80 } } }).titles;
  const b = shows(['/Shows/S/S01E01.mp4', '/Shows/S/S01E02.mp4', '/Shows/S/S01E03.mp4'], { titles: { '/Shows/S': { mins: 40 } } }).titles;
  const r = (drive, p = {}) => L.fits([...a, ...b], progress(p), drive).map(x => [x.t.t, x.mins, x.eps]);
  eq(r(90), [['B', 80, 0], ['S', 80, 2]]);
  eq(r(30), []);
  eq(r(60, { '/Movies/A.mp4': { p: 3000, d: 6000, s: 0, t: 1 } }), [['A', 50, 0], ['S', 40, 1]]);
});

test('search', () => {
  const a = films(['/Movies/Salt Road.mp4', "/Movies/The Baker's Dozen.mp4", '/Movies/Old Salt.mp4'], { titles: { '/Movies/Salt Road.mp4': { genres: ['Drama'] } } }).titles;
  const b = shows(['/Shows/Kererū Post/S01E01 Salty Letter.mp4']).titles, all = [...a, ...b];
  const s = q => L.search(all, q).map(r => r.t.t + (r.ep ? '/' + r.ep.t : ''));
  eq(s('salt'), ['Salt Road', 'Old Salt', 'Kererū Post/Salty Letter']);
  eq(s('KERERU'), ['Kererū Post']); eq(s('bakers'), ["The Baker's Dozen"]); eq(s("baker's"), ["The Baker's Dozen"]); eq(s('drama'), ['Salt Road']); eq(s('  '), []); eq(s('<&'), []);
});

test('sorting', () => {
  const t = films(['/Movies/The Zoo.mp4', '/Movies/Alien 10.mp4', '/Movies/Alien 2.mp4'], { titles: { '/Movies/The Zoo.mp4': { added: 9, mins: 5 } } }).titles;
  eq([...t].sort(L.byName).map(x => x.t), ['Alien 2', 'Alien 10', 'The Zoo']);
  assert.equal([...t].sort(L.byAdded)[0].t, 'The Zoo'); assert.equal([...t].sort(L.byLength)[0].t, 'The Zoo');
  eq([L.time(96), L.time(60), L.time(45), L.time(0)], ['1h 36m', '1h', '45 min', '1 min']);
});

test('a big card stays quick', () => {
  const lines = ['{"sig":"x"}'];
  for (let s = 0; s < 100; s++) for (let e = 0; e < 60; e++) for (const x of ['mp4', 'm3u8', 'pieces.m3u8', 'jpg'])
    lines.push(JSON.stringify({ t: 'f', n: 'n', p: `/Shows/Show ${s}/Season ${e % 5}/Show ${s} S0${e % 5}E${e} Title ${e}.${x}`, sz: 1, mt: 0 }));
  const t0 = performance.now(), { titles } = L.runNow(L.showSteps(parse(lines.join('\n'), '/Shows'), null)), ms = performance.now() - t0;
  assert.equal(titles.length, 100); assert.equal(titles.reduce((n, t) => n + t.eps.length, 0), 6000);
  assert.ok(ms < 1500, ms + ' ms');
  console.log(`6000 episodes: ${ms.toFixed(0)} ms, phone copy ${(JSON.stringify(L.pack(titles)).length / 1024).toFixed(0)} KB`);
});

const listen = await import('../../SD_Card_Template/app/listen.js');
const made = (steps, paths, facts) => L.runNow(steps(paths.map(path => ({ path, dir: false })), facts)).titles.sort(L.byName);
const about = ts => ts.map(t => [t.t, t.by, t.eps.map(e => e.t)]);

test('audiobooks in the shapes people have them', () => {
  const t = made(listen.bookSteps, [
    '/Audiobooks/Loose One.m4b', '/Audiobooks/Loose One.jpg',
    '/Audiobooks/Zoo Story/02 - The Door.mp3', '/Audiobooks/Zoo Story/01 - Zoo Story - Arrival.mp3', '/Audiobooks/Zoo Story/10.mp3', '/Audiobooks/Zoo Story/front.png', '/Audiobooks/Zoo Story/.x.mp3',
    '/Audiobooks/Bea Low/Discs/CD 10/01 Last.mp3', '/Audiobooks/Bea Low/Discs/CD 2/01 First.mp3', '/Audiobooks/Bea Low/Discs/cover.jpg',
    '/Audiobooks/Cy Oh/One.m4b', '/Audiobooks/Cy Oh/Two.m4b', '/Audiobooks/Cy Oh/Only/Only.m4b', '/Audiobooks/Cy Oh/bad.opus',
  ]);
  eq(about(t), [['Discs', 'Bea Low', ['First', 'Last']], ['Loose One', '', ['']], ['One', 'Cy Oh', ['']], ['Only', 'Cy Oh', ['']], ['Two', 'Cy Oh', ['']], ['Zoo Story', '', ['Arrival', 'The Door', '']]]);
  eq(t.map(x => x.poster), ['/Audiobooks/Bea Low/Discs/cover.jpg', '/Audiobooks/Loose One.jpg', null, null, null, '/Audiobooks/Zoo Story/front.png']);
  eq(L.unpack(JSON.parse(JSON.stringify(L.pack(t)))), t.map(x => ({ ...x, eps: x.eps.map(({ on, ...e }) => on ? { on, ...e } : e) })));
  eq(about(made(listen.bookSteps, ['/Audiobooks/Di Ma/Kelp.m4b', '/Audiobooks/Reef/Reef (Unabridged).m4b', '/Audiobooks/Di Ma/Set/x91.m4b'])),
    [['Kelp', 'Di Ma', ['']], ['Reef', '', ['']], ['Set', 'Di Ma', ['']]]);
  eq(made(listen.bookSteps, ['/Audiobooks/1984/1984 - 01.mp3', '/Audiobooks/1984/1984 - 02.mp3'])[0].eps.map(e => e.t), ['', '']);
});

test('one place for a whole book', () => {
  const [t] = made(listen.bookSteps, [1, 2, 3, 4].map(i => `/Audiobooks/B/0${i} P${i}.mp3`), { titles: { '/Audiobooks/B': { episodes: Object.fromEntries([1, 2, 3, 4].map(i => [`/Audiobooks/B/0${i} P${i}.mp3`, { mins: 10 }])) } } });
  const st = x => L.stateOf(t, progress(x ? { [t.key]: x } : {}));
  eq([st().live, st().i, st().done], [false, 0, false]);
  const s = st({ p: 300, d: 3, s: 0, t: 5 });
  eq([s.live, s.i, s.pos, s.share, L.timeLeft(s)], [true, 2, 300, 0.625, '15 min left']);
  assert.equal(st({ p: 0, d: 2, s: 0, t: 5 }).live, true);        // part 1 done, part 2 waiting
  eq([st({ p: 0, d: 4, s: 1, t: 5 }).done, st({ p: 9, d: 99, s: 0, t: 5 }).i], [true, 3]);
  eq([0, 1, 2, 3].map(i => L.epStateOf(t, i, s, progress({})).done), [true, true, false, false]);
  eq(L.playlist(t).map(x => [x.slot, x.part, x.parts]), [1, 2, 3, 4].map(i => ['/Audiobooks/B', i, 4]));
});

test('podcasts: newest first, told in order when asked', () => {
  const paths = ['/Podcasts/P/2026-12-01 Old.mp3', '/Podcasts/P/2026-12-20 New. One.mp3', '/Podcasts/P/2025-01-01 First.m4a', '/Podcasts/P/art.jpg'];
  const [t] = made(listen.podSteps, paths);
  eq(t.eps.map(e => e.t), ['New. One', 'Old', 'First']); assert.equal(t.poster, '/Podcasts/P/art.jpg');
  const [o] = made(listen.podSteps, paths, { titles: { '/Podcasts/P': { order: 'old', by: 'Me' } } });
  eq([o.eps.map(e => e.t), o.by], [['First', 'Old', 'New. One'], 'Me']);
  const s = L.stateOf(t, progress({ [t.eps[0].path]: { p: 1, d: 9, s: 1, t: 9 }, [t.eps[2].path]: { p: 50, d: 900, s: 0, t: 3 } }));
  eq([s.live, s.i, s.pos], [true, 2, 50]);
  const n = L.stateOf(t, progress({ [t.eps[0].path]: { p: 1, d: 9, s: 1, t: 9 } }));
  eq([n.live, n.i], [false, 1]);
});
