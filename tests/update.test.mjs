import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest, shouldRollbackUpdate, useInstaller, verifySha256 } from '../wwwroot/update.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../wwwroot');
const manifest = {
  version: '1.2.3',
  requires_installer: false,
  wwwroot_zip_url: 'https://github.com/Gainopia/vector-ai/releases/download/v1.2.3/wwwroot.zip',
  sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  notes: 'UI updates',
};

test('update banner action has a unique ID and is wired to the native updater', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const app = readFileSync(join(root, 'app.js'), 'utf8');
  assert.match(html, /id="btnApplyUpdate"/);
  assert.doesNotMatch(html, /id="btnUpdate"/);
  assert.match(app, /\$\('btnApplyUpdate'\)\.onclick = guard\(applyUpdate\)/);
});

test('update manifest parsing accepts only matching release assets and required schema fields', () => {
  assert.deepEqual(parseManifest(JSON.stringify(manifest)), manifest);
  for (const invalid of [
    { ...manifest, version: 'v1.2.3' },
    { ...manifest, requires_installer: 'false' },
    { ...manifest, wwwroot_zip_url: 'https://example.com/wwwroot.zip' },
    { ...manifest, sha256: 'bad' },
    { ...manifest, notes: null },
  ]) assert.throws(() => parseManifest(invalid), TypeError);
});

test('SHA-256 verification accepts the expected digest and rejects tampering', async () => {
  assert.equal(await verifySha256(new TextEncoder().encode('abc'), manifest.sha256), true);
  assert.equal(await verifySha256(new TextEncoder().encode('abd'), manifest.sha256), false);
  assert.equal(await verifySha256(new TextEncoder().encode('abc'), 'bad'), false);
});

test('installer fallback covers installer-required, browser-only, and failed updates', () => {
  assert.equal(useInstaller(manifest, true), false);
  assert.equal(useInstaller({ ...manifest, requires_installer: true }, true), true);
  assert.equal(useInstaller(manifest, false), true);
  assert.equal(useInstaller(manifest, true, true), true);
  assert.equal(useInstaller(null, true), true);
});

test('pending bundle startup failures roll back, while ready or non-pending startup does not', () => {
  assert.equal(shouldRollbackUpdate(true, false), true);
  assert.equal(shouldRollbackUpdate(true, true), false);
  assert.equal(shouldRollbackUpdate(false, false), false);
});
