// Drives the real page in headless Edge.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '../wwwroot');
const edge = ['C:/Program Files (x86)', 'C:/Program Files'].map((p) => p + '/Microsoft/Edge/Application/msedge.exe').find((p) => existsSync(p));
const skip = edge ? false : 'Microsoft Edge not found';
let server, browser, profile, ws, id = 0;

function run(expression) {
  return new Promise((ok, no) => {
    const me = ++id;
    const on = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id !== me) return;
      ws.removeEventListener('message', on);
      const bad = m.error || m.result.exceptionDetails;
      bad ? no(new Error(JSON.stringify(bad))) : ok(m.result.result.value);
    };
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id: me, method: 'Runtime.evaluate', params: { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true } }));
  });
}

// Runs in the page.
const helpers = () => {
  window.$ = (id) => document.getElementById(id);
  window.key = (k) => document.querySelector(`[data-k="${k}"]`);
  window.until = async (what, fn) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('timeout: ' + what); };
  window.image = async (name, size) => {
    const c = new OffscreenCanvas(size, size), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, size, size); g.fillStyle = '#d02030'; g.beginPath(); g.arc(size / 2, size / 2, size / 3, 0, 7); g.fill(); // round edges are blended, so the precise engine runs
    g.fillStyle = '#2040c0'; g.beginPath(); g.arc(size / 2, size / 2, size / 6, 0, 7); g.fill();
    return new File([await c.convertToBlob()], name, { type: 'image/png' });
  };
  window.drop = (...files) => { const d = new DataTransfer(); files.forEach((f) => d.items.add(f)); dispatchEvent(new DragEvent('drop', { dataTransfer: d, cancelable: true })); };
  window.replace = async (file, size) => { drop(file); await new Promise((r) => setTimeout(r, 50)); if ($('ask').open) { $('askYes').click(); await new Promise((r) => setTimeout(r, 200)); } await ready(size); }; // unsaved edits are asked about
  window.ready = (size) => until(`${size}px image traced`, () => $('stats').textContent.startsWith(`${size} ×`) && /shapes/.test($('stats').textContent) && $('busy').hidden && $('empty').hidden);
};

before(async () => {
  if (skip) return;
  const types = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', html: 'text/html' };
  server = createServer((q, r) => {
    const f = join(root, q.url === '/' ? 'index.html' : q.url);
    if (!existsSync(f)) { r.writeHead(404).end(); return; }
    r.writeHead(200, { 'Content-Type': types[f.split('.').pop()] }).end(readFileSync(f));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  profile = mkdtempSync(join(tmpdir(), 'fury-ui-test-'));
  browser = spawn(edge, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--window-size=1280,800', `http://127.0.0.1:${server.address().port}/`]);
  const port = await new Promise((ok, no) => {
    let log = '';
    browser.stderr.on('data', (d) => { const m = (log += d).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/); if (m) ok(m[1]); });
    browser.on('exit', () => no(new Error('Edge exited: ' + log)));
  });
  let page;
  while (!(page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((p) => p.type === 'page' && p.url.startsWith('http://127')))) await new Promise((r) => setTimeout(r, 100));
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok) => ws.addEventListener('open', ok));
  while (!(await run(`return location.protocol === 'http:' && document.readyState === 'complete'`))) await new Promise((r) => setTimeout(r, 50));
  await run(`(${helpers})(); if (document.documentElement.lang === 'ar') $('btnLang').click();`);
}, { timeout: 30000 });

after(async () => {
  if (skip) return;
  const gone = new Promise((ok) => browser.on('exit', ok));
  ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
  await gone;
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('the start screen leaves by itself after six seconds', { skip, timeout: 30000 }, async () => {
  const [early, late] = await run(`const early = !!$('splash'); await until('gone', () => !$('splash')); return [early, performance.now()];`);
  assert.equal(early, true); assert.ok(late > 5900 && late < 10000, `${late} ms`);
});

test('settings omit absent optional controls instead of rendering null', { skip, timeout: 30000 }, async () => {
  const text = await run(`$('btnSettings').click(); await until('settings window', () => $('settingsWin').open); return $('settingsBox').innerText;`);
  assert.ok(!text.split(/\s+/).includes('null'), text);
});

test('a second image opens in Basic mode', { skip, timeout: 30000 }, async () => {
  await run(`drop(await image('one.png', 80)); await ready(80); key('m:basic').click(); drop(await image('two.png', 100)); await ready(100);`);
});

test('a color picked in Basic cannot be changed by clicking in Automatic', { skip, timeout: 30000 }, async () => {
  const [before, after] = await run(`
    key('m:basic').click(); key('colorMode:fixed').click(); await until('swatches', () => key('sw0'));
    const colors = () => [...document.querySelectorAll('.swatches button')].map((b) => b.title).join();
    const first = colors(); key('sw0').click(); key('m:auto').click(); $('btnCompare').click();
    const c = $('view'), r = c.getBoundingClientRect(), o = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
    c.setPointerCapture = () => {}; c.dispatchEvent(new PointerEvent('pointerdown', o)); c.dispatchEvent(new PointerEvent('pointerup', o));
    $('btnCompare').click(); key('tab:trace').click(); key('m:basic').click(); return [first, colors()];`);
  assert.equal(after, before);
});

test('with automatic updates off, Automatic mode still offers Update', { skip, timeout: 30000 }, async () => {
  await run(`
    await ready(100); key('m:basic').click(); key('autoUpdate').click(); key('m:auto').click(); key('redetect').click();
    await until('update enabled', () => $('btnUpdate') && !$('btnUpdate').disabled);
    $('btnUpdate').click(); await until('updated', () => $('btnUpdate').disabled && $('busy').hidden); key('autoUpdate').click();`);
});

test('editing tools hit the segment under the pointer in both accuracies', { skip, timeout: 30000 }, async () => {
  for (const mode of ['true', 'false']) {
    const n = await run(`
      key('m:auto').click(); await replace(await image('edit.png', 120), 120);
      if (key('precise:${mode}').getAttribute('aria-pressed') !== 'true') { key('precise:${mode}').click(); await new Promise((r) => setTimeout(r, 500)); await ready(120); }
      const count = () => parseInt($('stats').textContent.split('·')[1]), out = [count()];
      key('edit').click(); // opens with the zap tool
      const c = $('view'), r = c.getBoundingClientRect(), o = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
      c.setPointerCapture = () => {}; c.dispatchEvent(new PointerEvent('pointerdown', o)); c.dispatchEvent(new PointerEvent('pointerup', o));
      await until('zapped', () => $('busy').hidden && count() < out[0]); out.push(count());
      key('t:pencil').click(); const q = { ...o, clientX: o.clientX + 5 };
      key('t:pick').click(); c.dispatchEvent(new PointerEvent('pointerdown', { ...o, clientY: r.top + 70 })); c.dispatchEvent(new PointerEvent('pointerup', o));
      c.dispatchEvent(new PointerEvent('pointerdown', o)); c.dispatchEvent(new PointerEvent('pointermove', q)); c.dispatchEvent(new PointerEvent('pointerup', q));
      await until('drawn', () => $('busy').hidden && count() > out[1]); out.push(count());
      key('edit').click(); return out;`);
    assert.deepEqual(n, [3, 2, 3], `precise ${mode}: circle removed, then a pencil mark added`);
  }
});

test('stopping a batch cannot start a second one beside it', { skip, timeout: 30000 }, async () => {
  const r = await run(`
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('out', { create: true });
    window.showDirectoryPicker = async () => dir;
    const files = await Promise.all([1, 2, 3, 4].map((n) => image(n + '.png', 300)));
    drop(...files); $('bFolder').click(); await until('folder', () => !$('bRun').disabled);
    $('bRun').click(); $('bRun').click(); const locked = $('bRun').disabled; $('bRun').click();
    await until('stopped', () => !$('bRun').disabled);
    const stopped = $('bLog').textContent.split('\\n').length;
    $('bRun').click(); await until('finished', () => $('bRun').textContent === 'Start' && !$('bRun').disabled);
    $('bClose').click(); return { locked, stopped, log: $('bLog').textContent };`);
  assert.equal(r.locked, true);
  assert.ok(r.stopped <= 2, 'at most the file in progress was finished');
  assert.equal(r.log.match(/^OK/gm)?.length, 4, r.log);
});

const POINTER = `const cvs = $('view'); cvs.setPointerCapture = () => {};
  const box = cvs.getBoundingClientRect(), mid = [box.left + box.width / 2, box.top + box.height / 2];
  const point = (type, [x, y], o = {}) => cvs.dispatchEvent(new PointerEvent('pointer' + type, { clientX: x, clientY: y, pointerId: 1, bubbles: true, ...o }));
  const drag = (a, b, o) => { point('down', a, o); point('move', [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], o); point('move', b, o); point('up', b, o); };
  const press = (code, o = {}) => cvs.dispatchEvent(new KeyboardEvent('keydown', { code, key: o.key || code, bubbles: true, cancelable: true, ...o }));
  const total = () => parseInt($('stats').textContent.split('·')[1]), num = (k) => +key(k).value;
  const set = (k, v) => { key(k).value = v; key(k).dispatchEvent(new Event('change')); };`;

test('Home shows the start screen and keeps the drawing, and another image can be opened from there', { skip, timeout: 30000 }, async () => {
  const shown = await run(`
    const shown = () => ['empty', 'btnBack', 'panel', 'layers', 'tools', 'busy'].filter((id) => !$(id).hidden && !$(id).closest('[hidden]')).join();
    await replace(await image('a.png', 90), 90); const out = [shown()];
    $('btnHome').click(); out.push(shown()); $('btnBack').click(); out.push(shown());
    $('btnHome').click(); drop(await image('c.png', 110)); await ready(110); out.push(shown(), $('fileName').textContent);
    key('edit').click(); $('btnHome').click(); out.push(shown()); $('btnBack').click(); key('a:done').click();
    return out;`);
  assert.deepEqual(shown, ['panel,layers', 'empty,btnBack', 'panel,layers', 'panel,layers', 'c', 'empty,btnBack']);
});

test('the start screen shows a file row while a picture is opened, and refuses a file that is not one', { skip, timeout: 30000 }, async () => {
  const r = await run(`
    $('btnHome').click(); drop(new File(['no'], 'bad.png')); await until('refused', () => $('empty').classList.contains('is-error'));
    const out = [$('upError').textContent, $('upList').children.length, $('btnStop').hidden];
    drop(await image('row.png', 120)); const seen = [];
    await until('row', () => $('upList').children.length); out.push(!$('btnStop').hidden, $('btnPaste').hidden);
    await until('check', () => { seen.push(parseInt(document.querySelector('.up-pct')?.textContent)); return document.querySelector('.up-row.is-done'); });
    out.push($('empty').hidden, seen.every((v, i) => !i || v >= seen[i - 1]));
    await ready(120); out.push($('upList').children.length, $('btnPaste').hidden, $('empty').hidden);
    $('btnHome').click(); drop(await image('stop.png', 130)); await until('row', () => $('upList').children.length); $('btnStop').click(); out.push($('upList').children.length, $('empty').hidden);
    drop(await image('d.png', 90)); await ready(90); return out;`);
  assert.deepEqual(r, ['This image could not be read: bad.png', 0, true, true, true, false, true, 0, false, true, 0, false]);
});

test('the size of the interface can be changed, and clicks, menus and the drawing still fit', { skip, timeout: 30000 }, async () => {
  const r = await run(`
    await replace(await image('size.png', 100), 100); const out = [], wide = () => $('btnHome').getBoundingClientRect().height;
    $('btnSettings').click(); key('size:1').click(); const small = wide();
    for (const k of [1.15, 1.3, 1.5]) {
      if (!$('settingsWin').open) $('btnSettings').click();
      key('size:' + k).click(); const real = Math.min(k, innerWidth / 760); out.push(Math.abs(wide() / small - real) < 0.03);
      await new Promise((r) => setTimeout(r, 250)); const d = $('settingsWin').getBoundingClientRect(); out.push(d.top >= 0 && d.bottom <= innerHeight); $('settingsWin').close();
      $('btnZoom').click(); await new Promise((r) => setTimeout(r, 250)); const b = $('btnZoom').getBoundingClientRect(), m = $('menu').getBoundingClientRect(); out.push(m.right <= innerWidth && m.top >= b.bottom && m.top < b.bottom + 12); $('menu').hidePopover();
      out.push(['title', 'toolbar', 'status'].every((id) => $(id).scrollWidth <= $(id).clientWidth + 1));
    }
    out.push(JSON.parse(localStorage.getItem('size'))); $('btnSettings').click(); key('size:1.15').click(); $('settingsWin').close(); return out;`);
  assert.deepEqual(r, [...Array(12).fill(true), 1.5]);
});

test('buttons tap, a finished image chimes once, both are quiet, and Settings turns them off', { skip, timeout: 30000 }, async () => {
  const r = await run(`
    let n = 0; const start = OscillatorNode.prototype.start; OscillatorNode.prototype.start = function (...a) { n++; return start.apply(this, a); };
    const took = (f) => { n = 0; f(); return n; }, out = [took(() => $('btnSettings').click())];
    n = 0; $('settingsWin').close(); await replace(await image('ding.png', 100), 100); await new Promise((r) => setTimeout(r, 100)); out.push(n >= 5 && n <= 6); // 6 when the question about unsaved edits was answered
    $('btnSettings').click(); key('sounds').click(); out.push(took(() => key('size:1.3').click()), JSON.parse(localStorage.getItem('sounds')));
    key('sounds').click(); out.push(took(() => key('size:1.3').click())); $('settingsWin').close(); OscillatorNode.prototype.start = start;
    const { notes } = await import('/sound.js');
    for (const name of ['tap', 'done']) { const c = new OfflineAudioContext(1, 44100 * 2, 44100); notes(c, name); const d = (await c.startRendering()).getChannelData(0); const peak = d.reduce((m, v) => Math.max(m, Math.abs(v)), 0), jump = d.reduce((m, v, i) => i ? Math.max(m, Math.abs(v - d[i - 1])) : 0, 0); out.push([name, peak, jump, Math.abs(d.at(-1))]); }
    return out;`);
  const levels = r.splice(-2); console.log(levels);
  assert.deepEqual(r, [1, true, 0, false, 1]);
  for (const [name, peak, jump, end] of levels) assert.ok(peak > 0.03 && peak < 0.3 && jump < 0.05 && end < 0.001, `${name}: ${peak} ${jump} ${end}`);
});

test('select, move, resize, recolor, undo and redo', { skip, timeout: 30000 }, async () => {
  const r = await run(`${POINTER}
    await replace(await image('d.png', 120), 120);
    point('down', mid); point('up', mid); const x = num('x'), w = num('w'), out = { w };
    drag(mid, [mid[0] + 40, mid[1]]); out.moved = num('x') > x; set('w', 60); out.size = [num('w'), Math.round(num('h'))];
    const c = key('fillColor'); c.value = '#00aa00'; c.dispatchEvent(new Event('input')); c.value = '#00aa44'; c.dispatchEvent(new Event('input')); c.dispatchEvent(new Event('change')); out.color = key('fillColor').value;
    press('KeyZ', { ctrlKey: true }); out.back = key('fillColor').value; // a color drag is one step
    press('KeyZ', { ctrlKey: true }); press('KeyZ', { ctrlKey: true }); out.first = [num('x') === x, num('w') === w, $('btnUndo').disabled];
    for (let i = 0; i < 3; i++) press('KeyY', { ctrlKey: true }); out.redone = [num('w'), key('fillColor').value]; return out;`);
  assert.ok(Math.abs(r.w - 40) < 1.5, `the inner circle is selected, width ${r.w}`);
  assert.equal(r.moved, true); assert.deepEqual(r.size, [60, 60]);
  assert.equal(r.color, '#00aa44'); assert.equal(r.back, '#2040c0');
  assert.deepEqual(r.first, [true, true, true]); assert.deepEqual(r.redone, [60, '#00aa44']);
});

test('shapes, pen, points, boolean and delete change the drawing, and exports contain them', { skip, timeout: 30000 }, async () => {
  const r = await run(`${POINTER}
    window.showSaveFilePicker = async () => { const d = await navigator.storage.getDirectory(); return d.getFileHandle('x.svg', { create: true }); };
    await replace(await image('e.png', 130), 130); const out = [total()];
    key('v:shape').click(); key('s:star').click(); drag([mid[0] - 60, mid[1] - 60], [mid[0] + 20, mid[1] + 20]); out.push(total());
    point('down', [mid[0] + 50, mid[1] + 50], { shiftKey: true }); point('up', [mid[0] + 50, mid[1] + 50], { shiftKey: true });
    key('boolean').click(); key('b:union').click(); out.push(total());
    press('KeyP'); for (const p of [[-200, -200], [-150, -200], [-150, -150]]) { point('down', [mid[0] + p[0], mid[1] + p[1]]); point('up', [mid[0] + p[0], mid[1] + p[1]]); } press('Enter'); out.push(total());
    const w = num('w'); press('KeyA'); drag([mid[0] - 200, mid[1] - 200], [mid[0] - 230, mid[1] - 200]); out.push(num('w') > w);
    press('Delete'); press('Delete'); press('Delete'); out.push(total());
    $('btnSave').click(); await until('saved', () => /Saved/.test($('toast').textContent));
    const svg = await (await (await window.showSaveFilePicker()).getFile()).text(); out.push(svg.match(/<path/g).length);
    drop(await image('f.png', 100)); await ready(100); return out;`); // saved, so nothing is asked
  assert.deepEqual(r, [3, 4, 3, 4, true, 3, 3]);
});

test('unsaved edits are asked about before another image replaces them', { skip, timeout: 30000 }, async () => {
  const r = await run(`${POINTER}
    await replace(await image('g.png', 120), 120); key('edit').click(); point('down', mid); point('up', mid); await until('zapped', () => $('busy').hidden && total() < 3);
    drop(await image('h.png', 90)); await until('asked', () => $('ask').open); document.querySelector('#ask [value=no]').click(); await until('closed', () => !$('ask').open); const out = [$('fileName').textContent];
    drop(await image('h.png', 90)); await until('asked', () => $('ask').open); $('askYes').click(); await ready(90); out.push($('fileName').textContent); return out;`);
  assert.deepEqual(r, ['g', 'h']);
});

test('a new trace result keeps the edited drawing in undo', { skip, timeout: 30000 }, async () => {
  const r = await run(`${POINTER}
    point('down', mid); point('up', mid); press('Delete', { key: 'Delete' }); const out = [total()];
    key('tab:trace').click(); key('redetect').click(); await until('traced', () => $('busy').hidden && total() === 3); out.push(total());
    $('btnUndo').click(); out.push(total()); return out;`);
  assert.deepEqual(r, [2, 3, 2]);
});

test('the chosen export format keeps its fill, so its name stays readable, under the mouse', { skip, timeout: 30000 }, async () => {
  const [x, y, fill] = await run(`$('btnExport').click(); key('f:svg').click(); await new Promise((r) => setTimeout(r, 500)); const b = key('f:svg'), r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, getComputedStyle(b).backgroundImage];`);
  ws.send(JSON.stringify({ id: ++id, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y } }));
  const [over, now] = await run(`await until('hovered', () => key('f:svg').matches(':hover')); const out = [getComputedStyle(key('f:svg')).backgroundImage, key('f:svg').matches(':hover')]; $('exportWin').close(); return [out[1], out[0]];`);
  assert.equal(over, true); assert.match(fill, /gradient/); assert.equal(now, fill);
});

test('a newer version is offered once, and only when wanted', { skip, timeout: 30000 }, async () => {
  const r = await run(`const real = window.fetch, out = [], meta = document.querySelector('meta[name=version]'); let asked = 0, latest = '1.10.0'; meta.content = '1.9.0';
    window.fetch = async (u, o) => { if (!String(u).includes('api.github.com/repos/Gainopia/vector-ai/releases/latest')) return real(u, o); asked++; if (!latest) throw new Error('offline'); return new Response(JSON.stringify({ tag_name: latest ? 'v' + latest : '' })); };
    $('btnSettings').click();
    const turn = async (on) => { if (key('updates').checked !== on) key('updates').click(); await new Promise((r) => setTimeout(r, 50)); }, again = async (v) => { latest = v; await turn(false); await turn(true); return !$('newVersion').hidden; };
    out.push(await again('1.10.0'), $('newNumber').textContent, await again('1.9.0'), await again('1.8.9'), await again(null), await again('<b>9</b>'));
    await again('1.10.0'); $('btnLater').click(); out.push($('newVersion').hidden, await again('1.10.0'), await again('1.10.1'));
    await turn(false); const before = asked; out.push($('newVersion').hidden); await new Promise((r) => setTimeout(r, 50)); out.push(asked === before);
    $('settingsWin').close(); window.fetch = real; meta.content = '__VERSION__'; return out;`);
  assert.deepEqual(r, [true, '1.10.0', false, false, false, false, true, false, true, true, true]);
});
