/**
 * Deep Activity Ingestion Committer
 * Owns per-run Activity catalog state, deterministic deduplication, inline Gemini
 * duplicate review, side-effect Organizer/Region extraction, optional stale-weekly
 * reconciliation, serialized queueing, and Firestore batch persistence.
 */

import { deduplicateActivities, reconcileStaleWeeklyActivities } from './activity-deduplicator.js';
import { reviewIngestionBorderlineDuplicates } from './duplicate-activity-reviewer.js';
import { extractCanonicalEntities } from './sanitizer.js';

function createEmptyLlmStats() {
  return {
    candidates: 0,
    evaluated: 0,
    merged: 0,
    markedDistinct: 0,
    flaggedForAdmin: 0,
    failedBatches: 0
  };
}

function accumulateLlmStats(target, source) {
  if (!source) return;
  target.candidates += source.candidates ?? 0;
  target.evaluated += source.evaluated ?? 0;
  target.merged += source.merged ?? 0;
  target.markedDistinct += source.markedDistinct ?? 0;
  target.flaggedForAdmin += source.flaggedForAdmin ?? 0;
  target.failedBatches += source.failedBatches ?? 0;
}

function normalizeEntitiesMap(canonicalEntitiesByActivityId) {
  const map = new Map();
  if (!canonicalEntitiesByActivityId) return map;
  if (canonicalEntitiesByActivityId instanceof Map) {
    for (const [id, entities] of canonicalEntitiesByActivityId.entries()) {
      if (id && entities) map.set(id, entities);
    }
    return map;
  }
  if (typeof canonicalEntitiesByActivityId === 'object') {
    for (const [id, entities] of Object.entries(canonicalEntitiesByActivityId)) {
      if (id && entities) map.set(id, entities);
    }
  }
  return map;
}

function isOrganizerCurated(doc) {
  if (!doc) return false;
  if (doc.needs_review === false) return true;
  return Array.isArray(doc.curated_fields) && doc.curated_fields.includes('organizer');
}

function seedEntitiesForActivities(activities, explicitMap) {
  const result = new Map();
  for (const act of activities) {
    if (!act?.id) continue;
    if (explicitMap.has(act.id)) {
      const provided = explicitMap.get(act.id);
      result.set(act.id, {
        organizer: provided.organizer !== undefined ? provided.organizer : null,
        region: provided.region !== undefined ? provided.region : null
      });
    } else {
      const extracted = extractCanonicalEntities(act);
      result.set(act.id, {
        organizer: extracted.organizer || null,
        region: extracted.region || null
      });
    }
  }
  return result;
}

function applyMergeEntityTransfers(entitiesById, merges = []) {
  for (const merge of merges) {
    if (!merge?.survivorId) continue;
    const incomingEntities = merge.incomingId ? entitiesById.get(merge.incomingId) : null;
    const survivorEntities = entitiesById.get(merge.survivorId);
    const source = incomingEntities || survivorEntities;
    if (!source) continue;

    const next = {
      organizer: merge.survivorWasCurated ? null : (source.organizer || null),
      region: source.region || null
    };
    entitiesById.set(merge.survivorId, next);
  }
}

function applyLlmMergeEntityTransfers(entitiesById, pairResults = [], reviewedActivities = []) {
  const activityById = new Map(
    reviewedActivities.filter(a => a?.id).map(a => [a.id, a])
  );
  for (const res of pairResults) {
    if (res?.action !== 'merged' || !res.survivorId || !res.redundantId) continue;
    const redundantEntities = entitiesById.get(res.redundantId);
    if (!redundantEntities) continue;
    const survivorDoc = activityById.get(res.survivorId);
    const next = {
      organizer: isOrganizerCurated(survivorDoc) ? null : (redundantEntities.organizer || null),
      region: redundantEntities.region || null
    };
    entitiesById.set(res.survivorId, next);
    entitiesById.delete(res.redundantId);
  }
}

function collectSideEffectEntities(activitiesToWrite, entitiesById) {
  const organizersById = new Map();
  const regionsById = new Map();

  for (const act of activitiesToWrite) {
    if (!act?.id) continue;
    const entities = entitiesById.get(act.id);
    if (!entities) continue;
    if (entities.organizer?.id && !organizersById.has(entities.organizer.id)) {
      organizersById.set(entities.organizer.id, entities.organizer);
    }
    if (entities.region?.id && !regionsById.has(entities.region.id)) {
      regionsById.set(entities.region.id, entities.region);
    }
  }

  return {
    organizers: Array.from(organizersById.values()),
    regions: Array.from(regionsById.values())
  };
}

function upsertInList(list, item) {
  if (!item?.id) return;
  const idx = list.findIndex(entry => entry?.id === item.id);
  if (idx !== -1) list[idx] = item;
  else list.push(item);
}

/**
 * Creates a stateful per-run committer for Activity and Listing ingestion.
 *
 * @param {object} [options={}]
 * @returns {object}
 */
export function createActivityIngestionCommitter(options = {}) {
  const {
    activitiesCatalog = [],
    persistedActivityIds = null,
    adapter = null,
    persistSideEffectEntities = true,
    geminiClient = null,
    noLlm = false,
    dryRun = false,
    autoFlushSize = 0,
    logger = console,
    now = () => new Date().toISOString()
  } = options;

  let catalog = Array.isArray(activitiesCatalog)
    ? activitiesCatalog.map(doc => ({ ...doc }))
    : [];

  const persistedIds = persistedActivityIds instanceof Set
    ? new Set(persistedActivityIds)
    : Array.isArray(persistedActivityIds)
      ? new Set(persistedActivityIds.filter(Boolean))
      : new Set(catalog.filter(a => a?.id).map(a => a.id));

  const llmDuplicateReview = createEmptyLlmStats();
  let upsertedCount = 0;
  let deletedCount = 0;
  let prunedCount = 0;

  let queueTail = Promise.resolve();
  const enqueue = (task) => {
    const run = queueTail.then(task, task);
    queueTail = run.catch(() => {});
    return run;
  };

  const pendingStageBatch = [];
  const pendingCanonicalEntities = new Map();
  const committedActivities = [];

  async function persistBatch({
    activitiesToWrite = [],
    nonActivityItems = [],
    sideEffectOrganizers = [],
    sideEffectRegions = [],
    deleteIds = [],
    prunedActivitiesCount = 0
  }) {
    let batchUpserted = 0;
    let batchDeleted = 0;

    if (dryRun || !adapter) {
      return {
        upserted: 0,
        deleted: 0,
        pruned: 0
      };
    }

    const combinedListings = [...activitiesToWrite, ...nonActivityItems];
    const hasActivityUpsertMethod = typeof adapter.batchUpsertActivities === 'function'
      || typeof adapter.batchUpsertListings === 'function';

    if (
      !hasActivityUpsertMethod &&
      nonActivityItems.length === 0 &&
      typeof adapter.batchApplyActivityDeduplication === 'function' &&
      (activitiesToWrite.length > 0 || deleteIds.length > 0)
    ) {
      const dedupWriteRes = await adapter.batchApplyActivityDeduplication({
        updates: activitiesToWrite,
        deleteIds
      });
      batchUpserted += dedupWriteRes?.updated ?? activitiesToWrite.length;
      batchDeleted = dedupWriteRes?.deleted ?? deleteIds.length;
      for (const act of activitiesToWrite) {
        if (act?.id) persistedIds.add(act.id);
      }
      for (const delId of deleteIds) {
        persistedIds.delete(delId);
      }
    } else {
      if (combinedListings.length > 0) {
        let writeResult = null;
        if (nonActivityItems.length > 0 && typeof adapter.batchUpsertListings === 'function') {
          writeResult = await adapter.batchUpsertListings(combinedListings);
        } else if (activitiesToWrite.length > 0) {
          if (typeof adapter.batchUpsertActivities === 'function') {
            writeResult = await adapter.batchUpsertActivities(activitiesToWrite);
          } else if (typeof adapter.batchUpsertListings === 'function') {
            writeResult = await adapter.batchUpsertListings(activitiesToWrite);
          }
          if (nonActivityItems.length > 0 && typeof adapter.batchUpsertActivities === 'function') {
            const nonActRes = await adapter.batchUpsertActivities(nonActivityItems);
            batchUpserted += nonActRes?.upserted ?? nonActivityItems.length;
          }
        } else if (nonActivityItems.length > 0) {
          if (typeof adapter.batchUpsertListings === 'function') {
            writeResult = await adapter.batchUpsertListings(nonActivityItems);
          } else if (typeof adapter.batchUpsertActivities === 'function') {
            writeResult = await adapter.batchUpsertActivities(nonActivityItems);
          }
        }

        if (writeResult) {
          batchUpserted += writeResult.upserted ?? combinedListings.length;
        }
        for (const act of activitiesToWrite) {
          if (act?.id) persistedIds.add(act.id);
        }
      }

      if (deleteIds.length > 0) {
        if (typeof adapter.batchApplyActivityDeduplication === 'function') {
          const delResult = await adapter.batchApplyActivityDeduplication({
            updates: [],
            deleteIds
          });
          batchDeleted = delResult?.deleted ?? deleteIds.length;
          for (const delId of deleteIds) {
            persistedIds.delete(delId);
          }
        } else {
          logger?.warn?.(
            `[Ingestion Committer] Adapter lacks batchApplyActivityDeduplication; skipping ${deleteIds.length} deletion(s).`
          );
        }
      }
    }

    if (persistSideEffectEntities && sideEffectOrganizers.length > 0 && typeof adapter.batchUpsertOrganizers === 'function') {
      await adapter.batchUpsertOrganizers(sideEffectOrganizers);
    }

    if (persistSideEffectEntities && sideEffectRegions.length > 0 && typeof adapter.batchUpsertRegions === 'function') {
      await adapter.batchUpsertRegions(sideEffectRegions);
    }

    upsertedCount += batchUpserted;
    deletedCount += batchDeleted;
    prunedCount += prunedActivitiesCount;

    return {
      upserted: batchUpserted,
      deleted: batchDeleted,
      pruned: prunedActivitiesCount
    };
  }

  /**
   * Deduplicates, runs inline LLM duplicate review, optionally reconciles stale weekly
   * Activities, and persists Activities, non-Activity Listings, and side-effect entities.
   *
   * @param {object} [params={}]
   * @returns {Promise<{ upserted: number, deleted: number, pruned: number, activitiesToUpsert: Array<object>, deleteIds: Array<string> }>}
   */
  function commit({
    activities = [],
    nonActivityItems = [],
    canonicalEntitiesByActivityId = null,
    staleWeeklyCleanUrlSourceKeys = null
  } = {}) {
    return enqueue(async () => {
      const explicitEntities = normalizeEntitiesMap(canonicalEntitiesByActivityId);
      const entitiesById = seedEntitiesForActivities(activities, explicitEntities);

      let reviewedActivities = [];
      let llmDeleteIds = [];

      if (activities.length > 0) {
        const dedupResult = deduplicateActivities(activities, catalog);
        applyMergeEntityTransfers(entitiesById, dedupResult.merges);

        const reviewed = await reviewIngestionBorderlineDuplicates({
          activitiesToUpsert: dedupResult.activitiesToUpsert,
          catalog: dedupResult.catalog,
          existingIds: persistedIds,
          geminiClient,
          noLlm: Boolean(noLlm),
          now,
          logger
        });

        catalog = reviewed.catalog;
        reviewedActivities = reviewed.activitiesToUpsert;
        llmDeleteIds = reviewed.activityIdsToDelete;

        applyLlmMergeEntityTransfers(
          entitiesById,
          reviewed.llmReview?.pairResults,
          reviewedActivities
        );
        accumulateLlmStats(llmDuplicateReview, reviewed.llmReview?.stats);
      }

      const reviewedIds = new Set(reviewedActivities.filter(a => a?.id).map(a => a.id));
      let prunedToApply = [];
      let staleDeleteIds = [];

      if (staleWeeklyCleanUrlSourceKeys !== null && staleWeeklyCleanUrlSourceKeys !== undefined) {
        const staleReconciliation = reconcileStaleWeeklyActivities({
          existingActivities: catalog,
          cleanUrlSourceKeys: staleWeeklyCleanUrlSourceKeys
        });
        prunedToApply = staleReconciliation.prunedActivities.filter(
          a => a?.id && !reviewedIds.has(a.id)
        );
        staleDeleteIds = staleReconciliation.deleteIds;

        const prunedById = new Map(prunedToApply.map(a => [a.id, a]));
        const staleDeleteSet = new Set(staleDeleteIds.filter(id => id && !reviewedIds.has(id)));
        catalog = catalog
          .filter(doc => !staleDeleteSet.has(doc?.id))
          .map(doc => (doc?.id && prunedById.has(doc.id) ? prunedById.get(doc.id) : doc));
      }

      const deleteIds = Array.from(
        new Set([...staleDeleteIds, ...llmDeleteIds])
      ).filter(id => id && !reviewedIds.has(id));

      const activitiesToWrite = [...reviewedActivities, ...prunedToApply];
      const { organizers, regions } = collectSideEffectEntities(activitiesToWrite, entitiesById);

      const persisted = await persistBatch({
        activitiesToWrite,
        nonActivityItems,
        sideEffectOrganizers: organizers,
        sideEffectRegions: regions,
        deleteIds,
        prunedActivitiesCount: prunedToApply.length
      });

      return {
        ...persisted,
        activitiesToUpsert: activitiesToWrite,
        deleteIds,
        prunedIds: prunedToApply.map(a => a.id)
      };
    });
  }

  /**
   * Flushes any buffered `stage()` Activities through LLM duplicate review and Firestore persistence.
   *
   * @returns {Promise<{ upserted: number, deleted: number, pruned: number }>}
   */
  function flush() {
    return enqueue(async () => {
      if (pendingStageBatch.length === 0) {
        return { upserted: 0, deleted: 0, pruned: 0 };
      }

      const batch = pendingStageBatch.splice(0, pendingStageBatch.length);
      const batchEntities = new Map(pendingCanonicalEntities);
      pendingCanonicalEntities.clear();

      const reviewed = await reviewIngestionBorderlineDuplicates({
        activitiesToUpsert: batch,
        catalog,
        existingIds: persistedIds,
        geminiClient,
        noLlm: Boolean(noLlm),
        now,
        logger
      });

      catalog = reviewed.catalog;
      applyLlmMergeEntityTransfers(
        batchEntities,
        reviewed.llmReview?.pairResults,
        reviewed.activitiesToUpsert
      );
      accumulateLlmStats(llmDuplicateReview, reviewed.llmReview?.stats);

      const removedIds = new Set(
        batch
          .filter(item => item?.id && !reviewed.activitiesToUpsert.some(u => u.id === item.id))
          .map(item => item.id)
      );
      for (const delId of reviewed.activityIdsToDelete) {
        removedIds.add(delId);
      }
      if (removedIds.size > 0) {
        for (let i = committedActivities.length - 1; i >= 0; i--) {
          if (removedIds.has(committedActivities[i]?.id)) {
            committedActivities.splice(i, 1);
          }
        }
      }
      for (const updated of reviewed.activitiesToUpsert) {
        upsertInList(committedActivities, updated);
      }

      const { organizers, regions } = collectSideEffectEntities(
        reviewed.activitiesToUpsert,
        batchEntities
      );

      return persistBatch({
        activitiesToWrite: reviewed.activitiesToUpsert,
        sideEffectOrganizers: organizers,
        sideEffectRegions: regions,
        deleteIds: reviewed.activityIdsToDelete
      });
    });
  }

  /**
   * Immediately deduplicates a single Activity against the catalog, buffers it for
   * batched LLM duplicate review + persistence, and auto-flushes when `autoFlushSize` is reached.
   *
   * @param {object} activity
   * @param {{ canonicalEntities?: { organizer?: object | null, region?: object | null } | null }} [stageOptions={}]
   * @returns {Promise<{ activity: object | null }>}
   */
  async function stage(activity, { canonicalEntities = null } = {}) {
    if (!activity) return { activity: null };

    const explicitMap = new Map();
    if (activity.id && canonicalEntities) {
      explicitMap.set(activity.id, canonicalEntities);
    }
    const batchEntities = seedEntitiesForActivities([activity], explicitMap);

    const dedupResult = deduplicateActivities([activity], catalog);
    catalog = dedupResult.catalog;
    applyMergeEntityTransfers(batchEntities, dedupResult.merges);

    const deduped = dedupResult.activitiesToUpsert[0] || null;
    if (deduped) {
      if (deduped.id && batchEntities.has(deduped.id)) {
        pendingCanonicalEntities.set(deduped.id, batchEntities.get(deduped.id));
      } else if (deduped.id && !pendingCanonicalEntities.has(deduped.id)) {
        const extracted = extractCanonicalEntities(deduped);
        pendingCanonicalEntities.set(deduped.id, {
          organizer: extracted.organizer || null,
          region: extracted.region || null
        });
      }

      upsertInList(committedActivities, deduped);
      upsertInList(pendingStageBatch, deduped);

      if (autoFlushSize > 0 && pendingStageBatch.length >= autoFlushSize) {
        await flush();
      }
    }

    return { activity: deduped };
  }

  return {
    commit,
    stage,
    flush,
    getCatalog: () => catalog,
    getCommittedActivities: () => committedActivities,
    getStats: () => ({
      upsertedCount,
      deletedCount,
      prunedCount,
      llmDuplicateReview: { ...llmDuplicateReview }
    })
  };
}
