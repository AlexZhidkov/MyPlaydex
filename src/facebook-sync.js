/**
 * Local Facebook Public Events Sync CLI
 * Ingests public Facebook Events from explicit URLs, local files (.ics/.json/.html),
 * or /organizers `contact.facebook` seeds into canonical /activities listings.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_LOG_DIR, resolveCliLogger } from './crawler-reporter.js';
import {
  extractFacebookEventIdFromUrl,
  extractFacebookEventLinks,
  extractFacebookEvents,
  extractRelatedFacebookEventLinks,
  isCometEventsHomeRoute,
  isCometNonEntityRoute,
  isFacebookRateLimited
} from './facebook-parser.js';
import { compactFileCache, createFileCacheStore } from './file-cache.js';
import { getCliFlagValue, withCliRuntime } from './cli-runtime.js';
import {
  computeActivityExpireAt,
  normalizeSport,
  parseSchedule
} from './sanitizer.js';
import {
  deriveFacebookEventsTabUrl,
  normalizeFacebookUrl,
  resolveOrganizerFacebookUrl
} from './url-utils.js';
import { createVenueResolver } from './venue-resolver.js';
import { createActivityIngestionCommitter, createEmptyLlmStats } from './activity-ingestion-committer.js';

export { extractFacebookEvents };

export const DEFAULT_FACEBOOK_CACHE_PATH = path.resolve(process.cwd(), '.scratch/facebook-sync-cache.json');
export const DEFAULT_FETCH_DELAY_MS = 3500;

const NEGATIVE_HTTP_STATUSES = new Set([404, 410]);

function isNegativeCachedEntry(cached) {
  return Boolean(cached && (cached.notFound === true || NEGATIVE_HTTP_STATUSES.has(cached.httpStatus)));
}

function isCometNonEntityCachedEntry(cached) {
  return Boolean(
    cached &&
    (cached.nonEntity === true ||
      (typeof cached.body === 'string' && !isFacebookRateLimited(cached.body) && isCometNonEntityRoute(cached.body)))
  );
}

/**
 * Checks whether a Facebook URL is recorded in the local Facebook sync cache
 * as a Comet error/home non-entity route or a negative-cached HTTP 404/410 response.
 *
 * @param {string} rawUrl
 * @param {{ read: (key: string) => Promise<object|null> } | null | undefined} cacheStore
 * @returns {Promise<boolean>}
 */
export async function isCachedFacebookNonEntity(rawUrl, cacheStore) {
  if (!cacheStore || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  const canonicalUrl = normalizeFacebookUrl(rawUrl);
  const keys = Array.from(new Set([canonicalUrl, rawUrl.trim()].filter(Boolean)));
  for (const key of keys) {
    const cached = await cacheStore.read(key);
    if (cached && (isNegativeCachedEntry(cached) || isCometNonEntityCachedEntry(cached))) {
      return true;
    }
  }
  return false;
}
export const DEFAULT_FACEBOOK_LOG_PATH = path.resolve(DEFAULT_LOG_DIR, 'facebook-sync.log');

/**
 * Cleans poisoned rate-limited and CometEventsHomeRoute entries from a local
 * Facebook sync cache and compresses remaining uncompressed `.body` sidecars to `.body.gz`.
 *
 * @param {string} [cachePath=DEFAULT_FACEBOOK_CACHE_PATH]
 * @returns {Promise<object>}
 */
export async function cleanFacebookCache(cachePath = DEFAULT_FACEBOOK_CACHE_PATH) {
  let removedRateLimited = 0;
  let removedEventsHome = 0;
  const stats = await compactFileCache(cachePath, ({ body }) => {
    if (typeof body !== 'string') return false;
    if (isFacebookRateLimited(body)) {
      removedRateLimited += 1;
      return true;
    }
    if (isCometEventsHomeRoute(body)) {
      removedEventsHome += 1;
      return true;
    }
    return false;
  });

  return {
    total: stats.total,
    removedRateLimited,
    removedEventsHome,
    compressedSidecars: stats.compressedSidecars,
    removedOrphanedSidecars: stats.removedOrphanedSidecars,
    remaining: stats.remaining
  };
}

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const url = getCliFlagValue(argv, 'url');
  const input = getCliFlagValue(argv, 'input');
  const organizer = getCliFlagValue(argv, 'organizer');
  const dryRun = argv.includes('--dry-run');
  const refresh = argv.includes('--refresh');

  const rawLimit = getCliFlagValue(argv, 'limit');
  const limit = rawLimit ? parseInt(rawLimit, 10) : undefined;

  const rawMaxFetches = getCliFlagValue(argv, 'max-fetches');
  const parsedMaxFetches = rawMaxFetches !== undefined ? parseInt(rawMaxFetches, 10) : NaN;
  const maxFetches = Number.isFinite(parsedMaxFetches) && parsedMaxFetches > 0 ? parsedMaxFetches : undefined;

  const rawDelayMs = getCliFlagValue(argv, 'delay-ms');
  const parsedDelayMs = rawDelayMs !== undefined ? parseInt(rawDelayMs, 10) : NaN;
  const delayMs = Number.isFinite(parsedDelayMs) && parsedDelayMs >= 0 ? parsedDelayMs : DEFAULT_FETCH_DELAY_MS;

  const useAdc = argv.includes('--use-adc') || Boolean(env.FIREBASE_USE_ADC);
  const noLlm = argv.includes('--no-llm');
  const project = getCliFlagValue(argv, 'project') || env.FIREBASE_PROJECT_ID || 'myplaydex';

  return {
    url,
    input,
    organizer,
    dryRun,
    refresh,
    noLlm,
    limit: Number.isNaN(limit) ? undefined : limit,
    maxFetches,
    delayMs,
    useAdc,
    project
  };
}

function resolveOrganizerSubcategory(org) {
  if (!org) return null;
  if (typeof org.subcategory === 'string' && org.subcategory && org.subcategory !== 'other') {
    return org.subcategory;
  }
  if (Array.isArray(org.subcategories)) {
    const firstSpecific = org.subcategories.find(s => typeof s === 'string' && s && s !== 'other');
    if (firstSpecific) return firstSpecific;
  }
  return null;
}

const ORGANIZER_CACHE_TTL_MS = 48 * 60 * 60 * 1000;
const EVENT_DETAIL_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const NON_ENTITY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TARGET_BACKOFF_MS = 30 * 24 * 60 * 60 * 1000;
const ERROR_TARGET_DELETE_AFTER_MS = 16 * 24 * 60 * 60 * 1000;
const TARGET_CHECKPOINT_PREFIX = 'drip_checkpoint|';

function targetCheckpointKey(canonicalUrl) {
  return `${TARGET_CHECKPOINT_PREFIX}${canonicalUrl}`;
}

function shouldSkipTargetForCooldown(checkpoint, nowMs) {
  if (!checkpoint) return false;
  if (checkpoint.retired === true) return true;
  const cooldownUntilMs = checkpoint.cooldownUntil ? Date.parse(checkpoint.cooldownUntil) : NaN;
  if (!Number.isFinite(cooldownUntilMs) || nowMs >= cooldownUntilMs) {
    return false;
  }
  const consecutiveErrors = Number.isFinite(checkpoint.consecutiveErrors) ? checkpoint.consecutiveErrors : 0;
  const consecutiveZeroValid = Number.isFinite(checkpoint.consecutiveZeroValid) ? checkpoint.consecutiveZeroValid : 0;
  return consecutiveErrors >= 2 || consecutiveZeroValid >= 3;
}

function computeNextTargetCheckpoint(prev, { canonicalUrl, outcome, now, dryRun = false }) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  if (outcome === 'healthy') {
    return null;
  }

  if (outcome === 'error') {
    const prevErrors = Number.isFinite(prev?.consecutiveErrors) ? prev.consecutiveErrors : 0;
    const consecutiveErrors = prevErrors + 1;
    const prevFirstErrorMs = prev?.firstErrorAt ? Date.parse(prev.firstErrorAt) : NaN;
    const firstErrorMs = Number.isFinite(prevFirstErrorMs) ? prevFirstErrorMs : nowMs;
    const retired = !dryRun && (nowMs - firstErrorMs) >= ERROR_TARGET_DELETE_AFTER_MS;
    const cooldownMs = Math.min(MAX_TARGET_BACKOFF_MS, NON_ENTITY_CACHE_TTL_MS * (2 ** (consecutiveErrors - 1)));
    return {
      url: canonicalUrl,
      lastCheckedAt: nowIso,
      lastOutcome: 'error',
      consecutiveErrors,
      consecutiveZeroValid: 0,
      firstErrorAt: new Date(firstErrorMs).toISOString(),
      cooldownUntil: retired ? null : new Date(nowMs + cooldownMs).toISOString(),
      retired
    };
  }

  const prevZeroValid = Number.isFinite(prev?.consecutiveZeroValid) ? prev.consecutiveZeroValid : 0;
  const consecutiveZeroValid = prevZeroValid + 1;
  // First two zero-valid runs stay on the normal 48h schedule; 3rd+ escalate (4d -> 8d -> 16d -> 30d).
  const backoffExponent = Math.max(0, consecutiveZeroValid - 2);
  const cooldownMs = Math.min(MAX_TARGET_BACKOFF_MS, ORGANIZER_CACHE_TTL_MS * (2 ** backoffExponent));
  return {
    url: canonicalUrl,
    lastCheckedAt: nowIso,
    lastOutcome: 'zero_valid',
    consecutiveErrors: 0,
    consecutiveZeroValid,
    firstErrorAt: null,
    cooldownUntil: new Date(nowMs + cooldownMs).toISOString(),
    retired: false
  };
}

async function recordTargetDripOutcome({
  cacheStore,
  canonicalUrl,
  organizerId,
  outcome,
  now,
  dryRun = false,
  logger,
  clearedOrganizerIds
}) {
  if (!cacheStore || !canonicalUrl) return;
  const key = targetCheckpointKey(canonicalUrl);
  let prev = null;
  try {
    prev = await cacheStore.read(key);
  } catch (err) {
    logger?.warn?.(`[Facebook Sync] Checkpoint read failed for ${canonicalUrl}: ${err.message}`);
  }

  const nextCheckpoint = computeNextTargetCheckpoint(prev, { canonicalUrl, outcome, now, dryRun });
  if (!nextCheckpoint) {
    if (!prev) return;
    if (typeof cacheStore.delete === 'function') {
      try {
        await cacheStore.delete(key);
      } catch (err) {
        logger?.warn?.(`[Facebook Sync] Checkpoint delete failed for ${canonicalUrl}: ${err.message}`);
      }
      return;
    }
    try {
      await cacheStore.write(key, {
        url: canonicalUrl,
        lastCheckedAt: now.toISOString(),
        lastOutcome: 'healthy',
        consecutiveErrors: 0,
        consecutiveZeroValid: 0,
        firstErrorAt: null,
        cooldownUntil: null,
        retired: false
      });
    } catch (err) {
      logger?.warn?.(`[Facebook Sync] Checkpoint write failed for ${canonicalUrl}: ${err.message}`);
    }
    return;
  }

  if (nextCheckpoint.retired && organizerId) {
    clearedOrganizerIds.push(organizerId);
  }

  try {
    await cacheStore.write(key, nextCheckpoint);
  } catch (err) {
    logger?.warn?.(`[Facebook Sync] Checkpoint write failed for ${canonicalUrl}: ${err.message}`);
  }
}

function resolveFacebookCacheTtlMs(canonicalUrl, cached) {
  if (isNegativeCachedEntry(cached) || isCometNonEntityCachedEntry(cached)) {
    return NON_ENTITY_CACHE_TTL_MS;
  }
  if (extractFacebookEventIdFromUrl(canonicalUrl)) {
    return EVENT_DETAIL_CACHE_TTL_MS;
  }
  return ORGANIZER_CACHE_TTL_MS;
}

function isFacebookCacheExpired(cached, canonicalUrl, now) {
  const fetchedAtMs = cached?.fetchedAt ? Date.parse(cached.fetchedAt) : NaN;
  const nowMs = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isFinite(fetchedAtMs) || !Number.isFinite(nowMs)) {
    return true;
  }
  const ttlMs = resolveFacebookCacheTtlMs(canonicalUrl, cached);
  return (nowMs - fetchedAtMs) > ttlMs;
}

function classifyFacebookCacheEntryForPrune(key, entry, nowMs) {
  if (key.startsWith(TARGET_CHECKPOINT_PREFIX)) {
    return false;
  }
  if (!entry || typeof entry !== 'object' || !entry.fetchedAt) {
    return false;
  }
  const fetchedAtMs = Date.parse(entry.fetchedAt);
  if (!Number.isFinite(fetchedAtMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (!isFacebookCacheExpired(entry, key, new Date(nowMs))) {
    return false;
  }
  if (isNegativeCachedEntry(entry) || isCometNonEntityCachedEntry(entry)) {
    return 'strip';
  }
  if (extractFacebookEventIdFromUrl(key)) {
    return 'delete';
  }
  return 'strip';
}

class RateLimitedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

class FetchBudgetExhaustedError extends Error {
  constructor(message = 'Live fetch budget exhausted') {
    super(message);
    this.name = 'FetchBudgetExhaustedError';
  }
}

class CircuitBreakerTrippedError extends Error {
  constructor(message = 'Rate-limit circuit breaker tripped') {
    super(message);
    this.name = 'CircuitBreakerTrippedError';
  }
}

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function computeJitteredDelayMs(delayMs, randomFn = Math.random) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  const factor = 0.7 + randomFn() * 0.6;
  return Math.round(delayMs * factor);
}

async function fetchTargetPayload({ url, fetchFn, cacheStore, refresh, facebookCookie, logger, now, failedFetchesByUrl, runState }) {
  const parsedNow = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const runNow = Number.isFinite(parsedNow.getTime()) ? parsedNow : new Date();
  const canonicalUrl = normalizeFacebookUrl(url) || url;
  if (failedFetchesByUrl?.has(canonicalUrl)) {
    throw failedFetchesByUrl.get(canonicalUrl);
  }
  if (!refresh && cacheStore) {
    const cached = await cacheStore.read(canonicalUrl);
    if (cached && !isFacebookCacheExpired(cached, canonicalUrl, runNow)) {
      if (isNegativeCachedEntry(cached)) {
        if (runState) runState.cacheHits += 1;
        return {
          body: '',
          fromCache: true,
          sourceUrl: canonicalUrl,
          notFound: true,
          httpStatus: cached.httpStatus
        };
      }
      if (isCometNonEntityCachedEntry(cached)) {
        if (runState) runState.cacheHits += 1;
        return {
          body: '',
          fromCache: true,
          sourceUrl: canonicalUrl,
          nonEntity: true
        };
      }
      if (cached.body && !isFacebookRateLimited(cached.body)) {
        if (runState) runState.cacheHits += 1;
        return { body: cached.body, fromCache: true, sourceUrl: canonicalUrl };
      }
    }
  }

  const headers = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-AU,en-US;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1'
  };
  if (facebookCookie) {
    headers.Cookie = facebookCookie;
  }

  let body;
  try {
    if (runState?.maxFetches !== undefined && runState.liveFetches >= runState.maxFetches) {
      runState.stoppedReason = 'max_fetches';
      throw new FetchBudgetExhaustedError();
    }
    if (runState && runState.liveFetches > 0 && runState.delayMs > 0) {
      const waitMs = computeJitteredDelayMs(runState.delayMs, runState.randomFn);
      if (waitMs > 0) {
        await runState.sleepFn(waitMs);
      }
    }
    const response = await fetchFn(canonicalUrl, { headers });
    if (runState) runState.liveFetches += 1;
    if (response.status === 429) {
      throw new RateLimitedError(`Rate-limited fetching Facebook URL ${canonicalUrl}: HTTP 429`);
    }
    if (!response.ok) {
      if (runState) runState.consecutiveRateLimits = 0;
      if (NEGATIVE_HTTP_STATUSES.has(response.status) && cacheStore) {
        try {
          await cacheStore.write(canonicalUrl, {
            url: canonicalUrl,
            fetchedAt: runNow.toISOString(),
            httpStatus: response.status,
            notFound: true
          });
        } catch (cacheErr) {
          logger?.warn?.(`[Facebook Sync] Cache write failed for ${canonicalUrl}: ${cacheErr.message}`);
        }
      }
      const httpErr = new Error(`Failed to fetch Facebook URL ${canonicalUrl}: HTTP ${response.status}`);
      httpErr.httpStatus = response.status;
      throw httpErr;
    }
    body = await response.text();
    if (isFacebookRateLimited(body)) {
      throw new RateLimitedError(`Rate-limited fetching Facebook URL ${canonicalUrl}: Temporarily Blocked`);
    }
    if (runState) runState.consecutiveRateLimits = 0;
  } catch (err) {
    if (err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
      throw err;
    }
    if (err instanceof RateLimitedError) {
      if (runState) {
        runState.rateLimitedResponses += 1;
        runState.consecutiveRateLimits += 1;
        if (runState.consecutiveRateLimits >= 3) {
          runState.circuitBreakerTripped = true;
          runState.stoppedReason = 'circuit_breaker';
          logger?.warn?.('[Facebook Sync] Circuit breaker tripped after 3 consecutive rate-limited responses; halting further network requests.');
          throw new CircuitBreakerTrippedError();
        }
      }
      throw err;
    }
    failedFetchesByUrl?.set(canonicalUrl, err);
    throw err;
  }

  const nonEntity = isCometNonEntityRoute(body);
  if (runState && !nonEntity) {
    runState.successfulFetches += 1;
  }
  if (cacheStore) {
    try {
      await cacheStore.write(
        canonicalUrl,
        nonEntity
          ? {
              url: canonicalUrl,
              fetchedAt: runNow.toISOString(),
              nonEntity: true
            }
          : {
              url: canonicalUrl,
              fetchedAt: runNow.toISOString(),
              body
            }
      );
    } catch (err) {
      logger?.warn?.(`[Facebook Sync] Cache write failed for ${canonicalUrl}: ${err.message}`);
    }
  }

  return { body: nonEntity ? '' : body, fromCache: false, sourceUrl: canonicalUrl, nonEntity };
}

async function fetchTargetWithEventsTabFallback({ url, ...transport }) {
  const baseUrl = normalizeFacebookUrl(url) || url;
  const eventsTabUrl = deriveFacebookEventsTabUrl(baseUrl) || baseUrl;

  if (eventsTabUrl !== baseUrl) {
    try {
      const tabResult = await fetchTargetPayload({ url: eventsTabUrl, ...transport });
      if (tabResult.notFound) {
        // Negative-cached 404/410 on /events tab: fall back silently to baseUrl
      } else if (!tabResult.nonEntity) {
        return tabResult;
      } else if (!tabResult.fromCache) {
        transport.logger?.warn?.(`[Facebook Sync] Events tab returned Comet error/home route for ${eventsTabUrl}; falling back to ${baseUrl}`);
      }
    } catch (err) {
      if (err instanceof RateLimitedError || err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
        throw err;
      }
      transport.logger?.warn?.(`[Facebook Sync] Events tab fetch failed for ${eventsTabUrl} (${err.message}); falling back to ${baseUrl}`);
    }
    if (transport.runState) transport.runState.eventsTabFallbacks += 1;
  }

  return fetchTargetPayload({ url: baseUrl, ...transport });
}

function classifyPreHydrationEvent(summaryEvents, now) {
  if (!Array.isArray(summaryEvents) || summaryEvents.length === 0) {
    return null;
  }
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  let hasOnline = false;
  for (const ev of summaryEvents) {
    if (ev.is_online) {
      hasOnline = true;
      continue;
    }
    const schedule = parseSchedule(ev, nowIso);
    const expireAt = computeActivityExpireAt(schedule);
    if (!expireAt || expireAt.getTime() > nowMs) {
      return null;
    }
  }
  return hasOnline ? 'filtered_online' : 'filtered_expired';
}

async function hydrateDiscoveredEventLinks(target, rawEvents, { fetchFn, cacheStore, refresh, facebookCookie, remainingLimit, now, logger, failedFetchesByUrl, runState }) {
  const relatedLinksByEventId = new Map();
  if (target.format === 'ics' || typeof target.body !== 'string') {
    return { events: rawEvents, relatedLinksByEventId, failedFetches: 0, preFilteredOnline: 0, preFilteredExpired: 0, skippedPreFilteredIds: new Set() };
  }
  const targetEventId = extractFacebookEventIdFromUrl(target.sourceUrl);
  if (targetEventId) {
    relatedLinksByEventId.set(
      String(targetEventId),
      extractRelatedFacebookEventLinks(target.body, { excludeEventId: targetEventId })
    );
    return {
      events: rawEvents,
      relatedLinksByEventId,
      failedFetches: 0,
      preFilteredOnline: 0,
      preFilteredExpired: 0,
      skippedPreFilteredIds: new Set()
    };
  }

  const discoveredLinks = extractFacebookEventLinks(target.body);
  if (discoveredLinks.length === 0) {
    return { events: rawEvents, relatedLinksByEventId, failedFetches: 0, preFilteredOnline: 0, preFilteredExpired: 0, skippedPreFilteredIds: new Set() };
  }

  const summaryByEventId = new Map();
  for (const ev of rawEvents) {
    if (!ev.eventId) continue;
    const key = String(ev.eventId);
    if (!summaryByEventId.has(key)) summaryByEventId.set(key, []);
    summaryByEventId.get(key).push(ev);
  }

  const discoveredIdSet = new Set(discoveredLinks.map(l => l.eventId));
  const nonHydratableRawCount = rawEvents.filter(ev => !discoveredIdSet.has(ev.eventId)).length;
  const hydratedEvents = [];
  const skippedPreFilteredIds = new Set();
  let failedFetches = 0;
  let preFilteredOnline = 0;
  let preFilteredExpired = 0;
  for (const link of discoveredLinks) {
    if (remainingLimit !== undefined && (nonHydratableRawCount + hydratedEvents.length) >= remainingLimit) {
      break;
    }
    const preFilterStatus = classifyPreHydrationEvent(summaryByEventId.get(String(link.eventId)), now);
    if (preFilterStatus) {
      if (preFilterStatus === 'filtered_online') preFilteredOnline += 1;
      else preFilteredExpired += 1;
      skippedPreFilteredIds.add(String(link.eventId));
      continue;
    }
    try {
      const detail = await fetchTargetPayload({
        url: link.url,
        fetchFn,
        cacheStore,
        refresh,
        facebookCookie,
        logger,
        now,
        failedFetchesByUrl,
        runState
      });
      hydratedEvents.push(...extractFacebookEvents(detail.body, {
        sourceUrl: detail.sourceUrl,
        targetEventId: link.eventId,
        now
      }));
      relatedLinksByEventId.set(
        String(link.eventId),
        extractRelatedFacebookEventLinks(detail.body, { excludeEventId: link.eventId })
      );
    } catch (err) {
      if (err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
        throw err;
      }
      failedFetches += 1;
      logger?.warn?.(`[Facebook Sync] Skipping discovered event ${link.url}: ${err.message}`);
    }
  }

  const hydratedIds = new Set(hydratedEvents.map(ev => ev.eventId));
  return {
    events: [
      ...rawEvents.filter(ev => !hydratedIds.has(ev.eventId) && !skippedPreFilteredIds.has(String(ev.eventId))),
      ...hydratedEvents
    ],
    relatedLinksByEventId,
    failedFetches,
    preFilteredOnline,
    preFilteredExpired,
    skippedPreFilteredIds
  };
}

async function ingestExtractedEvent(ev, { venueResolver, organizersCatalog, parentOrganizer, isOneHop, now }) {
  if (ev.is_online) {
    return { status: 'filtered_online' };
  }

  const schedule = parseSchedule(ev, now.toISOString());
  const expireAt = computeActivityExpireAt(schedule);
  if (expireAt && expireAt.getTime() <= now.getTime()) {
    return { status: 'filtered_expired' };
  }

  const eventSubcategory = ev.subcategory || ev.sport || normalizeSport(`${ev.title || ''} ${ev.description || ''}`);
  const effectiveParentOrganizer = isOneHop ? null : parentOrganizer;
  const resolvedCategory = ev.category || (eventSubcategory !== 'other' ? 'sports' : (effectiveParentOrganizer?.category || 'other'));
  const resolved = await venueResolver.resolveActivity({
    ...ev,
    source: 'facebook',
    source_id: ev.source_id,
    source_url: ev.source_url,
    verified: true,
    category: resolvedCategory,
    subcategory: eventSubcategory,
    schedule
  }, {
    parentOrganizer: effectiveParentOrganizer
  });
  if (resolved.status !== 'resolved' || !resolved.activity) {
    return { status: 'filtered_out_of_area' };
  }

  const activity = resolved.activity;

  if (!isOneHop && activity.subcategory === 'other') {
    const matchedOrg = (activity.organizer?.id
      ? organizersCatalog.find(o => o.id === activity.organizer.id)
      : null) || parentOrganizer;
    const inheritedSport = resolveOrganizerSubcategory(matchedOrg);
    if (inheritedSport) {
      activity.subcategory = inheritedSport;
    }
  }

  activity.verified = true;
  activity.source_url = normalizeFacebookUrl(ev.source_url) || ev.source_url;
  return { status: 'valid', activity };
}

function createLazyActivityCommitter({
  adapter,
  existingActivities,
  venueResolver,
  geminiClient,
  decisionClient,
  noLlm,
  dryRun,
  autoFlushSize,
  shouldPersist,
  logger
}) {
  let committer = null;
  const bufferedActivities = [];

  const ensureCommitter = async () => {
    if (committer) return committer;
    const initialActivities = Array.isArray(existingActivities)
      ? existingActivities
      : (adapter?.scanActivities ? await adapter.scanActivities() : []);
    committer = createActivityIngestionCommitter({
      activitiesCatalog: initialActivities,
      adapter,
      venueResolver,
      geminiClient,
      decisionClient,
      noLlm,
      dryRun,
      autoFlushSize,
      logger
    });
    if (bufferedActivities.length > 0) {
      const pending = bufferedActivities.splice(0, bufferedActivities.length);
      for (const activity of pending) {
        await committer.stage(activity);
      }
    }
    return committer;
  };

  return {
    async stage(activity) {
      if (shouldPersist()) {
        const active = await ensureCommitter();
        return active.stage(activity);
      }
      bufferedActivities.push(activity);
      return { activity };
    },
    async flush() {
      if (!shouldPersist()) {
        return { upserted: 0, upsertedVenues: 0, deleted: 0, pruned: 0 };
      }
      const hasPendingWork = Boolean(
        committer ||
        bufferedActivities.length > 0 ||
        (venueResolver?.getCreatedVenues?.().length || 0) > 0
      );
      if (!hasPendingWork) {
        return { upserted: 0, upsertedVenues: 0, deleted: 0, pruned: 0 };
      }
      const active = await ensureCommitter();
      return active.flush();
    },
    getCommittedActivities() {
      return committer ? committer.getCommittedActivities() : bufferedActivities;
    },
    getStats() {
      return committer
        ? committer.getStats()
        : {
            upsertedCount: 0,
            llmDuplicateReview: createEmptyLlmStats()
          };
    }
  };
}

/**
 * Executes the local Facebook Public Events sync pipeline.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function runFacebookSync({
  adapter,
  fetchFn = globalThis.fetch,
  cacheStore,
  geminiClient = null,
  options = {},
  env = process.env,
  logger = console
} = {}) {
  const dryRun = Boolean(options.dryRun);
  const refresh = Boolean(options.refresh);
  const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : undefined;
  const now = options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date());
  const nowIso = now.toISOString();
  const facebookCookie = options.facebookCookie || env.FACEBOOK_COOKIE || '';

  const [venuesCatalog, organizersCatalog] = await Promise.all([
    adapter?.scanVenues ? adapter.scanVenues() : [],
    adapter?.scanOrganizers ? adapter.scanOrganizers() : []
  ]);

  const explicitOrganizer = options.organizer
    ? organizersCatalog.find(o => o.id === options.organizer) || { id: options.organizer, name: options.organizer }
    : null;

  let cooldownSkipped = 0;
  let targetSpecs = [];
  if (options.input) {
    targetSpecs = [{
      kind: 'file',
      filePath: options.input,
      sourceUrl: options.url || '',
      organizer: explicitOrganizer
    }];
  } else if (options.url) {
    targetSpecs = [{
      kind: 'url',
      url: options.url,
      organizer: explicitOrganizer,
      label: `target ${options.url}`
    }];
  } else {
    let seededOrgs = [];
    const seenSeededUrls = new Set();
    for (const org of organizersCatalog) {
      const resolvedFb = resolveOrganizerFacebookUrl(org?.contact?.facebook);
      if (!resolvedFb) {
        continue;
      }
      if (options.organizer && org.id !== options.organizer) {
        continue;
      }
      if (seenSeededUrls.has(resolvedFb)) {
        continue;
      }
      seenSeededUrls.add(resolvedFb);
      seededOrgs.push({ org, resolvedFb });
    }
    if (cacheStore && !refresh) {
      const readMetaFn = typeof cacheStore.readMeta === 'function'
        ? (key) => cacheStore.readMeta(key)
        : (key) => cacheStore.read(key);
      const eligibleSeededOrgs = [];
      for (const item of seededOrgs) {
        const checkpoint = await cacheStore.read(targetCheckpointKey(item.resolvedFb));
        if (shouldSkipTargetForCooldown(checkpoint, now.getTime())) {
          cooldownSkipped += 1;
          continue;
        }
        const eventsTabUrl = deriveFacebookEventsTabUrl(item.resolvedFb) || item.resolvedFb;
        const [tabMeta, baseMeta] = await Promise.all([
          eventsTabUrl !== item.resolvedFb ? readMetaFn(eventsTabUrl) : null,
          readMetaFn(item.resolvedFb)
        ]);
        const isRateLimitedMeta = (meta) => Boolean(meta && typeof meta.body === 'string' && isFacebookRateLimited(meta.body));
        const tabMs = tabMeta?.fetchedAt && !isRateLimitedMeta(tabMeta) ? Date.parse(tabMeta.fetchedAt) : NaN;
        const baseMs = baseMeta?.fetchedAt && !isRateLimitedMeta(baseMeta) ? Date.parse(baseMeta.fetchedAt) : NaN;
        const candidates = [tabMs, baseMs].filter(Number.isFinite);
        item.fetchedAtMs = candidates.length > 0 ? Math.max(...candidates) : -Infinity;
        eligibleSeededOrgs.push(item);
      }
      eligibleSeededOrgs.sort((a, b) => a.fetchedAtMs - b.fetchedAtMs);
      seededOrgs = eligibleSeededOrgs;
    }
    if (limit !== undefined) {
      seededOrgs = seededOrgs.slice(0, limit);
    }
    targetSpecs = seededOrgs.map(({ org, resolvedFb }) => ({
      kind: 'url',
      url: resolvedFb,
      organizer: org,
      label: `organizer ${org.id} (${resolvedFb})`,
      isDripSeed: true
    }));
  }

  let targetsCount = 0;
  let failedTargets = 0;
  let extractedCount = 0;
  let filteredOnline = 0;
  let filteredOutOfArea = 0;
  let filteredExpired = 0;
  let filteredNonSport = 0;
  const clearedOrganizerIds = [];
  let clearedTargets = 0;
  const seenIds = new Set();
  const maxFetches = typeof options.maxFetches === 'number' && options.maxFetches > 0 ? options.maxFetches : undefined;
  const delayMs = typeof options.delayMs === 'number' && options.delayMs >= 0 ? options.delayMs : 0;
  const upsertBatchSize = typeof options.upsertBatchSize === 'number' && options.upsertBatchSize > 0 ? Math.floor(options.upsertBatchSize) : 50;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;

  const seenEventIds = new Set();
  const failedFetchesByUrl = new Map();
  const runState = {
    liveFetches: 0,
    successfulFetches: 0,
    cacheHits: 0,
    eventsTabFallbacks: 0,
    rateLimitedResponses: 0,
    consecutiveRateLimits: 0,
    circuitBreakerTripped: false,
    maxFetches,
    delayMs,
    sleepFn,
    randomFn,
    stoppedReason: null
  };

  const venueResolver = createVenueResolver({
    venuesCatalog,
    organizersCatalog,
    placesVenueLookup: options.placesVenueLookup || null
  });

  const forcePersist = refresh || Boolean(options.input);
  const shouldPersist = () => forcePersist || runState.successfulFetches > 0;

  const committer = createLazyActivityCommitter({
    adapter,
    existingActivities: options.existingActivities,
    venueResolver,
    geminiClient: geminiClient || options.geminiClient || null,
    decisionClient: options.decisionClient || null,
    noLlm: Boolean(options.noLlm),
    dryRun,
    autoFlushSize: upsertBatchSize,
    shouldPersist,
    logger
  });

  const recordOutcome = async (outcome) => {
    if (outcome.status === 'filtered_online') filteredOnline += 1;
    else if (outcome.status === 'filtered_out_of_area') filteredOutOfArea += 1;
    else if (outcome.status === 'filtered_expired') filteredExpired += 1;
    else if (outcome.status === 'filtered_non_sport') filteredNonSport += 1;
    else if (outcome.status === 'valid' && !seenIds.has(outcome.activity.id)) {
      seenIds.add(outcome.activity.id);
      await committer.stage(outcome.activity);
    }
  };

  try {
    for (const spec of targetSpecs) {
      if (limit !== undefined && committer.getCommittedActivities().length >= limit) {
        break;
      }

      const liveFetchesBeforeTarget = runState.liveFetches;
      let target;
      if (spec.kind === 'file') {
        const ext = path.extname(spec.filePath).toLowerCase().replace(/^\./, '');
        const body = await fs.readFile(spec.filePath, 'utf8');
        target = { body, format: ext, sourceUrl: spec.sourceUrl, organizer: spec.organizer };
      } else {
        try {
          const fetched = await fetchTargetWithEventsTabFallback({
            url: spec.url,
            fetchFn,
            cacheStore,
            refresh,
            facebookCookie,
            logger,
            now,
            failedFetchesByUrl,
            runState
          });
          target = {
            body: fetched.body,
            sourceUrl: fetched.sourceUrl,
            organizer: spec.organizer,
            notFound: fetched.notFound,
            nonEntity: Boolean(fetched.nonEntity)
          };
        } catch (err) {
          if (err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
            break;
          }
          if (spec.isDripSeed && NEGATIVE_HTTP_STATUSES.has(err?.httpStatus) && runState.liveFetches > liveFetchesBeforeTarget) {
            await recordTargetDripOutcome({
              cacheStore,
              canonicalUrl: spec.url,
              organizerId: spec.organizer?.id,
              outcome: 'error',
              now,
              dryRun,
              logger,
              clearedOrganizerIds
            });
          }
          failedTargets += 1;
          logger.warn?.(`[Facebook Sync] Skipping ${spec.label}: ${err.message}`);
          continue;
        }
      }

      targetsCount += 1;
      if (targetsCount % 50 === 0) {
        logger.log?.(`[Facebook Sync] Progress: ${targetsCount}/${targetSpecs.length} targets, liveFetches=${runState.liveFetches}, cacheHits=${runState.cacheHits}, valid=${committer.getCommittedActivities().length}, upserted=${committer.getStats().upsertedCount}, rateLimited=${runState.rateLimitedResponses}`);
      }
      if (target.notFound) {
        continue;
      }

      let rawEvents = extractFacebookEvents(target.body, {
        sourceUrl: target.sourceUrl,
        format: target.format,
        now
      });

      let hydrated;
      try {
        hydrated = await hydrateDiscoveredEventLinks(target, rawEvents, {
          fetchFn,
          cacheStore,
          refresh,
          facebookCookie,
          remainingLimit: limit !== undefined ? Math.max(0, limit - committer.getCommittedActivities().length) : undefined,
          now,
          logger,
          failedFetchesByUrl,
          runState
        });
      } catch (err) {
        if (err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
          break;
        }
        throw err;
      }
      rawEvents = hydrated.events;
      failedTargets += hydrated.failedFetches;
      filteredOnline += hydrated.preFilteredOnline || 0;
      filteredExpired += hydrated.preFilteredExpired || 0;
      for (const skippedId of hydrated.skippedPreFilteredIds || []) {
        seenEventIds.add(skippedId);
      }

      extractedCount += rawEvents.length + (hydrated.preFilteredOnline || 0) + (hydrated.preFilteredExpired || 0);

      const oneHopCandidates = [];
      let targetValidCount = 0;
      for (const ev of rawEvents) {
        if (ev.eventId) seenEventIds.add(String(ev.eventId));
        if (limit !== undefined && committer.getCommittedActivities().length >= limit) {
          break;
        }
        const outcome = await ingestExtractedEvent(ev, {
          venueResolver,
          organizersCatalog,
          parentOrganizer: target.organizer,
          isOneHop: false,
          now
        });
        if (outcome.status === 'valid') {
          targetValidCount += 1;
        }
        await recordOutcome(outcome);
        if (outcome.status === 'valid' && ev.eventId && hydrated.relatedLinksByEventId.has(String(ev.eventId))) {
          oneHopCandidates.push(...hydrated.relatedLinksByEventId.get(String(ev.eventId)));
        }
      }

      if (spec.isDripSeed && runState.liveFetches > liveFetchesBeforeTarget) {
        const dripOutcome = targetValidCount > 0
          ? 'healthy'
          : ((target.nonEntity || isCometNonEntityRoute(target.body)) ? 'error' : 'zero_valid');
        await recordTargetDripOutcome({
          cacheStore,
          canonicalUrl: spec.url,
          organizerId: spec.organizer?.id,
          outcome: dripOutcome,
          now,
          dryRun,
          logger,
          clearedOrganizerIds
        });
      }

      for (const related of oneHopCandidates) {
        if (limit !== undefined && committer.getCommittedActivities().length >= limit) {
          break;
        }
        if (seenEventIds.has(related.eventId)) {
          continue;
        }
        seenEventIds.add(related.eventId);

        try {
          const detail = await fetchTargetPayload({
            url: related.url,
            fetchFn,
            cacheStore,
            refresh,
            facebookCookie,
            logger,
            now,
            failedFetchesByUrl,
            runState
          });
          const candidateEvents = extractFacebookEvents(detail.body, {
            sourceUrl: detail.sourceUrl,
            targetEventId: related.eventId,
            now
          });
          extractedCount += candidateEvents.length;
          for (const ev of candidateEvents) {
            if (limit !== undefined && committer.getCommittedActivities().length >= limit) {
              break;
            }
            await recordOutcome(await ingestExtractedEvent(ev, {
              venueResolver,
              organizersCatalog,
              parentOrganizer: null,
              isOneHop: true,
              now
            }));
          }
        } catch (err) {
          if (err instanceof FetchBudgetExhaustedError || err instanceof CircuitBreakerTrippedError) {
            break;
          }
          failedTargets += 1;
          logger?.warn?.(`[Facebook Sync] Skipping 1-hop related listing ${related.url}: ${err.message}`);
        }
      }
      if (runState.stoppedReason) {
        break;
      }
    }
  } finally {
    if (!dryRun && clearedOrganizerIds.length > 0 && adapter?.batchClearOrganizerFacebook) {
      const clearRes = await adapter.batchClearOrganizerFacebook(clearedOrganizerIds);
      clearedTargets = clearRes?.updated ?? clearedOrganizerIds.length;
    }
    if (typeof cacheStore?.prune === 'function') {
      try {
        await cacheStore.prune(
          ({ key, entry }) => classifyFacebookCacheEntryForPrune(key, entry, now.getTime()),
          { sweepOrphans: true }
        );
      } catch (err) {
        logger?.warn?.(`[Facebook Sync] Cache prune failed: ${err.message}`);
      }
    }
    await cacheStore?.flush?.();
    await committer.flush();
  }

  const skippedUpsert = !shouldPersist();
  const activities = committer.getCommittedActivities();
  const { upsertedCount: upserted, llmDuplicateReview } = committer.getStats();

  logger.log?.(`[Facebook Sync] Targets: ${targetsCount}, Failed: ${failedTargets}, Extracted: ${extractedCount}, Valid: ${activities.length}, Upserted: ${upserted}${skippedUpsert ? ', SkippedUpsert=true' : ''}, liveFetches=${runState.liveFetches}, cacheHits=${runState.cacheHits}, eventsTabFallbacks=${runState.eventsTabFallbacks}, cooldownSkipped=${cooldownSkipped}, clearedTargets=${clearedTargets}, rateLimited=${runState.rateLimitedResponses}, online=${filteredOnline}, outOfArea=${filteredOutOfArea}, expired=${filteredExpired}, nonSport=${filteredNonSport}, circuitBreaker=${runState.circuitBreakerTripped} (dryRun=${dryRun}${runState.stoppedReason ? `, stoppedReason=${runState.stoppedReason}` : ''})`);

  return {
    targets: targetsCount,
    cooldownSkipped,
    failedTargets,
    extracted: extractedCount,
    filteredOnline,
    filteredOutOfArea,
    filteredExpired,
    filteredNonSport,
    valid: activities.length,
    upserted,
    skippedUpsert,
    clearedTargets,
    liveFetches: runState.liveFetches,
    successfulFetches: runState.successfulFetches,
    cacheHits: runState.cacheHits,
    eventsTabFallbacks: runState.eventsTabFallbacks,
    rateLimitedResponses: runState.rateLimitedResponses,
    circuitBreakerTripped: runState.circuitBreakerTripped,
    stoppedReason: runState.stoppedReason,
    dryRun,
    llmDuplicateReview,
    activities
  };
}

/**
 * Main entry point for the local Facebook Public Events sync CLI.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {Promise<object>} Sync summary report
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    {
      logFile: 'facebook-sync.log',
      argv,
      env,
      options,
      needsFirestore: true,
      needsGemini: true,
      defaultDryRun: false,
      terminateInjectedFirestore: true
    },
    async ({ logger, adapter, effectiveDryRun, geminiClient, decisionClient }) => {
      const parsedArgs = parseCliArgs(argv, env);
      logger.log?.(`[Facebook Sync] Initializing run (project: ${parsedArgs.project}, dry-run: ${parsedArgs.dryRun}, refresh: ${parsedArgs.refresh})`);
      const cacheStore = options.cacheStore || createFileCacheStore(DEFAULT_FACEBOOK_CACHE_PATH, { flushEvery: 25 });

      return runFacebookSync({
        adapter,
        fetchFn: options.fetchFn,
        cacheStore,
        geminiClient,
        env,
        options: {
          decisionClient,
          url: parsedArgs.url,
          input: parsedArgs.input,
          organizer: parsedArgs.organizer,
          dryRun: effectiveDryRun,
          refresh: parsedArgs.refresh,
          noLlm: parsedArgs.noLlm,
          limit: parsedArgs.limit,
          maxFetches: parsedArgs.maxFetches,
          delayMs: parsedArgs.delayMs,
          now: options.now
        },
        logger
      });
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger('facebook-sync.log', process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Facebook Sync Fatal Error]', err);
    process.exit(1);
  });
}
