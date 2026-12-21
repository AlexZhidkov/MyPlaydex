/**
 * Audit & Cleanup CLI for excluded sports fixture-portal Activities in Firestore.
 * Scans `/activities` for records whose Source References match the shared
 * fixture-portal domain/path exclusions (`src/excluded-sources.js`):
 * - Single-source excluded Activities are queued for deletion.
 * - Multi-source Activities have only their excluded Source References pruned,
 *   re-promoting the highest-priority remaining Source Reference.
 * - Dangling `duplicate_candidate_id` / `duplicate_review` flags pointing at
 *   deleted Activities are cleared atomically in the same batch.
 * - `/organizers` is read-only (ADR 0013); any Organizer whose `website`
 *   matches an excluded fixture portal is reported for manual Admin review.
 *
 * Defaults to dry-run mode unless `--apply` is passed without `--dry-run`.
 */

import { pathToFileURL } from 'node:url';
import {
  extractSourceReferences,
  reconcileDanglingDuplicateReferences,
  selectPrimarySourceReference
} from './activity-deduplicator.js';
import { withCliRuntime } from './cli-runtime.js';
import { resolveCliLogger } from './crawler-reporter.js';
import { classifyExcludedFixtureUrl } from './excluded-sources.js';

/**
 * Parses CLI arguments for the excluded-sources cleanup CLI.
 * Defaults to dry-run unless `--apply` is explicitly supplied without `--dry-run`.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @returns {{ apply: boolean, dryRun: boolean, useAdc: boolean, project: string }}
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  const dryRun = !apply;
  const useAdc = argv.includes('--use-adc') || Boolean(env.FIREBASE_USE_ADC);

  const projectArg = argv.find(a => a.startsWith('--project='));
  const project = projectArg
    ? projectArg.slice('--project='.length).trim()
    : (env.FIREBASE_PROJECT_ID || 'myplaydex');

  return {
    apply,
    dryRun,
    useAdc,
    project
  };
}

/**
 * Computes the dry-run/apply cleanup plan for Activities and read-only
 * `/organizers` review findings against `src/excluded-sources.js`.
 *
 * @param {object} [params={}]
 * @param {Array<object>} [params.activities=[]]
 * @param {Array<object>} [params.organizers=[]]
 * @returns {object}
 */
export function planExcludedSourceCleanup({ activities = [], organizers = [] } = {}) {
  const allActivities = Array.isArray(activities) ? activities : [];
  const allOrganizers = Array.isArray(organizers) ? organizers : [];

  const deletedActivities = [];
  const deleteIds = [];
  const prunedById = new Map();
  const prunedSummaries = [];

  for (const activity of allActivities) {
    if (!activity?.id) continue;

    const refs = extractSourceReferences(activity);
    if (refs.length === 0) {
      const legacyUrl = activity.raw_source_url || activity.source_url || '';
      const classification = classifyExcludedFixtureUrl(legacyUrl);
      if (classification.excluded) {
        deleteIds.push(activity.id);
        deletedActivities.push({
          id: activity.id,
          title: activity.title || '',
          source: activity.source || 'unknown',
          url: legacyUrl,
          reason: classification.reason
        });
      }
      continue;
    }

    const excludedRefs = [];
    const keptRefs = [];

    for (const ref of refs) {
      const refUrl = ref.raw_source_url || ref.source_url || '';
      const classification = classifyExcludedFixtureUrl(refUrl);
      if (classification.excluded) {
        excludedRefs.push({ ref, url: refUrl, reason: classification.reason });
      } else {
        keptRefs.push(ref);
      }
    }

    if (excludedRefs.length === 0) continue;

    if (keptRefs.length === 0) {
      deleteIds.push(activity.id);
      deletedActivities.push({
        id: activity.id,
        title: activity.title || '',
        source: activity.source || excludedRefs[0].ref.source || 'unknown',
        url: excludedRefs[0].url,
        reason: excludedRefs[0].reason
      });
    } else {
      const primaryRef = selectPrimarySourceReference(keptRefs);
      const prunedActivity = {
        ...activity,
        source: primaryRef.source,
        source_id: primaryRef.source_id,
        source_key: primaryRef.source_key,
        source_url: primaryRef.source_url,
        raw_source_url: primaryRef.raw_source_url,
        verified: primaryRef.verified,
        sources: keptRefs,
        source_keys: keptRefs.map(r => r.source_key)
      };
      prunedById.set(activity.id, prunedActivity);
      prunedSummaries.push({
        id: activity.id,
        title: activity.title || '',
        removedUrls: excludedRefs.map(e => e.url),
        reasons: [...new Set(excludedRefs.map(e => e.reason))],
        promotedSource: primaryRef.source,
        promotedUrl: primaryRef.source_url || primaryRef.raw_source_url || ''
      });
    }
  }

  const deletedIdSet = new Set(deleteIds);
  const baseCatalogForReconcile = allActivities.map(act =>
    (act?.id && prunedById.has(act.id)) ? prunedById.get(act.id) : act
  );

  const reconciled = reconcileDanglingDuplicateReferences({
    catalog: baseCatalogForReconcile,
    deletedIds: deletedIdSet
  });

  const updatesById = new Map(prunedById);
  const duplicateClearedIds = [];
  for (const updated of reconciled.updatedActivities || []) {
    if (!updated?.id || deletedIdSet.has(updated.id)) continue;
    updatesById.set(updated.id, updated);
    duplicateClearedIds.push(updated.id);
  }

  const flaggedOrganizers = [];
  for (const org of allOrganizers) {
    if (!org?.id) continue;
    const website = typeof org.website === 'string' ? org.website.trim() : '';
    if (!website) continue;
    const classification = classifyExcludedFixtureUrl(website);
    if (classification.excluded) {
      flaggedOrganizers.push({
        id: org.id,
        name: org.name || '',
        website,
        reason: classification.reason
      });
    }
  }

  return {
    scannedActivities: allActivities.length,
    scannedOrganizers: allOrganizers.length,
    deleteIds,
    deletedActivities,
    prunedActivities: Array.from(prunedById.values()),
    prunedSummaries,
    duplicateClearedIds,
    updates: Array.from(updatesById.values()),
    flaggedOrganizers
  };
}

/**
 * Formats a human-readable dry-run or apply summary report.
 *
 * @param {object} summary
 * @returns {string}
 */
export function formatCleanupReport(summary) {
  const modeLabel = summary.dryRun ? 'DRY-RUN' : 'APPLY';
  const lines = [
    `[Excluded Sources Cleanup] Mode: ${modeLabel}`,
    `  Scanned Activities: ${summary.scannedActivities}`,
    `  Scanned Organizers: ${summary.scannedOrganizers}`,
    `  Activities to delete (single-source excluded): ${summary.deletedActivities.length}`,
    `  Activities to prune (multi-source excluded ref): ${summary.prunedSummaries.length}`,
    `  Surviving Activities with cleared duplicate flags: ${summary.duplicateClearedIds.length}`,
    `  Organizers with excluded website URLs (read-only report): ${summary.flaggedOrganizers.length}`
  ];

  if (summary.deletedActivities.length > 0) {
    lines.push('  Deleted / Would Delete:');
    for (const item of summary.deletedActivities) {
      lines.push(`    - ${item.id} | ${item.title} | ${item.reason} | ${item.url}`);
    }
  }

  if (summary.prunedSummaries.length > 0) {
    lines.push('  Pruned / Would Prune:');
    for (const item of summary.prunedSummaries) {
      lines.push(
        `    - ${item.id} | ${item.title} | removed: ${item.removedUrls.join(', ')} | promoted: ${item.promotedSource} (${item.promotedUrl})`
      );
    }
  }

  if (summary.duplicateClearedIds.length > 0) {
    lines.push(`  Duplicate flags cleared on: ${summary.duplicateClearedIds.join(', ')}`);
  }

  if (summary.flaggedOrganizers.length > 0) {
    lines.push('  Organizers to review manually (/organizers is read-only):');
    for (const org of summary.flaggedOrganizers) {
      lines.push(`    - ${org.id} | ${org.name} | ${org.reason} | ${org.website}`);
    }
  }

  if (summary.applyResult) {
    lines.push(
      `  Applied: deleted=${summary.applyResult.deleted}/${summary.deleteIds.length}, ` +
      `updated=${summary.applyResult.updated}/${summary.updates.length}, ` +
      `failed=${summary.applyResult.failed}`
    );
  }

  return lines.join('\n');
}

/**
 * Runs the excluded-sources cleanup against a Firestore adapter.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function runExcludedSourceCleanup({
  adapter,
  dryRun = true,
  logger = console
} = {}) {
  const [activities, organizers] = await Promise.all([
    adapter?.scanActivities ? adapter.scanActivities() : [],
    adapter?.scanOrganizers ? adapter.scanOrganizers() : []
  ]);

  const plan = planExcludedSourceCleanup({ activities, organizers });
  let applyResult = {
    deleted: 0,
    updated: 0,
    failed: 0,
    batches: 0,
    errors: [],
    dryRun
  };

  if (!dryRun && (plan.deleteIds.length > 0 || plan.updates.length > 0)) {
    if (typeof adapter?.batchApplyActivityDeduplication === 'function') {
      const applied = await adapter.batchApplyActivityDeduplication({
        updates: plan.updates,
        deleteIds: plan.deleteIds
      });
      applyResult = {
        deleted: applied.deleted ?? 0,
        updated: applied.updated ?? 0,
        failed: applied.failed ?? 0,
        batches: applied.batches ?? 0,
        errors: applied.errors ?? [],
        dryRun: applied.dryRun ?? false
      };
    } else if (typeof adapter?.batchDeleteActivities === 'function' && plan.deleteIds.length > 0) {
      const deleted = await adapter.batchDeleteActivities(plan.deleteIds);
      applyResult = {
        deleted: deleted.deleted ?? 0,
        updated: 0,
        failed: deleted.failed ?? 0,
        batches: deleted.batches ?? 0,
        errors: deleted.errors ?? [],
        dryRun: deleted.dryRun ?? false
      };
    }

    logger?.log?.(
      `[Excluded Sources Cleanup] Deleted ${applyResult.deleted}/${plan.deleteIds.length} Activities and updated ${applyResult.updated}/${plan.updates.length} Activities.`
    );
  }

  return {
    dryRun,
    ...plan,
    applyResult
  };
}

/**
 * CLI entrypoint for excluded sports fixture-portal cleanup.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  return withCliRuntime(
    {
      logFile: 'cleanup-excluded-sources.log',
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
        logger.warn?.('[Excluded Sources Cleanup] Firestore credentials are not configured; 0 records will be scanned.');
      } else if (effectiveDryRun) {
        logger.log?.('[Excluded Sources Cleanup] Running in DRY-RUN mode (no Firestore records will be modified).');
      } else {
        logger.log?.(`[Excluded Sources Cleanup] Connected to Firestore project: ${firestoreEnv?.projectId || parsedArgs.project} (APPLY mode).`);
      }

      const summary = await runExcludedSourceCleanup({
        adapter,
        dryRun: effectiveDryRun,
        logger
      });

      logger.log?.(formatCleanupReport(summary));

      if ((summary.applyResult?.failed ?? 0) > 0) {
        const firstError = summary.applyResult.errors?.[0];
        throw new Error(
          `Excluded sources cleanup failed with ${summary.applyResult.failed} failed Firestore writes` +
          (firstError ? `: ${firstError.message}` : '')
        );
      }

      return summary;
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliLogger = resolveCliLogger('cleanup-excluded-sources.log', process.argv.slice(2), {}, process.env);
  main(process.argv.slice(2), process.env, { logger: cliLogger }).catch(err => {
    cliLogger.error('[Excluded Sources Cleanup Fatal Error]', err);
    process.exit(1);
  });
}
