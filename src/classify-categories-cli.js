/**
 * Activity Category & Entity Roll-Up Backfill CLI (`gemini-decision-2`)
 * Scans /activities, /organizers, and /venues, classifies eligible Activities
 * into the 13 canonical categories and 17 sport subcategories, rolls up mode
 * categories onto linked Organizers and Venues, and persists updates in batches.
 *
 * Defaults to dry-run; pass `--apply` or `--no-dry-run` to write to Firestore.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getCliFlagValue, withCliRuntime } from './cli-runtime.js';
import { DEFAULT_LOG_DIR } from './crawler-reporter.js';
import {
  accumulateClassificationStats,
  classifyActivitiesBatch,
  computeEntityCategoryRollup,
  createEmptyClassificationStats
} from './activity-classifier.js';

export const DEFAULT_CLASSIFY_LOG_PATH = resolve(DEFAULT_LOG_DIR, 'classify-categories.log');
export const DEFAULT_CLASSIFY_CONCURRENCY = 8;
export const DEFAULT_CHECKPOINT_BATCH_SIZE = 250;

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function countByCategory(items = []) {
  const counts = {};
  for (const item of items) {
    const cat = item?.category || '(missing)';
    counts[cat] = (counts[cat] || 0) + 1;
  }
  return counts;
}

function formatCategoryCounts(counts) {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `  ${String(v).padStart(5)}  ${k}`)
    .join('\n');
}

function hasActivityCategoryChanged(prev, next) {
  if (!prev || !next) return false;
  return (
    prev.category !== next.category ||
    prev.subcategory !== next.subcategory ||
    prev.classification_meta?.input_hash !== next.classification_meta?.input_hash ||
    prev.classification_meta?.taxonomy_version !== next.classification_meta?.taxonomy_version
  );
}

function hasEntityCategoryChanged(entity, rollup) {
  if (!entity || !rollup) return false;
  const prevSubs = Array.isArray(entity.subcategories) ? entity.subcategories : [];
  const nextSubs = Array.isArray(rollup.subcategories) ? rollup.subcategories : [];
  const subsEqual = prevSubs.length === nextSubs.length && prevSubs.every((v, i) => v === nextSubs[i]);
  return (
    entity.category !== rollup.category ||
    entity.subcategory !== rollup.subcategory ||
    !subsEqual
  );
}

/**
 * Runs the category classification and entity roll-up backfill.
 *
 * @param {object} [params={}]
 * @returns {Promise<object>}
 */
export async function runClassifyCategories({
  adapter,
  decisionClient = null,
  logger = console,
  dryRun = true,
  limit = null,
  concurrency = DEFAULT_CLASSIFY_CONCURRENCY,
  checkpointBatchSize = DEFAULT_CHECKPOINT_BATCH_SIZE,
  force = false,
  onlyCategory = null,
  skipRollup = false,
  now = () => new Date().toISOString()
} = {}) {
  const allActivities = await adapter.scanActivities();
  const [allOrganizers, allVenues] = skipRollup
    ? [[], []]
    : await Promise.all([adapter.scanOrganizers(), adapter.scanVenues()]);

  const eligiblePool = onlyCategory
    ? allActivities.filter(a => a?.category === onlyCategory)
    : allActivities;
  const targetActivities = limit ? eligiblePool.slice(0, limit) : eligiblePool;

  const beforeCounts = countByCategory(allActivities);
  const existingById = new Map(allActivities.filter(a => a?.id).map(a => [a.id, a]));
  const updatedById = new Map(existingById);

  const combinedStats = {
    ...createEmptyClassificationStats(),
    total: targetActivities.length
  };
  const changedActivities = [];
  const sampleReclassifications = [];

  for (let offset = 0; offset < targetActivities.length; offset += checkpointBatchSize) {
    const chunk = targetActivities.slice(offset, offset + checkpointBatchSize);
    const { activities: classifiedChunk, stats } = await classifyActivitiesBatch(chunk, {
      decisionClient,
      existingById,
      concurrency,
      force,
      logger,
      now
    });

    accumulateClassificationStats(combinedStats, stats);

    const chunkChanged = [];
    for (let i = 0; i < classifiedChunk.length; i++) {
      const nextAct = classifiedChunk[i];
      const prevAct = chunk[i];
      if (!nextAct?.id) continue;
      updatedById.set(nextAct.id, nextAct);

      if (hasActivityCategoryChanged(prevAct, nextAct)) {
        const stamped = { ...nextAct, updated_at: now() };
        updatedById.set(stamped.id, stamped);
        chunkChanged.push(stamped);
        changedActivities.push(stamped);

        if (
          sampleReclassifications.length < 25 &&
          (prevAct.category !== nextAct.category || prevAct.subcategory !== nextAct.subcategory)
        ) {
          sampleReclassifications.push({
            id: nextAct.id,
            title: nextAct.title,
            from: `${prevAct.category}/${prevAct.subcategory}`,
            to: `${nextAct.category}/${nextAct.subcategory}`,
            confidence: nextAct.classification_meta?.confidence ?? null
          });
        }
      }
    }

    if (!dryRun && chunkChanged.length > 0) {
      await adapter.batchUpsertActivities(chunkChanged);
    }

    logger?.log?.(
      `[classify:categories] Processed ${Math.min(offset + chunk.length, targetActivities.length)}/${targetActivities.length} Activities (classified=${combinedStats.classified}, reused=${combinedStats.reused}, changed=${changedActivities.length}, failed=${combinedStats.failed})`
    );
  }

  const finalActivities = Array.from(updatedById.values());
  const afterCounts = countByCategory(finalActivities);

  const rollupEntities = (entities, byId) => {
    const changed = [];
    for (const entity of entities) {
      const rollup = computeEntityCategoryRollup(entity, byId.get(entity.id) || []);
      if (rollup && hasEntityCategoryChanged(entity, rollup)) {
        changed.push({ ...entity, ...rollup, updated_at: now() });
      }
    }
    return changed;
  };

  let changedOrganizers = [];
  let changedVenues = [];

  if (!skipRollup) {
    const byOrganizerId = new Map();
    const byVenueId = new Map();

    for (const act of finalActivities) {
      const orgId = act?.organizer?.id;
      if (orgId) {
        if (!byOrganizerId.has(orgId)) byOrganizerId.set(orgId, []);
        byOrganizerId.get(orgId).push(act);
      }
      const venueId = act?.venue?.id;
      if (venueId) {
        if (!byVenueId.has(venueId)) byVenueId.set(venueId, []);
        byVenueId.get(venueId).push(act);
      }
    }

    changedOrganizers = rollupEntities(allOrganizers, byOrganizerId);
    changedVenues = rollupEntities(allVenues, byVenueId);

    if (!dryRun) {
      if (changedOrganizers.length > 0) {
        await adapter.batchUpsertOrganizers(changedOrganizers);
      }
      if (changedVenues.length > 0) {
        await adapter.batchUpsertVenues(changedVenues);
      }
    }
  }

  logger?.log?.('\n=== Before Category Distribution ===\n' + formatCategoryCounts(beforeCounts));
  logger?.log?.('\n=== After Category Distribution ===\n' + formatCategoryCounts(afterCounts));
  if (sampleReclassifications.length > 0) {
    logger?.log?.('\n=== Sample Reclassifications ===');
    for (const sample of sampleReclassifications) {
      logger?.log?.(`  [${sample.from} -> ${sample.to}] (${sample.confidence ?? '?'}) ${sample.title}`);
    }
  }
  logger?.log?.(
    `\n[classify:categories] Summary (dryRun=${dryRun}): activitiesChanged=${changedActivities.length}, organizersChanged=${changedOrganizers.length}, venuesChanged=${changedVenues.length}`
  );

  return {
    dryRun,
    stats: combinedStats,
    activitiesChanged: changedActivities.length,
    organizersChanged: changedOrganizers.length,
    venuesChanged: changedVenues.length,
    beforeCounts,
    afterCounts,
    sampleReclassifications
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, options = {}) {
  const limit = parsePositiveInt(getCliFlagValue(argv, 'limit'), null);
  const concurrency = parsePositiveInt(getCliFlagValue(argv, 'concurrency'), DEFAULT_CLASSIFY_CONCURRENCY);
  const checkpointBatchSize = parsePositiveInt(getCliFlagValue(argv, 'batch-size'), DEFAULT_CHECKPOINT_BATCH_SIZE);
  const force = argv.includes('--force');
  const skipRollup = argv.includes('--skip-rollup');
  const onlyCategory = getCliFlagValue(argv, 'only-category') || null;

  return withCliRuntime(
    {
      logFile: DEFAULT_CLASSIFY_LOG_PATH,
      argv,
      env,
      options,
      needsFirestore: true,
      needsDecisionClassifier: true,
      defaultDryRun: true
    },
    async ({ logger, adapter, effectiveDryRun, decisionClient, flags }) => {
      if (!decisionClient && !flags.noLlm) {
        logger?.warn?.('[classify:categories] GEMINI_API_KEY is not set; no Activities will be classified by API.');
      }
      return runClassifyCategories({
        adapter,
        decisionClient,
        logger,
        dryRun: effectiveDryRun,
        limit,
        concurrency,
        checkpointBatchSize,
        force,
        onlyCategory,
        skipRollup
      });
    }
  );
}

const isEntrypoint = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    console.error('Fatal classify:categories error:', err);
    process.exitCode = 1;
  });
}
