/** Slugs the Worker is allowed to serve. Anything else is refused. */
export const APP_SLUGS = [
  'activex-store',
  'activex-expenses',
  'activex-notes',
  'microfinance',
  'rh-calculator',
  'ghar-guide',
];

/** "activex-store-v1.2.3" -> { slug: "activex-store", version: "1.2.3" } */
export function parseTag(tag) {
  const index = tag.lastIndexOf('-v');
  if (index <= 0 || index + 2 >= tag.length) {
    return null;
  }
  const version = tag.slice(index + 2);
  if (!/^\d/.test(version)) {
    return null;
  }
  return { slug: tag.slice(0, index), version };
}

/**
 * Numeric, segment-wise version compare. A "-rc1" style suffix is ignored and
 * a "+build" number breaks ties (0.1.0+33 is newer than 0.1.0+32).
 */
export function compareVersions(a, b) {
  const split = (v) => {
    const [main, build = '0'] = v.split('+');
    return {
      parts: main
        .split('-')[0]
        .split('.')
        .map((n) => Number.parseInt(n, 10) || 0),
      build: Number.parseInt(build, 10) || 0,
    };
  };
  const left = split(a);
  const right = split(b);
  const length = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < length; i++) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  return Math.sign(left.build - right.build);
}

/**
 * Picks the newest stable APK per allowed slug from a GitHub releases list.
 * Falls back to a prerelease only when an app has no stable build.
 */
export function pickLatestApks(releases, allowedSlugs = APP_SLUGS) {
  const best = new Map();
  for (const release of Array.isArray(releases) ? releases : []) {
    if (release?.draft) continue;
    const parsed = parseTag(String(release?.tag_name ?? ''));
    if (!parsed || !allowedSlugs.includes(parsed.slug)) continue;
    const asset = (release.assets ?? []).find((a) =>
      String(a?.name ?? '').toLowerCase().endsWith('.apk'),
    );
    if (!asset) continue;

    const candidate = {
      slug: parsed.slug,
      version: parsed.version,
      prerelease: Boolean(release.prerelease),
      name: asset.name,
      size: asset.size ?? 0,
      assetId: asset.id,
      publishedAt: release.published_at ?? null,
    };
    const current = best.get(parsed.slug);
    if (
      !current ||
      (current.prerelease && !candidate.prerelease) ||
      (current.prerelease === candidate.prerelease &&
        compareVersions(candidate.version, current.version) > 0)
    ) {
      best.set(parsed.slug, candidate);
    }
  }
  return allowedSlugs.filter((s) => best.has(s)).map((s) => best.get(s));
}

