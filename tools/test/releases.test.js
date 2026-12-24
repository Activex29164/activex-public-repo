import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareVersions, parseTag, pickLatestApks } from '../lib/releases.js';

test('build numbers break ties and versions stay numeric', () => {
  assert.equal(compareVersions('0.1.0+33', '0.1.0+32'), 1);
  assert.equal(compareVersions('0.1.0+9', '0.1.0+10'), -1);
  assert.equal(compareVersions('0.1.0+5', '0.1.0+5'), 0);
  assert.equal(compareVersions('0.2.0+1', '0.1.0+99'), 1);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.0-rc1', '1.0.0'), 0);
});

test('the newest build wins regardless of release order', () => {
  const rel = (build) => ({
    tag_name: `microfinance-v0.1.0+${build}`,
    prerelease: false,
    assets: [{ id: build, name: 'm.apk', size: 1 }],
  });
  for (const order of [[31, 33, 32], [33, 32, 31], [32, 31, 33]]) {
    const picked = pickLatestApks(order.map(rel));
    assert.equal(picked[0].version, '0.1.0+33');
    assert.equal(picked[0].assetId, 33);
  }
  assert.deepEqual(parseTag('microfinance-v0.1.0+33'), {
    slug: 'microfinance',
    version: '0.1.0+33',
  });
});

test('Ghar Guide releases are included in the store app list', () => {
  const picked = pickLatestApks([
    {
      tag_name: 'ghar-guide-v1.0.0+42',
      prerelease: false,
      assets: [{ id: 42, name: 'ghar-guide-1.0.0.apk', size: 100 }],
    },
  ]);
  assert.deepEqual(picked.map(({ slug, version }) => ({ slug, version })), [
    { slug: 'ghar-guide', version: '1.0.0+42' },
  ]);
});
