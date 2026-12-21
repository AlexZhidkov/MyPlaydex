import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileCacheStore } from '../src/file-cache.js';
import {
  createFirecrawlClient,
  createFirecrawlClientFromEnv,
  isFirecrawlHealthOk,
  isHardDeadDomainError,
  isLocalSidecarUnavailableError
} from '../src/firecrawl-client.js';

test('createFirecrawlClient returns null when baseUrl is missing or invalid', () => {
  assert.equal(createFirecrawlClient({}), null);
  assert.equal(createFirecrawlClient({ baseUrl: '' }), null);
  assert.equal(createFirecrawlClient({ baseUrl: 'not-a-url' }), null);
  assert.equal(createFirecrawlClient({ baseUrl: 'ftp://127.0.0.1:3002' }), null);
  assert.equal(createFirecrawlClientFromEnv({}), null);
});

test('createFirecrawlClient enforces serial execution (concurrency = 1), jittered pacing, and auth headers', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const sleeps = [];
  const seenAuth = [];

  const fetchFn = async (url, init) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    seenAuth.push(init?.headers?.Authorization ?? null);
    await new Promise(resolve => setTimeout(resolve, 15));
    inFlight -= 1;

    return {
      ok: true,
      status: 200,
      async json() {
        return {
          success: true,
          data: {
            html: '<html><body><a href="https://www.facebook.com/TestClub">FB</a></body></html>',
            links: ['https://www.facebook.com/TestClub'],
            markdown: 'Test'
          }
        };
      }
    };
  };

  const client = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002/',
    token: 'secret-token',
    fetchFn,
    sleepFn: async (ms) => { sleeps.push(ms); },
    randomFn: () => 0.5, // factor = 1.0
    delayMs: 1000
  });

  assert.equal(client.baseUrl, 'http://127.0.0.1:3002');

  const [r1, r2, r3] = await Promise.all([
    client.scrape('https://one.example.com'),
    client.scrape('https://two.example.com'),
    client.scrape('https://three.example.com')
  ]);

  assert.equal(maxInFlight, 1, 'Expected strict serial execution (concurrency = 1)');
  assert.deepEqual(sleeps, [1000, 1000], 'Expected jittered pacing between live requests');
  assert.deepEqual(seenAuth, ['Bearer secret-token', 'Bearer secret-token', 'Bearer secret-token']);
  assert.equal(r1.fromCache, false);
  assert.equal(r2.fromCache, false);
  assert.equal(r3.fromCache, false);
  assert.deepEqual(r1.links, ['https://www.facebook.com/TestClub']);
});

test('createFirecrawlClient caches scrape and map responses via file-cache.js with TTL and refresh', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-fc-cache-'));
  const cachePath = path.join(tmpDir, 'firecrawl-cache.json');
  const cacheStore = createFileCacheStore(cachePath);

  let nowMs = Date.parse('2026-11-24T10:00:00Z');
  let fetchCalls = 0;
  const largeHtml = `<html><body>${'a'.repeat(70 * 1024)}<a href="https://www.facebook.com/LargeSpaClub">FB</a></body></html>`;

  const fetchFn = async (url, init) => {
    fetchCalls += 1;
    if (url.endsWith('/v2/map')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            success: true,
            links: [{ url: 'https://spa.example.com/events' }, 'https://spa.example.com/contact']
          };
        }
      };
    }
    const body = JSON.parse(init.body);
    assert.equal(body.onlyMainContent, false);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          success: true,
          data: {
            rawHtml: largeHtml,
            links: ['https://www.facebook.com/LargeSpaClub'],
            markdown: 'Large SPA'
          }
        };
      }
    };
  };

  const client = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002',
    fetchFn,
    sleepFn: async () => {},
    nowFn: () => nowMs,
    cacheStore,
    cacheTtlMs: 60 * 60 * 1000
  });

  // First scrape: live
  const s1 = await client.scrape('https://spa.example.com', { formats: ['rawHtml', 'links'], onlyMainContent: false });
  assert.equal(s1.fromCache, false);
  assert.equal(fetchCalls, 1);

  // Second scrape within TTL: cached
  const s2 = await client.scrape('https://spa.example.com', { formats: ['rawHtml', 'links'], onlyMainContent: false });
  assert.equal(s2.fromCache, true);
  assert.equal(fetchCalls, 1);
  assert.ok(s2.html.includes('LargeSpaClub'));
  assert.deepEqual(s2.links, ['https://www.facebook.com/LargeSpaClub']);

  // Advance past TTL: re-fetches
  nowMs += 2 * 60 * 60 * 1000;
  const s3 = await client.scrape('https://spa.example.com', { formats: ['rawHtml', 'links'], onlyMainContent: false });
  assert.equal(s3.fromCache, false);
  assert.equal(fetchCalls, 2);

  // Map caches and normalizes object/string links
  const m1 = await client.map('https://spa.example.com');
  assert.equal(m1.fromCache, false);
  assert.deepEqual(m1.links, ['https://spa.example.com/events', 'https://spa.example.com/contact']);
  const m2 = await client.map('https://spa.example.com');
  assert.equal(m2.fromCache, true);
  assert.equal(fetchCalls, 3);

  await client.flushCache();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('createFirecrawlClient surfaces HTTP and API errors cleanly when rawHttpFallback is disabled', async () => {
  const errorClient = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002',
    sleepFn: async () => {},
    rawHttpFallback: false,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { success: false, code: 'RENDER_FAILED', error: 'the page did not finish loading in time' };
      }
    })
  });

  try {
    await errorClient.scrape('https://slow.example.com');
    assert.fail('Expected scrape to reject');
  } catch (err) {
    assert.equal(err.code, 'RENDER_FAILED');
    assert.match(err.message, /RENDER_FAILED/);
    assert.match(err.message, /did not finish loading in time/);
  }
});

test('createFirecrawlClient falls back to raw HTTP on RENDER_FAILED/timeout without caching degraded responses', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-fc-raw-'));
  const cacheStore = createFileCacheStore(path.join(tmpDir, 'firecrawl-cache.json'));
  const rawUrls = [];
  let firecrawlScrapeCalls = 0;

  const client = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002',
    sleepFn: async () => {},
    cacheStore,
    logger: { warn() {} },
    fetchFn: async (url) => {
      if (url.startsWith('http://127.0.0.1:3002/')) {
        firecrawlScrapeCalls += 1;
        return {
          ok: true,
          status: 200,
          async json() {
            return { success: false, code: 'RENDER_FAILED', error: 'chrome-error://chromewebdata/' };
          }
        };
      }
      rawUrls.push(url);
      return {
        ok: true,
        status: 200,
        url: 'https://club.org.au/events',
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        async text() {
          return `
            <html>
              <head><style>.x{color:red}</style><script>console.log('noise')</script></head>
              <body>
                <noscript>Enable JS</noscript>
                <svg><text>Icon</text></svg>
                <p>Join <a href="/club/badminton">Social Badminton</a> every Tuesday.</p>
              </body>
            </html>
          `;
        }
      };
    }
  });

  const first = await client.scrape('https://club.org.au/events', { formats: ['html', 'markdown'] });
  assert.equal(first.usedRawHttpFallback, true);
  assert.equal(first.fromRawHttpFallback, true);
  assert.equal(first.fromCache, false);
  assert.doesNotMatch(first.markdown, /console\.log|Enable JS|Icon|\.x\{/);
  assert.match(first.markdown, /\[Social Badminton\]\(https:\/\/club\.org\.au\/club\/badminton\)/);
  assert.deepEqual(client.getStats(), { rawHttpFallbackCalls: 1, rawHttpFallbackSuccesses: 1 });

  // Second call must hit Firecrawl again rather than serving the degraded fallback from cache
  const second = await client.scrape('https://club.org.au/events', { formats: ['html', 'markdown'] });
  assert.equal(second.usedRawHttpFallback, true);
  assert.equal(firecrawlScrapeCalls, 2);
  assert.equal(rawUrls.length, 2);
  assert.deepEqual(client.getStats(), { rawHttpFallbackCalls: 2, rawHttpFallbackSuccesses: 2 });

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('createFirecrawlClient skips raw HTTP fallback for PDFs, hard DNS/connection errors, and local sidecar outages', async () => {
  const rawCalls = [];
  const client = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002',
    sleepFn: async () => {},
    logger: { warn() {} },
    fetchFn: async (url, init) => {
      if (!url.startsWith('http://127.0.0.1:3002/')) {
        rawCalls.push(url);
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), async text() { return '<html/>'; } };
      }
      const body = JSON.parse(init.body);
      if (body.url.endsWith('.pdf')) {
        return { ok: true, status: 200, async json() { return { success: false, code: 'RENDER_FAILED', error: 'timeout' }; } };
      }
      if (body.url.includes('dead')) {
        return { ok: false, status: 502, async text() { return '{"success":false,"code":"RENDER_FAILED","error":"net::ERR_NAME_NOT_RESOLVED"}'; } };
      }
      if (body.url.includes('refused')) {
        return { ok: false, status: 502, async text() { return '{"success":false,"code":"RENDER_FAILED","error":"net::ERR_CONNECTION_REFUSED"}'; } };
      }
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    }
  });

  await assert.rejects(() => client.scrape('https://council.wa.gov.au/timetable.pdf'), /RENDER_FAILED/);
  await assert.rejects(() => client.scrape('https://dead.org.au/'), /ERR_NAME_NOT_RESOLVED/);
  await assert.rejects(() => client.scrape('https://refused.org.au/'), /ERR_CONNECTION_REFUSED/);
  await assert.rejects(() => client.scrape('https://sidecar-down.org.au/'), /fetch failed/);

  assert.equal(rawCalls.length, 0);
  assert.deepEqual(client.getStats(), { rawHttpFallbackCalls: 0, rawHttpFallbackSuccesses: 0 });
  assert.equal(isHardDeadDomainError('net::ERR_SOCKS_CONNECTION_FAILED'), true);
  assert.equal(isLocalSidecarUnavailableError(new Error('fetch failed')), true);
});

test('createFirecrawlClient rejects non-200 or non-HTML raw HTTP fallback responses cleanly and evaluates /health', async () => {
  let healthPayload = { status: 'ok' };
  let healthShouldThrow = false;
  const client = createFirecrawlClient({
    baseUrl: 'http://127.0.0.1:3002',
    sleepFn: async () => {},
    logger: { warn() {} },
    fetchFn: async (url) => {
      if (url.endsWith('/health')) {
        if (healthShouldThrow) throw new Error('ECONNREFUSED');
        return { ok: true, status: 200, async json() { return healthPayload; } };
      }
      if (url.startsWith('http://127.0.0.1:3002/')) {
        return { ok: false, status: 504, async text() { return 'Gateway Timeout'; } };
      }
      if (url.includes('/not-found')) {
        return { ok: false, status: 404, headers: new Headers({ 'content-type': 'text/html' }), async text() { return 'Not Found'; } };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/pdf' }), async text() { return '%PDF-1.4'; } };
    }
  });

  await assert.rejects(() => client.scrape('https://club.org.au/not-found'), /raw HTTP fallback failed.*HTTP 404/);
  await assert.rejects(() => client.scrape('https://club.org.au/doc'), /raw HTTP fallback failed.*application\/pdf/);
  assert.deepEqual(client.getStats(), { rawHttpFallbackCalls: 2, rawHttpFallbackSuccesses: 0 });

  assert.deepEqual(await client.checkHealth(), { ok: true, result: { status: 'ok' } });
  healthPayload = { status: 'degraded' };
  assert.equal((await client.checkHealth()).reason, 'firecrawl_unhealthy');
  healthShouldThrow = true;
  assert.equal((await client.checkHealth()).reason, 'firecrawl_unavailable');
  assert.equal(isFirecrawlHealthOk({ ok: false }), false);
  assert.equal(isFirecrawlHealthOk({ status: 'healthy' }), true);
});

test('createFileCacheStore externalizes large markdown and html payloads to .gz sidecars and writes compact JSON', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-fc-sidecars-'));
  const cachePath = path.join(tmpDir, 'firecrawl-cache.json');
  const sidecarDir = `${cachePath}.d`;

  try {
    const store = createFileCacheStore(cachePath);
    const largeBody = 'B'.repeat(70 * 1024);
    const largeMarkdown = `# Big Page\n${'M'.repeat(70 * 1024)}`;
    const largeHtml = `<html><body>${'H'.repeat(70 * 1024)}</body></html>`;

    await store.write('scrape|html,markdown|full|https://big.example.com/', {
      url: 'https://big.example.com/',
      fetchedAt: '2026-11-25T10:00:00.000Z',
      body: largeBody,
      markdown: largeMarkdown,
      html: largeHtml
    });

    const rawIndex = await fs.readFile(cachePath, 'utf8');
    assert.ok(!rawIndex.includes('\n'), 'Expected compact JSON without newlines');
    const parsedIndex = JSON.parse(rawIndex);
    const meta = parsedIndex['scrape|html,markdown|full|https://big.example.com/'];
    assert.equal(meta.body, undefined);
    assert.equal(meta.markdown, undefined);
    assert.equal(meta.html, undefined);
    assert.match(meta.bodyFile, /\.body\.gz$/);
    assert.match(meta.markdownFile, /\.markdown\.gz$/);
    assert.match(meta.htmlFile, /\.html\.gz$/);

    const filesBeforeOverwrite = await fs.readdir(sidecarDir);
    assert.equal(filesBeforeOverwrite.length, 3);

    // Reload from disk and verify transparent rehydration
    const reloaded = createFileCacheStore(cachePath);
    const hydrated = await reloaded.read('scrape|html,markdown|full|https://big.example.com/');
    assert.equal(hydrated.body, largeBody);
    assert.equal(hydrated.markdown, largeMarkdown);
    assert.equal(hydrated.html, largeHtml);

    // Overwriting with small inline fields cleans up old sidecars
    await reloaded.write('scrape|html,markdown|full|https://big.example.com/', {
      url: 'https://big.example.com/',
      fetchedAt: '2026-11-26T10:00:00.000Z',
      body: 'small',
      markdown: 'small md'
    });
    const filesAfterOverwrite = await fs.readdir(sidecarDir);
    assert.equal(filesAfterOverwrite.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createFirecrawlClient flushCache prunes entries older than max(cacheTtlMs, 14d) while preserving fresh and checkpoint entries', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-fc-prune-'));
  const cachePath = path.join(tmpDir, 'firecrawl-cache.json');
  const sidecarDir = `${cachePath}.d`;
  const dayMs = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse('2026-11-25T10:00:00.000Z');

  try {
    const cacheStore = createFileCacheStore(cachePath, { flushEvery: 10 });
    const largeExpiredMd = 'E'.repeat(70 * 1024);

    await cacheStore.write('scrape|expired', {
      url: 'https://expired.example.com/',
      fetchedAt: new Date(nowMs - 15 * dayMs).toISOString(),
      markdown: largeExpiredMd
    });
    await cacheStore.write('scrape|fresh', {
      url: 'https://fresh.example.com/',
      fetchedAt: new Date(nowMs - 10 * dayMs).toISOString(),
      markdown: 'fresh content'
    });
    await cacheStore.write('drip_checkpoint|https://venue.example.com/', {
      lastCrawledAt: new Date(nowMs - 30 * dayMs).toISOString(),
      lastYieldCount: 2
    });

    const orphanFile = path.join(sidecarDir, 'orphan.markdown.gz');
    await fs.writeFile(orphanFile, 'orphan-bytes');

    const client = createFirecrawlClient({
      baseUrl: 'http://127.0.0.1:3002',
      cacheStore,
      cacheTtlMs: 7 * dayMs,
      nowFn: () => nowMs
    });

    await client.flushCache();

    const reloaded = createFileCacheStore(cachePath);
    assert.equal(await reloaded.read('scrape|expired'), null);
    assert.ok(await reloaded.read('scrape|fresh'));
    const cp = await reloaded.read('drip_checkpoint|https://venue.example.com/');
    assert.ok(cp);
    assert.equal(cp.lastYieldCount, 2);

    const remainingSidecars = await fs.readdir(sidecarDir);
    assert.equal(remainingSidecars.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
