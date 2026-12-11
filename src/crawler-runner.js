/**
 * Crawler Harness Runner
 * Discovers crawlers, executes them with error isolation, sanitizes extracted listings,
 * and writes idempotent batches to Cloud Firestore.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeListing, resolveListingType, extractCanonicalEntities, hasExplicitOrganizerName } from './sanitizer.js';
import { reconcileListingWithCatalog } from './entity-matcher.js';
import { applyVenueResolution, resolveActivityVenueAndCoordinates } from './venue-resolver.js';
import { deduplicateActivities } from './activity-deduplicator.js';
import { reviewIngestionBorderlineDuplicates } from './duplicate-activity-reviewer.js';
import { createGeminiFlashClientFromEnv } from './gemini-flash-client.js';
import { createFirestoreAdapter, initFirestoreFromEnv } from './firestore-adapter.js';
import { createUrlVerifier } from './url-verifier.js';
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
import { loadDotEnv } from './places-sync.js';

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
  durationMs = 0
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
    durationMs
  };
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
 * @param {object} [params.options.logger=console] - Logger interface
 * @returns {Promise<object>} Summary report of the crawl execution
 */
export async function runCrawlerHarness({ crawlers = [], adapter, options = {} }) {
  const targetCrawler = options.crawler || 'all';
  const limit = options.limit;
  const logger = options.logger || console;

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
  let activitiesCatalog = Array.isArray(options.existingActivities)
    ? options.existingActivities.map(a => ({ ...a }))
    : (typeof adapter?.scanActivities === 'function' ? await adapter.scanActivities() : []);
  const persistedActivityIds = new Set(activitiesCatalog.filter(a => a?.id).map(a => a.id));

  const results = [];
  let totalRaw = 0;
  let totalValid = 0;
  let totalInvalid = 0;
  let totalUpserted = 0;
  let successfulCrawlers = 0;
  let failedCrawlers = 0;
  const llmDuplicateReview = {
    candidates: 0,
    evaluated: 0,
    merged: 0,
    markedDistinct: 0,
    flaggedForAdmin: 0,
    failedBatches: 0
  };

  for (const crawler of activeCrawlers) {
    const startTime = Date.now();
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

      totalRaw += rawItems.length;

      const minExpectedListings = typeof crawler.minExpectedListings === 'number'
        ? crawler.minExpectedListings
        : (typeof options.minExpectedListings === 'number' ? options.minExpectedListings : 1);

      if (rawItems.length < minExpectedListings) {
        const durationMs = Date.now() - startTime;
        failedCrawlers += 1;
        results.push(createResultRecord({
          crawlerName: crawler.name,
          status: 'failed',
          errorCode: 'ERR_ZERO_YIELD',
          error: 'ERR_ZERO_YIELD',
          rawCount: rawItems.length,
          validCount: 0,
          invalidCount: 0,
          upsertedCount: 0,
          durationMs
        }));
        logger.error?.(`[Harness] Crawler ${crawler.name} failed with ERR_ZERO_YIELD: returned ${rawItems.length} items (expected at least ${minExpectedListings})`);
        continue;
      }

      const validEntries = [];
      for (const item of rawItems) {
        try {
          const listingType = resolveListingType(item);
          if (listingType === 'venue') {
            continue;
          }
          let resolvedVenue = null;
          let itemForSanitization = item;
          if (listingType === 'activity') {
            resolvedVenue = resolveActivityVenueAndCoordinates(item, {
              venuesCatalog,
              organizersCatalog,
              fallbackCentroid: item.fallbackCentroid || item.fallback_centroid || crawler.fallbackCentroid || options.fallbackCentroid || null
            });
            if (resolvedVenue.outOfArea && resolvedVenue.outOfRegionReason === 'explicit_out_of_region') {
              continue;
            }
            if (!resolvedVenue.outOfArea) {
              itemForSanitization = {
                ...item,
                coordinates: resolvedVenue.coordinates,
                geohash: resolvedVenue.geohash,
                ...(resolvedVenue.venueOverride ? { venue_name: resolvedVenue.venueOverride.name } : {})
              };
            }
          }
          const sanitized = sanitizeListing(itemForSanitization);
          validItems.push(sanitized);
          validEntries.push({ raw: item, listingType, resolvedVenue, sanitizedVenue: sanitized.venue });
        } catch (err) {
          invalidItems.push({ item, error: err.message });
        }
      }

      totalValid += validItems.length;
      totalInvalid += invalidItems.length;

      if (validItems.length > 0) {
        const verifiedItems = options.skipUrlVerification
          ? validItems
          : await urlVerifier.verifyListings(validItems);

        const reconciledItems = [];
        for (let idx = 0; idx < verifiedItems.length; idx++) {
          const verifiedItem = verifiedItems[idx];
          const entry = validEntries[idx];
          const reconciled = reconcileListingWithCatalog(
            verifiedItem,
            { venuesCatalog, organizersCatalog },
            entry?.listingType || 'activity'
          );

          if (entry?.listingType === 'activity') {
            applyVenueResolution(reconciled, entry.resolvedVenue, entry.sanitizedVenue);
            const entities = extractCanonicalEntities(reconciled, entry.raw);
            if (!hasExplicitOrganizerName(entry.raw)) {
              entities.organizer = null;
              reconciled.needs_review = true;
              reconciled.review_reason = 'unmatched_organizer';
            } else if (reconciled.review_reason === 'unmatched_organizer' && entities.organizer) {
              entities.organizer.needs_review = true;
              entities.organizer.review_reason = 'crawler_created';
            } else if (reconciled.review_reason === 'uncertain_organizer_match') {
              entities.organizer = null;
            }
            Object.defineProperty(reconciled, '_canonicalEntities', {
              value: entities,
              enumerable: false,
              configurable: true,
              writable: true
            });
          }

          reconciledItems.push(reconciled);
        }

        const activityItems = [];
        const nonActivityItems = [];
        for (const item of reconciledItems) {
          if (resolveListingType(item) === 'activity') {
            activityItems.push(item);
          } else {
            nonActivityItems.push(item);
          }
        }

        let itemsToPersist = nonActivityItems;
        let reviewedActivitiesToUpsert = [];
        let llmDeleteIds = [];
        if (activityItems.length > 0) {
          const dedupResult = deduplicateActivities(activityItems, activitiesCatalog);
          const reviewed = await reviewIngestionBorderlineDuplicates({
            activitiesToUpsert: dedupResult.activitiesToUpsert,
            catalog: dedupResult.catalog,
            existingIds: persistedActivityIds,
            geminiClient: options.geminiClient || null,
            noLlm: Boolean(options.noLlm),
            logger
          });
          activitiesCatalog = reviewed.catalog;
          reviewedActivitiesToUpsert = reviewed.activitiesToUpsert;
          llmDeleteIds = reviewed.activityIdsToDelete;
          itemsToPersist = [...reviewedActivitiesToUpsert, ...nonActivityItems];

          const reviewStats = reviewed.llmReview?.stats || {};
          llmDuplicateReview.candidates += reviewStats.candidates ?? 0;
          llmDuplicateReview.evaluated += reviewStats.evaluated ?? 0;
          llmDuplicateReview.merged += reviewStats.merged ?? 0;
          llmDuplicateReview.markedDistinct += reviewStats.markedDistinct ?? 0;
          llmDuplicateReview.flaggedForAdmin += reviewStats.flaggedForAdmin ?? 0;
          llmDuplicateReview.failedBatches += reviewStats.failedBatches ?? 0;
        }

        const writeResult = typeof adapter.batchUpsertListings === 'function'
          ? await adapter.batchUpsertListings(itemsToPersist)
          : await adapter.batchUpsertActivities(itemsToPersist);
        for (const act of reviewedActivitiesToUpsert) {
          if (act?.id) persistedActivityIds.add(act.id);
        }
        if (llmDeleteIds.length > 0 && typeof adapter.batchApplyActivityDeduplication === 'function') {
          await adapter.batchApplyActivityDeduplication({ updates: [], deleteIds: llmDeleteIds });
          for (const delId of llmDeleteIds) {
            persistedActivityIds.delete(delId);
          }
        }
        upsertedCount = writeResult.upserted;
        totalUpserted += upsertedCount;
      }

      const durationMs = Date.now() - startTime;
      const isSchemaDrift = rawItems.length > 0 && (invalidItems.length / rawItems.length) > MAX_INVALID_DROP_RATE;

      if (isSchemaDrift) {
        failedCrawlers += 1;
        results.push(createResultRecord({
          crawlerName: crawler.name,
          status: 'failed',
          errorCode: 'ERR_SCHEMA_DRIFT',
          error: 'ERR_SCHEMA_DRIFT',
          rawCount: rawItems.length,
          validCount: validItems.length,
          invalidCount: invalidItems.length,
          upsertedCount,
          durationMs
        }));
        logger.error?.(`[Harness] Crawler ${crawler.name} breached anomaly gate ERR_SCHEMA_DRIFT: drop rate ${((invalidItems.length / rawItems.length) * 100).toFixed(1)}% exceeds ${(MAX_INVALID_DROP_RATE * 100).toFixed(0)}% threshold`);
      } else {
        successfulCrawlers += 1;
        results.push(createResultRecord({
          crawlerName: crawler.name,
          status: 'ok',
          errorCode: null,
          error: null,
          rawCount: rawItems.length,
          validCount: validItems.length,
          invalidCount: invalidItems.length,
          upsertedCount,
          durationMs
        }));
        logger.log?.(`[Harness] Finished ${crawler.name}: ${validItems.length} valid / ${rawItems.length} raw (${durationMs}ms)`);
      }
    } catch (err) {
      const durationMs = Date.now() - startTime;
      failedCrawlers += 1;
      logger.error?.(`[Harness] Crawler ${crawler.name} failed:`, err);

      results.push(createResultRecord({
        crawlerName: crawler.name,
        status: 'failed',
        errorCode: err.code || 'ERR_EXECUTION_FAILED',
        error: err.message,
        rawCount: rawItems.length,
        validCount: validItems.length,
        invalidCount: invalidItems.length,
        upsertedCount,
        durationMs
      }));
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
    llmDuplicateReview,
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
  if (env === process.env || options.envFilePath) {
    await loadDotEnv(options.envFilePath, env);
  }

  const args = argv;
  const logger = resolveCliLogger('crawler-runner.log', argv, options, env);
  const isDryRunArg = args.includes('--dry-run');
  const crawlerArgMatch = args.find(a => a.startsWith('--crawler='));
  const targetCrawler = crawlerArgMatch ? crawlerArgMatch.split('=')[1] : 'all';
  const projectArgMatch = args.find(a => a.startsWith('--project='));
  const targetProject = projectArgMatch ? projectArgMatch.split('=')[1] : (env.FIREBASE_PROJECT_ID || 'myplaydex');
  const minExpectedArgMatch = args.find(a => a.startsWith('--min-expected=') || a.startsWith('--min-expected-listings='));
  const minExpectedListings = minExpectedArgMatch ? parseInt(minExpectedArgMatch.split('=')[1], 10) : undefined;
  const useAdc = args.includes('--use-adc') || Boolean(env.FIREBASE_USE_ADC);
  const noLlm = args.includes('--no-llm');

  logger.log?.(`[Crawler Harness] Initializing run (crawler: ${targetCrawler}, dry-run: ${isDryRunArg}, project: ${targetProject})`);

  // Initialize Firestore from environment credentials (enforce key if live run and not using ADC)
  const firestoreEnv = options.firestoreEnv || (isDryRunArg
    ? { db: null, dryRun: true, projectId: targetProject }
    : await initFirestoreFromEnv(env, {
        requireCredentials: !isDryRunArg && !useAdc,
        useAdc,
        projectId: targetProject
      }));
  const effectiveDryRun = isDryRunArg || firestoreEnv.dryRun;

  const adapter = options.adapter || createFirestoreAdapter({
    db: firestoreEnv.db,
    dryRun: effectiveDryRun
  });

  if (effectiveDryRun) {
    logger.log?.('[Crawler Harness] Running in DRY-RUN mode (no Firestore writes will be committed).');
  } else {
    logger.log?.(`[Crawler Harness] Connected to Firestore project: ${firestoreEnv.projectId}`);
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

  const geminiClient = options.geminiClient !== undefined
    ? options.geminiClient
    : (noLlm ? null : createGeminiFlashClientFromEnv(env, { logger }));

  const summary = await runCrawlerHarness({
    crawlers,
    adapter,
    options: {
      crawler: targetCrawler,
      minExpectedListings,
      geminiClient,
      noLlm,
      logger
    }
  });

  logger.log?.('\n--- Ingestion Summary Report ---');
  logger.log?.(`Total Crawlers: ${summary.totalCrawlers}`);
  logger.log?.(`Successful:     ${summary.successfulCrawlers}`);
  logger.log?.(`Failed:         ${summary.failedCrawlers}`);
  logger.log?.(`Raw Records:    ${summary.totalRaw}`);
  logger.log?.(`Valid Records:  ${summary.totalValid}`);
  logger.log?.(`Invalid Dropped:${summary.totalInvalid}`);
  logger.log?.(`Total Upserted: ${summary.totalUpserted}`);
  logger.log?.('--------------------------------\n');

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
