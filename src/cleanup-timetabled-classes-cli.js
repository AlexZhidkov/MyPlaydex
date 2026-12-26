/**
 * Maintenance CLI that removes weekly class timetables already published from Organizer websites
 * (ADR 0024). Previews by default, and saves what it judged. `--apply` removes only entries that a
 * preview has judged, so nothing goes that was not listed first.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractSourceReferences } from './activity-deduplicator.js';
import { applyActivityRemoval, assertRemovalApplied, planActivityRemoval } from './activity-removal.js';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { createFileCacheStore } from './file-cache.js';
import { judgeSessionTypes } from './session-type-judge.js';
import { isCoveredByTimetableRule } from './timetabled-classes.js';
import { DEFAULT_WEBSITE_SOURCE } from './web-activity-extractor.js';

const LOG_FILE = 'cleanup-timetabled-classes.log';
const JUDGEMENTS_PATH = path.resolve(import.meta.dirname, '../.scratch/timetabled-classes-cache.json');
const JUDGEMENTS_FLUSH_EVERY = 100;
/** From this exclusion probability an entry is removed; from the lower one it is listed as unsure, but kept. */
const REMOVE_FROM = 0.85;
const UNSURE_FROM = 0.5;

function listSourceUrls(activity) {
  return extractSourceReferences(activity).map(ref => ref.source_url || ref.raw_source_url).filter(Boolean);
}

/**
 * Only website extraction applies the rule, so anything another source also lists is left alone:
 * its sync would publish it again. Entries an Admin has edited are kept too.
 */
function isCandidate(activity) {
  return isCoveredByTimetableRule({
    isWeekly: activity.schedule?.recurrence === 'weekly',
    sourceUrls: listSourceUrls(activity)
  })
    && !activity.curated_fields?.length
    && extractSourceReferences(activity).every(({ source }) => source === DEFAULT_WEBSITE_SOURCE);
}

function sortByVerdict(candidates, judgements) {
  const verdicts = { remove: [], unsure: [], keep: [], unjudged: [] };
  for (const activity of candidates) {
    const judgement = judgements.get(activity.id);
    if (!judgement) verdicts.unjudged.push(activity);
    else if (judgement.exclusionProbability >= REMOVE_FROM) verdicts.remove.push(activity);
    else if (judgement.exclusionProbability >= UNSURE_FROM) verdicts.unsure.push(activity);
    else verdicts.keep.push(activity);
  }
  return verdicts;
}

function formatByOrganizer(heading, activities) {
  const organizers = new Map();
  for (const activity of activities) {
    const name = activity.organizer?.name || '(no Organizer)';
    if (!organizers.has(name)) organizers.set(name, new Map());
    const titles = organizers.get(name);
    titles.set(activity.title, (titles.get(activity.title) || 0) + 1);
  }
  const lines = [...organizers].sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, titles]) => [
    `  ${name}`,
    ...[...titles].map(([title, count]) => `    - ${title}${count > 1 ? ` (x${count})` : ''}`)
  ]);
  return [`${heading}: ${activities.length}`, ...lines];
}

function formatCleanupReport({ dryRun, scanned, verdicts, updates, applied }) {
  return [
    `[Timetabled Classes Cleanup] Mode: ${dryRun ? 'DRY-RUN' : 'APPLY'}`,
    `Scanned Activities: ${scanned}`,
    ...formatByOrganizer('Open sessions, kept', verdicts.keep),
    ...formatByOrganizer('Unsure, kept', verdicts.unsure),
    ...formatByOrganizer('Timetabled classes to remove', verdicts.remove),
    `Not judged, kept: ${verdicts.unjudged.length}${verdicts.unjudged.length > 0 ? ' (run the preview again to judge them)' : ''}`,
    `Duplicate flags to clear on other Activities: ${updates.length}`,
    ...(applied ? [`Applied: deleted=${applied.deleted}, updated=${applied.updated}, failed=${applied.failed}`] : [])
  ].join('\n');
}

/**
 * @param {Array<string>} [argv]
 * @param {object} [env]
 * @param {object} [options] - `withCliRuntime` overrides, plus `judgementStore`
 * @returns {Promise<object>} The verdicts, the removal plan and, when written, the `applied` counts
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    { logFile: LOG_FILE, argv, env, options, needsFirestore: true, needsDecisionClassifier: true },
    async ({ logger, adapter, effectiveDryRun: dryRun, decisionClient }) => {
      const activities = await adapter.scanActivities();
      const candidates = activities.filter(isCandidate);
      const judgements = await judgeSessionTypes(candidates, {
        decisionClient: dryRun ? decisionClient : null,
        cacheStore: options.judgementStore ?? createFileCacheStore(JUDGEMENTS_PATH, { flushEvery: JUDGEMENTS_FLUSH_EVERY }),
        logger
      });
      const verdicts = sortByVerdict(candidates, judgements);
      const plan = planActivityRemoval(activities, verdicts.remove.map(({ id }) => id));
      const applied = dryRun ? null : await applyActivityRemoval(adapter, plan);
      const summary = { dryRun, scanned: activities.length, verdicts, ...plan, applied };
      logger.log(formatCleanupReport(summary));
      assertRemovalApplied('Timetabled classes cleanup', applied);
      return summary;
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger(LOG_FILE, process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Timetabled Classes Cleanup Fatal Error]', err);
    process.exit(1);
  });
}
