/**
 * Maintenance CLI that removes office and opening hours published as Activities (issue #144).
 * Previews by default; writes only with `--apply` and without `--dry-run`.
 * `src/business-hours.js` decides which titles count.
 */

import { pathToFileURL } from 'node:url';
import { isFieldCurated } from '../public/shared/listing-domain.js';
import {
  WEBSITE_SOURCES,
  extractSourceReferences,
  reconcileDanglingDuplicateReferences
} from './activity-deduplicator.js';
import { isBusinessHoursTitle } from './business-hours.js';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';

const LOG_FILE = 'cleanup-business-hours.log';

/**
 * @typedef {object} BusinessHoursListing
 * @property {string} id
 * @property {string} title
 * @property {Array<string>} urls - Where it was listed
 * @property {boolean} isCurated - An Admin set this title, so the Listing is kept
 */

/**
 * Only website extraction rejects business hours, so anything another source also lists is left
 * alone: its sync would publish it again.
 */
function isPublishedBusinessHours(activity) {
  return isBusinessHoursTitle(activity.title)
    && extractSourceReferences(activity).every(({ source }) => WEBSITE_SOURCES.has(source));
}

function toListing(activity) {
  const urls = extractSourceReferences(activity).map(ref => ref.source_url || ref.raw_source_url).filter(Boolean);
  return { id: activity.id, title: activity.title, urls: [...new Set(urls)], isCurated: isFieldCurated(activity, 'title') };
}

/**
 * Plans the removal of every website-sourced Activity whose title names office or opening hours.
 *
 * @param {Array<object>} activities - The whole /activities catalog
 * @returns {{ scanned: number, listings: Array<BusinessHoursListing>, deleteIds: Array<string>, updates: Array<object> }}
 *   `updates` are other Activities whose duplicate flag pointed at a removed one
 */
function planBusinessHoursCleanup(activities) {
  const listings = activities.filter(isPublishedBusinessHours).map(toListing);
  const deletedIds = new Set(listings.filter(listing => !listing.isCurated).map(({ id }) => id));
  // Flags left dangling by anything else are not this command's to repair.
  const flagged = activities.filter(({ duplicate_candidate_id: candidateId }) => deletedIds.has(candidateId));
  const { updatedActivities } = reconcileDanglingDuplicateReferences({ catalog: flagged, deletedIds });
  return { scanned: activities.length, listings, deleteIds: [...deletedIds], updates: updatedActivities };
}

function formatCleanupReport({ dryRun, scanned, listings, deleteIds, updates, applied }) {
  const lines = [
    `[Business Hours Cleanup] Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`,
    `  Scanned Activities: ${scanned}`,
    `  Office or opening hours: ${listings.length} (${deleteIds.length} to remove)`
  ];
  for (const { id, title, urls, isCurated } of listings) {
    lines.push(`  - ${id} | ${title}${isCurated ? ' (kept, Admin-curated)' : ''}`);
    lines.push(...urls.map(url => `      Source: ${url}`));
  }
  if (updates.length > 0) {
    lines.push(`  Duplicate flags to clear on other Activities: ${updates.map(({ id }) => id).join(', ')}`);
  }
  if (applied) {
    lines.push(`  Applied: deleted=${applied.deleted}, updated=${applied.updated}, failed=${applied.failed}`);
  }
  return lines.join('\n');
}

async function runBusinessHoursCleanup({ adapter, dryRun = true }) {
  const plan = planBusinessHoursCleanup(await adapter.scanActivities());
  const { deleteIds, updates } = plan;
  const applied = dryRun || deleteIds.length === 0
    ? null
    : await adapter.batchApplyActivityDeduplication({ updates, deleteIds });
  return { ...plan, dryRun, applied };
}

/**
 * @param {Array<string>} [argv]
 * @param {object} [env]
 * @param {object} [options] - `withCliRuntime` overrides
 * @returns {Promise<object>} The plan with `dryRun` and, when written, the `applied` counts
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    { logFile: LOG_FILE, argv, env, options, needsFirestore: true },
    async ({ logger, firestoreEnv, adapter, effectiveDryRun }) => {
      if (firestoreEnv && !firestoreEnv.db) {
        logger.warn('[Business Hours Cleanup] Firestore credentials are not configured; 0 records will be scanned.');
      }
      const summary = await runBusinessHoursCleanup({ adapter, dryRun: effectiveDryRun });
      logger.log(formatCleanupReport(summary));

      if (summary.applied?.failed > 0) {
        const cause = summary.applied.errors?.[0];
        throw new Error(
          `Business hours cleanup failed with ${summary.applied.failed} failed Firestore writes${cause ? `: ${cause.message}` : ''}`,
          { cause }
        );
      }
      return summary;
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger(LOG_FILE, process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Business Hours Cleanup Fatal Error]', err);
    process.exit(1);
  });
}
