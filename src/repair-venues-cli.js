/**
 * Maintenance CLI that moves Activities stored at the wrong Venue to the one their source page states.
 * Checks the Activities at `--venue=<id>`. Previews by default; writes only with `--apply` and
 * without `--dry-run`. `src/stored-venue-repair.js` decides what happens to each record.
 */

import { pathToFileURL } from 'node:url';
import { getCliFlagValue, withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { sleepMs } from './crawlers/council-utils.js';
import { createPlacesVenueLookupFromEnv } from './places-venue-lookup.js';
import { getActivityPageUrl, planStoredVenueRepair } from './stored-venue-repair.js';

const LOG_FILE = 'repair-venues.log';
const PAGE_CONCURRENCY = 4;
const PAGE_DELAY_MS = 250;
const PAGE_TIMEOUT_MS = 15000;
const PAGE_HEADERS = {
  'Accept': 'text/html,application/xhtml+xml',
  'User-Agent': 'Mozilla/5.0 (compatible; MyPlaydexCrawler/1.0; +https://myplaydex.com/bot)'
};

const OUTCOMES = {
  move: 'whose source page states another Venue',
  confirmed: 'whose source page confirms the stored Venue (unchanged)',
  unmatched: 'whose stated Venue could not be matched (unchanged)',
  unreadable: 'whose source page states no single Venue (unchanged)'
};

/**
 * Formats the plan for a maintainer to review.
 *
 * @param {object} summary - Result of `runVenueRepair`
 * @returns {string}
 */
export function formatRepairReport({ dryRun, repairs, newVenues, applied }) {
  const lines = [
    `[Venue Repair] Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`,
    `  Activities checked: ${repairs.length}`
  ];
  for (const [outcome, explanation] of Object.entries(OUTCOMES)) {
    const group = repairs.filter(repair => repair.outcome === outcome);
    if (group.length === 0) continue;
    lines.push(`  ${group.length} ${explanation}:`);
    for (const { id, title, sourceUrl, from, to, isCurated } of group) {
      lines.push(
        `  - ${id} | ${title}`,
        `      Source: ${sourceUrl ?? 'none'}`,
        `      Venue: ${from}${to && to !== from ? ` -> ${to}` : ''}${isCurated ? ' (kept, Admin-curated)' : ''}`
      );
    }
  }
  for (const { id, name, address } of newVenues) {
    lines.push(`  New Venue: ${id} | ${name} | ${address}`);
  }
  if (applied) {
    lines.push(`  Applied: activities=${applied.activities}, venues=${applied.venues}, failed=${applied.failed}`);
  }
  return lines.join('\n');
}

/** Reads the Activities' source pages, a few at a time, skipping those that cannot be read. */
async function readActivityPages(activities, { fetchFn, delayMs }) {
  const pagesByActivityId = new Map();
  const queue = [...activities];
  const readQueue = async () => {
    for (let activity = queue.shift(); activity; activity = queue.shift()) {
      const url = getActivityPageUrl(activity);
      if (!url) continue;
      try {
        const response = await fetchFn(url, { headers: PAGE_HEADERS, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
        if (response.ok) pagesByActivityId.set(activity.id, await response.text());
      } catch {
        // Reported as a page that states no Venue
      }
      await sleepMs(delayMs);
    }
  };
  await Promise.all(Array.from({ length: PAGE_CONCURRENCY }, readQueue));
  return pagesByActivityId;
}

/** Venues first, so that no Activity ever points to one that is not stored. */
async function applyRepair(adapter, { activityUpdates, newVenues }) {
  const venues = newVenues.length > 0
    ? await adapter.batchUpsertVenues(newVenues)
    : { upserted: 0, failed: 0, errors: [] };
  if (venues.failed > 0) {
    return { activities: 0, venues: venues.upserted, failed: venues.failed, errors: venues.errors };
  }
  const activities = await adapter.batchApplyActivityDeduplication({ updates: activityUpdates });
  return { activities: activities.updated, venues: venues.upserted, failed: activities.failed, errors: activities.errors };
}

/**
 * Plans the repair of the Activities at one Venue, and commits it unless this is a preview.
 *
 * @param {object} params
 * @param {object} params.adapter - Firestore adapter
 * @param {string} params.venueId
 * @param {boolean} [params.dryRun=true]
 * @param {object | null} [params.placesVenueLookup]
 * @param {Function} [params.fetchFn]
 * @param {number} [params.delayMs] - Pause after each source page
 * @returns {Promise<object>} The plan with `dryRun` and, when written, the `applied` counts
 */
export async function runVenueRepair({
  adapter,
  venueId,
  dryRun = true,
  placesVenueLookup = null,
  fetchFn = globalThis.fetch,
  delayMs = PAGE_DELAY_MS
}) {
  const [allActivities, venues, organizers] = await Promise.all([
    adapter.scanActivities(),
    adapter.scanVenues(),
    adapter.scanOrganizers()
  ]);
  if (!venues.some(({ id }) => id === venueId)) {
    throw new Error(`--venue=<id> must name a stored Venue; got "${venueId ?? ''}"`);
  }

  const suspects = allActivities.filter(({ venue }) => venue?.id === venueId);
  const pagesByActivityId = await readActivityPages(suspects, { fetchFn, delayMs });
  // An Admin may have edited some while the pages were read.
  const activities = (await adapter.scanActivities()).filter(({ venue }) => venue?.id === venueId);
  const plan = await planStoredVenueRepair({ venueId, activities, pagesByActivityId, venues, organizers, placesVenueLookup });
  const applied = dryRun || plan.activityUpdates.length === 0 ? null : await applyRepair(adapter, plan);
  return { ...plan, dryRun, applied };
}

/**
 * @param {Array<string>} [argv]
 * @param {object} [env]
 * @param {object} [options] - `withCliRuntime` overrides, plus `fetchFn`, `delayMs` and `placesVenueLookup`
 * @returns {Promise<object>} Result of `runVenueRepair`
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    { logFile: LOG_FILE, argv, env, options, needsFirestore: true },
    async ({ logger, firestoreEnv, adapter, effectiveDryRun }) => {
      if (firestoreEnv && !firestoreEnv.db) {
        logger.warn('[Venue Repair] Firestore credentials are not configured; 0 records will be scanned.');
      }
      const placesVenueLookup = options.placesVenueLookup !== undefined
        ? options.placesVenueLookup
        : createPlacesVenueLookupFromEnv(env, { logger });
      try {
        const summary = await runVenueRepair({
          adapter,
          venueId: getCliFlagValue(argv, 'venue'),
          dryRun: effectiveDryRun,
          placesVenueLookup,
          fetchFn: options.fetchFn,
          delayMs: options.delayMs
        });
        logger.log(formatRepairReport(summary));

        if (summary.applied?.failed > 0) {
          const cause = summary.applied.errors?.[0];
          throw new Error(
            `Venue repair failed with ${summary.applied.failed} failed Firestore writes${cause ? `: ${cause.message}` : ''}`,
            { cause }
          );
        }
        return summary;
      } finally {
        await placesVenueLookup?.flushCache?.();
      }
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger(LOG_FILE, process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Venue Repair Fatal Error]', err);
    process.exit(1);
  });
}
