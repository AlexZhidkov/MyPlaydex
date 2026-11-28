import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyDnsError,
  createDnsPreflightGuard,
  defaultDnsLookup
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
});
