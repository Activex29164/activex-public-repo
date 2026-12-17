#!/usr/bin/env node
// Builds the encrypted download bundle for the public site.
//
//   ACCESS_CODE=... RELEASES_TOKEN=... node tools/bundle.mjs --out _site
//   ACCESS_CODE=... node tools/bundle.mjs --out _site --from-dir ./apks
//
// --from-dir expects files named <slug>-<version>.apk (e.g. microfinance-1.2.0.apk).
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ITERATIONS,
  checkCode,
  encryptStream,
  makeVerifier,
  randomBytes,
  readableToIterable,
  toBase64,
} from '../acx.js';
import { APP_SLUGS, compareVersions, pickLatestApks } from './lib/releases.js';

export const MIN_CODE_LENGTH = 20;
const USER_AGENT = 'activex-bundle';

/** Latest stable APK per app from the private GitHub releases. */
export function githubSource({ repo, token, fetchImpl = fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  return async () => {
    const response = await fetchImpl(
      `https://api.github.com/repos/${repo}/releases?per_page=100`,
      { headers: { ...headers, Accept: 'application/vnd.github+json' } },
    );
    if (!response.ok) {
      throw new Error(`Could not list releases (HTTP ${response.status}).`);
    }
    return pickLatestApks(await response.json()).map((app) => ({
      ...app,
      open: async () => {
        // The token goes only to api.github.com, never to the storage host.
        let res = await fetchImpl(
          `https://api.github.com/repos/${repo}/releases/assets/${app.assetId}`,
          { headers: { ...headers, Accept: 'application/octet-stream' }, redirect: 'manual' },
        );
        if (res.status >= 300 && res.status < 400) {
          res = await fetchImpl(res.headers.get('Location'), {
            headers: { 'User-Agent': USER_AGENT },
          });
        }
        if (!res.ok || !res.body) {
          throw new Error(`Could not download ${app.name} (HTTP ${res.status}).`);
        }
        return readableToIterable(res.body);
      },
    }));
  };
}

/** Latest APK per app from a local folder of <slug>-<version>.apk files. */
export function directorySource(dir) {
  return async () => {
    const best = new Map();
    for (const name of await readdir(dir)) {
      const match = /^(.+)-(\d[^/\\]*)\.apk$/i.exec(name);
      if (!match || !APP_SLUGS.includes(match[1])) continue;
      const [, slug, version] = match;
      const current = best.get(slug);
      if (!current || compareVersions(version, current.version) > 0) {
        best.set(slug, { slug, version, name });
      }
    }
    return Promise.all(
      APP_SLUGS.filter((slug) => best.has(slug)).map(async (slug) => {
        const app = best.get(slug);
        const file = path.join(dir, app.name);
        return {
          ...app,
          size: (await stat(file)).size,
          open: async () => createReadStream(file),
        };
      }),
    );
  };
}

/**
 * Loads a previously published site so unchanged apps are copied instead of
 * re-encrypted (keeps pushes small). Only reused when the same access code
 * still opens it; after a code change everything is re-encrypted.
 */
export async function loadPrevious(dir, code) {
  if (!dir) return null;
  try {
    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    if (!(await checkCode(code, manifest.kdf, manifest.verify))) return null;
    return { dir, manifest };
  } catch {
    return null;
  }
}

export async function buildBundle({
  code,
  outDir,
  source,
  previous = null,
  iterations = DEFAULT_ITERATIONS,
  chunkSize,
  now = new Date(),
}) {
  if (typeof code !== 'string' || code.length < MIN_CODE_LENGTH) {
    throw new Error(`ACCESS_CODE must be at least ${MIN_CODE_LENGTH} characters.`);
  }
  const apps = await source();
  await mkdir(path.join(outDir, 'files'), { recursive: true });

  const entries = [];
  for (const app of apps) {
    const file = `files/${app.slug}-${app.version.replace(/[^A-Za-z0-9.-]/g, "-")}.acx`;
    const old = previous?.manifest.apps.find(
      (item) => item.slug === app.slug && item.version === app.version,
    );
    if (old) {
      try {
        await copyFile(path.join(previous.dir, old.file), path.join(outDir, file));
        entries.push({ ...old, file, size: app.size ?? old.size });
        console.log(`Reused ${app.slug} ${app.version}`);
        continue;
      } catch {
        // Missing file: fall through and encrypt again.
      }
    }
    const handle = await open(path.join(outDir, file), 'w');
    let written = 0;
    try {
      for await (const part of encryptStream(await app.open(), code, { iterations, chunkSize })) {
        await handle.write(part);
        written += part.length;
      }
    } finally {
      await handle.close();
    }
    entries.push({
      slug: app.slug,
      version: app.version,
      size: app.size ?? null,
      encryptedSize: written,
      file,
    });
    console.log(`Encrypted ${app.slug} ${app.version} (${written} bytes)`);
  }

  const salt = randomBytes(16);
  const manifest = {
    schema: 1,
    generatedAt: now.toISOString(),
    kdf: { name: 'PBKDF2-SHA256', iterations },
    verify: { salt: toBase64(salt), hash: await makeVerifier(code, salt, iterations) },
    apps: entries,
  };
  await writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = arg('out') ?? '_site';
  const fromDir = arg('from-dir');
  const source = fromDir
    ? directorySource(fromDir)
    : githubSource({
        repo: process.env.RELEASES_REPO,
        token: process.env.RELEASES_TOKEN,
      });
  if (!fromDir && (!process.env.RELEASES_REPO || !process.env.RELEASES_TOKEN)) {
    console.error('Set RELEASES_REPO and RELEASES_TOKEN, or use --from-dir.');
    process.exit(2);
  }
  try {
    const code = process.env.ACCESS_CODE;
    const previous = await loadPrevious(arg('reuse'), code);
    const manifest = await buildBundle({ code, outDir, source, previous });
    console.log(`Done: ${manifest.apps.length} app(s) in ${outDir}`);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}
