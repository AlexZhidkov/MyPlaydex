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
export const DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD = 3;
export const DEFAULT_TRANSIENT_DNS_COOLDOWN_MS = 48 * 60 * 60 * 1000;

const NOT_FOUND_DNS_CODES = new Set(['ENOTFOUND', 'EAI_NONAME']);
const TRANSIENT_DNS_KEY_PREFIX = 'dns_transient|';

/**
 * Extracts a normalized lowercase hostname (without trailing dot) from a URL or bare host,
 * or returns null if invalid.
 *
 * @param {unknown} urlOrHost
 * @returns {string|null}
 */
export function extractDnsHostname(urlOrHost) {
  if (typeof urlOrHost !== 'string') return null;
  const trimmed = urlOrHost.trim();
  if (!trimmed) return null;

  let hostname = '';
  if (trimmed.includes('://')) {
    try {
      hostname = new URL(trimmed).hostname;
    } catch {
      return null;
    }
  } else {
    if (/[\s/?#@:]/.test(trimmed)) {
      return null;
    }
    hostname = trimmed;
  }

  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return normalized || null;
}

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

function parseTimestampMs(value) {
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}

/**
 * Creates a cache-backed tracker for repeated transient DNS failures (such as `EAI_AGAIN`
 * or `ETIMEDOUT`) per domain, activating a temporary cooldown after `failureThreshold`
 * consecutive failures and clearing once DNS resolves again.
 *
 * @param {object} [options={}]
 * @returns {{ cooldownMs: number, isInCooldown: (urlOrHost: string, now?: Date | string | number) => Promise<boolean>, recordFailure: (urlOrHost: string, ctx?: { now?: Date | string | number, code?: string, message?: string }) => Promise<object | null>, clear: (urlOrHost: string) => Promise<boolean> }}
 */
export function createTransientDnsCooldown({
  cacheStore = null,
  failureThreshold = DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_TRANSIENT_DNS_COOLDOWN_MS
} = {}) {
  const effectiveThreshold = Number.isFinite(failureThreshold) && failureThreshold >= 1
    ? Math.floor(failureThreshold)
    : DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD;
  const effectiveCooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0
    ? cooldownMs
    : DEFAULT_TRANSIENT_DNS_COOLDOWN_MS;

  function keyFor(urlOrHost) {
    const hostname = extractDnsHostname(urlOrHost);
    return hostname ? `${TRANSIENT_DNS_KEY_PREFIX}${hostname}` : null;
  }

  async function isInCooldown(urlOrHost, now = new Date()) {
    if (!cacheStore) return false;
    const key = keyFor(urlOrHost);
    if (!key) return false;

    const entry = await cacheStore.read(key);
    const consecutiveFailures = Number.isFinite(entry?.consecutiveFailures)
      ? entry.consecutiveFailures
      : 0;
    if (consecutiveFailures < effectiveThreshold) {
      return false;
    }

    const lastFailedAtMs = entry?.lastFailedAt ? Date.parse(entry.lastFailedAt) : NaN;
    const nowMs = parseTimestampMs(now);
    if (!Number.isFinite(nowMs) || !Number.isFinite(lastFailedAtMs)) {
      return false;
    }

    return (nowMs - lastFailedAtMs) < effectiveCooldownMs;
  }

  async function recordFailure(urlOrHost, {
    now = new Date(),
    code = 'EAI_AGAIN',
    message = ''
  } = {}) {
    const hostname = extractDnsHostname(urlOrHost);
    if (!hostname || !cacheStore) return null;

    const key = `${TRANSIENT_DNS_KEY_PREFIX}${hostname}`;
    const prev = await cacheStore.read(key);
    const prevFailures = Number.isFinite(prev?.consecutiveFailures) ? prev.consecutiveFailures : 0;
    const consecutiveFailures = prevFailures + 1;

    const rawNowMs = parseTimestampMs(now);
    const effectiveNowMs = Number.isFinite(rawNowMs) ? rawNowMs : Date.now();
    const nowIso = new Date(effectiveNowMs).toISOString();
    const firstFailedAt = prevFailures > 0 && typeof prev?.firstFailedAt === 'string'
      ? prev.firstFailedAt
      : nowIso;
    const cooldownActive = consecutiveFailures >= effectiveThreshold && effectiveCooldownMs > 0;
    const cooldownUntil = cooldownActive
      ? new Date(effectiveNowMs + effectiveCooldownMs).toISOString()
      : null;

    const nextEntry = {
      hostname,
      consecutiveFailures,
      firstFailedAt,
      lastFailedAt: nowIso,
      cooldownUntil,
      lastCode: String(code || 'EAI_AGAIN'),
      lastError: String(message || 'transient_dns_error').slice(0, 240)
    };
    await cacheStore.write(key, nextEntry);
    return {
      ...nextEntry,
      cooldownActive
    };
  }

  async function clear(urlOrHost) {
    if (!cacheStore) return false;
    const key = keyFor(urlOrHost);
    if (!key) return false;

    const prev = await cacheStore.read(key);
    if (!prev) return false;

    if (typeof cacheStore.delete === 'function') {
      await cacheStore.delete(key);
      return true;
    }
    if (typeof cacheStore.write === 'function' && Number.isFinite(prev.consecutiveFailures) && prev.consecutiveFailures > 0) {
      await cacheStore.write(key, {
        ...prev,
        consecutiveFailures: 0,
        cooldownUntil: null
      });
      return true;
    }
    return false;
  }

  return {
    cooldownMs: effectiveCooldownMs,
    isInCooldown,
    recordFailure,
    clear
  };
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
    const hostname = typeof url === 'string' && url.trim().includes('://')
      ? extractDnsHostname(url)
      : null;
    if (!hostname) {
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

      if (consecutiveFailures >= consecutiveFailureThreshold) {
        const canary = await checkCanary();
        if (!canary.ok) {
          return { status: 'outage', code: canary.code, message: canary.message };
        }
        consecutiveFailures = 0;
        hostResults.set(hostname, { status, code, message });
        return { status, code, message, flushPending: true };
      }

      hostResults.set(hostname, { status, code, message });
      return { status, code, message, flushPending: false };
    }
  }

  return {
    checkCanary,
    checkUrl
  };
}

/**
 * Buffers dead-domain and transient-DNS checkpoints until a canary or non-outage
 * lookup confirms DNS is healthy, discarding buffered writes on a run-wide outage.
 *
 * @param {object} [options={}]
 * @returns {object}
 */
export function createDnsCheckpointBuffer({
  cacheStore,
  transientDnsCooldown,
  writeDeadCheckpoint,
  dryRun = false,
  now = new Date(),
  logger = console,
  logPrefix = '[DNS Pre-Flight]'
} = {}) {
  const pendingDeadCheckpoints = [];
  const pendingTransientDnsFailures = [];
  const recordedTransientHosts = new Set();
  let dnsDeadDomains = 0;
  let dnsTransientCooldowns = 0;

  function addDead(target, errorMessage) {
    pendingDeadCheckpoints.push({ target, errorMessage });
  }

  function addTransient(target, { code, message }) {
    const transientHost = extractDnsHostname(target.websiteUrl);
    if (transientHost && !recordedTransientHosts.has(transientHost)) {
      recordedTransientHosts.add(transientHost);
      pendingTransientDnsFailures.push({ target, code, message });
    }
  }

  function hasPending() {
    return pendingDeadCheckpoints.length > 0 || pendingTransientDnsFailures.length > 0;
  }

  function discard() {
    pendingDeadCheckpoints.length = 0;
    pendingTransientDnsFailures.length = 0;
  }

  async function flush() {
    if (pendingDeadCheckpoints.length > 0) {
      if (!dryRun && cacheStore) {
        for (const item of pendingDeadCheckpoints) {
          if (typeof writeDeadCheckpoint === 'function') {
            await writeDeadCheckpoint({
              cacheStore,
              target: item.target,
              now,
              errorMessage: item.errorMessage
            });
          }
          await transientDnsCooldown?.clear?.(item.target.websiteUrl);
        }
      }
      dnsDeadDomains += pendingDeadCheckpoints.length;
      pendingDeadCheckpoints.length = 0;
    }

    if (pendingTransientDnsFailures.length > 0) {
      if (!dryRun && cacheStore && transientDnsCooldown) {
        const cooldownMs = transientDnsCooldown.cooldownMs ?? DEFAULT_TRANSIENT_DNS_COOLDOWN_MS;
        const cooldownHours = Math.round((cooldownMs / (60 * 60 * 1000)) * 10) / 10;
        for (const item of pendingTransientDnsFailures) {
          const state = await transientDnsCooldown.recordFailure(item.target.websiteUrl, {
            now,
            code: item.code,
            message: item.message
          });
          if (state?.cooldownActive) {
            dnsTransientCooldowns += 1;
            logger?.warn?.(
              `${logPrefix} Activating ${cooldownHours}h transient DNS cooldown for ${state.hostname} after ${state.consecutiveFailures} consecutive ${state.lastCode} failures (until ${state.cooldownUntil}).`
            );
          }
        }
      }
      pendingTransientDnsFailures.length = 0;
    }
  }

  function getStats() {
    return { dnsDeadDomains, dnsTransientCooldowns };
  }

  return {
    addDead,
    addTransient,
    hasPending,
    discard,
    flush,
    getStats
  };
}
