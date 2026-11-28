/**
 * DNS Pre-Flight Dead-Domain Filtering and Outage Guard
 * Resolves hostnames via `node:dns` with timeout protection before invoking
 * headless Chromium (`firecrawl-local`), classifying `ENOTFOUND` vs transient
 * DNS errors and guarding against local network/DNS outages via a canary host.
 */

import dns from 'node:dns';

export const DEFAULT_DNS_CANARY_HOST = 'google.com';
export const DEFAULT_DNS_TIMEOUT_MS = 5000;
export const DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD = 3;

const NOT_FOUND_DNS_CODES = new Set(['ENOTFOUND', 'EAI_NONAME']);

/**
 * Performs a DNS lookup for `hostname` with a hard timeout so stalled resolvers
 * fail fast with `ETIMEDOUT` instead of hanging indefinitely.
 *
 * @param {string} hostname
 * @param {{ timeoutMs?: number, lookupFn?: (hostname: string) => Promise<unknown> }} [options={}]
 * @returns {Promise<{ address: string, family: number }>}
 */
export async function defaultDnsLookup(hostname, {
  timeoutMs = DEFAULT_DNS_TIMEOUT_MS,
  lookupFn = dns.promises.lookup
} = {}) {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_DNS_TIMEOUT_MS;

  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(`DNS lookup timed out after ${effectiveTimeout}ms for ${hostname}`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, effectiveTimeout);
  });

  try {
    return await Promise.race([
      lookupFn(hostname),
      timeoutPromise
    ]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Classifies a DNS lookup error as `'not_found'` (`ENOTFOUND`, `EAI_NONAME`)
 * or `'transient'` (`EAI_AGAIN`, `ETIMEDOUT`, `ESERVFAIL`, etc.).
 *
 * @param {unknown} err
 * @returns {'not_found' | 'transient'}
 */
export function classifyDnsError(err) {
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  if (NOT_FOUND_DNS_CODES.has(code)) {
    return 'not_found';
  }
  return 'transient';
}

/**
 * Creates a per-run DNS pre-flight guard with hostname memoization and
 * canary-backed outage detection.
 *
 * @param {object} [options={}]
 * @returns {{ checkCanary: () => Promise<{ ok: boolean, code?: string, message?: string }>, checkUrl: (url: string) => Promise<{ status: 'ok' | 'not_found' | 'transient' | 'outage', code?: string, message?: string, flushPending?: boolean }> }}
 */
export function createDnsPreflightGuard({
  lookupFn = defaultDnsLookup,
  canaryHost = DEFAULT_DNS_CANARY_HOST,
  consecutiveFailureThreshold = DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD
} = {}) {
  const hostResults = new Map();
  let consecutiveFailures = 0;

  async function checkCanary() {
    try {
      await lookupFn(canaryHost);
      return { ok: true };
    } catch (err) {
      const code = String(err?.code || err?.cause?.code || '');
      const message = String(err?.message || err || 'DNS canary lookup failed');
      return { ok: false, code, message };
    }
  }

  async function checkUrl(url) {
    let hostname;
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {
      return { status: 'not_found', code: 'ERR_INVALID_URL', message: `Invalid URL: ${url}`, flushPending: false };
    }

    if (hostResults.has(hostname)) {
      const cached = hostResults.get(hostname);
      return { ...cached, flushPending: false };
    }

    try {
      await lookupFn(hostname);
      consecutiveFailures = 0;
      const result = { status: 'ok' };
      hostResults.set(hostname, result);
      return { ...result, flushPending: true };
    } catch (err) {
      const status = classifyDnsError(err);
      const code = String(err?.code || err?.cause?.code || '');
      const message = String(err?.message || err || 'DNS lookup failed');
      consecutiveFailures += 1;

      if (status === 'not_found') {
        hostResults.set(hostname, { status: 'not_found', code, message });
      }

      if (consecutiveFailures >= consecutiveFailureThreshold) {
        const canary = await checkCanary();
        if (!canary.ok) {
          return { status: 'outage', code: canary.code, message: canary.message };
        }
        consecutiveFailures = 0;
        return { status, code, message, flushPending: true };
      }

      return { status, code, message, flushPending: false };
    }
  }

  return {
    checkCanary,
    checkUrl
  };
}
