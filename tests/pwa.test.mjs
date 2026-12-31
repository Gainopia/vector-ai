import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { browserFonts, canvasBlob, makeCanvas, renderText } from '../wwwroot/canvas.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../wwwroot');
const read = (file) => readFileSync(join(root, file), 'utf8');

test('PWA manifest is installable and references an included vector icon', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, 'vector-ai');
  assert.equal(manifest.short_name, 'vector-ai');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.theme_color, '#141218');
  assert.equal(manifest.background_color, '#1d1b22');
  assert.ok(manifest.icons.some((icon) => icon.src === './icon.svg' && icon.type === 'image/svg+xml'));
  assert.ok(existsSync(join(root, 'icon.svg')));
});

test('service worker precaches all application modules and leaves APIs and external calls uncached', () => {
  const source = read('sw.js'), scripts = read('index.html').match(/(?:src|href)="([^"]+\.(?:js|css|svg|webmanifest))"/g) || [];
  for (const [, asset] of scripts.map((entry) => entry.match(/"([^"]+)"/))) {
    if (asset.endsWith('.js') || asset.endsWith('.css') || asset.endsWith('.svg') || asset.endsWith('.webmanifest'))
      assert.ok(source.includes(`'./${asset.replace(/^\.\//, '')}'`), `${asset} is in the precache list`);
  }
  for (const asset of ['app.js', 'ui.js', 'engine.js', 'edit.js', 'export.js', 'geometry.js', 'ai.js', 'canvas.js', 'psd.js', 'refine.js', 'sound.js', 'text.js', 'upload.js', 'update.js', 'worker.js'])
    assert.ok(source.includes(`'./${asset}'`), `${asset} is in the precache list`);
  assert.match(source, /url\.origin !== self\.location\.origin/);
  assert.ok(source.includes("url.pathname.includes('/api/')"));
  assert.match(source, /request\.method !== 'GET'/);
});

test('AI, release metadata, and host API fetches bypass service-worker caching', () => {
  const listeners = new Map(), self = {
    registration: { scope: 'https://app.test/vector-ai/' },
    location: { origin: 'https://app.test' },
    addEventListener: (name, listener) => listeners.set(name, listener),
  };
  vm.runInNewContext(read('sw.js'), { self, URL, Set, Promise, caches: { open: async () => ({ match: async () => ({ cached: true }) }) }, fetch: async () => { throw new Error('unexpected network fallback'); } });
  const handle = listeners.get('fetch');
  for (const url of [
    'https://app.test/vector-ai/api/fonts',
    'https://api.github.com/repos/Gainopia/vector-ai/releases/latest',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
  ]) {
    let intercepted = false;
    handle({ request: { method: 'GET', url, mode: 'cors' }, respondWith: () => { intercepted = true; } });
    assert.equal(intercepted, false, `${url} should use the browser's normal network path`);
  }
  for (const [url, expected] of [['https://app.test/vector-ai/style.css', true], ['https://app.test/vector-ai/unlisted.json', false]]) {
    let intercepted = false;
    handle({ request: { method: 'GET', url, mode: 'cors' }, respondWith: () => { intercepted = true; } });
    assert.equal(intercepted, expected, `${url} cache policy`);
  }
});

test('browser-only app exposes file and download fallbacks and gates Windows host calls', () => {
  const app = read('app.js'), html = read('index.html');
  assert.match(app, /const hasWindowsHost = token !== '__TOKEN__'/);
  assert.match(app, /if \(!hasWindowsHost\) throw new Error/);
  assert.match(app, /function browserTextLoops\(/);
  assert.match(app, /downloadBlob\(await build\(out\(\), X\.format\)/);
  assert.match(app, /const input = \$\('filePicker'\)/);
  assert.match(html, /<input id="filePicker" type="file"/);
  assert.ok(app.includes("register('./sw.js'"));
  assert.ok(app.includes("/^https?:$/.test(location.protocol)"));
});

test('canvas helper has a zero-dependency HTML canvas and browser-font fallback', async () => {
  const previous = globalThis.document;
  const context = {
    measureText: () => ({ width: 120, actualBoundingBoxAscent: 80, actualBoundingBoxDescent: 20 }),
    fillRect() {}, fillText() {}, getImageData: (x, y, width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }),
  };
  globalThis.document = { createElement: () => ({ getContext: () => context, toBlob: (callback, type) => callback(new Blob(['image'], { type })) }) };
  try {
    const canvas = makeCanvas(12, 8), blob = await canvasBlob(canvas, { type: 'image/png', quality: 1 }), raster = renderText('مرحبا', 'system-ui', true);
    assert.equal(blob.type, 'image/png');
    assert.ok(browserFonts('custom-font').includes('custom-font'));
    assert.ok(raster.width > 0 && raster.height > 0);
    assert.equal(raster.pixels.length, raster.width * raster.height * 4);
  } finally { globalThis.document = previous; }
});
