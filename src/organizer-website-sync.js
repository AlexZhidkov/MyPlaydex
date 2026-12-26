/**
 * Firecrawl Organizer Website Drip Sync CLI
 * Selects prioritized Tier-1 Organizer websites, maps candidate activity/timetable URLs
 * via `/v2/map` (cached 14 days, capped at 3–5 URLs), scrapes via `firecrawl-local`,
 * extracts deterministic Schema.org Event JSON-LD Activity listings, and ingests them
 * through sanitization, entity matching, and deduplication with 7d/30d backoff (ADR 0013).
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { reconcileStaleWeeklyActivities } from './activity-deduplicator.js';
export { reconcileStaleWeeklyActivities };
import { createActivityIngestionCommitter } from './activity-ingestion-committer.js';
import { withCliRuntime } from './cli-runtime.js';
import {
  extractJsonLdActivities,
  formatSchemaAddress,
  parseActivityCost
} from './crawlers/eventbrite-parser.js';
import { resolveUrl } from './crawlers/html-utils.js';
import {
  collectKnownOrganizerHosts,
  DEFAULT_DIRECTORY_SOURCES,
  harvestDirectoryDomains,
  normalizeDomainHost
} from './directory-harvester.js';
import { matchVenueByNameOnly } from './entity-matcher.js';
import {
  DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD,
  DEFAULT_DNS_CANARY_HOST,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  createDnsPreflightSession
} from './dns-preflight.js';
export {
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_SCHEDULE_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD
};
import { createFileCacheStore } from './file-cache.js';
import {
  hasMatchingPathSegment,
  isExcludedFixturePortalHost,
  isExcludedFixtureUrl
} from './excluded-sources.js';
import {
  createFirecrawlClientFromEnv,
  isFirecrawlHealthOk,
  isHardDeadDomainError,
  isLocalSidecarUnavailableError
} from './firecrawl-client.js';
import {
  buildOrganizerWebsiteSourceRef,
  createWebActivityExtractor,
  extractJsonLdWebsiteActivities
} from './web-activity-extractor.js';

/**
 * Confirmed dead or permanently unreachable Organizer website domains excluded from
 * the Firecrawl Organizer Website drip sync (normalized lowercase hostnames without `www.`).
 */
export const DEFAULT_SKIPPED_ORGANIZER_DOMAINS = Object.freeze([
  // Defunct multi-tenant club/ISP hosting platforms (0 alive in organizer catalog)
  'myclub.org.au', // All club subdomains NXDOMAIN (45+ defunct clubs)
  'iinet.net.au', // Defunct iiNet member pages (203.0.178.91 TCP timeout / ERR_SOCKS_CONNECTION_FAILED)
  'webs.com', // Permanently shut down by Vistaprint (redirects to webs-shutdown)
  'websyte.com.au', // Defunct hosting (76.12.71.174 TCP timeout / ERR_SOCKS_CONNECTION_FAILED)
  'sportzvault.com', // NXDOMAIN defunct legacy Cricket Australia platform
  // Confirmed dead individual organizer domains
  'unigames.com.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'avacademy.com.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'apacherebels.com', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'applecrossswimmingclub.com.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'aquajetsswimmingclubwa.com.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'ajnc.org.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'thearcherycentre.com.au', // ERR_CERT_COMMON_NAME_INVALID
  'abrc.asn.au', // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
  'armadaleraiders.com' // NXDOMAIN / ERR_SOCKS_CONNECTION_FAILED
]);

/**
 * External social and ticketing platforms excluded from Organizer website Firecrawl sync
 * because they either have dedicated sync pipelines (Facebook, Eventbrite, Humanitix, Meetup)
 * or sit behind login walls (Facebook, Instagram) and cause global `/v2/map` cross-contamination.
 */
export const EXCLUDED_EXTERNAL_PLATFORM_DOMAINS = Object.freeze([
  'facebook.com',
  'fb.com',
  'instagram.com',
  'eventbrite.com',
  'eventbrite.com.au',
  'humanitix.com',
  'meetup.com'
]);

function normalizeSkipHost(hostname = '') {
  return String(hostname).trim().toLowerCase().replace(/^www\./, '');
}

/**
 * Returns true if `websiteUrl` belongs to an excluded external social/ticketing platform
 * (matching exact normalized host or any subdomain).
 *
 * @param {string} websiteUrl
 * @param {Iterable<string>} [excludedDomains=EXCLUDED_EXTERNAL_PLATFORM_DOMAINS]
 * @returns {boolean}
 */
export function isExcludedExternalPlatformHost(
  websiteUrl,
  excludedDomains = EXCLUDED_EXTERNAL_PLATFORM_DOMAINS
) {
  return isSkippedOrganizerDomain(websiteUrl, excludedDomains);
}

/**
 * Returns true if `websiteUrl` belongs to a domain in `skipDomains`
 * (matching exact normalized host or any subdomain).
 *
 * @param {string} websiteUrl
 * @param {Iterable<string>} [skipDomains=DEFAULT_SKIPPED_ORGANIZER_DOMAINS]
 * @returns {boolean}
 */
export function isSkippedOrganizerDomain(websiteUrl, skipDomains = DEFAULT_SKIPPED_ORGANIZER_DOMAINS) {
  if (typeof websiteUrl !== 'string' || !websiteUrl.trim()) {
    return false;
  }
  let host;
  try {
    host = normalizeSkipHost(new URL(websiteUrl).hostname);
  } catch {
    return false;
  }
  if (!host) {
    return false;
  }

  for (const rawEntry of skipDomains || []) {
    const entry = normalizeSkipHost(rawEntry);
    if (!entry) continue;
    if (host === entry || host.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}
import { isOwnOrganizerWebsite } from './organizer-website-policy.js';
import { createPlacesVenueLookupFromEnv } from './places-venue-lookup.js';
import { PERTH_SUBURBS } from '../public/shared/perth-suburbs.js';
import {
  DEFAULT_PDF_SCRAPE_TIMEOUT_MS,
  DEFAULT_PDF_TIMETABLE_SEEDS,
  isPdfUrl,
  scorePdfCandidateUrl
} from './pdf-timetable-seeds.js';
import { createVenueResolver } from './venue-resolver.js';

export const DEFAULT_ORGANIZER_WEBSITE_CACHE_PATH = path.resolve(
  process.cwd(),
  '.scratch/organizer-website-sync-cache.json'
);
export const DEFAULT_MAX_DOMAINS = 10;
export const DEFAULT_MAX_URLS_PER_DOMAIN = 5;
export const DEFAULT_PREFLIGHT_REJECTION_MULTIPLIER = 5;
export const DEFAULT_MAP_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_PRODUCTIVE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ZERO_YIELD_BACKOFF_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_FAILURE_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_DEAD_DOMAIN_BACKOFF_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_DEAD_DOMAIN_BACKOFF_SCHEDULE_MS = Object.freeze([
  DEFAULT_DEAD_DOMAIN_BACKOFF_MS,
  90 * 24 * 60 * 60 * 1000,
  180 * 24 * 60 * 60 * 1000
]);
export const DEFAULT_LLM_FAILURE_BACKOFF_SCHEDULE_MS = Object.freeze([
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000
]);

const HIGH_SIGNAL_KEYWORDS = [
  '/events',
  '/calendar',
  '/whats-on',
  '/whatson',
  '/schedule',
  '/sessions',
  '/training',
  '/programs',
  '/programmes',
  '/play',
  '/social',
  '/competitions',
  '/workshops',
  '/activities'
];

const EXCLUDED_NON_ACTIVITY_PATH_SEGMENTS = new Set([
  'product',
  'products',
  'shop',
  'cart',
  'checkout',
  'product-category',
  'product-tag',
  'my-account',
  'tag',
  'category',
  'author',
  'feed',
  // Class timetables are for people who have already joined (ADR 0024)
  'classes',
  'timetable',
  'timetables',
  'class-timetable',
  'class-schedule'
]);

const EXTERNAL_PLATFORM_SOURCES = new Set(['eventbrite', 'meetup', 'facebook']);
const EXTERNAL_PLATFORM_URL_REGEX = /\b(?:eventbrite\.|meetup\.|facebook\.com|fb\.com)\b/i;

function getArgValue(argv, flag) {
  const prefix = `--${flag}=`;
  const eqMatch = argv.find(a => a.startsWith(prefix));
  if (eqMatch) {
    return eqMatch.slice(prefix.length);
  }
  const exactFlag = `--${flag}`;
  const idx = argv.indexOf(exactFlag);
  if (idx !== -1 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) {
    return argv[idx + 1];
  }
  return undefined;
}

function parseIntArg(rawValue, fallback, min = 0) {
  if (rawValue === undefined) return fallback;
  const parsed = parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/**
 * Parses CLI arguments for the Organizer website drip sync CLI.
 * Defaults to dry-run unless `--apply` is passed without `--dry-run`.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @returns {object}
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  const noFirecrawl = argv.includes('--no-firecrawl');
  const firecrawlUrl = noFirecrawl
    ? null
    : (getArgValue(argv, 'firecrawl-url') || env.FIRECRAWL_LOCAL_URL || null);

  const rawMaxDomains = getArgValue(argv, 'max-domains') ?? getArgValue(argv, 'limit');
  const maxDomains = parseIntArg(rawMaxDomains, DEFAULT_MAX_DOMAINS, 1);
  const maxUrlsPerDomain = parseIntArg(
    getArgValue(argv, 'max-urls-per-domain'),
    DEFAULT_MAX_URLS_PER_DOMAIN,
    1
  );

  return {
    dryRun: !apply,
    refresh: argv.includes('--refresh'),
    force: argv.includes('--force'),
    harvestDirectories: !argv.includes('--no-directories') && !getArgValue(argv, 'organizer'),
    includePdfSeeds: !argv.includes('--no-pdf-seeds') && !getArgValue(argv, 'organizer'),
    organizer: getArgValue(argv, 'organizer'),
    maxDomains,
    maxUrlsPerDomain,
    useAdc: argv.includes('--use-adc') || Boolean(env.FIREBASE_USE_ADC),
    noLlm: argv.includes('--no-llm'),
    project: getArgValue(argv, 'project') || env.FIREBASE_PROJECT_ID || 'myplaydex',
    firecrawlUrl
  };
}

const FQDN_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FQDN_TLD_REGEX = /^(?:[a-z]{2,}|xn--[a-z0-9]{2,})$/;

/**
 * Checks whether a hostname is a valid, non-single-label FQDN with a valid domain suffix.
 *
 * @param {unknown} hostname
 * @returns {boolean}
 */
function isValidFqdnHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const lower = hostname.toLowerCase();
  if (!lower || lower.length > 253 || lower.startsWith('.') || lower.endsWith('.')) {
    return false;
  }
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  if (!labels.every(label => FQDN_LABEL_REGEX.test(label))) {
    return false;
  }
  return FQDN_TLD_REGEX.test(labels[labels.length - 1]);
}

/**
 * Normalizes an Organizer website URL to a canonical http(s) URL with a valid FQDN hostname,
 * or returns null.
 *
 * @param {unknown} rawUrl
 * @returns {string|null}
 */
export function normalizeWebsiteUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject whitespace (spaces, tabs, newlines) in authority before WHATWG URL strips control chars
  const authorityMatch = trimmed.match(/^https?:\/\/([^/?#]*)/i);
  if (!authorityMatch || !authorityMatch[1] || /\s/.test(authorityMatch[1])) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!isValidFqdnHostname(parsed.hostname)) {
      return null;
    }
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeHost(hostname = '') {
  return String(hostname).toLowerCase().replace(/^www\./, '');
}

function scoreCandidateUrl(parsedUrl) {
  if (
    isExcludedFixtureUrl(parsedUrl.href) ||
    hasMatchingPathSegment(parsedUrl.pathname, EXCLUDED_NON_ACTIVITY_PATH_SEGMENTS)
  ) {
    return null;
  }
  if (parsedUrl.pathname.toLowerCase().endsWith('.pdf')) {
    return scorePdfCandidateUrl(parsedUrl);
  }
  const lowerPath = `${parsedUrl.pathname}${parsedUrl.search}`.toLowerCase();
  let keywordMatchIndex = -1;
  for (let i = 0; i < HIGH_SIGNAL_KEYWORDS.length; i++) {
    if (lowerPath.includes(HIGH_SIGNAL_KEYWORDS[i])) {
      keywordMatchIndex = i;
      break;
    }
  }
  if (keywordMatchIndex === -1) {
    return null;
  }

  let score = 100 - keywordMatchIndex * 2;
  const segments = parsedUrl.pathname.split('/').filter(Boolean).length;
  score -= segments * 3;
  if (parsedUrl.search) {
    score -= 5;
  }
  return score;
}

function getMultiTenantPathScope(parsedBaseUrl, baseHost) {
  const isApexMultiTenant = MULTI_TENANT_PLATFORM_HOSTS.has(baseHost);
  const isWixSiteSubdomain = baseHost.endsWith('.wixsite.com');
  if (!isApexMultiTenant && !isWixSiteSubdomain) {
    return { scoped: false, prefix: null };
  }
  const segments = parsedBaseUrl.pathname.toLowerCase().split('/').filter(Boolean);
  if (segments.length === 0) {
    // Subdomain-hosted Wix root is already tenant-scoped by subdomain; apex multi-tenant root is not
    return isWixSiteSubdomain ? { scoped: false, prefix: null } : { scoped: true, prefix: null };
  }
  if (baseHost === 'sites.google.com' && (segments[0] === 'view' || segments[0] === 'site')) {
    return { scoped: true, prefix: segments.length >= 2 ? `/${segments[0]}/${segments[1]}` : null };
  }
  return { scoped: true, prefix: `/${segments[0]}` };
}

/**
 * Filters `/v2/map` (or extracted HTML) links to same-site high-signal activity/timetable/PDF URLs,
 * capped at `maxUrls` (default 5), falling back to `[baseUrl]` when `fallbackToBase` is true and none match.
 * On multi-tenant hosts (e.g. `revolutionise.com.au`, `sites.google.com`, `wixsite.com`), links are
 * additionally scoped to the organizer's tenant path prefix to prevent cross-tenant crawling.
 *
 * @param {Array<string>} [links=[]]
 * @param {string} baseUrl
 * @param {object} [options={}]
 * @returns {Array<string>}
 */
export function filterCandidateUrls(
  links = [],
  baseUrl,
  { maxUrls = DEFAULT_MAX_URLS_PER_DOMAIN, fallbackToBase = true, excludeUrls = null } = {}
) {
  const normalizedBase = normalizeWebsiteUrl(baseUrl);
  if (!normalizedBase) return [];

  const parsedBase = new URL(normalizedBase);
  const baseHost = normalizeHost(parsedBase.hostname);
  const tenantScope = getMultiTenantPathScope(parsedBase, baseHost);
  const cap = Number.isFinite(maxUrls) && maxUrls > 0 ? Math.floor(maxUrls) : DEFAULT_MAX_URLS_PER_DOMAIN;
  const excluded = excludeUrls instanceof Set
    ? excludeUrls
    : new Set(Array.isArray(excludeUrls) ? excludeUrls.map(normalizeWebsiteUrl).filter(Boolean) : []);

  const scoredByUrl = new Map();
  for (const rawLink of Array.isArray(links) ? links : []) {
    const normalized = normalizeWebsiteUrl(rawLink);
    if (!normalized || excluded.has(normalized)) continue;
    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      continue;
    }
    if (normalizeHost(parsed.hostname) !== baseHost) {
      continue;
    }
    if (tenantScope.scoped) {
      if (!tenantScope.prefix) {
        continue;
      }
      const candidatePath = parsed.pathname.toLowerCase().replace(/\/+$/, '') || '/';
      if (candidatePath !== tenantScope.prefix && !candidatePath.startsWith(`${tenantScope.prefix}/`)) {
        continue;
      }
    }
    const score = scoreCandidateUrl(parsed);
    if (score === null) continue;
    if (!scoredByUrl.has(normalized) || scoredByUrl.get(normalized) < score) {
      scoredByUrl.set(normalized, score);
    }
  }

  if (scoredByUrl.size === 0) {
    if (!fallbackToBase || isExcludedFixtureUrl(normalizedBase)) {
      return [];
    }
    return [normalizedBase];
  }

  return Array.from(scoredByUrl.entries())
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, cap)
    .map(([url]) => url);
}

const ANCHOR_HREF_REGEX = /<a\b[^>]*?\s+href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * Extracts resolved http(s) URLs from `<a href="...">` attributes in HTML.
 *
 * @param {string} html
 * @param {string} baseUrl
 * @returns {Array<string>}
 */
export function extractHtmlLinks(html, baseUrl) {
  if (typeof html !== 'string' || !html) return [];
  const normalizedBase = normalizeWebsiteUrl(baseUrl);
  if (!normalizedBase) return [];

  const links = [];
  ANCHOR_HREF_REGEX.lastIndex = 0;
  let match;
  while ((match = ANCHOR_HREF_REGEX.exec(html)) !== null) {
    const rawHref = match[1] ?? match[2] ?? match[3] ?? '';
    const resolved = resolveUrl(normalizedBase, rawHref);
    if (resolved) {
      links.push(resolved);
    }
  }
  return links;
}

/**
 * Discovers same-domain high-signal subpage URLs from scraped homepage HTML,
 * excluding `baseUrl` and any URLs in `excludeUrls`.
 *
 * @param {string} html
 * @param {string} baseUrl
 * @param {object} [options={}]
 * @returns {Array<string>}
 */
export function discoverHomepageCandidateUrls(
  html,
  baseUrl,
  { maxUrls = DEFAULT_MAX_URLS_PER_DOMAIN - 1, excludeUrls = null } = {}
) {
  if (!Number.isFinite(maxUrls) || maxUrls <= 0) return [];
  const normalizedBase = normalizeWebsiteUrl(baseUrl);
  if (!normalizedBase) return [];

  const links = extractHtmlLinks(html, normalizedBase);
  return filterCandidateUrls(links, normalizedBase, {
    maxUrls,
    fallbackToBase: false,
    excludeUrls: [normalizedBase, ...(excludeUrls || [])]
  });
}

function hasExternalPlatformSource(organizer, orgActivities = []) {
  if (typeof organizer?.contact?.facebook === 'string' && organizer.contact.facebook.trim()) {
    return true;
  }
  const orgUrls = [organizer?.source_url, organizer?.raw_source_url];
  for (const url of orgUrls) {
    if (typeof url === 'string' && EXTERNAL_PLATFORM_URL_REGEX.test(url)) {
      return true;
    }
  }
  for (const ref of Array.isArray(organizer?.sources) ? organizer.sources : []) {
    const src = typeof ref?.source === 'string' ? ref.source.toLowerCase().trim() : '';
    if (EXTERNAL_PLATFORM_SOURCES.has(src)) return true;
    if (typeof ref?.source_url === 'string' && EXTERNAL_PLATFORM_URL_REGEX.test(ref.source_url)) {
      return true;
    }
  }
  for (const act of orgActivities) {
    const actSource = typeof act?.source === 'string' ? act.source.toLowerCase().trim() : '';
    if (EXTERNAL_PLATFORM_SOURCES.has(actSource)) return true;
    for (const ref of Array.isArray(act?.sources) ? act.sources : []) {
      const refSrc = typeof ref?.source === 'string' ? ref.source.toLowerCase().trim() : '';
      if (EXTERNAL_PLATFORM_SOURCES.has(refSrc)) return true;
    }
  }
  return false;
}

function isActivityActive(activity, nowMs) {
  if (!activity?.expire_at) return true;
  const expireMs = typeof activity.expire_at?.toMillis === 'function'
    ? activity.expire_at.toMillis()
    : Date.parse(activity.expire_at);
  return !Number.isFinite(expireMs) || expireMs > nowMs;
}

function checkpointKeyForWebsite(websiteUrl) {
  return `drip_checkpoint|${websiteUrl}`;
}

function buildPreservedFailureCheckpointBase(prev, target) {
  return {
    organizerId: target.organizer.id,
    organizerName: target.organizer.name,
    isHarvestedDomain: Boolean(target.isHarvestedDomain),
    websiteUrl: target.websiteUrl,
    ...(prev?.lastCrawledAt ? { lastCrawledAt: prev.lastCrawledAt } : {}),
    ...(Number.isFinite(prev?.lastYieldCount) ? { lastYieldCount: prev.lastYieldCount } : {}),
    ...(typeof prev?.llmEnabled === 'boolean' ? { llmEnabled: prev.llmEnabled } : {}),
    ...(prev?.lastFailedAt ? { lastFailedAt: prev.lastFailedAt } : {}),
    ...(Number.isFinite(prev?.consecutiveFailures) ? { consecutiveFailures: prev.consecutiveFailures } : {}),
    ...(prev?.lastError ? { lastError: prev.lastError } : {}),
    ...(prev?.lastLlmFailedAt ? { lastLlmFailedAt: prev.lastLlmFailedAt } : {}),
    ...(Number.isFinite(prev?.consecutiveLlmFailures) ? { consecutiveLlmFailures: prev.consecutiveLlmFailures } : {}),
    ...(prev?.lastLlmError ? { lastLlmError: prev.lastLlmError } : {})
  };
}

async function writeDeadDomainCheckpoint({ cacheStore, target, now, errorMessage }) {
  if (!cacheStore) return;
  const key = checkpointKeyForWebsite(target.websiteUrl);
  const prev = await cacheStore.read(key);
  const prevFailures = Number.isFinite(prev?.consecutiveFailures) ? prev.consecutiveFailures : 0;
  await cacheStore.write(key, {
    ...buildPreservedFailureCheckpointBase(prev, target),
    lastFailedAt: now.toISOString(),
    consecutiveFailures: prevFailures + 1,
    lastError: String(errorMessage || 'scrape_failed').slice(0, 240)
  });
}

async function writeLlmFailureCheckpoint({ cacheStore, target, now, errorMessage }) {
  if (!cacheStore) return;
  const key = checkpointKeyForWebsite(target.websiteUrl);
  const prev = await cacheStore.read(key);
  const prevLlmFailures = Number.isFinite(prev?.consecutiveLlmFailures) ? prev.consecutiveLlmFailures : 0;
  await cacheStore.write(key, {
    ...buildPreservedFailureCheckpointBase(prev, target),
    lastLlmFailedAt: now.toISOString(),
    consecutiveLlmFailures: prevLlmFailures + 1,
    lastLlmError: String(errorMessage || 'llm_extraction_failed').slice(0, 240)
  });
}

async function readDripTargetBackoffState({
  cacheStore,
  dnsSession = null,
  websiteUrl,
  nowMs,
  force,
  refresh,
  llmEnabled = false,
  productiveCooldownMs,
  zeroYieldBackoffMs,
  failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
  deadDomainBackoffMs = DEFAULT_DEAD_DOMAIN_BACKOFF_MS,
  llmFailureBackoffScheduleMs = DEFAULT_LLM_FAILURE_BACKOFF_SCHEDULE_MS
}) {
  const checkpoint = cacheStore ? await cacheStore.read(checkpointKeyForWebsite(websiteUrl)) : null;
  const lastCrawledAtMs = checkpoint?.lastCrawledAt ? Date.parse(checkpoint.lastCrawledAt) : -Infinity;
  const lastFailedAtMs = checkpoint?.lastFailedAt ? Date.parse(checkpoint.lastFailedAt) : -Infinity;
  const lastLlmFailedAtMs = checkpoint?.lastLlmFailedAt ? Date.parse(checkpoint.lastLlmFailedAt) : -Infinity;
  const lastYieldCount = Number.isFinite(checkpoint?.lastYieldCount) ? checkpoint.lastYieldCount : null;
  const checkpointLlmEnabled = checkpoint?.llmEnabled === true;
  const consecutiveFailures = Number.isFinite(checkpoint?.consecutiveFailures) ? checkpoint.consecutiveFailures : 0;
  const consecutiveLlmFailures = Number.isFinite(checkpoint?.consecutiveLlmFailures) ? checkpoint.consecutiveLlmFailures : 0;
  const lastError = typeof checkpoint?.lastError === 'string' ? checkpoint.lastError : '';
  const lastAttemptAtMs = Math.max(
    Number.isFinite(lastCrawledAtMs) ? lastCrawledAtMs : -Infinity,
    Number.isFinite(lastFailedAtMs) ? lastFailedAtMs : -Infinity,
    Number.isFinite(lastLlmFailedAtMs) ? lastLlmFailedAtMs : -Infinity
  );

  if (!force && !refresh) {
    if (dnsSession && await dnsSession.isInCooldown(websiteUrl, nowMs)) {
      return { skip: true, lastCrawledAtMs, lastFailedAtMs, lastAttemptAtMs, lastYieldCount };
    }

    if (Number.isFinite(lastCrawledAtMs)) {
      const isProductive = lastYieldCount !== null && lastYieldCount > 0;
      const invalidatedByLlmUpgrade = !isProductive && llmEnabled && !checkpointLlmEnabled;
      const cooldownMs = isProductive ? productiveCooldownMs : zeroYieldBackoffMs;
      if (!invalidatedByLlmUpgrade && (nowMs - lastCrawledAtMs) < cooldownMs) {
        return { skip: true, lastCrawledAtMs, lastFailedAtMs, lastAttemptAtMs, lastYieldCount };
      }
    }

    if (Number.isFinite(lastFailedAtMs) && consecutiveFailures > 0) {
      const isHardDead = isHardDeadDomainError(lastError);
      let failCooldownMs = failureBackoffMs;
      if (isHardDead) {
        if (deadDomainBackoffMs === DEFAULT_DEAD_DOMAIN_BACKOFF_MS) {
          const scheduleIdx = Math.min(
            Math.max(0, consecutiveFailures - 1),
            DEFAULT_DEAD_DOMAIN_BACKOFF_SCHEDULE_MS.length - 1
          );
          failCooldownMs = DEFAULT_DEAD_DOMAIN_BACKOFF_SCHEDULE_MS[scheduleIdx];
        } else {
          failCooldownMs = deadDomainBackoffMs;
        }
      } else if (consecutiveFailures >= 2) {
        failCooldownMs = deadDomainBackoffMs;
      }
      if ((nowMs - lastFailedAtMs) < failCooldownMs) {
        return { skip: true, lastCrawledAtMs, lastFailedAtMs, lastAttemptAtMs, lastYieldCount };
      }
    }

    if (Number.isFinite(lastLlmFailedAtMs) && consecutiveLlmFailures > 0) {
      const schedule = Array.isArray(llmFailureBackoffScheduleMs) && llmFailureBackoffScheduleMs.length > 0
        ? llmFailureBackoffScheduleMs
        : DEFAULT_LLM_FAILURE_BACKOFF_SCHEDULE_MS;
      const scheduleIdx = Math.min(Math.max(0, consecutiveLlmFailures - 1), schedule.length - 1);
      const llmFailCooldownMs = schedule[scheduleIdx];
      if ((nowMs - lastLlmFailedAtMs) < llmFailCooldownMs) {
        return { skip: true, lastCrawledAtMs, lastFailedAtMs, lastAttemptAtMs, lastYieldCount };
      }
    }
  }

  return { skip: false, lastCrawledAtMs, lastFailedAtMs, lastAttemptAtMs, lastYieldCount };
}

const MULTI_TENANT_PLATFORM_HOSTS = new Set([
  'facebook.com',
  'm.facebook.com',
  'instagram.com',
  'eventbrite.com',
  'eventbrite.com.au',
  'humanitix.com',
  'events.humanitix.com',
  'meetup.com',
  'revolutionise.com.au',
  'wixsite.com',
  'sites.google.com',
  'playhq.com',
  'sportstg.com',
  'myclub.org.au'
]);

const LEGAL_ENTITY_NAME_REGEX = /\b(?:pty\.?\s*ltd\.?|ltd\.?|inc\.?|incorporated|t\/as|t\/a|trading\s+as|holdings|enterprise|consulting)\b/i;
const ABN_PERSON_NAME_REGEX = /^[A-Z\s'-]+,\s*[A-Z\s'-]+$/;
const PERTH_SUBURB_NAMES_DESC = [...new Set(PERTH_SUBURBS.map(s => s.name.toLowerCase()))]
  .sort((a, b) => b.length - a.length);

function isMultiTenantPlatformHost(host = '') {
  if (!host) return false;
  for (const platform of MULTI_TENANT_PLATFORM_HOSTS) {
    if (host === platform || host.endsWith(`.${platform}`)) {
      return true;
    }
  }
  return false;
}

function hasSuburbInOrganizerName(name = '') {
  const lower = String(name || '').toLowerCase();
  if (!lower) return false;
  return PERTH_SUBURB_NAMES_DESC.some(suburb => {
    const escaped = suburb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(lower);
  });
}

function isLegalOrAbnOrganizerName(name = '') {
  const trimmed = String(name || '').trim();
  if (!trimmed) return true;
  return LEGAL_ENTITY_NAME_REGEX.test(trimmed) || ABN_PERSON_NAME_REGEX.test(trimmed);
}

/**
 * Selects the canonical parent Organizer target when multiple Organizers share
 * the same normalized host (ADR 0020):
 * 1. Approved (`needs_review !== true`) before `crawler_created`
 * 2. Non-legal-entity / non-ABN names
 * 3. Non-suburb-suffixed names
 * 4. Shortest name
 * 5. Highest active Activity count
 *
 * @param {Array<object>} candidates
 * @returns {object | null}
 */
export function selectCanonicalOrganizerForSharedHost(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const sorted = [...candidates].sort((a, b) => {
    const orgA = a.organizer || {};
    const orgB = b.organizer || {};
    const approvedA = orgA.needs_review !== true ? 0 : 1;
    const approvedB = orgB.needs_review !== true ? 0 : 1;
    if (approvedA !== approvedB) return approvedA - approvedB;

    const legalA = isLegalOrAbnOrganizerName(orgA.name) ? 1 : 0;
    const legalB = isLegalOrAbnOrganizerName(orgB.name) ? 1 : 0;
    if (legalA !== legalB) return legalA - legalB;

    const suburbA = hasSuburbInOrganizerName(orgA.name) ? 1 : 0;
    const suburbB = hasSuburbInOrganizerName(orgB.name) ? 1 : 0;
    if (suburbA !== suburbB) return suburbA - suburbB;

    const lenA = String(orgA.name || '').trim().length;
    const lenB = String(orgB.name || '').trim().length;
    if (lenA !== lenB) return lenA - lenB;

    const actDiff = (b.activeActivityCount || 0) - (a.activeActivityCount || 0);
    if (actDiff !== 0) return actDiff;

    return String(orgA.id || '').localeCompare(String(orgB.id || ''));
  });

  return sorted[0];
}

/**
 * Selects and prioritizes eligible Organizer website targets for the drip run,
 * putting unattempted Tier-1 PDF timetable seeds first, followed by Tier-1 Organizers
 * (0 active Activities, no Eventbrite/Meetup/Facebook Source Reference),
 * then Tier-2 harvested directory domains and existing Tier-2 Organizers,
 * while enforcing 7-day productive / 30-day zero-yield backoff, failure backoff,
 * and repeated transient-DNS cooldowns.
 *
 * @param {object} [params={}]
 * @returns {Promise<Array<object>>}
 */
export async function selectDripOrganizerTargets({
  organizersCatalog = [],
  activitiesCatalog = [],
  harvestedDomains = [],
  pdfTimetableSeeds = [],
  cacheStore = null,
  dnsSession = null,
  now = new Date(),
  force = false,
  refresh = false,
  llmEnabled = false,
  organizerId = undefined,
  maxDomains = DEFAULT_MAX_DOMAINS,
  productiveCooldownMs = DEFAULT_PRODUCTIVE_COOLDOWN_MS,
  zeroYieldBackoffMs = DEFAULT_ZERO_YIELD_BACKOFF_MS,
  failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
  deadDomainBackoffMs = DEFAULT_DEAD_DOMAIN_BACKOFF_MS,
  llmFailureBackoffScheduleMs = DEFAULT_LLM_FAILURE_BACKOFF_SCHEDULE_MS,
  transientDnsFailureThreshold = DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  transientDnsCooldownMs = undefined,
  transientDnsCooldownScheduleMs = undefined,
  skipDomains = DEFAULT_SKIPPED_ORGANIZER_DOMAINS
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const resolvedDnsSession = dnsSession || createDnsPreflightSession({
    cacheStore,
    transientFailureThreshold: transientDnsFailureThreshold,
    transientCooldownMs: transientDnsCooldownMs,
    transientCooldownScheduleMs: transientDnsCooldownScheduleMs,
    now
  });
  const activitiesByOrgId = new Map();
  for (const act of activitiesCatalog) {
    const orgId = act?.organizer?.id;
    if (!orgId) continue;
    if (!activitiesByOrgId.has(orgId)) {
      activitiesByOrgId.set(orgId, []);
    }
    activitiesByOrgId.get(orgId).push(act);
  }

  const eligible = [];
  const seenHosts = new Set();
  const seenUrls = new Set();
  const knownOrganizerHosts = collectKnownOrganizerHosts(organizersCatalog);
  const groupedOrganizerTargets = new Map();

  for (const org of organizersCatalog) {
    if (!org || typeof org !== 'object') continue;
    if (organizerId && org.id !== organizerId) continue;

    const websiteUrl = normalizeWebsiteUrl(org.website);
    if (!websiteUrl) continue;
    if (!organizerId && isExcludedFixturePortalHost(websiteUrl)) continue;
    if (!organizerId && isExcludedExternalPlatformHost(websiteUrl)) continue;
    if (!force && !organizerId && isSkippedOrganizerDomain(websiteUrl, skipDomains)) continue;
    if (!organizerId && !isOwnOrganizerWebsite(websiteUrl, org.name)) continue;

    const host = normalizeDomainHost(websiteUrl);
    if (host) seenHosts.add(host);
    seenUrls.add(websiteUrl);

    const orgActivities = org.id ? (activitiesByOrgId.get(org.id) || []) : [];
    const activeActivityCount = orgActivities.filter(a => isActivityActive(a, nowMs)).length;
    const hasExternal = hasExternalPlatformSource(org, orgActivities);
    const tier = (activeActivityCount === 0 && !hasExternal) ? 1 : 2;

    const dedupeKey = (!organizerId && host && !isMultiTenantPlatformHost(host))
      ? `host:${host}`
      : `url:${websiteUrl}|org:${org.id || org.name || ''}`;
    if (!groupedOrganizerTargets.has(dedupeKey)) {
      groupedOrganizerTargets.set(dedupeKey, []);
    }
    groupedOrganizerTargets.get(dedupeKey).push({
      organizer: org,
      websiteUrl,
      tier,
      isHarvestedDomain: false,
      activeActivityCount,
      hasExternalSource: hasExternal
    });
  }

  for (const group of groupedOrganizerTargets.values()) {
    const winner = selectCanonicalOrganizerForSharedHost(group);
    if (!winner) continue;

    // Check backoff against the winning URL (and any sibling URL on the same host)
    const backoff = await readDripTargetBackoffState({
      cacheStore,
      dnsSession: resolvedDnsSession,
      websiteUrl: winner.websiteUrl,
      nowMs,
      force,
      refresh,
      llmEnabled,
      productiveCooldownMs,
      zeroYieldBackoffMs,
      failureBackoffMs,
      deadDomainBackoffMs,
      llmFailureBackoffScheduleMs
    });
    if (backoff.skip) continue;

    eligible.push({
      ...winner,
      lastCrawledAtMs: backoff.lastCrawledAtMs,
      lastAttemptAtMs: backoff.lastAttemptAtMs,
      lastYieldCount: backoff.lastYieldCount
    });
  }

  if (!organizerId) {
    for (const seed of Array.isArray(pdfTimetableSeeds) ? pdfTimetableSeeds : []) {
      const seedUrl = normalizeWebsiteUrl(seed?.url);
      if (!seedUrl || seenUrls.has(seedUrl)) continue;
      if (isExcludedFixtureUrl(seedUrl)) continue;
      if (isExcludedExternalPlatformHost(seedUrl)) continue;
      if (!force && isSkippedOrganizerDomain(seedUrl, skipDomains)) continue;

      const backoff = await readDripTargetBackoffState({
        cacheStore,
        dnsSession: resolvedDnsSession,
        websiteUrl: seedUrl,
        nowMs,
        force,
        refresh,
        llmEnabled,
        productiveCooldownMs,
        zeroYieldBackoffMs,
        failureBackoffMs,
        deadDomainBackoffMs,
        llmFailureBackoffScheduleMs
      });
      if (backoff.skip) continue;

      seenUrls.add(seedUrl);

      const host = normalizeDomainHost(seedUrl);
      eligible.push({
        organizer: {
          id: seed.organizerId || null,
          name: seed.organizerName || seed.venueName || host || seedUrl,
          website: seedUrl
        },
        websiteUrl: seedUrl,
        tier: 1,
        isHarvestedDomain: false,
        isPdfSeed: true,
        venueName: seed.venueName || null,
        suburb: seed.suburb || null,
        activeActivityCount: 0,
        hasExternalSource: false,
        lastCrawledAtMs: backoff.lastCrawledAtMs,
        lastAttemptAtMs: backoff.lastAttemptAtMs,
        lastYieldCount: backoff.lastYieldCount
      });
    }

    for (const harvested of Array.isArray(harvestedDomains) ? harvestedDomains : []) {
      const websiteUrl = normalizeWebsiteUrl(harvested?.websiteUrl);
      const host = normalizeDomainHost(websiteUrl);
      if (!websiteUrl || !host) continue;
      if (isExcludedFixturePortalHost(websiteUrl)) continue;
      if (isExcludedExternalPlatformHost(websiteUrl)) continue;
      if (!force && isSkippedOrganizerDomain(websiteUrl, skipDomains)) continue;
      if (knownOrganizerHosts.has(host) || seenHosts.has(host)) continue;

      const backoff = await readDripTargetBackoffState({
        cacheStore,
        dnsSession: resolvedDnsSession,
        websiteUrl,
        nowMs,
        force,
        refresh,
        llmEnabled,
        productiveCooldownMs,
        zeroYieldBackoffMs,
        failureBackoffMs,
        deadDomainBackoffMs,
        llmFailureBackoffScheduleMs
      });
      if (backoff.skip) continue;

      seenHosts.add(host);
      eligible.push({
        organizer: {
          id: null,
          name: harvested.organizerName || host,
          website: websiteUrl
        },
        websiteUrl,
        tier: 2,
        isHarvestedDomain: true,
        sourceDirectoryUrl: harvested.sourceDirectoryUrl || null,
        activeActivityCount: 0,
        hasExternalSource: false,
        lastCrawledAtMs: backoff.lastCrawledAtMs,
        lastAttemptAtMs: backoff.lastAttemptAtMs,
        lastYieldCount: backoff.lastYieldCount
      });
    }
  }

  eligible.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.lastAttemptAtMs !== b.lastAttemptAtMs) return a.lastAttemptAtMs - b.lastAttemptAtMs;
    if (Boolean(a.isPdfSeed) !== Boolean(b.isPdfSeed)) return a.isPdfSeed ? -1 : 1;
    const idCmp = String(a.organizer.id || '').localeCompare(String(b.organizer.id || ''));
    return idCmp !== 0 ? idCmp : a.websiteUrl.localeCompare(b.websiteUrl);
  });

  const cap = Number.isFinite(maxDomains) && maxDomains > 0 ? Math.floor(maxDomains) : DEFAULT_MAX_DOMAINS;
  return eligible.slice(0, cap);
}

/**
 * Extracts valid, grounded Schema.org Event JSON-LD Activity candidates from scraped HTML,
 * applying ADR 0013 hard-drop guardrails (missing title/date, cancelled/postponed, online-only, past, >6 months).
 *
 * @param {string} [html='']
 * @param {object} [params={}]
 * @returns {Array<object>}
 */
export function extractOrganizerWebsiteActivities(html = '', { scrapedUrl, organizer = null, now = new Date() } = {}) {
  return extractJsonLdWebsiteActivities(html, {
    scrapedUrl,
    mode: 'organizer',
    organizer,
    now
  });
}

const SUB_SPACE_VENUE_REGEX = /\b(studio|room|pool|lane|court|hall|gym|arena|turf|deck|level|floor|poolside|foyer)\b/i;

function applyPdfVenueOverride(rawActivity, target, venuesCatalog = []) {
  const rawVenueName = typeof rawActivity.venue_name === 'string' ? rawActivity.venue_name.trim() : '';
  const seedVenueName = typeof target?.venueName === 'string' ? target.venueName.trim() : '';
  const isPdfSource = Boolean(target?.isPdfSeed) || isPdfUrl(rawActivity.source_url);
  const isSubSpaceCandidate = Boolean(target?.isPdfSeed) || SUB_SPACE_VENUE_REGEX.test(rawVenueName);
  const isUnmatchedPdfSubSpace = Boolean(
    isPdfSource &&
    rawVenueName &&
    isSubSpaceCandidate &&
    !matchVenueByNameOnly(rawVenueName, venuesCatalog).candidate
  );

  if (seedVenueName) {
    const shouldUseSeedVenue = !rawVenueName
      || rawVenueName.toLowerCase() === seedVenueName.toLowerCase()
      || isUnmatchedPdfSubSpace;
    if (shouldUseSeedVenue) {
      return {
        ...rawActivity,
        venue_name: seedVenueName,
        ...(!rawActivity.suburb && target?.suburb ? { suburb: target.suburb } : {})
      };
    }
    return rawActivity;
  }

  if (isUnmatchedPdfSubSpace && SUB_SPACE_VENUE_REGEX.test(rawVenueName)) {
    return {
      ...rawActivity,
      venue_name: ''
    };
  }

  return rawActivity;
}

async function ingestWebsiteActivity(rawActivity, {
  venueResolver,
  venuesCatalog,
  target
}) {
  const effectiveRawActivity = applyPdfVenueOverride(rawActivity, target, venuesCatalog);
  const resolved = await venueResolver.resolveActivity(effectiveRawActivity, {
    parentOrganizer: target?.organizer || null
  });
  if (resolved.status !== 'resolved' || !resolved.activity) {
    return null;
  }

  const reconciled = resolved.activity;

  if (rawActivity._missingStartTime && !reconciled.needs_review) {
    reconciled.needs_review = true;
    reconciled.review_reason = 'missing_start_time';
  } else if (rawActivity._lowConfidence && !reconciled.needs_review) {
    reconciled.needs_review = true;
    reconciled.review_reason = 'low_confidence';
  }

  const sourceRef = buildOrganizerWebsiteSourceRef(reconciled.source_id, rawActivity.source_url);
  reconciled.source = sourceRef.source;
  reconciled.source_key = sourceRef.source_key;
  reconciled.source_url = sourceRef.source_url;
  reconciled.raw_source_url = sourceRef.raw_source_url;
  reconciled.verified = true;
  reconciled.sources = [sourceRef];

  return reconciled;
}

function buildEmptySyncSummary({
  firecrawlAvailable,
  skippedReason,
  dryRun,
  llmEnabled,
  ...overrides
}) {
  return {
    firecrawlAvailable,
    skippedReason,
    dryRun,
    llmEnabled,
    eligibleDomains: 0,
    processedDomains: 0,
    preflightRejectedDomains: 0,
    dnsDeadDomains: 0,
    dnsTransientFailures: 0,
    dnsTransientCooldowns: 0,
    dnsOutageAborted: false,
    mappedUrls: 0,
    scrapedUrls: 0,
    failedDomains: 0,
    rawHttpFallbackCalls: 0,
    rawHttpFallbackSuccesses: 0,
    llmFallbackCalls: 0,
    llmCalls: 0,
    llmSkippedUnchanged: 0,
    llmFailures: 0,
    llmTimeouts: 0,
    llmStandardFallbacks: 0,
    llmStandardFallbackSuccesses: 0,
    llmCircuitBreakerTripped: false,
    llmCircuitBreakerReason: null,
    extractedCount: 0,
    validCount: 0,
    upsertedCount: 0,
    deletedCount: 0,
    prunedCount: 0,
    wouldDeleteIds: [],
    wouldPruneIds: [],
    ...overrides
  };
}

/**
 * Executes the Organizer website Firecrawl drip sync pipeline.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function runOrganizerWebsiteSync({
  adapter,
  firecrawlClient = null,
  geminiClient = null,
  placesVenueLookup = null,
  cacheStore = null,
  dnsLookup = undefined,
  fetchFn = globalThis.fetch,
  options = {},
  logger = console
} = {}) {
  const dryRun = Boolean(options.dryRun);
  const refresh = Boolean(options.refresh);
  const force = Boolean(options.force);
  const maxDomains = options.maxDomains ?? DEFAULT_MAX_DOMAINS;
  const maxUrlsPerDomain = options.maxUrlsPerDomain ?? DEFAULT_MAX_URLS_PER_DOMAIN;
  const maxPreflightRejections = options.maxPreflightRejections ?? (maxDomains * DEFAULT_PREFLIGHT_REJECTION_MULTIPLIER);
  const transientDnsFailureThreshold = options.transientDnsFailureThreshold ?? DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD;
  const transientDnsCooldownMs = options.transientDnsCooldownMs;
  const transientDnsCooldownScheduleMs = options.transientDnsCooldownScheduleMs;
  const now = options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date());
  const llmEnabled = Boolean(geminiClient);

  if (!firecrawlClient) {
    logger?.warn?.('[Organizer Website Sync] FIRECRAWL_LOCAL_URL is unset or Firecrawl client is disabled; skipping run cleanly.');
    return buildEmptySyncSummary({
      firecrawlAvailable: false,
      skippedReason: 'firecrawl_unconfigured',
      dryRun,
      llmEnabled
    });
  }

  if (typeof firecrawlClient.checkHealth === 'function') {
    const healthCheck = await firecrawlClient.checkHealth(options.healthTimeoutMs);
    if (!healthCheck.ok) {
      logger?.warn?.(
        healthCheck.reason === 'firecrawl_unavailable'
          ? `[Organizer Website Sync] Firecrawl sidecar /health check failed (${healthCheck.detail}); aborting run cleanly without scanning or checkpointing.`
          : `[Organizer Website Sync] Firecrawl sidecar /health reported unhealthy (${healthCheck.detail}); aborting run cleanly without scanning or checkpointing.`
      );
      return buildEmptySyncSummary({
        firecrawlAvailable: false,
        skippedReason: healthCheck.reason,
        dryRun,
        llmEnabled
      });
    }
  } else if (typeof firecrawlClient.health === 'function') {
    let healthResult;
    try {
      healthResult = await firecrawlClient.health(options.healthTimeoutMs);
    } catch (err) {
      logger?.warn?.(`[Organizer Website Sync] Firecrawl sidecar /health check failed (${err?.message || err}); aborting run cleanly without scanning or checkpointing.`);
      return buildEmptySyncSummary({
        firecrawlAvailable: false,
        skippedReason: 'firecrawl_unavailable',
        dryRun,
        llmEnabled
      });
    }

    if (!isFirecrawlHealthOk(healthResult)) {
      logger?.warn?.(`[Organizer Website Sync] Firecrawl sidecar /health reported unhealthy (${JSON.stringify(healthResult)}); aborting run cleanly without scanning or checkpointing.`);
      return buildEmptySyncSummary({
        firecrawlAvailable: false,
        skippedReason: 'firecrawl_unhealthy',
        dryRun,
        llmEnabled
      });
    }
  }

  if (!llmEnabled) {
    logger?.warn?.('[Organizer Website Sync] GEMINI_API_KEY is unset or Gemini Flash client is unavailable; running in JSON-LD-only mode (Markdown/PDF LLM extraction disabled).');
  }

  const [organizersCatalog, venuesCatalog, initialActivities] = await Promise.all([
    adapter?.scanOrganizers ? adapter.scanOrganizers() : [],
    adapter?.scanVenues ? adapter.scanVenues() : [],
    Array.isArray(options.existingActivities)
      ? options.existingActivities
      : (adapter?.scanActivities ? adapter.scanActivities() : [])
  ]);

  const venueResolver = createVenueResolver({
    venuesCatalog,
    organizersCatalog,
    placesVenueLookup
  });

  let activitiesCatalog = initialActivities.map(a => ({ ...a }));

  const directorySources = Array.isArray(options.directorySources)
    ? options.directorySources
    : (options.harvestDirectories && !options.organizer ? DEFAULT_DIRECTORY_SOURCES : []);

  let harvestedDomains = [];
  if (directorySources.length > 0) {
    const harvestResult = await harvestDirectoryDomains({
      directorySources,
      firecrawlClient,
      cacheStore,
      organizersCatalog,
      now,
      dryRun,
      refresh,
      force,
      logger
    });
    harvestedDomains = harvestResult.harvestedDomains;
  }

  const pdfTimetableSeeds = Array.isArray(options.pdfTimetableSeeds)
    ? options.pdfTimetableSeeds
    : (options.includePdfSeeds && !options.organizer ? DEFAULT_PDF_TIMETABLE_SEEDS : []);

  const dnsSession = createDnsPreflightSession({
    cacheStore,
    ...(dnsLookup !== undefined ? { lookupFn: dnsLookup } : {}),
    canaryHost: options.dnsCanaryHost ?? DEFAULT_DNS_CANARY_HOST,
    consecutiveFailureThreshold: options.dnsConsecutiveFailureThreshold ?? DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD,
    transientFailureThreshold: transientDnsFailureThreshold,
    transientCooldownMs: transientDnsCooldownMs,
    transientCooldownScheduleMs: transientDnsCooldownScheduleMs,
    writeDeadCheckpoint: writeDeadDomainCheckpoint,
    dryRun,
    now,
    logger,
    logPrefix: '[Organizer Website Sync]'
  });

  const targets = await selectDripOrganizerTargets({
    organizersCatalog,
    activitiesCatalog,
    harvestedDomains,
    pdfTimetableSeeds,
    cacheStore,
    dnsSession,
    now,
    force,
    refresh,
    llmEnabled,
    organizerId: options.organizer,
    maxDomains: maxDomains + maxPreflightRejections,
    transientDnsFailureThreshold,
    transientDnsCooldownMs,
    transientDnsCooldownScheduleMs,
    ...(options.skipDomains !== undefined ? { skipDomains: options.skipDomains } : {})
  });

  let processedDomains = 0;
  let mappedUrls = 0;
  let scrapedUrls = 0;
  let failedDomains = 0;
  let extractedCount = 0;
  const validActivities = [];
  const cleanUrlSourceKeys = new Map();
  const pendingDomainCheckpoints = [];
  const webExtractor = createWebActivityExtractor({
    geminiClient,
    cacheStore,
    now,
    refresh,
    force,
    writeCache: !dryRun,
    ...(options.maxMarkdownChars !== undefined ? { maxMarkdownChars: options.maxMarkdownChars } : {}),
    logger,
    logPrefix: '[Organizer Website Sync]'
  });

  if (targets.length > 0) {
    const startupCanary = await dnsSession.start();
    if (!startupCanary.ok) {
      return buildEmptySyncSummary({
        firecrawlAvailable: true,
        skippedReason: 'dns_outage',
        dryRun,
        llmEnabled,
        harvestedDomainsCount: harvestedDomains.length,
        eligibleDomains: targets.length,
        dnsOutageAborted: true
      });
    }
  }

  try {
    for (const target of targets) {
      if (processedDomains >= maxDomains || dnsSession.getStats().preflightRejectedDomains >= maxPreflightRejections) {
        break;
      }

      const preflight = await dnsSession.checkTarget(target);
      if (preflight.status === 'outage') {
        break;
      }
      if (preflight.status !== 'ok') {
        continue;
      }

      processedDomains += 1;
      let candidateUrls = [target.websiteUrl];
      let fellBackToHomepageOnly = false;

      if (!target.isPdfSeed && !isPdfUrl(target.websiteUrl)) {
        try {
          const mapResult = await firecrawlClient.map(target.websiteUrl, {
            refresh,
            cacheTtlMs: DEFAULT_MAP_CACHE_TTL_MS
          });
          candidateUrls = filterCandidateUrls(mapResult?.links || [], target.websiteUrl, {
            maxUrls: maxUrlsPerDomain
          });
          fellBackToHomepageOnly =
            candidateUrls.length === 1 &&
            normalizeWebsiteUrl(candidateUrls[0]) === normalizeWebsiteUrl(target.websiteUrl);
        } catch (err) {
          fellBackToHomepageOnly = true;
          logger?.warn?.(`[Organizer Website Sync] /v2/map failed for ${target.websiteUrl}, falling back to homepage: ${err.message}`);
        }
      }

      const scrapedUrlSet = new Set();
      let domainYield = 0;
      let domainHadScrapeSuccess = false;
      let domainHadLlmFailure = false;
      let domainSkippedLlmDueToCircuitBreaker = false;
      let lastDomainError = '';
      let lastDomainLlmError = '';
      let hadLocalSidecarError = false;

      for (let idx = 0; idx < candidateUrls.length; idx++) {
        const candidateUrl = candidateUrls[idx];
        try {
          const scrapeOptions = isPdfUrl(candidateUrl)
            ? {
                formats: ['markdown'],
                onlyMainContent: false,
                refresh,
                timeoutMs: options.pdfScrapeTimeoutMs ?? DEFAULT_PDF_SCRAPE_TIMEOUT_MS,
                ...(options.rawHttpTimeoutMs !== undefined ? { rawHttpTimeoutMs: options.rawHttpTimeoutMs } : {})
              }
            : {
                formats: ['html', 'markdown'],
                onlyMainContent: false,
                refresh,
                ...(options.rawHttpTimeoutMs !== undefined ? { rawHttpTimeoutMs: options.rawHttpTimeoutMs } : {})
              };
          const scraped = await firecrawlClient.scrape(candidateUrl, scrapeOptions);
          scrapedUrls += 1;
          domainHadScrapeSuccess = true;
          scrapedUrlSet.add(normalizeWebsiteUrl(candidateUrl) || candidateUrl);

          if (
            idx === 0 &&
            fellBackToHomepageOnly &&
            maxUrlsPerDomain > 1 &&
            typeof scraped?.html === 'string' &&
            scraped.html.trim()
          ) {
            const additionalUrls = discoverHomepageCandidateUrls(scraped.html, candidateUrl, {
              maxUrls: maxUrlsPerDomain - 1,
              excludeUrls: scrapedUrlSet
            });
            if (additionalUrls.length > 0) {
              candidateUrls.push(...additionalUrls);
            }
          }

          const extractionResult = await webExtractor.extractFromPage({
            html: scraped?.html || '',
            markdown: scraped?.markdown || '',
            scrapedUrl: candidateUrl,
            mode: 'organizer',
            organizer: target.organizer
          });
          const llmFailed = extractionResult.llmFailed;
          if (extractionResult.llmFailed) {
            domainHadLlmFailure = true;
            if (extractionResult.llmError) {
              lastDomainLlmError = extractionResult.llmError;
            }
          }
          if (extractionResult.llmSkippedDueToCircuitBreaker || extractionResult.llmCircuitBreakerTripped) {
            domainSkippedLlmDueToCircuitBreaker = true;
          }
          const rawActivities = extractionResult.activities;
          extractedCount += rawActivities.length;

          const urlSourceKeys = new Set();
          for (const rawActivity of rawActivities) {
            const ingested = await ingestWebsiteActivity(rawActivity, {
              venueResolver,
              venuesCatalog,
              target
            });
            if (ingested) {
              validActivities.push(ingested);
              domainYield += 1;
              const sourceKey = ingested.source_key || ingested.sources?.[0]?.source_key || rawActivity.source_key;
              if (sourceKey) {
                urlSourceKeys.add(sourceKey);
              }
            }
          }

          if (!llmFailed && urlSourceKeys.size > 0) {
            const existingKeys = cleanUrlSourceKeys.get(candidateUrl) || new Set();
            for (const key of urlSourceKeys) {
              existingKeys.add(key);
            }
            cleanUrlSourceKeys.set(candidateUrl, existingKeys);
          }
        } catch (err) {
          lastDomainError = err?.message || String(err);
          if (isLocalSidecarUnavailableError(err)) {
            hadLocalSidecarError = true;
          }
          logger?.warn?.(`[Organizer Website Sync] Scrape failed for ${candidateUrl}: ${lastDomainError}`);
        }
      }

      mappedUrls += candidateUrls.length;

      if (!domainHadScrapeSuccess) {
        failedDomains += 1;
        if (!dryRun && cacheStore && !hadLocalSidecarError) {
          await writeDeadDomainCheckpoint({
            cacheStore,
            target,
            now,
            errorMessage: lastDomainError || 'scrape_failed'
          });
        }
      } else if (domainYield === 0 && domainSkippedLlmDueToCircuitBreaker) {
        logger?.warn?.(
          `[Organizer Website Sync] Skipping 30-day zero-yield checkpoint for ${target.websiteUrl} due to LLM circuit breaker.`
        );
      } else if (domainYield === 0 && domainHadLlmFailure) {
        logger?.warn?.(
          `[Organizer Website Sync] Recording transient LLM failure backoff for ${target.websiteUrl} (skipping 30-day zero-yield checkpoint).`
        );
        if (!dryRun && cacheStore) {
          await writeLlmFailureCheckpoint({
            cacheStore,
            target,
            now,
            errorMessage: lastDomainLlmError || 'llm_extraction_failed'
          });
        }
      } else if (!dryRun && cacheStore) {
        pendingDomainCheckpoints.push({
          key: checkpointKeyForWebsite(target.websiteUrl),
          value: {
            organizerId: target.organizer.id,
            organizerName: target.organizer.name,
            isHarvestedDomain: Boolean(target.isHarvestedDomain),
            websiteUrl: target.websiteUrl,
            lastCrawledAt: now.toISOString(),
            lastYieldCount: domainYield,
            llmEnabled: Boolean(llmEnabled),
            hadPartialLlmFailure: Boolean(domainHadLlmFailure || domainSkippedLlmDueToCircuitBreaker),
            lastFailedAt: null,
            consecutiveFailures: 0,
            lastError: null,
            lastLlmFailedAt: null,
            consecutiveLlmFailures: 0,
            lastLlmError: null,
            mappedUrls: candidateUrls
          }
        });
      }
    }
    await dnsSession.finalize();
  } finally {
    await cacheStore?.flush?.();
    await firecrawlClient?.flushCache?.();
    await placesVenueLookup?.flushCache?.();
  }

  const committer = createActivityIngestionCommitter({
    activitiesCatalog,
    adapter,
    venueResolver,
    persistSideEffectEntities: false,
    geminiClient,
    decisionClient: options.decisionClient || null,
    noLlm: Boolean(options.noLlm),
    dryRun,
    logger
  });
  const commitResult = await committer.commit({
    activities: validActivities,
    staleWeeklyCleanUrlSourceKeys: cleanUrlSourceKeys
  });
  if (!dryRun && cacheStore && pendingDomainCheckpoints.length > 0) {
    for (const cp of pendingDomainCheckpoints) {
      await cacheStore.write(cp.key, cp.value);
    }
    await cacheStore.flush?.();
  }
  const createdVenues = venueResolver.getCreatedVenues();
  const upsertedCount = commitResult.upserted;
  const upsertedVenuesCount = commitResult.upsertedVenues;
  const deletedCount = commitResult.deleted;
  const prunedCount = commitResult.pruned;
  const deleteIds = commitResult.deleteIds;
  const prunedIds = commitResult.prunedIds;

  const {
    dnsDeadDomains,
    dnsTransientFailures,
    dnsTransientCooldowns,
    dnsOutageAborted,
    preflightRejectedDomains
  } = dnsSession.getStats();
  const firecrawlStats = firecrawlClient?.getStats?.() || { rawHttpFallbackCalls: 0, rawHttpFallbackSuccesses: 0 };
  const rawHttpFallbackCalls = firecrawlStats.rawHttpFallbackCalls ?? 0;
  const rawHttpFallbackSuccesses = firecrawlStats.rawHttpFallbackSuccesses ?? 0;
  const {
    llmFallbackCalls,
    llmSkippedUnchanged,
    llmFailures,
    llmCircuitBreakerTripped,
    llmCircuitBreakerReason
  } = webExtractor.getStats();
  const geminiStats = geminiClient?.getStats?.() || {};
  const llmTimeouts = geminiStats.timeouts ?? 0;
  const llmStandardFallbacks = geminiStats.standardFallbacks ?? 0;
  const llmStandardFallbackSuccesses = geminiStats.standardFallbackSuccesses ?? 0;
  const placesLookupStats = placesVenueLookup?.getStats?.() || null;
  const staleLogSummary = dryRun
    ? `WouldDelete: ${deleteIds.length}, WouldPrune: ${prunedIds.length}`
    : `Deleted: ${deletedCount}, Pruned: ${prunedCount}`;
  logger?.log?.(
    `[Organizer Website Sync] Domains: ${processedDomains}/${targets.length}, Mapped: ${mappedUrls}, Scraped: ${scrapedUrls}, Extracted: ${extractedCount}, Valid: ${validActivities.length}, Upserted: ${upsertedCount}, CreatedVenues: ${createdVenues.length} (upserted=${upsertedVenuesCount}), ${staleLogSummary}, llmEnabled=${llmEnabled}, llmCalls=${llmFallbackCalls}, llmSkippedUnchanged=${llmSkippedUnchanged}, llmTimeouts=${llmTimeouts}, llmStandardFallbacks=${llmStandardFallbacks} (ok=${llmStandardFallbackSuccesses}), failedDomains=${failedDomains}, dnsDeadDomains=${dnsDeadDomains}, dnsTransientFailures=${dnsTransientFailures}, dnsTransientCooldowns=${dnsTransientCooldowns} (dryRun=${dryRun})`
  );

  return {
    firecrawlAvailable: true,
    skippedReason: dnsOutageAborted ? 'dns_outage' : null,
    dryRun,
    llmEnabled,
    harvestedDomainsCount: harvestedDomains.length,
    eligibleDomains: targets.length,
    processedDomains,
    preflightRejectedDomains,
    dnsDeadDomains,
    dnsTransientFailures,
    dnsTransientCooldowns,
    dnsOutageAborted,
    mappedUrls,
    scrapedUrls,
    failedDomains,
    rawHttpFallbackCalls,
    rawHttpFallbackSuccesses,
    llmFallbackCalls,
    llmCalls: llmFallbackCalls,
    llmSkippedUnchanged,
    llmFailures,
    llmTimeouts,
    llmStandardFallbacks,
    llmStandardFallbackSuccesses,
    llmCircuitBreakerTripped,
    llmCircuitBreakerReason,
    extractedCount,
    validCount: validActivities.length,
    upsertedCount,
    createdVenuesCount: createdVenues.length,
    upsertedVenuesCount,
    placesLookupStats,
    deletedCount,
    prunedCount,
    llmDuplicateReview: validActivities.length > 0 ? committer.getStats().llmDuplicateReview : null,
    wouldDeleteIds: dryRun ? deleteIds : [],
    wouldPruneIds: dryRun ? prunedIds : []
  };
}

/**
 * Main CLI entry point for Organizer website drip sync.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    {
      logFile: 'organizer-website-sync.log',
      argv,
      env,
      options,
      needsGemini: true,
      needsFirestore: () => {
        if (options.firecrawlClient !== undefined) {
          return Boolean(options.firecrawlClient);
        }
        return Boolean(parseCliArgs(argv, env).firecrawlUrl);
      }
    },
    async ({ logger, adapter, effectiveDryRun, geminiClient, decisionClient, flags }) => {
      const parsedArgs = parseCliArgs(argv, env);
      const firecrawlClient = options.firecrawlClient !== undefined
        ? options.firecrawlClient
        : (parsedArgs.firecrawlUrl
            ? createFirecrawlClientFromEnv(env, {
                baseUrl: parsedArgs.firecrawlUrl,
                fetchFn: options.fetchFn,
                logger
              })
            : null);

      if (!firecrawlClient) {
        return runOrganizerWebsiteSync({
          adapter: options.adapter || null,
          firecrawlClient: null,
          options: {
            ...parsedArgs,
            ...(flags.maxMarkdownChars !== undefined ? { maxMarkdownChars: flags.maxMarkdownChars } : {}),
            ...(options.now !== undefined ? { now: options.now } : {})
          },
          logger
        });
      }

      const cacheStore = options.cacheStore || createFileCacheStore(DEFAULT_ORGANIZER_WEBSITE_CACHE_PATH, { flushEvery: 10 });
      const placesVenueLookup = options.placesVenueLookup !== undefined
        ? options.placesVenueLookup
        : createPlacesVenueLookupFromEnv(env, {
            fetchFn: options.fetchFn,
            logger
          });
      const rawFetchFn = options.rawFetchFn !== undefined ? options.rawFetchFn : options.fetchFn;

      return runOrganizerWebsiteSync({
        adapter,
        firecrawlClient,
        geminiClient,
        placesVenueLookup,
        cacheStore,
        ...(options.dnsLookup !== undefined ? { dnsLookup: options.dnsLookup } : {}),
        ...(rawFetchFn !== undefined ? { fetchFn: rawFetchFn } : {}),
        options: {
          ...parsedArgs,
          decisionClient,
          dryRun: effectiveDryRun,
          ...(flags.maxMarkdownChars !== undefined ? { maxMarkdownChars: flags.maxMarkdownChars } : {}),
          ...(options.now !== undefined ? { now: options.now } : {})
        },
        logger
      });
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[Organizer Website Sync] Fatal error:', err);
    process.exitCode = 1;
  });
}
