/**
 * DNS Pre-Flight Dead-Domain Filtering and Outage Guard
 * Resolves hostnames via `node:dns` with timeout protection before invoking
 * headless Chromium (`firecrawl-local`), classifying `ENOTFOUND` vs transient
 * DNS errors, managing per-domain transient cooldowns, and guarding against
 * local network/DNS outages via a canary host.
 */

import dns from 'node:dns';

export const DEFAULT_DNS_CANARY_HOST = 'google.com';
export const DEFAULT_DNS_TIMEOUT_MS = 5000;
export const DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD = 3;
export const DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD = 3;
export const DEFAULT_TRANSIENT_DNS_COOLDOWN_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS = Object.freeze([
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  7 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000
]);

const NOT_FOUND_DNS_CODES = new Set(['ENOTFOUND', 'EAI_NONAME']);
const TRANSIENT_DNS_KEY_PREFIX = 'dns_transient|';
const SINKHOLE_PUBLIC_DNS_IPS = new Set([
  '8.8.8.8',
  '8.8.4.4',
  '1.1.1.1',
  '1.0.0.1'
]);

/**
 * Returns true if a resolved IP address is a loopback, unspecified, link-local,
 * or public-DNS sinkhole address (e.g. defunct domains pointed at `8.8.8.8` or
 * `127.0.0.1`) that `firecrawl-local` will always reject with
 * `ERR_SOCKS_CONNECTION_FAILED`.
 *
 * @param {unknown} address
 * @returns {boolean}
 */
export function isSinkholeOrUnroutableIp(address) {
  if (typeof address !== 'string') return false;
  const ip = address.trim().toLowerCase();
  if (!ip) return false;
  if (SINKHOLE_PUBLIC_DNS_IPS.has(ip)) return true;
  if (ip === '::' || ip === '::1' || ip.startsWith('fe80:')) return true;
  if (ip.startsWith('0.') || ip.startsWith('127.') || ip.startsWith('169.254.')) return true;
  return false;
}

function extractDnsHostname(urlOrHost) {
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

async function defaultDnsLookup(hostname, {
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

function classifyDnsError(err) {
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

function formatCooldownDuration(ms) {
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  if (ms >= 72 * hourMs && ms % dayMs === 0) {
    return `${ms / dayMs}d`;
  }
  return `${Math.round((ms / hourMs) * 10) / 10}h`;
}

function normalizeCooldownSchedule(transientCooldownScheduleMs, transientCooldownMs) {
  if (Array.isArray(transientCooldownScheduleMs)) {
    const valid = transientCooldownScheduleMs.filter(v => Number.isFinite(v) && v >= 0);
    if (valid.length > 0) {
      return valid;
    }
  }
  if (transientCooldownMs !== undefined) {
    if (Number.isFinite(transientCooldownMs) && transientCooldownMs >= 0) {
      return [transientCooldownMs];
    }
    return DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS;
  }
  return DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS;
}

/**
 * Creates a unified per-run DNS pre-flight session owning:
 * - transient DNS cooldown checks, recording, and recovery clearing
 * - timeout-protected DNS resolution, hostname memoization, and canary outage detection
 * - dead-domain and transient-DNS checkpoint buffering with outage-safe flush/discard
 *
 * @param {object} [options={}]
 * @returns {{
 *   start: () => Promise<{ ok: boolean, code?: string, message?: string }>,
 *   isInCooldown: (urlOrHost: string, nowOverride?: Date | string | number) => Promise<boolean>,
 *   checkTarget: (target: { websiteUrl: string, [key: string]: unknown }) => Promise<{ status: 'ok' | 'not_found' | 'transient' | 'outage', code?: string, message?: string }>,
 *   finalize: () => Promise<{ outageAborted: boolean }>,
 *   getStats: () => { dnsDeadDomains: number, dnsTransientFailures: number, dnsTransientCooldowns: number, dnsOutageAborted: boolean, preflightRejectedDomains: number }
 * }}
 */
export function createDnsPreflightSession({
  cacheStore = null,
  lookupFn = undefined,
  timeoutMs = undefined,
  canaryHost = DEFAULT_DNS_CANARY_HOST,
  consecutiveFailureThreshold = DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD,
  transientFailureThreshold = DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  transientCooldownMs = undefined,
  transientCooldownScheduleMs = undefined,
  writeDeadCheckpoint = null,
  dryRun = false,
  now = new Date(),
  logger = console,
  logPrefix = '[DNS Pre-Flight]'
} = {}) {
  const effectiveLookupFn = lookupFn === undefined
    ? (hostname) => defaultDnsLookup(hostname, { timeoutMs: timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS })
    : (Number.isFinite(timeoutMs) && timeoutMs > 0
        ? (hostname) => defaultDnsLookup(hostname, { timeoutMs, lookupFn })
        : lookupFn);

  const effectiveConsecutiveThreshold = Number.isFinite(consecutiveFailureThreshold) && consecutiveFailureThreshold >= 1
    ? Math.floor(consecutiveFailureThreshold)
    : DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD;
  const effectiveTransientThreshold = Number.isFinite(transientFailureThreshold) && transientFailureThreshold >= 1
    ? Math.floor(transientFailureThreshold)
    : DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD;
  const effectiveCooldownScheduleMs = normalizeCooldownSchedule(
    transientCooldownScheduleMs,
    transientCooldownMs
  );

  function resolveCooldownMs(failures) {
    if (!Number.isFinite(failures) || failures < effectiveTransientThreshold) {
      return 0;
    }
    const idx = Math.min(
      failures - effectiveTransientThreshold,
      effectiveCooldownScheduleMs.length - 1
    );
    return effectiveCooldownScheduleMs[idx];
  }

  const hostResults = new Map();
  let consecutiveFailures = 0;

  const pendingDeadCheckpoints = [];
  const pendingTransientDnsFailures = [];
  const recordedTransientHosts = new Set();

  let dnsDeadDomains = 0;
  let dnsTransientFailures = 0;
  let dnsTransientCooldowns = 0;
  let dnsOutageAborted = false;
  let preflightRejectedDomains = 0;

  function cooldownKeyFor(urlOrHost) {
    const hostname = extractDnsHostname(urlOrHost);
    return hostname ? `${TRANSIENT_DNS_KEY_PREFIX}${hostname}` : null;
  }

  async function isInCooldown(urlOrHost, nowOverride = now) {
    if (!cacheStore) return false;
    const key = cooldownKeyFor(urlOrHost);
    if (!key) return false;

    const entry = await cacheStore.read(key);
    const failures = Number.isFinite(entry?.consecutiveFailures) ? entry.consecutiveFailures : 0;
    if (failures < effectiveTransientThreshold) {
      return false;
    }

    const cooldownMs = resolveCooldownMs(failures);
    if (cooldownMs <= 0) {
      return false;
    }

    const lastFailedAtMs = entry?.lastFailedAt ? Date.parse(entry.lastFailedAt) : NaN;
    const nowMs = parseTimestampMs(nowOverride);
    if (!Number.isFinite(nowMs) || !Number.isFinite(lastFailedAtMs)) {
      return false;
    }

    return (nowMs - lastFailedAtMs) < cooldownMs;
  }

  async function recordTransientFailure(urlOrHost, {
    code = 'EAI_AGAIN',
    message = ''
  } = {}) {
    const hostname = extractDnsHostname(urlOrHost);
    if (!hostname || !cacheStore) return null;

    const key = `${TRANSIENT_DNS_KEY_PREFIX}${hostname}`;
    const prev = await cacheStore.read(key);
    const prevFailures = Number.isFinite(prev?.consecutiveFailures) ? prev.consecutiveFailures : 0;
    const nextFailures = prevFailures + 1;

    const rawNowMs = parseTimestampMs(now);
    const effectiveNowMs = Number.isFinite(rawNowMs) ? rawNowMs : Date.now();
    const nowIso = new Date(effectiveNowMs).toISOString();
    const firstFailedAt = prevFailures > 0 && typeof prev?.firstFailedAt === 'string'
      ? prev.firstFailedAt
      : nowIso;
    const cooldownMs = resolveCooldownMs(nextFailures);
    const cooldownActive = cooldownMs > 0;
    const cooldownUntil = cooldownActive
      ? new Date(effectiveNowMs + cooldownMs).toISOString()
      : null;

    const nextEntry = {
      hostname,
      consecutiveFailures: nextFailures,
      firstFailedAt,
      lastFailedAt: nowIso,
      cooldownUntil,
      lastCode: String(code || 'EAI_AGAIN'),
      lastError: String(message || 'transient_dns_error').slice(0, 240)
    };
    await cacheStore.write(key, nextEntry);
    return {
      ...nextEntry,
      cooldownActive,
      cooldownMs
    };
  }

  async function clearTransientCooldown(urlOrHost) {
    if (!cacheStore) return false;
    const key = cooldownKeyFor(urlOrHost);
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

  function hasPending() {
    return pendingDeadCheckpoints.length > 0 || pendingTransientDnsFailures.length > 0;
  }

  function discardPending() {
    pendingDeadCheckpoints.length = 0;
    pendingTransientDnsFailures.length = 0;
  }

  async function flushPending() {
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
          await clearTransientCooldown(item.target.websiteUrl);
        }
      }
      dnsDeadDomains += pendingDeadCheckpoints.length;
      pendingDeadCheckpoints.length = 0;
    }

    if (pendingTransientDnsFailures.length > 0) {
      if (!dryRun && cacheStore) {
        for (const item of pendingTransientDnsFailures) {
          const state = await recordTransientFailure(item.target.websiteUrl, {
            code: item.code,
            message: item.message
          });
          if (state?.cooldownActive) {
            dnsTransientCooldowns += 1;
            logger?.warn?.(
              `${logPrefix} Activating ${formatCooldownDuration(state.cooldownMs)} transient DNS cooldown for ${state.hostname} after ${state.consecutiveFailures} consecutive ${state.lastCode} failures (until ${state.cooldownUntil}).`
            );
          }
        }
      }
      pendingTransientDnsFailures.length = 0;
    }
  }

  async function checkCanary() {
    try {
      await effectiveLookupFn(canaryHost);
      return { ok: true };
    } catch (err) {
      const code = String(err?.code || err?.cause?.code || '');
      const message = String(err?.message || err || 'DNS canary lookup failed');
      return { ok: false, code, message };
    }
  }

  async function start() {
    const canary = await checkCanary();
    if (!canary.ok) {
      dnsOutageAborted = true;
      logger?.warn?.(
        `${logPrefix} DNS canary check failed (${canary.code || 'ERROR'}: ${canary.message}); aborting run cleanly without writing dead-domain checkpoints.`
      );
      return { ok: false, code: canary.code, message: canary.message };
    }
    return { ok: true };
  }

  async function checkUrl(url) {
    const hostname = typeof url === 'string' && url.trim().includes('://')
      ? extractDnsHostname(url)
      : null;
    if (!hostname) {
      return { status: 'not_found', code: 'ERR_INVALID_URL', message: `Invalid URL: ${url}`, shouldFlush: false };
    }

    if (hostResults.has(hostname)) {
      const cached = hostResults.get(hostname);
      return { ...cached, shouldFlush: false };
    }

    try {
      const resolved = await effectiveLookupFn(hostname);
      consecutiveFailures = 0;
      const resolvedAddress = typeof resolved === 'string'
        ? resolved
        : (typeof resolved?.address === 'string' ? resolved.address : '');
      if (isSinkholeOrUnroutableIp(resolvedAddress)) {
        const result = {
          status: 'not_found',
          code: 'ERR_SINKHOLE_IP',
          message: `DNS resolved ${hostname} to sinkhole/unroutable IP ${resolvedAddress}`
        };
        hostResults.set(hostname, result);
        return { ...result, shouldFlush: true };
      }
      const result = { status: 'ok' };
      hostResults.set(hostname, result);
      return { ...result, shouldFlush: true };
    } catch (err) {
      const status = classifyDnsError(err);
      const code = String(err?.code || err?.cause?.code || '');
      const message = String(err?.message || err || 'DNS lookup failed');
      consecutiveFailures += 1;

      if (consecutiveFailures >= effectiveConsecutiveThreshold) {
        const canary = await checkCanary();
        if (!canary.ok) {
          return { status: 'outage', code: canary.code, message: canary.message };
        }
        consecutiveFailures = 0;
        hostResults.set(hostname, { status, code, message });
        return { status, code, message, shouldFlush: true };
      }

      hostResults.set(hostname, { status, code, message });
      return { status, code, message, shouldFlush: false };
    }
  }

  async function checkTarget(target) {
    const websiteUrl = target?.websiteUrl;
    const preflight = await checkUrl(websiteUrl);

    if (preflight.status === 'outage') {
      discardPending();
      dnsOutageAborted = true;
      logger?.warn?.(
        `${logPrefix} DNS outage detected during pre-flight (${preflight.code || 'ERROR'}: ${preflight.message}); aborting run cleanly without writing dead-domain checkpoints.`
      );
      return { status: 'outage', code: preflight.code, message: preflight.message };
    }

    if (preflight.status === 'not_found') {
      preflightRejectedDomains += 1;
      pendingDeadCheckpoints.push({
        target,
        errorMessage: `DNS pre-flight ${preflight.code || 'ENOTFOUND'}: ${preflight.message || websiteUrl}`
      });
      if (preflight.shouldFlush) {
        await flushPending();
      }
      logger?.warn?.(
        `${logPrefix} DNS pre-flight ${preflight.code || 'ENOTFOUND'} for ${websiteUrl}; skipping Chromium scrape.`
      );
      return { status: 'not_found', code: preflight.code, message: preflight.message };
    }

    if (preflight.status === 'transient') {
      preflightRejectedDomains += 1;
      dnsTransientFailures += 1;
      const transientHost = extractDnsHostname(websiteUrl);
      if (transientHost && !recordedTransientHosts.has(transientHost)) {
        recordedTransientHosts.add(transientHost);
        pendingTransientDnsFailures.push({
          target,
          code: preflight.code || 'DNS_ERROR',
          message: preflight.message || websiteUrl
        });
      }
      if (preflight.shouldFlush) {
        await flushPending();
      }
      logger?.warn?.(
        `${logPrefix} Transient DNS error (${preflight.code || 'DNS_ERROR'}) for ${websiteUrl}; skipping without dead-domain backoff.`
      );
      return { status: 'transient', code: preflight.code, message: preflight.message };
    }

    if (hasPending()) {
      await flushPending();
    }
    if (!dryRun) {
      const recoveredTransient = await clearTransientCooldown(websiteUrl);
      if (recoveredTransient) {
        const recoveredHost = extractDnsHostname(websiteUrl) || websiteUrl;
        logger?.log?.(
          `${logPrefix} DNS recovered for ${recoveredHost}; cleared transient DNS cooldown state.`
        );
      }
    }
    return { status: 'ok' };
  }

  async function finalize() {
    if (!dnsOutageAborted && hasPending()) {
      const finalCanary = await checkCanary();
      if (finalCanary.ok) {
        await flushPending();
      } else {
        discardPending();
        dnsOutageAborted = true;
        logger?.warn?.(
          `${logPrefix} Post-run DNS canary check failed (${finalCanary.code || 'ERROR'}: ${finalCanary.message}); discarding buffered dead-domain checkpoints.`
        );
      }
    }
    return { outageAborted: dnsOutageAborted };
  }

  function getStats() {
    return {
      dnsDeadDomains,
      dnsTransientFailures,
      dnsTransientCooldowns,
      dnsOutageAborted,
      preflightRejectedDomains
    };
  }

  return {
    start,
    isInCooldown,
    checkTarget,
    finalize,
    getStats
  };
}
