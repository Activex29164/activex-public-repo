import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCode, decryptStream, fromBase64, readableToIterable } from '../../acx.js';
import { buildBundle, directorySource, githubSource } from '../bundle.mjs';
import { pickLatestApks } from '../lib/releases.js';

const CODE = 'Zk4M7q-Rt92xw-Hb6nPd-Yc3Lv8';
const FAST = { iterations: 1000, chunkSize: 128 };

async function* one(bytes) {
  yield bytes;
}

const memorySource = (apps) => async () =>
  apps.map((a) => ({ ...a, open: async () => one(a.bytes), size: a.bytes.length }));

async function openBundle(dir, manifest, index = 0) {
  const entry = manifest.apps[index];
  const bytes = new Uint8Array(await readFile(path.join(dir, entry.file)));
  const parts = await decryptStream(one(bytes), CODE);
  return Buffer.concat(parts);
}

test('bundles, verifies and decrypts what it wrote', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bundle-'));
  const apk = Buffer.from('PK-fake-apk-'.repeat(50));
  const manifest = await buildBundle({
    code: CODE,
    outDir: dir,
    source: memorySource([{ slug: 'microfinance', version: '1.2.0', name: 'm.apk', bytes: apk }]),
    ...FAST,
  });

  assert.equal(manifest.apps[0].file, 'files/microfinance-1.2.0.acx');
  assert.equal(manifest.apps[0].size, apk.length);
  assert.ok(await checkCode(CODE, manifest.kdf, manifest.verify));
  assert.equal(await checkCode('wrong-wrong-wrong-wrong-1', manifest.kdf, manifest.verify), false);
  assert.deepEqual(await openBundle(dir, manifest), apk);

  const onDisk = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(JSON.stringify(onDisk).includes(CODE), false);
  const raw = await readFile(path.join(dir, manifest.apps[0].file));
  assert.equal(raw.includes('fake-apk'), false);
});

test('refuses a short access code', async () => {
  await assert.rejects(
    buildBundle({ code: 'short', outDir: tmpdirSync(), source: memorySource([]), ...FAST }),
    /at least 20/,
  );
});

function tmpdirSync() {
  return path.join(tmpdir(), 'unused-bundle');
}

test('directory source picks the newest version per app', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apks-'));
  for (const n of ['activex-notes-1.2.0.apk', 'activex-notes-1.10.0.apk', 'rh-calculator-1.0.0.apk', 'evil-1.0.0.apk', 'readme.txt']) {
    await writeFile(path.join(dir, n), 'x');
  }
  const apps = await directorySource(dir)();
  assert.deepEqual(
    apps.map((a) => [a.slug, a.version]),
    [['activex-notes', '1.10.0'], ['rh-calculator', '1.0.0']],
  );
});

test('github source never sends the token to the storage host', async () => {
  const calls = [];
  const releases = [
    { tag_name: 'activex-store-v1.0.0', prerelease: false, assets: [{ id: 7, name: 's.apk', size: 4 }] },
  ];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/releases?per_page')) return new Response(JSON.stringify(releases));
    if (String(url).includes('/assets/7')) {
      return new Response(null, { status: 302, headers: { Location: 'https://objects.example/x' } });
    }
    return new Response('DATA');
  };
  const apps = await githubSource({ repo: 'o/r', token: 'ghp_secret', fetchImpl })();
  assert.equal(apps.length, 1);
  const chunks = [];
  for await (const c of await apps[0].open()) chunks.push(Buffer.from(c));
  assert.equal(Buffer.concat(chunks).toString(), 'DATA');
  const storage = calls.find((c) => c.url.startsWith('https://objects.example'));
  assert.equal(JSON.stringify(storage.init.headers).includes('ghp_'), false);
});

test('release picking ignores unknown slugs, drafts and non-APK assets', () => {
  const picked = pickLatestApks([
    { tag_name: 'unknown-v1.0.0', assets: [{ id: 1, name: 'a.apk' }] },
    { tag_name: 'activex-notes-v1.0.0', draft: true, assets: [{ id: 2, name: 'a.apk' }] },
    { tag_name: 'microfinance-v1.0.0', assets: [{ id: 3, name: 'notes.txt' }] },
  ]);
  assert.deepEqual(picked, []);
});

test('unchanged apps are reused only while the same code still opens them', async () => {
  const { loadPrevious } = await import('../bundle.mjs');
  const first = await mkdtemp(path.join(tmpdir(), 'first-'));
  const apk = Buffer.from('APK-v1-'.repeat(40));
  const apps = [{ slug: 'activex-notes', version: '1.0.0', name: 'n.apk', bytes: apk }];
  await buildBundle({ code: CODE, outDir: first, source: memorySource(apps), ...FAST });
  const before = await readFile(path.join(first, 'files/activex-notes-1.0.0.acx'));

  // Same code, same version: the exact same ciphertext is copied.
  const previous = await loadPrevious(first, CODE);
  assert.ok(previous);
  const second = await mkdtemp(path.join(tmpdir(), 'second-'));
  const manifest = await buildBundle({
    code: CODE, outDir: second, source: memorySource(apps), previous, ...FAST,
  });
  assert.deepEqual(await readFile(path.join(second, 'files/activex-notes-1.0.0.acx')), before);
  assert.equal(manifest.apps.length, 1);

  // A new version is encrypted fresh; the old one is not carried over.
  const third = await mkdtemp(path.join(tmpdir(), 'third-'));
  const next = await buildBundle({
    code: CODE, outDir: third, previous, ...FAST,
    source: memorySource([{ ...apps[0], version: '1.1.0' }]),
  });
  assert.deepEqual(next.apps.map((a) => a.version), ['1.1.0']);

  // After a code change nothing is reused.
  assert.equal(await loadPrevious(first, 'a-completely-different-code-1'), null);
  assert.equal(await loadPrevious(path.join(first, 'nope'), CODE), null);
  assert.equal(await loadPrevious(undefined, CODE), null);
});

test('build numbers in versions give URL-safe file names', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'plus-'));
  const manifest = await buildBundle({
    code: CODE,
    outDir: dir,
    source: memorySource([
      { slug: 'microfinance', version: '0.1.0+33', name: 'm.apk', bytes: Buffer.from('x'.repeat(20)) },
    ]),
    ...FAST,
  });
  assert.equal(manifest.apps[0].version, '0.1.0+33');
  assert.equal(manifest.apps[0].file, 'files/microfinance-0.1.0-33.acx');
  assert.deepEqual(await openBundle(dir, manifest), Buffer.from('x'.repeat(20)));
});
