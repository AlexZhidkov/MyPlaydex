/**
 * Firecrawl Organizer Website Drip Sync CLI
 * Selects prioritized Tier-1 Organizer websites, maps candidate activity/timetable URLs
 * via `/v2/map` (cached 14 days, capped at 3–5 URLs), scrapes via `firecrawl-local`,
 * extracts deterministic Schema.org Event JSON-LD Activity listings, and ingests them
 * through sanitization, entity matching, and deduplication with 7d/30d backoff (ADR 0013).
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  deduplicateActivities,
  reconcileStaleWeeklyActivities
} from './activity-deduplicator.js';
export { reconcileStaleWeeklyActivities };
import { reviewIngestionBorderlineDuplicates } from './duplicate-activity-reviewer.js';
import { resolveCliLogger } from './crawler-reporter.js';
import {
  anchorAwstTimestamp,
  extractJsonLdActivities,
  formatSchemaAddress,
  parseActivityCost,
  resolvePerthCoordinates
} from './crawlers/eventbrite-parser.js';
import { resolveUrl } from './crawlers/html-utils.js';
import {
  collectKnownOrganizerHosts,
  DEFAULT_DIRECTORY_SOURCES,
  harvestDirectoryDomains,
  normalizeDomainHost
} from './directory-harvester.js';
import { matchVenueByNameOnly, reconcileListingWithCatalog } from './entity-matcher.js';
import {
  DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD,
  DEFAULT_DNS_CANARY_HOST,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  createDnsPreflightGuard,
  createTransientDnsCooldown,
  defaultDnsLookup,
  extractDnsHostname
} from './dns-preflight.js';
export {
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD
};
import { createFileCacheStore } from './file-cache.js';
import { createFirecrawlClientFromEnv } from './firecrawl-client.js';
import { createFirestoreAdapter, initFirestoreFromEnv } from './firestore-adapter.js';
import { classifyGeminiError, createGeminiFlashClientFromEnv } from './gemini-flash-client.js';
import { parseGeminiCliArgs } from './gemini-cli-options.js';
import {
  MAX_HORIZON_MS,
  buildDeterministicSourceId,
  buildOrganizerWebsiteSourceRef,
  extractMarkdownActivitiesWithMeta
} from './markdown-activity-extractor.js';
import {
  DEFAULT_SKIPPED_ORGANIZER_DOMAINS,
  isSkippedOrganizerDomain
} from './organizer-website-skip-list.js';
export { DEFAULT_SKIPPED_ORGANIZER_DOMAINS, isSkippedOrganizerDomain };
import { loadDotEnv } from './places-sync.js';
import { createPlacesVenueLookupFromEnv } from './places-venue-lookup.js';
import { PERTH_SUBURBS } from '../public/shared/perth-suburbs.js';
import {
  DEFAULT_PDF_SCRAPE_TIMEOUT_MS,
  DEFAULT_PDF_TIMETABLE_SEEDS,
  isPdfUrl,
  scorePdfCandidateUrl
} from './pdf-timetable-seeds.js';
import {
  fetchRawHtmlFallback,
  isHardDeadDomainError,
  isLocalSidecarUnavailableError,
  isRawHttpFallbackEligibleError
} from './raw-html-fallback.js';
import {
  normalizeSport,
  parseSchedule,
  sanitizeActivity
} from './sanitizer.js';
import { applyVenueResolution, resolveActivityVenueAndCoordinates } from './venue-resolver.js';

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

const HIGH_SIGNAL_KEYWORDS = [
  '/events',
  '/calendar',
  '/whats-on',
  '/whatson',
  '/timetable',
  '/schedule',
  '/classes',
  '/sessions',
  '/fixtures',
  '/training',
  '/programs',
  '/programmes',
  '/play',
  '/social',
  '/competitions',
  '/workshops',
  '/activities'
];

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

/**
 * Filters `/v2/map` (or extracted HTML) links to same-site high-signal activity/timetable/PDF URLs,
 * capped at `maxUrls` (default 5), falling back to `[baseUrl]` when `fallbackToBase` is true and none match.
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

  const baseHost = normalizeHost(new URL(normalizedBase).hostname);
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
    const score = scoreCandidateUrl(parsed);
    if (score === null) continue;
    if (!scoredByUrl.has(normalized) || scoredByUrl.get(normalized) < score) {
      scoredByUrl.set(normalized, score);
    }
  }

  if (scoredByUrl.size === 0) {
    return fallbackToBase ? [normalizedBase] : [];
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

async function writeDeadDomainCheckpoint({ cacheStore, target, now, errorMessage }) {
  if (!cacheStore) return;
  const key = checkpointKeyForWebsite(target.websiteUrl);
  const prev = await cacheStore.read(key);
  const prevFailures = Number.isFinite(prev?.consecutiveFailures) ? prev.consecutiveFailures : 0;
  await cacheStore.write(key, {
    organizerId: target.organizer.id,
    organizerName: target.organizer.name,
    isHarvestedDomain: Boolean(target.isHarvestedDomain),
    websiteUrl: target.websiteUrl,
    ...(prev?.lastCrawledAt ? { lastCrawledAt: prev.lastCrawledAt } : {}),
    ...(Number.isFinite(prev?.lastYieldCount) ? { lastYieldCount: prev.lastYieldCount } : {}),
    ...(typeof prev?.llmEnabled === 'boolean' ? { llmEnabled: prev.llmEnabled } : {}),
    lastFailedAt: now.toISOString(),
    consecutiveFailures: prevFailures + 1,
    lastError: String(errorMessage || 'scrape_failed').slice(0, 240)
  });
}

function createDnsCheckpointBuffer({
  cacheStore,
  transientDnsCooldown,
  dryRun,
  now,
  logger
}) {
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
          await writeDeadDomainCheckpoint({
            cacheStore,
            target: item.target,
            now,
            errorMessage: item.errorMessage
          });
          await transientDnsCooldown.clear(item.target.websiteUrl);
        }
      }
      dnsDeadDomains += pendingDeadCheckpoints.length;
      pendingDeadCheckpoints.length = 0;
    }

    if (pendingTransientDnsFailures.length > 0) {
      if (!dryRun && cacheStore) {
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
              `[Organizer Website Sync] Activating ${cooldownHours}h transient DNS cooldown for ${state.hostname} after ${state.consecutiveFailures} consecutive ${state.lastCode} failures (until ${state.cooldownUntil}).`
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

async function readDripTargetBackoffState({
  cacheStore,
  transientDnsCooldown = null,
  websiteUrl,
  nowMs,
  force,
  refresh,
  llmEnabled = false,
  productiveCooldownMs,
  zeroYieldBackoffMs,
  failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
  deadDomainBackoffMs = DEFAULT_DEAD_DOMAIN_BACKOFF_MS
}) {
  const checkpoint = cacheStore ? await cacheStore.read(checkpointKeyForWebsite(websiteUrl)) : null;
  const lastCrawledAtMs = checkpoint?.lastCrawledAt ? Date.parse(checkpoint.lastCrawledAt) : -Infinity;
  const lastFailedAtMs = checkpoint?.lastFailedAt ? Date.parse(checkpoint.lastFailedAt) : -Infinity;
  const lastYieldCount = Number.isFinite(checkpoint?.lastYieldCount) ? checkpoint.lastYieldCount : null;
  const checkpointLlmEnabled = checkpoint?.llmEnabled === true;
  const consecutiveFailures = Number.isFinite(checkpoint?.consecutiveFailures) ? checkpoint.consecutiveFailures : 0;
  const lastError = typeof checkpoint?.lastError === 'string' ? checkpoint.lastError : '';
  const lastAttemptAtMs = Math.max(
    Number.isFinite(lastCrawledAtMs) ? lastCrawledAtMs : -Infinity,
    Number.isFinite(lastFailedAtMs) ? lastFailedAtMs : -Infinity
  );

  if (!force && !refresh) {
    if (transientDnsCooldown && await transientDnsCooldown.isInCooldown(websiteUrl, nowMs)) {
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
      const failCooldownMs = (consecutiveFailures >= 2 || isHardDeadDomainError(lastError))
        ? deadDomainBackoffMs
        : failureBackoffMs;
      if ((nowMs - lastFailedAtMs) < failCooldownMs) {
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
  transientDnsCooldown = null,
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
  transientDnsFailureThreshold = DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  transientDnsCooldownMs = DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  skipDomains = DEFAULT_SKIPPED_ORGANIZER_DOMAINS
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const resolvedTransientDnsCooldown = transientDnsCooldown || createTransientDnsCooldown({
    cacheStore,
    failureThreshold: transientDnsFailureThreshold,
    cooldownMs: transientDnsCooldownMs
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
    if (!force && !organizerId && isSkippedOrganizerDomain(websiteUrl, skipDomains)) continue;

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
      transientDnsCooldown: resolvedTransientDnsCooldown,
      websiteUrl: winner.websiteUrl,
      nowMs,
      force,
      refresh,
      llmEnabled,
      productiveCooldownMs,
      zeroYieldBackoffMs,
      failureBackoffMs,
      deadDomainBackoffMs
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
      if (!force && isSkippedOrganizerDomain(seedUrl, skipDomains)) continue;

      const backoff = await readDripTargetBackoffState({
        cacheStore,
        transientDnsCooldown: resolvedTransientDnsCooldown,
        websiteUrl: seedUrl,
        nowMs,
        force,
        refresh,
        llmEnabled,
        productiveCooldownMs,
        zeroYieldBackoffMs,
        failureBackoffMs,
        deadDomainBackoffMs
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
      if (!force && isSkippedOrganizerDomain(websiteUrl, skipDomains)) continue;
      if (knownOrganizerHosts.has(host) || seenHosts.has(host)) continue;

      const backoff = await readDripTargetBackoffState({
        cacheStore,
        transientDnsCooldown: resolvedTransientDnsCooldown,
        websiteUrl,
        nowMs,
        force,
        refresh,
        llmEnabled,
        productiveCooldownMs,
        zeroYieldBackoffMs,
        failureBackoffMs,
        deadDomainBackoffMs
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

function isOnlineOnlyJsonLd(ev) {
  const mode = String(ev?.eventAttendanceMode || '');
  if (/OnlineEventAttendanceMode/i.test(mode) && !/MixedEventAttendanceMode/i.test(mode)) {
    return true;
  }
  const locations = Array.isArray(ev?.location) ? ev.location : (ev?.location ? [ev.location] : []);
  if (locations.length > 0 && locations.every(loc => String(loc?.['@type'] || '').toLowerCase() === 'virtuallocation')) {
    return true;
  }
  return false;
}

function pickPhysicalLocation(rawLocation) {
  const locations = Array.isArray(rawLocation) ? rawLocation : (rawLocation ? [rawLocation] : []);
  for (const loc of locations) {
    if (!loc || typeof loc !== 'object') continue;
    if (String(loc['@type'] || '').toLowerCase() === 'virtuallocation') continue;
    return loc;
  }
  return null;
}

function parseAwstTimestampMs(rawTimestamp) {
  if (!rawTimestamp) return NaN;
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(rawTimestamp);
  return Date.parse(isDateOnly ? `${rawTimestamp}T23:59:59+08:00` : rawTimestamp);
}

/**
 * Extracts valid, grounded Schema.org Event JSON-LD Activity candidates from scraped HTML,
 * applying ADR 0013 hard-drop guardrails (missing title/date, cancelled, online-only, past, >6 months).
 *
 * @param {string} [html='']
 * @param {object} [params={}]
 * @returns {Array<object>}
 */
export function extractOrganizerWebsiteActivities(html = '', { scrapedUrl, organizer = null, now = new Date() } = {}) {
  if (!html || typeof html !== 'string' || !scrapedUrl) {
    return [];
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const maxFutureMs = nowMs + MAX_HORIZON_MS;
  const jsonLdActivities = extractJsonLdActivities(html);
  const results = [];

  for (const item of jsonLdActivities) {
    if (!item || typeof item !== 'object') continue;

    const title = typeof item.name === 'string' ? item.name.trim() : '';
    if (!title) continue;
    if (/EventCancelled/i.test(String(item.eventStatus || ''))) continue;
    if (isOnlineOnlyJsonLd(item)) continue;

    const startDate = anchorAwstTimestamp(item.startDate);
    if (!startDate) continue;

    const startMs = parseAwstTimestampMs(startDate);
    if (!Number.isFinite(startMs) || startMs > maxFutureMs) continue;

    const endDate = anchorAwstTimestamp(item.endDate);
    const effectiveEndMs = endDate ? parseAwstTimestampMs(endDate) : startMs;
    if ((Number.isFinite(effectiveEndMs) ? effectiveEndMs : startMs) < nowMs) continue;

    const schedule = parseSchedule({ start_date: startDate, end_date: endDate }, new Date(nowMs).toISOString());

    const location = pickPhysicalLocation(item.location);
    const venueName = typeof location?.name === 'string' ? location.name.trim() : '';
    const venueAddress = formatSchemaAddress(location?.address);
    const coordinates = resolvePerthCoordinates(location, null);
    const pricing = parseActivityCost({ jsonLd: item });
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const sourceId = buildDeterministicSourceId(scrapedUrl, title, startDate);
    const hasStartTime = /T\d{2}:\d{2}/.test(startDate);

    results.push({
      ...buildOrganizerWebsiteSourceRef(sourceId, scrapedUrl),
      title,
      description,
      subcategory: normalizeSport(`${title} ${description}`),
      start_date: startDate,
      ...(endDate ? { end_date: endDate } : {}),
      schedule,
      venue_name: venueName || undefined,
      venue_address: venueAddress || undefined,
      ...(coordinates ? { coordinates } : {}),
      is_free: pricing.isFree,
      cost_description: pricing.displayPrice,
      ...(organizer ? { organizer: { id: organizer.id, name: organizer.name } } : {}),
      _missingStartTime: !hasStartTime
    });
  }

  return results;
}

function resolveOrganizerHomeVenue(organizer, venuesCatalog = []) {
  if (!organizer || typeof organizer !== 'object') return null;
  const venue = organizer.venue && typeof organizer.venue === 'object' ? organizer.venue : null;
  const id = (typeof venue?.id === 'string' && venue.id.trim())
    || (typeof organizer.venue_id === 'string' && organizer.venue_id.trim())
    || null;
  const name = (typeof venue?.name === 'string' && venue.name.trim())
    || (typeof organizer.venue_name === 'string' && organizer.venue_name.trim())
    || '';
  const coords = venue?.coordinates || organizer.coordinates || null;
  if (id && name && coords && typeof coords.lat === 'number' && typeof coords.lng === 'number') {
    return {
      id,
      name,
      coordinates: coords,
      ...(venue?.geohash ? { geohash: venue.geohash } : {}),
      ...(venue?.google_place_id ? { google_place_id: venue.google_place_id } : {})
    };
  }

  const orgPlaceId = typeof organizer.google_place_id === 'string' ? organizer.google_place_id.trim() : '';
  if (orgPlaceId && Array.isArray(venuesCatalog) && venuesCatalog.length > 0) {
    const placeMatch = venuesCatalog.find(
      (v) => v?.google_place_id === orgPlaceId
        && v.coordinates
        && typeof v.coordinates.lat === 'number'
        && typeof v.coordinates.lng === 'number'
    );
    if (placeMatch) {
      return {
        id: placeMatch.id,
        name: placeMatch.name,
        coordinates: placeMatch.coordinates,
        ...(placeMatch.geohash ? { geohash: placeMatch.geohash } : {}),
        google_place_id: placeMatch.google_place_id
      };
    }
  }

  const orgName = typeof organizer.name === 'string' ? organizer.name.trim() : '';
  if (orgName && Array.isArray(venuesCatalog) && venuesCatalog.length > 0) {
    const nameMatch = matchVenueByNameOnly(orgName, venuesCatalog);
    if (
      nameMatch.status === 'matched'
      && nameMatch.candidate?.coordinates
      && typeof nameMatch.candidate.coordinates.lat === 'number'
      && typeof nameMatch.candidate.coordinates.lng === 'number'
    ) {
      return {
        id: nameMatch.candidate.id,
        name: nameMatch.candidate.name,
        coordinates: nameMatch.candidate.coordinates,
        ...(nameMatch.candidate.geohash ? { geohash: nameMatch.candidate.geohash } : {}),
        ...(nameMatch.candidate.google_place_id ? { google_place_id: nameMatch.candidate.google_place_id } : {})
      };
    }
  }

  if (orgPlaceId && orgName && coords && typeof coords.lat === 'number' && typeof coords.lng === 'number') {
    return {
      id: null,
      name: orgName,
      coordinates: coords,
      ...(organizer.geohash ? { geohash: organizer.geohash } : {}),
      google_place_id: orgPlaceId
    };
  }

  return null;
}

const SUB_SPACE_VENUE_REGEX = /\b(studio|room|pool|lane|court|hall|gym|arena|turf|deck|level|floor|poolside|foyer)\b/i;

async function ingestWebsiteActivity(rawActivity, {
  venuesCatalog,
  organizersCatalog,
  target,
  placesVenueLookup = null,
  createdVenuesById = null
}) {
  const organizer = target?.organizer;
  const homeVenue = resolveOrganizerHomeVenue(organizer, venuesCatalog);
  const fallbackVenueName = (typeof target?.venueName === 'string' && target.venueName.trim())
    || homeVenue?.name
    || null;
  const rawVenueName = typeof rawActivity.venue_name === 'string' ? rawActivity.venue_name.trim() : '';

  const isPdfSource = Boolean(target?.isPdfSeed) || isPdfUrl(rawActivity.source_url);
  const shouldUseFallbackVenue = Boolean(
    fallbackVenueName && (
      !rawVenueName
      || rawVenueName.toLowerCase() === fallbackVenueName.toLowerCase()
      || (isPdfSource
        && (Boolean(target?.isPdfSeed) || SUB_SPACE_VENUE_REGEX.test(rawVenueName))
        && !matchVenueByNameOnly(rawVenueName, venuesCatalog).candidate)
    )
  );

  const shouldUseHomeVenue = Boolean(
    homeVenue && homeVenue.id && shouldUseFallbackVenue && fallbackVenueName === homeVenue.name
  );

  let effectiveVenuesCatalog = shouldUseHomeVenue && !venuesCatalog.some(v => v.id === homeVenue.id)
    ? [...venuesCatalog, homeVenue]
    : venuesCatalog;
  const effectiveRawActivity = {
    ...rawActivity,
    ...(shouldUseFallbackVenue ? { venue_name: fallbackVenueName } : {}),
    ...(!rawActivity.suburb && shouldUseFallbackVenue && target?.suburb ? { suburb: target.suburb } : {})
  };

  let resolved = resolveActivityVenueAndCoordinates(effectiveRawActivity, {
    venuesCatalog: effectiveVenuesCatalog,
    organizersCatalog,
    parentOrganizer: organizer
  });
  if (resolved.outOfArea) {
    return null;
  }

  if (
    resolved.fallbackReviewReason === 'unmatched_venue'
    && homeVenue
    && !homeVenue.id
    && homeVenue.google_place_id
    && shouldUseFallbackVenue
    && fallbackVenueName === homeVenue.name
  ) {
    resolved = {
      ...resolved,
      coordinates: homeVenue.coordinates,
      geohash: homeVenue.geohash || resolved.geohash,
      venueOverride: {
        id: null,
        name: homeVenue.name,
        coordinates: homeVenue.coordinates,
        geohash: homeVenue.geohash || resolved.geohash,
        google_place_id: homeVenue.google_place_id
      },
      fallbackReviewReason: null
    };
  }

  if (resolved.fallbackReviewReason === 'unmatched_venue' && placesVenueLookup?.lookupVenue) {
    const lookupResult = await placesVenueLookup.lookupVenue({
      venueName: effectiveRawActivity.venue_name || '',
      address: effectiveRawActivity.venue_address || effectiveRawActivity.address || '',
      suburb: effectiveRawActivity.suburb || '',
      title: effectiveRawActivity.title || '',
      venuesCatalog: effectiveVenuesCatalog
    });
    if (lookupResult?.status === 'out_of_region') {
      return null;
    }
    if (lookupResult?.venue) {
      const foundVenue = lookupResult.venue;
      if (!venuesCatalog.some(v => v.id === foundVenue.id)) {
        venuesCatalog.push(foundVenue);
      }
      if (effectiveVenuesCatalog !== venuesCatalog && !effectiveVenuesCatalog.some(v => v.id === foundVenue.id)) {
        effectiveVenuesCatalog = [...effectiveVenuesCatalog, foundVenue];
      }
      if (lookupResult.isNew && createdVenuesById) {
        createdVenuesById.set(foundVenue.id, foundVenue);
      }
      resolved = {
        outOfArea: false,
        coordinates: foundVenue.coordinates,
        geohash: foundVenue.geohash,
        venueOverride: {
          id: foundVenue.id,
          name: foundVenue.name,
          coordinates: foundVenue.coordinates,
          geohash: foundVenue.geohash,
          google_place_id: foundVenue.google_place_id || null
        },
        fallbackReviewReason: null
      };
    }
  }

  const sanitized = sanitizeActivity({
    ...effectiveRawActivity,
    coordinates: resolved.coordinates,
    geohash: resolved.geohash,
    venue_name: resolved.venueOverride?.name || effectiveRawActivity.venue_name || '',
    organizer: organizer ? { id: organizer.id, name: organizer.name } : effectiveRawActivity.organizer
  });

  const reconciled = reconcileListingWithCatalog(
    sanitized,
    { venuesCatalog: effectiveVenuesCatalog, organizersCatalog },
    'activity'
  );
  applyVenueResolution(reconciled, resolved, sanitized.venue);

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

const HEALTHY_STATUS_VALUES = new Set(['ok', 'healthy', 'up', 'ready', 'pass']);

function isFirecrawlHealthOk(healthResult) {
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
  dnsLookup = defaultDnsLookup,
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
  const transientDnsCooldownMs = options.transientDnsCooldownMs ?? DEFAULT_TRANSIENT_DNS_COOLDOWN_MS;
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

  if (typeof firecrawlClient.health === 'function') {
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

  const transientDnsCooldown = createTransientDnsCooldown({
    cacheStore,
    failureThreshold: transientDnsFailureThreshold,
    cooldownMs: transientDnsCooldownMs
  });

  const targets = await selectDripOrganizerTargets({
    organizersCatalog,
    activitiesCatalog,
    harvestedDomains,
    pdfTimetableSeeds,
    cacheStore,
    transientDnsCooldown,
    now,
    force,
    refresh,
    llmEnabled,
    organizerId: options.organizer,
    maxDomains: maxDomains + maxPreflightRejections,
    transientDnsFailureThreshold,
    transientDnsCooldownMs,
    ...(options.skipDomains !== undefined ? { skipDomains: options.skipDomains } : {})
  });

  let processedDomains = 0;
  let preflightRejectedDomains = 0;
  let dnsTransientFailures = 0;
  let dnsOutageAborted = false;
  let mappedUrls = 0;
  let scrapedUrls = 0;
  let failedDomains = 0;
  let rawHttpFallbackCalls = 0;
  let rawHttpFallbackSuccesses = 0;
  let llmFallbackCalls = 0;
  let llmSkippedUnchanged = 0;
  let llmFailures = 0;
  let llmCircuitBreakerTripped = false;
  let llmCircuitBreakerReason = null;
  let extractedCount = 0;
  const validActivities = [];
  const createdVenuesById = new Map();
  const cleanUrlSourceKeys = new Map();
  const dnsCheckpoints = createDnsCheckpointBuffer({
    cacheStore,
    transientDnsCooldown,
    dryRun,
    now,
    logger
  });

  const dnsGuard = createDnsPreflightGuard({
    lookupFn: dnsLookup,
    canaryHost: options.dnsCanaryHost ?? DEFAULT_DNS_CANARY_HOST,
    consecutiveFailureThreshold: options.dnsConsecutiveFailureThreshold ?? DEFAULT_CONSECUTIVE_DNS_FAILURE_THRESHOLD
  });

  if (targets.length > 0) {
    const startupCanary = await dnsGuard.checkCanary();
    if (!startupCanary.ok) {
      logger?.warn?.(`[Organizer Website Sync] DNS canary check failed (${startupCanary.code || 'ERROR'}: ${startupCanary.message}); aborting run cleanly without writing dead-domain checkpoints.`);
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
      if (processedDomains >= maxDomains || preflightRejectedDomains >= maxPreflightRejections) {
        break;
      }

      const preflight = await dnsGuard.checkUrl(target.websiteUrl);
      if (preflight.status === 'outage') {
        dnsCheckpoints.discard();
        dnsOutageAborted = true;
        logger?.warn?.(`[Organizer Website Sync] DNS outage detected during pre-flight (${preflight.code || 'ERROR'}: ${preflight.message}); aborting run cleanly without writing dead-domain checkpoints.`);
        break;
      }
      if (preflight.status === 'not_found') {
        preflightRejectedDomains += 1;
        dnsCheckpoints.addDead(
          target,
          `DNS pre-flight ${preflight.code || 'ENOTFOUND'}: ${preflight.message || target.websiteUrl}`
        );
        if (preflight.flushPending) {
          await dnsCheckpoints.flush();
        }
        logger?.warn?.(`[Organizer Website Sync] DNS pre-flight ${preflight.code || 'ENOTFOUND'} for ${target.websiteUrl}; skipping Chromium scrape.`);
        continue;
      }
      if (preflight.status === 'transient') {
        preflightRejectedDomains += 1;
        dnsTransientFailures += 1;
        dnsCheckpoints.addTransient(target, {
          code: preflight.code || 'DNS_ERROR',
          message: preflight.message || target.websiteUrl
        });
        if (preflight.flushPending) {
          await dnsCheckpoints.flush();
        }
        logger?.warn?.(`[Organizer Website Sync] Transient DNS error (${preflight.code || 'DNS_ERROR'}) for ${target.websiteUrl}; skipping without dead-domain backoff.`);
        continue;
      }

      if (dnsCheckpoints.hasPending()) {
        await dnsCheckpoints.flush();
      }
      if (!dryRun) {
        const recoveredTransient = await transientDnsCooldown.clear(target.websiteUrl);
        if (recoveredTransient) {
          const recoveredHost = extractDnsHostname(target.websiteUrl) || target.websiteUrl;
          logger?.log?.(`[Organizer Website Sync] DNS recovered for ${recoveredHost}; cleared transient DNS cooldown state.`);
        }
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
      let hadLocalSidecarError = false;

      for (let idx = 0; idx < candidateUrls.length; idx++) {
        const candidateUrl = candidateUrls[idx];
        try {
          const scrapeOptions = isPdfUrl(candidateUrl)
            ? {
                formats: ['markdown'],
                onlyMainContent: false,
                refresh,
                timeoutMs: options.pdfScrapeTimeoutMs ?? DEFAULT_PDF_SCRAPE_TIMEOUT_MS
              }
            : {
                formats: ['html', 'markdown'],
                onlyMainContent: false,
                refresh
              };
          let scraped;
          try {
            scraped = await firecrawlClient.scrape(candidateUrl, scrapeOptions);
          } catch (scrapeErr) {
            if (!isRawHttpFallbackEligibleError(scrapeErr, candidateUrl)) {
              throw scrapeErr;
            }
            rawHttpFallbackCalls += 1;
            logger?.warn?.(
              `[Organizer Website Sync] Firecrawl scrape failed for ${candidateUrl} (${scrapeErr?.message || scrapeErr}); falling back to raw HTTP fetch.`
            );
            try {
              scraped = await fetchRawHtmlFallback(candidateUrl, {
                fetchFn,
                timeoutMs: options.rawHttpTimeoutMs
              });
              rawHttpFallbackSuccesses += 1;
            } catch (fallbackErr) {
              throw new Error(
                `${scrapeErr?.message || scrapeErr} | raw HTTP fallback failed: ${fallbackErr?.message || fallbackErr}`
              );
            }
          }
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

          let llmFailed = false;
          let rawActivities = extractOrganizerWebsiteActivities(scraped?.html || '', {
            scrapedUrl: candidateUrl,
            organizer: target.organizer,
            now
          });
          if (rawActivities.length === 0 && geminiClient && typeof scraped?.markdown === 'string' && scraped.markdown.trim()) {
            if (llmCircuitBreakerTripped) {
              domainSkippedLlmDueToCircuitBreaker = true;
            } else {
              try {
                const extraction = await extractMarkdownActivitiesWithMeta({
                  markdown: scraped.markdown,
                  scrapedUrl: candidateUrl,
                  organizer: target.organizer,
                  geminiClient,
                  cacheStore,
                  refresh,
                  force,
                  writeCache: !dryRun,
                  now,
                  logger,
                  throwOnError: true
                });
                rawActivities = extraction.activities;
                if (extraction.cacheHit) {
                  llmSkippedUnchanged += 1;
                } else if (extraction.calledGemini) {
                  llmFallbackCalls += 1;
                }
              } catch (err) {
                llmFallbackCalls += 1;
                llmFailed = true;
                domainHadLlmFailure = true;
                llmFailures += 1;
                rawActivities = [];
                const classification = classifyGeminiError(err);
                if (classification.tripCircuitBreaker && !llmCircuitBreakerTripped) {
                  llmCircuitBreakerTripped = true;
                  llmCircuitBreakerReason = classification.reason;
                  logger?.warn?.(
                    `[Organizer Website Sync] Tripping per-run Gemini Flash circuit breaker (${classification.reason}, HTTP ${classification.status}); skipping further LLM calls for this run.`
                  );
                }
              }
            }
          }
          extractedCount += rawActivities.length;

          const urlSourceKeys = new Set();
          for (const rawActivity of rawActivities) {
            const ingested = await ingestWebsiteActivity(rawActivity, {
              venuesCatalog,
              organizersCatalog,
              target,
              placesVenueLookup,
              createdVenuesById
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
      } else if (domainYield === 0 && (domainHadLlmFailure || domainSkippedLlmDueToCircuitBreaker)) {
        logger?.warn?.(
          `[Organizer Website Sync] Skipping 30-day zero-yield checkpoint for ${target.websiteUrl} due to ${domainHadLlmFailure ? 'LLM extraction failure' : 'LLM circuit breaker'}.`
        );
      } else if (!dryRun && cacheStore) {
        await cacheStore.write(checkpointKeyForWebsite(target.websiteUrl), {
          organizerId: target.organizer.id,
          organizerName: target.organizer.name,
          isHarvestedDomain: Boolean(target.isHarvestedDomain),
          websiteUrl: target.websiteUrl,
          lastCrawledAt: now.toISOString(),
          lastYieldCount: domainYield,
          llmEnabled: llmEnabled && !domainHadLlmFailure && !domainSkippedLlmDueToCircuitBreaker,
          lastFailedAt: null,
          consecutiveFailures: 0,
          lastError: null,
          mappedUrls: candidateUrls
        });
      }
    }
    if (!dnsOutageAborted && dnsCheckpoints.hasPending()) {
      const finalCanary = await dnsGuard.checkCanary();
      if (finalCanary.ok) {
        await dnsCheckpoints.flush();
      } else {
        dnsCheckpoints.discard();
        dnsOutageAborted = true;
        logger?.warn?.(`[Organizer Website Sync] Post-run DNS canary check failed (${finalCanary.code || 'ERROR'}: ${finalCanary.message}); discarding buffered dead-domain checkpoints.`);
      }
    }
  } finally {
    await cacheStore?.flush?.();
    await firecrawlClient?.flushCache?.();
    await placesVenueLookup?.flushCache?.();
  }

  const existingActivityIds = new Set(activitiesCatalog.filter(a => a?.id).map(a => a.id));
  const dedupResult = validActivities.length > 0
    ? deduplicateActivities(validActivities, activitiesCatalog)
    : { activitiesToUpsert: [], catalog: activitiesCatalog };
  const reviewedDuplicates = validActivities.length > 0
    ? await reviewIngestionBorderlineDuplicates({
        activitiesToUpsert: dedupResult.activitiesToUpsert,
        catalog: dedupResult.catalog,
        existingIds: existingActivityIds,
        geminiClient,
        noLlm: Boolean(options.noLlm),
        logger
      })
    : {
        activitiesToUpsert: [],
        activityIdsToDelete: [],
        catalog: activitiesCatalog,
        llmReview: null
      };
  const dedupedActivities = reviewedDuplicates.activitiesToUpsert;
  const dedupedIds = new Set(dedupedActivities.filter(a => a?.id).map(a => a.id));

  const staleReconciliation = reconcileStaleWeeklyActivities({
    existingActivities: activitiesCatalog,
    cleanUrlSourceKeys
  });
  const prunedToApply = staleReconciliation.prunedActivities.filter(a => a?.id && !dedupedIds.has(a.id));
  const deleteIds = Array.from(new Set([
    ...staleReconciliation.deleteIds,
    ...reviewedDuplicates.activityIdsToDelete
  ])).filter(id => id && !dedupedIds.has(id));
  const allUpdates = [...dedupedActivities, ...prunedToApply];
  const createdVenues = [...createdVenuesById.values()];

  let upsertedCount = 0;
  let upsertedVenuesCount = 0;
  let deletedCount = 0;
  let prunedCount = 0;

  if (!dryRun) {
    if (createdVenues.length > 0 && adapter?.batchUpsertVenues) {
      const venueWriteRes = await adapter.batchUpsertVenues(createdVenues);
      upsertedVenuesCount = venueWriteRes?.upserted ?? createdVenues.length;
    }
    if (deleteIds.length > 0 && adapter?.batchApplyActivityDeduplication) {
      const writeRes = await adapter.batchApplyActivityDeduplication({
        updates: allUpdates,
        deleteIds
      });
      upsertedCount = writeRes?.updated ?? allUpdates.length;
      deletedCount = writeRes?.deleted ?? deleteIds.length;
      prunedCount = prunedToApply.length;
    } else {
      if (deleteIds.length > 0) {
        logger?.warn?.(`[Organizer Website Sync] Adapter lacks batchApplyActivityDeduplication; skipping ${deleteIds.length} stale weekly deletion(s).`);
      }
      if (allUpdates.length > 0 && adapter?.batchUpsertActivities) {
        const writeRes = await adapter.batchUpsertActivities(allUpdates);
        upsertedCount = writeRes?.upserted ?? allUpdates.length;
        prunedCount = prunedToApply.length;
      }
    }
  }

  const { dnsDeadDomains, dnsTransientCooldowns } = dnsCheckpoints.getStats();
  const placesLookupStats = placesVenueLookup?.getStats?.() || null;
  const staleLogSummary = dryRun
    ? `WouldDelete: ${deleteIds.length}, WouldPrune: ${prunedToApply.length}`
    : `Deleted: ${deletedCount}, Pruned: ${prunedCount}`;
  logger?.log?.(
    `[Organizer Website Sync] Domains: ${processedDomains}/${targets.length}, Mapped: ${mappedUrls}, Scraped: ${scrapedUrls}, Extracted: ${extractedCount}, Valid: ${validActivities.length}, Upserted: ${upsertedCount}, CreatedVenues: ${createdVenues.length} (upserted=${upsertedVenuesCount}), ${staleLogSummary}, llmEnabled=${llmEnabled}, llmCalls=${llmFallbackCalls}, llmSkippedUnchanged=${llmSkippedUnchanged}, failedDomains=${failedDomains}, dnsDeadDomains=${dnsDeadDomains}, dnsTransientFailures=${dnsTransientFailures}, dnsTransientCooldowns=${dnsTransientCooldowns} (dryRun=${dryRun})`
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
    llmDuplicateReview: reviewedDuplicates.llmReview?.stats || null,
    wouldDeleteIds: dryRun ? deleteIds : [],
    wouldPruneIds: dryRun ? prunedToApply.map(a => a.id) : []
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
  if (env === process.env || options.envFilePath) {
    await loadDotEnv(options.envFilePath, env);
  }

  const parsedArgs = parseCliArgs(argv, env);
  const logger = resolveCliLogger('organizer-website-sync.log', argv, options, env);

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
        ...(options.now !== undefined ? { now: options.now } : {})
      },
      logger
    });
  }

  let adapter = options.adapter;
  let effectiveDryRun = parsedArgs.dryRun;

  if (!adapter) {
    const firestoreEnv = options.firestoreEnv || await initFirestoreFromEnv(env, {
      requireCredentials: !parsedArgs.dryRun && !parsedArgs.useAdc,
      useAdc: parsedArgs.useAdc,
      projectId: parsedArgs.project
    });
    effectiveDryRun = parsedArgs.dryRun || firestoreEnv.dryRun;
    adapter = createFirestoreAdapter({
      db: firestoreEnv.db,
      dryRun: effectiveDryRun
    });
  }

  const cacheStore = options.cacheStore || createFileCacheStore(DEFAULT_ORGANIZER_WEBSITE_CACHE_PATH, { flushEvery: 10 });
  const geminiClient = options.geminiClient !== undefined
    ? options.geminiClient
    : createGeminiFlashClientFromEnv(env, {
        ...parseGeminiCliArgs(argv),
        fetchFn: options.fetchFn,
        ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
        logger
      });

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
      dryRun: effectiveDryRun,
      ...(options.now !== undefined ? { now: options.now } : {})
    },
    logger
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[Organizer Website Sync] Fatal error:', err);
    process.exitCode = 1;
  });
}
