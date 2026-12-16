/**
 * Audit & Cleanup CLI for existing `unmatched_venue` Activities in Firestore (Issue #119).
 * Scans all `/activities` flagged with `review_reason == "unmatched_venue"` across all
 * ingestion sources, evaluates them using the structured regional WA / non-WA check and
 * Google Places `out_of_region` lookup, reports every confirmed out-of-Region Activity,
 * and deletes only confirmed out-of-Region records when run with `--apply`.
 */

import { pathToFileURL } from 'node:url';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { createPlacesVenueLookupFromEnv } from './places-venue-lookup.js';
import { detectOutOfRegionLocation } from './venue-resolver.js';
import { reconcileDanglingDuplicateReferences } from './activity-deduplicator.js';

export const DEFAULT_AUDIT_MAX_LOOKUPS = 2000;

/**
 * Parses CLI arguments for the unmatched-venue audit runner.
 * Defaults to dry-run unless `--apply` is explicitly supplied without `--dry-run`.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @returns {{ apply: boolean, dryRun: boolean, useAdc: boolean, project: string, maxLookups: number, source: string | null }}
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  const dryRun = !apply;
  const useAdc = argv.includes('--use-adc') || Boolean(env.FIREBASE_USE_ADC);

  const projectArg = argv.find(a => a.startsWith('--project='));
  const project = projectArg ? projectArg.slice('--project='.length).trim() : (env.FIREBASE_PROJECT_ID || 'myplaydex');

  const maxLookupsArg = argv.find(a => a.startsWith('--max-lookups='));
  const parsedMax = maxLookupsArg ? Number.parseInt(maxLookupsArg.slice('--max-lookups='.length), 10) : NaN;
  const maxLookups = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_AUDIT_MAX_LOOKUPS;

  const sourceArg = argv.find(a => a.startsWith('--source='));
  const source = sourceArg ? sourceArg.slice('--source='.length).trim() || null : null;

  return {
    apply,
    dryRun,
    useAdc,
    project,
    maxLookups,
    source
  };
}

/**
 * Evaluates all `unmatched_venue` Activities in the provided list using:
 * 1. Structured regional WA / non-WA location check (`detectOutOfRegionLocation`)
 * 2. Google Places `out_of_region` lookup (`placesVenueLookup.lookupVenue`)
 *
 * Only confirmed `out_of_region` Activities are flagged for removal; genuine Greater Perth
 * or unconfirmed `unmatched_venue` Activities are retained.
 *
 * @param {object} params
 * @param {Array<object>} [params.activities=[]]
 * @param {Array<object>} [params.venuesCatalog=[]]
 * @param {{ lookupVenue: Function, getStats?: Function } | null} [params.placesVenueLookup=null]
 * @param {string | null} [params.source=null]
 * @returns {Promise<{ scannedCount: number, unmatchedVenueCount: number, confirmedOutOfRegion: Array<object>, retainedCount: number, placesStats: object | null }>}
 */
function extractActivityLocationFields(activity) {
  return {
    venueName: String(activity.venue?.name || activity.venue_name || '').trim(),
    address: String(activity.venue?.address || activity.address || '').trim(),
    suburb: String(activity.suburb || '').trim()
  };
}

function buildConfirmedCandidate(activity, locationFields, reason, matchedLocation) {
  return {
    id: activity.id,
    title: activity.title || '',
    source: activity.source || 'unknown',
    venueName: locationFields.venueName,
    address: locationFields.address,
    suburb: locationFields.suburb,
    reason,
    matchedLocation
  };
}

export async function auditUnmatchedVenueActivities({
  activities = [],
  venuesCatalog = [],
  placesVenueLookup = null,
  source = null
} = {}) {
  const allActivities = Array.isArray(activities) ? activities : [];
  const candidates = allActivities.filter(act =>
    act &&
    act.review_reason === 'unmatched_venue' &&
    (!source || act.source === source)
  );

  const confirmedOutOfRegion = [];

  for (const activity of candidates) {
    const locationFields = extractActivityLocationFields(activity);

    const structuredCheck = detectOutOfRegionLocation(activity);
    if (structuredCheck.outOfRegion) {
      confirmedOutOfRegion.push(
        buildConfirmedCandidate(activity, locationFields, structuredCheck.reason, structuredCheck.matchedLocation)
      );
      continue;
    }

    if (locationFields.venueName && placesVenueLookup?.lookupVenue) {
      const lookupResult = await placesVenueLookup.lookupVenue({
        venueName: locationFields.venueName,
        address: locationFields.address,
        suburb: locationFields.suburb,
        title: activity.title || '',
        venuesCatalog
      });

      if (lookupResult?.status === 'out_of_region') {
        confirmedOutOfRegion.push(
          buildConfirmedCandidate(activity, locationFields, 'places_out_of_region', locationFields.venueName)
        );
      }
    }
  }

  return {
    scannedCount: allActivities.length,
    unmatchedVenueCount: candidates.length,
    confirmedOutOfRegion,
    retainedCount: candidates.length - confirmedOutOfRegion.length,
    placesStats: placesVenueLookup?.getStats ? placesVenueLookup.getStats() : null
  };
}

/**
 * Formats a human-readable audit & cleanup report for console output.
 *
 * @param {object} [summary={}]
 * @returns {string}
 */
export function formatAuditReport(summary = {}) {
  const mode = summary.dryRun ? 'DRY-RUN' : 'APPLY';
  const confirmed = Array.isArray(summary.confirmedOutOfRegion) ? summary.confirmedOutOfRegion : [];
  const deleteResult = summary.deleteResult || {};

  const lines = [
    `\n--- Unmatched-Venue Out-of-Region Audit (${mode}) ---`,
    `Scanned Activities:              ${summary.scannedCount ?? 0}`,
    `Unmatched-Venue Activities:      ${summary.unmatchedVenueCount ?? 0}`,
    `Confirmed Out-of-Region:         ${confirmed.length}`,
    `Retained Unmatched-Venue:        ${summary.retainedCount ?? 0}`,
    `${summary.dryRun ? 'Activities to Delete:           ' : 'Activities Deleted:             '} ${summary.dryRun ? confirmed.length : (deleteResult.deleted ?? 0)}`
  ];

  if (!summary.dryRun && (deleteResult.failed ?? 0) > 0) {
    lines.push(`Failed Deletions:                ${deleteResult.failed}`);
  }

  if (summary.placesStats) {
    const placesStats = summary.placesStats;
    lines.push(
      `Places Lookups (API / Cache):    ${placesStats.apiCalls ?? 0} / ${placesStats.cacheHits ?? 0} (budget exhausted: ${placesStats.budgetExhausted ?? 0}, errors: ${placesStats.errors ?? 0})`
    );
  }

  if (confirmed.length > 0) {
    lines.push('', 'Confirmed Out-of-Region Activities:');
    for (const item of confirmed) {
      const venuePart = item.venueName ? ` | venue: "${item.venueName}"` : '';
      lines.push(
        `- ${item.id} [${item.source}] "${item.title}"${venuePart} | reason: ${item.reason} (${item.matchedLocation})`
      );
    }
  } else {
    lines.push('', 'No confirmed out-of-Region unmatched_venue Activities found.');
  }

  return lines.join('\n');
}

/**
 * Runs the end-to-end audit and optional deletion against a Firestore adapter.
 *
 * @param {object} params
 * @param {object} params.adapter
 * @param {object | null} [params.placesVenueLookup=null]
 * @param {boolean} [params.dryRun=true]
 * @param {string | null} [params.source=null]
 * @param {object} [params.logger=console]
 * @returns {Promise<object>}
 */
export async function runUnmatchedVenueAudit({
  adapter,
  placesVenueLookup = null,
  dryRun = true,
  source = null,
  logger = console
} = {}) {
  const [activities, venuesCatalog] = await Promise.all([
    adapter.scanActivities(),
    typeof adapter.scanVenues === 'function' ? adapter.scanVenues() : Promise.resolve([])
  ]);

  const auditResult = await auditUnmatchedVenueActivities({
    activities,
    venuesCatalog,
    placesVenueLookup,
    source
  });

  if (typeof placesVenueLookup?.flushCache === 'function') {
    await placesVenueLookup.flushCache();
  }

  let deleteResult = {
    total: auditResult.confirmedOutOfRegion.length,
    deleted: 0,
    failed: 0,
    batches: 0,
    errors: [],
    dryRun
  };

  if (!dryRun && auditResult.confirmedOutOfRegion.length > 0) {
    const ids = auditResult.confirmedOutOfRegion.map(item => item.id);
    const reconciled = reconcileDanglingDuplicateReferences({
      catalog: activities,
      deletedIds: new Set(ids)
    });
    if (typeof adapter.batchApplyActivityDeduplication === 'function') {
      const applied = await adapter.batchApplyActivityDeduplication({
        updates: reconciled.updatedActivities,
        deleteIds: ids
      });
      deleteResult = {
        total: ids.length,
        deleted: applied.deleted,
        failed: applied.failed,
        batches: applied.batches,
        errors: applied.errors,
        dryRun: applied.dryRun
      };
    } else {
      deleteResult = await adapter.batchDeleteActivities(ids);
    }
    logger?.log?.(`[Unmatched Venue Audit] Deleted ${deleteResult.deleted}/${deleteResult.total} confirmed out-of-Region Activities.`);
  }

  return {
    dryRun,
    ...auditResult,
    deleteResult
  };
}

/**
 * CLI entrypoint for the unmatched-venue out-of-Region audit & cleanup script.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    {
      logFile: 'unmatched-venue-audit.log',
      argv,
      env,
      options: {
        ...options,
        ...(options.logger === undefined ? { logger: console } : {})
      },
      needsFirestore: true,
      needsGemini: false
    },
    async ({ logger, firestoreEnv, adapter, effectiveDryRun }) => {
      const parsedArgs = parseCliArgs(argv, env);

      if (firestoreEnv && !firestoreEnv.db) {
        logger.warn?.('[Unmatched Venue Audit] Firestore credentials are not configured; 0 Activities will be scanned.');
      } else if (effectiveDryRun) {
        logger.log?.('[Unmatched Venue Audit] Running in DRY-RUN mode (no Firestore records will be deleted).');
      } else {
        logger.log?.(`[Unmatched Venue Audit] Connected to Firestore project: ${firestoreEnv?.projectId || parsedArgs.project} (APPLY mode).`);
      }

      const placesVenueLookup = options.placesVenueLookup !== undefined
        ? options.placesVenueLookup
        : createPlacesVenueLookupFromEnv(env, {
            maxLookupsPerRun: parsedArgs.maxLookups,
            logger
          });

      if (!placesVenueLookup) {
        logger.warn?.('[Unmatched Venue Audit] GOOGLE_PLACES_API_KEY is unset; only structured regional WA checks will run.');
      }

      const summary = await runUnmatchedVenueAudit({
        adapter,
        placesVenueLookup,
        dryRun: effectiveDryRun,
        source: parsedArgs.source,
        logger
      });

      logger.log?.(formatAuditReport(summary));

      if ((summary.deleteResult?.failed ?? 0) > 0) {
        const firstError = summary.deleteResult.errors?.[0];
        throw new Error(
          `Audit cleanup failed with ${summary.deleteResult.failed} failed Firestore deletions` +
          (firstError ? `: ${firstError.message}` : '')
        );
      }

      return summary;
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger('unmatched-venue-audit.log', process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Unmatched Venue Audit Fatal Error]', err);
    process.exit(1);
  });
}
