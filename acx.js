// ACX1: chunked AES-256-GCM file encryption with a PBKDF2-derived key.
//
// This one module runs in Node (build time) and in the browser (download
// time) using only the standard Web Crypto API.
//
// File layout:
//   header (36 bytes): "ACX1" | iterations u32 | salt 16 | noncePrefix 8 | chunkSize u32
//   frames: each is AES-GCM(ciphertext || 16-byte tag) of up to chunkSize bytes
// Frame i uses nonce = noncePrefix || i (u32 BE). The additional data is the
// full header plus one byte that is 1 only for the last frame, so truncating,
// reordering or splicing frames makes decryption fail.

const MAGIC = [0x41, 0x43, 0x58, 0x31];
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;
const PREFIX_LENGTH = 8;
export const HEADER_LENGTH = 4 + 4 + SALT_LENGTH + PREFIX_LENGTH + 4;
export const DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const DEFAULT_ITERATIONS = 600000;
export const MAX_ITERATIONS = 5000000;
const VERIFY_MESSAGE = 'activex-verify-v1';

const encoder = new TextEncoder();

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pbkdf2Bits(code, salt, iterations) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
    throw new Error('Unsupported key-derivation cost.');
  }
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(code)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material,
      256,
    ),
  );
}

async function aesKey(code, salt, iterations) {
  const bits = await pbkdf2Bits(code, salt, iterations);
  return crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Public check value: HMAC(PBKDF2(code, salt), "activex-verify-v1"), base64. */
export async function makeVerifier(code, salt, iterations) {
  const bits = await pbkdf2Bits(code, salt, iterations);
  const key = await crypto.subtle.importKey(
    'raw',
    bits,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(VERIFY_MESSAGE));
  return toBase64(new Uint8Array(mac));
}

/** Checks a typed code against the manifest's `verify` block. */
export async function checkCode(code, kdf, verify) {
  const candidate = await makeVerifier(code, fromBase64(verify.salt), kdf.iterations);
  return constantTimeEqual(candidate, verify.hash);
}

function constantTimeEqual(a, b) {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

function writeHeader({ iterations, salt, noncePrefix, chunkSize }) {
  const header = new Uint8Array(HEADER_LENGTH);
  const view = new DataView(header.buffer);
  header.set(MAGIC, 0);
  view.setUint32(4, iterations);
  header.set(salt, 8);
  header.set(noncePrefix, 8 + SALT_LENGTH);
  view.setUint32(8 + SALT_LENGTH + PREFIX_LENGTH, chunkSize);
  return header;
}

function readHeader(header) {
  if (header.length < HEADER_LENGTH || MAGIC.some((b, i) => header[i] !== b)) {
    throw new Error('Not an encrypted Activex file.');
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const chunkSize = view.getUint32(8 + SALT_LENGTH + PREFIX_LENGTH);
  if (chunkSize < 1 || chunkSize > 64 * 1024 * 1024) {
    throw new Error('Corrupt file header.');
  }
  return {
    iterations: view.getUint32(4),
    salt: header.slice(8, 8 + SALT_LENGTH),
    noncePrefix: header.slice(8 + SALT_LENGTH, 8 + SALT_LENGTH + PREFIX_LENGTH),
    chunkSize,
  };
}

function frameParams(header, noncePrefix, index, isLast) {
  const iv = new Uint8Array(12);
  iv.set(noncePrefix, 0);
  new DataView(iv.buffer).setUint32(PREFIX_LENGTH, index);
  const additionalData = new Uint8Array(header.length + 1);
  additionalData.set(header, 0);
  additionalData[header.length] = isLast ? 1 : 0;
  return { name: 'AES-GCM', iv, additionalData, tagLength: TAG_LENGTH * 8 };
}

/** Accumulates incoming chunks and hands back exact-size slices. */
class ByteQueue {
  constructor() {
    this.parts = [];
    this.length = 0;
  }

  push(bytes) {
    if (bytes.length === 0) return;
    this.parts.push(bytes);
    this.length += bytes.length;
  }

  take(count) {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const part = this.parts[0];
      const n = Math.min(part.length, count - filled);
      out.set(part.subarray(0, n), filled);
      filled += n;
      if (n === part.length) this.parts.shift();
      else this.parts[0] = part.subarray(n);
    }
    this.length -= count;
    return out;
  }
}

/**
 * Encrypts an async iterable of bytes. Yields the header first, then frames.
 * Options exist mainly so tests can use small values.
 */
export async function* encryptStream(
  source,
  code,
  { iterations = DEFAULT_ITERATIONS, chunkSize = DEFAULT_CHUNK_SIZE } = {},
) {
  const salt = randomBytes(SALT_LENGTH);
  const noncePrefix = randomBytes(PREFIX_LENGTH);
  const header = writeHeader({ iterations, salt, noncePrefix, chunkSize });
  const key = await aesKey(code, salt, iterations);
  yield header;

  const queue = new ByteQueue();
  let index = 0;
  const seal = async (plain, isLast) =>
    new Uint8Array(
      await crypto.subtle.encrypt(frameParams(header, noncePrefix, index++, isLast), key, plain),
    );

  for await (const piece of source) {
    queue.push(piece);
    // Only seal a full chunk once more data exists, so the last one is known.
    while (queue.length > chunkSize) {
      yield await seal(queue.take(chunkSize), false);
    }
  }
  yield await seal(queue.take(queue.length), true);
}

/** Decrypts an async iterable of bytes into plaintext parts. */
export async function decryptStream(source, code, onProgress) {
  const queue = new ByteQueue();
  let header = null;
  let params = null;
  let key = null;
  let index = 0;
  const parts = [];
  let total = 0;

  const open = async (frame, isLast) => {
    try {
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          frameParams(header, params.noncePrefix, index++, isLast),
          key,
          frame,
        ),
      );
      parts.push(plain);
      total += plain.length;
      onProgress?.(total);
    } catch {
      throw new Error('Wrong access code, or the file is damaged.');
    }
  };

  for await (const piece of source) {
    queue.push(piece);
    if (!header) {
      if (queue.length < HEADER_LENGTH) continue;
      header = queue.take(HEADER_LENGTH);
      params = readHeader(header);
      key = await aesKey(code, params.salt, params.iterations);
    }
    const frameSize = params.chunkSize + TAG_LENGTH;
    while (queue.length > frameSize) {
      await open(queue.take(frameSize), false);
    }
  }

  if (!header) throw new Error('Not an encrypted Activex file.');
  if (queue.length < TAG_LENGTH) throw new Error('The file is truncated.');
  await open(queue.take(queue.length), true);
  return parts;
}

/** Adapts a browser ReadableStream to an async iterable. */
export async function* readableToIterable(stream) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Encrypts a small in-memory payload (e.g. the catalog JSON). */
export async function encryptBytes(bytes, code, options) {
  async function* one() {
    yield bytes;
  }
  const out = [];
  let length = 0;
  for await (const part of encryptStream(one(), code, options)) {
    out.push(part);
    length += part.length;
  }
  const joined = new Uint8Array(length);
  let at = 0;
  for (const part of out) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** Decrypts an async iterable (or a single Uint8Array) into one Uint8Array. */
export async function decryptToBytes(source, code) {
  async function* one() {
    yield source;
  }
  const parts = await decryptStream(source instanceof Uint8Array ? one() : source, code);
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}
