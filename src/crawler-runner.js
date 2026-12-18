/**
 * Crawler Harness Runner
 * Discovers crawlers, executes them with error isolation, sanitizes extracted listings,
 * and writes idempotent batches to Cloud Firestore.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeListing, resolveListingType, extractCanonicalEntities, hasExplicitOrganizerName } from './sanitizer.js';
import { reconcileListingWithCatalog } from './entity-matcher.js';
import { createVenueResolver } from './venue-resolver.js';
import { createActivityIngestionCommitter } from './activity-ingestion-committer.js';
import { getCliFlagValue, withCliRuntime } from './cli-runtime.js';
import { createFirestoreAdapter } from './firestore-adapter.js';
import { createPlacesVenueLookupFromEnv } from './places-venue-lookup.js';
import { createUrlVerifier } from './url-verifier.js';
import { sleepMs } from './crawlers/council-utils.js';
import { createStirlingCrawler } from './crawlers/stirling-crawler.js';
import { createVisitPerthCrawler } from './crawlers/visit-perth-crawler.js';
import { createCockburnCrawler } from './crawlers/cockburn-crawler.js';
import { createVincentCrawler } from './crawlers/vincent-crawler.js';
import { createWannerooCrawler } from './crawlers/wanneroo-crawler.js';
import { createGosnellsCrawler } from './crawlers/gosnells-crawler.js';
import { createCambridgeCrawler } from './crawlers/cambridge-crawler.js';
import { createVictoriaParkCrawler } from './crawlers/victoria-park-crawler.js';
import { createRockinghamCrawler } from './crawlers/rockingham-crawler.js';
import { createBassendeanCrawler } from './crawlers/bassendean-crawler.js';
import { createNedlandsCrawler } from './crawlers/nedlands-crawler.js';
import { createFremantleCrawler } from './crawlers/fremantle-crawler.js';
import { createJoondalupCrawler } from './crawlers/joondalup-crawler.js';
import { createSwanCrawler } from './crawlers/swan-crawler.js';
import { createDlgscCrawler } from './crawlers/dlgsc-crawler.js';
import { createVolleyballWaCrawler } from './crawlers/volleyball-wa-crawler.js';
import { createEventbriteCrawler } from './crawlers/eventbrite-crawler.js';
import { createHumanitixCrawler } from './crawlers/humanitix-crawler.js';
import { createMeetupCrawler } from './crawlers/meetup-crawler.js';
import {
  createFileLogger,
  DEFAULT_LOG_DIR,
  formatStepSummaryTable,
  resolveCliLogger,
  writeStepSummary
} from './crawler-reporter.js';

export {
  createFileLogger,
  DEFAULT_LOG_DIR,
  formatStepSummaryTable,
  resolveCliLogger,
  writeStepSummary
};

export const DEFAULT_CRAWLER_LOG_PATH = resolve(DEFAULT_LOG_DIR, 'crawler-runner.log');

/** Maximum fraction of invalid records allowed before triggering ERR_SCHEMA_DRIFT */
export const MAX_INVALID_DROP_RATE = 0.20;

/** Default bounded concurrency for executing independent crawlers */
export const DEFAULT_CRAWLER_CONCURRENCY = 4;

/** Default number of in-process sequential retry passes for failed crawlers */
export const DEFAULT_RETRY_FAILED_PASSES = 1;

/** Default cooldown in ms before retrying failed crawlers in-process */
export const DEFAULT_RETRY_FAILED_DELAY_MS = 15000;

/** Error codes that should not be retried in-process */
export const NON_RETRYABLE_ERROR_CODES = new Set(['ERR_SCHEMA_DRIFT']);

/**
 * Resolves a positive integer concurrency limit, falling back to `fallback`
 * for missing, non-numeric, or non-positive values.
 *
 * @param {number|string|undefined|null} value
 * @param {number} [fallback=DEFAULT_CRAWLER_CONCURRENCY]
 * @returns {number}
 */
export function resolveCrawlerConcurrency(value, fallback = DEFAULT_CRAWLER_CONCURRENCY) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * Builds a standardized crawler execution record.
 */
function createResultRecord({
  crawlerName,
  status,
  errorCode = null,
  error = null,
  rawCount = 0,
  validCount = 0,
  invalidCount = 0,
  upsertedCount = 0,
  durationMs = 0,
  attempts = 1
}) {
  return {
    crawlerName,
    status,
    errorCode,
    error,
    rawCount,
    validCount,
    invalidCount,
    upsertedCount,
    durationMs,
    attempts
  };
}

/**
 * Executes a single crawler through fetch, sanitization, URL verification,
 * catalog reconciliation, and serialized deduplication + persistence.
 */
async function executeCrawler({
  crawler,
  urlVerifier,
  venueResolver,
  venuesCatalog,
  organizersCatalog,
  committer,
  options,
  logger
}) {
  const startTime = Date.now();
  const limit = options.limit;
  let rawItems = [];
  let validItems = [];
  let invalidItems = [];
  let upsertedCount = 0;

  try {
    logger.log?.(`[Harness] Starting crawler: ${crawler.name}`);
    rawItems = await crawler.fetchListings();

    if (limit && limit > 0) {
      rawItems = rawItems.slice(0, limit);
    }

    const minExpectedListings = typeof crawler.minExpectedListings === 'number'
      ? crawler.minExpectedListings
      : (typeof options.minExpectedListings === 'number' ? options.minExpectedListings : 1);

    if (rawItems.length < minExpectedListings) {
      const durationMs = Date.now() - startTime;
      logger.error?.(`[Harness] Crawler ${crawler.name} failed with ERR_ZERO_YIELD: returned ${rawItems.length} items (expected at least ${minExpectedListings})`);
      return createResultRecord({
        crawlerName: crawler.name,
        status: 'failed',
        errorCode: 'ERR_ZERO_YIELD',
        error: 'ERR_ZERO_YIELD',
        rawCount: rawItems.length,
        validCount: 0,
        invalidCount: 0,
        upsertedCount: 0,
        durationMs
      });
    }

    const validEntries = [];
    for (const item of rawItems) {
      try {
        const listingType = resolveListingType(item);
        if (listingType === 'venue') {
          continue;
        }
        if (listingType === 'activity') {
          const fallbackCentroid = item.fallbackCentroid || item.fallback_centroid || crawler.fallbackCentroid || options.fallbackCentroid || null;
          const resolution = await venueResolver.resolveActivity(item, { fallbackCentroid });
          if (resolution.status === 'out_of_region') {
            continue;
          }
          if (resolution.status === 'unresolved' || !resolution.activity) {
            invalidItems.push({ item, error: 'Missing valid coordinates: venue coordinates { lat, lng } are required' });
            continue;
          }
          validItems.push(resolution.activity);
          validEntries.push({ raw: item, listingType });
        } else {
          const sanitized = sanitizeListing(item);
          validItems.push(sanitized);
          validEntries.push({ raw: item, listingType });
        }
      } catch (err) {
        invalidItems.push({ item, error: err.message });
      }
    }

    if (validItems.length > 0) {
      const verifiedItems = options.skipUrlVerification
        ? validItems
        : await urlVerifier.verifyListings(validItems);

      const activityItems = [];
      const nonActivityItems = [];
      const canonicalEntitiesByActivityId = new Map();
      for (let idx = 0; idx < verifiedItems.length; idx++) {
        const verifiedItem = verifiedItems[idx];
        const entry = validEntries[idx];

        if (entry?.listingType === 'activity') {
          const entities = extractCanonicalEntities(verifiedItem, entry.raw);
          if (!hasExplicitOrganizerName(entry.raw)) {
            entities.organizer = null;
            verifiedItem.needs_review = true;
            verifiedItem.review_reason = 'unmatched_organizer';
          } else if (verifiedItem.review_reason === 'unmatched_organizer' && entities.organizer) {
            entities.organizer.needs_review = true;
            entities.organizer.review_reason = 'crawler_created';
          } else if (verifiedItem.review_reason === 'uncertain_organizer_match') {
            entities.organizer = null;
          }
          if (verifiedItem.id) {
            canonicalEntitiesByActivityId.set(verifiedItem.id, entities);
          }
          activityItems.push(verifiedItem);
        } else {
          const reconciled = reconcileListingWithCatalog(
            verifiedItem,
            { venuesCatalog, organizersCatalog },
            entry?.listingType || 'organizer'
          );
          nonActivityItems.push(reconciled);
        }
      }

      const commitResult = await committer.commit({
        activities: activityItems,
        nonActivityItems,
        canonicalEntitiesByActivityId
      });
      upsertedCount = commitResult.upserted;
    }

    const durationMs = Date.now() - startTime;
    const isSchemaDrift = rawItems.length > 0 && (invalidItems.length / rawItems.length) > MAX_INVALID_DROP_RATE;

    if (isSchemaDrift) {
      logger.error?.(`[Harness] Crawler ${crawler.name} breached anomaly gate ERR_SCHEMA_DRIFT: drop rate ${((invalidItems.length / rawItems.length) * 100).toFixed(1)}% exceeds ${(MAX_INVALID_DROP_RATE * 100).toFixed(0)}% threshold`);
      return createResultRecord({
        crawlerName: crawler.name,
        status: 'failed',
        errorCode: 'ERR_SCHEMA_DRIFT',
        error: 'ERR_SCHEMA_DRIFT',
        rawCount: rawItems.length,
        validCount: validItems.length,
        invalidCount: invalidItems.length,
        upsertedCount,
        durationMs
      });
    }

    logger.log?.(`[Harness] Finished ${crawler.name}: ${validItems.length} valid / ${rawItems.length} raw (${durationMs}ms)`);
    return createResultRecord({
      crawlerName: crawler.name,
      status: 'ok',
      errorCode: null,
      error: null,
      rawCount: rawItems.length,
      validCount: validItems.length,
      invalidCount: invalidItems.length,
      upsertedCount,
      durationMs
    });
  } catch (err) {
    const durationMs = Date.now() - startTime;
    logger.error?.(`[Harness] Crawler ${crawler.name} failed:`, err);

    return createResultRecord({
      crawlerName: crawler.name,
      status: 'failed',
      errorCode: err.code || 'ERR_EXECUTION_FAILED',
      error: err.message,
      rawCount: rawItems.length,
      validCount: validItems.length,
      invalidCount: invalidItems.length,
      upsertedCount,
      durationMs
    });
  }
}

/**
 * Executes crawlers with bounded worker concurrency while serializing crawlers
 * that share a non-empty `concurrencyGroup` (at most 1 active per group).
 */
async function runCrawlersWithGroupConcurrency({ crawlers, concurrency, runOne }) {
  const results = new Array(crawlers.length);
  if (crawlers.length === 0) return results;

  const pending = crawlers.map((crawler, index) => ({ index, crawler }));
  const activeGroups = new Set();
  const waiters = [];

  function notifyWaiters() {
    while (waiters.length > 0) {
      const resolveWaiter = waiters.shift();
      resolveWaiter();
    }
  }

  function waitForChange() {
    return new Promise(resolveWaiter => {
      waiters.push(resolveWaiter);
    });
  }

  const workerCount = Math.min(concurrency, crawlers.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (pending.length > 0) {
      const pickIdx = pending.findIndex(({ crawler }) => {
        const group = typeof crawler?.concurrencyGroup === 'string' ? crawler.concurrencyGroup.trim() : '';
        return !group || !activeGroups.has(group);
      });

      if (pickIdx === -1) {
        await waitForChange();
        continue;
      }

      const [{ index, crawler }] = pending.splice(pickIdx, 1);
      const group = typeof crawler?.concurrencyGroup === 'string' ? crawler.concurrencyGroup.trim() : '';
      if (group) {
        activeGroups.add(group);
      }

      try {
        results[index] = await runOne(crawler);
      } finally {
        if (group) {
          activeGroups.delete(group);
        }
        notifyWaiters();
      }
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Executes a suite of crawlers through the sanitization and ingestion pipeline.
 *
 * @param {object} params
 * @param {Array<object>} [params.crawlers] - Array of crawler instances
 * @param {object} params.adapter - Firestore adapter instance
 * @param {object} [params.options] - Runner configuration options
 * @param {string} [params.options.crawler='all'] - Filter to specific crawler name
 * @param {number} [params.options.limit] - Optional max listings per crawler
 * @param {number} [params.options.concurrency=DEFAULT_CRAWLER_CONCURRENCY] - Max concurrent crawlers
 * @param {object} [params.options.logger=console] - Logger interface
 * @returns {Promise<object>} Summary report of the crawl execution
 */
export async function runCrawlerHarness({ crawlers = [], adapter, options = {} }) {
  const targetCrawler = options.crawler || 'all';
  const logger = options.logger || console;
  const concurrency = resolveCrawlerConcurrency(options.concurrency);

  const urlVerifier = options.urlVerifier || createUrlVerifier({
    adapter,
    ...options.urlVerifierOptions
  });

  const normalizedTarget = targetCrawler.toLowerCase();
  const activeCrawlers = normalizedTarget === 'all'
    ? crawlers
    : normalizedTarget === 'local-councils'
      ? crawlers.filter(c => typeof c.group === 'string' && c.group.toLowerCase() === 'councils' && Boolean(c.localOnly))
      : crawlers.filter(c =>
          c.name.toLowerCase() === normalizedTarget ||
          (typeof c.group === 'string' && c.group.toLowerCase() === normalizedTarget)
        );

  const venuesCatalog = Array.isArray(options.existingVenues)
    ? options.existingVenues
    : (typeof adapter?.scanVenues === 'function' ? await adapter.scanVenues() : []);
  const organizersCatalog = Array.isArray(options.existingOrganizers)
    ? options.existingOrganizers
    : (typeof adapter?.scanOrganizers === 'function' ? await adapter.scanOrganizers() : []);
  const activitiesCatalog = Array.isArray(options.existingActivities)
    ? options.existingActivities.map(a => ({ ...a }))
    : (typeof adapter?.scanActivities === 'function' ? await adapter.scanActivities() : []);
  const venueResolver = createVenueResolver({
    venuesCatalog,
    organizersCatalog,
    placesVenueLookup: options.placesVenueLookup || null
  });
  const committer = createActivityIngestionCommitter({
    activitiesCatalog,
    adapter,
    venueResolver,
    geminiClient: options.geminiClient || null,
    decisionClient: options.decisionClient || null,
    noLlm: Boolean(options.noLlm),
    logger
  });
  let results = new Array(activeCrawlers.length);

  const retryFailedPasses = typeof options.retryFailedPasses === 'number' && options.retryFailedPasses >= 0
    ? Math.floor(options.retryFailedPasses)
    : DEFAULT_RETRY_FAILED_PASSES;
  const retryFailedDelayMs = typeof options.retryFailedDelayMs === 'number' && options.retryFailedDelayMs >= 0
    ? options.retryFailedDelayMs
    : DEFAULT_RETRY_FAILED_DELAY_MS;
  const delayFn = options.delayFn || sleepMs;

  if (activeCrawlers.length > 0) {
    const runSingleCrawler = (crawler) => executeCrawler({
      crawler,
      urlVerifier,
      venueResolver,
      venuesCatalog,
      organizersCatalog,
      committer,
      options,
      logger
    });

    try {
      results = await runCrawlersWithGroupConcurrency({
        crawlers: activeCrawlers,
        concurrency,
        runOne: runSingleCrawler
      });

      for (let pass = 1; pass <= retryFailedPasses; pass++) {
        const failedIndices = [];
        for (let i = 0; i < results.length; i++) {
          const res = results[i];
          if (res?.status === 'failed' && !NON_RETRYABLE_ERROR_CODES.has(res.errorCode)) {
            failedIndices.push(i);
          }
        }
        if (failedIndices.length === 0) break;

        const failedNames = failedIndices.map(i => activeCrawlers[i].name).join(', ');
        logger.log?.(`[Harness] Retrying ${failedIndices.length} failed crawler(s) in-process after ${retryFailedDelayMs}ms cooldown (pass ${pass}/${retryFailedPasses}): ${failedNames}`);
        if (retryFailedDelayMs > 0) {
          await delayFn(retryFailedDelayMs);
        }

        for (const idx of failedIndices) {
          const prevAttempts = results[idx]?.attempts ?? 1;
          const retryResult = await runSingleCrawler(activeCrawlers[idx]);
          results[idx] = {
            ...retryResult,
            attempts: prevAttempts + 1
          };
        }
      }

      await committer.flush();
    } finally {
      await options.placesVenueLookup?.flushCache?.();
    }
  }

  let totalRaw = 0;
  let totalValid = 0;
  let totalInvalid = 0;
  let totalUpserted = 0;
  let successfulCrawlers = 0;
  let failedCrawlers = 0;

  for (const res of results) {
    totalRaw += res.rawCount;
    totalValid += res.validCount;
    totalInvalid += res.invalidCount;
    totalUpserted += res.upsertedCount;
    if (res.status === 'ok') {
      successfulCrawlers += 1;
    } else {
      failedCrawlers += 1;
    }
  }

  const summary = {
    totalCrawlers: activeCrawlers.length,
    successfulCrawlers,
    failedCrawlers,
    totalRaw,
    totalValid,
    totalInvalid,
    totalUpserted,
    llmDuplicateReview: committer.getStats().llmDuplicateReview,
    results
  };

  const stepSummaryFile = options.stepSummaryFile !== undefined
    ? options.stepSummaryFile
    : process.env.GITHUB_STEP_SUMMARY;

  if (stepSummaryFile) {
    writeStepSummary(summary, stepSummaryFile);
  }

  return summary;
}

const DEFAULT_CRAWLER_FACTORIES = [
  createStirlingCrawler,
  createVincentCrawler,
  createWannerooCrawler,
  createGosnellsCrawler,
  createCambridgeCrawler,
  createVictoriaParkCrawler,
  createRockinghamCrawler,
  createBassendeanCrawler,
  createNedlandsCrawler,
  createFremantleCrawler,
  createJoondalupCrawler,
  createSwanCrawler,
  createDlgscCrawler,
  createVolleyballWaCrawler,
  createMeetupCrawler,
  createVisitPerthCrawler,
  createCockburnCrawler,
  createEventbriteCrawler,
  createHumanitixCrawler
];

/**
 * Returns default registered crawlers for production execution.
 * Local-only crawlers (`crawler.localOnly === true`) are excluded unless
 * `includeLocal` or their per-crawler opt-in flag is enabled.
 *
 * @param {object} [options]
 * @param {boolean} [options.includeLocal=false]
 * @param {boolean} [options.includeEventbrite=false]
 * @param {boolean} [options.includeHumanitix=false]
 * @param {boolean} [options.includeVisitPerth=false]
 * @param {boolean} [options.includeCockburn=false]
 * @param {boolean} [options.includeFremantle=false]
 * @param {boolean} [options.includeDlgsc=false]
 * @returns {Array<object>}
 */
export function getDefaultCrawlers(options = {}) {
  const includeLocal = Boolean(options.includeLocal);
  const optInByName = {
    visit_perth: Boolean(options.includeVisitPerth),
    cockburn: Boolean(options.includeCockburn),
    fremantle: Boolean(options.includeFremantle),
    dlgsc: Boolean(options.includeDlgsc),
    eventbrite: Boolean(options.includeEventbrite),
    humanitix: Boolean(options.includeHumanitix)
  };

  return DEFAULT_CRAWLER_FACTORIES
    .map(factory => factory())
    .filter(crawler => !crawler.localOnly || includeLocal || Boolean(optInByName[crawler.name]));
}

/**
 * CLI Entry point
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {Promise<object>} Summary report
 */
/**
 * Persists deduplicated drip-sync listings via the crawler harness, or skips the
 * Firestore read/upsert batch when no live fetches succeeded and refresh is off.
 *
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function runDripSyncPersistence({
  crawlerName,
  logPrefix,
  listings,
  adapter,
  stats,
  refresh = false,
  dryRun = false,
  skipUrlVerification = true,
  geminiClient = null,
  decisionClient = null,
  placesVenueLookup = null,
  noLlm = false,
  logger = console
}) {
  const shouldSkipUpsert = (stats.successfulFetches ?? stats.liveFetches ?? 0) === 0 && !refresh;
  const reasonSuffix = stats.stoppedReason ? `, stoppedReason=${stats.stoppedReason}` : '';

  if (shouldSkipUpsert) {
    logger?.log?.(
      `${logPrefix} CacheHits=${stats.cacheHits}, LiveFetches=${stats.liveFetches}, Deduplicated=${listings.length}, Upserted=0, SkippedUpsert=true (0 successful live fetches and no cache changes; dryRun=${dryRun}${reasonSuffix})`
    );
    return {
      ...stats,
      deduplicated: listings.length,
      valid: 0,
      invalid: 0,
      upserted: 0,
      skippedUpsert: true,
      dryRun
    };
  }

  const harnessSummary = await runCrawlerHarness({
    crawlers: [{
      name: crawlerName,
      minExpectedListings: 0,
      async fetchListings() {
        return listings;
      }
    }],
    adapter,
    options: {
      crawler: crawlerName,
      minExpectedListings: 0,
      skipUrlVerification,
      geminiClient,
      decisionClient,
      placesVenueLookup,
      noLlm,
      logger
    }
  });

  logger?.log?.(
    `${logPrefix} CacheHits=${stats.cacheHits}, LiveFetches=${stats.liveFetches}, Deduplicated=${listings.length}, Valid=${harnessSummary.totalValid}, Upserted=${harnessSummary.totalUpserted}, RateLimited=${stats.rateLimitedResponses}, CircuitBreaker=${stats.circuitBreakerTripped} (dryRun=${dryRun}${reasonSuffix})`
  );

  return {
    ...stats,
    deduplicated: listings.length,
    valid: harnessSummary.totalValid,
    invalid: harnessSummary.totalInvalid,
    upserted: harnessSummary.totalUpserted,
    skippedUpsert: false,
    dryRun
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const isDryRunArg = args.includes('--dry-run');

  const { summary, logger } = await withCliRuntime(
    {
      logFile: 'crawler-runner.log',
      argv: args,
      env,
      options,
      defaultDryRun: false,
      needsFirestore: !isDryRunArg,
      needsGemini: true
    },
    async ({ logger: rtLogger, firestoreEnv, adapter: runtimeAdapter, effectiveDryRun: runtimeDryRun, geminiClient, decisionClient }) => {
      const targetCrawler = getCliFlagValue(args, 'crawler') || 'all';
      const targetProject = getCliFlagValue(args, 'project') || (env.FIREBASE_PROJECT_ID || 'myplaydex');
      const rawMinExpected = getCliFlagValue(args, 'min-expected') ?? getCliFlagValue(args, 'min-expected-listings');
      const minExpectedListings = rawMinExpected !== undefined ? parseInt(rawMinExpected, 10) : undefined;
      const noLlm = args.includes('--no-llm');
      const retryFailedPasses = args.includes('--no-retry-failed') ? 0 : options.retryFailedPasses;
      const rawConcurrency = getCliFlagValue(args, 'concurrency') ?? (env.CRAWLER_CONCURRENCY ?? options.concurrency);
      const concurrency = resolveCrawlerConcurrency(rawConcurrency);

      rtLogger.log?.(`[Crawler Harness] Initializing run (crawler: ${targetCrawler}, dry-run: ${isDryRunArg}, project: ${targetProject}, concurrency: ${concurrency})`);

      const effectiveDryRun = isDryRunArg || runtimeDryRun;
      const adapter = runtimeAdapter || createFirestoreAdapter({ db: null, dryRun: true });

      if (effectiveDryRun) {
        rtLogger.log?.('[Crawler Harness] Running in DRY-RUN mode (no Firestore writes will be committed).');
      } else {
        rtLogger.log?.(`[Crawler Harness] Connected to Firestore project: ${firestoreEnv?.projectId || targetProject}`);
      }

      const normalizedTarget = targetCrawler.toLowerCase();
      const includeLocal = normalizedTarget === 'local-councils' || args.includes('--include-local');
      const includeEventbrite = includeLocal || normalizedTarget === 'eventbrite' || args.includes('--include-eventbrite');
      const includeVisitPerth = includeLocal || normalizedTarget === 'visit_perth' || args.includes('--include-visit-perth');
      const includeCockburn = includeLocal || normalizedTarget === 'cockburn' || args.includes('--include-cockburn');
      const includeFremantle = includeLocal || normalizedTarget === 'fremantle' || args.includes('--include-fremantle');
      const includeDlgsc = includeLocal || normalizedTarget === 'dlgsc' || args.includes('--include-dlgsc');
      const crawlers = options.crawlers || getDefaultCrawlers({
        includeLocal,
        includeEventbrite,
        includeVisitPerth,
        includeCockburn,
        includeFremantle,
        includeDlgsc
      });

      const placesVenueLookup = options.placesVenueLookup !== undefined
        ? options.placesVenueLookup
        : createPlacesVenueLookupFromEnv(env, { logger: rtLogger });

      const runSummary = await runCrawlerHarness({
        crawlers,
        adapter,
        options: {
          crawler: targetCrawler,
          minExpectedListings,
          concurrency,
          geminiClient,
          decisionClient,
          placesVenueLookup,
          noLlm,
          retryFailedPasses,
          retryFailedDelayMs: options.retryFailedDelayMs,
          delayFn: options.delayFn,
          logger: rtLogger
        }
      });

      rtLogger.log?.('\n--- Ingestion Summary Report ---');
      rtLogger.log?.(`Total Crawlers: ${runSummary.totalCrawlers}`);
      rtLogger.log?.(`Successful:     ${runSummary.successfulCrawlers}`);
      rtLogger.log?.(`Failed:         ${runSummary.failedCrawlers}`);
      rtLogger.log?.(`Raw Records:    ${runSummary.totalRaw}`);
      rtLogger.log?.(`Valid Records:  ${runSummary.totalValid}`);
      rtLogger.log?.(`Invalid Dropped:${runSummary.totalInvalid}`);
      rtLogger.log?.(`Total Upserted: ${runSummary.totalUpserted}`);
      rtLogger.log?.('--------------------------------\n');

      return { summary: runSummary, logger: rtLogger };
    }
  );

  if (summary.failedCrawlers > 0) {
    logger.error?.(`[Crawler Harness] Encountered ${summary.failedCrawlers} crawler failure(s).`);
    if (options.exitOnFailure !== false) {
      process.exit(1);
    }
  }

  return summary;
}

// Auto-run if executed as main CLI script
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger('crawler-runner.log', process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Crawler Harness Fatal Error]', err);
    process.exit(1);
  });
}
