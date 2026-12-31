import { analyze, segment, trace } from './engine.js';
import { preciseSegment, solve } from './refine.js';

// Tiles are solved on the other cores, leaving one for the interface.
const helpers = [], idle = [], queue = [], active = new Map();
let alone = false; // helpers cannot run here: do everything in this worker, slower but with the same result
const here = ({ args, ok, no }) => { try { ok(solve(...args)); } catch (e) { no(e); } };
function copyForTransfer(value, transfer) {
  if (value instanceof ArrayBuffer) { const copy = value.slice(0); transfer.push(copy); return copy; }
  if (ArrayBuffer.isView(value)) { const copy = new value.constructor(value); transfer.push(copy.buffer); return copy; }
  if (Array.isArray(value)) return value.map((part) => copyForTransfer(part, transfer));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyForTransfer(part, transfer)]));
  return value;
}
function buffersOf(value, out = new Set()) {
  if (value instanceof ArrayBuffer) out.add(value);
  else if (ArrayBuffer.isView(value)) out.add(value.buffer);
  else if (Array.isArray(value)) value.forEach((part) => buffersOf(part, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((part) => buffersOf(part, out));
  return [...out];
}
function giveUp() {
  if (alone) return;
  alone = true;
  helpers.forEach((w) => w.terminate());
  for (const job of [...active.values(), ...queue.splice(0)]) here(job);
}
function pump() {
  while (queue.length && idle.length) {
    const w = idle.pop(), job = queue.shift();
    active.set(w, job);
    const transfer = [], args = copyForTransfer(job.args, transfer);
    w.postMessage({ cmd: 'solve', args }, transfer);
  }
}
function runTile(args) {
  if (!alone && !helpers.length) for (let i = Math.max(1, (navigator.hardwareConcurrency || 2) - 1); i > 0; i--) {
    const w = new Worker('worker.js', { type: 'module' });
    w.onmessage = ({ data }) => {
      const { ok, no } = active.get(w);
      active.delete(w); idle.push(w);
      data.error ? no(new Error(data.error)) : ok(data.result);
      pump();
    };
    w.onerror = giveUp;
    helpers.push(w); idle.push(w);
  }
  return new Promise((ok, no) => { const job = { args, ok, no }; if (alone) here(job); else { queue.push(job); pump(); } });
}

const run = {
  analyze, trace, solve,
  segment: (px, w, h, o, stage) => (o.precise ? preciseSegment(px, w, h, o, runTile, stage) : segment(px, w, h, o, stage)),
};
onmessage = async ({ data: { id, cmd, args } }) => {
  try {
    const stage = (name, part) => postMessage({ id, stage: name, part });
    const result = await run[cmd](...args, ...(cmd === 'segment' || cmd === 'trace' ? [stage] : []));
    postMessage({ id, result }, buffersOf(result));
  } catch (e) {
    postMessage({ id, error: String(e?.message || e) });
  }
};
