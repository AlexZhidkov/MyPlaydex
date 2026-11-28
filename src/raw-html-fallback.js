/**
 * Raw HTTP Fallback & Lightweight HTML-to-Text Conversion
 * Provides a zero-dependency HTTP fetch fallback when `firecrawl-local` fails
 * with `RENDER_FAILED` or times out on a DNS-reachable HTML page (excluding PDFs).
 */

import { decodeHtmlEntities, extractAttr } from './crawlers/html-utils.js';
import { isPdfUrl } from './pdf-timetable-seeds.js';

export const DEFAULT_RAW_HTTP_TIMEOUT_MS = 15000;

const HARD_DEAD_DOMAIN_REGEX = /ENOTFOUND|EAI_NONAME|ECONNREFUSED|ERR_SOCKS_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_CERT_COMMON_NAME_INVALID|ERR_CERT_DATE_INVALID|ERR_CERT_AUTHORITY_INVALID|ERR_CONNECTION_REFUSED|URLs with embedded credentials/i;
const HARD_DEAD_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_NONAME',
  'ECONNREFUSED',
  'ERR_CONNECTION_REFUSED',
  'ERR_NAME_NOT_RESOLVED',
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
 * Determines whether a Firecrawl scrape error is eligible for raw HTTP fallback.
 * Excludes PDFs, local sidecar unavailability, and hard DNS/connection-refused failures
 * (even when wrapped inside a `RENDER_FAILED` payload).
 *
 * @param {unknown} err
 * @param {string} [url='']
 * @returns {boolean}
 */
export function isRawHttpFallbackEligibleError(err, url = '') {
  if (!err || isPdfUrl(url) || isLocalSidecarUnavailableError(err)) {
    return false;
  }

  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');

  if (HARD_DEAD_ERROR_CODES.has(code) || isHardDeadDomainError(msg)) {
    return false;
  }

  if (
    RENDER_OR_TIMEOUT_CODES.has(code)
    || err?.name === 'TimeoutError'
    || err?.name === 'AbortError'
    || RENDER_OR_TIMEOUT_REGEX.test(msg)
  ) {
    return true;
  }

  return false;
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

/**
 * Strips non-content blocks (`<script>`, `<style>`, `<noscript>`, `<svg>`, comments)
 * and converts HTML into lightweight readable text while preserving anchor links
 * as `[text](href)` for Gemini Flash extraction.
 *
 * @param {string} [html='']
 * @param {string|null} [baseUrl=null]
 * @returns {string}
 */
export function htmlToReadableText(html = '', baseUrl = null) {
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

/**
 * Fetches an HTML page directly over HTTP(S) as a fallback when `firecrawl-local`
 * fails with `RENDER_FAILED` or times out, rejecting non-200 and non-HTML responses.
 *
 * @param {string} url
 * @param {object} [options={}]
 * @returns {Promise<{ url: string, html: string, markdown: string, links: Array<string>, fromRawHttpFallback: boolean }>}
 */
export async function fetchRawHtmlFallback(url, {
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
