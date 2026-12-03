import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectionCache, DEFAULT_TTL_MS } from '../src/mcp/cache.js';

describe('MCP Collection TTL Cache', () => {
  it('lazily loads a collection on first access and caches for 10 minutes', async () => {
    let currentTime = 1_000_000;
    let loadCalls = 0;
    const sampleDocs = [{ id: 'act-1', title: 'Social Tennis' }];

    const cache = createCollectionCache({
      now: () => currentTime,
      loadCollection: async (name) => {
        loadCalls += 1;
        assert.equal(name, 'activities');
        return sampleDocs;
      }
    });

    assert.equal(DEFAULT_TTL_MS, 10 * 60 * 1000);
    assert.equal(loadCalls, 0);

    const first = await cache.get('activities');
    assert.deepEqual(first, sampleDocs);
    assert.equal(loadCalls, 1);

    // Within 10-minute TTL: returns cached value without reloading
    currentTime += 9 * 60 * 1000 + 59_000;
    const second = await cache.get('activities');
    assert.deepEqual(second, sampleDocs);
    assert.equal(loadCalls, 1);

    // At or past 10-minute TTL: reloads from loader
    currentTime += 1_000;
    const third = await cache.get('activities');
    assert.deepEqual(third, sampleDocs);
    assert.equal(loadCalls, 2);
  });

  it('deduplicates concurrent in-flight loads for the same collection', async () => {
    let loadCalls = 0;
    let resolveLoad;
    const pendingPromise = new Promise((resolve) => {
      resolveLoad = resolve;
    });

    const cache = createCollectionCache({
      loadCollection: async () => {
        loadCalls += 1;
        return pendingPromise;
      }
    });

    const p1 = cache.get('activities');
    const p2 = cache.get('activities');
    assert.equal(loadCalls, 1);

    resolveLoad([{ id: 'act-1' }]);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, [{ id: 'act-1' }]);
    assert.deepEqual(r2, [{ id: 'act-1' }]);
    assert.equal(loadCalls, 1);
  });

  it('does not cache rejected loads so subsequent calls can retry', async () => {
    let loadCalls = 0;
    const cache = createCollectionCache({
      loadCollection: async () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          throw new Error('Firestore unavailable');
        }
        return [{ id: 'act-recovered' }];
      }
    });

    await assert.rejects(() => cache.get('activities'), /Firestore unavailable/);
    const recovered = await cache.get('activities');
    assert.deepEqual(recovered, [{ id: 'act-recovered' }]);
    assert.equal(loadCalls, 2);
  });
});
