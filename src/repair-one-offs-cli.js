/**
 * Maintenance CLI that repairs one-off Activities stored as weekly (issue #142).
 * Previews by default; writes only with `--apply` and without `--dry-run`.
 * `src/one-off-repair.js` decides what happens to each Activity.
 */

import { pathToFileURL } from 'node:url';
import { DAY_NAMES } from '../public/shared/listing-domain.js';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { planOneOffRepair } from './one-off-repair.js';

const LOG_FILE = 'repair-one-offs.log';

function describeSpan({ start, end }) {
  return start === end ? start : `${start} to ${end}`;
}

function describeWeeklySchedule({ day_of_week: day, start_time: time }) {
  return `weekly on ${DAY_NAMES[day] ?? 'an unknown day'}${time ? ` at ${time}` : ''}`;
}

const PROPOSED_ACTIONS = {
  correct: ({ span }) => `set date to ${describeSpan(span)}`,
  merge: ({ span, mergedWithId, survivorId }) => `merge with ${mergedWithId} on ${describeSpan(span)}, keeping ${survivorId}`,
  remove: ({ span }) => `remove, ${describeSpan(span)} has passed`,
  flag: () => 'flag for Admin review as undated, no date could be resolved',
  keep: () => 'none, the schedule is Admin-curated'
};

/**
 * Formats the plan for a maintainer to review.
 *
 * @param {object} summary - Result of `runOneOffRepair`
 * @returns {string}
 */
export function formatRepairReport({ dryRun, scanned, repairs, updatedFlagIds, applied }) {
  const lines = [
    `[One-Off Repair] Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`,
    `  Scanned Activities: ${scanned}`,
    `  One-offs saved as weekly: ${repairs.length}`
  ];
  for (const repair of repairs) {
    lines.push(
      `  - ${repair.id} | ${repair.title}`,
      `      Evidence: "${repair.evidence}"`,
      `      Current:  ${describeWeeklySchedule(repair.schedule)}`,
      `      Proposed: ${PROPOSED_ACTIONS[repair.action](repair)}`
    );
  }
  if (updatedFlagIds.length > 0) {
    lines.push(`  Duplicate flags to update on other Activities: ${updatedFlagIds.join(', ')}`);
  }
  if (applied) {
    lines.push(`  Applied: updated=${applied.updated}, deleted=${applied.deleted}, failed=${applied.failed}`);
  }
  return lines.join('\n');
}

/**
 * Scans /activities, plans the repair, and commits it unless this is a preview.
 *
 * @param {object} params
 * @param {object} params.adapter - Firestore adapter
 * @param {boolean} [params.dryRun=true]
 * @param {Date} [params.now]
 * @returns {Promise<object>} The plan with `dryRun` and, when written, the `applied` counts
 */
export async function runOneOffRepair({ adapter, dryRun = true, now = new Date() }) {
  const plan = planOneOffRepair({ activities: await adapter.scanActivities(), now });
  const { updates, deleteIds } = plan;
  if (dryRun || updates.length + deleteIds.length === 0) {
    return { ...plan, dryRun, applied: null };
  }
  const applied = await adapter.batchApplyActivityDeduplication({ updates, deleteIds });
  return { ...plan, dryRun, applied };
}

/**
 * @param {Array<string>} [argv]
 * @param {object} [env]
 * @param {object} [options] - `withCliRuntime` overrides, plus `now`
 * @returns {Promise<object>} Result of `runOneOffRepair`
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    { logFile: LOG_FILE, argv, env, options, needsFirestore: true },
    async ({ logger, firestoreEnv, adapter, effectiveDryRun }) => {
      if (firestoreEnv && !firestoreEnv.db) {
        logger.warn('[One-Off Repair] Firestore credentials are not configured; 0 records will be scanned.');
      }
      const summary = await runOneOffRepair({ adapter, dryRun: effectiveDryRun, now: options.now });
      logger.log(formatRepairReport(summary));

      if (summary.applied?.failed > 0) {
        const cause = summary.applied.errors?.[0];
        throw new Error(
          `One-off repair failed with ${summary.applied.failed} failed Firestore writes${cause ? `: ${cause.message}` : ''}`,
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
    cliLogger.error('[One-Off Repair Fatal Error]', err);
    process.exit(1);
  });
}
