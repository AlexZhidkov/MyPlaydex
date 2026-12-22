/**
 * Firecrawl Local HTTP Sidecar Client
 * Talks to `firecrawl-local serve` over localhost HTTP (`fetch` only, zero npm deps),
 * enforcing serial execution (`concurrency = 1`), jittered request pacing, and
 * gzip-backed checkpoint caching via `src/file-cache.js` (ADR 0011).
 */

import path from 'node:path';
import { decodeHtmlEntities, extractAttr } from './crawlers/html-utils.js';
import { createFileCacheStore } from './file-cache.js';
import { isPdfUrl } from './pdf-timetable-seeds.js';

export const DEFAULT_FIRECRAWL_CACHE_PATH = path.resolve(
  process.cwd(),
  '.scratch/firecrawl-cache.json'
);
export const DEFAULT_FIRECRAWL_TIMEOUT_MS = 30000;
export const DEFAULT_FIRECRAWL_DELAY_MS = 1500;
export const DEFAULT_FIRECRAWL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RAW_HTTP_TIMEOUT_MS = 15000;

const HEALTHY_STATUS_VALUES = new Set(['ok', 'healthy', 'up', 'ready', 'pass']);
const HARD_DEAD_DOMAIN_REGEX = /ENOTFOUND|EAI_NONAME|ECONNREFUSED|ERR_SOCKS_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_SINKHOLE_IP|ERR_CERT_COMMON_NAME_INVALID|ERR_CERT_DATE_INVALID|ERR_CERT_AUTHORITY_INVALID|ERR_CONNECTION_REFUSED|URLs with embedded credentials/i;
const HARD_DEAD_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_NONAME',
  'ECONNREFUSED',
  'ERR_CONNECTION_REFUSED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_SINKHOLE_IP',
  'ERR_SOCKS_CONNECTION_FAILED'
]);
const RENDER_OR_TIMEOUT_CODES = new Set(['RENDER_FAILED', 'SCRAPE_TIMEOUT', 'ETIMEDOUT']);
const RENDER_OR_TIMEOUT_REGEX = /\bRENDER_FAILED\b|chrome-error|timed?\s*out|did not finish loading in time|ERR_TIMED_OUT|SCRAPE_TIMEOUT|\bHTTP\s*(?:408|504)\b/i;
const NON_HTML_CONTENT_TYPE_REGEX = /\bapplication\/pdf\b|^image\/|^video\/|^audio\/|\bapplication\/(?:octet-stream|zip)\b/i;

/**
 * Checks whether an error message indicates a hard dead domain, TLS failure,
 * connection refusal, or credentialed URL that should not trigger raw HTTP fallback.
 *
 * @param {string} [errorMessage='']
 * @returns {boolean}
 */
export function isHardDeadDomainError(errorMessage = '') {
  return HARD_DEAD_DOMAIN_REGEX.test(String(errorMessage || ''));
}

/**
 * Checks whether an error indicates the local `firecrawl-local` sidecar is unreachable.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isLocalSidecarUnavailableError(err) {
  if (!err) return false;
  if (err?.cause?.code === 'ECONNREFUSED' || err?.code === 'ECONNREFUSED') {
    return true;
  }
  const msg = String(err?.message || err || '');
  return !msg.startsWith('Firecrawl /v2/') && /\bfetch failed\b|\bECONNREFUSED\b/i.test(msg);
}

/**
 * Evaluates a Firecrawl `/health` response payload.
 *
 * @param {unknown} healthResult
 * @returns {boolean}
 */
export function isFirecrawlHealthOk(healthResult) {
  if (healthResult === false) return false;
  if (healthResult && typeof healthResult === 'object') {
    if (healthResult.ok === false || healthResult.healthy === false || healthResult.success === false) {
      return false;
    }
    if (typeof healthResult.status === 'string') {
      const normalizedStatus = healthResult.status.trim().toLowerCase();
      if (normalizedStatus && !HEALTHY_STATUS_VALUES.has(normalizedStatus)) {
        return false;
      }
    }
  }
  return true;
}

function isRawHttpFallbackEligibleError(err, url = '') {
  if (!err || isPdfUrl(url) || isLocalSidecarUnavailableError(err)) {
    return false;
  }

  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');

  if (HARD_DEAD_ERROR_CODES.has(code) || isHardDeadDomainError(msg)) {
    return false;
  }

  return (
    RENDER_OR_TIMEOUT_CODES.has(code)
    || err?.name === 'TimeoutError'
    || err?.name === 'AbortError'
    || RENDER_OR_TIMEOUT_REGEX.test(msg)
  );
}

function resolveHref(rawHref, baseUrl) {
  if (!rawHref) return '';
  if (!baseUrl) return rawHref;
  try {
    return new URL(rawHref, baseUrl).href;
  } catch {
    return rawHref;
  }
}

function htmlToReadableText(html = '', baseUrl = null) {
  if (!html || typeof html !== 'string') return '';

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '');

  cleaned = cleaned.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, innerHtml) => {
    const innerText = decodeHtmlEntities(String(innerHtml || '').replace(/<[^>]+>/g, ' '))
      .replace(/[\s\u00a0]+/g, ' ')
      .trim();
    if (!innerText) return '';

    const rawHref = extractAttr(attrs, 'href');
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) {
      return ` ${innerText} `;
    }

    const resolvedHref = resolveHref(rawHref, baseUrl);
    return ` [${innerText}](${resolvedHref}) `;
  });

  cleaned = cleaned
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<(?:li|tr)\b[^>]*>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|article|section|header|footer|main|aside|blockquote|dt|dd|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(cleaned);
  return decoded
    .split('\n')
    .map(line => line.replace(/[ \t\r\f\v\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

async function fetchRawHtmlFallback(url, {
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_RAW_HTTP_TIMEOUT_MS
} = {}) {
  const fetchOptions = {
    method: 'GET',
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'User-Agent': 'MyPlaydexBot/1.0 (+https://myplaydex.com)'
    }
  };
  if (typeof AbortSignal?.timeout === 'function' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    fetchOptions.signal = AbortSignal.timeout(timeoutMs);
  }

  const response = await fetchFn(url, fetchOptions);
  if (!response?.ok) {
    throw new Error(`Raw HTTP fallback failed for ${url}: HTTP ${response?.status ?? 'unknown'}`);
  }

  const contentType = String(response.headers?.get?.('content-type') || '').trim();
  if (contentType && NON_HTML_CONTENT_TYPE_REGEX.test(contentType)) {
    throw new Error(`Raw HTTP fallback rejected non-HTML content-type (${contentType}) for ${url}`);
  }

  const html = await response.text();
  if (typeof html !== 'string' || !html.trim()) {
    throw new Error(`Raw HTTP fallback returned empty body for ${url}`);
  }

  const resolvedUrl = response.url || url;
  return {
    url: resolvedUrl,
    html,
    markdown: htmlToReadableText(html, resolvedUrl),
    links: [],
    fromRawHttpFallback: true
  };
}

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function computeJitteredDelayMs(delayMs, randomFn = Math.random) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  const factor = 0.7 + randomFn() * 0.6;
  return Math.round(delayMs * factor);
}

function isFreshCacheEntry(entry, nowMs, ttlMs, refresh) {
  if (refresh || !entry || typeof entry !== 'object') {
    return false;
  }
  const fetchedAtMs = entry.fetchedAt ? Date.parse(entry.fetchedAt) : NaN;
  if (!Number.isFinite(fetchedAtMs)) {
    return false;
  }
  return (nowMs - fetchedAtMs) <= ttlMs;
}

function normalizeMapLinks(rawLinks) {
  if (!Array.isArray(rawLinks)) return [];
  const urls = [];
  for (const item of rawLinks) {
    if (typeof item === 'string' && item.trim()) {
      urls.push(item.trim());
    } else if (item && typeof item === 'object' && typeof item.url === 'string' && item.url.trim()) {
      urls.push(item.url.trim());
    }
  }
  return urls;
}

/**
 * Creates a serial, jitter-paced, cache-backed client for `firecrawl-local serve`.
 * Returns `null` if `baseUrl` is missing or invalid so callers degrade gracefully.
 *
 * @param {object} [options={}]
 * @returns {object|null}
 */
export function createFirecrawlClient({
  baseUrl,
  token = null,
  fetchFn = globalThis.fetch,
  rawFetchFn = fetchFn,
  sleepFn = defaultSleep,
  randomFn = Math.random,
  nowFn = () => Date.now(),
  cacheStore = null,
  cacheTtlMs = DEFAULT_FIRECRAWL_CACHE_TTL_MS,
  delayMs = DEFAULT_FIRECRAWL_DELAY_MS,
  timeoutMs = DEFAULT_FIRECRAWL_TIMEOUT_MS,
  rawHttpFallback = true,
  rawHttpTimeoutMs = DEFAULT_RAW_HTTP_TIMEOUT_MS,
  logger = console
} = {}) {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  if (!normalizedBaseUrl) {
    return null;
  }

  let serialTail = Promise.resolve();
  let liveRequestsSent = 0;
  let rawHttpFallbackCalls = 0;
  let rawHttpFallbackSuccesses = 0;

  function enqueueSerial(task) {
    const run = serialTail.then(task, task);
    serialTail = run.then(() => {}, () => {});
    return run;
  }

  function buildHeaders(includeJson = true) {
    const headers = {};
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (typeof token === 'string' && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    return headers;
  }

  async function paceLiveRequest() {
    if (liveRequestsSent > 0 && delayMs > 0) {
      const waitMs = computeJitteredDelayMs(delayMs, randomFn);
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
    }
    liveRequestsSent += 1;
  }

  async function postJson(endpoint, payload, requestTimeoutMs) {
    const effectiveTimeout = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs
      : timeoutMs;
    const fetchOptions = {
      method: 'POST',
      headers: buildHeaders(true),
      body: JSON.stringify(payload)
    };
    if (typeof AbortSignal?.timeout === 'function' && effectiveTimeout > 0) {
      fetchOptions.signal = AbortSignal.timeout(effectiveTimeout);
    }

    const response = await fetchFn(`${normalizedBaseUrl}${endpoint}`, fetchOptions);
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Firecrawl ${endpoint} HTTP ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
    }

    const parsed = await response.json();
    if (parsed && parsed.success === false) {
      const codePrefix = parsed.code && (!parsed.error || !String(parsed.error).includes(parsed.code))
        ? `${parsed.code}: `
        : '';
      const detail = parsed.error || parsed.code || 'unknown error';
      const err = new Error(`Firecrawl ${endpoint} failed: ${codePrefix}${detail}`);
      if (parsed.code) {
        err.code = parsed.code;
      }
      throw err;
    }
    return parsed;
  }

  return {
    baseUrl: normalizedBaseUrl,

    async health(requestTimeoutMs = 5000) {
      const fetchOptions = {
        method: 'GET',
        headers: buildHeaders(false)
      };
      if (typeof AbortSignal?.timeout === 'function' && requestTimeoutMs > 0) {
        fetchOptions.signal = AbortSignal.timeout(requestTimeoutMs);
      }
      const response = await fetchFn(`${normalizedBaseUrl}/health`, fetchOptions);
      if (!response.ok) {
        throw new Error(`Firecrawl /health HTTP ${response.status}`);
      }
      return response.json();
    },

    async checkHealth(requestTimeoutMs = 5000) {
      let healthResult;
      try {
        healthResult = await this.health(requestTimeoutMs);
      } catch (err) {
        return {
          ok: false,
          reason: 'firecrawl_unavailable',
          detail: err?.message || String(err)
        };
      }
      if (!isFirecrawlHealthOk(healthResult)) {
        return {
          ok: false,
          reason: 'firecrawl_unhealthy',
          detail: JSON.stringify(healthResult)
        };
      }
      return { ok: true, result: healthResult };
    },

    async scrape(url, {
      formats = ['html', 'links'],
      onlyMainContent = false,
      refresh = false,
      timeoutMs: perCallTimeoutMs,
      rawHttpFallback: perCallRawHttpFallback,
      rawHttpTimeoutMs: perCallRawHttpTimeoutMs
    } = {}) {
      const normalizedFormats = Array.isArray(formats) && formats.length > 0 ? formats : ['html', 'links'];
      const cacheKey = `scrape|${normalizedFormats.join(',')}|${onlyMainContent ? 'main' : 'full'}|${url}`;

      return enqueueSerial(async () => {
        if (cacheStore) {
          const cached = await cacheStore.read(cacheKey);
          if (isFreshCacheEntry(cached, nowFn(), cacheTtlMs, refresh)) {
            return {
              url,
              html: typeof cached.body === 'string' ? cached.body : (cached.html ?? null),
              rawHtml: cached.rawHtml ?? null,
              markdown: cached.markdown ?? null,
              links: Array.isArray(cached.links) ? cached.links : [],
              metadata: cached.metadata ?? null,
              fromCache: true
            };
          }
        }

        await paceLiveRequest();

        const effectiveTimeout = Number.isFinite(perCallTimeoutMs) && perCallTimeoutMs > 0
          ? perCallTimeoutMs
          : timeoutMs;
        let json;
        try {
          json = await postJson(
            '/v2/scrape',
            {
              url,
              formats: normalizedFormats,
              onlyMainContent: Boolean(onlyMainContent),
              timeout: effectiveTimeout
            },
            effectiveTimeout + 5000
          );
        } catch (scrapeErr) {
          const allowFallback = perCallRawHttpFallback ?? rawHttpFallback;
          if (!allowFallback || !isRawHttpFallbackEligibleError(scrapeErr, url)) {
            throw scrapeErr;
          }

          rawHttpFallbackCalls += 1;
          logger?.warn?.(
            `[Firecrawl Client] Scrape failed for ${url} (${scrapeErr?.message || scrapeErr}); falling back to raw HTTP fetch.`
          );

          try {
            const fallback = await fetchRawHtmlFallback(url, {
              fetchFn: rawFetchFn,
              timeoutMs: perCallRawHttpTimeoutMs ?? rawHttpTimeoutMs
            });
            rawHttpFallbackSuccesses += 1;
            return {
              url: fallback.url,
              html: fallback.html,
              rawHtml: null,
              markdown: fallback.markdown,
              links: [],
              metadata: null,
              fromCache: false,
              usedRawHttpFallback: true,
              fromRawHttpFallback: true
            };
          } catch (fallbackErr) {
            throw new Error(
              `${scrapeErr?.message || scrapeErr} | raw HTTP fallback failed: ${fallbackErr?.message || fallbackErr}`
            );
          }
        }

        const data = json?.data && typeof json.data === 'object' ? json.data : {};
        const html = typeof data.html === 'string' ? data.html : null;
        const rawHtml = typeof data.rawHtml === 'string' ? data.rawHtml : null;
        const markdown = typeof data.markdown === 'string' ? data.markdown : null;
        const links = Array.isArray(data.links) ? data.links.filter(l => typeof l === 'string') : [];
        const metadata = data.metadata && typeof data.metadata === 'object' ? data.metadata : null;

        if (cacheStore) {
          try {
            // Store largest HTML payload in `body` so file-cache.js gzip-compresses > 8 KB payloads
            const primaryHtml = rawHtml || html || '';
            await cacheStore.write(cacheKey, {
              url,
              fetchedAt: new Date(nowFn()).toISOString(),
              body: primaryHtml,
              ...(rawHtml && html && rawHtml !== html ? { html } : {}),
              markdown,
              links,
              metadata
            });
          } catch (err) {
            logger?.warn?.(`[Firecrawl Client] Cache write failed for ${url}: ${err.message}`);
          }
        }

        return {
          url,
          html: html ?? rawHtml,
          rawHtml,
          markdown,
          links,
          metadata,
          fromCache: false
        };
      });
    },

    async map(url, { refresh = false, timeoutMs: perCallTimeoutMs, cacheTtlMs: perCallCacheTtlMs } = {}) {
      const cacheKey = `map|${url}`;
      const effectiveTtlMs = Number.isFinite(perCallCacheTtlMs) && perCallCacheTtlMs >= 0
        ? perCallCacheTtlMs
        : cacheTtlMs;

      return enqueueSerial(async () => {
        if (cacheStore) {
          const cached = await cacheStore.read(cacheKey);
          if (isFreshCacheEntry(cached, nowFn(), effectiveTtlMs, refresh)) {
            return {
              url,
              links: Array.isArray(cached.links) ? cached.links : [],
              fromCache: true
            };
          }
        }

        await paceLiveRequest();

        const json = await postJson('/v2/map', { url }, perCallTimeoutMs);
        const links = normalizeMapLinks(json?.links ?? json?.data?.links);

        if (cacheStore) {
          try {
            await cacheStore.write(cacheKey, {
              url,
              fetchedAt: new Date(nowFn()).toISOString(),
              links
            });
          } catch (err) {
            logger?.warn?.(`[Firecrawl Client] Cache write failed for map ${url}: ${err.message}`);
          }
        }

        return {
          url,
          links,
          fromCache: false
        };
      });
    },

    getStats() {
      return {
        rawHttpFallbackCalls,
        rawHttpFallbackSuccesses
      };
    },

    async flushCache() {
      if (typeof cacheStore?.prune === 'function') {
        const maxAgeMs = Math.max(cacheTtlMs, 14 * 24 * 60 * 60 * 1000);
        const nowMs = nowFn();
        await cacheStore.prune(({ entry }) => {
          if (!entry || typeof entry !== 'object' || !entry.fetchedAt) {
            return false;
          }
          const fetchedAtMs = Date.parse(entry.fetchedAt);
          if (!Number.isFinite(fetchedAtMs)) {
            return false;
          }
          return (nowMs - fetchedAtMs) > maxAgeMs;
        }, { sweepOrphans: true });
      }
      await cacheStore?.flush?.();
    }
  };
}

/**
 * Convenience factory that resolves `FIRECRAWL_LOCAL_URL` from environment variables
 * and attaches the default gzip-backed file cache store.
 *
 * @param {object} [env=process.env]
 * @param {object} [overrides={}]
 * @returns {object|null}
 */
export function createFirecrawlClientFromEnv(env = process.env, overrides = {}) {
  const baseUrl = overrides.baseUrl ?? env.FIRECRAWL_LOCAL_URL;
  if (!normalizeBaseUrl(baseUrl)) {
    return null;
  }

  const cacheStore = overrides.cacheStore !== undefined
    ? overrides.cacheStore
    : createFileCacheStore(DEFAULT_FIRECRAWL_CACHE_PATH, { flushEvery: 10 });

  return createFirecrawlClient({
    baseUrl,
    token: overrides.token ?? env.FIRECRAWL_LOCAL_TOKEN ?? null,
    cacheStore,
    ...overrides
  });
}
