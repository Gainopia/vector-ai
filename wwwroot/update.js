const VERSION = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/;
const HASH = /^[a-f\d]{64}$/i;
const RELEASE_ASSET = /^https:\/\/github\.com\/Gainopia\/vector-ai\/releases\/download\/v(\d+\.\d+\.\d+)\/wwwroot\.zip$/;

export function parseManifest(input) {
  const value = typeof input === 'string' ? JSON.parse(input) : input;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid update manifest.');
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw new TypeError('Invalid update version.');
  if (typeof value.requires_installer !== 'boolean') throw new TypeError('Invalid installer requirement.');
  if (typeof value.wwwroot_zip_url !== 'string' || !RELEASE_ASSET.test(value.wwwroot_zip_url)
    || value.wwwroot_zip_url.match(RELEASE_ASSET)[1] !== value.version) throw new TypeError('Invalid web bundle URL.');
  if (typeof value.sha256 !== 'string' || !HASH.test(value.sha256)) throw new TypeError('Invalid web bundle SHA-256.');
  if (typeof value.notes !== 'string') throw new TypeError('Invalid update notes.');
  return {
    version: value.version,
    requires_installer: value.requires_installer,
    wwwroot_zip_url: value.wwwroot_zip_url,
    sha256: value.sha256.toLowerCase(),
    notes: value.notes,
  };
}

export async function verifySha256(data, expected) {
  if (typeof expected !== 'string' || !HASH.test(expected)) return false;
  const bytes = data instanceof ArrayBuffer ? data : ArrayBuffer.isView(data)
    ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
    : await data.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('') === expected.toLowerCase();
}

export function useInstaller(manifest, nativeUpdater, installFailed = false) {
  return !manifest || manifest.requires_installer || !nativeUpdater || installFailed;
}

export function shouldRollbackUpdate(pending, startupReady) {
  return Boolean(pending && !startupReady);
}
