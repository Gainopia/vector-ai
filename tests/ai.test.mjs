import test from 'node:test';
import assert from 'node:assert/strict';
import { createAI, isConfigured, normalizeTuning, thumbnailForAI } from '../wwwroot/ai.js';

const settings = { provider: 'gemini', apiKey: 'test-key' };
const ok = (payload) => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) });

test('AI tracing settings are strict and bounded', () => {
  assert.deepEqual(normalizeTuning({ colors: 8, smoothing: 40, corners: true, noise: 12 }), { colors: 8, smoothing: 40, corners: true, noise: 12 });
  assert.throws(() => normalizeTuning({ colors: 25, smoothing: 40, corners: true, noise: 12 }), /safe limits/);
  assert.throws(() => normalizeTuning({ colors: 8, smoothing: 40, corners: true, noise: 12, command: 'run' }), /Invalid/);
});

test('AI thumbnails are resized to at most 512 pixels', async () => {
  const hadBitmap = Object.hasOwn(globalThis, 'createImageBitmap'), oldBitmap = globalThis.createImageBitmap;
  const hadCanvas = Object.hasOwn(globalThis, 'OffscreenCanvas'), oldCanvas = globalThis.OffscreenCanvas;
  let closed = false;
  globalThis.createImageBitmap = async (_source, options) => {
    assert.deepEqual(options, { resizeWidth: 512, resizeHeight: 256, resizeQuality: 'high' });
    return { close: () => { closed = true; } };
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { assert.deepEqual([width, height], [512, 256]); }
    getContext() { return { drawImage() {} }; }
    async convertToBlob(options) {
      assert.deepEqual(options, { type: 'image/jpeg', quality: 0.72 });
      return { arrayBuffer: async () => new ArrayBuffer(0) };
    }
  };
  try {
    assert.deepEqual(await thumbnailForAI({ width: 2000, height: 1000 }), { mime: 'image/jpeg', data: '' });
    assert.equal(closed, true);
  } finally {
    if (hadBitmap) globalThis.createImageBitmap = oldBitmap; else delete globalThis.createImageBitmap;
    if (hadCanvas) globalThis.OffscreenCanvas = oldCanvas; else delete globalThis.OffscreenCanvas;
  }
});

test('Gemini requests keep the key in a header and accept validated tuning JSON', async () => {
  let call;
  const service = createAI(async (url, options) => { call = { url, options }; return ok({ colors: 6, smoothing: 25, corners: false, noise: 8 }); });
  assert.equal(isConfigured(settings), true);
  const result = await service.autoTune(settings, { mime: 'image/jpeg', data: 'small-image' }, { colors: 4 });
  assert.deepEqual(result, { colors: 6, smoothing: 25, corners: false, noise: 8 });
  assert.match(call.url, /generateContent$/);
  assert.equal(new URL(call.url).search, '');
  assert.equal(call.options.headers['x-goog-api-key'], 'test-key');
  assert.equal(JSON.parse(call.options.body).contents[0].parts[1].inline_data.data, 'small-image');
  assert.equal(call.options.credentials, 'omit');
});

test('cleanup suggestions are restricted to known layers and colors', async () => {
  const service = createAI(async () => ok({
    layers: [{ id: '2', name: ' Foreground ' }, { id: '999', name: 'Unknown' }, { id: '1', name: 'Bad\u0000Name' }],
    mergeColors: [['#ABCDEF', '#ABCDEE', '#ffffff'], ['#abcdef']],
  }));
  const result = await service.suggestCleanup(settings, [
    { id: '1', name: 'Shape 1', color: '#ABCDEF' }, { id: '2', name: 'Shape 2', color: '#ABCDEE' },
  ]);
  assert.deepEqual(result, {
    layers: [{ id: '2', name: 'Foreground' }, { id: '1', name: 'BadName' }],
    mergeColors: [['#abcdef', '#abcdee']],
  });
});

test('prompt adjustments reject unsafe endpoint and oversized prompt input', async () => {
  let requested = false;
  const service = createAI(async () => { requested = true; return ok({ colors: 6, smoothing: 30, corners: true, noise: 0 }); });
  await assert.rejects(service.promptToEdit({ ...settings, provider: 'openai', endpoint: 'http://example.com/v1/chat/completions' }, 'smooth', {}, null), /HTTPS/);
  await assert.rejects(service.promptToEdit(settings, 'x'.repeat(501), {}, null), /500 characters/);
  assert.equal(requested, false);
  assert.equal(isConfigured({ apiKey: '  ' }), false);
});
