import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCode, decryptToBytes } from '../../acx.js';
import {
  buildBundle,
  directorySource,
  githubSource,
  loadCatalogMeta,
  loadPrevious,
} from '../bundle.mjs';
import { pickLatestApks } from '../lib/releases.js';

const CODE = 'Zk4M7q-Rt92xw-Hb6nPd-Yc3Lv8';
const FAST = { iterations: 1000, chunkSize: 128 };

async function* one(bytes) {
  yield bytes;
}

const memorySource = (apps) => async () =>
  apps.map((a) => ({ ...a, open: async () => one(a.bytes), size: a.bytes.length }));

const tmp = (prefix) => mkdtemp(path.join(tmpdir(), prefix));

async function decryptFile(file, code = CODE) {
  return decryptToBytes(new Uint8Array(await readFile(file)), code);
}

async function readCatalog(dir) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const bytes = await decryptFile(path.join(dir, manifest.catalog));
  return { manifest, catalog: JSON.parse(new TextDecoder().decode(bytes)) };
}

const META = {
  view: { tagline: 'Private tagline', steps: ['one', 'two'] },
  apps: {
    microfinance: { name: 'Secret Lender', description: 'Hidden description', accent: '#0d9488' },
  },
};

test('bundles, verifies and decrypts what it wrote', async () => {
  const dir = await tmp('bundle-');
  const apk = Buffer.from('PK-fake-apk-'.repeat(50));
  const { manifest, catalog } = await buildBundle({
    code: CODE,
    outDir: dir,
    source: memorySource([{ slug: 'microfinance', version: '1.2.0', name: 'm.apk', bytes: apk }]),
    catalogMeta: META,
    ...FAST,
  });

  assert.ok(await checkCode(CODE, manifest.kdf, manifest.verify));
  assert.equal(await checkCode('wrong-wrong-wrong-wrong-1', manifest.kdf, manifest.verify), false);

  const entry = catalog.apps[0];
  assert.equal(entry.name, 'Secret Lender');
  assert.equal(entry.version, '1.2.0');
  assert.equal(entry.size, apk.length);
  assert.deepEqual(Buffer.from(await decryptFile(path.join(dir, entry.file))), apk);
});

test('the public files reveal nothing about the apps or the code', async () => {
  const dir = await tmp('private-');
  await buildBundle({
    code: CODE,
    outDir: dir,
    source: memorySource([
      { slug: 'microfinance', version: '1.2.0', name: 'm.apk', bytes: Buffer.from('SECRET-APK-BYTES'.repeat(20)) },
    ]),
    catalogMeta: META,
    ...FAST,
  });

  const names = [
    'manifest.json',
    'catalog.acx',
    ...(await readdir(path.join(dir, 'files'))).map((f) => `files/${f}`),
  ];
  for (const name of names) {
    const raw = Buffer.from(await readFile(path.join(dir, name)));
    for (const secret of ['Secret Lender', 'Hidden description', 'Private tagline', 'microfinance', CODE, 'SECRET-APK']) {
      assert.equal(raw.includes(secret), false, `${name} leaks "${secret}"`);
    }
  }
  // File names are random, not <slug>-<version>.
  const files = await readdir(path.join(dir, 'files'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{16}\.acx$/);

  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), ['catalog', 'generatedAt', 'kdf', 'schema', 'verify']);
});

test('the catalog cannot be opened with the wrong code', async () => {
  const dir = await tmp('wrong-');
  await buildBundle({
    code: CODE,
    outDir: dir,
    source: memorySource([]),
    catalogMeta: META,
    ...FAST,
  });
  await assert.rejects(decryptFile(path.join(dir, 'catalog.acx'), 'another-wrong-code-12345'), /Wrong access code/);
});

test('refuses a short access code', async () => {
  await assert.rejects(
    buildBundle({ code: 'short', outDir: path.join(tmpdir(), 'unused-bundle'), source: memorySource([]), ...FAST }),
    /at least 20/,
  );
});

test('directory source picks the newest version per app', async () => {
  const dir = await tmp('apks-');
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
  const first = await tmp('first-');
  const apk = Buffer.from('APK-v1-'.repeat(40));
  const apps = [{ slug: 'activex-notes', version: '1.0.0', name: 'n.apk', bytes: apk }];
  const built = await buildBundle({ code: CODE, outDir: first, source: memorySource(apps), ...FAST });
  const oldFile = built.catalog.apps[0].file;
  const before = await readFile(path.join(first, oldFile));

  // Same code, same version: the exact same ciphertext (and file name) is kept.
  const previous = await loadPrevious(first, CODE);
  assert.ok(previous);
  const second = await tmp('second-');
  const again = await buildBundle({
    code: CODE, outDir: second, source: memorySource(apps), previous, catalogMeta: META, ...FAST,
  });
  assert.equal(again.catalog.apps[0].file, oldFile);
  assert.deepEqual(await readFile(path.join(second, oldFile)), before);

  // A new version is encrypted fresh under a new random name.
  const third = await tmp('third-');
  const next = await buildBundle({
    code: CODE, outDir: third, previous, ...FAST,
    source: memorySource([{ ...apps[0], version: '1.1.0' }]),
  });
  assert.deepEqual(next.catalog.apps.map((a) => a.version), ['1.1.0']);
  assert.notEqual(next.catalog.apps[0].file, oldFile);

  // After a code change, or with no/invalid previous site, nothing is reused.
  assert.equal(await loadPrevious(first, 'a-completely-different-code-1'), null);
  assert.equal(await loadPrevious(path.join(first, 'nope'), CODE), null);
  assert.equal(await loadPrevious(undefined, CODE), null);
});

test('loadCatalogMeta embeds icons and tolerates a missing file', async () => {
  const dir = await tmp('meta-');
  await writeFile(path.join(dir, 'icon.png'), Buffer.from([137, 80, 78, 71]));
  await writeFile(
    path.join(dir, 'catalog.json'),
    JSON.stringify({ view: { tagline: 't' }, apps: { microfinance: { name: 'M', icon: 'icon.png' } } }),
  );
  const meta = await loadCatalogMeta(path.join(dir, 'catalog.json'), dir);
  assert.equal(meta.view.tagline, 't');
  assert.equal(meta.apps.microfinance.icon.mime, 'image/png');
  assert.equal(meta.apps.microfinance.icon.base64, 'iVBORw==');
  assert.deepEqual(await loadCatalogMeta(undefined, undefined), { view: {}, apps: {} });
});

test('an older bundle with an inline app list can still be reused', async () => {
  const { makeVerifier, randomBytes, toBase64 } = await import('../../acx.js');
  const dir = await tmp('legacy-');
  const salt = randomBytes(16);
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      kdf: { iterations: 1000 },
      verify: { salt: toBase64(salt), hash: await makeVerifier(CODE, salt, 1000) },
      apps: [{ slug: 'activex-notes', version: '1.0.0', file: 'files/old.acx' }],
    }),
  );
  const previous = await loadPrevious(dir, CODE);
  assert.equal(previous.apps[0].file, 'files/old.acx');
});

test('reusing a file with a revealing name renames it to a random one', async () => {
  const { makeVerifier, randomBytes, toBase64, encryptBytes } = await import('../../acx.js');
  const prev = await tmp('legacy-names-');
  await mkdir(path.join(prev, 'files'));
  const salt = randomBytes(16);
  const cipher = await encryptBytes(Buffer.from('APK-DATA'), CODE, FAST);
  await writeFile(path.join(prev, 'files/activex-notes-1.0.0.acx'), cipher);
  await writeFile(
    path.join(prev, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      kdf: { iterations: 1000 },
      verify: { salt: toBase64(salt), hash: await makeVerifier(CODE, salt, 1000) },
      apps: [{ slug: 'activex-notes', version: '1.0.0', file: 'files/activex-notes-1.0.0.acx', encryptedSize: cipher.length }],
    }),
  );

  const out = await tmp('renamed-');
  const previous = await loadPrevious(prev, CODE);
  const { catalog } = await buildBundle({
    code: CODE,
    outDir: out,
    previous,
    source: memorySource([{ slug: 'activex-notes', version: '1.0.0', name: 'n.apk', bytes: Buffer.from('APK-DATA') }]),
    ...FAST,
  });
  assert.match(catalog.apps[0].file, /^files\/[0-9a-f]{16}\.acx$/);
  assert.deepEqual(new Uint8Array(await readFile(path.join(out, catalog.apps[0].file))), cipher); // reused, not re-encrypted
  assert.deepEqual(await readdir(path.join(out, 'files')), [path.basename(catalog.apps[0].file)]);
});
