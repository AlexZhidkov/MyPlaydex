import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { compactFileCache, createFileCacheStore } from '../src/file-cache.js';

describe('file-cache', () => {
  it('externalizes >8KB strings to .gz sidecars while keeping <=8KB inline and migrating legacy entries', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-file-cache-8k-'));
    const cachePath = path.join(tmpDir, 'cache.json');
    const legacy10k = 'L'.repeat(10 * 1024);
    const body10k = 'B'.repeat(10 * 1024);
    const body4k = 'S'.repeat(4 * 1024);

    try {
      await fs.writeFile(cachePath, JSON.stringify({
        legacy: { url: 'https://legacy.example.com', fetchedAt: '2026-12-01T00:00:00.000Z', body: legacy10k }
      }), 'utf8');

      const store = createFileCacheStore(cachePath);
      const legacyRead = await store.read('legacy');
      assert.equal(legacyRead.body, legacy10k);

      await store.write('over8k', {
        url: 'https://over.example.com',
        fetchedAt: '2026-12-01T01:00:00.000Z',
        body: body10k
      });
      await store.write('under8k', {
        url: 'https://under.example.com',
        fetchedAt: '2026-12-01T02:00:00.000Z',
        body: body4k
      });

      const indexJson = JSON.parse(await fs.readFile(cachePath, 'utf8'));
      assert.equal(indexJson.legacy.body, undefined);
      assert.ok(indexJson.legacy.bodyFile.endsWith('.body.gz'));
      assert.equal(indexJson.over8k.body, undefined);
      assert.ok(indexJson.over8k.bodyFile.endsWith('.body.gz'));
      assert.equal(indexJson.under8k.body, body4k);
      assert.equal(indexJson.under8k.bodyFile, undefined);

      const sidecars = await fs.readdir(`${cachePath}.d`);
      assert.equal(sidecars.length, 2);

      const reloaded = createFileCacheStore(cachePath);
      assert.equal((await reloaded.read('over8k')).body, body10k);
      assert.equal((await reloaded.read('under8k')).body, body4k);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prune supports strip mode (preserving metadata stub) and sweepOrphans', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-file-cache-prune-'));
    const cachePath = path.join(tmpDir, 'cache.json');
    const sidecarDir = `${cachePath}.d`;

    try {
      const store = createFileCacheStore(cachePath, { flushEvery: 10 });
      await store.write('org-expired', {
        url: 'https://fb.example.com/org-expired',
        fetchedAt: '2026-11-01T00:00:00.000Z',
        body: 'X'.repeat(10 * 1024),
        markdown: 'M'.repeat(10 * 1024),
        html: 'H'.repeat(10 * 1024)
      });
      await store.write('org-inline-expired', {
        url: 'https://fb.example.com/org-inline-expired',
        fetchedAt: '2026-11-01T00:00:00.000Z',
        body: 'small inline body'
      });
      await store.write('org-fresh', {
        url: 'https://fb.example.com/org-fresh',
        fetchedAt: '2026-12-20T00:00:00.000Z',
        body: 'F'.repeat(10 * 1024)
      });
      await store.write('event-expired', {
        url: 'https://fb.example.com/events/123',
        fetchedAt: '2026-11-01T00:00:00.000Z',
        body: 'E'.repeat(10 * 1024)
      });

      const orphanFile = path.join(sidecarDir, 'deadbeef.body.gz');
      await fs.writeFile(orphanFile, 'orphan-bytes');

      const result = await store.prune(({ key }) => {
        if (key === 'event-expired') return 'delete';
        if (key === 'org-expired' || key === 'org-inline-expired') return 'strip';
        return false;
      }, { sweepOrphans: true });

      assert.deepEqual(result, { removed: 1, stripped: 2, removedOrphanedSidecars: 1 });

      // Calling strip again on already-stripped entries should report stripped: 0
      const secondResult = await store.prune(({ key }) => (key === 'org-expired' || key === 'org-inline-expired' ? 'strip' : false));
      assert.deepEqual(secondResult, { removed: 0, stripped: 0, removedOrphanedSidecars: 0 });

      await store.flush();

      const indexJson = JSON.parse(await fs.readFile(cachePath, 'utf8'));
      assert.equal(indexJson['event-expired'], undefined);

      assert.deepEqual(indexJson['org-expired'], {
        url: 'https://fb.example.com/org-expired',
        fetchedAt: '2026-11-01T00:00:00.000Z'
      });
      assert.deepEqual(indexJson['org-inline-expired'], {
        url: 'https://fb.example.com/org-inline-expired',
        fetchedAt: '2026-11-01T00:00:00.000Z'
      });

      assert.ok(indexJson['org-fresh'].bodyFile);
      const remainingSidecars = await fs.readdir(sidecarDir);
      assert.deepEqual(remainingSidecars, [indexJson['org-fresh'].bodyFile]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('compactFileCache with loadBody: false prunes metadata and orphans without decompressing sidecars', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-file-cache-compact-'));
    const cachePath = path.join(tmpDir, 'cache.json');
    const sidecarDir = `${cachePath}.d`;

    try {
      await fs.mkdir(sidecarDir, { recursive: true });
      // Non-gzip dummy payload: if compactFileCache tried to gunzip it, it would throw and delete the entry
      await fs.writeFile(path.join(sidecarDir, 'keep.body.gz'), 'not-valid-gzip');
      await fs.writeFile(path.join(sidecarDir, 'expired.body.gz'), 'not-valid-gzip');
      await fs.writeFile(path.join(sidecarDir, 'orphan.body.gz'), 'orphan');

      await fs.writeFile(cachePath, JSON.stringify({
        keep: { url: 'https://keep.example.com', fetchedAt: '2026-12-20T00:00:00.000Z', bodyFile: 'keep.body.gz' },
        expired: { url: 'https://expired.example.com', fetchedAt: '2026-11-01T00:00:00.000Z', bodyFile: 'expired.body.gz' },
        missingSidecar: { url: 'https://missing.example.com', fetchedAt: '2026-12-20T00:00:00.000Z', bodyFile: 'gone.body.gz' }
      }), 'utf8');

      const seenBodies = [];
      const stats = await compactFileCache(
        cachePath,
        ({ key, entry, body }) => {
          seenBodies.push({ key, body });
          return entry.fetchedAt === '2026-11-01T00:00:00.000Z';
        },
        { loadBody: false }
      );

      assert.equal(stats.total, 3);
      assert.equal(stats.removed, 2);
      assert.equal(stats.removedOrphanedSidecars, 1);
      assert.equal(stats.remaining, 1);
      assert.deepEqual(seenBodies, [
        { key: 'keep', body: null },
        { key: 'expired', body: null }
      ]);

      const indexJson = JSON.parse(await fs.readFile(cachePath, 'utf8'));
      assert.deepEqual(Object.keys(indexJson), ['keep']);

      const remainingSidecars = await fs.readdir(sidecarDir);
      assert.deepEqual(remainingSidecars, ['keep.body.gz']);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
