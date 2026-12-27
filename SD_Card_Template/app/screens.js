// What each screen looks like, as text. Every value goes through html``, which escapes it.
import { html, safe, routeOf, span, time, plural, code, epName, timeLeft, genresOf, fits, search, alike, byName, byAdded, byLength, oneSitting, isAudio, epStateOf, day } from './library.js';
import { face, faceNames } from './faces.js';

const D = {
  home: 'M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', movies: 'M3 5h18v14H3zM8 5v14M16 5v14M3 12h18', shows: 'M3 5h18v12H3zM8 21h8',
  listen: 'M4 15v-3a8 8 0 0 1 16 0v3M4 14h3v6H5a1 1 0 0 1-1-1zM20 14h-3v6h2a1 1 0 0 0 1-1z',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM20 20l-4-4', play: 'M7 4.5v15l12.5-7.5z', plus: 'M12 5v14M5 12h14', check: 'M4 12.5l5.5 5.5L20 7',
  back: 'M15 5l-7 7 7 7', fwd: 'M9 5l7 7-7 7', pen: 'M4 20l1-5L16 4l4 4L9 19z', redo: 'M4 4v6h6M4.5 10a8 8 0 1 1-.5 4',
};
const ic = (k, fill) => safe(`<svg class="i${fill ? ' f' : ''}" viewBox="0 0 24 24" aria-hidden="true"><path d="${D[k]}"/></svg>`);
export const LOGO = safe('<svg viewBox="0 0 26 26" aria-hidden="true"><rect width="26" height="26" rx="8" fill="#ff6426"/><path d="M7 6v9q0 4 4 4h8" fill="none" stroke="#fff" stroke-width="3.6" stroke-linecap="round"/><path d="M13 7.5v7l5.5-3.5z" fill="#fff"/></svg><span>Backseat</span>');
const av = i => safe(face(i));
const pic = p => p ? html`<span class="im" data-img="${p}"></span>` : '';

/* ---------- a drawn card for anything without a picture ---------- */
const hash = s => { let h = 7; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return (h ^ (h >>> 13)) >>> 0; };
const scene = t => { const h = hash(t.key); return `d c${h % 10} s${(h >>> 4) % 4}`; };
/** Type size, in hundredths of the card's width, that lets the whole name fit. */
export const nameSize = name => {
  const wide = s => [...s].reduce((n, c) => n + (c.codePointAt(0) > 0x2e80 ? 1 : /[A-Z0-9MWmw%&]/.test(c) ? .7 : .56), 0);
  const longest = Math.max(...name.split(/\s+/).map(w => /[\u2e80-\uffff]/.test(w) ? 1 : wide(w)), 1), all = wide(name);
  let size = Math.min(17, 81 / longest);
  while (size > 6.5 && Math.ceil(all * size / 70) * size > 78) size -= .5;
  return Math.max(6.5, size).toFixed(1);
};
const long = t => t.t.length > 44 ? ' xs' : t.t.length > 22 ? ' sm' : '';
const big = t => html`<h1 class="name${long(t)}" dir="auto" tabindex="-1">${t.t}</h1>`;

/* ---------- pieces ---------- */
export const card = (c, t, sub) => {
  const st = c.at(t);
  return html`<button class="card${isAudio(t) ? ' sq' : ''}" data-go="${routeOf(t.key)}" aria-label="${t.t}${st.done ? isAudio(t) ? ', finished' : ', watched' : ''}"><span class="art ${scene(t)}"><span class="name" dir="auto" style="font-size:${nameSize(t.t)}cqw" aria-hidden="true">${t.t}</span>${pic(t.poster)}${
    st.done ? html`<span class="seen">${ic('check')}</span>` : ''}${st.live && (st.len || st.share) ? bar(st) : ''}</span><span class="cap" dir="auto">${t.t}</span><span class="sub">${sub ?? (isAudio(t) && t.by || span(t))}</span></button>`;
};
const bar = st => html`<span class="bar"><i style="width:${Math.min(100, Math.max(2, (st.share ?? st.pos / st.len) * 100)).toFixed(1)}%"></i></span>`;
const still = t => t.wide || t.poster;
/** Something half heard: its square cover, straight on from where it was. */
const contAudio = (c, t) => {
  const st = c.at(t), sub = [t.k === 'book' ? code(t, st.i) : t.eps[st.i].t, timeLeft(st)].filter(Boolean).join(', ');
  return html`<button class="card sq" data-play="${t.key}" aria-label="Keep listening to ${t.t}${sub && ', ' + sub}"><span class="art ${scene(t)}">${t.poster ? '' : html`<span class="name" dir="auto" style="font-size:${nameSize(t.t)}cqw" aria-hidden="true">${t.t}</span>`}${pic(t.poster)}<span class="disc">${ic('play', 1)}</span>${st.len || st.share ? bar(st) : ''}</span><span class="cap" dir="auto">${t.t}</span><span class="sub">${sub}</span></button>`;
};
const cont = (c, t) => {
  if (isAudio(t)) return contAudio(c, t);
  const st = c.at(t), e = t.eps[st.i], sub = [t.k === 'show' ? code(t, st.i) || e.t : '', timeLeft(st)].filter(Boolean).join(', ');
  return html`<div class="wide"><button class="play" data-play="${t.key}" aria-label="Keep watching ${t.t}${sub && ', ' + sub}"><span class="art ${scene(t)}">${pic((t.k === 'show' && e.still) || still(t))}<span class="disc">${ic('play', 1)}</span>${st.len ? bar(st) : ''}</span></button><button class="txt" data-go="${routeOf(t.key)}"><span class="cap" dir="auto">${t.t}</span><span class="sub">${sub || span(t)}</span></button></div>`;
};
const ROW = 8;
/** A shelf that draws its first few and lets c.rows add the rest as it is swiped. */
const shelf = (c, id, title, items, draw, go) => {
  if (!items.length) return '';
  c.rows.set(id, { items, draw });
  return html`<section><div class="hd pad"><h2>${title}</h2>${go ? html`<button data-go="/${go}" aria-label="See all ${title.toLowerCase()}">See all</button>` : ''}</div><div class="row pad" data-row="${id}">${items.slice(0, c.shown(id, ROW)).map(draw)}</div></section>`;
};
const chips = (name, list, on) => html`<div class="chips pad" data-row="${name}">${list.map(([v, label]) => html`<button data-${safe(name)}="${v}" aria-pressed="${v === on}">${label}</button>`)}</div>`;
const meta = t => {
  const bits = [isAudio(t) && t.by, t.y, ...t.g.slice(0, 2), span(t)].filter(Boolean);
  return t.r || bits.length ? html`<div class="meta">${t.r ? html`<b>${t.r}</b>` : ''}${bits.map(b => html`<span>${b}</span>`)}</div>` : '';
};
const ground = t => html`<span class="pic ${scene(t)}${t.wide || !t.poster ? '' : isAudio(t) ? ' tall sq' : ' tall'}">${pic(still(t))}</span>`;
const cats = (c, xs) => {
  const used = new Set();
  return genresOf(xs).map(g => {
    const of = xs.filter(t => t.g.includes(g)), t = of.find(t => t.wide && !used.has(t)) || of.find(t => t.poster && !used.has(t)) || of[0];
    used.add(t);
    return html`<button class="cat" data-genre="${g}"><span class="pic ${scene(t)}">${pic(still(t))}</span><span>${g}</span></button>`;
  });
};

/* ---------- home ---------- */
const films = c => c.titles.filter(t => !isAudio(t));
const going = (c, xs) => xs.map(t => [t, c.at(t)]).filter(x => x[1].live).sort((a, b) => b[1].at - a[1].at).slice(0, 20).map(x => x[0]);
export const DRIVES = [30, 60, 90, 120];
export const driveRow = c => {
  const xs = fits(films(c), c.get, c.drive).slice(0, 30);
  c.rows.set('fit', { items: xs, draw: x => card(c, x.t, x.eps ? plural(x.eps, 'episode') : x.left ? time(x.mins) + ' left' : time(x.mins)) });
  return xs.length ? xs.slice(0, c.shown('fit', ROW)).map(c.rows.get('fit').draw) : html`<p class="none">Nothing that short on the card.</p>`;
};

/** What goes in the big pictures: where they were up to, then what is new, then anything with a picture. */
function featured(c, xs, going, fresh) {
  const out = [], add = t => { if (t && !out.includes(t) && out.length < 5) out.push(t); };
  add(going[0]);
  fresh.filter(t => !c.at(t).done).forEach(add);
  if (out.length < 5) xs.filter(t => !c.at(t).done).map(t => [t, (t.wide ? 0 : t.poster ? 1e9 : 2e9) + hash(t.key + c.day) % 1e9]).sort((a, b) => a[1] - b[1]).slice(0, 5).forEach(x => add(x[0]));
  if (!out.length) add(xs[0]);
  return out;
}

export function home(c) {
  const xs = films(c), little = c.level === 0, on = going(c, xs), aloud = going(c, c.titles.filter(isAudio));
  const fresh = xs.filter(t => t.added).sort(byAdded).slice(0, 20), feat = featured(c, xs, on, fresh);
  const mine = c.list.map(k => c.titles.find(t => t.key === k)).filter(Boolean), one = t => card(c, t);
  const movies = xs.filter(t => t.k === 'movie').sort(byName), shows = xs.filter(t => t.k === 'show').sort(byName);
  const kinds = little ? [] : cats(c, xs);
  return html`<div class="home${little ? ' little' : ''}"><h1 class="vh" tabindex="-1">Home</h1>${feat.length ? html`<div class="pad"><div class="stage"><div class="hero" data-row="hero" tabindex="0" role="group" aria-label="Featured">${feat.map(t => {
    const st = c.at(t), at = t.k === 'show' ? code(t, st.i) : '';
    return html`<div class="slide">${ground(t)}<div class="in"><h2 class="name${long(t)}" dir="auto">${t.t}</h2>${meta(t)}<div class="acts"><button class="btn go" data-play="${t.key}" aria-label="${st.live ? 'Resume' : 'Play'} ${t.t}">${ic('play', 1)}${st.live ? ('Resume ' + at).trim() : 'Play'}</button><button class="btn" data-go="${routeOf(t.key)}" aria-label="Details of ${t.t}">Details</button></div></div></div>`;
  })}</div>${feat.length > 1 ? html`<button class="arr" style="right:76px" data-step="-1" aria-label="Previous">${ic('back')}</button><button class="arr" style="right:18px" data-step="1" aria-label="Next">${ic('fwd')}</button>` : ''}</div>${
    feat.length > 1 ? html`<div class="dots">${feat.map((_, i) => html`<button data-dot="${i}" class="${i ? '' : 'on'}" aria-label="Featured title ${i + 1} of ${feat.length}"><i></i></button>`)}</div>` : html`<div style="height:14px"></div>`}</div>` : ''}${
    shelf(c, 'going', c.name ? 'Keep watching, ' + c.name : 'Keep watching', on, t => cont(c, t))}${shelf(c, 'aloud', 'Keep listening', aloud, t => cont(c, t))}${
    shelf(c, 'mine', 'My list', mine, one)}${shelf(c, 'new', 'New on the card', fresh, one)}${
    !little && xs.some(oneSitting) ? html`<section class="pad"><div class="drive"><svg class="road" viewBox="0 0 800 400" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><path d="M0 400V250Q200 150 420 230T800 170V400Z" fill="#b83206"/><path d="M0 400V330Q260 250 520 310T800 280V400Z" fill="#96270a"/></svg><div class="lead"><h2>How long is the drive?</h2><div class="chips" data-row="mins">${DRIVES.map(m => html`<button data-min="${m}" aria-pressed="${m === c.drive}">${time(m)}</button>`)}</div></div><div class="row" data-row="fit" id="fit">${driveRow(c)}</div></div></section>` : ''}${
    kinds.length > 1 ? html`<section><div class="hd pad"><h2>Browse by type</h2></div><div class="row pad" data-row="kinds">${kinds}</div></section>` : ''}${
    shelf(c, 'movies', 'Movies', movies.slice(0, 40), one, 'movies')}${shelf(c, 'shows', 'Shows', shows.slice(0, 40), one, 'shows')}${
    xs.length ? '' : shelf(c, 'listen', 'Listen', c.titles.filter(isAudio).sort(byAdded).slice(0, 40), one, 'listen')}${
    c.admin ? html`<div class="foot pad">${c.skipped ? html`<p>${plural(c.skipped, 'file')} on the card can't play on iPhones, iPads or Macs, so ${c.skipped === 1 ? "it isn't" : "they aren't"} shown.</p>` : ''}<a href="/admin.html">Settings</a></div>` : ''}</div>`;
}

/* ---------- movies, shows, search ---------- */
export const GRID = 24;
/** The start of a long grid, and a marker that asks for more when it comes near. */
export const more = (c, id, items, draw, step = GRID) => {
  c.rows.set(id, { items, draw, step });
  const n = c.shown(id, step);
  return html`${items.slice(0, n).map(draw)}${items.length > n ? html`<span class="more" data-more="${id}"></span>` : ''}`;
};

export function browse(c, k) {
  const xs = c.titles.filter(t => t.k === k), gs = genresOf(xs), word = k === 'movie' ? 'Movies' : 'Shows';
  const sorts = [xs.some(t => t.added) && ['new', 'Newest'], ['az', 'A to Z'], xs.some(oneSitting) && ['short', 'Shortest']].filter(Boolean);
  const sort = sorts.find(s => s[0] === c.sort) ? c.sort : sorts[0][0], genre = gs.includes(c.genre) ? c.genre : '';
  const out = xs.filter(t => !genre || t.g.includes(genre)).sort({ new: byAdded, az: byName, short: byLength }[sort]);
  return html`<div class="${c.level ? '' : 'little'}"><div class="tools pad"><h1 tabindex="-1">${word}</h1>${sorts.length > 1 && c.level && xs.length > 1 ? html`<select id="sort" aria-label="Sort by">${sorts.map(([v, n]) => html`<option value="${v}"${v === sort ? safe(' selected') : ''}>${n}</option>`)}</select>` : ''}</div>${
    gs.length > 1 && c.level ? chips('g', [['', 'All'], ...gs.map(g => [g, g])], genre) : ''}${
    xs.length ? html`<div class="grid pad">${more(c, 'grid', out, t => card(c, t))}</div>` : html`<p class="none pad">${k === 'movie' ? 'No movies' : 'No shows'} ${c.level === 2 ? 'on the card yet.' : 'here for ' + (c.name || 'you') + ' yet.'}</p>`}</div>`;
}

export function listen(c) {
  const of = k => c.titles.filter(t => t.k === k).sort(byName), books = of('book'), pods = of('pod'), one = t => card(c, t);
  const part = (id, name, xs) => xs.length ? html`<section class="pad"><h2>${name}</h2><div class="grid" style="margin-top:12px">${more(c, id, xs, one)}</div></section>` : '';
  return html`<div class="${c.level ? '' : 'little'}"><div class="tools pad"><h1 tabindex="-1">Listen</h1></div>${shelf(c, 'aloud', 'Keep listening', going(c, [...books, ...pods]), t => cont(c, t))}${
    part('books', 'Audiobooks', books)}${part('pods', 'Podcasts', pods)}${books.length + pods.length ? '' : html`<p class="none pad">No audiobooks or podcasts ${c.level === 2 ? 'on the card yet.' : 'here for ' + (c.name || 'you') + ' yet.'}</p>`}</div>`;
}

export function found(c) {
  if (!c.q.trim()) {
    const kinds = cats(c, c.titles);
    return kinds.length > 1 ? html`<h2 style="margin-bottom:12px">Browse by type</h2><div class="grid cats">${kinds}</div>` : html`<div class="grid">${more(c, 'all', [...c.titles].sort(byName), t => card(c, t))}</div>`;
  }
  const r = search(c.titles, c.q);
  return r.length ? html`<div class="grid">${more(c, 'found', r, x => card(c, x.t, x.ep ? epName(x.ep) : null))}</div>` : html`<p class="none">Nothing on the card matches “${c.q}”.</p>`;
}
export const finder = c => html`<div class="pad${c.level ? '' : ' little'}"><h1 class="only" tabindex="-1">Search</h1><input type="search" id="q" value="${c.q}" placeholder="Title, type, author or episode" aria-label="Search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"><div id="found" aria-live="off">${found(c)}</div></div>`;

/* ---------- one title ---------- */
export function title(c, t, picked) {
  const st = c.at(t), show = t.k !== 'movie', aud = isAudio(t), on = c.list.includes(t.key), at = show ? code(t, st.i) : '', left = timeLeft(st);
  const verb = st.live ? 'Resume' : st.done ? aud ? 'Listen again' : 'Watch again' : 'Play';
  const sn = Math.min(picked ?? t.eps[st.i].s, Math.max(0, t.seasons.length - 1));
  let eps = '';
  const un = on => aud ? on ? 'Mark finished' : 'Mark not finished' : on ? 'Mark watched' : 'Mark unwatched';
  if (show && !(t.k === 'book' && t.eps.length < 2)) {
    const list = t.eps.map((e, i) => ({ e, i, p: epStateOf(t, i, st, c.get) })).filter(x => x.e.s === sn), all = list.every(x => x.p.done);
    // enough rows that the one they're up to is there
    const here = list.findIndex(x => x.i === st.i);
    c.atLeast('eps', here + 6);
    eps = html`<section><div class="hd pad"><h2>${t.seasons.length > 1 ? 'Episodes' : plural(t.eps.length, t.k === 'book' ? 'part' : 'episode')}</h2>${c.level ? html`<button data-seen="${all ? 0 : 1}">${aud ? un(!all) : all ? 'Mark unwatched' : t.seasons.length > 1 ? 'Mark season watched' : 'Mark all watched'}</button>` : ''}</div>${
      t.seasons.length > 1 ? chips('season', t.seasons.map((s, i) => [i, s.name]), sn) : ''}<div class="eps pad">${more(c, 'eps', list, ({ e, i, p }) => {
      const now = !st.done && i === st.i, stE = p.pos > 0 && p.len > 0 && p, name = aud ? e.t || 'Part ' + (i + 1) : epName(e);
      const sub = [e.on && t.k === 'pod' ? day(e.on) : '', stE ? timeLeft(stE) : e.mins ? time(e.mins) : ''].filter(Boolean).join(' · ');
      return html`<button class="ep${now ? ' now' : ''}" data-play="${t.key}" data-ep="${i}" aria-label="Play ${name}${p.done ? aud ? ', finished' : ', watched' : ''}${sub && ', ' + sub}"><span class="art${aud ? ' sq' : ''} ${scene(t)}">${e.still ? pic(e.still) : e.n != null || t.k === 'book' ? html`<span class="no">${e.n ?? i + 1}</span>` : ic('play', 1)}${p.done ? html`<span class="seen">${ic('check')}</span>` : ''}${stE ? bar(stE) : ''}</span><span class="tx"><span class="cap" dir="auto">${name}</span>${sub ? html`<span class="sub">${sub}</span>` : ''}${e.plot ? html`<span class="plot" dir="auto">${e.plot}</span>` : ''}</span></button>`;
    }, 30)}</div></section>`;
  }
  return html`<article class="${c.level ? '' : 'little'}"><button class="back" data-back aria-label="Back">${ic('back')}</button><div class="top pad">${ground(t)}${big(t)}</div><div class="info pad">${meta(t)}<div class="acts"><button class="btn go" data-play="${t.key}">${ic('play', 1)}${verb}${at && !st.done ? ' ' + at : ''}</button><button class="btn" data-list="${t.key}" aria-pressed="${on}">${ic(on ? 'check' : 'plus')}My list</button>${
    st.live && st.pos ? html`<button class="btn sq" data-play="${t.key}" data-over="1" aria-label="Start over">${ic('redo')}</button>` : ''}${
    !eps && c.level ? html`<button class="btn" data-seen="${st.done ? 0 : 1}">${un(!st.done)}</button>` : ''}</div>${
    st.live && left ? html`<div class="left">${bar(st)}<span>${left}</span></div>` : ''}${t.plot ? html`<p dir="auto">${t.plot}</p>` : ''}</div>${eps}${
    shelf(c, 'alike', 'More like this', alike(c.titles, t), x => card(c, x))}</article>`;
}

/* ---------- who's watching ---------- */
export const LEVELS = [['Little kids', 'G only, with bigger pictures'], ['Kids', 'Up to PG'], ['Everyone else', 'The whole card'], ['Admin', 'The whole card, and Settings']];

export const people = c => html`<span class="brand">${LOGO}</span><h1 tabindex="-1">${c.manage ? 'Edit people' : "Who's watching?"}</h1><div class="people">${
  c.people.map(p => html`<button class="person" data-who="${p.id}" aria-label="${c.manage ? 'Edit ' : ''}${p.name}"><span class="face">${av(p.face)}</span><span dir="auto">${p.name}</span>${p.level < 2 ? html`<small>${LEVELS[p.level]?.[0]}</small>` : ''}${c.manage ? html`<span class="pen">${ic('pen')}</span>` : ''}</button>`)}${
  c.people.length < 8 ? html`<button class="person" data-add aria-label="Add a person"><span class="face add">${ic('plus')}</span>Add</button>` : ''}</div><button class="btn" data-manage>${c.manage ? 'Done' : 'Edit people'}</button>`;

/** ed: {id, name, face, level, first, sure, busy} */
export const editor = (c, ed) => html`<form class="form" novalidate>${ed.first ? html`<span class="brand">${LOGO}</span>` : ''}<h1 tabindex="-1">${ed.id ? 'Edit ' + ed.old : ed.first ? 'Add the first person' : "Who's joining?"}</h1>${
  ed.first ? html`<p class="hint">Everyone gets their own place in each film and their own list.</p>` : ''}<div><label for="pn">Name</label><input type="text" id="pn" maxlength="14" value="${ed.name}" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="done"></div><div><span class="lb" id="lf">Picture</span><div class="faces" role="group" aria-labelledby="lf">${
  faceNames.map((n, i) => html`<button type="button" data-face="${i}" aria-pressed="${i === ed.face}" aria-label="${n}">${av(i)}</button>`)}</div></div><div role="group" aria-labelledby="ll"><span class="lb" id="ll">What they can see</span>${
  LEVELS.map(([a, b], i) => html`<button type="button" class="opt" data-level="${i}" aria-pressed="${i === ed.level}"><span><b>${a}</b><small>${b}</small></span></button>`)}${
  c.unrated ? html`<p class="hint">${c.unrated === 1 ? "One title has no rating, so kids don't see it." : c.unrated + ' titles have no rating, so kids don\'t see them.'}</p>` : ''}</div><div class="acts"><button type="submit" class="btn go"${ed.busy ? safe(' disabled') : ''}>${ed.busy ? 'Saving' : 'Save'}</button>${
  ed.first ? html`<button type="button" class="btn" data-guest>Just watch</button>` : html`<button type="button" class="btn" data-drop>Cancel</button>`}${
  ed.id ? html`<button type="button" class="btn bad" data-del>${ed.sure ? 'Tap again to remove' : 'Remove'}</button>` : ''}</div>${ed.sure ? html`<p class="hint">Their places and list go too.</p>` : ''}</form>`;

/* ---------- the frame ---------- */
const TABS = [['', 'home', 'Home'], ['movies', 'movies', 'Movies'], ['shows', 'shows', 'Shows'], ['listen', 'listen', 'Listen'], ['search', 'search', 'Search']];
export const nav = (c, tab) => html`<span class="brand">${LOGO}</span>${TABS.filter(t => t[0] !== 'listen' || tab === 'listen' || c.titles.some(isAudio)).map(([r, i, n]) => html`<button data-go="/${r}" class="${tab === r ? 'on' : ''}"${tab === r ? safe(' aria-current="page"') : ''}>${ic(i)}<span>${n}</span></button>`)}<span class="use"></span><button class="who" data-go="/who" aria-label="${c.name || 'Guest'}. Change who's watching"><span class="me">${av(c.face)}</span><span class="nm" dir="auto">${c.name || 'Guest'}</span></button>`;
export const meFace = c => av(c.face);

/** Everything that isn't a screen full of titles. */
export const notice = (kind, c) => {
  const [h, p, again] = {
    building: ['Getting the card ready', 'The board is reading what is on the card. This page carries on by itself when it is done.'],
    empty: ['Nothing on the card yet', 'Put films in the Movies folder and shows in the Shows folder, then plug the board in again.', 1],
    level: [`Nothing here for ${c.name || 'you'} yet`, c.level ? 'Only titles rated G or PG show for kids.' : 'Only titles rated G show for little kids.'],
    down: ["Can't reach the board", "Check this device is on the Backseat Wi-Fi and the board has power.", 1],
    nobody: ["Can't reach the board", "It isn't saying who is here. You can still watch, and this device keeps your place.", 1],
    gone: ["That isn't on the card", 'It may have been taken off since you were last here.'],
  }[kind];
  return html`<div class="full pad">${kind === 'building' ? html`<span class="spin"></span>` : ''}<h1 tabindex="-1">${h}</h1><p>${p}</p>${again ? html`<button class="btn go" data-again>Try again</button>${kind === 'nobody' ? html`<button class="btn" data-guest>Just watch</button>` : ''}` : kind === 'gone' ? html`<button class="btn go" data-go="/">Go home</button>` : kind === 'level' ? html`<button class="btn go" data-go="/who">Change person</button>` : ''}</div>`;
};
/** In the little page a phone opens by itself on joining the Wi-Fi. */
export const sheet = host => html`<div class="full pad"><span class="brand">${LOGO}</span><h1 tabindex="-1">Now open Safari</h1><p>Close this page. If your phone asks, choose “Use Without Internet”. Then go to this address in Safari:</p><p><b class="addr">${host}</b></p><button class="btn" data-stay>Stay here</button></div>`;
export const waiting = () => html`<div class="pad ghost" aria-label="Loading"><div class="slide"></div><section><span class="g1"></span><div class="row">${[1, 2, 3, 4, 5, 6, 7].map(() => html`<span class="card"><span class="art"></span></span>`)}</div></section></div>`;
