import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileCacheStore } from '../src/file-cache.js';
import {
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  createDnsPreflightSession,
  isSinkholeOrUnroutableIp
} from '../src/dns-preflight.js';

describe('DNS Pre-Flight Session', () => {
  it('classifies ENOTFOUND/EAI_NONAME/invalid URLs as not_found and EAI_AGAIN/ETIMEDOUT/wrapped/unknown as transient', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-classify-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const deadWritten = [];

    const errorMap = new Map([
      ['dead-enotfound.example', Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })],
      ['dead-noname.example', Object.assign(new Error('EAI_NONAME'), { code: 'EAI_NONAME' })],
      ['flaky-again.example', Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })],
      ['flaky-wrapped.example', new TypeError('fetch failed', { cause: Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' }) })],
      ['flaky-unknown.example', new Error('unknown resolver error')]
    ]);

    const session = createDnsPreflightSession({
      cacheStore,
      consecutiveFailureThreshold: 10,
      writeDeadCheckpoint: async ({ target, errorMessage }) => {
        deadWritten.push({ url: target.websiteUrl, errorMessage });
      },
      lookupFn: async (hostname) => {
        if (hostname === 'google.com') {
          return { address: '142.250.70.46', family: 4 };
        }
        const err = errorMap.get(hostname);
        if (err) throw err;
        return { address: '93.184.216.34', family: 4 };
      },
      logger: { log() {}, warn() {} }
    });

    assert.deepEqual(await session.start(), { ok: true });
    assert.equal((await session.checkTarget({ websiteUrl: 'not-a-url' })).status, 'not_found');
    assert.equal((await session.checkTarget({ websiteUrl: 'https://dead-enotfound.example/' })).status, 'not_found');
    assert.equal((await session.checkTarget({ websiteUrl: 'https://dead-noname.example/' })).status, 'not_found');
    assert.equal((await session.checkTarget({ websiteUrl: 'https://flaky-again.example/' })).status, 'transient');
    assert.equal((await session.checkTarget({ websiteUrl: 'https://flaky-wrapped.example/' })).status, 'transient');
    assert.equal((await session.checkTarget({ websiteUrl: 'https://flaky-unknown.example/' })).status, 'transient');

    await session.finalize();
    const stats = session.getStats();
    assert.equal(stats.dnsDeadDomains, 3);
    assert.equal(stats.dnsTransientFailures, 3);
    assert.equal(stats.preflightRejectedDomains, 6);
    assert.equal(stats.dnsOutageAborted, false);
    assert.equal(deadWritten.length, 3);
  });

  it('rejects stalled DNS lookups as transient ETIMEDOUT when timeoutMs elapses', async () => {
    const session = createDnsPreflightSession({
      timeoutMs: 10,
      consecutiveFailureThreshold: 5,
      lookupFn: async (hostname) => {
        if (hostname === 'google.com') {
          return { address: '142.250.70.46', family: 4 };
        }
        return new Promise(() => {});
      },
      logger: { log() {}, warn() {} }
    });

    const result = await session.checkTarget({ websiteUrl: 'https://slow.example/' });
    assert.equal(result.status, 'transient');
    assert.equal(result.code, 'ETIMEDOUT');
  });

  it('memoizes hostnames per session without re-querying or double-counting consecutive failures', async () => {
    const lookupCalls = [];
    let canaryFails = false;
    const session = createDnsPreflightSession({
      canaryHost: 'google.com',
      consecutiveFailureThreshold: 2,
      lookupFn: async (hostname) => {
        lookupCalls.push(hostname);
        if (hostname === 'google.com') {
          if (canaryFails) {
            throw Object.assign(new Error('getaddrinfo EAI_AGAIN google.com'), { code: 'EAI_AGAIN' });
          }
          return { address: '142.250.70.46', family: 4 };
        }
        throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
      },
      logger: { log() {}, warn() {} }
    });

    const first = await session.checkTarget({ websiteUrl: 'https://Flaky.Example/events' });
    assert.equal(first.status, 'transient');
    assert.equal(first.code, 'EAI_AGAIN');

    // Same normalized host (trailing dot / different path) is memoized: no extra lookup, no threshold breach
    const dup = await session.checkTarget({ websiteUrl: 'https://flaky.example./timetable' });
    assert.equal(dup.status, 'transient');
    assert.deepEqual(lookupCalls, ['flaky.example']);

    // Second distinct host trips threshold -> canary runs -> outage returned
    canaryFails = true;
    const second = await session.checkTarget({ websiteUrl: 'https://other-flaky.example/events' });
    assert.equal(second.status, 'outage');
    assert.deepEqual(lookupCalls, ['flaky.example', 'other-flaky.example', 'google.com']);
    assert.equal(session.getStats().dnsOutageAborted, true);
  });

  it('aborts cleanly on startup canary failure and discards buffered checkpoints on mid-run or post-run outage', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-outage-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const deadWritten = [];

    // 1. Startup canary failure
    const startupSession = createDnsPreflightSession({
      cacheStore,
      lookupFn: async () => {
        throw Object.assign(new Error('getaddrinfo EAI_AGAIN google.com'), { code: 'EAI_AGAIN' });
      },
      logger: { log() {}, warn() {} }
    });
    const startRes = await startupSession.start();
    assert.equal(startRes.ok, false);
    assert.equal(startupSession.getStats().dnsOutageAborted, true);

    // 2. Post-run finalize() discards buffered dead and transient checkpoints when canary fails
    let canaryCount = 0;
    const postRunSession = createDnsPreflightSession({
      cacheStore,
      consecutiveFailureThreshold: 3,
      transientFailureThreshold: 1,
      writeDeadCheckpoint: async ({ target }) => {
        deadWritten.push(target.websiteUrl);
      },
      lookupFn: async (hostname) => {
        if (hostname === 'google.com') {
          canaryCount += 1;
          if (canaryCount === 1) return { address: '142.250.70.46', family: 4 };
          throw Object.assign(new Error('EAI_AGAIN google.com'), { code: 'EAI_AGAIN' });
        }
        if (hostname === 'dead.example') {
          throw Object.assign(new Error('ENOTFOUND dead.example'), { code: 'ENOTFOUND' });
        }
        throw Object.assign(new Error('EAI_AGAIN flaky.example'), { code: 'EAI_AGAIN' });
      },
      logger: { log() {}, warn() {} }
    });

    assert.equal((await postRunSession.start()).ok, true);
    assert.equal((await postRunSession.checkTarget({ websiteUrl: 'https://dead.example/' })).status, 'not_found');
    assert.equal((await postRunSession.checkTarget({ websiteUrl: 'https://flaky.example/' })).status, 'transient');

    const finalRes = await postRunSession.finalize();
    assert.equal(finalRes.outageAborted, true);
    assert.equal(deadWritten.length, 0);
    assert.equal(postRunSession.getStats().dnsDeadDomains, 0);
    assert.equal(postRunSession.getStats().dnsTransientCooldowns, 0);
    assert.equal(await cacheStore.read('dns_transient|flaky.example'), null);
  });

  it('tracks 48h transient DNS cooldown across runs, deduplicates shared hosts, isolates dryRun, and clears on recovery', async () => {
    assert.equal(DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD, 3);
    assert.equal(DEFAULT_TRANSIENT_DNS_COOLDOWN_MS, 48 * 60 * 60 * 1000);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-transient-dns-session-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const hourMs = 60 * 60 * 1000;
    const t0Ms = new Date('2026-11-28T10:00:00+08:00').getTime();

    const makeLookup = ({ resolveFlaky = false } = {}) => async (hostname) => {
      if (hostname === 'google.com' || hostname === 'healthy.example' || (resolveFlaky && hostname === 'flaky.org.au')) {
        return { address: '93.184.216.34', family: 4 };
      }
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    // Runs 1 & 2: two targets on the same host only increment consecutiveFailures once per run (below threshold)
    for (let i = 0; i < 2; i += 1) {
      const session = createDnsPreflightSession({
        cacheStore,
        now: new Date(t0Ms + i * 4 * hourMs),
        lookupFn: makeLookup(),
        logger: { log() {}, warn() {} }
      });
      await session.checkTarget({ websiteUrl: 'https://Flaky.ORG.AU/events' });
      await session.checkTarget({ websiteUrl: 'https://flaky.org.au/timetable' });
      await session.finalize();
      assert.equal(session.getStats().dnsTransientCooldowns, 0);
      assert.equal(await session.isInCooldown('https://flaky.org.au/'), false);
    }

    // dryRun: true must not increment failures to 3 or activate cooldown
    const dryFailSession = createDnsPreflightSession({
      cacheStore,
      dryRun: true,
      now: new Date(t0Ms + 7 * hourMs),
      lookupFn: makeLookup(),
      logger: { log() {}, warn() {} }
    });
    await dryFailSession.checkTarget({ websiteUrl: 'https://flaky.org.au/' });
    await dryFailSession.finalize();
    assert.equal(dryFailSession.getStats().dnsTransientCooldowns, 0);
    assert.equal((await cacheStore.read('dns_transient|flaky.org.au')).consecutiveFailures, 2);

    // Run 3 activates 48h cooldown
    const t8h = new Date(t0Ms + 8 * hourMs);
    const run3 = createDnsPreflightSession({
      cacheStore,
      now: t8h,
      lookupFn: makeLookup(),
      logger: { log() {}, warn() {} }
    });
    await run3.checkTarget({ websiteUrl: 'https://flaky.org.au/' });
    await run3.finalize();
    assert.equal(run3.getStats().dnsTransientCooldowns, 1);

    // Cooldown is active across casing/paths until 48h expires
    const checkSession = createDnsPreflightSession({ cacheStore });
    assert.equal(await checkSession.isInCooldown('https://Flaky.ORG.AU/sessions', new Date(t8h.getTime() + hourMs)), true);
    assert.equal(await checkSession.isInCooldown('flaky.org.au', new Date(t8h.getTime() + (47 * 60 + 59) * 60 * 1000)), true);
    assert.equal(await checkSession.isInCooldown('https://flaky.org.au/', new Date(t8h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS)), false);

    // Re-failing after expiry increments to 4 and re-activates cooldown
    const t56h = new Date(t8h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS);
    const run4 = createDnsPreflightSession({
      cacheStore,
      now: t56h,
      lookupFn: makeLookup(),
      logger: { log() {}, warn() {} }
    });
    await run4.checkTarget({ websiteUrl: 'https://flaky.org.au/' });
    await run4.finalize();
    assert.equal(run4.getStats().dnsTransientCooldowns, 1);
    assert.equal((await cacheStore.read('dns_transient|flaky.org.au')).consecutiveFailures, 4);
    assert.equal(await run4.isInCooldown('https://flaky.org.au/', new Date(t56h.getTime() + hourMs)), true);

    // dryRun recovery must not clear failure state
    const dryRecoverSession = createDnsPreflightSession({
      cacheStore,
      dryRun: true,
      now: new Date(t56h.getTime() + 2 * hourMs),
      lookupFn: makeLookup({ resolveFlaky: true }),
      logger: { log() {}, warn() {} }
    });
    assert.equal((await dryRecoverSession.checkTarget({ websiteUrl: 'https://flaky.org.au/' })).status, 'ok');
    assert.equal((await cacheStore.read('dns_transient|flaky.org.au')).consecutiveFailures, 4);

    // Real recovery clears cooldown and flushes any pending checkpoints
    const recoverSession = createDnsPreflightSession({
      cacheStore,
      now: new Date(t56h.getTime() + 3 * hourMs),
      lookupFn: makeLookup({ resolveFlaky: true }),
      logger: { log() {}, warn() {} }
    });
    assert.equal((await recoverSession.checkTarget({ websiteUrl: 'https://flaky.org.au/' })).status, 'ok');
    assert.equal(await recoverSession.isInCooldown('https://flaky.org.au/', new Date(t56h.getTime() + 3 * hourMs)), false);
    assert.equal(await cacheStore.read('dns_transient|flaky.org.au'), null);

    // Minimal { read, write } store lacking delete() also clears cleanly
    const stubMap = new Map();
    const minimalStore = {
      async read(k) { return stubMap.get(k) ?? null; },
      async write(k, v) { stubMap.set(k, v); }
    };
    const stubFail = createDnsPreflightSession({
      cacheStore: minimalStore,
      transientFailureThreshold: 1,
      now: new Date(t0Ms),
      lookupFn: makeLookup(),
      logger: { log() {}, warn() {} }
    });
    await stubFail.checkTarget({ websiteUrl: 'https://flaky.org.au/' });
    await stubFail.finalize();
    assert.equal(await stubFail.isInCooldown('https://flaky.org.au/', new Date(t0Ms)), true);

    const stubRecover = createDnsPreflightSession({
      cacheStore: minimalStore,
      transientFailureThreshold: 1,
      now: new Date(t0Ms + hourMs),
      lookupFn: makeLookup({ resolveFlaky: true }),
      logger: { log() {}, warn() {} }
    });
    await stubRecover.checkTarget({ websiteUrl: 'https://flaky.org.au/' });
    assert.equal(await stubRecover.isInCooldown('https://flaky.org.au/', new Date(t0Ms + hourMs)), false);
  });

  it('escalates repeated transient DNS failures through 48h -> 7d -> 30d, applies immediately to existing entries, and clears on recovery', async () => {
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;
    assert.deepEqual(
      DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS,
      [48 * hourMs, 7 * dayMs, 30 * dayMs]
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-escalate-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const t0Ms = new Date('2026-12-20T16:08:00+08:00').getTime();
    const warnings = [];
    const logger = { log() {}, warn(msg) { warnings.push(String(msg)); } };

    let resolveHost = false;
    const lookupFn = async (hostname) => {
      if (hostname === 'google.com' || (resolveHost && hostname === 'servfail.com.au')) {
        return { address: '93.184.216.34', family: 4 };
      }
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    const runCheck = async (atMs) => {
      const session = createDnsPreflightSession({
        cacheStore,
        now: new Date(atMs),
        lookupFn,
        logger
      });
      await session.checkTarget({ websiteUrl: 'https://servfail.com.au/' });
      await session.finalize();
      return session;
    };

    // Failures 1-2: no cooldown
    await runCheck(t0Ms);
    await runCheck(t0Ms + 4 * hourMs);
    const reader = createDnsPreflightSession({ cacheStore });
    assert.equal(await reader.isInCooldown('servfail.com.au', t0Ms + 5 * hourMs), false);

    // Failure 3: 48h cooldown
    const f3Ms = t0Ms + 8 * hourMs;
    warnings.length = 0;
    await runCheck(f3Ms);
    assert.match(warnings[warnings.length - 1] || '', /48h/);
    assert.equal(await reader.isInCooldown('servfail.com.au', f3Ms + 47 * hourMs + 59 * 60 * 1000), true);
    assert.equal(await reader.isInCooldown('servfail.com.au', f3Ms + 48 * hourMs), false);

    // Failure 4 (after 48h expiry): escalates to 7d cooldown
    const f4Ms = f3Ms + 48 * hourMs;
    warnings.length = 0;
    await runCheck(f4Ms);
    assert.match(warnings[warnings.length - 1] || '', /7d/);
    assert.equal(await reader.isInCooldown('servfail.com.au', f4Ms + 6 * dayMs + 23 * hourMs), true);
    assert.equal(await reader.isInCooldown('servfail.com.au', f4Ms + 7 * dayMs), false);

    // Failure 5 (after 7d expiry): escalates to 30d cooldown
    const f5Ms = f4Ms + 7 * dayMs;
    warnings.length = 0;
    await runCheck(f5Ms);
    assert.match(warnings[warnings.length - 1] || '', /30d/);
    assert.equal(await reader.isInCooldown('servfail.com.au', f5Ms + 29 * dayMs + 23 * hourMs), true);
    assert.equal(await reader.isInCooldown('servfail.com.au', f5Ms + 30 * dayMs), false);

    // Failure 6 (after 30d expiry): stays capped at 30d
    const f6Ms = f5Ms + 30 * dayMs;
    warnings.length = 0;
    await runCheck(f6Ms);
    assert.match(warnings[warnings.length - 1] || '', /30d/);
    assert.equal(await reader.isInCooldown('servfail.com.au', f6Ms + 29 * dayMs + 23 * hourMs), true);
    assert.equal(await reader.isInCooldown('servfail.com.au', f6Ms + 30 * dayMs), false);

    // Pre-existing HPt640 cache entry with consecutiveFailures: 5 from 10 days ago is immediately suppressed
    await cacheStore.write('dns_transient|legacy-servfail.com.au', {
      hostname: 'legacy-servfail.com.au',
      consecutiveFailures: 5,
      firstFailedAt: new Date(f6Ms - 20 * dayMs).toISOString(),
      lastFailedAt: new Date(f6Ms - 10 * dayMs).toISOString(),
      cooldownUntil: new Date(f6Ms - 8 * dayMs).toISOString(),
      lastCode: 'EAI_AGAIN',
      lastError: 'getaddrinfo EAI_AGAIN legacy-servfail.com.au'
    });
    assert.equal(await reader.isInCooldown('legacy-servfail.com.au', f6Ms), true);

    // Recovery after escalation clears the cache entry
    resolveHost = true;
    await runCheck(f6Ms + 30 * dayMs);
    assert.equal(await cacheStore.read('dns_transient|servfail.com.au'), null);
    assert.equal(await reader.isInCooldown('servfail.com.au', f6Ms + 30 * dayMs), false);
  });

  it('supports backward-compatible flat transientCooldownMs and custom transientCooldownScheduleMs', async () => {
    const hourMs = 60 * 60 * 1000;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-custom-sched-'));
    const flatStore = createFileCacheStore(path.join(tmpDir, 'flat.json'));
    const schedStore = createFileCacheStore(path.join(tmpDir, 'sched.json'));
    const t0Ms = new Date('2026-12-20T16:08:00+08:00').getTime();

    const failLookup = async (hostname) => {
      if (hostname === 'google.com') return { address: '142.250.70.46', family: 4 };
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    // Flat transientCooldownMs: stays 12h at failure 3 and failure 4
    const flatOpts = { cacheStore: flatStore, transientFailureThreshold: 3, transientCooldownMs: 12 * hourMs, lookupFn: failLookup, logger: { log() {}, warn() {} } };
    for (let i = 0; i < 4; i += 1) {
      const s = createDnsPreflightSession({ ...flatOpts, now: new Date(t0Ms + i * 13 * hourMs) });
      await s.checkTarget({ websiteUrl: 'https://flat.example/' });
      await s.finalize();
    }
    const flatReader = createDnsPreflightSession({ cacheStore: flatStore, transientFailureThreshold: 3, transientCooldownMs: 12 * hourMs });
    assert.equal(await flatReader.isInCooldown('flat.example', t0Ms + 3 * 13 * hourMs + 11 * hourMs), true);
    assert.equal(await flatReader.isInCooldown('flat.example', t0Ms + 3 * 13 * hourMs + 12 * hourMs), false);

    // Custom transientCooldownScheduleMs: 2h -> 6h
    const schedOpts = { cacheStore: schedStore, transientFailureThreshold: 2, transientCooldownScheduleMs: [2 * hourMs, 6 * hourMs], lookupFn: failLookup, logger: { log() {}, warn() {} } };
    const s1 = createDnsPreflightSession({ ...schedOpts, now: new Date(t0Ms) });
    await s1.checkTarget({ websiteUrl: 'https://custom.example/' });
    await s1.finalize();
    const s2 = createDnsPreflightSession({ ...schedOpts, now: new Date(t0Ms + hourMs) });
    await s2.checkTarget({ websiteUrl: 'https://custom.example/' });
    await s2.finalize();
    const schedReader = createDnsPreflightSession({ cacheStore: schedStore, transientFailureThreshold: 2, transientCooldownScheduleMs: [2 * hourMs, 6 * hourMs] });
    assert.equal(await schedReader.isInCooldown('custom.example', t0Ms + 2 * hourMs), true);
    assert.equal(await schedReader.isInCooldown('custom.example', t0Ms + 3 * hourMs), false);

    const s3 = createDnsPreflightSession({ ...schedOpts, now: new Date(t0Ms + 3 * hourMs) });
    await s3.checkTarget({ websiteUrl: 'https://custom.example/' });
    await s3.finalize();
    assert.equal(await schedReader.isInCooldown('custom.example', t0Ms + 8 * hourMs), true);
    assert.equal(await schedReader.isInCooldown('custom.example', t0Ms + 9 * hourMs), false);
  });

  it('classifies sinkhole and unroutable resolved IPs as not_found (ERR_SINKHOLE_IP) without tripping outage guard', async () => {
    assert.equal(isSinkholeOrUnroutableIp('8.8.8.8'), true);
    assert.equal(isSinkholeOrUnroutableIp('127.0.0.1'), true);
    assert.equal(isSinkholeOrUnroutableIp('0.0.0.0'), true);
    assert.equal(isSinkholeOrUnroutableIp('::1'), true);
    assert.equal(isSinkholeOrUnroutableIp('169.254.169.254'), true);
    assert.equal(isSinkholeOrUnroutableIp('93.184.216.34'), false);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-sinkhole-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const deadWritten = [];

    const ipMap = new Map([
      ['sinkhole-google.example', '8.8.8.8'],
      ['sinkhole-loopback.example', '127.0.0.1'],
      ['sinkhole-zero.example', '0.0.0.0'],
      ['healthy.example', '93.184.216.34']
    ]);

    const session = createDnsPreflightSession({
      cacheStore,
      consecutiveFailureThreshold: 2,
      writeDeadCheckpoint: async ({ target, errorMessage }) => {
        deadWritten.push({ url: target.websiteUrl, errorMessage });
      },
      lookupFn: async (hostname) => {
        if (hostname === 'google.com') return { address: '142.250.70.46', family: 4 };
        return { address: ipMap.get(hostname) || '93.184.216.34', family: 4 };
      },
      logger: { log() {}, warn() {} }
    });

    const r1 = await session.checkTarget({ websiteUrl: 'http://sinkhole-google.example/' });
    const r2 = await session.checkTarget({ websiteUrl: 'http://sinkhole-loopback.example/' });
    const r3 = await session.checkTarget({ websiteUrl: 'http://sinkhole-zero.example/' });
    const r4 = await session.checkTarget({ websiteUrl: 'https://healthy.example/' });
    await session.finalize();

    assert.equal(r1.status, 'not_found');
    assert.equal(r1.code, 'ERR_SINKHOLE_IP');
    assert.equal(r2.status, 'not_found');
    assert.equal(r3.status, 'not_found');
    assert.equal(r4.status, 'ok');
    assert.equal(session.getStats().dnsOutageAborted, false);
    assert.equal(session.getStats().dnsDeadDomains, 3);
    assert.equal(deadWritten.length, 3);
    assert.match(deadWritten[0].errorMessage, /ERR_SINKHOLE_IP/);
  });
});
