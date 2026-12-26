// Posters. The board answers few requests at a time and films come first, so pictures load
// near the screen only, three at once, and wait while something plays. A picture that has
// been shown is kept and moved into the next screen instead of being asked for again.
import { media } from './library.js';

const MAX = 3, KEEP = 160, WAITS = [1500, 4000, 10000], STUCK = 25000;
const pool = new Map(), near = new Set(), tries = new WeakMap();
let queue = [], later = [], busy = 0, stopped = false;

const io = new IntersectionObserver(list => {
  for (const e of list) {
    if (e.isIntersecting) { if (!near.has(e.target)) { near.add(e.target); queue.push(e.target); } }
    else near.delete(e.target);
  }
  pump();
}, { rootMargin: '300px 200px' });

const place = (slot, img, fade) => {
  io.unobserve(slot);
  near.delete(slot);
  slot.classList.toggle('fade', fade);
  slot.classList.add('on');
  slot.replaceChildren(img);
};
const keep = (url, img) => {
  pool.delete(url);
  pool.set(url, img);
  if (pool.size > KEEP) for (const [u, i] of pool) { if (!i.isConnected) pool.delete(u); if (pool.size <= KEEP) break; }
};

const next = () => {
  while (queue.length) { const s = queue.shift(); if (s.isConnected && !s.loading && near.has(s) && !s.firstChild) return s; }
  while (later.length) { const s = later.shift(); if (s.isConnected && !s.loading && !s.firstChild) return s; }
};
function pump() {
  while (!stopped && busy < MAX) {
    const slot = next();
    if (!slot) return;
    load(slot);
  }
}

function load(slot) {
  const url = slot.dataset.img, had = pool.get(url);
  if (had && !had.isConnected) return place(slot, had, false);
  if (slot.loading) return;
  slot.loading = true;
  busy++;
  const img = new Image();
  img.decoding = 'async';
  img.alt = '';
  img.draggable = false;
  let over = false;
  const end = ok => {
    if (over) return;
    over = true;
    clearTimeout(stuck);
    slot.loading = false;
    busy--;
    if (ok) { keep(url, img); if (slot.isConnected && !slot.firstChild) place(slot, img, true); }
    else {
      const n = tries.get(slot) || 0;
      img.removeAttribute('src');
      tries.set(slot, n + 1);
      if (n < WAITS.length) setTimeout(() => { if (slot.isConnected) { (near.has(slot) ? queue : later).push(slot); pump(); } }, WAITS[n] * (1 + Math.random() / 2));
    }
    pump();
  };
  const stuck = setTimeout(end, STUCK, false);
  img.onload = () => (img.decode ? img.decode() : Promise.resolve()).then(() => end(true), () => end(img.naturalWidth > 0));
  img.onerror = () => end(false);
  img.src = media(url);
  // the next two along the row, for when it is swiped
  const item = slot.closest('.row > *');
  for (let i = 0, s = item?.nextElementSibling; s && i < 2; i++, s = s.nextElementSibling) line(s);
}
const line = el => { const p = el.querySelector('.im[data-img]'); if (p && !p.firstChild && !later.includes(p)) later.push(p); };
/** Load el's picture when nothing on screen is waiting. */
export const soon = el => { line(el); pump(); };

/** Take care of every picture under el: known ones go in at once, the rest when they come near. */
export function pictures(el) {
  for (const slot of el.querySelectorAll('.im[data-img]')) {
    if (slot.firstChild) continue;
    const had = pool.get(slot.dataset.img);
    if (had && !had.isConnected) place(slot, had, false); else io.observe(slot);
  }
}
/** Before a screen is thrown away. */
export function drop(el) {
  for (const slot of el.querySelectorAll('.im[data-img]')) { io.unobserve(slot); near.delete(slot); }
  queue = queue.filter(s => !el.contains(s));
  later = [];
}
export function hold(on) { stopped = on; if (!on) pump(); }
