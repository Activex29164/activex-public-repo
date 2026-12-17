#!/usr/bin/env node
// Builds the encrypted download bundle for the public site.
//
//   ACCESS_CODE=... RELEASES_TOKEN=... RELEASES_REPO=owner/repo \
//     node tools/bundle.mjs --out _site [--reuse prev] [--catalog catalog.json --icons dir]
//   ACCESS_CODE=... node tools/bundle.mjs --out _site --from-dir ./apks
//
// Everything descriptive (app names, descriptions, icons, page text, versions,
// real file names) goes into ONE encrypted catalog. The public manifest only
// holds the key-derivation settings and a check value for the access code.
//
// --from-dir expects files named <slug>-<version>.apk (e.g. microfinance-1.2.0.apk).
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ITERATIONS,
  checkCode,
  decryptToBytes,
  encryptBytes,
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
    if (Array.isArray(manifest.apps)) {
      return { dir, apps: manifest.apps }; // older, unencrypted catalog format
    }
    const bytes = new Uint8Array(await readFile(path.join(dir, manifest.catalog)));
    const catalog = JSON.parse(new TextDecoder().decode(await decryptToBytes(bytes, code)));
    return { dir, apps: catalog.apps };
  } catch {
    return null;
  }
}

/**
 * Reads the private page text and per-app details. Keep this file in the
 * private repo so nothing about the apps appears in the public source.
 *   { view: {...}, apps: { <slug>: { name, description, accent, icon } } }
 * Icon file names are resolved against iconsDir and embedded as base64.
 */
export async function loadCatalogMeta(file, iconsDir) {
  if (!file) return { view: {}, apps: {} };
  const meta = JSON.parse(await readFile(file, 'utf8'));
  const apps = {};
  for (const [slug, info] of Object.entries(meta.apps ?? {})) {
    const entry = { ...info };
    if (info.icon && iconsDir) {
      const bytes = await readFile(path.join(iconsDir, path.basename(info.icon)));
      entry.icon = { mime: 'image/png', base64: toBase64(new Uint8Array(bytes)) };
    } else {
      delete entry.icon;
    }
    apps[slug] = entry;
  }
  return { view: meta.view ?? {}, apps };
}

const randomName = () =>
  Array.from(randomBytes(8), (b) => b.toString(16).padStart(2, '0')).join('');

export async function buildBundle({
  code,
  outDir,
  source,
  previous = null,
  catalogMeta = { view: {}, apps: {} },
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
    const info = catalogMeta.apps[app.slug] ?? {};
    const details = {
      slug: app.slug,
      name: info.name ?? app.slug,
      description: info.description ?? '',
      accent: info.accent ?? null,
      icon: info.icon ?? null,
      version: app.version,
      size: app.size ?? null,
    };

    const old = previous?.apps.find(
      (item) => item.slug === app.slug && item.version === app.version,
    );
    if (old) {
      try {
        // Keep names that are already random; rename anything that could reveal
        // the app (e.g. files published by an older version of this tool).
        const keep = /^files\/[0-9a-f]{16}\.acx$/.test(old.file);
        const file = keep ? old.file : `files/${randomName()}.acx`;
        await copyFile(path.join(previous.dir, old.file), path.join(outDir, file));
        entries.push({ ...details, encryptedSize: old.encryptedSize, file });
        console.log(`Reused ${app.slug} ${app.version}`);
        continue;
      } catch {
        // Missing file: fall through and encrypt again.
      }
    }

    // Random file names so the public file list reveals nothing about the apps.
    const file = `files/${randomName()}.acx`;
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
    entries.push({ ...details, encryptedSize: written, file });
    console.log(`Encrypted ${app.slug} ${app.version} (${written} bytes)`);
  }

  const catalog = { schema: 1, view: catalogMeta.view, apps: entries };
  await writeFile(
    path.join(outDir, 'catalog.acx'),
    await encryptBytes(new TextEncoder().encode(JSON.stringify(catalog)), code, {
      iterations,
      chunkSize,
    }),
  );

  const salt = randomBytes(16);
  const manifest = {
    schema: 1,
    generatedAt: now.toISOString(),
    kdf: { name: 'PBKDF2-SHA256', iterations },
    verify: { salt: toBase64(salt), hash: await makeVerifier(code, salt, iterations) },
    catalog: 'catalog.acx',
  };
  await writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { manifest, catalog };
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
    const catalogMeta = await loadCatalogMeta(arg('catalog'), arg('icons'));
    const { catalog } = await buildBundle({ code, outDir, source, previous, catalogMeta });
    console.log(`Done: ${catalog.apps.length} app(s) in ${outDir}`);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}
