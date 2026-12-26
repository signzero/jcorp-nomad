// The eight faces people pick from. Drawn, so they cost nothing to load.
const C = (x, y, r, f) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`;
const E = (x, y, a, b, f) => `<ellipse cx="${x}" cy="${y}" rx="${a}" ry="${b}" fill="${f}"/>`;
const R = (x, y, w, h, f, r = 0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${f}"/>`;
const D = (d, f) => `<path d="${d}" fill="${f}"/>`;

// ground, fur, kind, and what VoiceOver says
const FACES = [
  ['#f7b23b', '#fff1d6', 'cat', 'Cream cat'], ['#3d7dd8', '#c98a55', 'bear', 'Brown bear'],
  ['#e85a7f', '#fff', 'bunny', 'White bunny'], ['#37a86b', '#f0a24a', 'fox', 'Orange fox'],
  ['#8d63d6', '#a8d86a', 'frog', 'Green frog'], ['#2aa6a6', '#d6dce2', 'robot', 'Robot'],
  ['#ff6426', '#5b4334', 'bear', 'Dark bear'], ['#d9d2c8', '#4a4f63', 'cat', 'Grey cat'],
];
export const faceNames = FACES.map(f => f[3]);

const draw = ([g, f, e]) => {
  const k = f === '#5b4334' || f === '#4a4f63' ? '#fff' : '#221d22';
  const ear = {
    cat: D('M24 46L26 14L50 32ZM76 46L74 14L50 32Z', f), fox: D('M20 50L20 12L48 32ZM80 50L80 12L52 32Z', f),
    bear: C(27, 30, 13, f) + C(73, 30, 13, f) + C(27, 30, 6, g) + C(73, 30, 6, g),
    bunny: E(37, 20, 8, 22, f) + E(63, 20, 8, 22, f) + E(37, 20, 3.5, 14, g) + E(63, 20, 3.5, 14, g),
    frog: C(32, 32, 14, f) + C(68, 32, 14, f), robot: R(47, 10, 6, 18, f) + C(50, 10, 6, '#ff6426'),
  }[e];
  const head = e === 'robot' ? R(20, 26, 60, 54, f, 14) : E(50, 57, 33, e === 'frog' ? 26 : 29, f);
  const eyes = e === 'frog' ? C(32, 31, 8, '#fff') + C(68, 31, 8, '#fff') + C(33, 32, 4, k) + C(67, 32, 4, k) : C(38, 54, 4.6, k) + C(62, 54, 4.6, k);
  const nose = e === 'fox' ? D('M20 62Q50 58 80 62Q70 88 50 88T20 62Z', '#fff') + E(50, 64, 5, 4, k) : e === 'robot' || e === 'frog' ? '' : E(50, 63, 4.5, 3.4, k);
  return `<svg class="av" viewBox="0 0 100 100" aria-hidden="true">${R(0, 0, 100, 100, g)}${ear}${head}${nose}${eyes}<path d="${e === 'frog' ? 'M32 62Q50 78 68 62' : 'M42 70Q50 77 58 70'}" fill="none" stroke="${k}" stroke-width="3.4" stroke-linecap="round"/></svg>`;
};
/** SVG text for face 0-7. No outside text goes in. */
export const face = i => draw(FACES[i] || FACES[5]);
