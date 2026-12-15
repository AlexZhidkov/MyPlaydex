import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileCacheStore } from '../src/file-cache.js';
import {
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  classifyDnsError,
  createDnsCheckpointBuffer,
  createDnsPreflightGuard,
  createTransientDnsCooldown,
  defaultDnsLookup,
  extractDnsHostname
} from '../src/dns-preflight.js';

describe('DNS Pre-Flight Guard (Issue #75)', () => {
  it('classifies ENOTFOUND and EAI_NONAME as not_found and transient codes as transient', () => {
    const enotfound = Object.assign(new Error('getaddrinfo ENOTFOUND dead.example'), { code: 'ENOTFOUND' });
    const eainoname = Object.assign(new Error('getaddrinfo EAI_NONAME dead.example'), { code: 'EAI_NONAME' });
    const eaiagain = Object.assign(new Error('getaddrinfo EAI_AGAIN flaky.example'), { code: 'EAI_AGAIN' });
    const etimedout = Object.assign(new Error('DNS timeout'), { code: 'ETIMEDOUT' });
    const wrapped = new TypeError('fetch failed', { cause: Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' }) });

    assert.equal(classifyDnsError(enotfound), 'not_found');
    assert.equal(classifyDnsError(eainoname), 'not_found');
    assert.equal(classifyDnsError(eaiagain), 'transient');
    assert.equal(classifyDnsError(etimedout), 'transient');
    assert.equal(classifyDnsError(wrapped), 'transient');
    assert.equal(classifyDnsError(new Error('unknown')), 'transient');
  });

  it('memoizes hostnames per run and triggers outage only when consecutive failures fail the canary', async () => {
    const lookupCalls = [];
    const guard = createDnsPreflightGuard({
      canaryHost: 'google.com',
      consecutiveFailureThreshold: 2,
      lookupFn: async (hostname) => {
        lookupCalls.push(hostname);
        if (hostname === 'google.com') {
          return { address: '142.250.70.46', family: 4 };
        }
        if (hostname === 'dead.example') {
          throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        }
        return { address: '93.184.216.34', family: 4 };
      }
    });

    const r1 = await guard.checkUrl('https://dead.example/events');
    assert.equal(r1.status, 'not_found');
    assert.equal(r1.flushPending, false);

    // Duplicate hostname is memoized and does not increment consecutive failures or call lookupFn again
    const r1Dup = await guard.checkUrl('https://dead.example/timetable');
    assert.equal(r1Dup.status, 'not_found');
    assert.equal(lookupCalls.length, 1);

    const r2 = await guard.checkUrl('https://ok.example/');
    assert.equal(r2.status, 'ok');
    assert.equal(r2.flushPending, true);
    assert.equal(lookupCalls.length, 2);
  });

  it('defaultDnsLookup rejects with ETIMEDOUT when DNS lookup exceeds timeoutMs', async () => {
    await assert.rejects(
      defaultDnsLookup('slow.example', {
        timeoutMs: 10,
        lookupFn: () => new Promise(() => {})
      }),
      (err) => err?.code === 'ETIMEDOUT'
    );
  });

  it('tracks repeated transient DNS failures per normalized domain, enforces cooldown, persists, and clears on recovery (Issue #89)', async () => {
    assert.equal(DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD, 3);
    assert.equal(DEFAULT_TRANSIENT_DNS_COOLDOWN_MS, 48 * 60 * 60 * 1000);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-transient-dns-cd-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const t0 = new Date('2026-11-28T10:00:00+08:00');
    const t0Ms = t0.getTime();
    const t4h = new Date(t0Ms + 4 * 60 * 60 * 1000);
    const t8h = new Date(t0Ms + 8 * 60 * 60 * 1000);

    const cooldown = createTransientDnsCooldown({ cacheStore });

    // Failures 1 & 2 stay below threshold (no cooldown)
    const f1 = await cooldown.recordFailure('https://Flaky.ORG.AU/events', {
      now: t0,
      code: 'EAI_AGAIN',
      message: 'getaddrinfo EAI_AGAIN flaky.org.au'
    });
    assert.equal(f1.consecutiveFailures, 1);
    assert.equal(f1.cooldownActive, false);
    assert.equal(f1.cooldownUntil, null);
    assert.equal(await cooldown.isInCooldown('https://flaky.org.au/timetable', t0), false);

    const f2 = await cooldown.recordFailure('https://flaky.org.au/timetable', {
      now: t4h,
      code: 'EAI_AGAIN',
      message: 'getaddrinfo EAI_AGAIN flaky.org.au'
    });
    assert.equal(f2.consecutiveFailures, 2);
    assert.equal(f2.cooldownActive, false);
    assert.equal(f2.cooldownUntil, null);
    assert.equal(await cooldown.isInCooldown('flaky.org.au', t4h), false);

    // Failure 3 activates 48h cooldown
    const f3 = await cooldown.recordFailure('flaky.org.au', {
      now: t8h,
      code: 'EAI_AGAIN',
      message: 'getaddrinfo EAI_AGAIN flaky.org.au'
    });
    assert.equal(f3.consecutiveFailures, 3);
    assert.equal(f3.cooldownActive, true);
    assert.equal(
      f3.cooldownUntil,
      new Date(t8h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS).toISOString()
    );
    assert.equal(f3.firstFailedAt, t0.toISOString());
    assert.equal(f3.lastFailedAt, t8h.toISOString());
    assert.equal(f3.lastCode, 'EAI_AGAIN');

    // Fresh instance over same cacheStore preserves cooldown state across paths and casing
    const freshCooldown = createTransientDnsCooldown({ cacheStore });
    assert.equal(
      await freshCooldown.isInCooldown('https://Flaky.ORG.AU/sessions', new Date(t8h.getTime() + 1 * 60 * 60 * 1000)),
      true
    );
    assert.equal(
      await freshCooldown.isInCooldown('https://flaky.org.au/', new Date(t8h.getTime() + (47 * 60 + 59) * 60 * 1000)),
      true
    );
    assert.equal(
      await freshCooldown.isInCooldown('https://flaky.org.au/', new Date(t8h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS)),
      false
    );

    // Re-failing after cooldown expires increments consecutiveFailures to 4 and re-activates cooldown
    const t56h = new Date(t8h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS);
    const f4 = await freshCooldown.recordFailure('https://flaky.org.au/', {
      now: t56h,
      code: 'ETIMEDOUT',
      message: 'DNS timeout'
    });
    assert.equal(f4.consecutiveFailures, 4);
    assert.equal(f4.cooldownActive, true);
    assert.equal(
      f4.cooldownUntil,
      new Date(t56h.getTime() + DEFAULT_TRANSIENT_DNS_COOLDOWN_MS).toISOString()
    );
    assert.equal(await freshCooldown.isInCooldown('https://flaky.org.au/', new Date(t56h.getTime() + 60 * 60 * 1000)), true);

    // clear() resets state and subsequent single failure starts back at 1
    assert.equal(await freshCooldown.clear('https://FLAKY.ORG.AU/events'), true);
    assert.equal(await freshCooldown.clear('https://flaky.org.au/events'), false);
    assert.equal(await freshCooldown.isInCooldown('https://flaky.org.au/', new Date(t56h.getTime() + 60 * 60 * 1000)), false);

    const postClearFailure = await freshCooldown.recordFailure('https://flaky.org.au/', {
      now: new Date(t56h.getTime() + 2 * 60 * 60 * 1000),
      code: 'EAI_AGAIN',
      message: 'blip'
    });
    assert.equal(postClearFailure.consecutiveFailures, 1);
    assert.equal(postClearFailure.cooldownActive, false);

    // clear() works on minimal { read, write } cache stubs lacking delete()
    const stubMap = new Map();
    const minimalStore = {
      async read(k) { return stubMap.get(k) ?? null; },
      async write(k, v) { stubMap.set(k, v); }
    };
    const stubCooldown = createTransientDnsCooldown({ cacheStore: minimalStore, failureThreshold: 1 });
    await stubCooldown.recordFailure('https://minimal.org.au/', { now: t0, code: 'EAI_AGAIN' });
    assert.equal(await stubCooldown.isInCooldown('https://minimal.org.au/', t0), true);
    assert.equal(await stubCooldown.clear('https://minimal.org.au/'), true);
    assert.equal(await stubCooldown.clear('https://minimal.org.au/'), false);
    assert.equal(await stubCooldown.isInCooldown('https://minimal.org.au/', t0), false);
  });

  it('memoizes transient DNS errors per hostname without hiding outage on distinct hosts (Issue #89)', async () => {
    const lookupCalls = [];
    let canaryFails = false;
    const guard = createDnsPreflightGuard({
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
      }
    });

    const first = await guard.checkUrl('https://flaky.example/events');
    assert.equal(first.status, 'transient');
    assert.equal(first.code, 'EAI_AGAIN');
    assert.equal(first.flushPending, false);

    // Same hostname (even with trailing dot / different path) is memoized: no extra lookup, no threshold breach
    const duplicate = await guard.checkUrl('https://flaky.example./timetable');
    assert.equal(duplicate.status, 'transient');
    assert.equal(duplicate.code, 'EAI_AGAIN');
    assert.equal(duplicate.flushPending, false);
    assert.deepEqual(lookupCalls, ['flaky.example']);

    // Second distinct host trips threshold -> canary runs -> outage returned (and not memoized as transient)
    canaryFails = true;
    const secondHost = await guard.checkUrl('https://other-flaky.example/events');
    assert.equal(secondHost.status, 'outage');
    assert.deepEqual(lookupCalls, ['flaky.example', 'other-flaky.example', 'google.com']);
  });

  it('buffers dead and transient checkpoints, flushes on confirmation, and discards on outage', async () => {
    const deadWritten = [];
    const clearedUrls = [];
    const recorded = [];
    const buffer = createDnsCheckpointBuffer({
      cacheStore: { async read() { return null; }, async write() {} },
      transientDnsCooldown: {
        cooldownMs: 48 * 60 * 60 * 1000,
        async clear(url) { clearedUrls.push(url); },
        async recordFailure(url, meta) {
          recorded.push({ url, ...meta });
          return { hostname: extractDnsHostname(url), consecutiveFailures: 3, lastCode: meta.code, cooldownActive: true, cooldownUntil: '2026-12-01' };
        }
      },
      writeDeadCheckpoint: async ({ target, errorMessage }) => { deadWritten.push({ target, errorMessage }); },
      dryRun: false,
      now: new Date('2026-11-28T10:00:00Z'),
      logger: { warn() {} }
    });

    buffer.addDead({ websiteUrl: 'https://dead.example/' }, 'ENOTFOUND');
    buffer.addTransient({ websiteUrl: 'https://flaky.example/a' }, { code: 'EAI_AGAIN', message: 'temp' });
    buffer.addTransient({ websiteUrl: 'https://flaky.example/b' }, { code: 'EAI_AGAIN', message: 'temp' });
    assert.equal(buffer.hasPending(), true);

    await buffer.flush();
    assert.equal(buffer.hasPending(), false);
    assert.equal(deadWritten.length, 1);
    assert.deepEqual(clearedUrls, ['https://dead.example/']);
    assert.equal(recorded.length, 1);
    assert.deepEqual(buffer.getStats(), { dnsDeadDomains: 1, dnsTransientCooldowns: 1 });

    buffer.addDead({ websiteUrl: 'https://discarded.example/' }, 'ENOTFOUND');
    buffer.discard();
    assert.equal(buffer.hasPending(), false);
    await buffer.flush();
    assert.equal(deadWritten.length, 1);
  });
});
