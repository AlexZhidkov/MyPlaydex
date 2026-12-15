/**
 * Tiered-autonomy LLM review pass for borderline `possible_duplicate` Activity pairs
 * (ADR 0017, Issue #78). Evaluates stored Firestore fields in small batches (~10 pairs),
 * auto-merging high/medium duplicates, symmetrically suppressing high/medium distinct pairs,
 * and persisting low-confidence rationale for /admin inspection.
 */

import { mergeNotDuplicateIds } from '../public/shared/listing-domain.js';
import {
  clearPossibleDuplicateFlag,
  compareActivitySurvivorOrder,
  extractSourceReferences,
  isSuppressedDuplicatePair,
  mergeClusterPair
} from './activity-deduplicator.js';
import { GEMINI_CIRCUIT_OPEN_CODE } from './gemini-flash-client.js';

export const DEFAULT_DUPLICATE_REVIEW_BATCH_SIZE = 10;

export const DUPLICATE_REVIEW_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    verdicts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pair_id: { type: 'STRING' },
          verdict: { type: 'STRING', enum: ['duplicate', 'distinct'] },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          reason: { type: 'STRING' }
        },
        required: ['pair_id', 'verdict', 'confidence', 'reason']
      }
    }
  },
  required: ['verdicts']
};

function compactValue(value) {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const items = value.map(compactValue).filter(item => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      const compacted = compactValue(entry);
      if (compacted !== undefined) {
        result[key] = compacted;
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return value;
}

export function summarizeActivityForDuplicateReview(activity = {}) {
  const description = typeof activity.description === 'string'
    ? activity.description.replace(/\s+/g, ' ').trim().slice(0, 400)
    : null;

  const scheduleSummary = activity.schedule
    ? compactValue({
        weekday: activity.schedule.weekday,
        start_date: activity.schedule.start_date,
        end_date: activity.schedule.end_date,
        start_time: activity.schedule.start_time,
        end_time: activity.schedule.end_time
      })
    : undefined;
  const schedule = scheduleSummary || (activity.schedule?.recurrence && activity.schedule.recurrence !== 'none')
    ? {
        recurrence: activity.schedule.recurrence || 'none',
        ...(scheduleSummary || {})
      }
    : undefined;

  return compactValue({
    id: activity.id,
    title: activity.title,
    description,
    category: activity.category,
    subcategory: activity.subcategory,
    schedule,
    venue: activity.venue
      ? {
          id: activity.venue.id,
          name: activity.venue.name,
          suburb: activity.venue.suburb,
          address: activity.venue.address
        }
      : undefined,
    organizer: activity.organizer
      ? {
          id: activity.organizer.id,
          name: activity.organizer.name
        }
      : undefined,
    cost: activity.cost
      ? {
          is_free: activity.cost.is_free,
          description: activity.cost.description
        }
      : undefined,
    demographics: activity.demographics,
    source: activity.source,
    source_url: activity.source_url
  }) || {};
}

export function buildDuplicatePairId(activityId, candidateId) {
  return `${activityId}::${candidateId}`;
}

export const DUPLICATE_REVIEW_SYSTEM_INSTRUCTION = [
  'You are reviewing borderline duplicate Activity pairs for MyPlaydex (an amateur sports, fitness, cultural, and community activity discovery platform in Greater Perth, Western Australia).',
  'Evaluate ONLY the stored Firestore fields provided in the user message. Do not assume or invent external page details.',
  '',
  'Rubric:',
  '- Return verdict "duplicate" for:',
  '  * Cross-source matches of the same Activity (e.g., listed on Eventbrite, Humanitix, Meetup, Facebook, council, venue, or organizer website).',
  '  * The same event cross-posted or scraped under different Organizer records (e.g., identical specific title, date, and Venue/Online or shared base URL with differing tracking parameters).',
  '  * Minor title, punctuation, or time/end-time wording variance for the same session at the same Venue.',
  '  * A dated occurrence of the same weekly recurring Activity at the same Venue and time.',
  '- Return verdict "distinct" for:',
  '  * Different Venues, branches, campuses, or suburbs (e.g., different branch names or location-specific timetable URLs such as /timetables/joondalup vs /timetables/claremont), even when the title, schedule, or parent organization is the same.',
  '  * Different skill levels (e.g., Beginner vs Intermediate/Advanced).',
  '  * Different age groups (e.g., Kids/Juniors vs Adults/Seniors).',
  '  * Different gender divisions (e.g., Men\'s vs Women\'s vs Mixed).',
  '  * Concurrent multi-room, multi-court, or separate-class sessions at the same Venue.',
  '  * Distinct dates of a multi-date series or separate sessions.',
  '- Confidence tiers:',
  '  * "high" or "medium": Stored fields clearly support "duplicate" or "distinct".',
  '  * "low": Stored fields are sparse, truncated, or ambiguous so a human Admin should inspect the external links.',
  '- Provide a concise 1-sentence reason for every pair.'
].join('\n');

function buildDuplicateReviewPrompt(pairs = []) {
  const serializedPairs = pairs.map((pair, idx) => ({
    pair_id: pair.pairId || buildDuplicatePairId(pair.activity?.id || idx, pair.candidate?.id || idx),
    activity_a: summarizeActivityForDuplicateReview(pair.activity),
    activity_b: summarizeActivityForDuplicateReview(pair.candidate)
  }));

  return [
    'Pairs JSON:',
    JSON.stringify(serializedPairs)
  ].join('\n');
}

function hasExistingDuplicateReview(doc, candidate, activityId, candidateId) {
  return (
    doc?.duplicate_review?.candidate_id === candidateId ||
    candidate?.duplicate_review?.candidate_id === activityId
  );
}

function chunkPairs(items, size) {
  const safeSize = Math.max(1, Math.floor(size || DEFAULT_DUPLICATE_REVIEW_BATCH_SIZE));
  const chunks = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

function buildPairResult({
  pairId,
  doc,
  candidate,
  verdict = null,
  confidence = null,
  reason = '',
  action,
  extra = {}
}) {
  return {
    pairId: pairId || buildDuplicatePairId(doc.id, candidate.id),
    activityId: doc.id,
    candidateId: candidate.id,
    title: doc.title || '',
    candidateTitle: candidate.title || '',
    verdict,
    confidence,
    reason,
    action,
    ...extra
  };
}

function flagLowConfidencePair({ doc, candidate, verdict, reason, model, reviewedAt, state }) {
  const updatedDoc = {
    ...doc,
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: candidate.id,
    duplicate_review: {
      verdict,
      confidence: 'low',
      reason,
      candidate_id: candidate.id,
      model: model || null,
      reviewed_at: reviewedAt
    }
  };
  state.catalogById.set(updatedDoc.id, updatedDoc);
  state.updatesById.set(updatedDoc.id, updatedDoc);
  state.stats.flaggedForAdmin += 1;
  return buildPairResult({
    pairId: buildDuplicatePairId(doc.id, candidate.id),
    doc,
    candidate,
    verdict,
    confidence: 'low',
    reason,
    action: 'flagged_for_admin'
  });
}

function applyDuplicateVerdict({ pairId, doc, candidate, confidence, reason, state }) {
  const [survivor, redundant] = compareActivitySurvivorOrder(doc, candidate) <= 0
    ? [doc, candidate]
    : [candidate, doc];

  let merged = mergeClusterPair(survivor, redundant);
  if (merged.review_reason === 'possible_duplicate' || merged.duplicate_candidate_id === redundant.id) {
    merged = clearPossibleDuplicateFlag(merged);
  }

  state.catalogById.set(survivor.id, merged);
  state.updatesById.set(survivor.id, merged);
  state.catalogById.delete(redundant.id);
  state.updatesById.delete(redundant.id);
  state.deleteIds.add(redundant.id);
  state.mergedInto.set(redundant.id, survivor.id);

  state.llmClusters.push({
    survivorId: survivor.id,
    title: merged.title || '',
    redundantIds: [redundant.id],
    primarySourceUrl: merged.source_url || null,
    verified: Boolean(merged.verified),
    recurrence: merged.schedule?.recurrence || 'none',
    sources: merged.sources || extractSourceReferences(merged),
    sourceKeys: merged.source_keys || [],
    resolvedByLlm: true
  });
  state.stats.merged += 1;

  return buildPairResult({
    pairId,
    doc,
    candidate,
    verdict: 'duplicate',
    confidence,
    reason,
    action: 'merged',
    extra: { survivorId: survivor.id, redundantId: redundant.id }
  });
}

function applyDistinctVerdict({ pairId, doc, candidate, confidence, reason, state }) {
  const clearedDoc = (doc.review_reason === 'possible_duplicate' || doc.duplicate_candidate_id === candidate.id)
    ? clearPossibleDuplicateFlag(doc)
    : { ...doc, duplicate_review: null };
  clearedDoc.not_duplicate_of = mergeNotDuplicateIds(doc.not_duplicate_of, candidate.id, doc.id);

  const shouldClearCandidateFlag =
    candidate.duplicate_candidate_id === doc.id ||
    (candidate.review_reason === 'possible_duplicate' && !candidate.duplicate_candidate_id);
  const updatedCandidate = shouldClearCandidateFlag
    ? clearPossibleDuplicateFlag(candidate)
    : { ...candidate };
  updatedCandidate.not_duplicate_of = mergeNotDuplicateIds(candidate.not_duplicate_of, doc.id, candidate.id);

  state.catalogById.set(clearedDoc.id, clearedDoc);
  state.updatesById.set(clearedDoc.id, clearedDoc);
  state.catalogById.set(updatedCandidate.id, updatedCandidate);
  state.updatesById.set(updatedCandidate.id, updatedCandidate);

  state.stats.markedDistinct += 1;
  return buildPairResult({
    pairId,
    doc,
    candidate,
    verdict: 'distinct',
    confidence,
    reason,
    action: 'marked_distinct'
  });
}

/**
 * Runs a batched Gemini structured-JSON review pass over borderline `possible_duplicate`
 * pairs from a deduplication plan, applying tiered autonomy verdicts.
 *
 * @param {object} params
 * @param {object} params.plan - Output from `planActivityDeduplication`
 * @param {Array<object>} [params.activities=[]] - Original scanned /activities
 * @param {object|null} [params.geminiClient=null] - Gemini Flash client
 * @param {boolean} [params.recheck=false] - Re-evaluate pairs with persisted `duplicate_review`
 * @param {number} [params.batchSize=10] - Pairs per Gemini request
 * @param {Function} [params.now] - Returns ISO timestamp string
 * @param {object} [params.logger=console]
 * @returns {Promise<object>} Updated plan + `llmReview` summary
 */
export async function reviewBorderlineDuplicatePairs({
  plan,
  activities = [],
  geminiClient = null,
  recheck = false,
  batchSize = DEFAULT_DUPLICATE_REVIEW_BATCH_SIZE,
  now = () => new Date().toISOString(),
  logger = console
} = {}) {
  const baseBorderline = Array.isArray(plan?.borderlinePairs) ? plan.borderlinePairs : [];
  const baseUpdates = Array.isArray(plan?.activitiesToUpdate) ? plan.activitiesToUpdate : [];
  const baseDeletes = Array.isArray(plan?.activityIdsToDelete) ? plan.activityIdsToDelete : [];
  const baseClusters = Array.isArray(plan?.clusters) ? plan.clusters : [];

  const stats = {
    candidates: baseBorderline.length,
    evaluated: 0,
    batches: 0,
    failedBatches: 0,
    skippedExistingReview: 0,
    merged: 0,
    markedDistinct: 0,
    flaggedForAdmin: 0,
    noVerdict: 0
  };

  if (!geminiClient || baseBorderline.length === 0) {
    return {
      ...plan,
      llmReview: {
        enabled: Boolean(geminiClient),
        model: geminiClient?.model || null,
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        pairResults: [],
        errors: [],
        stats
      }
    };
  }

  const catalogById = new Map();
  for (const act of activities) {
    if (act?.id) catalogById.set(act.id, { ...act });
  }
  for (const upd of baseUpdates) {
    if (upd?.id) catalogById.set(upd.id, { ...upd });
  }
  for (const delId of baseDeletes) {
    catalogById.delete(delId);
  }

  const state = {
    catalogById,
    updatesById: new Map(baseUpdates.filter(u => u?.id).map(u => [u.id, { ...u }])),
    deleteIds: new Set(baseDeletes),
    mergedInto: new Map(),
    llmClusters: [],
    stats
  };

  function resolveLiveId(id) {
    let cur = id;
    const seen = new Set();
    while (cur && state.mergedInto.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = state.mergedInto.get(cur);
    }
    return cur;
  }

  const pairResults = [];
  const eligiblePairs = [];
  const seenUnorderedPairs = new Set();

  for (const pair of baseBorderline) {
    const activityId = pair?.activityId;
    const candidateId = pair?.candidateId;
    if (!activityId || !candidateId || activityId === candidateId) continue;

    const unorderedKey = [activityId, candidateId].sort().join('::');
    if (seenUnorderedPairs.has(unorderedKey)) continue;
    seenUnorderedPairs.add(unorderedKey);

    const doc = state.catalogById.get(activityId);
    const candidate = state.catalogById.get(candidateId);
    if (!doc || !candidate || isSuppressedDuplicatePair(doc, candidate)) continue;

    const pairId = buildDuplicatePairId(activityId, candidateId);
    if (!recheck && hasExistingDuplicateReview(doc, candidate, activityId, candidateId)) {
      stats.skippedExistingReview += 1;
      pairResults.push(buildPairResult({
        pairId,
        doc,
        candidate,
        verdict: doc.duplicate_review?.verdict || candidate.duplicate_review?.verdict || null,
        confidence: doc.duplicate_review?.confidence || candidate.duplicate_review?.confidence || 'low',
        reason: doc.duplicate_review?.reason || candidate.duplicate_review?.reason || '',
        action: 'skipped_existing_review'
      }));
      continue;
    }

    eligiblePairs.push({ pairId, activityId, candidateId, activity: doc, candidate });
  }

  const errors = [];
  const initialBreaker = geminiClient?.getCircuitBreakerState?.();
  let circuitBreakerTripped = Boolean(initialBreaker?.tripped);
  let circuitBreakerReason = initialBreaker?.reason ?? null;

  if (!circuitBreakerTripped) {
    for (const batch of chunkPairs(eligiblePairs, batchSize)) {
      const currentBreaker = geminiClient?.getCircuitBreakerState?.();
      if (currentBreaker?.tripped) {
        circuitBreakerTripped = true;
        circuitBreakerReason = currentBreaker.reason ?? circuitBreakerReason;
        break;
      }

      let response;
      try {
        response = await geminiClient.generateStructuredJson({
          systemInstruction: DUPLICATE_REVIEW_SYSTEM_INSTRUCTION,
          prompt: buildDuplicateReviewPrompt(batch),
          responseSchema: DUPLICATE_REVIEW_RESPONSE_SCHEMA,
          contextLabel: `duplicate-review (${batch.length} pairs)`
        });
        stats.batches += 1;
      } catch (err) {
        if (err?.code === GEMINI_CIRCUIT_OPEN_CODE) {
          circuitBreakerTripped = true;
          circuitBreakerReason = err.circuitBreakerReason || geminiClient?.getCircuitBreakerState?.()?.reason || circuitBreakerReason;
          break;
        }

        stats.failedBatches += 1;
        const breakerAfterErr = geminiClient?.getCircuitBreakerState?.();
        const tripped = Boolean(breakerAfterErr?.tripped || err?.circuitBreakerTripped);
        const reason = breakerAfterErr?.reason || err?.circuitBreakerReason || 'transient_error';
        errors.push({
          message: err?.message || String(err),
          status: err?.status ?? null,
          tripCircuitBreaker: tripped,
          reason
        });
        logger?.warn?.(
          `[Dedupe LLM] Batch review failed (${reason}): ${err?.message || err}`
        );
        if (tripped) {
          circuitBreakerTripped = true;
          circuitBreakerReason = reason;
          logger?.warn?.(
            `[Dedupe LLM] Circuit breaker active (${reason}); skipping remaining batches.`
          );
          break;
        }
        continue;
      }

      const verdictsByPairId = new Map(
        (Array.isArray(response?.verdicts) ? response.verdicts : [])
          .filter(v => v && typeof v.pair_id === 'string')
          .map(v => [v.pair_id, v])
      );

      const reviewedAt = now();

      for (const pair of batch) {
        const activityId = resolveLiveId(pair.activityId);
        const candidateId = resolveLiveId(pair.candidateId);
        if (!activityId || !candidateId || activityId === candidateId) continue;

        const doc = state.catalogById.get(activityId);
        const candidate = state.catalogById.get(candidateId);
        if (!doc || !candidate) continue;

        const verdictObj = verdictsByPairId.get(pair.pairId);
        const verdict = verdictObj?.verdict;
        const confidence = verdictObj?.confidence;
        const reason = typeof verdictObj?.reason === 'string' ? verdictObj.reason.trim() : '';

        if (
          (verdict !== 'duplicate' && verdict !== 'distinct') ||
          (confidence !== 'high' && confidence !== 'medium' && confidence !== 'low')
        ) {
          stats.noVerdict += 1;
        pairResults.push(buildPairResult({ pairId: pair.pairId, doc, candidate, action: 'no_verdict' }));
        continue;
      }

      stats.evaluated += 1;

      if (confidence === 'low') {
        pairResults.push(flagLowConfidencePair({
          doc,
          candidate,
          verdict,
          reason,
          model: geminiClient.model,
          reviewedAt,
          state
        }));
      } else if (verdict === 'duplicate') {
        pairResults.push(applyDuplicateVerdict({
          pairId: pair.pairId,
          doc,
          candidate,
          confidence,
          reason,
          state
        }));
      } else {
        pairResults.push(applyDistinctVerdict({
          pairId: pair.pairId,
          doc,
          candidate,
          confidence,
          reason,
          state
        }));
      }
    }
  }
  }

  const finalClusters = [...baseClusters, ...state.llmClusters];
  const finalUpdates = Array.from(state.updatesById.values());
  const finalDeleteIds = Array.from(state.deleteIds);

  return {
    ...plan,
    clusters: finalClusters,
    activitiesToUpdate: finalUpdates,
    activityIdsToDelete: finalDeleteIds,
    stats: {
      ...(plan?.stats || {}),
      clusters: finalClusters.length,
      mergedDocuments: finalDeleteIds.length,
      deletedDocuments: finalDeleteIds.length,
      unchanged: Math.max(0, state.catalogById.size - state.updatesById.size)
    },
    llmReview: {
      enabled: true,
      model: geminiClient.model || null,
      circuitBreakerTripped,
      circuitBreakerReason,
      pairResults,
      errors,
      stats
    }
  };
}

/**
 * Runs an inline Gemini duplicate-review pass over newly flagged `possible_duplicate`
 * Activities at the end of an ingestion/sync pipeline, before Firestore writes.
 *
 * @param {object} [params={}]
 * @param {Array<object>} [params.activitiesToUpsert=[]]
 * @param {Array<object>} [params.catalog=[]]
 * @param {Set<string>|Array<string>} [params.existingIds=[]]
 * @param {object|null} [params.geminiClient=null]
 * @param {boolean} [params.noLlm=false]
 * @param {number} [params.batchSize=10]
 * @param {Function} [params.now]
 * @param {object} [params.logger=console]
 * @returns {Promise<{ activitiesToUpsert: Array<object>, activityIdsToDelete: Array<string>, catalog: Array<object>, llmReview: object }>}
 */
export async function reviewIngestionBorderlineDuplicates({
  activitiesToUpsert = [],
  catalog = [],
  existingIds = [],
  geminiClient = null,
  noLlm = false,
  batchSize = DEFAULT_DUPLICATE_REVIEW_BATCH_SIZE,
  now = () => new Date().toISOString(),
  logger = console
} = {}) {
  const catalogById = new Map();
  for (const doc of catalog) {
    if (doc?.id) catalogById.set(doc.id, doc);
  }

  const borderlinePairs = [];
  for (const doc of activitiesToUpsert) {
    if (
      doc?.id &&
      doc.review_reason === 'possible_duplicate' &&
      doc.duplicate_candidate_id &&
      doc.duplicate_candidate_id !== doc.id &&
      catalogById.has(doc.duplicate_candidate_id)
    ) {
      borderlinePairs.push({
        activityId: doc.id,
        title: doc.title || '',
        candidateId: doc.duplicate_candidate_id,
        candidateTitle: catalogById.get(doc.duplicate_candidate_id)?.title || '',
        alreadyFlagged: false
      });
    }
  }

  const activeClient =
    !noLlm &&
    geminiClient &&
    typeof geminiClient.generateStructuredJson === 'function'
      ? geminiClient
      : null;

  if (!activeClient || borderlinePairs.length === 0) {
    return {
      activitiesToUpsert,
      activityIdsToDelete: [],
      catalog,
      llmReview: {
        enabled: Boolean(activeClient),
        model: activeClient?.model || null,
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        pairResults: [],
        errors: [],
        stats: {
          candidates: borderlinePairs.length,
          evaluated: 0,
          batches: 0,
          failedBatches: 0,
          skippedExistingReview: 0,
          merged: 0,
          markedDistinct: 0,
          flaggedForAdmin: 0,
          noVerdict: 0
        }
      }
    };
  }

  const reviewedPlan = await reviewBorderlineDuplicatePairs({
    plan: {
      borderlinePairs,
      activitiesToUpdate: [],
      activityIdsToDelete: [],
      clusters: [],
      stats: {}
    },
    activities: catalog,
    geminiClient: activeClient,
    recheck: false,
    batchSize,
    now,
    logger
  });

  const nextUpsertMap = new Map(
    activitiesToUpsert.filter(doc => doc?.id).map(doc => [doc.id, doc])
  );
  const nextCatalogMap = new Map(
    catalog.filter(doc => doc?.id).map(doc => [doc.id, doc])
  );

  for (const delId of reviewedPlan.activityIdsToDelete || []) {
    nextUpsertMap.delete(delId);
    nextCatalogMap.delete(delId);
  }

  for (const updatedDoc of reviewedPlan.activitiesToUpdate || []) {
    if (!updatedDoc?.id) continue;
    nextUpsertMap.set(updatedDoc.id, updatedDoc);
    nextCatalogMap.set(updatedDoc.id, updatedDoc);
  }

  const existingIdSet = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const activityIdsToDelete = (reviewedPlan.activityIdsToDelete || []).filter(id => existingIdSet.has(id));

  const llmStats = reviewedPlan.llmReview?.stats || {};
  if ((llmStats.candidates ?? 0) > 0) {
    logger?.log?.(
      `[Dedupe LLM] Reviewed ${llmStats.evaluated ?? 0}/${llmStats.candidates} borderline pair(s): merged=${llmStats.merged ?? 0}, distinct=${llmStats.markedDistinct ?? 0}, admin=${llmStats.flaggedForAdmin ?? 0}, failedBatches=${llmStats.failedBatches ?? 0}`
    );
  }

  return {
    activitiesToUpsert: Array.from(nextUpsertMap.values()),
    activityIdsToDelete,
    catalog: Array.from(nextCatalogMap.values()),
    llmReview: reviewedPlan.llmReview
  };
}
