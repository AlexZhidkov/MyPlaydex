/**
 * Maintenance CLI that repairs wrong Organizer credits and websites (issue #143).
 * Previews by default; writes only with `--apply` and without `--dry-run`.
 * `src/organizer-credit-repair.js` decides what happens to each record.
 */

import { pathToFileURL } from 'node:url';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { planOrganizerCreditRepair } from './organizer-credit-repair.js';

const LOG_FILE = 'repair-organizer-credits.log';

const CREDIT_REASONS = {
  council: 'listed by the council, whose name the credited Organizer resembles',
  venue_site: "on a Venue's own website, which does not name the Organizer",
  crawled_wrong_site: "found by crawling a website that is not the Organizer's"
};

function describeOutcome(change, isCurated) {
  return isCurated ? `${change} (kept, Admin-curated)` : change;
}

/**
 * Formats the plan for a maintainer to review.
 *
 * @param {object} summary - Result of `runOrganizerCreditRepair`
 * @returns {string}
 */
export function formatRepairReport({ dryRun, scannedActivities, scannedOrganizers, credits, websites, applied }) {
  const lines = [
    `[Organizer Credit Repair] Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`,
    `  Scanned: ${scannedActivities} Activities, ${scannedOrganizers} Organizers`,
    `  Wrong credits: ${credits.length}`
  ];
  for (const [reason, explanation] of Object.entries(CREDIT_REASONS)) {
    const group = credits.filter(credit => credit.reason === reason);
    if (group.length === 0) continue;
    lines.push(`  ${group.length} ${explanation}:`);
    for (const { id, title, sourceUrl, from, to, isCurated } of group) {
      lines.push(
        `  - ${id} | ${title}`,
        `      Source: ${sourceUrl ?? 'none'}`,
        `      Credit: ${describeOutcome(`${from.name} -> ${to?.name ?? 'no Organizer'}`, isCurated)}`
      );
    }
  }
  lines.push(`  Websites that are not the Organizer's own: ${websites.length}`);
  for (const { id, name, website, isCurated } of websites) {
    lines.push(`  - ${id} | ${name}`, `      Clear: ${describeOutcome(website, isCurated)}`);
  }
  if (applied) {
    lines.push(`  Applied: credits=${applied.credits}, websites=${applied.websites}, failed=${applied.failed}`);
  }
  return lines.join('\n');
}

async function applyRepair(adapter, { activityUpdates, clearWebsiteIds }) {
  const credits = await adapter.batchApplyActivityDeduplication({ updates: activityUpdates });
  if (credits.failed > 0) {
    // The wrong websites are the evidence for the remaining credits, so a re-run still needs them.
    return { credits: credits.updated, websites: 0, failed: credits.failed, errors: credits.errors };
  }
  const websites = await adapter.batchClearOrganizerWebsites(clearWebsiteIds);
  return { credits: credits.updated, websites: websites.updated, failed: websites.failed, errors: websites.errors };
}

/**
 * Scans /activities and /organizers, plans the repair, and commits it unless this is a preview.
 *
 * @param {object} params
 * @param {object} params.adapter - Firestore adapter
 * @param {boolean} [params.dryRun=true]
 * @returns {Promise<object>} The plan with `dryRun` and, when written, the `applied` counts
 */
export async function runOrganizerCreditRepair({ adapter, dryRun = true }) {
  const [activities, organizers] = await Promise.all([adapter.scanActivities(), adapter.scanOrganizers()]);
  const plan = planOrganizerCreditRepair({ activities, organizers });
  const hasChanges = plan.activityUpdates.length + plan.clearWebsiteIds.length > 0;
  const applied = dryRun || !hasChanges ? null : await applyRepair(adapter, plan);
  return { ...plan, dryRun, applied };
}

/**
 * @param {Array<string>} [argv]
 * @param {object} [env]
 * @param {object} [options] - `withCliRuntime` overrides
 * @returns {Promise<object>} Result of `runOrganizerCreditRepair`
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    { logFile: LOG_FILE, argv, env, options, needsFirestore: true },
    async ({ logger, firestoreEnv, adapter, effectiveDryRun }) => {
      if (firestoreEnv && !firestoreEnv.db) {
        logger.warn('[Organizer Credit Repair] Firestore credentials are not configured; 0 records will be scanned.');
      }
      const summary = await runOrganizerCreditRepair({ adapter, dryRun: effectiveDryRun });
      logger.log(formatRepairReport(summary));

      if (summary.applied?.failed > 0) {
        const cause = summary.applied.errors?.[0];
        throw new Error(
          `Organizer credit repair failed with ${summary.applied.failed} failed Firestore writes${cause ? `: ${cause.message}` : ''}`,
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
    cliLogger.error('[Organizer Credit Repair Fatal Error]', err);
    process.exit(1);
  });
}
