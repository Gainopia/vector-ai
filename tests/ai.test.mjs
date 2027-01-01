import test from 'node:test';
import assert from 'node:assert/strict';
import { createAI, isConfigured, normalizeTuning, safeAIErrorDetail, thumbnailForAI } from '../wwwroot/ai.js';

const settings = { provider: 'gemini', apiKey: 'test-key' };
const ok = (payload) => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) });
const geminiResponse = (status, text = '') => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const modelList = (models) => ({ ok: true, json: async () => ({ models }) });
const tuning = { colors: 6, smoothing: 25, corners: false, noise: 8 };

test('AI tracing settings are strict and bounded', () => {
  assert.deepEqual(normalizeTuning({ colors: 8, smoothing: 40, corners: true, noise: 12 }), { colors: 8, smoothing: 40, corners: true, noise: 12 });
  assert.throws(() => normalizeTuning({ colors: 25, smoothing: 40, corners: true, noise: 12 }), /safe limits/);
  assert.throws(() => normalizeTuning({ colors: 8, smoothing: 40, corners: true, noise: 12, command: 'run' }), /Invalid/);
});

test('AI error details are safe to show without leaking the key or control characters', () => {
  assert.equal(safeAIErrorDetail(new Error('Gemini failed (403).\ntest-key'), 'test-key'), 'Gemini failed (403). [redacted]');
  assert.equal(safeAIErrorDetail('request failed', ''), 'request failed');
  assert.equal(safeAIErrorDetail(new Error('x'.repeat(200))), 'x'.repeat(160));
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
  const result = await service.autoTune({ ...settings, model: 'gemini-2.0-flash' }, { mime: 'image/jpeg', data: 'small-image' }, { colors: 4 });
  assert.deepEqual(result, { colors: 6, smoothing: 25, corners: false, noise: 8 });
  assert.match(call.url, /generateContent$/);
  assert.equal(new URL(call.url).search, '');
  assert.equal(call.options.headers['x-goog-api-key'], 'test-key');
  assert.equal(JSON.parse(call.options.body).contents[0].parts[1].inline_data.data, 'small-image');
  assert.equal(call.options.credentials, 'omit');
});

test('Gemini model discovery filters supported methods and prefers Flash', async () => {
  const calls = [];
  const service = createAI(async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'GET') return modelList([
      { name: 'models/gemini-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-flash', supportedGenerationMethods: ['generateContent'] },
    ]);
    return ok(tuning);
  });
  await service.autoTune(settings, null, {});
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers['x-goog-api-key'], 'test-key');
  assert.match(calls[1].url, /\/models\/gemini-flash:generateContent$/);
});

test('Gemini model discovery cache expires after ten minutes', async () => {
  const originalNow = Date.now;
  let now = 1000, discoveries = 0;
  Date.now = () => now;
  const service = createAI(async (_url, options) => {
    if (options.method === 'GET') {
      discoveries++;
      return modelList([{ name: 'models/gemini-flash', supportedGenerationMethods: ['generateContent'] }]);
    }
    return ok(tuning);
  });
  try {
    await service.autoTune(settings, null, {});
    now += 599999;
    await service.autoTune(settings, null, {});
    assert.equal(discoveries, 1);
    now += 2;
    await service.autoTune(settings, null, {});
    assert.equal(discoveries, 2);
  } finally {
    Date.now = originalNow;
  }
});

test('Gemini response parsing accepts JSON inside Markdown fences', async () => {
  const responses = [`\`\`\`json\n${JSON.stringify(tuning)}\n\`\`\``, `\`\`\`\n${JSON.stringify(tuning)}\n\`\`\``];
  const service = createAI(async () => geminiResponse(200, responses.shift()));
  assert.deepEqual(await service.autoTune({ ...settings, model: 'models/gemini-flash' }, null, {}), tuning);
  assert.deepEqual(await service.autoTune({ ...settings, model: 'models/gemini-flash' }, null, {}), tuning);
});

test('Gemini 404 retries once with a discovered fallback, including explicit models', async () => {
  const calls = [];
  const service = createAI(async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'GET') return modelList([
      { name: 'models/gemini-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-flash', supportedGenerationMethods: ['generateContent'] },
    ]);
    return calls.filter((call) => call.options.method === 'POST').length === 1
      ? geminiResponse(404)
      : ok(tuning);
  });
  assert.deepEqual(await service.autoTune({ ...settings, model: 'models/retired-model' }, null, {}), tuning);
  const posts = calls.filter((call) => call.options.method === 'POST');
  assert.equal(posts.length, 2);
  assert.match(posts[0].url, /\/models\/retired-model:generateContent$/);
  assert.match(posts[1].url, /\/models\/gemini-flash:generateContent$/);
});

test('Gemini fallback does not retry more than once when fallback is also missing', async () => {
  let posts = 0, discoveries = 0;
  const service = createAI(async (_url, options) => {
    if (options.method === 'GET') {
      discoveries++;
      return modelList([
        { name: 'models/gemini-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-pro', supportedGenerationMethods: ['generateContent'] },
      ]);
    }
    posts++;
    return geminiResponse(404);
  });
  await assert.rejects(service.autoTune(settings, null, {}), /failed \(404\)/);
  assert.equal(posts, 2);
  assert.equal(discoveries, 2);
});

test('cleanup suggestions are restricted to known layers and colors', async () => {
  const service = createAI(async () => ok({
    layers: [{ id: '2', name: ' Foreground ' }, { id: '999', name: 'Unknown' }, { id: '1', name: 'Bad\u0000Name' }],
    mergeColors: [['#ABCDEF', '#ABCDEE', '#ffffff'], ['#abcdef']],
  }));
  const result = await service.suggestCleanup({ ...settings, model: 'gemini-2.0-flash' }, [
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
