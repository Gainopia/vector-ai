// vector.ai engine: bitmap -> segmentation -> shared-boundary Bezier shapes.
// Pure functions, no DOM: used by the worker, the page (editing tools) and the node tests.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

const LIN = new Float32Array(256).map((_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
export function oklab(r, g, b) {
  const R = LIN[Math.round(r)], G = LIN[Math.round(g)], B = LIN[Math.round(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
const labDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/* ---------- settings ---------- */

// Advanced values implied by an image type + quality choice.
export function defaults(type, quality) {
  const q = { high: 0, medium: 1, low: 2 }[quality];
  if (type === 'photo')
    return { aa: false, sensitivity: 1, complexity: [80, 55, 25][q], minPixels: 0, cluster: false, smooth: [35, 45, 60][q], corners: false, nodes: [70, 55, 35][q] };
  if (type === 'alias')
    return { aa: false, sensitivity: [2, 1, 0][q], complexity: [95, 65, 35][q], minPixels: 0, cluster: true, smooth: [30, 45, 65][q], corners: true, nodes: [60, 50, 40][q] };
  return { aa: true, sensitivity: [2, 1, 0][q], complexity: [92, 65, 35][q], minPixels: 0, cluster: true, smooth: [5, 25, 55][q], corners: true, nodes: [88, 70, 50][q] };
}

// Colors as compared with the picture: premultiplied, and for compressed images with less trust in chroma,
// which JPEG stores coarsely. chroma = 1 leaves plain RGB.
export function measure(r, g, b, a, chroma) {
  const k = a / 255;
  if (chroma === 1) return [r * k, g * k, b * k, a];
  const y = 0.299 * r + 0.587 * g + 0.114 * b, q = 1.732 * k;
  return [y * q, (b - y) * 0.564 * q * chroma, (r - y) * 0.713 * q * chroma, a];
}
export const CHROMA = { high: 1, medium: 0.4, low: 0.3 };

/* ---------- pixel preparation ---------- */

export function flatten(px, [br, bg, bb]) {
  const out = new Uint8ClampedArray(px);
  for (let i = 0; i < out.length; i += 4) {
    const a = out[i + 3] / 255;
    if (a === 1) continue;
    out[i] = lerp(br, out[i], a); out[i + 1] = lerp(bg, out[i + 1], a); out[i + 2] = lerp(bb, out[i + 2], a);
    out[i + 3] = 255;
  }
  return out;
}

// Average each pixel with the nearby ones of similar color: removes noise, keeps edges.
function denoise(px, w, h, r, T) {
  const out = new Uint8ClampedArray(px.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, R = px[i], G = px[i + 1], B = px[i + 2], A = px[i + 3];
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (let v = Math.max(0, y - r); v <= Math.min(h - 1, y + r); v++)
      for (let u = Math.max(0, x - r); u <= Math.min(w - 1, x + r); u++) {
        const j = (v * w + u) * 4;
        if (Math.abs(px[j] - R) <= T && Math.abs(px[j + 1] - G) <= T && Math.abs(px[j + 2] - B) <= T && Math.abs(px[j + 3] - A) <= T) {
          sr += px[j]; sg += px[j + 1]; sb += px[j + 2]; n++;
        }
      }
    out[i] = sr / n; out[i + 1] = sg / n; out[i + 2] = sb / n; out[i + 3] = A;
  }
  return out;
}

function flatMask(px, w, h, T) {
  const m = new Uint8Array(w * h).fill(1);
  const differ = (i, j) => {
    for (let k = 0; k < 4; k++) if (Math.abs(px[i * 4 + k] - px[j * 4 + k]) > T) return true;
    return false;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x + 1 < w && differ(i, i + 1)) m[i] = m[i + 1] = 0;
    if (y + 1 < h && differ(i, i + w)) m[i] = m[i + w] = 0;
  }
  return m;
}

function prepare(src, w, h, o) {
  const base = o.alpha === 'flat' ? flatten(src, o.background || [255, 255, 255]) : src;
  let px = base;
  if (o.type === 'photo') px = denoise(px, w, h, 2, { high: 14, medium: 24, low: 36 }[o.quality]);
  else if (o.quality === 'medium') px = denoise(px, w, h, 1, 20);
  else if (o.quality === 'low') px = denoise(px, w, h, 2, 44);
  const flat = flatMask(px, w, h, { high: 5, medium: 14, low: 26 }[o.quality]);
  return { base, px, flat };
}

/* ---------- palettes ---------- */

function colorBins(px, mask, keepRare) {
  const map = new Map();
  for (let i = 0, p = 0; i < px.length; i += 4, p++) {
    if (px[i + 3] < 128 || (mask && !mask[p])) continue;
    const k = ((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3);
    let b = map.get(k);
    if (!b) map.set(k, (b = { n: 0, r: 0, g: 0, b: 0 }));
    b.n++; b.r += px[i]; b.g += px[i + 1]; b.b += px[i + 2];
  }
  const all = [...map.values()].sort((a, b) => b.n - a.n).map((b) => {
    const rgb = [b.r / b.n, b.g / b.n, b.b / b.n];
    return { n: b.n, lab: oklab(...rgb), rep: rgb, repN: b.n };
  });
  const head = all.slice(0, 256);
  for (const b of all.slice(256)) {
    let best = head[0], bd = 1e9;
    for (const c of head) { const d = labDist(b.lab, c.lab); if (d < bd) { bd = d; best = c; } }
    if (keepRare && bd > 0.05 && b.n > 3 && head.length < 400) head.push(b); // a small highlight matters as much as the sky
    else absorb(best, b);
  }
  return head;
}
function absorb(a, b) {
  const n = a.n + b.n;
  a.lab = a.lab.map((v, k) => (v * a.n + b.lab[k] * b.n) / n);
  if (b.repN > a.repN) { a.rep = b.rep; a.repN = b.repN; }
  a.n = n;
}
// Agglomerative merging; `cost` picks the pair, `stop(bestCost, count)` ends it.
function mergeColors(bins, cost, stop, onStep) {
  const c = bins.map((b) => ({ ...b }));
  for (;;) {
    onStep?.(c);
    let bi = -1, bj = -1, bd = Infinity;
    for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) {
      const d = cost(c[i], c[j]);
      if (d < bd) { bd = d; bi = i; bj = j; }
    }
    if (bi < 0 || stop(bd, c.length)) return c;
    absorb(c[bi], c[bj]);
    c.splice(bj, 1);
  }
}
const toRgb = (c) => c.rep.map(Math.round);
const byDistance = (a, b) => labDist(a.lab, b.lab);
const byWeight = (a, b) => Math.sqrt((a.n * b.n) / (a.n + b.n)) * labDist(a.lab, b.lab) ** 2;

function flexColors(bins, thr, max) {
  const c = mergeColors(bins, byDistance, (d, n) => d > thr && n <= max);
  const total = c.reduce((s, b) => s + b.n, 0);
  const kept = c.filter((b) => b.n >= Math.max(3, total * 0.00004));
  return (kept.length ? kept : c).sort((a, b) => b.n - a.n);
}
// palettes[n] = best n-color palette, for n = 1..24
function paletteLadder(bins) {
  const start = mergeColors(bins, byDistance, (d) => d > 0.025);
  const out = [];
  mergeColors(start, byWeight, (_, n) => n <= 1, (c) => {
    if (c.length <= 24) out[c.length] = [...c].sort((a, b) => b.n - a.n).map(toRgb);
  });
  return out;
}
const SENS = [0.11, 0.065, 0.04];

/* ---------- automatic detection ---------- */

export function analyze(src, w, h, alphaOpts = {}) {
  const px = alphaOpts.alpha === 'flat' ? flatten(src, alphaOpts.background || [255, 255, 255]) : src;
  const N = w * h;
  let hasAlpha = false;
  for (let i = 3; i < src.length; i += 4) if (src[i] < 250) { hasAlpha = true; break; }

  const loose = flatMask(px, w, h, 14), strict = flatMask(px, w, h, 0);
  let nLoose = 0, nStrict = 0;
  for (let i = 0; i < N; i++) { nLoose += loose[i]; nStrict += strict[i]; }
  const bins = colorBins(px, nLoose > N * 0.02 ? loose : null);
  const flex = flexColors(bins, SENS[1], 64);
  // Artwork sits on a few exact colors; photographs and gradients spread between them.
  // Measured: 12 photos gave 0.47-0.73, 12 logos (clean and JPEG) 0.90-1.00.
  const reps = flex.slice(0, 24).map((c) => oklab(...c.rep));
  let solid = 0, total = 0;
  for (const b of bins) { total += b.n; if (reps.some((r) => labDist(r, b.lab) < 0.03)) solid += b.n; }
  solid /= total || 1;
  const noise = nLoose ? 1 - nStrict / nLoose : 1;

  // Blended edge pixels have colors that never occur in flat areas.
  let edge = 0, blended = 0;
  const near = new Map();
  for (let i = 0; i < N; i++) {
    if (loose[i] || px[i * 4 + 3] < 5) continue;
    edge++;
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], k = (r << 16) | (g << 8) | b;
    let far = near.get(k);
    if (far === undefined) { const L = oklab(r, g, b); far = flex.every((c) => labDist(c.lab, L) > 0.05); near.set(k, far); }
    if (far || px[i * 4 + 3] < 250) blended++;
  }
  const blend = edge ? blended / edge : 0;
  const type = solid < 0.8 ? 'photo' : blend > 0.12 ? 'aa' : 'alias';
  const quality = type === 'photo' ? 'high' : noise < 0.06 ? 'high' : noise < 0.6 ? 'medium' : 'low';
  return { type, quality, hasAlpha, palettes: paletteLadder(bins), suggested: clamp(flex.length, 2, 24) };
}

/* ---------- connected regions ---------- */

// Where two diagonal pixels share a color, decide which diagonal stays connected.
// 0 = none, 1 = NW-SE, 2 = NE-SW. Indexed by the vertex at a pixel's top-left corner.
function diagonalJoins(lab, w, h) {
  const J = new Uint8Array(w * h);
  for (let y = 1; y < h; y++) for (let x = 1; x < w; x++) {
    const d = lab[y * w + x], c = lab[y * w + x - 1], b = lab[(y - 1) * w + x], a = lab[(y - 1) * w + x - 1];
    if (a === b || a === c || b === d || c === d) continue;
    if (a === d && b === c) {
      let na = 0, nb = 0;
      for (let v = Math.max(0, y - 3); v < Math.min(h, y + 3); v++)
        for (let u = Math.max(0, x - 3); u < Math.min(w, x + 3); u++) { const l = lab[v * w + u]; if (l === a) na++; else if (l === b) nb++; }
      J[y * w + x] = na <= nb ? 1 : 2; // the locally rarer color is the line, keep it whole
    } else if (a === d) J[y * w + x] = 1;
    else if (b === c) J[y * w + x] = 2;
  }
  return J;
}

function components(lab, w, h) {
  const J = diagonalJoins(lab, w, h), N = w * h, P = new Int32Array(N);
  for (let i = 0; i < N; i++) P[i] = i;
  const find = (i) => { while (P[i] !== i) { P[i] = P[P[i]]; i = P[i]; } return i; };
  const join = (a, b) => { a = find(a); b = find(b); if (a < b) P[b] = a; else P[a] = b; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x && lab[i] === lab[i - 1]) join(i, i - 1);
    if (y && lab[i] === lab[i - w]) join(i, i - w);
    if (J[i] === 1) join(i, i - w - 1); else if (J[i] === 2) join(i - 1, i - w);
  }
  const comp = new Int32Array(N), first = [], area = [];
  for (let i = 0; i < N; i++) {
    const r = find(i);
    if (r === i) { comp[i] = first.length; first.push(i); area.push(1); }
    else { comp[i] = comp[r]; area[comp[i]]++; }
  }
  return { comp, first, area, J };
}

// Dissolve a set of pixels into the regions around it, each pixel joining the closest color.
// `s` is how many label cells fit across one image pixel.
function dissolve(lab, w, h, pixels, colors, px, s = 1) {
  let todo = pixels;
  const self = lab[pixels[0]];
  const inside = new Set(pixels);
  while (todo.length) {
    const next = [], set = [];
    for (const i of todo) {
      const x = i % w, y = (i / w) | 0;
      const p = (((y / s) | 0) * (w / s) + ((x / s) | 0)) * 4;
      let best = -1, bd = Infinity;
      for (const j of [x ? i - 1 : -1, x + 1 < w ? i + 1 : -1, y ? i - w : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0 || inside.has(j) || lab[j] === self) continue;
        const c = colors[lab[j]];
        const a = px[p + 3] / 255, ca = c[3] / 255;
        const d = (px[p] * a - c[0] * ca) ** 2 + (px[p + 1] * a - c[1] * ca) ** 2 + (px[p + 2] * a - c[2] * ca) ** 2 + (px[p + 3] - c[3]) ** 2;
        if (d < bd) { bd = d; best = lab[j]; }
      }
      if (best < 0) next.push(i); else set.push(i, best);
    }
    if (!set.length) return false; // nothing around it to merge into
    for (let k = 0; k < set.length; k += 2) { lab[set[k]] = set[k + 1]; inside.delete(set[k]); }
    todo = next;
  }
  return true;
}

export function regionAt(lab, w, h, start) {
  const l = lab[start], seen = new Uint8Array(w * h), st = [start], out = [];
  seen[start] = 1;
  while (st.length) {
    const i = st.pop(), x = i % w;
    out.push(i);
    for (const j of [x ? i - 1 : -1, x + 1 < w ? i + 1 : -1, i - w, i + w])
      if (j >= 0 && j < seen.length && !seen[j] && lab[j] === l) { seen[j] = 1; st.push(j); }
  }
  return out;
}
export const zap = (seg, px, i) => dissolve(seg.lab, seg.w, seg.h, regionAt(seg.lab, seg.w, seg.h, i), seg.colors, seg.px || px, seg.s);
export function fill(seg, i, color) { for (const p of regionAt(seg.lab, seg.w, seg.h, i)) seg.lab[p] = color; }

/* ---------- segmentation ---------- */

export function segment(src, w, h, o, progress = () => {}) {
  progress('palette');
  const { base, px, flat } = prepare(src, w, h, o);
  const N = w * h;
  let nFlat = 0;
  for (let i = 0; i < N; i++) nFlat += flat[i];
  const photo = o.type === 'photo';
  const bins = colorBins(px, !photo && nFlat > N * 0.02 ? flat : null, photo);

  let pal;
  if (o.colorMode === 'fixed') {
    if (o.palette?.length) pal = o.palette.map((c) => c.slice(0, 3));
    else { const L = paletteLadder(bins); let n = clamp(o.nColors, 1, 24); while (n > 1 && !L[n]) n--; pal = L[n]; }
  } else if (photo) pal = flexColors(bins, lerp(0.09, 0.03, o.complexity / 100), 96).map(toRgb);
  else pal = flexColors(bins, SENS[o.sensitivity], 96).map(toRgb);
  if (!pal?.length) pal = [[0, 0, 0]];
  const colors = pal.map((c) => [...c, 255]);
  let clear = -1;
  for (let i = 3; i < px.length; i += 4) if (px[i] < 128) { clear = colors.push([0, 0, 0, 0]) - 1; break; }

  progress('segments');
  let labs = [], cache;
  const reset = () => { labs = colors.map((c) => oklab(c[0], c[1], c[2])); cache = new Int16Array(262144).fill(-1); };
  reset();
  const nearest = (i) => {
    if (px[i * 4 + 3] < 128) return clear;
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    if (cache[k] >= 0) return cache[k];
    const L = oklab(r, g, b);
    let best = 0, bd = Infinity;
    for (let c = 0; c < labs.length; c++) { if (c === clear) continue; const d = labDist(L, labs[c]); if (d < bd) { bd = d; best = c; } }
    return (cache[k] = best);
  };

  const lab = new Int32Array(N), core = o.aa ? flat : new Uint8Array(N).fill(1);
  if (!o.aa) for (let i = 0; i < N; i++) lab[i] = nearest(i);
  else labelBlended(px, w, h, lab, core, colors, nearest, o.colorMode === 'flex' ? reset : null, o.quality);

  // Merge away regions too small or too faint to matter.
  const minArea = Math.max(1, (photo ? 400 : 60) * (1 - o.complexity / 100) ** 2);
  for (let pass = 0; pass < 4; pass++) {
    const { comp, first, area } = components(lab, w, h);
    const n = area.length, contrast = new Float32Array(n).fill(9), hasCore = new Uint8Array(n), around = new Map();
    const touch = (c, l) => { if (area[c] > 6) return; if (!around.has(c)) around.set(c, new Set()); around.get(c).add(l); };
    const seen = (a, b) => {
      if (comp[a] === comp[b]) return;
      const A = lab[a], B = lab[b];
      if (o.aa) { touch(comp[a], B); touch(comp[b], A); }
      const d = (A === clear) !== (B === clear) ? 0.5 : labDist(labs[A], labs[B]);
      if (d < contrast[comp[a]]) contrast[comp[a]] = d;
      if (d < contrast[comp[b]]) contrast[comp[b]] = d;
    };
    for (let i = 0; i < N; i++) {
      if (core[i]) hasCore[comp[i]] = 1;
      if ((i + 1) % w) seen(i, i + 1);
      if (i + w < N) seen(i, i + w);
    }
    const drop = new Map();
    for (let c = 0; c < n; c++) {
      const weight = area[c] * clamp(contrast[c] / 0.25, 0.25, 2);
      if (area[c] < o.minPixels || weight < minArea || (o.aa && !hasCore[c]) || (around.has(c) && isBlend(colors, lab[first[c]], [...around.get(c)]))) drop.set(c, []);
    }
    if (!drop.size || drop.size === n) break;
    for (let i = 0; i < N; i++) drop.get(comp[i])?.push(i);
    for (const pixels of [...drop.values()].sort((a, b) => a.length - b.length)) dissolve(lab, w, h, pixels, colors, px);
  }

  // Without clustering every region keeps its own average color.
  let outColors = colors;
  if (o.colorMode === 'flex' && !o.cluster) {
    const { comp, first } = components(lab, w, h);
    const sum = new Float64Array(first.length * 4);
    for (let i = 0; i < N; i++) {
      if (!core[i]) continue;
      const c = comp[i] * 4;
      sum[c] += base[i * 4]; sum[c + 1] += base[i * 4 + 1]; sum[c + 2] += base[i * 4 + 2]; sum[c + 3]++;
    }
    outColors = first.map((f, c) => {
      const L = colors[lab[f]], n = sum[c * 4 + 3];
      return L[3] === 0 || !n ? L : [0, 1, 2].map((k) => Math.round(sum[c * 4 + k] / n)).concat(255);
    });
    lab.set(comp);
  }
  const seg = { w, h, lab, colors: outColors };
  if (o.removeBg && o.removeBg !== 'none') removeBackground(seg, o.removeBg);
  return seg;
}

// Finishes a precise segmentation: drops specks and gives unclustered regions their own average color.
export function tidy(seg, px, o) {
  const { w, h, s, lab } = seg, N = w * h, photo = o.type === 'photo';
  const labs = seg.colors.map((c) => oklab(c[0], c[1], c[2]));
  const least = Math.max(0.5, (photo ? 200 : 30) * (1 - o.complexity / 100) ** 2) * s * s * (1 + 2 * (seg.sigma || 0));
  for (let pass = 0; pass < 3; pass++) {
    const { comp, first, area } = components(lab, w, h), contrast = new Float32Array(area.length).fill(9), beside = new Map(), rim = new Uint32Array(area.length), small = (o.quality === 'high' ? 30 : 600) * s * s; // compression scatters near-copies widely
    const sliver = (c) => 2 * area[c] < 0.9 * s * rim[c]; // thinner than a pixel all along
    const near = (c, k) => { rim[c]++; if (area[c] < Math.max(small, 4000 * s * s)) beside.has(c) ? beside.get(c).add(k) : beside.set(c, new Set([k])); };
    const seen = (a, b) => {
      if (comp[a] === comp[b]) return;
      const A = lab[a], B = lab[b], d = !seg.colors[A][3] !== !seg.colors[B][3] ? 0.5 : labDist(labs[A], labs[B]);
      near(comp[a], comp[b]); near(comp[b], comp[a]);
      if (d < contrast[comp[a]]) contrast[comp[a]] = d;
      if (d < contrast[comp[b]]) contrast[comp[b]] = d;
    };
    for (let i = 0; i < N; i++) { if ((i + 1) % w) seen(i, i + 1); if (i + w < N) seen(i, i + w); }
    const drop = new Map();
    area.forEach((a, c) => { if (a < o.minPixels * s * s || a * clamp(contrast[c] / 0.25, 0.25, 2) < least || (!photo && (a < small || sliver(c)))) drop.set(c, []); });
    if (!drop.size || drop.size === area.length) break;
    for (let i = 0; i < N; i++) drop.get(comp[i])?.push(i);
    for (const cells of [...drop.values()].sort((a, b) => a.length - b.length)) {
      const c = comp[cells[0]], by = [...(beside.get(c) || [])], labels = (list) => [...new Set(list.map((k) => lab[first[k]]))].filter((l) => l !== lab[cells[0]]);
      const to = photo ? -1 : owner(seg, cells, labels(by.filter((k) => area[k] >= area[c])), area[c] < 30 * s * s ? labels(by) : []);
      const fringe = !photo && sliver(c) && isBlend(seg.colors, lab[cells[0]], labels(by)); // what is left of a blended edge
      if (to >= 0) for (const i of cells) lab[i] = to;
      else if (fringe || area[c] < o.minPixels * s * s || area[c] * clamp(contrast[c] / 0.25, 0.25, 2) < least) dissolve(lab, w, h, cells, seg.colors, px, s);
    }
  }
  if (o.colorMode === 'flex' && !o.cluster) {
    const { comp, first } = components(lab, w, h), sum = new Float64Array(first.length * 4), iw = w / s;
    for (let y = 0; y < h / s; y++) for (let x = 0; x < iw; x++) {
      const i = (y * w + x) * s, c = comp[i], e = s - 1; // a pixel counts when its corners lie in one region
      if (comp[i + e] !== c || comp[i + e * w] !== c || comp[i + e * w + e] !== c) continue;
      const p = (y * iw + x) * 4;
      sum[c * 4] += px[p]; sum[c * 4 + 1] += px[p + 1]; sum[c * 4 + 2] += px[p + 2]; sum[c * 4 + 3]++;
    }
    seg.colors = first.map((f, c) => {
      const L = seg.colors[lab[f]], n = sum[c * 4 + 3];
      return !L[3] || !n ? L : [0, 1, 2].map((k) => Math.round(sum[c * 4 + k] / n)).concat(255);
    });
    lab.set(comp);
  }
  if (o.removeBg && o.removeBg !== 'none') removeBackground(seg, o.removeBg);
  return seg;
}

// A small piece whose color is a near-copy of a neighbour's, or a mixture of two of them, belongs to a neighbour.
// Of two, the locally rarer one: that is the stroke, the other is the ground behind it.
function owner(seg, cells, bigger, around) {
  const { w, h, s, lab, colors } = seg, me = lab[cells[0]], L = (c) => oklab(colors[c][0], colors[c][1], colors[c][2]);
  const twin = bigger.filter((c) => colors[c][3] === colors[me][3] && labDist(L(c), L(me)) < 0.08)[0];
  if (twin !== undefined) return twin;
  const pair = around.flatMap((a, i) => around.slice(i + 1).map((b) => [a, b])).find((p) => isBlend(colors, me, p));
  if (!pair) return -1;
  let x0 = w, x1 = 0, y0 = h, y1 = 0, n = 0;
  for (const i of cells) { const x = i % w, y = (i / w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  for (let y = Math.max(0, y0 - 4 * s); y <= Math.min(h - 1, y1 + 4 * s); y++) for (let x = Math.max(0, x0 - 4 * s); x <= Math.min(w - 1, x1 + 4 * s); x++) n += (lab[y * w + x] === pair[0]) - (lab[y * w + x] === pair[1]);
  return n < 0 ? pair[0] : pair[1];
}

// True when color c is just a mixture of two of the colors around it.
function isBlend(colors, c, around) {
  const v = (k) => (colors[k][3] ? colors[k] : [0, 0, 0, 0]), C = v(c);
  for (let i = 0; i < around.length; i++) for (let j = i + 1; j < around.length; j++) {
    const A = v(around[i]), B = v(around[j]);
    let dot = 0, len = 0, d = 0;
    for (let k = 0; k < 4; k++) { dot += (C[k] - A[k]) * (B[k] - A[k]); len += (B[k] - A[k]) ** 2; }
    const t = dot / len;
    if (!(t > 0.05 && t < 0.95)) continue;
    for (let k = 0; k < 4; k++) d += (C[k] - lerp(A[k], B[k], t)) ** 2;
    if (d < 900) return true;
  }
  return false;
}

// Blended edge pixels are mixtures of two nearby solid colors: give each to the dominant one.
function labelBlended(px, w, h, lab, core, colors, nearest, onNewColors, quality) {
  const N = w * h, seedDist = { high: 30, medium: 60, low: 80 }[quality];
  const P = (i, k) => (k === 3 ? px[i * 4 + 3] : (px[i * 4 + k] * px[i * 4 + 3]) / 255);
  const C = (c, k) => (c[3] ? c[k] : 0);
  // Solid labels around a pixel, within squared distance r2.
  const cands = (i, r2 = 8) => {
    const x = i % w, y = (i / w) | 0, out = [];
    for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2); v++)
      for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) { if ((u - x) ** 2 + (v - y) ** 2 > r2) continue; const j = v * w + u; if (core[j] && !out.includes(lab[j])) out.push(lab[j]); }
    return out;
  };
  const dist2 = (i, c) => { let s = 0; for (let k = 0; k < 4; k++) s += (P(i, k) - C(c, k)) ** 2; return s; };
  const explain = (i, cs) => {
    let best = -1, bd = Infinity;
    for (const a of cs) { const d = dist2(i, colors[a]); if (d < bd) { bd = d; best = a; } }
    for (let p = 0; p < cs.length; p++) for (let q = p + 1; q < cs.length; q++) {
      const A = colors[cs[p]], B = colors[cs[q]];
      let dot = 0, len = 0;
      for (let k = 0; k < 4; k++) { const e = C(B, k) - C(A, k); dot += (P(i, k) - C(A, k)) * e; len += e * e; }
      const t = len ? clamp(dot / len, 0, 1) : 0;
      let d = 0;
      for (let k = 0; k < 4; k++) d += (P(i, k) - lerp(C(A, k), C(B, k), t)) ** 2;
      if (d < bd - 1) { bd = d; best = t < 0.5 ? cs[p] : cs[q]; }
    }
    return [best, bd];
  };
  for (let i = 0; i < N; i++) if (core[i]) lab[i] = nearest(i);
  // Pure pixels right beside an edge are solid too.
  const same = { high: 60, medium: 400, low: 1200 }[quality], pure = [];
  for (let i = 0; i < N; i++) if (!core[i]) { const c = cands(i, 2).find((k) => dist2(i, colors[k]) < same); if (c !== undefined) pure.push(i, c); }
  for (let k = 0; k < pure.length; k += 2) { core[pure[k]] = 1; lab[pure[k]] = pure[k + 1]; }

  // Thin details have no solid interior. Their strongest pixels stand out from every nearby blend.
  const resid = new Float32Array(N);
  for (let i = 0; i < N; i++) if (!core[i]) { const cs = cands(i); resid[i] = cs.length ? Math.sqrt(explain(i, cs)[1]) : 255; }
  const ridge = (i) => {
    const x = i % w, v = resid[i];
    return (!(x && resid[i - 1] > v) && !(x + 1 < w && resid[i + 1] > v)) || (!(i >= w && resid[i - w] > v) && !(i + w < N && resid[i + w] > v));
  };
  const seeds = [], isSeed = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (resid[i] >= seedDist && ridge(i)) { isSeed[i] = 1; seeds.push(i); }
  for (let k = 0; k < seeds.length; k++) { // follow a detail through its fainter pixels
    const x = seeds[k] % w, y = (seeds[k] / w) | 0;
    for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
      const j = v * w + u;
      if (!isSeed[j] && resid[j] >= seedDist * 0.6 && ridge(j)) { isSeed[j] = 1; seeds.push(j); }
    }
  }
  if (seeds.length) {
    // A seed is some color that is NOT solid nearby, possibly mixed with one that is.
    const identify = (i) => {
      const cs = cands(i);
      let best = nearest(i), score = Math.sqrt(dist2(i, colors[best]));
      if (cs.includes(best)) score = Infinity;
      for (let c = 0; c < colors.length; c++) {
        if (cs.includes(c)) continue;
        for (const a of cs) {
          const A = colors[a], B = colors[c];
          let dot = 0, len = 0, d = 0;
          for (let k = 0; k < 4; k++) { const e = C(B, k) - C(A, k); dot += (P(i, k) - C(A, k)) * e; len += e * e; }
          const t = clamp(dot / len, 0, 1);
          for (let k = 0; k < 4; k++) d += (P(i, k) - lerp(C(A, k), C(B, k), t)) ** 2;
          const v = Math.sqrt(d) + 25 * (1 - t);
          if (t > 0.15 && v < score) { score = v; best = c; }
        }
      }
      return [best, score];
    };
    if (onNewColors) {
      const odd = seeds.filter((s) => identify(s)[1] > seedDist);
      const sp = new Uint8ClampedArray(odd.length * 4);
      odd.forEach((s, k) => { for (let c = 0; c < 4; c++) sp[k * 4 + c] = px[s * 4 + c]; });
      const extra = flexColors(colorBins(sp, null), 0.13, 16).filter((c) => c.n >= 3).map(toRgb);
      for (const c of extra) {
        const L = oklab(...c);
        if (colors.every((k) => k[3] === 0 || labDist(oklab(k[0], k[1], k[2]), L) > 0.13)) colors.push([...c, 255]);
      }
      onNewColors();
    }
    const found = seeds.map((s) => identify(s)[0]); // before any seed becomes a neighbour of another
    seeds.forEach((s, k) => { lab[s] = found[k]; core[s] = 1; });
  }
  // Several mixtures can give the same color, so trust the closest neighbours first.
  for (let i = 0; i < N; i++) {
    if (core[i]) continue;
    lab[i] = -1;
    for (const r2 of [1, 2, 8]) {
      const cs = cands(i, r2);
      if (!cs.length) continue;
      const [best, d] = explain(i, cs);
      lab[i] = best;
      if (d < (seedDist * 0.4) ** 2) break;
    }
    if (lab[i] < 0) lab[i] = nearest(i);
  }
}

export function removeBackground(seg, mode) {
  const { w, h, lab, colors } = seg, count = new Map();
  const border = [];
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
  // Compare by color, not index: unclustered regions can repeat a color.
  const key = (i) => colors[lab[i]].join();
  for (const i of border) if (colors[lab[i]][3]) count.set(key(i), (count.get(key(i)) || 0) + 1);
  if (!count.size) return;
  const bg = [...count].sort((a, b) => b[1] - a[1])[0][0];
  const clear = colors.push([...bg.split(',').slice(0, 3).map(Number), 0, 255]) - 1;
  if (mode === 'all') { for (let i = 0; i < lab.length; i++) if (key(i) === bg) lab[i] = clear; return; }
  for (const i of border) if (key(i) === bg) fill(seg, i, clear);
}

/* ---------- tracing ---------- */

const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1]; // E S W N
const PAIR = [null, [3, 2, 1, 0], [1, 0, 3, 2]]; // joined diagonal -> which edge continues which

export function trace(src, seg, o, progress = () => {}) {
  if (seg.px) src = seg.px; // an enlarged picture was brought back to its real resolution
  progress('paths');
  const { w, h, lab, colors, sure, s = 1 } = seg;
  const px = o.alpha === 'flat' ? flatten(src, o.background || [255, 255, 255]) : src;
  const { comp, first, J } = components(lab, w, h);
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? -1 : comp[y * w + x]);
  const W = w + 1;
  const hasEdge = (x, y, d) =>
    d === 0 ? at(x, y - 1) !== at(x, y) : d === 2 ? at(x - 1, y - 1) !== at(x - 1, y)
    : d === 1 ? at(x - 1, y) !== at(x, y) : at(x - 1, y - 1) !== at(x, y - 1);
  const joinAt = (x, y) => (x > 0 && y > 0 && x < w && y < h ? J[y * w + x] : 0);
  const isNode = (x, y) => {
    if ((x === 0 || x === w) && (y === 0 || y === h)) return true;
    let n = 0;
    for (let d = 0; d < 4; d++) if (hasEdge(x, y, d)) n++;
    return n === 3 || (n === 4 && !joinAt(x, y));
  };

  // Boundary position between pixels p and q, from how much each is blended with the other.
  const cross = (p, q) => {
    if (sure) return 0.5 + (sure[p] - sure[q]) / 510; // an unsettled cell partly belongs to the other side
    if (!o.aa) return 0.5;
    const A = colors[lab[p]], B = colors[lab[q]];
    let len = 0, tp = 0, tq = 0;
    for (let k = 0; k < 4; k++) {
      const a = A[3] ? A[k] : 0, e = (B[3] ? B[k] : 0) - a;
      const m = (i) => (k === 3 ? px[i * 4 + 3] : (px[i * 4 + k] * px[i * 4 + 3]) / 255) - a;
      len += e * e; tp += m(p) * e; tq += m(q) * e;
    }
    if (len < 100) return 0.5;
    tp = clamp(tp / len, 0, 1); tq = clamp(tq / len, 0, 1);
    return tp < 0.5 && tq >= 0.5 ? (0.5 - tp) / (tq - tp) : 0.5;
  };

  const seenH = new Uint8Array(W * (h + 1)), seenV = new Uint8Array(W * (h + 1));
  const mark = (x, y, d) => {
    const s = d & 1 ? seenV : seenH, k = (d === 3 ? y - 1 : y) * W + (d === 2 ? x - 1 : x);
    if (s[k]) return false;
    s[k] = 1;
    return true;
  };
  const chains = [];
  const walk = (x, y, d, closed) => {
    const sx = x, sy = y, pts = [];
    let L, R;
    for (;;) {
      if (!mark(x, y, d)) break;
      if (d & 1) {
        const ey = d === 1 ? y : y - 1, l = at(x - 1, ey), r = at(x, ey);
        [L, R] = d === 1 ? [r, l] : [l, r];
        pts.push([l < 0 || r < 0 ? x : x - 0.5 + cross(ey * w + x - 1, ey * w + x), ey + 0.5]);
      } else {
        const ex = d === 0 ? x : x - 1, u = at(ex, y - 1), b = at(ex, y);
        [L, R] = d === 0 ? [u, b] : [b, u];
        pts.push([ex + 0.5, u < 0 || b < 0 ? y : y - 0.5 + cross((y - 1) * w + ex, y * w + ex)]);
      }
      x += DX[d]; y += DY[d];
      if (closed ? x === sx && y === sy && !joinAt(x, y) : isNode(x, y)) break;
      const back = (d + 2) & 3, j = joinAt(x, y);
      if (j) d = PAIR[j][back];
      else for (let k = 0; k < 4; k++) if (k !== back && hasEdge(x, y, k)) { d = k; break; }
    }
    if (pts.length) chains.push({ L, R, closed, pts, a: sy * W + sx, b: y * W + x });
  };
  for (let y = 0; y <= h; y++) for (let x = 0; x <= w; x++)
    if (isNode(x, y)) for (let d = 0; d < 4; d++)
      if (hasEdge(x, y, d) && !(d & 1 ? seenV : seenH)[(d === 3 ? y - 1 : y) * W + (d === 2 ? x - 1 : x)]) walk(x, y, d, false);
  for (let y = 0; y <= h; y++) for (let x = 0; x < w; x++) if (!seenH[y * W + x] && hasEdge(x, y, 0)) walk(x, y, 0, true);

  if (!o.aa && !sure) for (const c of chains) if (c.L >= 0 && c.R >= 0) c.pts = destair(c.pts, c.closed);
  placeNodes(chains, w, h, W);
  progress('curves');
  if (s > 1) for (const c of chains) c.pts = c.pts.map((p) => [p[0] / s, p[1] / s]);
  for (const c of chains) { c.fixed = c.L < 0 || c.R < 0; if (!c.fixed) c.pts = resample(sure ? relax(c.pts, c.closed, 2) : c.pts, c.closed, GAP); }
  let match;
  if (sure) { // some programs blend edges in linear light: draw both ways, the picture tells which it was
    const home = chains.map((c) => c.pts), ways = (o.type === 'photo' ? [false] : [false, true]).map((linear) => {
      const m = matcher(chains, (c) => colors[lab[first[c]]], px, seg, comp, h / s, o, linear);
      chains.forEach((c, i) => { c.pts = home[i].slice(); });
      polish(chains, m, w / s, h / s, o);
      return { m, pts: chains.map((c) => c.pts), D: chains.map((c) => [c.D, c.D2]), miss: m.miss() };
    });
    const way = ways[ways[1]?.miss < ways[0].miss * 0.15 ? 1 : 0];
    match = way.m; chains.forEach((c, i) => { c.pts = way.pts[i]; [c.D, c.D2] = way.D[i]; });
  }
  fitChains(chains, o, w / s, h / s, match);
  if (seg.full) {
    const kx = (seg.full[0] * s) / w, ky = (seg.full[1] * s) / h, grow = (v) => v.map((q, i) => q * (i & 1 ? ky : kx));
    for (const c of chains) { c.start = grow(c.start); c.segs = c.segs.map(grow); }
    return assemble(chains, { w: seg.full[0], h: seg.full[1], lab, colors, first });
  }
  return assemble(chains, { w: w / s, h: h / s, lab, colors, first });
}

// A jagged edge is a staircase around the true line, which passes through the middle of each step.
// Long straight sides and real corners keep their full extent.
function destair(pts, closed) {
  const flat = (p) => Number.isInteger(p[1]);
  let start = 0;
  if (closed) {
    while (start < pts.length && flat(pts[start]) === flat(pts.at(start - 1))) start++;
    pts = [...pts.slice(start), ...pts.slice(0, start)];
  }
  const runs = [];
  for (const p of pts) {
    const r = runs.at(-1);
    if (r && flat(r[0]) === flat(p)) r.push(p); else runs.push([p]);
  }
  const n = runs.length, len = (i) => (closed ? runs[((i % n) + n) % n] : runs[i])?.length || 0;
  if (n < 3) return pts;
  const out = [];
  runs.forEach((r, i) => {
    const L = r.length, a = r[0], b = r[L - 1];
    const inset = (step, prev) => (!len(step) || (len(step) > 1 && L > 1) ? 0.5 : Math.min(L / 2, len(prev) ? (len(prev) + 1) / 2 : L));
    const from = inset(i - 1, i - 2), to = L - inset(i + 1, i + 2);
    const at = (d) => (L === 1 ? a : [a[0] + ((b[0] - a[0]) * (d - 0.5)) / (L - 1), a[1] + ((b[1] - a[1]) * (d - 0.5)) / (L - 1)]);
    if (to - from < 0.75) { out.push(at((from + to) / 2)); return; }
    const k = Math.max(1, Math.round(to - from));
    for (let j = 0; j <= k; j++) out.push(at(from + ((to - from) * j) / k));
  });
  return out.length > 2 ? out : pts;
}

function placeNodes(chains, w, h, W) {
  const sum = new Map();
  const add = (v, p, q) => {
    const s = sum.get(v) || [0, 0, 0];
    s[0] += q ? p[0] + (p[0] - q[0]) * 0.5 : p[0]; s[1] += q ? p[1] + (p[1] - q[1]) * 0.5 : p[1]; s[2]++;
    sum.set(v, s);
  };
  for (const c of chains) {
    if (c.closed || c.L < 0 || c.R < 0) continue;
    add(c.a, c.pts[0], c.pts[1]);
    add(c.b, c.pts.at(-1), c.pts.at(-2));
  }
  const pos = (v) => {
    const x = v % W, y = (v / W) | 0, s = sum.get(v);
    if (!s) return [x, y];
    return [x === 0 || x === w ? x : clamp(s[0] / s[2], x - 1, x + 1), y === 0 || y === h ? y : clamp(s[1] / s[2], y - 1, y + 1)];
  };
  for (const c of chains) if (!c.closed) c.pts = c.L < 0 || c.R < 0 ? [pos(c.a), pos(c.b)] : [pos(c.a), ...c.pts, pos(c.b)];
}

/* ---------- matching the boundaries to the picture ---------- */

const GAP = 0.5; // boundary points are this far apart, in pixels

function resample(pts, closed, gap) {
  const q = closed ? [...pts, pts[0]] : pts, at = [0];
  for (let i = 1; i < q.length; i++) at.push(at[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
  const len = at.at(-1), n = Math.max(closed ? 6 : 2, Math.round(len / gap)), out = [];
  for (let k = 0, i = 1; k < (closed ? n : n + 1); k++) {
    const d = (len * k) / n;
    while (i < q.length - 1 && at[i] < d) i++;
    const t = clamp((d - at[i - 1]) / (at[i] - at[i - 1] || 1), 0, 1);
    out.push([lerp(q[i - 1][0], q[i][0], t), lerp(q[i - 1][1], q[i][1], t)]);
  }
  return out;
}

function blur(img, w, h, sigma) {
  const R = Math.ceil(sigma * 2.5), k = [];
  for (let d = -R; d <= R; d++) k.push(Math.exp((-d * d) / (2 * sigma * sigma)));
  const sum = k.reduce((a, b) => a + b), tmp = new Float32Array(img.length);
  const pass = (from, to, n, m, step, side) => {
    for (let r = 0; r < m; r++) for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) {
      let v = 0;
      for (let d = -R; d <= R; d++) v += k[d + R] * from[(r * side + clamp(i + d, 0, n - 1) * step) * 4 + c];
      to[(r * side + i * step) * 4 + c] = v / sum;
    }
  };
  pass(img, tmp, w, h, 1, w); pass(tmp, img, h, w, w, 1);
}

// Draws the regions with exact edge coverage and tells how far a boundary has to move to match the picture.
// The distance is the difference between both, summed along the normal: that area does not depend on how the
// picture was blurred or resampled, while matching single pixels would copy their staircase into the boundary.
function matcher(chains, colorOf, px, { w: cw, s, sigma = 0 }, comp, h, o, linear) {
  const tone = (v) => (linear ? LIN[v] * 255 : v), w = cw / s, chroma = CHROMA[o.quality], N = w * h, goal = new Float32Array(N * 4), diff = new Float32Array(N * 4), row = new Float32Array((w + 2) * 4 * h);
  for (let i = 0; i < goal.length; i += 4) goal.set(measure(tone(px[i]), tone(px[i + 1]), tone(px[i + 2]), px[i + 3], chroma), i);
  const prem = (c) => { // a removed background is still there in the picture: its fifth value is the opacity it had
    if (c < 0) return [0, 0, 0, 0];
    const [r, g, b, a, seen = a] = colorOf(c);
    return measure(...[r, g, b].map((v) => tone(Math.round(v))), seen, chroma);
  };
  for (const c of chains) {
    const L = prem(c.L), R = prem(c.R);
    c.D = L.map((v, k) => v - R[k]); c.D2 = c.D.reduce((t, v) => t + v * v, 0);
  }
  const edge = (a, b, D) => { // signed coverage of everything right of this edge
    const dy = b[1] - a[1];
    if (!dy) return;
    const cuts = [0, 1], dx = b[0] - a[0];
    for (let y = Math.ceil(Math.min(a[1], b[1])); y < Math.max(a[1], b[1]); y++) cuts.push((y - a[1]) / dy);
    if (dx) for (let x = Math.ceil(Math.min(a[0], b[0])); x < Math.max(a[0], b[0]); x++) cuts.push((x - a[0]) / dx);
    if (cuts.length > 2) cuts.sort((p, q) => p - q);
    for (let i = 1; i < cuts.length; i++) {
      const t = (cuts[i] + cuts[i - 1]) / 2, v = (cuts[i] - cuts[i - 1]) * dy, x = clamp(a[0] + dx * t, 0, w), X = Math.floor(x), f = x - X;
      const p = (clamp(Math.floor(a[1] + dy * t), 0, h - 1) * (w + 2) + X) * 4;
      for (let k = 0; k < 4; k++) { row[p + k] += D[k] * v * (1 - f); row[p + 4 + k] += D[k] * v * f; }
    }
  };
  const draw = () => {
    row.fill(0);
    for (const c of chains) { const q = c.pts; for (let i = 1; i < q.length; i++) edge(q[i - 1], q[i], c.D); if (c.closed) edge(q.at(-1), q[0], c.D); }
    for (let y = 0; y < h; y++) for (let k = 0; k < 4; k++) for (let x = 0, t = 0; x < w; x++) diff[(y * w + x) * 4 + k] = t += row[(y * (w + 2) + x) * 4 + k];
    if (sigma) blur(diff, w, h, sigma);
    for (let i = 0; i < diff.length; i++) diff[i] -= goal[i];
  };
  const sample = (x, y, D) => {
    x = clamp(x - 0.5, 0, w - 1); y = clamp(y - 0.5, 0, h - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y), u = x - x0, v = y - y0, a = (y0 * w + x0) * 4, b = x0 + 1 < w ? a + 4 : a, down = y0 + 1 < h ? w * 4 : 0;
    let t = 0;
    for (let k = 0; k < 4; k++) t += D[k] * ((diff[a + k] * (1 - u) + diff[b + k] * u) * (1 - v) + (diff[a + down + k] * (1 - u) + diff[b + down + k] * u) * v);
    return t;
  };
  const REACH = 2, regionAt = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? -1 : comp[Math.floor(y * s) * cw + Math.floor(x * s)]);
  const room = (x, y, nx, ny, own) => { let t = 0.5; while (t < 2 * REACH && regionAt(x + nx * t, y + ny * t) === own) t += 0.25; return t / 2; }; // half way to the next boundary
  const shift = (x, y, nx, ny, c) => { // n points to the right side
    const a = room(x, y, -nx, -ny, c.L), b = room(x, y, nx, ny, c.R), n = Math.round((a + b) * 4), e = (a + b) / n;
    let t = 0;
    for (let k = 0; k < n; k++) t += sample(x + nx * ((k + 0.5) * e - a), y + ny * ((k + 0.5) * e - a), c.D);
    return (t * e) / (c.D2 + 400);
  };
  const miss = () => { // what is left unexplained, per edge contrast
    draw();
    return diff.reduce((t, v) => t + v * v, 0) / (chains.reduce((t, c) => t + (c.fixed ? 0 : c.D2 * c.pts.length), 0) || 1);
  };
  return { draw, shift, miss };
}

// Moves every boundary point to where the picture puts the edge.
function polish(chains, { draw, shift }, w, h, o) {
  const photo = o.type === 'photo', gain = photo ? 0.4 : 0.8, reach = photo ? 0.7 : 1;
  for (const c of chains) if (!c.fixed) c.home = c.pts;
  for (let t = 0; t < 8; t++) {
    draw();
    const nodes = new Map();
    for (const c of chains) {
      if (c.fixed) continue;
      const q = c.pts, n = q.length, at = (i) => q[c.closed ? (i + n) % n : clamp(i, 0, n - 1)];
      let next = q.map((p, i) => {
        const a = at(i - 1), b = at(i + 1), l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = (a[1] - b[1]) / l, ny = (b[0] - a[0]) / l;
        const d = clamp(gain * shift(p[0], p[1], nx, ny, c), -0.4, 0.4), r = [p[0] - d * nx, p[1] - d * ny], g = c.home[i], e = Math.hypot(r[0] - g[0], r[1] - g[1]);
        return e > reach ? [lerp(g[0], r[0], reach / e), lerp(g[1], r[1], reach / e)] : r;
      });
      next = relax(next, c.closed, 3); // detail below the size of a pixel is not in the picture, so it must not build up
      c.pts = next;
      if (!c.closed) for (const [v, p] of [[c.a, next[0]], [c.b, next[n - 1]]]) { const s = nodes.get(v) || [0, 0, 0]; s[0] += p[0]; s[1] += p[1]; s[2]++; nodes.set(v, s); }
    }
    // Boundaries that meet keep meeting in one point; points on the picture's rim stay on it.
    const rim = new Map();
    for (const c of chains) if (c.fixed && !c.closed) { rim.set(c.a, c.pts[0]); rim.set(c.b, c.pts.at(-1)); }
    const meet = (v) => { const s = nodes.get(v), r = rim.get(v), p = [s[0] / s[2], s[1] / s[2]]; return r ? [r[0] === 0 || r[0] === w ? r[0] : clamp(p[0], 0, w), r[1] === 0 || r[1] === h ? r[1] : clamp(p[1], 0, h)] : p; };
    for (const c of chains) if (!c.closed && !c.fixed) { c.pts[0] = meet(c.a); c.pts[c.pts.length - 1] = meet(c.b); }
    for (const c of chains) if (!c.closed && c.fixed) { if (nodes.has(c.a)) c.pts[0] = meet(c.a); if (nodes.has(c.b)) c.pts[c.pts.length - 1] = meet(c.b); }
  }
}

/* ---------- curve fitting ---------- */

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const unit = (v) => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const bez = (a, b, c, d, t) => {
  const s = 1 - t, A = s * s * s, B = 3 * s * s * t, C = 3 * s * t * t, D = t * t * t;
  return [A * a[0] + B * b[0] + C * c[0] + D * d[0], A * a[1] + B * b[1] + C * c[1] + D * d[1]];
};

// Taubin smoothing: removes jitter without shrinking the shape.
function relax(pts, closed, amount) {
  const n = pts.length;
  if (n < 4) return pts;
  let p = pts;
  for (let it = 0; it < amount * 2; it++) {
    const f = it & 1 ? -0.52 : 0.5;
    p = p.map((q, i) => {
      if (!closed && (i === 0 || i === n - 1)) return q;
      const a = p[(i + n - 1) % n], b = p[(i + 1) % n];
      return [q[0] + f * ((a[0] + b[0]) / 2 - q[0]), q[1] + f * ((a[1] + b[1]) / 2 - q[1])];
    });
  }
  return p;
}

// Solves M x = b in place (small and symmetric).
function solve(M, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    const d = M[i][i] || 1e-12;
    for (let r = i + 1; r < n; r++) { const f = M[r][i] / d; if (f) { for (let c = i; c < n; c++) M[r][c] -= f * M[i][c]; b[r] -= f * b[i]; } }
  }
  for (let i = n - 1; i >= 0; i--) { for (let c = i + 1; c < n; c++) b[i] -= M[i][c] * b[c]; b[i] /= M[i][i] || 1e-12; }
  return b;
}

// Parabola through the points a..b, seen from point i: position, direction and how far the points stray (rms).
function parabola(at, a, b, i) {
  const r = Math.max(i - a, b - i, 1), step = Math.max(1, (b - a) >> 4), S = [0, 0, 0, 0, 0], X = [0, 0, 0], Y = [0, 0, 0];
  for (let k = a; k <= b; k += step) { const u = (k - i) / r, p = at(k); let m = 1; for (let j = 0; j < 5; j++) { S[j] += m; if (j < 3) { X[j] += m * p[0]; Y[j] += m * p[1]; } m *= u; } }
  const M = () => [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]], x = solve(M(), X), y = solve(M(), Y);
  let e = 0;
  for (let k = a; k <= b; k += step) { const u = (k - i) / r, p = at(k), t = unit([x[1] + 2 * u * x[2], y[1] + 2 * u * y[2]]); e += ((p[0] - x[0] - u * (x[1] + u * x[2])) * t[1] - (p[1] - y[0] - u * (y[1] + u * y[2])) * t[0]) ** 2; }
  return { q: [x[0], y[0]], t: unit([x[1], y[1]]), e: Math.sqrt(e / Math.max(1, S[0] - 3)), r };
}

// How far points typically stray from gentle curves: noise, not shape. Long stretches tell best, where there are enough.
function strayOf(chains) {
  for (const n of [48, 24, 12]) {
    const found = [];
    let all = 0;
    for (const { pts: p, closed, fixed } of chains) {
      const m = p.length, at = (i) => p[i % m];
      if (!fixed) for (let i = 0; i + n < (closed ? m + (n >> 1) : m) && n < m; i += n >> 2) { all++; const { e } = parabola(at, i, i + n, i + (n >> 1)); if (e < 0.35) found.push(e); }
    }
    if (n === 12 || (found.length > 20 && found.length > all * 0.6)) return found.sort((a, b) => a - b)[found.length >> 1] || 0;
  }
}

// Corners: two straight arms that reach almost to the point where they meet, at a clear angle. Returns [{ i, at }].
function findCorners(p, closed, sig) {
  const n = p.length, get = (i) => p[closed ? ((i % n) + n) % n : i], near = 2, least = 6 + Math.round(12 * Math.max(0, sig - 0.05)), short = Math.max(4, least - 2), found = [];
  const arm = (i, d, K) => { // straight line through the points near..K steps away
    const m = K - near + 1, mid = (near + K) / 2;
    let x = 0, y = 0, u = 0, v = 0, e = 0;
    for (let k = near; k <= K; k++) { const q = get(i + d * k); x += q[0]; y += q[1]; u += (k - mid) * q[0]; v += (k - mid) * q[1]; }
    x /= m; y /= m; const t = unit([u, v]);
    for (let k = near; k <= K; k++) { const q = get(i + d * k); e = Math.max(e, Math.abs((q[0] - x) * t[1] - (q[1] - y) * t[0])); }
    return { c: [x, y], t, e };
  };
  const cross = (A, B) => { const den = A.t[0] * B.t[1] - A.t[1] * B.t[0], e = sub(B.c, A.c), k = (e[0] * B.t[1] - e[1] * B.t[0]) / den; return [A.c[0] + A.t[0] * k, A.c[1] + A.t[1] * k]; };
  const ARMS = [[3, 3], [2, 2], [3, 1], [1, 3], [2, 1], [1, 2], [1, 1]].map((v) => v.map((k) => k * least)).concat([[least, short], [short, least]]); // one side may be as short as the end of a stroke
  for (let i = closed ? 0 : 4; i < (closed ? n : n - 4); i++) for (const [l, r] of ARMS) {
    const room = closed ? (n - 1) >> 1 : Infinity, kl = Math.min(l, room, closed ? Infinity : i), kr = Math.min(r, room, closed ? Infinity : n - 1 - i);
    if (kl < 4 || kr < 4) continue;
    const A = arm(i, -1, kl), B = arm(i, 1, kr), turn = Math.PI - Math.acos(clamp(dot(A.t, B.t), -1, 1));
    if (turn < 0.4 + 1.75 * sig * (least / kl + least / kr) || turn > 2.6 || A.e > 0.1 + sig || B.e > 0.1 + sig) continue;
    if (turn > 2 && Math.min(kl, kr) < 2 * least) continue; // the end of a stroke is not a spike
    const at = cross(A, B), gap = Math.min(...[-2, -1, 0, 1, 2].map((k) => Math.hypot(...sub(get(i + k), at))));
    if (gap > Math.min(1, 0.42 * Math.tan(turn / 2)) + 0.7 * sig) continue; // a round bend stays clear of where its arms would meet
    found.push({ i, at, bend: Math.atan2(B.t[0] * A.t[1] - B.t[1] * A.t[0], -dot(A.t, B.t)), score: turn - Math.hypot(...sub(at, get(i))) * 0.3 - A.e - B.e });
  }
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  const angle = (a, b) => Math.atan2(a[0] * b[1] - a[1] * b[0], dot(a, b)), back = (v) => [-v[0], -v[1]];
  for (const f of found) if (kept.every((k) => { // two corners side by side must turn as much together as each says; else it is one, seen twice
    const d = closed ? ((f.i - k.i) % n + n) % n : f.i - k.i, [a, b] = d <= (closed ? n / 2 : Infinity) && d >= 0 ? [k, f] : [f, k], gap = closed ? Math.min(d, n - d) : Math.abs(d);
    if (gap < 4 || gap > least + 2) return gap >= 4;
    if (!closed && (a.i < 4 || b.i > n - 5)) return false;
    const all = angle(back(arm(a.i, -1, closed ? least : Math.min(least, a.i)).t), arm(b.i, 1, closed ? least : Math.min(least, n - 1 - b.i)).t);
    return Math.abs(Math.atan2(Math.sin(all - a.bend - b.bend), Math.cos(all - a.bend - b.bend))) < 0.6;
  })) kept.push(f);
  return kept.sort((a, b) => a.i - b.i);
}

// Least-squares cubic from a to d for the points i..j. An end keeps its direction t, or chooses one if it has none.
function cubic(p, i, j, a, d, w) {
  const n = j - i, step = Math.max(1, Math.ceil(n / 24)), len = Math.max(n * GAP, 1e-6), ts = [], third = [(d.q[0] - a.q[0]) / 3, (d.q[1] - a.q[1]) / 3];
  const from = Math.max(i, a.skip || 0), to = Math.min(j, d.skip || Infinity), A = a.q, D = d.q;
  for (let k = from; k <= to; k += step) ts.push((k - i) / n);
  const ca = a.t ? [a.t] : [[1, 0], [0, 1]], cd = d.t ? [[-d.t[0], -d.t[1]]] : [[1, 0], [0, 1]], na = ca.length, N = na + cd.length, dirs = [...ca, ...cd];
  const most = Math.max(0.1, 0.85 * Math.hypot(D[0] - A[0], D[1] - A[1]));
  let b, c, cost;
  for (let round = 0; round < 3; round++) {
    const M = Array.from({ length: N }, () => new Array(N).fill(0)), r = new Array(N).fill(0);
    for (let g = 0; g < N; g++) { M[g][g] = 0.002 * (ts.length + 1); r[g] = M[g][g] * (g < na ? (a.t ? len / 3 : third[g]) : d.t ? len / 3 : -third[g - na]); } // where the points do not tell: an even curve
    ts.forEach((t, m) => {
      const s = 1 - t, q = p[from + m * step], B1 = 3 * s * s * t, B2 = 3 * s * t * t, m0 = s * s * s + B1, m1 = t * t * t + B2, x = q[0] - m0 * A[0] - m1 * D[0], y = q[1] - m0 * A[1] - m1 * D[1];
      for (let g = 0; g < N; g++) {
        const v = dirs[g], Bg = g < na ? B1 : B2;
        r[g] += Bg * (v[0] * x + v[1] * y);
        for (let e = 0; e <= g; e++) { const m = Bg * (e < na ? B1 : B2) * (v[0] * dirs[e][0] + v[1] * dirs[e][1]); M[g][e] += m; if (e < g) M[e][g] += m; }
      }
    });
    solve(M, r);
    if (a.t) r[0] = clamp(r[0], 0.05 * most, most);
    if (d.t) r[na] = clamp(r[na], 0.05 * most, most);
    b = a.t ? [A[0] + a.t[0] * r[0], A[1] + a.t[1] * r[0]] : [A[0] + r[0], A[1] + r[1]];
    c = d.t ? [D[0] - d.t[0] * r[na], D[1] - d.t[1] * r[na]] : [D[0] + r[na], D[1] + r[na + 1]];
    cost = 0;
    for (let m = 0; m < ts.length; m++) {
      const t = ts[m], s = 1 - t, q = p[from + m * step], e = sub(bez(A, b, c, D, t), q);
      const d1 = [0, 1].map((k) => 3 * (s * s * (b[k] - A[k]) + 2 * s * t * (c[k] - b[k]) + t * t * (D[k] - c[k]))), z = (e[0] * d1[1] - e[1] * d1[0]) ** 2 / (dot(d1, d1) + 1e-9) * w.inv;
      cost += z * (0.5 + z / 18);
      const d2 = [0, 1].map((k) => 6 * (s * (c[k] - 2 * b[k] + A[k]) + t * (D[k] - 2 * c[k] + b[k]))), den = dot(d1, d1) + dot(e, d2);
      if (den > 1e-9) ts[m] = clamp(t - dot(e, d1) / den, 0, 1);
    }
  }
  return { b, c, cost: cost * step * w.each };
}
function straight(p, i, j, a, d, w) {
  const step = Math.max(1, Math.ceil((j - i) / 24)), v = sub(d.q, a.q), u = unit(v);
  let cost = 0;
  for (let k = Math.max(i, a.skip || 0); k <= Math.min(j, d.skip || Infinity); k += step) { const z = ((p[k][0] - a.q[0]) * u[1] - (p[k][1] - a.q[1]) * u[0]) ** 2 * w.inv; cost += z * (0.5 + z / 18); }
  // An end that others continue smoothly may swing only as far as its direction is uncertain.
  const swing = (e) => (e.t ? (Math.acos(clamp(dot(e.t, u), -1, 1)) * (e.r || 8) * GAP) ** 2 * w.inv * 0.5 : 0);
  return { cost: a.q === d.q ? Infinity : cost * step * w.each, u, from: swing(a), to: swing(d) };
}

const PRICE = 10; // a curve more must explain the points clearly better

// The cheapest chain of curves through the points: stray against noise, plus a price per curve, over all possible joints.
function fitRun(p, sig, A, Z, loop) {
  const n = p.length - 1, at = loop ? (i) => p[((i % n) + n) % n] : (i) => p[i], w = { inv: 1 / (sig * sig), each: GAP / (2 * Math.min(1 + 20 * Math.max(0, sig - 0.05), Math.max(1, n / 40))) }; // coarse steps make long stretches stray together
  const lo = loop ? -(n >> 1) : Math.min(A.corner ? 3 : 2, n >> 2), hi = loop ? n + (n >> 1) : n - Math.min(Z.corner ? 3 : 2, n >> 2);
  const local = (i) => {
    let best;
    for (const r of [3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96]) {
      const a = Math.max(lo, i - r), b = Math.min(hi, i + r);
      if (b - a < 4) continue;
      const f = parabola(at, a, b, i);
      if (best && f.e > 1.3 * sig) break;
      best = f; best.r = r;
      if (a === lo && b === hi) break;
    }
    return best;
  };
  const knots = [];
  for (let i = loop ? 0 : Math.max(2, lo); i < (loop ? n - 1 : Math.min(n - 1, hi)) && n > 5;) { const f = local(i); if (!f) break; knots.push({ i, ...f }); i += Math.max(2, Math.round(f.r * 0.35)); }
  if (loop) knots.push({ ...knots[0], i: n }); else { A.skip = lo; Z.skip = hi; knots.unshift({ ...A, i: 0 }); knots.push({ ...Z, i: n }); }
  // Three ways to arrive at a joint: with a curve, with a line, or with a line that ends in a corner to the next line.
  const K = knots.length, best = knots.map(() => [Infinity, Infinity, Infinity]), from = knots.map(() => []);
  best[0] = [0, Infinity, Infinity];
  const reach = (b, way, cost, step) => { if (cost < best[b][way]) { best[b][way] = cost; from[b][way] = step; } };
  for (let a = 0; a + 1 < K; a++) for (let b = a + 1, bad = 0; b < K && bad < 3; b++) {
    const P = knots[a], Q = knots[b];
    if (loop && b - a === K - 1 && K > 2) break;
    const S = straight(p, P.i, Q.i, P, Q, w), C = Q.i - P.i < 3 ? S : cubic(p, P.i, Q.i, P, Q, w), smooth = best[a][0] <= best[a][1] ? 0 : 1;
    if (C.b) reach(b, 0, best[a][smooth] + C.cost + PRICE * (1 + (!!P.corner + !!Q.corner) / 2), { a, prev: smooth, i: P.i, j: Q.i, b: C.b, c: C.c });
    const line = { a, i: P.i, j: Q.i, u: S.u }, bend = from[a][2] && dot(from[a][2].u, S.u) < 0.93;
    for (const [prev, cost] of [[0, best[a][0] + S.from], [2, bend ? best[a][2] + 0.2 * PRICE : Infinity]]) {
      reach(b, 1, cost + S.cost + S.to + 0.6 * PRICE, { ...line, prev });
      if (b < K - 1) reach(b, 2, cost + S.cost + 0.6 * PRICE, { ...line, prev });
    }
    bad = Math.min(S.cost, C.cost) > 5 * PRICE ? bad + 1 : 0;
  }
  const out = [];
  for (let b = K - 1, m = best[b][1] <= best[b][0] ? 1 : 0; b > 0;) { const s = from[b][m]; out.unshift({ ...s, A: knots[s.a], Z: knots[b] }); b = s.a; m = s.prev; }
  return out;
}

const heading = ({ dir, sign }) => { // a curve next to a straight line leaves in the direction of that line
  if (!dir.line) return [Math.cos(dir.a) * sign, Math.sin(dir.a) * sign];
  const v = unit(sub(dir.line.ends[1].spot.p, dir.line.ends[0].spot.p));
  return [v[0] * sign, v[1] * sign];
};
const control = ({ line, ends: [A, Z] }) => { // the four points of a curve
  const a = A.spot.p, d = Z.spot.p, mix = (t) => [lerp(a[0], d[0], t), lerp(a[1], d[1], t)];
  if (line) return [a, mix(1 / 3), mix(2 / 3), d];
  const t = heading(A), u = heading(Z);
  return [a, [a[0] + t[0] * A.h, a[1] + t[1] * A.h], [d[0] - u[0] * Z.h, d[1] - u[1] * Z.h], d];
};

// Adjusts all curves together (joints, directions, handle lengths) by least squares until they pass as closely as
// possible through the boundary points or, given a matcher, until their drawing matches the picture.
function settle(chains, spots, sig, w, h, rounds, match) {
  const pieces = chains.flatMap((c) => c.pieces || []), each = GAP / (sig * sig), curves = pieces.filter((s) => !s.line).flatMap((s) => s.ends), dirs = [...new Set(curves.map((e) => e.dir))].filter((d) => !d.line);
  let N = 0;
  for (const s of spots) { s.ix = s.p[0] === 0 || s.p[0] === w ? -1 : N++; s.iy = s.p[1] === 0 || s.p[1] === h ? -1 : N++; } // the rim holds its points
  for (const d of dirs) d.id = N++;
  for (const e of curves) e.id = N++;
  for (let round = 0; round < rounds; round++) {
    if (match) {
      for (const c of chains) {
        if (c.fixed) { c.pts = c.ends.map((s) => s.p); continue; }
        c.pts = [];
        for (const s of c.pieces) { const P = control(s), n = Math.max(2, s.n); c.pts.push(P[0]); for (let k = 0; k < n; k++) c.pts.push(bez(...P, (k + 0.5) / n)); }
        if (!c.closed) c.pts.push(c.pieces.at(-1).ends[1].spot.p);
      }
      match.draw();
    }
    const g = new Float64Array(N), own = new Float64Array(N).fill(1), blocks = [];
    for (const c of chains) for (const s of c.pieces || []) {
      const [A, Z] = s.ends, P = control(s), id = [A.spot.ix, A.spot.iy, Z.spot.ix, Z.spot.iy], V = s.line // V: how the four points follow each unknown
        ? [[1, 0, 2 / 3, 0, 1 / 3, 0, 0, 0], [0, 1, 0, 2 / 3, 0, 1 / 3, 0, 0], [0, 0, 1 / 3, 0, 2 / 3, 0, 1, 0], [0, 0, 0, 1 / 3, 0, 2 / 3, 0, 1]]
        : [[1, 0, 1, 0, 0, 0, 0, 0], [0, 1, 0, 1, 0, 0, 0, 0], [0, 0, 0, 0, 1, 0, 1, 0], [0, 0, 0, 0, 0, 1, 0, 1]];
      if (!s.line) [A, Z].forEach((e, k) => {
        const t = heading(e), f = k ? -1 : 1, put = (i, x, y) => { id.push(i); V.push(k ? [0, 0, 0, 0, x, y, 0, 0] : [0, 0, x, y, 0, 0, 0, 0]); };
        put(e.id, f * t[0], f * t[1]);
        const nx = -t[1] * e.h * f, ny = t[0] * e.h * f, L = e.dir.line;
        if (L) {
          const v = sub(L.ends[1].spot.p, L.ends[0].spot.p), q = v[0] * v[0] + v[1] * v[1] || 1;
          for (const [end, m] of [[1, 1], [0, -1]]) { const S = L.ends[end].spot; put(S.ix, (-nx * v[1] * m) / q, (-ny * v[1] * m) / q); put(S.iy, (nx * v[0] * m) / q, (ny * v[0] * m) / q); }
        } else put(e.dir.id, nx, ny);
        const even = Math.max(Math.hypot(...sub(P[3], P[0])) / 3, 0.2), k2 = 4 / (even * even); // where nothing else tells: an even curve
        own[e.id] += k2; g[e.id] += k2 * (even - e.h);
      });
      const L = id.length, M = new Float64Array(L * L), J = new Float64Array(L), n = match ? Math.max(2, s.n) : s.t.length;
      for (let m = 0; m < n; m++) {
        const t = match ? (m + 0.5) / n : s.t[m], S = 1 - t, q = bez(...P, t);
        const [dx, dy] = [0, 1].map((k) => 3 * (S * S * (P[1][k] - P[0][k]) + 2 * S * t * (P[2][k] - P[1][k]) + t * t * (P[3][k] - P[2][k]))), l = Math.hypot(dx, dy) || 1e-9, nx = -dy / l, ny = dx / l;
        let r;
        if (match) r = match.shift(q[0], q[1], nx, ny, c);
        else {
          const p = s.p[s.from + m], ex = q[0] - p[0], ey = q[1] - p[1];
          r = ex * nx + ey * ny; s.t[m] = clamp(t - (ex * dx + ey * dy) / (l * l), 0, 1);
        }
        const B0 = S * S * S, B1 = 3 * S * S * t, B2 = 3 * S * t * t, B3 = t * t * t, f = (each * (match ? s.n / n : 1)) / (1 + (r * r) / (16 * sig * sig));
        for (let a = 0; a < L; a++) { const v = V[a]; J[a] = nx * (B0 * v[0] + B1 * v[2] + B2 * v[4] + B3 * v[6]) + ny * (B0 * v[1] + B1 * v[3] + B2 * v[5] + B3 * v[7]); }
        for (let a = 0; a < L; a++) if (id[a] >= 0) { g[id[a]] -= f * J[a] * r; for (let b = 0; b < L; b++) M[a * L + b] += f * J[a] * J[b]; }
      }
      blocks.push([id, M]);
    }
    for (const s of spots) if (s.home) { // the tip of a corner covers next to no area: past 0.4 px it is held back, or it grows into a spike
      const v = sub(s.home, s.p), pull = 100 * Math.max(0, 1 - 0.4 / (Math.hypot(...v) || 1));
      [s.ix, s.iy].forEach((i, k) => { if (i >= 0) { own[i] += pull; g[i] += pull * v[k]; } });
    }
    const x = descend(blocks, own, g);
    for (const s of spots) { const dx = s.ix < 0 ? 0 : x[s.ix], dy = s.iy < 0 ? 0 : x[s.iy], k = Math.min(1, 0.5 / (Math.hypot(dx, dy) || 1)); s.p = [clamp(s.p[0] + dx * k, 0, w), clamp(s.p[1] + dy * k, 0, h)]; }
    for (const d of dirs) d.a += clamp(x[d.id], -0.3, 0.3);
    for (const s of pieces) if (!s.line) for (const e of s.ends) e.h = clamp(e.h + x[e.id], 0.05, Math.max(0.1, 0.85 * Math.hypot(...sub(s.ends[1].spot.p, s.ends[0].spot.p)))); // longer handles make bumps
  }
}

// Conjugate gradients: solves (blocks + diagonal) x = g.
function descend(blocks, own, g) {
  const N = g.length, x = new Float64Array(N), res = g.slice(), dir = new Float64Array(N), y = new Float64Array(N), diag = own.slice();
  for (const [id, M] of blocks) id.forEach((i, a) => { if (i >= 0) diag[i] += M[a * id.length + a]; });
  let rz = 0;
  for (let i = 0; i < N; i++) { dir[i] = res[i] / diag[i]; rz += res[i] * dir[i]; }
  for (let it = 0, first = rz; it < 200 && rz > first * 1e-8; it++) {
    for (let i = 0; i < N; i++) y[i] = own[i] * dir[i];
    for (const [id, M] of blocks) for (let a = 0, L = id.length; a < L; a++) { if (id[a] < 0) continue; let v = 0; for (let b = 0; b < L; b++) if (id[b] >= 0) v += M[a * L + b] * dir[id[b]]; y[id[a]] += v; }
    let dy = 0, next = 0;
    for (let i = 0; i < N; i++) dy += dir[i] * y[i];
    const k = rz / dy;
    for (let i = 0; i < N; i++) { x[i] += k * dir[i]; res[i] -= k * y[i]; next += (res[i] * res[i]) / diag[i]; }
    for (let i = 0; i < N; i++) dir[i] = res[i] / diag[i] + (next / rz) * dir[i];
    rz = next;
  }
  return x;
}

function fitChains(chains, o, w, h, match) {
  const tol = lerp(1.6, 0.12, (o.nodes / 100) ** 0.7), sig = Math.hypot(match ? strayOf(chains) : 0.2, tol / 5, o.smooth / 500); // hard-edged pixels are up to half a pixel off
  const ends = new Map(), nodes = new Map(), spots = []; // ends: node -> the chains leaving it
  const spot = (p, home) => { const s = { p, home }; spots.push(s); return s; };
  const node = (v, p) => { if (!nodes.has(v)) nodes.set(v, spot(p)); return nodes.get(v); };
  for (const c of chains) {
    const p = c.pts;
    if (c.fixed) { c.ends = c.closed ? p.map((q) => spot(q)) : [node(c.a, p[0]), node(c.b, p.at(-1))]; continue; }
    const corners = o.corners ? findCorners(p, c.closed, sig) : [];
    c.runs = [];
    if (c.closed && !corners.length) { c.runs.push({ p: [...p, p[0]], loop: true }); continue; }
    const stops = corners.map((k) => ({ i: k.i, corner: true, spot: spot(k.at, k.at) }));
    if (c.closed) stops.push({ ...stops[0], i: stops[0].i + p.length });
    else { stops.unshift({ i: 0, spot: node(c.a, p[0]) }); stops.push({ i: p.length - 1, spot: node(c.b, p.at(-1)) }); }
    for (let k = 1; k < stops.length; k++) {
      const [A, Z] = [stops[k - 1], stops[k]], part = [];
      for (let i = A.i; i <= Z.i; i++) part.push(p[i % p.length]);
      part[0] = A.spot.p; part[part.length - 1] = Z.spot.p;
      c.runs.push({ p: part, A: { ...A, q: A.spot.p }, Z: { ...Z, q: Z.spot.p } });
    }
    if (!c.closed) for (const [r, key, v] of [[c.runs[0], 'A', c.a], [c.runs.at(-1), 'Z', c.b]]) {
      const q = key === 'A' ? r.p : [...r.p].reverse(), m = Math.min(q.length - 1, 8);
      if (!ends.has(v)) ends.set(v, []);
      ends.get(v).push({ c, end: r[key], d: key === 'A' ? 1 : -1, t: unit(sub(q[m], q[Math.min(2, m - 1)])) });
    }
  }
  const pairs = []; // a line that passes straight through a junction stays smooth there
  for (const list of ends.values()) {
    let best = -0.9, pair;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { const d = dot(list[i].t, list[j].t); if (d < best) { best = d; pair = [list[i], list[j]]; } }
    if (!pair) continue;
    const t = unit(sub(pair[0].t, pair[1].t));
    pair.forEach((e, k) => { const f = k ? -e.d : e.d; e.end.t = [t[0] * f, t[1] * f]; });
    pairs.push(pair);
  }
  // Two curves that continue each other share one direction; a line dictates its own.
  const join = (a, b, sign) => {
    if (a.piece.line && b.piece.line) return;
    if (a.piece.line) { b.dir = { line: a.piece }; b.sign = sign; } else if (b.piece.line) { a.dir = { line: b.piece }; a.sign = sign; } else { b.dir = a.dir; b.sign = a.sign * sign; }
  };
  for (const c of chains) {
    if (c.fixed) continue;
    c.pieces = [];
    for (const r of c.runs) {
      const from = c.pieces.length, m = r.p.length - 1;
      let last;
      for (const s of fitRun(r.p, sig, r.A, r.Z, r.loop)) {
        const first = last || (r.loop ? spot(s.A.q) : r.A.spot), next = s.j < m ? spot(s.Z.q) : r.loop ? c.pieces[from]?.ends[0].spot || first : r.Z.spot;
        const end = (at, v) => ({ spot: at, dir: { a: Math.atan2(v[1], v[0]) }, sign: 1, h: Math.max(0.05, Math.hypot(...v)) });
        const piece = { line: !s.b, n: s.j - s.i, p: r.p, from: Math.max(s.i, r.loop ? 0 : r.A.skip), ends: s.b ? [end(first, sub(s.b, s.A.q)), end(next, sub(s.Z.q, s.c))] : [{ spot: first }, { spot: next }] };
        for (const e of piece.ends) e.piece = piece;
        piece.t = Float64Array.from({ length: Math.max(0, Math.min(s.j, r.loop ? m : r.Z.skip) - piece.from + 1) }, (_, k) => (piece.from + k - s.i) / piece.n);
        if (last) join(c.pieces.at(-1).ends[1], piece.ends[0], 1);
        c.pieces.push(piece); last = next;
      }
      if (r.loop) join(c.pieces.at(-1).ends[1], c.pieces[from].ends[0], 1);
    }
    delete c.runs;
  }
  for (const pair of pairs) {
    const [a, b] = pair.map(({ c, d }) => (d > 0 ? c.pieces[0].ends[0] : c.pieces.at(-1).ends[1]));
    join(a, b, -pair[0].d * pair[1].d);
  }
  settle(chains, spots, sig, w, h, 6);
  if (match) settle(chains, spots, sig, w, h, 4, match);
  for (const c of chains) {
    c.start = (c.fixed ? c.ends[0] : c.pieces[0].ends[0].spot).p;
    c.segs = c.fixed ? c.ends.slice(1).map((s) => [...s.p]) : c.pieces.map((s) => { const P = control(s); return s.line ? [...P[3]] : [...P[1], ...P[2], ...P[3]]; });
  }
}

/* ---------- shapes ---------- */

function reversed(c) {
  const segs = [], pts = [c.start, ...c.segs.map((s) => s.slice(-2))];
  for (let i = c.segs.length - 1; i >= 0; i--) {
    const s = c.segs[i], e = pts[i];
    segs.push(s.length === 2 ? [e[0], e[1]] : [s[2], s[3], s[0], s[1], e[0], e[1]]);
  }
  return { start: pts.at(-1), segs };
}
function loopArea({ start, segs }) {
  let s = 0, p = start;
  const step = (q) => { s += p[0] * q[1] - q[0] * p[1]; p = q; };
  for (const g of segs) {
    if (g.length === 6) { const a = p; for (let k = 1; k < 8; k++) step(bez(a, [g[0], g[1]], [g[2], g[3]], [g[4], g[5]], k / 8)); }
    step(g.slice(-2));
  }
  step(start);
  return s / 2;
}

// Result: shapes back to front. loops[0] is the outline; later loops are holes.
// A hole with `solid` is fully covered by other shapes, so stacked output can skip it.
function assemble(chains, { w, h, lab, colors, first }) {
  const n = first.length, halves = Array.from({ length: n }, () => []), next = Array.from({ length: n }, () => new Set());
  for (const c of chains) {
    if (c.L >= 0 && c.R >= 0) { next[c.L].add(c.R); next[c.R].add(c.L); }
    if (c.L >= 0) halves[c.L].push({ path: c, a: c.a, b: c.b, closed: c.closed, other: c.R });
    if (c.R >= 0) halves[c.R].push({ path: reversed(c), a: c.b, b: c.a, closed: c.closed, other: c.L });
  }
  const isClear = (c) => colors[lab[first[c]]][3] === 0;
  const covered = (self, start) => {
    const seen = new Set([self, start]), st = [start];
    while (st.length) { const c = st.pop(); if (isClear(c)) return false; for (const k of next[c]) if (!seen.has(k)) { seen.add(k); st.push(k); } }
    return true;
  };
  const shapes = [];
  let nodes = 0;
  for (let c = 0; c < n; c++) {
    if (isClear(c)) continue;
    const loops = [], from = new Map(halves[c].filter((k) => !k.closed).map((k) => [k.a, k]));
    for (const k of halves[c]) if (k.closed) loops.push({ start: k.path.start, segs: k.path.segs, other: k.other });
    for (const [, k0] of from) {
      if (k0.used) continue;
      const loop = { start: k0.path.start, segs: [], other: k0.other };
      for (let k = k0; k && !k.used; k = from.get(k.b)) { k.used = true; for (const s of k.path.segs) loop.segs.push(s); }
      loops.push(loop);
    }
    for (const l of loops) { l.area = Math.abs(loopArea(l)); nodes += l.segs.length; }
    loops.sort((a, b) => b.area - a.area);
    if (!loops.length || loops[0].area < 1e-3) continue;
    const color = colors[lab[first[c]]].slice(0, 3);
    shapes.push({
      color, area: loops[0].area,
      loops: loops.map((l, i) => ({ start: l.start, segs: l.segs, solid: i > 0 && l.other >= 0 && covered(c, l.other) })),
    });
  }
  shapes.sort((a, b) => b.area - a.area);
  return { w, h, shapes, nodes };
}
