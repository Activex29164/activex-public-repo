import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkCode,
  decryptStream,
  encryptStream,
  fromBase64,
  makeVerifier,
  randomBytes,
  toBase64,
} from '../../acx.js';

const CODE = 'k7Hq-92Lm-Pw3x-Zt8d-Rb5n';
const FAST = { iterations: 1000, chunkSize: 64 };

async function* pieces(bytes, size) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

async function collect(iterable) {
  const out = [];
  for await (const part of iterable) out.push(part);
  const joined = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of out) {
    joined.set(p, at);
    at += p.length;
  }
  return joined;
}

const encrypt = (plain, opts = FAST, size = 17) =>
  collect(encryptStream(pieces(plain, size), CODE, opts));
const decrypt = async (cipher, code = CODE, size = 23) =>
  collect(
    (async function* () {
      for (const part of await decryptStream(pieces(cipher, size), code)) yield part;
    })(),
  );

test('round-trips across many frames with awkward piece sizes', async () => {
  for (const length of [0, 1, 63, 64, 65, 128, 1000]) {
    const plain = randomBytes(length);
    assert.deepEqual(await decrypt(await encrypt(plain)), plain, `length ${length}`);
  }
});

test('ciphertext does not contain the plaintext', async () => {
  const plain = new TextEncoder().encode('SECRET-APK-CONTENT'.repeat(10));
  const cipher = await encrypt(plain);
  assert.equal(Buffer.from(cipher).includes('SECRET-APK'), false);
});

test('a wrong code fails', async () => {
  const cipher = await encrypt(randomBytes(300));
  await assert.rejects(decrypt(cipher, 'not-the-right-code-at-all'), /Wrong access code/);
});

test('flipping any byte is detected', async () => {
  const cipher = await encrypt(randomBytes(200));
  for (const at of [40, 100, cipher.length - 1]) {
    const bad = cipher.slice();
    bad[at] ^= 1;
    await assert.rejects(decrypt(bad), /Wrong access code|damaged/);
  }
});

test('truncation, dropped frames and reordering are detected', async () => {
  const frame = 64 + 16;
  const cipher = await encrypt(randomBytes(300));
  await assert.rejects(decrypt(cipher.slice(0, cipher.length - frame)), /damaged|truncated/);
  await assert.rejects(decrypt(cipher.slice(0, cipher.length - 5)), /damaged|truncated/);

  const header = cipher.slice(0, 36);
  const f1 = cipher.slice(36, 36 + frame);
  const f2 = cipher.slice(36 + frame, 36 + 2 * frame);
  const rest = cipher.slice(36 + 2 * frame);
  const swapped = new Uint8Array([...header, ...f2, ...f1, ...rest]);
  await assert.rejects(decrypt(swapped), /damaged/);
});

test('garbage and tiny inputs are rejected cleanly', async () => {
  await assert.rejects(decrypt(randomBytes(100)), /Not an encrypted/);
  await assert.rejects(decrypt(new Uint8Array(0)), /Not an encrypted/);
});

test('an absurd iteration count in the header is refused', async () => {
  const cipher = await encrypt(randomBytes(10));
  new DataView(cipher.buffer).setUint32(4, 4_000_000_000);
  await assert.rejects(decrypt(cipher), /Unsupported key-derivation cost/);
});

test('each encryption uses a fresh salt and nonce', async () => {
  const plain = randomBytes(50);
  const a = await encrypt(plain);
  const b = await encrypt(plain);
  assert.notDeepEqual(a.slice(8, 36), b.slice(8, 36));
});

test('verifier accepts the right code only', async () => {
  const salt = randomBytes(16);
  const kdf = { iterations: 1000 };
  const verify = { salt: toBase64(salt), hash: await makeVerifier(CODE, salt, 1000) };
  assert.equal(await checkCode(CODE, kdf, verify), true);
  assert.equal(await checkCode(CODE + 'x', kdf, verify), false);
  assert.equal(await checkCode('', kdf, verify), false);
  assert.deepEqual(fromBase64(toBase64(salt)), salt);
});

test('small payloads round-trip with encryptBytes/decryptToBytes', async () => {
  const { encryptBytes, decryptToBytes } = await import('../../acx.js');
  const payload = new TextEncoder().encode(JSON.stringify({ hello: 'catalog', n: 1 }));
  const sealed = await encryptBytes(payload, CODE, FAST);
  assert.deepEqual(await decryptToBytes(sealed, CODE), payload);
  await assert.rejects(decryptToBytes(sealed, 'wrong-wrong-wrong-wrong-1'), /Wrong access code/);
});
