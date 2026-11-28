/**
 * Tiered-autonomy LLM review pass for borderline `possible_duplicate` Activity pairs
 * (ADR 0017, Issue #78). Evaluates stored Firestore fields in small batches (~10 pairs),
 * auto-merging high/medium duplicates, symmetrically suppressing high/medium distinct pairs,
 * and persisting low-confidence rationale for /admin inspection.
 */

import { mergeNotDuplicateIds } from '../public/shared/listing-domain.js';
import {
  compareActivitySurvivorOrder,
  extractSourceReferences,
  isSuppressedDuplicatePair,
  mergeClusterPair
} from './activity-deduplicator.js';
import { buildDuplicatePairId, classifyGeminiError } from './gemini-flash-client.js';

export const DEFAULT_DUPLICATE_REVIEW_BATCH_SIZE = 10;

function hasExistingDuplicateReview(doc, candidate, activityId, candidateId) {
  return (
    doc?.duplicate_review?.candidate_id === candidateId ||
    candidate?.duplicate_review?.candidate_id === activityId
  );
}

function resolveRemainingReviewReason(doc) {
  if (doc?.review_reason && doc.review_reason !== 'possible_duplicate') {
    return doc.review_reason;
  }
  if (doc?.venue?.resolution_status === 'unmatched') return 'unmatched_venue';
  if (doc?.venue?.resolution_status === 'fallback_centroid') return 'fallback_venue';
  if (doc?.organizer?.resolution_status === 'unmatched') return 'unmatched_organizer';
  if (doc?.organizer?.resolution_status === 'uncertain') return 'uncertain_organizer_match';
  if (!doc?.schedule?.start_time) return 'missing_start_time';
  return null;
}

/**
 * Clears `possible_duplicate` metadata on an Activity, only clearing `needs_review`
 * when no other review reason applies.
 *
 * @param {object} doc
 * @returns {object}
 */
function clearPossibleDuplicateFlag(doc) {
  const next = {
    ...doc,
    duplicate_candidate_id: null,
    duplicate_review: null
  };

  if (doc?.needs_review === false) {
    next.needs_review = false;
    next.review_reason = null;
    return next;
  }

  const remainingReason = resolveRemainingReviewReason(doc);
  if (remainingReason) {
    next.needs_review = true;
    next.review_reason = remainingReason;
  } else {
    next.needs_review = false;
    next.review_reason = null;
  }
  return next;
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
  let circuitBreakerTripped = false;
  let circuitBreakerReason = null;

  for (const batch of chunkPairs(eligiblePairs, batchSize)) {
    let response;
    try {
      response = await geminiClient.reviewDuplicateActivityPairs({ pairs: batch });
      stats.batches += 1;
    } catch (err) {
      stats.failedBatches += 1;
      const classification = classifyGeminiError(err);
      errors.push({ message: err?.message || String(err), ...classification });
      logger?.warn?.(
        `[Dedupe LLM] Batch review failed (${classification.reason}): ${err?.message || err}`
      );
      if (classification.tripCircuitBreaker) {
        circuitBreakerTripped = true;
        circuitBreakerReason = classification.reason;
        logger?.warn?.(
          `[Dedupe LLM] Tripping circuit breaker (${classification.reason}); skipping remaining batches.`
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
