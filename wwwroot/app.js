import { Editor, ink, pathOf } from './edit.js';
import { defaults, fill, zap } from './engine.js';
import { FORMATS, layers, svgPath } from './export.js';
import { bounds, mapLoops, move, SHAPES, scale, times } from './geometry.js';
import { ai, isConfigured, safeAIErrorDetail, thumbnailForAI } from './ai.js';
import { browserFonts, canvasBlob, downloadBlob, makeCanvas, renderText } from './canvas.js';
import { readPSD } from './psd.js';
import { play, setSounds, sounds } from './sound.js';
import { receive, refuse } from './upload.js';
import { $, ask, button, check, fieldInput, h, icon, iconButton, lang, menu, section, seg, select, setLang, store, t } from './ui.js';
import { parseManifest, shouldRollbackUpdate, useInstaller } from './update.js';

const hex = (c) => '#' + c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('');
const count = (n, k) => (lang === 'ar' ? `${t(k)}: ${n}` : `${n} ${n === 1 ? t(k).slice(0, -1) : t(k)}`);
const unhex = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));

/* ---------- engine worker ---------- */

class Engine {
  #n = 0; #job = null; #w = null;
  call(cmd, args, onStage) {
    this.cancel();
    if (!this.#w) {
      this.#w = new Worker('worker.js', { type: 'module' });
      this.#w.onmessage = ({ data }) => {
        const j = this.#job;
        if (!j || data.id !== j.id) return;
        if (data.stage) return j.onStage?.(data.stage, data.part);
        this.#job = null;
        data.error ? j.no(new Error(data.error)) : j.ok(data.result);
      };
      this.#w.onerror = (e) => { const j = this.#job; this.#job = null; j?.no(new Error(e.message)); };
    }
    return new Promise((ok, no) => {
      this.#job = { id: ++this.#n, ok, no, onStage };
      const transfer = [], payload = copyForTransfer(args, transfer);
      this.#w.postMessage({ id: this.#n, cmd, args: payload }, transfer);
    });
  }
  cancel() {
    if (!this.#job) return;
    this.#w.terminate(); this.#w = null;
    const j = this.#job; this.#job = null;
    j.no(new DOMException('cancelled', 'AbortError'));
  }
}
function copyForTransfer(value, transfer) {
  if (value instanceof ArrayBuffer) { const copy = value.slice(0); transfer.push(copy); return copy; }
  if (ArrayBuffer.isView(value)) {
    const copy = new value.constructor(value);
    transfer.push(copy.buffer);
    return copy;
  }
  if (Array.isArray(value)) return value.map((part) => copyForTransfer(part, transfer));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyForTransfer(part, transfer)]));
  return value;
}
const engine = new Engine();
const cancelled = (e) => e?.name === 'AbortError';
const STAGE = { palette: 'sPalette', segments: 'sSegments', refine: 'sRefine', paths: 'sPaths', curves: 'sCurves' };
const aiSettings = () => ({ provider: store.get('aiProvider', 'gemini'), apiKey: store.get('aiKey', ''), endpoint: store.get('aiEndpoint', '') });
const traceCache = new WeakMap();
let aiController = null, aiCleanupText = '', aiPromptText = '', aiBusy = false;

/* ---------- state ---------- */

const S = {
  img: null, // { name, w, h, px, canvas }
  info: null, o: null, seg: null, segCanvas: null, vec: null, home: false, saved: null, // the objects as last saved
  mode: store.get('mode', 'auto'), layer: 'vector', held: null, paths: false, split: 0.5,
  z: 1, x: 0, y: 0, editing: false, tool: 'pan', color: 0, base: null, undo: [], redo: [], edited: false,
  swatch: -1, sample: null, stale: false, auto: true, need: null, dir: null, load: 0,
  tab: 'trace', grid: store.get('grid', true), theme: store.get('theme', 'dark'), size: store.get('size', 1.3), quiet: false, space: false, layTop: 0, segRevision: 0,
};
const X = { format: 'svg', mode: 'stacked', stroke: true, dxf: 'splines', scale: 1, ...store.get('export', {}) };
// The gap-closing outline grows with the image, or it would vanish when a large one is scaled to fit.
const exportOpts = (vec) => ({ mode: X.mode, stroke: X.stroke ? +(0.3 * Math.max(1, Math.max(vec.w, vec.h) / 1000)).toFixed(2) : 0, dxf: X.dxf === 'splines' ? 'splines' : 'lines', dxfDetail: +X.dxf || 8 });
const E = new Editor(S, { changed: () => render(!S.quiet), redraw: () => draw(), askText: (p) => openText(p) });
// What is saved: the engine's result, or the drawing once it was edited by hand.
const out = () => (E.edited ? { w: S.vec.w, h: S.vec.h, objects: E.objects } : S.vec);
const unsaved = () => (E.edited || S.edited) && S.saved !== E.objects;
const ALL = [...Object.keys(FORMATS), 'png', 'jpg'];
const optionsFor = (info) => ({
  type: info.type, quality: info.quality, colorMode: 'flex', nColors: info.suggested, palette: null,
  alpha: 'keep', background: [255, 255, 255], removeBg: 'none', precise: store.get('precise', true), ...defaults(info.type, info.quality),
});

let toastTimer;
function toast(msg) {
  const e = $('toast');
  e.textContent = msg; e.hidden = false;
  e.hidePopover(); e.showPopover(); // above an open window
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (e.hidden = true), 6000);
}
function aiFailureToast(error) {
  const detail = safeAIErrorDetail(error, aiSettings().apiKey);
  toast(detail ? `${t('aiFallback')} (${detail})` : t('aiFallback'));
}
// How far the row on the start screen is at the start and the end of each stage.
const REACH = { loading: [0.02, 0.05], analyzing: [0.05, 0.12], sPalette: [0.12, 0.2], sSegments: [0.2, 0.4], sRefine: [0.4, 0.75], sPaths: [0.75, 0.85], sCurves: [0.85, 0.99], updating: [0.2, 0.99] };
let row = null; // the picture being opened from the start screen
function busy(key, part) {
  if (row && !row.done) { if (key) { const [a, b] = REACH[key]; row.step(t(key), a + (b - a) * (part || 0)); } else { row.remove(); row = null; } }
  $('busy').hidden = !key; $('state').className = key ? 'working' : ''; $('stateText').textContent = t(key ? 'working' : 'ready'); if (key) $('busyText').textContent = t(key) + (part === undefined ? '' : ` ${Math.round(part * 100)}%`);
}
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { if (!cancelled(e)) { console.error(e); toast(t('failed') + e.message); } } };

/* ---------- loading ---------- */

const token = document.querySelector('meta[name=token]').content;
const hasWindowsHost = token !== '__TOKEN__';
const hasAndroidHost = typeof window.VectorAiNative?.checkUpdate === 'function';
const hasNativeUpdater = hasWindowsHost || hasAndroidHost;
async function api(path, body, method = body ? 'POST' : 'GET') {
  if (!hasWindowsHost) throw new Error('This feature is only available in the Windows desktop host.');
  const r = await fetch('/api/' + path, { method, headers: { 'X-Token': token }, body });
  if (!r.ok) throw new Error((await r.text()) || r.status);
  return r;
}

async function bitmap(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  const image = new Image(), url = URL.createObjectURL(file);
  try { image.src = url; await image.decode(); return image; }
  finally { URL.revokeObjectURL(url); }
}

async function decode(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  let src;
  if (ext === 'psd') {
    const data = readPSD(await file.arrayBuffer());
    src = makeCanvas(data.width, data.height);
    src.getContext('2d').putImageData(data, 0, 0);
  } else if (ext === 'svg') {
    src = new Image();
    const url = URL.createObjectURL(file);
    try { src.src = url; await src.decode(); } finally { URL.revokeObjectURL(url); }
  } else {
    try { src = await bitmap(file); }
    catch (e) {
      if (!hasWindowsHost) throw e;
      src = await bitmap(await (await api('decode', file)).blob());
    }
  }
  let w = src.width, hh = src.height;
  if (!w || !hh) throw new Error(file.name);
  const MAX = 16e6, k = Math.min(1, Math.sqrt(MAX / (w * hh)));
  w = Math.max(1, Math.floor(w * k)); hh = Math.max(1, Math.floor(hh * k));
  const canvas = makeCanvas(w, hh), g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, w, hh);
  src.close?.();
  return { name: file.name.replace(/\.[^.]+$/, '') || 'image', w, h: hh, px: g.getImageData(0, 0, w, hh).data, canvas, shrunk: k < 1 };
}

function setImage(img) {
  clearTimeout(timer); // it would run on the new image
  aiCleanupText = '';
  E.clear();
  Object.assign(S, { img, o: null, info: null, seg: null, vec: null, segCanvas: null, undo: [], redo: [], edited: false, editing: false, tool: 'pan', swatch: -1, stale: false, layer: 'bitmap', home: !!row, fresh: !!row, saved: null, tab: 'trace' });
  render(); fit();
}
function home(on) { S.home = on; if (on) $('toast').hidden = true; render(); if (!on && S.fresh) { S.fresh = false; resize(); fit(); } $(on ? 'btnOpen2' : 'view').focus(); }

async function load(file) {
  if (unsaved() && !(await ask(t('loseEdits'), t('discard')))) return;
  const id = ++S.load;
  aiController?.abort();
  engine.cancel();
  row?.remove();
  row = $('empty').hidden ? null : receive(file);
  busy('loading');
  let img;
  try { img = await decode(file); }
  catch (e) { if (id === S.load) { const start = !!row; busy(null); (start ? refuse : toast)(t('badImage') + file.name); } console.error(e); return; }
  if (id !== S.load) return;
  if (img.shrunk) toast(`${t('shrunk')}${img.w} × ${img.h}`);
  setImage(img);
  row?.show(img.canvas);
  try {
    busy('analyzing');
    S.info = await engine.call('analyze', [img.px, img.w, img.h]);
    S.o = optionsFor(S.info);
    S.layer = 'vector';
    render(); resize(); fit();
    await process('segment');
    if (id === S.load && S.vec && !S.stale) {
      play('done');
      if (store.get('aiAutoTune', false)) void runAITuning(id, '', true);
    }
  } catch (e) { if (!cancelled(e)) { busy(null); toast(t('failed') + e.message); } }
}

/* ---------- processing ---------- */

async function process(from) {
  const { img, o } = S;
  if (!img || !o) return;
  if (S.need === 'segment') from = 'segment'; // an interrupted segmentation still has to run
  S.need = from;
  S.stale = true;
  const stage = (s, part) => busy(STAGE[s], part);
  try {
    if (from === 'segment' || !S.seg) {
      const seg = await engine.call('segment', [img.px, img.w, img.h, o], stage);
      if (S.edited) { pushUndo(); toast(t('editsKept')); }
      S.edited = false;
      setSeg(seg);
      S.base = { lab: seg.lab.slice(), colors: seg.colors.map((c) => c.slice()) };
      S.need = 'trace';
    }
    const key = JSON.stringify([S.segRevision, o.alpha, o.background, o.aa, o.type, o.smooth, o.nodes, o.corners]);
    let cache = traceCache.get(S.seg);
    if (!cache) { cache = new Map(); traceCache.set(S.seg, cache); }
    if (cache.has(key)) S.vec = structuredClone(cache.get(key));
    else {
      S.vec = await engine.call('trace', [img.px, S.seg, o], stage);
      cache.set(key, structuredClone(S.vec));
      if (cache.size > 2) cache.delete(cache.keys().next().value);
    }
    S.need = null; S.stale = false;
    if (E.load(S.vec, exportOpts(S.vec))) toast(t('docKept'));
    if (row && !row.done) { const mine = row; mine.finish(() => { if (row === mine) row = null; if (S.home) home(false); }); }
    busy(null); render();
  } catch (e) {
    if (cancelled(e)) return;
    busy(null); toast(t('failed') + e.message); render();
  }
}
let timer;
function changed(from) {
  aiController?.abort();
  if (S.need !== 'segment') S.need = from;
  S.stale = true;
  clearTimeout(timer);
  engine.cancel();
  if (S.auto) { busy('updating'); timer = setTimeout(() => process(from), 120); }
  else busy(null);
  render(false);
}

function setSeg(seg) {
  S.segRevision++;
  S.seg = seg;
  const { w, h: hh, lab, colors } = seg, im = new ImageData(w, hh), u = new Uint32Array(im.data.buffer);
  const pal = Uint32Array.from(colors, (c) => ((c[3] << 24) | (c[2] << 16) | (c[1] << 8) | c[0]) >>> 0);
  for (let i = 0; i < lab.length; i++) u[i] = pal[lab[i]];
  S.segCanvas = makeCanvas(w, hh);
  S.segCanvas.getContext('2d').putImageData(im, 0, 0);
  if (S.color >= colors.length) S.color = 0;
}

function currentTuning() {
  const maxNoise = Math.min(5000, Math.ceil(S.img.w * S.img.h * 0.0001));
  return {
    colors: S.o.colorMode === 'fixed' ? S.o.palette.length : S.info.suggested,
    smoothing: S.o.smooth, corners: S.o.corners,
    noise: maxNoise ? Math.min(100, Math.round((S.o.minPixels / maxNoise) * 100)) : 0,
  };
}
function applyAITuning(tuning) {
  let colors = tuning.colors;
  while (colors > 2 && !S.info.palettes[colors]) colors--;
  const palette = S.info.palettes[colors];
  if (palette) Object.assign(S.o, { colorMode: 'fixed', nColors: colors, palette: palette.map((color) => color.slice()) });
  const maxNoise = Math.min(5000, Math.ceil(S.img.w * S.img.h * 0.0001));
  Object.assign(S.o, {
    smooth: tuning.smoothing, corners: tuning.corners,
    minPixels: Math.round((tuning.noise / 100) * maxNoise),
  });
  S.swatch = -1;
  changed('segment');
  render();
}
async function runAITuning(imageId = S.load, prompt = '', silentMissingKey = false) {
  if (!S.img || !S.o) return false;
  if (!isConfigured(aiSettings())) { if (!silentMissingKey) toast(t('aiNoKey')); return false; }
  aiController?.abort();
  const controller = new AbortController();
  aiController = controller;
  aiBusy = true;
  if ($('settingsWin').open) renderSettings();
  try {
    const thumbnail = await thumbnailForAI(S.img.canvas);
    const tuning = prompt
      ? await ai.promptToEdit(aiSettings(), prompt, currentTuning(), thumbnail, controller.signal)
      : await ai.autoTune(aiSettings(), thumbnail, currentTuning(), controller.signal);
    if (controller.signal.aborted || imageId !== S.load || !S.o) return false;
    applyAITuning(tuning);
    toast(t('aiTuned'));
    return true;
  } catch (error) {
    if (!controller.signal.aborted) {
      console.info('AI tracing suggestion unavailable:', error.message);
      aiFailureToast(error);
    }
    return false;
  } finally {
    if (aiController === controller) {
      aiController = null; aiBusy = false;
      if ($('settingsWin').open) renderSettings();
    }
  }
}
async function suggestAICleanup() {
  if (!S.vec) { toast(t('aiNoImage')); return; }
  if (!isConfigured(aiSettings())) { toast(t('aiNoKey')); return; }
  aiController?.abort();
  const controller = new AbortController();
  aiController = controller;
  aiBusy = true;
  if ($('settingsWin').open) renderSettings();
  try {
    const rows = E.objects.slice(0, 80).map((o) => ({
      id: String(o.id), name: o.name || o.text?.s || `${t('shape')} ${o.id}`,
      color: o.color ? hex(o.color) : '',
    }));
    const result = await ai.suggestCleanup(aiSettings(), rows, controller.signal);
    if (controller.signal.aborted) return;
    aiCleanupText = JSON.stringify(result, null, 2);
    renderSettings();
  } catch (error) {
    if (!controller.signal.aborted) { console.info('AI cleanup suggestion unavailable:', error.message); aiFailureToast(error); }
  } finally {
    if (aiController === controller) {
      aiController = null; aiBusy = false;
      if ($('settingsWin').open) renderSettings();
    }
  }
}

/* ---------- canvas ---------- */

const cv = $('view'), g = cv.getContext('2d');
let dpr = 1, queued = false, checker;
function resize() {
  dpr = devicePixelRatio;
  const r = $('stage').getBoundingClientRect();
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  draw();
}
function draw() { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; paint(); }); } }
const currentLayer = () => S.held || S.layer;

const OVER = '#ff6a3d'; // everything drawn on top of the picture
const sheet = makeCanvas(1, 1);
let sheetKey = [];
// The drawing itself is kept as a bitmap, so handles and selection frames move smoothly over thousands of shapes.
function drawing(world) {
  const { w, h: hh } = S.img, gap = exportOpts(S.vec).stroke, moved = E.tool === 'node' ? E.draft : null;
  const key = [E.objects, E.live, moved, S.z, S.x, S.y, cv.width, cv.height, dpr, gap];
  if (key.some((v, i) => v !== sheetKey[i])) {
    sheetKey = key;
    sheet.width = cv.width; sheet.height = cv.height;
    const q = sheet.getContext('2d');
    q.setTransform(S.z * dpr, 0, 0, S.z * dpr, S.x * dpr, S.y * dpr);
    q.beginPath(); q.rect(0, 0, w, hh); q.clip(); q.lineJoin = 'round';
    for (const o of E.objects) {
      if (o.hidden) continue;
      const mine = !o.locked && E.sel.has(o.id), live = mine && E.live, p = pathOf(mine && moved ? moved : o.loops), own = o.line && o.width;
      if (live) { q.save(); q.transform(...live); }
      const seam = !own && gap && o.color && o.traced && o.opacity === 1, k = live ? Math.sqrt(Math.abs(live[0] * live[3] - live[1] * live[2])) || 1 : 1;
      ink(q, p, { color: o.color, line: own ? o.line : seam ? o.color : null, width: (own ? o.width : Math.max(gap, 0.8 / S.z / dpr)) / k, opacity: o.opacity });
      if (live) q.restore();
    }
  }
  g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(sheet, 0, 0); world();
}

function paint() {
  const W = cv.width / dpr, H = cv.height / dpr;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, cv.width, cv.height);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (S.grid) {
    const z = S.img && !S.home ? S.z : 1, step = z * 2 ** Math.ceil(Math.log2(32 / z)), from = (v) => ((v % step) + step) % step;
    g.beginPath(); g.lineWidth = 1; g.strokeStyle = S.theme === 'dark' ? '#ffffff12' : '#00000012';
    for (let x = from(S.img && !S.home ? S.x : 0); x < W; x += step) { g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, H); }
    for (let y = from(S.img && !S.home ? S.y : 0); y < H; y += step) { g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); }
    g.stroke();
  }
  if (!S.img || S.home) return;
  const { w, h: hh } = S.img;
  const world = () => g.setTransform(S.z * dpr, 0, 0, S.z * dpr, S.x * dpr, S.y * dpr);
  if (!checker) {
    const c = makeCanvas(16, 16), k = c.getContext('2d');
    k.fillStyle = '#fff'; k.fillRect(0, 0, 16, 16); k.fillStyle = '#e4e4e6'; k.fillRect(0, 0, 8, 8); k.fillRect(8, 8, 8, 8);
    checker = g.createPattern(c, 'repeat');
  }
  g.fillStyle = checker;
  g.fillRect(S.x, S.y, w * S.z, hh * S.z);
  const raster = (c) => { world(); g.imageSmoothingEnabled = S.z < 1; g.drawImage(c, 0, 0, w, hh); };
  const layer = currentLayer();
  if (layer === 'segments') raster(S.segCanvas || S.img.canvas);
  else if (layer === 'bitmap' || !S.vec) raster(S.img.canvas);
  else drawing(world);
  if (layer === 'compare') {
    const sx = W * S.split;
    g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.beginPath(); g.rect(0, 0, sx, H); g.clip();
    g.fillStyle = checker; g.fillRect(S.x, S.y, w * S.z, hh * S.z);
    raster(S.img.canvas); g.restore();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = OVER; g.fillRect(sx - 1, 0, 2, H);
    g.beginPath(); g.arc(sx, H / 2, 11, 0, 7); g.fill();
    g.fillStyle = '#1b0d07'; g.beginPath(); g.moveTo(sx - 7, H / 2); g.lineTo(sx - 2, H / 2 - 4); g.lineTo(sx - 2, H / 2 + 4); g.moveTo(sx + 7, H / 2); g.lineTo(sx + 2, H / 2 - 4); g.lineTo(sx + 2, H / 2 + 4); g.fill();
  }
  if (S.paths && S.vec) {
    world();
    g.strokeStyle = OVER; g.lineWidth = 1.2 / S.z;
    const shown = E.objects.filter((o) => !o.hidden);
    for (const o of shown) g.stroke(pathOf(o.loops));
    if (S.z >= 2.5) {
      const r = 2.5 / S.z, x0 = -S.x / S.z, y0 = -S.y / S.z, x1 = x0 + W / S.z, y1 = y0 + H / S.z;
      g.fillStyle = '#fff'; g.lineWidth = 1 / S.z; g.beginPath();
      for (const s of shown) for (const l of s.loops) for (const q of l.segs) {
        const [x, y] = q.slice(-2);
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) g.rect(x - r, y - r, 2 * r, 2 * r);
      }
      g.fill(); g.stroke();
    }
  }
  if (canDraw()) E.paint(g, world, OVER);
  $('zoomText').textContent = Math.round(S.z * 100) + '%';
}
function fit() {
  if (!S.img) return;
  const W = cv.width / dpr, H = cv.height / dpr;
  S.z = Math.min(16, Math.max(0.05, Math.min((W - 60) / S.img.w, (H - 60) / S.img.h)));
  S.x = (W - S.img.w * S.z) / 2; S.y = (H - S.img.h * S.z) / 2;
  draw();
}
function zoomTo(z, cx = cv.width / dpr / 2, cy = cv.height / dpr / 2) {
  z = Math.min(64, Math.max(0.05, z));
  S.x = cx - ((cx - S.x) * z) / S.z; S.y = cy - ((cy - S.y) * z) / S.z; S.z = z;
  draw();
}

/* ---------- pointer tools ---------- */

const canDraw = () => !!S.vec && !S.home && !S.editing && S.swatch < 0 && currentLayer() === 'vector'; // the vector tools are in charge of the canvas
const at = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left - S.x) / S.z, (e.clientY - r.top - S.y) / S.z]; };

const pixelAt = (e) => {
  const r = cv.getBoundingClientRect(), x = Math.floor((e.clientX - r.left - S.x) / S.z), y = Math.floor((e.clientY - r.top - S.y) / S.z);
  return S.img && x >= 0 && y >= 0 && x < S.img.w && y < S.img.h ? [x, y] : null;
};
// The segments can be finer than the image: the label cell under the pointer.
const cellAt = (e) => {
  const r = cv.getBoundingClientRect(), kx = S.seg.w / S.img.w, ky = S.seg.h / S.img.h;
  return Math.floor(((e.clientY - r.top - S.y) / S.z) * ky) * S.seg.w + Math.floor(((e.clientX - r.left - S.x) / S.z) * kx);
};
const nearSplit = (e) => currentLayer() === 'compare' && Math.abs(e.clientX - cv.getBoundingClientRect().left - cv.clientWidth * S.split) < 14;

const snapshot = () => ({ lab: S.seg.lab.slice(), colors: S.seg.colors.map((c) => c.slice()) });
function pushUndo(snap = snapshot()) { 
  S.undo.push(snap); S.redo = [];
  const most = Math.min(20, Math.max(1, Math.floor(300e6 / snap.lab.byteLength))); // about 300 MB of history
  while (S.undo.length > most) S.undo.shift();
}
function restore(snap) { setSeg({ ...S.seg, ...snap }); S.edited = true; changed('trace'); render(); }
function undo() { if (S.undo.length) { S.redo.push(snapshot()); restore(S.undo.pop()); } }
function redo() { if (S.redo.length) { S.undo.push(snapshot()); restore(S.redo.pop()); } }
function revert() { if (S.base) { pushUndo(); restore({ lab: S.base.lab.slice(), colors: S.base.colors.map((c) => c.slice()) }); S.edited = false; } }
function setTool(k) { S.tool = S.tool === k ? 'pan' : k; render(); }

function pencil([x0, y0], [x1, y1]) {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1), k = S.segCanvas.getContext('2d'), c = S.seg.colors[S.color], kx = S.seg.w / S.img.w, ky = S.seg.h / S.img.h;
  k.fillStyle = hex(c);
  for (let i = 0; i <= n; i++) {
    const x = Math.round(x0 + ((x1 - x0) * i) / n), y = Math.round(y0 + ((y1 - y0) * i) / n);
    const u0 = Math.floor(x * kx), v0 = Math.floor(y * ky), u1 = Math.max(u0 + 1, Math.floor((x + 1) * kx)), v1 = Math.max(v0 + 1, Math.floor((y + 1) * ky));
    for (let v = v0; v < v1; v++) S.seg.lab.fill(S.color, v * S.seg.w + u0, v * S.seg.w + u1);
    k[c[3] ? 'fillRect' : 'clearRect'](u0, v0, u1 - u0, v1 - v0);
  }
  draw();
}

let drag = null;
cv.onpointerdown = (e) => {
  if (!S.img || S.home || e.button > 1) return;
  cv.setPointerCapture(e.pointerId);
  const p = pixelAt(e), i = p && p[1] * S.img.w + p[0];
  if (e.button === 1 || S.space) { drag = { kind: 'pan', x: e.clientX - S.x, y: e.clientY - S.y }; return; }
  if (nearSplit(e)) { drag = { kind: 'split' }; return; }
  if (canDraw() && E.tool !== 'hand') { drag = { kind: 'edit' }; E.down(at(e), e); return; }
  if (e.button === 0 && p && S.swatch >= 0 && S.o?.colorMode === 'fixed') {
    const c = [...S.img.px.slice(i * 4, i * 4 + 3)];
    S.sample = e.ctrlKey && S.sample ? { n: S.sample.n + 1, s: S.sample.s.map((v, k) => v + c[k]) } : { n: 1, s: c };
    S.o.palette[S.swatch] = S.sample.s.map((v) => Math.round(v / S.sample.n));
    changed('segment'); render();
    return;
  }
  if (e.button === 0 && p && S.editing && S.seg && S.tool !== 'pan') {
    const cell = cellAt(e);
    if (S.tool === 'pick') { S.color = S.seg.lab[cell]; S.tool = S.lastTool || 'pencil'; render(); return; }
    const before = snapshot();
    if (S.tool === 'pencil') { pencil(p, p); drag = { kind: 'pencil', p, before }; return; }
    if (S.tool === 'zap' && !zap(S.seg, S.img.px, cell)) { restoreQuiet(before); toast(t('zapNone')); return; }
    if (S.tool === 'fill') { if (S.seg.lab[cell] === S.color) return; fill(S.seg, cell, S.color); }
    commitEdit(before);
    return;
  }
  drag = { kind: 'pan', x: e.clientX - S.x, y: e.clientY - S.y };
};
function restoreQuiet(snap) { S.seg.lab = snap.lab; S.seg.colors = snap.colors; }
function commitEdit(before) { pushUndo(before); S.edited = true; setSeg(S.seg); changed('trace'); render(); }
cv.onpointermove = (e) => {
  const picking = S.swatch >= 0 && S.o?.colorMode === 'fixed';
  if (!S.img || S.home) { cv.style.cursor = ''; return; }
  const vector = canDraw() && E.tool !== 'hand' && !S.space && drag?.kind !== 'pan';
  cv.style.cursor = nearSplit(e) ? 'ew-resize' : vector ? E.cursor(at(e)) : picking || (S.editing && S.tool !== 'pan') ? 'crosshair' : drag?.kind === 'pan' ? 'grabbing' : 'grab';
  if (vector) { E.drag(at(e), e); return; }
  if (!drag) return;
  if (drag.kind === 'pan') { S.x = e.clientX - drag.x; S.y = e.clientY - drag.y; draw(); }
  else if (drag.kind === 'split') { S.split = Math.min(1, Math.max(0, (e.clientX - cv.getBoundingClientRect().left) / cv.clientWidth)); draw(); }
  else if (drag.kind === 'pencil') { const p = pixelAt(e); if (p) { pencil(drag.p, p); drag.p = p; } }
};
cv.onpointerup = cv.onpointercancel = () => { const d = drag; drag = null;
  if (d?.kind === 'pencil') commitEdit(d.before);
  if (d?.kind === 'edit') { if (S.tab === 'trace' && E.sel.size) S.tab = 'transform'; E.up(); if (E.sel.size && S.tab === 'trace') S.tab = 'transform'; render(); }
};
cv.ondblclick = (e) => {
  if (!canDraw()) return;
  const o = E.tool === 'select' && E.hit(at(e));
  if (o?.text && !o.locked) openText(null, o); else if (o && !o.locked) { E.select([o.id]); setVectorTool('node'); } else E.double(at(e));
};
cv.oncontextmenu = (e) => {
  e.preventDefault();
  if (!canDraw()) return;
  const o = E.hit(at(e));
  if (!E.sel.has(o?.id)) E.select(o ? [o.id] : []);
  menu({ x: e.clientX, y: e.clientY }, o ? [
    o.text ? { icon: 'text', label: t('editText'), run: () => openText(null, o), off: o.locked } : { icon: 'node', label: t('editPath'), run: () => setVectorTool('node'), off: o.locked },
    { icon: 'same', label: t('sameColor'), run: selectSame, off: !o.color }, '-',
    ...ORDER.map(([k, i, hint]) => ({ icon: i, label: t(i), hint, run: () => E.order(k) })), '-',
    { icon: o.locked ? 'unlock' : 'lock', label: t(o.locked ? 'unlock' : 'lock'), run: () => E.patch(o.id, { locked: !o.locked }) },
    { icon: 'copy', label: t('copy'), hint: 'Ctrl+D', run: () => E.duplicate(), off: !E.movable.length }, { icon: 'trash', label: t('trash'), hint: 'Delete', run: remove, off: !E.movable.length },
  ] : [{ icon: 'select', label: t('selectAll'), hint: 'Ctrl+A', run: selectAll }, { icon: 'fit', label: t('fitAll'), hint: 'Ctrl+0', run: fit }]);
};
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!S.img || S.home) return;
  const r = cv.getBoundingClientRect();
  zoomTo(S.z * 2 ** (-e.deltaY / 400), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

/* ---------- export ---------- */

const bitmapSize = (vec) => {
  const k = Math.min(+X.scale, Math.sqrt(2e8 / (vec.w * vec.h))); // browser canvas limit
  return { k, w: Math.round(vec.w * k), h: Math.round(vec.h * k) };
};
const sizeNote = (vec, format) => {
  const b = bitmapSize(vec);
  return FORMATS[format] || b.k >= X.scale ? '' : ` (${t('reduced')}${b.w} × ${b.h})`;
};
async function build(vec, format) {
  if (FORMATS[format]) return new Blob([FORMATS[format].write(vec, exportOpts(vec))], { type: FORMATS[format].mime });
  const { k, w, h: hh } = bitmapSize(vec), c = makeCanvas(w, hh), q = c.getContext('2d'), o = exportOpts(vec);
  if (format === 'jpg') { q.fillStyle = '#fff'; q.fillRect(0, 0, c.width, c.height); }
  q.scale(k, k); q.lineJoin = 'round';
  for (const s of layers(vec, o)) ink(q, new Path2D(svgPath(s.loops)), s);
  return canvasBlob(c, { type: format === 'png' ? 'image/png' : 'image/jpeg', quality: 0.95 });
}
async function write(handle, blob) { const s = await handle.createWritable(); await s.write(blob); await s.close(); }
// Never overwrites: picks "name (1).svg" when the name is taken.
async function writeNew(dir, name, ext, blob) {
  if (dir.download) {
    let n = 0, full;
    do { full = `${name}${n ? ` (${n})` : ''}.${ext}`; n++; } while (dir.names.has(full));
    dir.names.add(full);
    downloadBlob(blob, full);
    return full;
  }
  for (let n = 0; ; n++) {
    const full = `${name}${n ? ` (${n})` : ''}.${ext}`;
    try { await dir.getFileHandle(full); } catch (e) {
      if (e.name === 'TypeMismatchError') continue;
      if (e.name !== 'NotFoundError') throw e;
      await write(await dir.getFileHandle(full, { create: true }), blob);
      return full;
    }
  }
}
const pickDir = () => typeof showDirectoryPicker === 'function'
  ? showDirectoryPicker({ id: 'export', mode: 'readwrite' })
  : Promise.resolve({ name: t('downloads'), download: true, names: new Set() });
const saveAs = guard(async () => {
  if (!S.vec) return;
  const mime = FORMATS[X.format]?.mime || (X.format === 'png' ? 'image/png' : 'image/jpeg');
  if (typeof showSaveFilePicker !== 'function') {
    const now = E.objects;
    downloadBlob(await build(out(), X.format), `${S.img.name}.${X.format}`);
    S.saved = now;
    toast(t('saved') + `${t('downloads')}/${S.img.name}.${X.format}` + sizeNote(S.vec, X.format));
    return;
  }
  const handle = await showSaveFilePicker({ id: 'save', suggestedName: `${S.img.name}.${X.format}`, types: [{ description: X.format.toUpperCase(), accept: { [mime]: ['.' + X.format] } }] });
  const now = E.objects;
  await write(handle, await build(out(), X.format));
  S.saved = now;
  toast(t('saved') + handle.name + sizeNote(S.vec, X.format));
});
const quickSave = guard(async () => {
  S.dir ||= await pickDir();
  const now = E.objects, name = await writeNew(S.dir, S.img.name, X.format, await build(out(), X.format));
  S.saved = now;
  toast(`${t('saved')}${S.dir.name}/${name}${sizeNote(S.vec, X.format)}`);
});
const openIn = guard(async () => {
  const name = `${S.img.name}.${X.format}`, blob = await build(out(), X.format);
  if (hasWindowsHost) await api('open?name=' + encodeURIComponent(name), blob);
  else downloadBlob(blob, name);
  const note = sizeNote(S.vec, X.format); if (note) toast(note);
});

/* ---------- panel ---------- */

const slider = (key, from, max = 100) => {
  const out = h('output', {}, String(S.o[key]));
  return h('label', { class: 'slide' }, h('span', {}, t(key)), out,
    h('input', { type: 'range', min: 0, max, 'data-k': key, value: S.o[key], style: `--at:${(S.o[key] / max) * 100}%`, oninput: (e) => { out.textContent = S.o[key] = +e.target.value; e.target.style.setProperty('--at', `${(e.target.value / max) * 100}%`); changed(from); } }));
};
const TYPE_ART = {
  aa: '<path d="M6 38C8 20 20 8 38 6v32z" fill="#e29a55"/>',
  alias: '<path d="M6 38V26h6v-6h6v-6h8V8h12v30z" fill="#e29a55"/>',
  photo: '<rect y="26" width="44" height="18" fill="#567a5e"/><path d="M0 30 14 16l9 9 7-6 14 13v6H0z" fill="#3c5a52"/><circle cx="33" cy="11" r="5" fill="#f0b04a"/>',
};
function setType(type, quality) { Object.assign(S.o, { type, quality }, defaults(type, quality)); changed('segment'); render(); }
function setColors(colorMode, n) {
  S.swatch = -1; S.o.colorMode = colorMode;
  if (colorMode === 'fixed') { let k = Math.min(24, Math.max(1, n)); while (k > 1 && !S.info.palettes[k]) k--; S.o.nColors = k; S.o.palette = S.info.palettes[k]?.map((c) => c.slice()) || [[0, 0, 0]]; }
  else S.o.palette = null;
  changed('segment'); render();
}
const setAlpha = guard(async (patch) => {
  Object.assign(S.o, patch);
  S.need = 'segment'; S.stale = true;
  if (S.info.hasAlpha) { // the colors to choose from depend on the background
    const img = S.img, info = await engine.call('analyze', [img.px, img.w, img.h, S.o]);
    if (img === S.img) { S.info.palettes = info.palettes; if (S.o.colorMode === 'fixed') setColors('fixed', S.o.nColors); }
  }
  changed('segment'); render();
});

function colorSection() {
  const { o, info } = S, two = o.colorMode === 'fixed' && o.palette.length === 2;
  const kids = [seg('colorMode', [['flex', 'flex'], ['fixed', 'fixed'], ['two', 'two']], two ? 'two' : o.colorMode, (v) => setColors(v === 'flex' ? 'flex' : 'fixed', v === 'two' ? 2 : Math.max(3, info.suggested)))];
  if (o.colorMode === 'flex') {
    kids.push(h('p', { class: 'hint' }, t('flexHint')));
    if (S.mode === 'advanced' && o.type !== 'photo') kids.push(h('span', {}, t('sensitivity')), seg('sensitivity', [[0, 'low'], [1, 'medium'], [2, 'high']], o.sensitivity, (v) => { o.sensitivity = v; changed('segment'); render(); }));
  } else {
    const edit = (fn) => { fn(); o.nColors = o.palette.length; S.sample = null; changed('segment'); render(); };
    kids.push(h('p', { class: 'hint' }, t('palHint')),
      h('div', { class: 'swatches' }, ...o.palette.map((c, i) => button('sw' + i, '', () => { S.swatch = S.swatch === i ? -1 : i; S.sample = null; render(); }, { style: `background:${hex(c)}`, 'aria-label': hex(c), title: hex(c), 'aria-pressed': String(i === S.swatch) }))),
      h('div', { class: 'row' },
        button('add', t('addColor'), () => edit(() => { S.swatch = o.palette.push([128, 128, 128]) - 1; }), { disabled: o.palette.length >= 24 }),
        button('del', t('delColor'), () => edit(() => { o.palette.splice(S.swatch, 1); S.swatch = -1; }), { disabled: S.swatch < 0 || o.palette.length < 2 }),
        S.swatch >= 0 ? h('input', { type: 'color', 'aria-label': t('editColor'), title: t('editColor'), value: hex(o.palette[S.swatch]), onchange: (e) => edit(() => { o.palette[S.swatch] = unhex(e.target.value); }) }) : null),
      h('span', {}, t('quick')),
      h('div', { class: 'quick' }, ...info.palettes.map((p, n) => p && n > 1 ? button('q' + n, '', () => setColors('fixed', n), { 'aria-pressed': String(JSON.stringify(p) === JSON.stringify(o.palette)) }) : null).filter(Boolean).map((b) => {
        const n = +b.dataset.k.slice(1);
        b.append(h('span', { class: 'n' }, String(n)), h('i', {}, ...info.palettes[n].map((c) => h('u', { style: `background:${hex(c)}` }))), n === info.suggested ? h('em', {}, t('recommended')) : '');
        return b;
      })));
  }
  return section('colors', ...kids);
}

function traceTab() {
  const { o, mode } = S, list = [];
  if (o.type !== 'alias') list.push(section('accuracy', seg('precise', [[false, 'fast'], [true, 'best']], o.precise, (v) => { o.precise = v; store.set('precise', v); changed('segment'); render(); }), h('p', { class: 'hint' }, t('accuracyHint'))));
  if (mode === 'auto') {
    list.push(section('detected', h('p', {}, `${t(o.type)} · ${t(o.quality)} · ${o.colorMode === 'flex' ? t('flex') : count(o.palette.length, 'colorsN')}`), h('p', { class: 'hint' }, t('autoHint')),
      button('redetect', t('redetect'), () => { S.o = optionsFor(S.info); S.swatch = -1; changed('segment'); render(); })));
  } else {
    list.push(section('type', h('div', { class: 'types' }, ...['aa', 'alias', 'photo'].map((k) => button('type:' + k, '', () => setType(k, o.quality), { 'aria-pressed': String(k === o.type) })).map((b, i) => {
      const k = ['aa', 'alias', 'photo'][i];
      b.innerHTML = `<svg viewBox="0 0 44 44" aria-hidden="true">${TYPE_ART[k]}</svg>`;
      b.append(h('span', {}, h('b', {}, t(k)), h('small', {}, t(k + 'T'))));
      return b;
    }))));
    list.push(section(o.type === 'photo' ? 'detail' : 'quality', seg('quality', [['high', 'high'], ['medium', 'medium'], ['low', 'low']], o.quality, (q) => setType(o.type, q)), o.type === 'photo' ? null : h('p', { class: 'hint' }, t('qualityHint'))));
    list.push(colorSection());
    const isWhite = o.background.every((v) => v === 255);
    list.push(section('alpha',
      S.info.hasAlpha ? seg('alpha', [['keep', 'keep'], ['white', 'white'], ['custom', 'custom']], o.alpha === 'keep' ? 'keep' : isWhite ? 'white' : 'custom',
        (v) => setAlpha(v === 'keep' ? { alpha: 'keep' } : { alpha: 'flat', background: v === 'white' ? [255, 255, 255] : isWhite ? [0, 0, 0] : o.background })) : null,
      S.info.hasAlpha && o.alpha === 'flat' && !isWhite ? h('input', { type: 'color', 'aria-label': t('custom'), value: hex(o.background), onchange: (e) => setAlpha({ background: unhex(e.target.value) }) }) : null,
      h('span', {}, t('removeBg')), seg('removeBg', [['none', 'none'], ['edge', 'edge'], ['all', 'all']], o.removeBg, (v) => { o.removeBg = v; changed('segment'); render(); })));
  }
  if (mode === 'advanced') {
    list.push(section('segTitle', slider('complexity', 'segment'),
      h('label', { class: 'field' }, t('minPixels'), h('input', { type: 'number', min: 0, max: 100000, 'data-k': 'minPixels', value: o.minPixels, onchange: (e) => { o.minPixels = Math.max(0, +e.target.value || 0); changed('segment'); } })),
      o.type === 'photo' ? null : check('aaEngine', o.aa, (v) => { o.aa = v; changed('segment'); }),
      o.colorMode === 'flex' ? check('cluster', o.cluster, (v) => { o.cluster = v; changed('segment'); }) : null));
    list.push(section('smoothTitle', slider('smooth', 'trace'), slider('nodes', 'trace'), check('corners', o.corners, (v) => { o.corners = v; changed('trace'); })));
  }
  if (mode !== 'auto' || !S.auto) list.push(h('section', {}, check('autoUpdate', S.auto, (v) => { S.auto = v; if (v && S.stale) process(S.need || 'trace'); render(); }),
    S.auto ? null : button('update', t('update'), () => process(S.need || 'trace'), { id: 'btnUpdate', disabled: !S.stale })));
  list.push(section('editTitle', button('edit', t(S.editing ? 'editDone' : 'edit'), () => { S.editing = !S.editing; S.layer = S.editing ? 'segments' : 'vector'; S.tool = S.editing ? 'zap' : 'pan'; S.swatch = -1; render(); }, { disabled: !S.seg })));
  if (mode === 'advanced') list.push(profileSection());
  return list;
}
const dxfChoices = () => [['splines', t('splines')], [4, t('linesFew')], [8, t('linesMid')], [24, t('linesFine')]];
function dragOut(e) {
  if (!FORMATS[X.format]) { e.preventDefault(); toast(t('failed') + X.format.toUpperCase()); return; }
  const { mime, write: make } = FORMATS[X.format], url = URL.createObjectURL(new Blob([make(out(), exportOpts(S.vec))], { type: mime }));
  e.dataTransfer.setData('DownloadURL', `${mime}:${S.img.name}.${X.format}:${url}`);
  e.dataTransfer.effectAllowed = 'copy';
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function profileSection() {
  const list = store.get('profiles', []), save = () => { store.set('profiles', list); render(); };
  const name = h('input', { type: 'text', 'data-k': 'profileName', placeholder: t('profileName'), 'aria-label': t('profileName'), style: 'flex:1;min-width:0' });
  return section('profiles', list.length ? null : h('p', { class: 'hint' }, t('noProfiles')),
    ...list.map((p, i) => h('div', { class: 'profile' },
      button('p' + i, p.name, () => { S.o = { ...S.o, ...structuredClone(p.o) }; S.swatch = -1; changed('segment'); render(); }),
      button('pr' + i, t('rename'), () => { if (name.value.trim()) { p.name = name.value.trim(); save(); } else name.focus(); }),
      button('pd' + i, t('del'), () => { list.splice(i, 1); save(); }))),
    h('div', { class: 'row' }, name, button('saveProfile', t('saveProfile'), () => { if (!name.value.trim()) return name.focus(); list.push({ name: name.value.trim(), o: S.o }); save(); })));
}

/* ---------- vector tools ---------- */

const TOOLS = [['select', 'V'], ['hand', 'H'], ['pen', 'P'], ['shape', 'S'], ['text', 'T'], ['node', 'A']];
const ORDER = [['front', 'front', 'Ctrl+Shift+]'], ['up', 'up', 'Ctrl+]'], ['down', 'lower', 'Ctrl+['], ['back', 'back', 'Ctrl+Shift+[']];
function setVectorTool(k) { Object.assign(S, { editing: false, layer: 'vector', swatch: -1, tool: 'pan' }); E.setTool(k); }
function remove() { if (E.movable.length) E.remove(); else if (E.sel.size) toast(t('isLocked')); }
const selectAll = () => E.select(E.objects.filter((o) => !o.locked && !o.hidden).map((o) => o.id));
function selectSame() { const c = E.chosen[0]?.color; if (c) E.select(E.objects.filter((o) => !o.hidden && o.color && hex(o.color) === hex(c)).map((o) => o.id)); }
const boolean = guard(async (kind) => { if (!E.combine(kind)) toast(t('nothingLeft')); });
const quiet = (fn) => { S.quiet = true; try { fn(); } finally { S.quiet = false; } }; // the control being dragged must not be rebuilt

let editing = null, fonts = null;
const openText = guard(async (p, o) => {
  editing = { p, id: o?.id, was: o?.text };
  if (!fonts) {
    fonts = browserFonts(store.get('textStyle', { font: '' }).font);
    if (hasWindowsHost) {
      try { fonts = await (await api('fonts')).json(); if (!fonts.length) fonts = browserFonts(); }
      catch (e) { console.info('Using browser fonts:', e.message); }
    }
    $('txFont').replaceChildren(...fonts.map((f) => h('option', { value: f, style: `font-family:"${f.replace(/["\\]/g, '')}"` }, f)));
  }
  const like = o?.text || { s: '', bold: false, ...store.get('textStyle', { font: 'Segoe UI' }) };
  $('txWords').value = like.s; $('txBold').checked = like.bold; $('txFont').value = like.font;
  if ($('txFont').selectedIndex < 0) $('txFont').selectedIndex = 0;
  editing.size = like.m ? 100 * Math.sqrt(Math.abs(like.m[0] * like.m[3] - like.m[1] * like.m[2])) : Math.max(S.img.w, S.img.h) / 8;
  $('txSize').value = +editing.size.toFixed(1);
  textLook(); $('textWin').showModal(); $('txWords').focus();
});
function textLook() { Object.assign($('txWords').style, { fontFamily: `"${$('txFont').value}", "Segoe UI"`, fontWeight: $('txBold').checked ? 700 : 400 }); }
async function browserTextLoops(text, font, bold, transform) {
  const raster = renderText(text, font, bold), px = raster.pixels;
  const info = await engine.call('analyze', [px, raster.width, raster.height]), o = optionsFor(info);
  const seg = await engine.call('segment', [px, raster.width, raster.height, o]);
  const vec = await engine.call('trace', [px, seg, o]);
  const loops = vec.shapes
    .filter((shape) => shape.color && shape.color[0] < 100 && shape.color[1] < 100 && shape.color[2] < 100)
    .flatMap((shape) => shape.loops);
  if (!loops.length) return [];
  const normalize = times(move(-raster.pad / raster.factor, -raster.pad / raster.factor), scale(1 / raster.factor, 1 / raster.factor));
  return mapLoops(loops, times(transform, normalize));
}
$('txFont').onchange = $('txBold').onchange = textLook;
$('txCancel').onclick = () => $('textWin').close();
$('textForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const s = $('txWords').value.trim(), font = $('txFont').value, bold = $('txBold').checked, size = +$('txSize').value, { p, id, was, size: old } = editing;
  if (!s) return $('txWords').focus();
  $('txOk').disabled = true;
  try {
    const m = was ? times(was.m, scale(size / old, size / old)) : times(move(p[0], p[1] - size * 0.6), scale(size / 100, size / 100));
    let loops, mapped = false;
    if (hasWindowsHost) {
      try { loops = await (await api('text', JSON.stringify({ s, font, bold }))).json(); }
      catch (e) { console.info('Using browser text outlines:', e.message); }
    }
    if (!loops) { loops = await browserTextLoops(s, font, bold, m); mapped = true; }
    if (!loops.length) return toast(t('noText'));
    const made = { loops: mapped ? loops : mapLoops(loops, m), text: { s, font, bold, m } };
    store.set('textStyle', { font, bold });
    $('textWin').close();
    if (E.objects.some((o) => o.id === id)) E.patch(id, made); else { E.tool = 'select'; S.tab = 'transform'; E.add(made); }
  } finally { $('txOk').disabled = false; }
});

/* ---------- side panel ---------- */

const num = (key, label, value, set, extra = {}) => h('label', { class: 'num' }, h('span', {}, label), h('input', { type: 'number', step: 'any', dir: 'ltr', 'data-k': key, value: +value.toFixed(2), onchange: (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) set(v); render(); }, ...extra }));
const tip = (key, name, run, extra) => iconButton(key, name, extra?.tip || name, run, { ...extra, tip: undefined });

function transformTab() {
  const f = E.frame, one = E.chosen[0];
  if (!f) return [section('position', h('p', { class: 'hint' }, t(E.sel.size ? 'isLocked' : 'pickFirst'))), lookSection()];
  return [section('position',
    h('div', { class: 'place', dir: 'ltr' }, num('x', 'X', f[0], (x) => E.place({ x })), num('y', 'Y', f[1], (y) => E.place({ y })), num('w', 'W', f[2] - f[0], (w) => E.place({ w })), num('h', 'H', f[3] - f[1], (hh) => E.place({ h: hh })),
      iconButton('link', 'link', 'link', () => { E.link = !E.link; render(); }, { class: 'ib boxed', 'aria-pressed': String(E.link) })),
    h('div', { class: 'row', dir: 'ltr' }, num('rot', icon('turn'), one.rot, (v) => E.turn(v - one.rot), { 'aria-label': t('rotation'), title: t('rotation') }), h('span', {}, '°'), h('span', { class: 'grow' }),
      tip('left', 'left', () => E.turn(-90), { tip: 'turnLeft' }), tip('right', 'turn', () => E.turn(90), { tip: 'turnRight' }), tip('flipX', 'flipX', () => E.flip(-1, 1)), tip('flipY', 'flipY', () => E.flip(1, -1)), tip('center', 'center', () => E.center()))),
  arrangeSection(), lookSection()];
}
const arrangeSection = () => section('arrange', h('div', { class: 'row', dir: 'ltr' }, ...ORDER.map(([k, i, hint]) => iconButton('o:' + k, i, i, () => E.order(k), { title: `${t(i)} (${hint})`, disabled: !E.sel.size })), h('span', { class: 'grow' }),
  iconButton('copy', 'copy', 'copy', () => E.duplicate(), { title: `${t('copy')} (Ctrl+D)`, disabled: !E.movable.length }), iconButton('trash', 'trash', 'trash', remove, { title: `${t('trash')} (Delete)`, disabled: !E.movable.length })));

const well = (key, label, color, pick, none, noneTip) => {
  const name = h('span', { dir: 'ltr', class: 'grow' }, color ? hex(color).toUpperCase() : t('noneColor'));
  return h('div', { class: 'prop' }, h('span', {}, t(label)), h('div', { class: 'well' },
    h('input', { type: 'color', 'data-k': key, class: color ? '' : 'empty', 'aria-label': t(label), value: color ? hex(color) : '#7f7f7e', oninput: (e) => { name.textContent = e.target.value.toUpperCase(); e.target.className = ''; quiet(() => pick(unhex(e.target.value))); }, onchange: () => render() }),
    name, none ? iconButton(key + ':none', 'none', noneTip, none, { 'aria-pressed': String(!color) }) : null));
};
function lookSection() {
  const o = E.chosen[0] || E.ink, first = Math.max(1, Math.round(Math.max(S.vec?.w || 0, S.vec?.h || 0) / 200)), pct = Math.round(o.opacity * 100);
  const out = h('output', { dir: 'ltr' }, pct + '%');
  return section('look', E.sel.size ? null : h('p', { class: 'hint' }, t('forNew')),
    well('fillColor', 'fillColor', o.color, (color) => E.style({ color }, 'fill'), () => E.style({ color: null }), 'noFill'),
    well('strokeColor', 'strokeColor', o.width ? o.line : null, (line) => E.style({ line, width: o.width || first }, 'line'), () => E.style({ line: null }), 'noStroke'),
    h('div', { class: 'prop' }, h('span', {}, t('strokeWidth')), h('input', { type: 'number', min: 0, step: 'any', dir: 'ltr', 'data-k': 'strokeWidth', 'aria-label': t('strokeWidth'), value: o.line ? +(+o.width).toFixed(2) : 0, onchange: (e) => { const width = Math.max(0, +e.target.value || 0); E.style({ width, line: o.line || (width ? [0, 0, 0] : null) }); } })),
    h('label', { class: 'slide' }, h('span', {}, t('opacity')), out, h('input', { type: 'range', min: 0, max: 100, 'data-k': 'opacity', value: pct, style: `--at:${pct}%`, oninput: (e) => { out.textContent = e.target.value + '%'; e.target.style.setProperty('--at', e.target.value + '%'); quiet(() => E.style({ opacity: +e.target.value / 100 }, 'opacity')); }, onchange: () => render() })),
    E.chosen[0]?.color ? button('same', [icon('same'), t('sameColor')], selectSame) : null,
    E.chosen.length === 1 && o.text ? button('editText', [icon('text'), t('editText')], () => openText(null, o), { disabled: o.locked }) : null);
}
function lookTab() {
  const by = new Map();
  for (const o of E.objects) if (o.color) { const k = hex(o.color); by.has(k) ? by.get(k).push(o.id) : by.set(k, [o.id]); }
  const rows = [...by].sort((a, b) => b[1].length - a[1].length).slice(0, 60);
  return [lookSection(), section('drawingColors', h('p', { class: 'hint' }, t('recolorHint')), h('div', { class: 'inks', dir: 'ltr' }, ...rows.map(([k, ids]) => h('label', { title: `${k.toUpperCase()} · ${ids.length}` },
    h('input', { type: 'color', 'data-k': 'ink' + k, 'aria-label': `${k} ${ids.length}`, value: k, oninput: (e) => quiet(() => E.recolor(new Set(ids), unhex(e.target.value))), onchange: () => render() }), h('small', {}, String(ids.length))))))];
}

const ROW = 38;
let anchor = 0, seen = null;
function objectsTab() {
  if (!E.objects.length) return [h('p', { class: 'hint' }, t('noObjects'))];
  const list = h('div', { id: 'objects', role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': t('objects'), tabindex: 0, 'data-k': 'objects', onscroll: (e) => { S.layTop = e.target.scrollTop; fillRows(); }, onkeydown: (e) => {
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (d) { e.preventDefault(); e.stopPropagation(); pickRow(Math.max(0, Math.min(E.objects.length - 1, anchor + d)), {}); }
  } }, h('div', { style: `height:${E.objects.length * ROW}px` }));
  return [list, arrangeSection()];
}
const objectAt = (row) => E.objects[E.objects.length - 1 - row]; // the topmost shape comes first
function pickRow(row, e) {
  const id = objectAt(row).id;
  if (e.shiftKey) { const [a, b] = [Math.min(anchor, row), Math.max(anchor, row)]; E.select(Array.from({ length: b - a + 1 }, (_, i) => objectAt(a + i).id)); return; }
  anchor = row;
  E.select(e.ctrlKey ? (E.sel.has(id) ? [...E.sel].filter((k) => k !== id) : [...E.sel, id]) : [id]);
}
function fillRows() { // only the rows in view exist, a photo can have thousands of shapes
  const list = $('objects');
  if (!list) return;
  const from = Math.max(0, Math.floor(list.scrollTop / ROW) - 3), to = Math.min(E.objects.length, from + Math.ceil(list.clientHeight / ROW) + 7);
  list.firstChild.replaceChildren(...Array.from({ length: to - from }, (_, i) => {
    const row = from + i, o = objectAt(row), [x0, y0, x1, y1] = bounds(o.loops), pad = Math.max(x1 - x0, y1 - y0, 1) * 0.06, art = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS(art.namespaceURI, 'path');
    art.setAttribute('viewBox', [x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad].join(' '));
    p.setAttribute('d', svgPath(o.loops)); p.setAttribute('fill', o.color ? hex(o.color) : 'none'); p.setAttribute('fill-rule', 'evenodd');
    if (!o.color) { p.setAttribute('stroke', o.line ? hex(o.line) : '#888'); p.setAttribute('stroke-width', pad); }
    art.append(p);
    return h('div', { class: 'layer' + (o.hidden ? ' off' : ''), role: 'option', 'aria-selected': String(E.sel.has(o.id)), style: `top:${row * ROW}px`, onclick: (e) => pickRow(row, e) },
      h('span', { class: 'thumb' }, art), h('span', { class: 'name', dir: 'auto' }, o.text?.s || `${t('shape')} ${o.id}`),
      iconButton('eye' + o.id, o.hidden ? 'hidden' : 'eye', o.hidden ? 'show' : 'hide', (e) => { e.stopPropagation(); E.patch(o.id, { hidden: !o.hidden }); }, { 'aria-pressed': String(!!o.hidden) }),
      iconButton('lock' + o.id, o.locked ? 'lock' : 'unlock', o.locked ? 'unlock' : 'lock', (e) => { e.stopPropagation(); E.patch(o.id, { locked: !o.locked }); }, { 'aria-pressed': String(!!o.locked) }));
  }));
}
function showRows() {
  const list = $('objects');
  if (!list) return;
  if (seen !== E.sel && E.sel.size) { // a shape picked on the canvas scrolls into view
    const row = E.objects.length - 1 - E.objects.findIndex((o) => E.sel.has(o.id));
    if (E.sel.size === 1) anchor = row;
    if ((row + 1) * ROW > S.layTop + list.clientHeight || row * ROW < S.layTop) S.layTop = Math.max(0, row * ROW - list.clientHeight / 2);
  }
  seen = E.sel;
  list.scrollTop = S.layTop; fillRows();
}

/* ---------- windows ---------- */

function setExport(k, v) { X[k] = v; store.set('export', X); if (k === 'mode' && S.vec && !E.edited) E.load(S.vec, exportOpts(S.vec)); render(); }
function renderExport() {
  const ready = { disabled: !S.vec }, flat = ['eps', 'dxf', 'emf'].includes(X.format) && E.objects.some((o) => o.opacity < 1);
  $('exportBox').replaceChildren(
    h('div', { class: 'formats', role: 'group', 'aria-label': t('format'), dir: 'ltr' }, ...ALL.map((f) => button('f:' + f, f.toUpperCase(), () => setExport('format', f), { 'aria-pressed': String(f === X.format) }))),
    select('shapeMode', ['stacked', 'cutout', 'grouped'].map((v) => [v, t(v)]), X.mode, (v) => setExport('mode', v), E.edited), E.edited ? h('p', { class: 'hint' }, t('modeLocked')) : '',
    X.format === 'dxf' ? select('dxfMode', dxfChoices(), X.dxf, (v) => setExport('dxf', v)) : '',
    FORMATS[X.format] ? '' : select('scale', [1, 2, 4, 8].map((v) => [v, `${v}×  ${S.vec ? `(${Math.round(S.vec.w * v)} × ${Math.round(S.vec.h * v)})` : ''}`]), X.scale, (v) => setExport('scale', +v)),
    check('stroke', X.stroke, (v) => setExport('stroke', v)), flat ? h('p', { class: 'hint' }, t('noOpacity')) : '',
    FORMATS[X.format] ? h('div', { class: 'drag', draggable: 'true', ondragstart: dragOut }, icon('export'), t('drag')) : '',
    h('div', { class: 'row' }, button('openIn', t('openIn'), openIn, ready), h('span', { class: 'grow' }), button('quick', t('quickSave'), quickSave, ready), button('save', t('saveAs'), saveAs, { class: 'primary', ...ready })));
}
const KEYS = [['selectTip2', 'V'], ['hand', 'H'], ['pen', 'P'], ['shape', 'S'], ['text', 'T'], ['node', 'A'], ['holdOriginal', 'B'], ['undo', 'Ctrl+Z'], ['redo', 'Ctrl+Y'], ['copy', 'Ctrl+D'], ['selectAll', 'Ctrl+A'], ['up', 'Ctrl+]'], ['lower', 'Ctrl+['], ['nudge', '← ↑ ↓ →'], ['open', 'Ctrl+O'], ['save', 'Ctrl+S'], ['export', 'Ctrl+E'], ['fitAll', 'Ctrl+0']];
function renderSettings() {
  const config = aiSettings(), provider = config.provider === 'openai' ? 'openai' : 'gemini';
  const shortcutList = h('dl', {}, ...KEYS.map(([k, v]) => h('div', {},
    h('dt', {}, t(k === 'selectTip2' ? 'select' : k)),
    h('dd', { dir: 'ltr' }, h('kbd', {}, v)))));
  const children = [
    h('div', { class: 'prop' }, h('span', {}, t('language')), seg('lang', [['ar', 'ar'], ['en', 'en']], lang, (v) => { setLang(v); applyLang(); })),
    h('div', { class: 'prop' }, h('span', {}, t('appearance')), seg('theme', [['dark', 'dark'], ['light', 'light']], S.theme, setTheme)),
    h('div', { class: 'prop wide' }, h('span', {}, t('uiSize')), seg('size', [[1, 'sizeS'], [1.15, 'sizeM'], [1.3, 'sizeL'], [1.5, 'sizeXL']], S.size, (v) => { S.size = v; store.set('size', v); setSize(); renderSettings(); resize(); if (S.img) fit(); })),
    check('showGrid', S.grid, setGrid),
    check('sounds', sounds, setSounds),
    check('updates', store.get('updates', true), setUpdates), h('p', { class: 'hint' }, t('updatesText')),
    hasNativeUpdater ? button('resetBundled', t('resetBundled'), guard(resetBundle)) : null,
    h('h3', {}, t('aiSettings')),
    select('provider', [['gemini', 'gemini'], ['openai', 'openAiCompat']], provider, (value) => { store.set('aiProvider', value); renderSettings(); }),
    fieldInput('apiKey', 'aiKey', { type: 'password', dir: 'ltr', value: config.apiKey, autocomplete: 'off', spellcheck: 'false', onchange: (e) => { store.set('aiKey', e.target.value.trim()); } }),
    provider === 'openai' ? fieldInput('apiEndpoint', 'aiEndpoint', { type: 'url', dir: 'ltr', value: config.endpoint || 'https://api.openai.com/v1/chat/completions', autocomplete: 'off', onchange: (e) => store.set('aiEndpoint', e.target.value.trim()) }) : null,
    h('p', { class: 'hint' }, t('apiKeyHint')),
    check('autoTuneAI', store.get('aiAutoTune', false), (value) => { store.set('aiAutoTune', value); if (value && S.img) void runAITuning(); }),
    aiBusy ? h('p', { class: 'hint', role: 'status' }, t('aiBusy')) : null,
    button('autoTuneNow', t('autoTuneNow'), () => runAITuning(), { disabled: !S.img }),
    button('aiCleanup', t('aiCleanup'), suggestAICleanup, { disabled: !S.vec }),
    aiCleanupText ? h('pre', { id: 'aiCleanupOutput', dir: 'ltr', 'aria-live': 'polite' }, aiCleanupText) : null,
    fieldInput('aiPrompt', 'aiPrompt', { type: 'text', dir: 'auto', value: aiPromptText, placeholder: t('aiPromptPlaceholder'), maxlength: 500, oninput: (e) => { aiPromptText = e.target.value; document.querySelector('[data-k="applyPrompt"]').disabled = !S.img || !aiPromptText.trim(); } }),
    h('p', { class: 'hint' }, t('aiPromptHint')),
    button('applyPrompt', t('applyPrompt'), () => runAITuning(S.load, aiPromptText), { disabled: !S.img || !aiPromptText.trim() }),
    h('h3', {}, t('shortcuts')), shortcutList,
  ];
  $('settingsBox').replaceChildren(...children.filter((child) => child !== null && child !== undefined));
}
function setUpdates(v) { store.set('updates', v); $('newVersion').hidden = true; checkVersion(); }
let currentUpdate = null;
async function releaseInfo() {
  if (hasWindowsHost) return api('update/check').then((r) => r.json());
  if (hasAndroidHost) {
    const info = JSON.parse(window.VectorAiNative.checkUpdate());
    if (info.error) throw new Error(info.error);
    return info;
  }
  const response = await fetch('https://api.github.com/repos/Gainopia/vector-ai/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store', credentials: 'omit',
    referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
  const release = await response.json();
  return { version: String(release.tag_name || '').replace(/^v/, ''), requiresInstaller: true, notes: release.body || '' };
}
function showUpdate(info, manifest) {
  currentUpdate = { ...info, manifest };
  const canApply = !useInstaller(manifest, hasNativeUpdater);
  $('newNumber').textContent = info.version;
  $('newVersionText').textContent = t(canApply ? 'newVersionText' : 'installerRequired');
  $('updateNotes').textContent = String(info.notes || '').slice(0, 500);
  $('updateNotes').hidden = !$('updateNotes').textContent;
  $('btnApplyUpdate').hidden = !canApply;
  $('btnGet').classList.toggle('primary', !canApply);
  $('newVersion').hidden = false;
}
async function resetBundle() {
  if (!(await ask(t('resetBundledConfirm'), t('resetBundled')))) return;
  if (hasWindowsHost) await api('update/reset', null, 'POST');
  else resetAndroidBundle();
  await reloadBundle();
}
function resetAndroidBundle() {
  const result = JSON.parse(window.VectorAiNative.resetToBundled());
  if (!result.ok) throw new Error(result.error || 'Could not reset the web bundle.');
}
async function clearBundleCaches() {
  if (!hasAndroidHost || !('caches' in window)) return;
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key.startsWith('vector-ai-core-')).map((key) => caches.delete(key)));
}
async function reloadBundle() {
  await clearBundleCaches();
  location.reload();
}
async function rollbackAfterFailedUpdate() {
  if (!shouldRollbackUpdate(true, false)) return;
  if (hasWindowsHost) await api('update/reset', null, 'POST');
  else resetAndroidBundle();
}
async function applyUpdate() {
  if (!currentUpdate || useInstaller(currentUpdate.manifest, hasNativeUpdater)) return;
  if (unsaved()) {
    if (!(await ask(t('loseEdits'), t('discard')))) return;
    S.saved = E.objects; S.edited = false; E.edited = false;
  }
  $('btnApplyUpdate').disabled = true;
  try {
    if (hasWindowsHost) await api('update/install', null, 'POST');
    else {
      const result = JSON.parse(window.VectorAiNative.installUpdate());
      if (!result.ok) throw new Error(result.error || 'Update installation failed.');
    }
    await reloadBundle();
  } catch (error) {
    try { await rollbackAfterFailedUpdate(); } catch (rollbackError) { console.error('Could not restore the bundled UI:', rollbackError); }
    currentUpdate = { ...currentUpdate, manifest: null, requiresInstaller: true, installFailed: true };
    $('newVersionText').textContent = t('updateFailed');
    $('btnApplyUpdate').hidden = true;
    $('btnApplyUpdate').disabled = false;
    $('btnGet').classList.add('primary');
    toast(t('updateFailed'));
    console.error('Could not install web bundle:', error);
  }
}
// Requests public release metadata only. Without a connection no update notice is shown.
async function checkVersion() {
  const mine = document.querySelector('meta[name=version]').content, plain = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/;
  if (!store.get('updates', true) || !plain.test(mine)) return;
  try {
    const info = await releaseInfo();
    const version = String(info.version || '').replace(/^v/, '');
    if (!plain.test(version) || version === store.get('skipVersion', '') || version.localeCompare(mine, 'en', { numeric: true }) <= 0 || !store.get('updates', true)) return;
    let manifest = null;
    try { if (info.manifest) manifest = parseManifest(info.manifest); }
    catch (error) { console.info('Invalid update manifest; using installer:', error.message); }
    showUpdate({ ...info, version }, manifest);
  } catch (e) { console.info('No version check:', e.message); }
}
$('btnLater').onclick = () => { store.set('skipVersion', $('newNumber').textContent); $('newVersion').hidden = true; };
$('btnApplyUpdate').onclick = guard(applyUpdate);
$('btnGet').onclick = guard(() => hasWindowsHost
  ? api('download?name=' + lang)
  : window.open('https://github.com/Gainopia/vector-ai/releases/latest', '_blank', 'noopener'));
function setGrid(v) { S.grid = v; store.set('grid', v); render(); }
// The size of words and icons. A small window limits it, so nothing is pushed out.
function setSize() {
  const k = Math.max(1, Math.min(S.size, innerWidth / 760)), root = document.documentElement;
  root.style.setProperty('--ui', k);
  root.classList.toggle('narrow', innerWidth / k <= 1100); root.classList.toggle('slim', innerWidth / k <= 1000);
}
addEventListener('resize', setSize);
function setTheme(v) {
  S.theme = v; store.set('theme', v);
  document.documentElement.dataset.theme = v;
  document.querySelector('meta[name=theme-color]').content = v === 'dark' ? '#141218' : '#f7f2fa';
  $('btnTheme').replaceChildren(icon(v === 'dark' ? 'sun' : 'moon'));
  render();
}

/* ---------- render ---------- */

// Leaving a number field by pressing a button redraws the panel; wait, or the button is replaced under the pointer and the click is lost.
let pressed = false, waiting = null;
addEventListener('pointerdown', (e) => { pressed = !!e.target.closest?.('button'); }, true);
const letGo = (e) => (e.type !== 'blur' || e.target === window) && setTimeout(() => { pressed = false; if (waiting !== null) { const full = waiting; waiting = null; render(full); } });
for (const k of ['pointerup', 'pointercancel', 'blur']) addEventListener(k, letGo, true);

function render(full = true) {
  if (pressed) { waiting = waiting || full; draw(); return; }
  const key = document.activeElement?.dataset?.k, work = !!S.img && !S.home, vec = !!S.vec && work;
  $('fileName').textContent = S.img ? S.img.name : '';
  $('empty').hidden = work; $('btnBack').hidden = !S.img;
  $('btnHome').setAttribute('aria-current', String(!work));
  $('btnSave').disabled = $('btnExport').disabled = !S.vec;
  $('toolList').replaceChildren(...TOOLS.map(([k, letter]) => button('v:' + k, [icon(k === 'shape' ? E.shape : k), h('span', {}, t(k)), k === 'shape' ? icon('down') : ''],
    k === 'shape' ? (e) => menu(e.currentTarget, Object.keys(SHAPES).map((s) => ({ key: 's:' + s, icon: s, label: t(s), run: () => { E.shape = s; setVectorTool('shape'); } }))) : () => setVectorTool(k),
    { disabled: !vec, title: `${t(k)} (${letter})`, 'aria-label': t(k), 'aria-pressed': String(vec && canDraw() && E.tool === k), 'aria-haspopup': k === 'shape' && 'menu' })),
  button('boolean', [icon('union'), h('span', {}, t('boolean')), icon('down')], (e) => menu(e.currentTarget, [
    ...(E.movable.length < 2 ? [{ icon: 'about', label: t('needTwo'), off: true }, '-'] : []),
    ...['union', 'subtract', 'intersect', 'exclude'].map((k) => ({ key: 'b:' + k, icon: k, label: t(k), off: E.movable.length < 2, run: () => boolean(k) }))]), { disabled: !vec, title: t('boolean'), 'aria-label': t('boolean'), 'aria-haspopup': 'menu' }));
  $('btnUndo').disabled = !(work && (S.editing ? S.undo.length : E.canUndo || E.pen));
  $('btnRedo').disabled = !(work && (S.editing ? S.redo.length : E.canRedo));
  $('btnZoom').disabled = !work;
  $('btnCompare').disabled = !vec; $('btnCompare').setAttribute('aria-pressed', String(vec && currentLayer() === 'compare'));
  $('hint').textContent = vec && canDraw() ? t(E.tool + 'Tip') : '';
  $('layers').hidden = !work || !(S.vec || S.seg);
  $('layers').replaceChildren(...['bitmap', 'segments', 'vector'].map((k) => button('l:' + k, t(k), () => { S.layer = k; render(); }, { 'aria-pressed': String(currentLayer() === k) })));
  $('views').replaceChildren(iconButton('paths', 'node', 'paths', () => { S.paths = !S.paths; render(); }, { 'aria-pressed': String(S.paths), disabled: !vec }), iconButton('grid', 'grid', 'grid', () => setGrid(!S.grid), { 'aria-pressed': String(S.grid) }));
  $('tools').hidden = !(S.editing && S.seg && work);
  if (S.editing && S.seg) {
    const kbd = (k) => h('kbd', {}, k);
    const tool = (k, letter) => button('t:' + k, [t(k), kbd(letter)], () => { if (k === 'pick') { S.lastTool = S.tool === 'pick' ? S.lastTool : S.tool; S.tool = 'pick'; render(); } else setTool(k); }, { 'aria-pressed': String(S.tool === k) });
    const act = (k, letter, fn, off) => button('a:' + k, [t(k), letter ? kbd(letter) : ''], fn, { disabled: off });
    $('tools').replaceChildren(tool('pan', 'P'), tool('zap', 'Z'), tool('fill', 'F'), tool('pencil', 'D'), tool('pick', 'C'),
      h('input', { type: 'color', 'aria-label': t('editColor'), value: hex(S.seg.colors[S.color]), onchange: (e) => { S.color = S.seg.colors.push([...unhex(e.target.value), 255]) - 1; } }),
      act('undo', 'U', undo, !S.undo.length), act('redo', 'R', redo, !S.redo.length), act('revert', '', revert, !S.edited), button('a:done', t('done'), () => { S.editing = false; S.layer = 'vector'; S.tool = 'pan'; render(); }));
  }
  const n = S.vec ? [count(E.objects.length, 'shapes'), E.edited ? '' : count(S.vec.nodes, 'nodesN'), count(new Set(E.objects.map((o) => String(o.color))).size, 'colorsN')] : [];
  $('stats').textContent = S.img ? [`${S.img.w} × ${S.img.h}`, ...n, S.stale && !S.auto ? t('stale') : ''].filter(Boolean).join('  ·  ') : '';
  $('panel').hidden = !work || (!S.o && !S.info);
  $('panel').inert = !S.o; // its controls belong to the previous image until the new one is analyzed
  if (S.o && full) {
    if (!S.vec) S.tab = 'trace';
    const top = $('controls').scrollTop, typed = $('controls').querySelector('[data-k=profileName]')?.value, same = $('controls').dataset.tab === S.tab;
    $('tabs').replaceChildren(...[['trace', 'trace'], ['transform', 'transform'], ['look', 'look'], ['objects', 'layers']].map(([k, i]) => button('tab:' + k, [icon(i), h('span', {}, t(k))], () => { S.tab = k; seen = null; render(); }, { role: 'tab', 'aria-selected': String(k === S.tab), disabled: k !== 'trace' && !S.vec })));
    $('modes').hidden = S.tab !== 'trace';
    $('modes').replaceChildren(...['auto', 'basic', 'advanced'].map((m) => button('m:' + m, t(m), () => { S.mode = m; S.swatch = -1; store.set('mode', m); render(); }, { 'aria-pressed': String(m === S.mode) })));
    $('controls').dataset.tab = S.tab;
    $('controls').replaceChildren(...{ trace: traceTab, transform: transformTab, look: lookTab, objects: objectsTab }[S.tab]());
    const box = $('controls').querySelector('[data-k=profileName]');
    if (box && typed) box.value = typed;
    $('controls').scrollTop = same ? top : 0;
    showRows();
  } else if ($('btnUpdate')) $('btnUpdate').disabled = !S.stale;
  if ($('exportWin').open) renderExport();
  if ($('settingsWin').open) renderSettings();
  if (key && !document.activeElement?.dataset?.k) document.querySelector(`[data-k="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  draw();
}
function applyLang() {
  document.documentElement.lang = lang; document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-t]').forEach((e) => (e.textContent = t(e.dataset.t)));
  if (currentUpdate && !$('newVersion').hidden)
    $('newVersionText').textContent = t(currentUpdate.installFailed ? 'updateFailed' : useInstaller(currentUpdate.manifest, hasNativeUpdater) ? 'installerRequired' : 'newVersionText');
  document.querySelectorAll('[data-tip]').forEach((e) => { e.title = t(e.dataset.tip); e.setAttribute('aria-label', e.title); });
  document.querySelectorAll('[data-aria]').forEach((e) => { e.placeholder = t(e.dataset.aria); e.setAttribute('aria-label', e.placeholder); });
  $('btnLang').textContent = lang === 'ar' ? 'English' : 'العربية';
  if ($('busy').hidden) busy(null);
  render(); renderBatch();
}

/* ---------- batch ---------- */

const B = { files: [], dir: null, auto: true, running: false, stop: false, log: [], engine: new Engine() };
const logLine = (s) => { B.log.push(s); $('bLog').textContent = B.log.join('\n'); };
function renderBatch() {
  if (!B.dir && typeof showDirectoryPicker !== 'function') B.dir = { name: t('downloads'), download: true, names: new Set() };
  $('bList').replaceChildren(...B.files.map((f) => h('li', {}, h('span', { dir: 'auto' }, f.file.name), h('small', { class: f.state === 'error' ? 'err' : '' }, f.note || t(f.state)),
    button('', t('remove'), () => { B.files.splice(B.files.indexOf(f), 1); renderBatch(); }, { disabled: B.running }))));
  $('bDir').textContent = B.dir?.name || '';
  $('bFolder').hidden = typeof showDirectoryPicker !== 'function';
  $('bOpts').replaceChildren(
    select('bSettings', [['auto', t('bAuto')], ...(S.o ? [['current', t('bCurrent')]] : [])], B.auto || !S.o ? 'auto' : 'current', (v) => { B.auto = v === 'auto'; }),
    select('format', ALL.map((f) => [f, f.toUpperCase()]), X.format, (v) => { setExport('format', v); renderBatch(); }),
    select('shapeMode', ['stacked', 'cutout', 'grouped'].map((v) => [v, t(v)]), X.mode, (v) => setExport('mode', v)),
    X.format === 'dxf' ? select('dxfMode', dxfChoices(), X.dxf, (v) => setExport('dxf', v)) : check('stroke', X.stroke, (v) => setExport('stroke', v)));
  for (const id of ['bAdd', 'bClear', 'bFolder']) $(id).disabled = B.running;
  $('bOpts').querySelectorAll('select, input').forEach((e) => (e.disabled = B.running));
  $('bRun').textContent = t(B.running ? 'stop' : 'runBatch');
  $('bRun').disabled = B.stop || !B.running && (!B.files.length || !B.dir);
}
async function runBatch() {
  if (B.running) { B.stop = true; B.engine.cancel(); renderBatch(); return; }
  B.running = true; B.log = [];
  logLine(`${B.files.length} images -> ${B.dir.name} (${X.format.toUpperCase()})`);
  const shared = B.auto || !S.o ? null : structuredClone(S.o), format = X.format;
  for (const f of B.files) { f.state = 'waiting'; f.note = ''; }
  for (const f of B.files) {
    if (B.stop) break;
    f.state = 'working'; renderBatch();
    try {
      const at = performance.now(), img = await decode(f.file), args = [img.px, img.w, img.h];
      const o = shared || optionsFor(await B.engine.call('analyze', args));
      const seg2 = await B.engine.call('segment', [...args, o]);
      const vec = await B.engine.call('trace', [img.px, seg2, o]);
      const name = await writeNew(B.dir, img.name, format, await build(vec, format));
      f.state = 'done'; f.note = `${t('done')} · ${count(vec.shapes.length, 'shapes')}${sizeNote(vec, format)}`;
      logLine(`OK   ${f.file.name} -> ${name} | ${o.type}, ${o.quality}, ${vec.shapes.length} shapes, ${vec.nodes} nodes, ${((performance.now() - at) / 1000).toFixed(1)}s`);
    } catch (e) {
      f.state = cancelled(e) ? 'waiting' : 'error';
      logLine(`${cancelled(e) ? 'STOP' : 'FAIL'} ${f.file.name}: ${e.message}`);
    }
  }
  B.running = B.stop = false;
  renderBatch();
}

/* ---------- commands ---------- */

const IMAGE_TYPES = [{ description: 'Images', accept: { 'image/*': ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.avif', '.svg', '.tif', '.tiff', '.ico', '.psd', '.jxr', '.heic'] } }];
const pickFiles = async (multiple) => {
  if (typeof showOpenFilePicker === 'function') {
    try { return await Promise.all((await showOpenFilePicker({ id: 'open', multiple, types: IMAGE_TYPES })).map((x) => x.getFile())); }
    catch (e) {
      if (e.name === 'AbortError') return [];
      if (e.name !== 'NotSupportedError') throw e;
    }
  }
  const input = $('filePicker');
  input.multiple = multiple;
  input.value = '';
  return new Promise((resolve) => {
    const finish = (files) => { input.removeEventListener('change', changed); removeEventListener('focus', focused); resolve(files); };
    const changed = () => finish([...input.files]);
    const focused = () => setTimeout(() => { if (!input.files.length) finish([]); }, 250);
    input.addEventListener('change', changed, { once: true });
    addEventListener('focus', focused, { once: true });
    input.click();
  });
};
const open = guard(async () => { const [f] = await pickFiles(false); if (f) load(f); });
const paste = guard(async () => {
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find((x) => x.startsWith('image/'));
    if (type) return load(new File([await item.getType(type)], 'clipboard.png', { type }));
  }
  toast(t('noClip'));
});
$('btnOpen').onclick = $('btnOpen2').onclick = open;
$('btnHome').onclick = () => home(true);
$('btnBack').onclick = () => home(false);
$('btnStop').onclick = () => { S.load++; engine.cancel(); busy(null); if (!S.vec) S.img = S.o = S.info = S.seg = null; render(); }; // back to an empty start screen
$('btnSave').onclick = saveAs;
$('btnExport').onclick = () => { $('exportWin').showModal(); renderExport(); };
$('btnSettings').onclick = () => { $('settingsWin').showModal(); renderSettings(); };
$('btnAbout').onclick = () => $('aboutWin').showModal();
$('btnTheme').onclick = () => setTheme(S.theme === 'dark' ? 'light' : 'dark');
$('btnPaste').onclick = paste;
$('btnLang').onclick = () => { setLang(lang === 'ar' ? 'en' : 'ar'); applyLang(); };
$('btnCancel').onclick = () => { S.load++; engine.cancel(); busy(null); S.auto = false; render(); };
$('btnBatch').onclick = () => { renderBatch(); $('batch').showModal(); };
$('bClose').onclick = () => $('batch').close();
$('bAdd').onclick = guard(async () => { addBatch(await pickFiles(true)); });
$('bClear').onclick = () => { B.files = []; renderBatch(); };
$('bFolder').onclick = guard(async () => { B.dir = await pickDir(); renderBatch(); });
$('bRun').onclick = guard(runBatch);
const addBatch = (files) => { B.files.push(...files.map((file) => ({ file, state: 'waiting' }))); renderBatch(); };

const undoAny = () => { if (S.editing) undo(); else { E.undo(); render(); } }, redoAny = () => { if (S.editing) redo(); else E.redo(); };
$('btnUndo').onclick = undoAny;
$('btnRedo').onclick = redoAny;
$('btnZoom').onclick = (e) => menu(e.currentTarget, [{ icon: 'fit', label: t('fitAll'), hint: 'Ctrl+0', run: fit }, { icon: 'plus', label: t('zoomIn'), hint: 'Ctrl++', run: () => zoomTo(S.z * 1.25) }, { icon: 'minus', label: t('zoomOut'), hint: 'Ctrl+-', run: () => zoomTo(S.z / 1.25) }, '-',
  ...[0.5, 1, 2, 4, 8].map((z) => ({ icon: '', label: z * 100 + '%', on: Math.abs(S.z - z) < 0.005, run: () => zoomTo(z) }))]);
$('btnCompare').onclick = () => { S.editing = false; S.layer = S.layer === 'compare' ? 'vector' : 'compare'; render(); };
$('btnFull').onclick = guard(() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()));
addEventListener('fullscreenchange', () => $('btnFull').setAttribute('aria-pressed', String(!!document.fullscreenElement)));
addEventListener('beforeunload', (e) => { if (unsaved()) e.preventDefault(); });

addEventListener('paste', (e) => {
  const f = [...e.clipboardData.files].find((x) => x.type.startsWith('image/'));
  if (f && !document.querySelector('dialog[open]')) load(f);
});
addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) $('stage').classList.add('drop-here'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('stage').classList.remove('drop-here'); });
addEventListener('drop', (e) => {
  e.preventDefault(); $('stage').classList.remove('drop-here');
  const files = [...e.dataTransfer.files];
  if (!files.length) return;
  if ($('batch').open) { if (!B.running) addBatch(files); }
  else if (document.querySelector('dialog[open]')) return;
  else if (files.length > 1) { addBatch(files); $('batch').showModal(); }
  else load(files[0]);
});

// Physical key codes, so shortcuts also work with an Arabic keyboard layout.
const TOOL_KEYS = { KeyP: 'pan', KeyZ: 'zap', KeyF: 'fill', KeyD: 'pencil', KeyC: 'pick' };
addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || $('menu').matches(':popover-open') || e.altKey) return;
  const typing = e.target.matches('input[type=text], input[type=number], select, textarea'), vec = canDraw() && !typing, plain = !typing || e.target.type === 'number'; // a number is applied when the field is left, so undo belongs to the drawing
  if (e.ctrlKey) {
    const fn = { KeyO: open, KeyS: S.vec && saveAs, KeyE: S.vec && $('btnExport').onclick, KeyZ: plain && S.img && (e.shiftKey ? redoAny : undoAny), KeyY: plain && S.img && redoAny, Digit0: S.img && fit,
      Equal: S.img && (() => zoomTo(S.z * 1.25)), Minus: S.img && (() => zoomTo(S.z / 1.25)), KeyA: vec && selectAll, KeyD: vec && (() => E.duplicate()),
      BracketRight: vec && E.sel.size && (() => E.order(e.shiftKey ? 'front' : 'up')), BracketLeft: vec && E.sel.size && (() => E.order(e.shiftKey ? 'back' : 'down')) }[e.code];
    if (fn) { e.preventDefault(); fn(); }
    return;
  }
  if (e.key === 'Enter' && e.target.type === 'number') { cv.focus(); return; } // done typing: shortcuts work again
  if (typing || !S.img || S.home) return;
  if (e.code === 'Space' && !e.target.closest('button, summary, input')) { S.space = true; cv.style.cursor = 'grab'; e.preventDefault(); return; }
  if (e.code === 'KeyB' || (e.code === 'KeyV' && !canDraw())) { if (!e.repeat) { S.held = e.code === 'KeyB' ? 'bitmap' : 'vector'; render(false); } return; }
  if (S.editing) {
    if (TOOL_KEYS[e.code]) return document.querySelector(`[data-k="t:${TOOL_KEYS[e.code]}"]`).click();
    if (e.code === 'KeyU') return undo();
    if (e.code === 'KeyR') return redo();
  } else if (S.vec) {
    const k = TOOLS.find(([, letter]) => e.code === 'Key' + letter)?.[0], step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (k) return setVectorTool(k);
    if (vec) {
      if (e.key === 'Enter' && E.pen) return E.closePen();
      if (e.key === 'Escape') { if (drag?.kind === 'edit') { drag = null; E.cancel(); } else if (E.pen) { E.pen = null; render(); } else if (E.tool !== 'select') setVectorTool('select'); else E.select([]); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); if (E.tool === 'node' && E.node) E.removeNode(); else remove(); return; }
      if (step && E.frame && !e.target.matches('input')) { e.preventDefault(); const by = e.shiftKey ? 10 : 1; E.transform(move(step[0] * by, step[1] * by), 0, 'nudge'); return; }
    }
  }
  if (e.target === cv && e.key.startsWith('Arrow')) {
    S.x += { ArrowLeft: 60, ArrowRight: -60 }[e.key] || 0; S.y += { ArrowUp: 60, ArrowDown: -60 }[e.key] || 0;
    draw(); e.preventDefault();
  }
});
const release = () => { S.space = false; if (S.held) { S.held = null; render(false); } };
addEventListener('keyup', (e) => { if (['KeyB', 'KeyV', 'Space'].includes(e.code)) release(); });
addEventListener('blur', release);

document.querySelectorAll('[data-i]').forEach((e) => e.prepend(icon(e.dataset.i)));
new ResizeObserver(() => { resize(); fillRows(); }).observe($('stage'));
setSize();
setTheme(S.theme);
applyLang();
// The start screen: six seconds, or until a click or a key.
const leave = () => { $('splash')?.classList.add('gone'); removeEventListener('keydown', skip, true); setTimeout(() => $('splash')?.remove(), 300); };
const skip = (e) => { e.preventDefault(); e.stopPropagation(); leave(); };
$('splash').onclick = leave;
addEventListener('keydown', skip, true);
setTimeout(leave, 6000);
if (hasWindowsHost) api('update/ready', null, 'POST').catch((e) => console.info('Could not confirm web bundle startup:', e.message));
else if (hasAndroidHost) window.VectorAiNative.updateReady();
checkVersion();
if (!hasWindowsHost && /^https?:$/.test(location.protocol) && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.info('Offline support is unavailable:', e.message));
}
const start = new URLSearchParams(location.search).get('f');
if (start && hasWindowsHost) guard(async () => load(new File([await (await api('file?name=' + encodeURIComponent(start))).blob()], start.split(/[\\/]/).pop())))();
