/**
 * Deep Activity Ingestion Committer
 * Owns per-run Activity catalog state, deterministic deduplication, inline Gemini
 * duplicate review, side-effect Organizer/Region extraction, optional stale-weekly
 * reconciliation, serialized queueing, and Firestore batch persistence.
 */

import {
  deduplicateActivities,
  deduplicateAndReviewIngestion,
  reconcileDanglingDuplicateReferences,
  reconcileStaleWeeklyActivities,
  reviewStagedActivities
} from './activity-deduplicator.js';
import {
  accumulateClassificationStats,
  classifyActivitiesBatch,
  createEmptyClassificationStats
} from './activity-classifier.js';
import { extractCanonicalEntities } from './sanitizer.js';

export function createEmptyLlmStats() {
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

function buildMergedIntoMap(merges = []) {
  const map = new Map();
  for (const merge of merges || []) {
    if (merge?.incomingId && merge?.survivorId && merge.incomingId !== merge.survivorId) {
      map.set(merge.incomingId, merge.survivorId);
    }
  }
  return map;
}

function mergeActivityUpdatesById(baseList = [], extraList = []) {
  const byId = new Map();
  for (const act of baseList) {
    if (act?.id) byId.set(act.id, act);
  }
  for (const act of extraList) {
    if (act?.id) byId.set(act.id, act);
  }
  return Array.from(byId.values());
}

function applyMergeEntityTransfers(entitiesById, merges = []) {
  for (const merge of merges) {
    if (!merge?.survivorId) continue;
    const incomingEntities = merge.incomingId ? entitiesById.get(merge.incomingId) : null;
    const survivorEntities = entitiesById.get(merge.survivorId);
    const source = incomingEntities || survivorEntities;
    if (source) {
      const next = {
        organizer: merge.survivorWasCurated ? null : (source.organizer || null),
        region: source.region || null
      };
      entitiesById.set(merge.survivorId, next);
    }
    if (merge.incomingId && merge.incomingId !== merge.survivorId) {
      entitiesById.delete(merge.incomingId);
    }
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
    venueResolver = null,
    persistSideEffectEntities = true,
    geminiClient = null,
    decisionClient = null,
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

  const persistedVenueIds = new Set();
  const llmDuplicateReview = createEmptyLlmStats();
  const classificationStats = createEmptyClassificationStats();
  const preExistingById = new Map(
    catalog.filter(a => a?.id).map(a => [a.id, a])
  );
  let upsertedCount = 0;
  let upsertedVenuesCount = 0;
  let deletedCount = 0;
  let prunedCount = 0;

  let queueTail = Promise.resolve();
  const enqueue = (task) => {
    const run = queueTail.then(task, task);
    queueTail = run.catch(() => {});
    return run;
  };

  const pendingStageBatch = [];
  const pendingStageMerges = [];
  const pendingCanonicalEntities = new Map();
  const committedActivities = [];

  async function classifyOutgoingActivities(list = []) {
    if (!list.length || !decisionClient || noLlm) {
      return list;
    }
    const { activities: classified, stats } = await classifyActivitiesBatch(list, {
      decisionClient,
      existingById: preExistingById,
      logger,
      now
    });
    accumulateClassificationStats(classificationStats, stats);
    for (const act of classified) {
      if (act?.id) {
        upsertInList(catalog, act);
        preExistingById.set(act.id, act);
      }
    }
    return classified;
  }

  function drainNewVenues(explicitVenues = []) {
    const candidates = [
      ...(venueResolver?.getCreatedVenues?.() || []),
      ...(Array.isArray(explicitVenues) ? explicitVenues : [])
    ];
    const seen = new Map();
    for (const venue of candidates) {
      if (!venue?.id || persistedVenueIds.has(venue.id) || seen.has(venue.id)) continue;
      seen.set(venue.id, venue);
    }
    return Array.from(seen.values());
  }

  async function persistBatch({
    activitiesToWrite = [],
    nonActivityItems = [],
    sideEffectOrganizers = [],
    sideEffectRegions = [],
    venuesToWrite = [],
    deleteIds = [],
    prunedActivitiesCount = 0
  }) {
    if (dryRun || !adapter) {
      return {
        upserted: 0,
        upsertedVenues: 0,
        deleted: 0,
        pruned: 0
      };
    }

    let batchUpserted = 0;
    let batchUpsertedVenues = 0;
    let batchDeleted = 0;

    if (nonActivityItems.length > 0) {
      const combinedListings = [...activitiesToWrite, ...nonActivityItems];
      const writeResult = await adapter.batchUpsertListings(combinedListings);
      batchUpserted += writeResult?.upserted ?? combinedListings.length;
    } else if (activitiesToWrite.length > 0) {
      const writeResult = await adapter.batchUpsertActivities(activitiesToWrite);
      batchUpserted += writeResult?.upserted ?? activitiesToWrite.length;
    }

    for (const act of activitiesToWrite) {
      if (act?.id) persistedIds.add(act.id);
    }

    if (deleteIds.length > 0) {
      const delResult = await adapter.batchApplyActivityDeduplication({
        updates: [],
        deleteIds
      });
      batchDeleted = delResult?.deleted ?? deleteIds.length;
      for (const delId of deleteIds) {
        persistedIds.delete(delId);
      }
    }

    if (persistSideEffectEntities && sideEffectOrganizers.length > 0) {
      await adapter.batchUpsertOrganizers(sideEffectOrganizers);
    }

    if (persistSideEffectEntities && sideEffectRegions.length > 0) {
      await adapter.batchUpsertRegions(sideEffectRegions);
    }

    if (venuesToWrite.length > 0) {
      const venueRes = await adapter.batchUpsertVenues(venuesToWrite);
      batchUpsertedVenues = venueRes?.upserted ?? venuesToWrite.length;
      for (const venue of venuesToWrite) {
        if (venue?.id) persistedVenueIds.add(venue.id);
      }
    }

    upsertedCount += batchUpserted;
    upsertedVenuesCount += batchUpsertedVenues;
    deletedCount += batchDeleted;
    prunedCount += prunedActivitiesCount;

    return {
      upserted: batchUpserted,
      upsertedVenues: batchUpsertedVenues,
      deleted: batchDeleted,
      pruned: prunedActivitiesCount
    };
  }

  /**
   * Deduplicates, runs inline LLM duplicate review, optionally reconciles stale weekly
   * Activities, and persists Activities, non-Activity Listings, Venues, and side-effect entities.
   *
   * @param {object} [params={}]
   * @returns {Promise<{ upserted: number, upsertedVenues: number, deleted: number, pruned: number, activitiesToUpsert: Array<object>, deleteIds: Array<string>, prunedIds: Array<string> }>}
   */
  function commit({
    activities = [],
    nonActivityItems = [],
    venues = [],
    canonicalEntitiesByActivityId = null,
    staleWeeklyCleanUrlSourceKeys = null
  } = {}) {
    return enqueue(async () => {
      const explicitEntities = normalizeEntitiesMap(canonicalEntitiesByActivityId);
      const entitiesById = seedEntitiesForActivities(activities, explicitEntities);

      let reviewedActivities = [];
      let llmDeleteIds = [];
      let reviewedMerges = [];

      if (activities.length > 0) {
        const reviewed = await deduplicateAndReviewIngestion({
          incoming: activities,
          catalog,
          persistedIds,
          decisionClient,
          geminiClient,
          noLlm: Boolean(noLlm),
          now,
          logger
        });

        catalog = reviewed.catalog;
        reviewedActivities = reviewed.activitiesToUpsert;
        llmDeleteIds = reviewed.deleteIds;
        reviewedMerges = reviewed.merges || [];

        applyMergeEntityTransfers(entitiesById, reviewedMerges);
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

      const danglingReconciled = reconcileDanglingDuplicateReferences({
        catalog,
        mergedInto: buildMergedIntoMap(reviewedMerges),
        deletedIds: new Set(deleteIds)
      });
      catalog = danglingReconciled.catalog;

      const mergedOutgoing = mergeActivityUpdatesById(
        [...reviewedActivities, ...prunedToApply],
        danglingReconciled.updatedActivities
      );
      const activitiesToWrite = await classifyOutgoingActivities(mergedOutgoing);
      const { organizers, regions } = collectSideEffectEntities(activitiesToWrite, entitiesById);
      const venuesToWrite = drainNewVenues(venues);

      const persisted = await persistBatch({
        activitiesToWrite,
        nonActivityItems,
        sideEffectOrganizers: organizers,
        sideEffectRegions: regions,
        venuesToWrite,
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
   * Flushes any buffered `stage()` Activities and newly created Venues through LLM duplicate
   * review and Firestore persistence.
   *
   * @returns {Promise<{ upserted: number, upsertedVenues: number, deleted: number, pruned: number }>}
   */
  function flush() {
    return enqueue(async () => {
      const venuesToWrite = drainNewVenues();

      if (pendingStageBatch.length === 0) {
        if (venuesToWrite.length === 0) {
          return { upserted: 0, upsertedVenues: 0, deleted: 0, pruned: 0 };
        }
        return persistBatch({ venuesToWrite });
      }

      const batch = pendingStageBatch.splice(0, pendingStageBatch.length);
      const batchEntities = new Map(pendingCanonicalEntities);
      pendingCanonicalEntities.clear();

      const staged = await reviewStagedActivities({
        stagedActivities: batch,
        catalog,
        persistedIds,
        decisionClient,
        geminiClient,
        noLlm: Boolean(noLlm),
        now,
        logger
      });

      const stagedMerges = pendingStageMerges.splice(0, pendingStageMerges.length);
      const danglingReconciled = reconcileDanglingDuplicateReferences({
        catalog: staged.catalog,
        mergedInto: buildMergedIntoMap([...stagedMerges, ...(staged.merges || [])]),
        deletedIds: new Set(staged.deleteIds)
      });
      catalog = danglingReconciled.catalog;
      applyMergeEntityTransfers(batchEntities, staged.merges);
      accumulateLlmStats(llmDuplicateReview, staged.llmReview?.stats);

      const mergedStaged = mergeActivityUpdatesById(
        staged.activitiesToUpsert,
        danglingReconciled.updatedActivities
      );

      const removedIds = new Set(
        batch
          .filter(item => item?.id && !mergedStaged.some(u => u.id === item.id))
          .map(item => item.id)
      );
      for (const delId of staged.deleteIds) {
        removedIds.add(delId);
      }
      if (removedIds.size > 0) {
        for (let i = committedActivities.length - 1; i >= 0; i--) {
          if (removedIds.has(committedActivities[i]?.id)) {
            committedActivities.splice(i, 1);
          }
        }
      }
      const classifiedStaged = await classifyOutgoingActivities(mergedStaged);

      const { organizers, regions } = collectSideEffectEntities(
        classifiedStaged,
        batchEntities
      );

      for (const updated of classifiedStaged) {
        upsertInList(committedActivities, updated);
      }

      return persistBatch({
        activitiesToWrite: classifiedStaged,
        sideEffectOrganizers: organizers,
        sideEffectRegions: regions,
        venuesToWrite,
        deleteIds: staged.deleteIds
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
    if (Array.isArray(dedupResult.merges) && dedupResult.merges.length > 0) {
      pendingStageMerges.push(...dedupResult.merges);
    }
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
      upsertedVenuesCount,
      deletedCount,
      prunedCount,
      llmDuplicateReview: { ...llmDuplicateReview },
      classification: { ...classificationStats }
    })
  };
}
