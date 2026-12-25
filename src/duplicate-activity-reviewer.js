/**
 * Tiered-autonomy Gemini Decision 2 review pass for borderline `possible_duplicate`
 * Activity pairs (ADR 0022). Evaluates stored Firestore fields + pre-computed comparison
 * signals via single-pair `/v1beta/decisions` calls with bounded concurrency,
 * auto-merging high-probability duplicates, symmetrically suppressing low-probability
 * distinct pairs, and persisting deterministic signal summaries for /admin inspection.
 */

import { DAY_NAMES, computeScheduleDayOfWeek, mergeNotDuplicateIds } from '../public/shared/listing-domain.js';
import { tokenizeNormalized } from './entity-matcher.js';
import { getStatedOrganizer } from './sanitizer.js';
import { DECISION_CIRCUIT_OPEN_CODE } from './gemini-decision-client.js';
import { GEMINI_CIRCUIT_OPEN_CODE } from './gemini-flash-client.js';

export const DEFAULT_DUPLICATE_REVIEW_CONCURRENCY = 6;
export const DEFAULT_DUPLICATE_MERGE_THRESHOLD = 0.75;
export const DEFAULT_DUPLICATE_DISTINCT_THRESHOLD = 0.20;

export const DUPLICATE_DECISION_QUESTIONS = Object.freeze({
  is_duplicate: {
    type: 'noul',
    instructions: [
      'Determine whether Activity A and Activity B represent the SAME real-world Activity session based ONLY on the provided fields and comparison signals.',
      'Answer YES (duplicate) for: cross-source Listings of the same Activity (Eventbrite, Humanitix, Meetup, Facebook, council, Venue, Organizer website); same Activity listed under different Organizer records with identical/matching Venue and time; shorthand Venue names pairing a brand name with a suburb matching the other Venue\'s name/suburb/address (e.g. "Cobblers Falcon" vs "Cobblers Tavern" located in Falcon) when title and time match; minor title, punctuation, or end-time wording variance at the same Venue; or a dated occurrence of the same weekly recurring Activity at the same Venue and time.',
      'Answer NO (distinct) for: different Venues, branches, campuses, or suburbs even with the same title/Organizer; different skill levels (Beginner vs Intermediate/Advanced); different age groups (Kids/Juniors vs Adults/Seniors); different gender divisions (Men vs Women vs Mixed); concurrent multi-room, multi-court, or separate-class sessions at the same Venue; or distinct dates of a series.'
    ].join(' '),
    criteria: {
      true_description: 'Activity A and Activity B are the same real-world Activity session (or a dated occurrence of the exact same weekly recurring Activity).',
      false_description: 'Activity A and Activity B are distinct sessions, classes, skill/age/gender divisions, branches, suburbs, or Venues.'
    }
  }
});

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

  const dayOfWeek = activity.schedule ? computeScheduleDayOfWeek(activity.schedule) : null;
  const weekday = dayOfWeek !== null ? DAY_NAMES[dayOfWeek] : activity.schedule?.weekday;

  const scheduleSummary = activity.schedule
    ? compactValue({
        weekday,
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
    title: activity.title,
    description,
    schedule,
    venue: activity.venue
      ? {
          name: activity.venue.name,
          suburb: activity.venue.suburb,
          address: activity.venue.address
        }
      : undefined,
    organizer: { name: getStatedOrganizer(activity)?.name },
    demographics: activity.demographics
  }) || {};
}

export function buildDuplicatePairId(activityId, candidateId) {
  return `${activityId}::${candidateId}`;
}

function hasVenueNameLocationOverlap(venueA = {}, venueB = {}) {
  const isCovered = (source, target) => {
    const srcNameTokens = tokenizeNormalized(source?.name || '');
    if (srcNameTokens.length === 0) return false;
    const tgtNameTokens = new Set(tokenizeNormalized(target?.name || ''));
    if (!srcNameTokens.some(token => tgtNameTokens.has(token))) return false;
    const tgtFullText = [target?.name, target?.suburb, target?.address].filter(Boolean).join(' ');
    const tgtFullTokens = new Set(tokenizeNormalized(tgtFullText));
    return srcNameTokens.every(token => tgtFullTokens.has(token));
  };
  return isCovered(venueA, venueB) || isCovered(venueB, venueA);
}

const ORGANIZER_MATCH_ANSWERS = {
  same: 'yes',
  different: 'no',
  unknown: 'unknown (one or both Listings name no Organizer)'
};

function getOrganizerMatch({ isOrganizerUnknown, sameOrg }) {
  if (isOrganizerUnknown) return 'unknown';
  return sameOrg ? 'same' : 'different';
}

export function buildDuplicateDecisionInput(pair, signals) {
  const sumA = summarizeActivityForDuplicateReview(pair.activity);
  const sumB = summarizeActivityForDuplicateReview(pair.candidate);

  const venueOverlap = !signals.sameCanonicalVenue && hasVenueNameLocationOverlap(pair.activity?.venue, pair.candidate?.venue);

  const signalLines = [
    `Date/Weekday Match: ${signals.scheduleDateMatches ? 'yes' : 'no'}`,
    `Start Time Diff: ${signals.timeDiffMinutes !== null ? `${signals.timeDiffMinutes} minutes` : 'unknown (one or both missing start_time)'}`,
    `Same Canonical Venue: ${signals.sameCanonicalVenue ? 'yes' : 'no'}`,
    `Venue Distance: ${signals.distanceMeters !== null ? `${signals.distanceMeters}m` : 'unknown (fallback pin — one or both venues unresolved)'}`,
    ...(!signals.sameCanonicalVenue && signals.distanceMeters === null
      ? [`Venue Name/Address Overlap: ${venueOverlap ? 'yes (one venue name tokens are covered by the other venue name/suburb/address)' : 'no'}`]
      : []),
    `Same Canonical Organizer: ${ORGANIZER_MATCH_ANSWERS[getOrganizerMatch(signals)]}`,
    `Title Token Jaccard: ${signals.jaccard}${signals.allSmallerContained ? ' (smaller title contained in larger)' : ''}`
  ];

  return [
    'Comparison Signals:',
    ...signalLines,
    '',
    'Activity A:',
    JSON.stringify(sumA),
    '',
    'Activity B:',
    JSON.stringify(sumB)
  ].join('\n');
}

export function formatDuplicateSignalReason(pDuplicate, signals) {
  const dupPct = Math.round((pDuplicate ?? 0) * 100);
  const parts = [`${dupPct}% duplicate`];

  if (signals.sameCanonicalVenue) {
    parts.push('same Venue');
  } else if (signals.distanceMeters !== null) {
    parts.push(`${signals.distanceMeters}m apart`);
  } else {
    parts.push('fallback Venue');
  }

  if (signals.timeDiffMinutes !== null) {
    parts.push(`${signals.timeDiffMinutes}m apart`);
  } else {
    parts.push('missing time');
  }

  parts.push(`${getOrganizerMatch(signals)} Organizer`);
  parts.push(`Jaccard ${signals.jaccard.toFixed(2)}`);
  return parts.join(' · ');
}

export function classifyDuplicateDecision({
  pDuplicate,
  signals,
  mergeThreshold = DEFAULT_DUPLICATE_MERGE_THRESHOLD,
  distinctThreshold = DEFAULT_DUPLICATE_DISTINCT_THRESHOLD
}) {
  if (typeof pDuplicate !== 'number' || Number.isNaN(pDuplicate)) {
    return { action: 'no_verdict', verdict: null, confidence: null, reason: '' };
  }

  const reason = formatDuplicateSignalReason(pDuplicate, signals);

  if (pDuplicate >= mergeThreshold) {
    return { action: 'merge', verdict: 'duplicate', confidence: 'high', reason };
  }
  if (pDuplicate <= distinctThreshold) {
    return { action: 'distinct', verdict: 'distinct', confidence: 'high', reason };
  }
  return {
    action: 'flag',
    verdict: pDuplicate >= 0.5 ? 'duplicate' : 'distinct',
    confidence: 'low',
    reason
  };
}

function hasExistingDuplicateReview(doc, candidate, activityId, candidateId) {
  return (
    doc?.duplicate_review?.candidate_id === candidateId ||
    candidate?.duplicate_review?.candidate_id === activityId
  );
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

function applyDuplicateVerdict({ pairId, doc, candidate, confidence, reason, state, ops }) {
  const [survivor, redundant] = ops.compareActivitySurvivorOrder(doc, candidate) <= 0
    ? [doc, candidate]
    : [candidate, doc];

  const survivorCurated = Array.isArray(survivor.curated_fields) ? survivor.curated_fields : [];
  const survivorWasCurated = survivor.needs_review === false || survivorCurated.includes('organizer');

  let merged = ops.mergeClusterPair(survivor, redundant);
  if (merged.review_reason === 'possible_duplicate' || merged.duplicate_candidate_id === redundant.id) {
    merged = ops.clearPossibleDuplicateFlag(merged);
  }

  state.catalogById.set(survivor.id, merged);
  state.updatesById.set(survivor.id, merged);
  state.catalogById.delete(redundant.id);
  state.updatesById.delete(redundant.id);
  state.deleteIds.add(redundant.id);
  state.mergedInto.set(redundant.id, survivor.id);
  state.merges.push({
    incomingId: redundant.id,
    survivorId: survivor.id,
    survivorWasCurated,
    reason: 'llm_duplicate'
  });

  state.llmClusters.push({
    survivorId: survivor.id,
    title: merged.title || '',
    redundantIds: [redundant.id],
    primarySourceUrl: merged.source_url || null,
    verified: Boolean(merged.verified),
    recurrence: merged.schedule?.recurrence || 'none',
    sources: merged.sources || ops.extractSourceReferences(merged),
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

function applyDistinctVerdict({ pairId, doc, candidate, confidence, reason, state, ops }) {
  const clearedDoc = (doc.review_reason === 'possible_duplicate' || doc.duplicate_candidate_id === candidate.id)
    ? ops.clearPossibleDuplicateFlag(doc)
    : { ...doc, duplicate_review: null };
  clearedDoc.not_duplicate_of = mergeNotDuplicateIds(doc.not_duplicate_of, candidate.id, doc.id);

  const shouldClearCandidateFlag =
    candidate.duplicate_candidate_id === doc.id ||
    (candidate.review_reason === 'possible_duplicate' && !candidate.duplicate_candidate_id);
  const updatedCandidate = shouldClearCandidateFlag
    ? ops.clearPossibleDuplicateFlag(candidate)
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

function createEmptyStats(candidatesCount = 0) {
  return {
    candidates: candidatesCount,
    evaluated: 0,
    batches: 0,
    failedBatches: 0,
    skippedExistingReview: 0,
    merged: 0,
    markedDistinct: 0,
    flaggedForAdmin: 0,
    noVerdict: 0
  };
}

function isCircuitBreakerOpenError(err) {
  return err?.code === DECISION_CIRCUIT_OPEN_CODE || err?.code === GEMINI_CIRCUIT_OPEN_CODE;
}

/**
 * Shared internal runner for single-pair Gemini Decision 2 review of borderline pairs.
 */
async function runBorderlineReviewPass({
  borderlinePairs = [],
  catalog = [],
  initialUpdates = [],
  initialDeletes = [],
  decisionClient = null,
  recheck = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console,
  ops
}) {
  const stats = createEmptyStats(borderlinePairs.length);

  const activeClient = decisionClient && typeof decisionClient.createDecision === 'function'
    ? decisionClient
    : null;

  if (!activeClient || borderlinePairs.length === 0) {
    return {
      updates: initialUpdates,
      deleteIds: initialDeletes,
      catalog,
      llmClusters: [],
      merges: [],
      llmReview: {
        enabled: Boolean(activeClient),
        model: activeClient?.model || null,
        circuitBreakerTripped: false,
        circuitBreakerReason: null,
        pairResults: [],
        errors: [],
        stats
      }
    };
  }

  const catalogById = new Map();
  for (const act of catalog) {
    if (act?.id) catalogById.set(act.id, { ...act });
  }
  for (const upd of initialUpdates) {
    if (upd?.id) catalogById.set(upd.id, { ...upd });
  }
  for (const delId of initialDeletes) {
    catalogById.delete(delId);
  }

  const state = {
    catalogById,
    updatesById: new Map(initialUpdates.filter(u => u?.id).map(u => [u.id, { ...u }])),
    deleteIds: new Set(initialDeletes),
    mergedInto: new Map(),
    merges: [],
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

  for (const pair of borderlinePairs) {
    const activityId = pair?.activityId;
    const candidateId = pair?.candidateId;
    if (!activityId || !candidateId || activityId === candidateId) continue;

    const unorderedKey = [activityId, candidateId].sort().join('::');
    if (seenUnorderedPairs.has(unorderedKey)) continue;
    seenUnorderedPairs.add(unorderedKey);

    const doc = state.catalogById.get(activityId);
    const candidate = state.catalogById.get(candidateId);
    if (!doc || !candidate || ops.isSuppressedDuplicatePair(doc, candidate)) continue;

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

    const signals = ops.computePairComparisonSignals(doc, candidate);
    eligiblePairs.push({ pairId, activityId, candidateId, activity: doc, candidate, signals });
  }

  const errors = [];
  const initialBreaker = activeClient.getCircuitBreakerState?.();
  let circuitBreakerTripped = Boolean(initialBreaker?.tripped);
  let circuitBreakerReason = initialBreaker?.reason ?? null;
  const decisionsByPairId = new Map();

  if (!circuitBreakerTripped && eligiblePairs.length > 0) {
    const workerCount = Math.max(1, Math.min(Math.floor(concurrency || DEFAULT_DUPLICATE_REVIEW_CONCURRENCY), eligiblePairs.length));
    let cursor = 0;

    async function runWorker() {
      while (cursor < eligiblePairs.length) {
        if (circuitBreakerTripped || activeClient.getCircuitBreakerState?.()?.tripped) {
          const breaker = activeClient.getCircuitBreakerState?.();
          circuitBreakerTripped = true;
          circuitBreakerReason = breaker?.reason ?? circuitBreakerReason;
          break;
        }

        const pair = eligiblePairs[cursor];
        cursor += 1;
        if (!pair) break;

        try {
          const response = await activeClient.createDecision({
            input: buildDuplicateDecisionInput(pair, pair.signals),
            questions: DUPLICATE_DECISION_QUESTIONS
          });
          stats.batches += 1;
          decisionsByPairId.set(pair.pairId, response);
        } catch (err) {
          if (isCircuitBreakerOpenError(err)) {
            circuitBreakerTripped = true;
            circuitBreakerReason = err.circuitBreakerReason || activeClient.getCircuitBreakerState?.()?.reason || circuitBreakerReason;
            break;
          }

          stats.failedBatches += 1;
          const breakerAfterErr = activeClient.getCircuitBreakerState?.();
          const tripped = Boolean(breakerAfterErr?.tripped || err?.circuitBreakerTripped);
          const reason = breakerAfterErr?.reason || err?.circuitBreakerReason || 'transient_error';
          errors.push({
            message: err?.message || String(err),
            status: err?.status ?? null,
            tripCircuitBreaker: tripped,
            reason
          });
          logger?.warn?.(
            `[Dedupe Decision] Pair review failed (${reason}): ${err?.message || err}`
          );
          if (tripped) {
            circuitBreakerTripped = true;
            circuitBreakerReason = reason;
            logger?.warn?.(
              `[Dedupe Decision] Circuit breaker active (${reason}); skipping remaining pairs.`
            );
            break;
          }
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const reviewedAt = now();
  for (const pair of eligiblePairs) {
    if (!decisionsByPairId.has(pair.pairId)) continue;

    const activityId = resolveLiveId(pair.activityId);
    const candidateId = resolveLiveId(pair.candidateId);
    if (!activityId || !candidateId || activityId === candidateId) continue;

    const doc = state.catalogById.get(activityId);
    const candidate = state.catalogById.get(candidateId);
    if (!doc || !candidate) continue;

    const response = decisionsByPairId.get(pair.pairId);
    const pDuplicate = response?.answers?.is_duplicate?.noul;
    const classified = classifyDuplicateDecision({
      pDuplicate,
      signals: pair.signals
    });

    if (classified.action === 'no_verdict') {
      stats.noVerdict += 1;
      pairResults.push(buildPairResult({ pairId: pair.pairId, doc, candidate, action: 'no_verdict' }));
      continue;
    }

    stats.evaluated += 1;

    if (classified.action === 'flag') {
      pairResults.push(flagLowConfidencePair({
        doc,
        candidate,
        verdict: classified.verdict,
        reason: classified.reason,
        model: activeClient.model,
        reviewedAt,
        state
      }));
    } else if (classified.action === 'merge') {
      pairResults.push(applyDuplicateVerdict({
        pairId: pair.pairId,
        doc,
        candidate,
        confidence: classified.confidence,
        reason: classified.reason,
        state,
        ops
      }));
    } else {
      pairResults.push(applyDistinctVerdict({
        pairId: pair.pairId,
        doc,
        candidate,
        confidence: classified.confidence,
        reason: classified.reason,
        state,
        ops
      }));
    }
  }

  if (
    typeof ops?.reconcileDanglingDuplicateReferences === 'function' &&
    (state.mergedInto.size > 0 || state.deleteIds.size > 0)
  ) {
    const reconciled = ops.reconcileDanglingDuplicateReferences({
      catalog: Array.from(state.catalogById.values()),
      mergedInto: state.mergedInto,
      deletedIds: state.deleteIds
    });
    for (const updated of reconciled.updatedActivities) {
      if (!updated?.id) continue;
      state.catalogById.set(updated.id, updated);
      state.updatesById.set(updated.id, updated);
    }
  }

  return {
    updates: Array.from(state.updatesById.values()),
    deleteIds: Array.from(state.deleteIds),
    catalog: Array.from(state.catalogById.values()),
    llmClusters: state.llmClusters,
    merges: state.merges,
    llmReview: {
      enabled: true,
      model: activeClient.model || null,
      circuitBreakerTripped,
      circuitBreakerReason,
      pairResults,
      errors,
      stats
    }
  };
}

/**
 * Internal catalog borderline review pass invoked by `deduplicateCatalog`.
 */
export async function reviewCatalogBorderlineDuplicates({
  plan,
  activities = [],
  decisionClient = null,
  geminiClient = null,
  recheck = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console,
  ops
} = {}) {
  const baseBorderline = Array.isArray(plan?.borderlinePairs) ? plan.borderlinePairs : [];
  const baseUpdates = Array.isArray(plan?.activitiesToUpdate) ? plan.activitiesToUpdate : [];
  const baseDeletes = Array.isArray(plan?.activityIdsToDelete) ? plan.activityIdsToDelete : [];
  const baseClusters = Array.isArray(plan?.clusters) ? plan.clusters : [];

  const result = await runBorderlineReviewPass({
    borderlinePairs: baseBorderline,
    catalog: activities,
    initialUpdates: baseUpdates,
    initialDeletes: baseDeletes,
    decisionClient: decisionClient || geminiClient,
    recheck,
    concurrency,
    now,
    logger,
    ops
  });

  const finalClusters = [...baseClusters, ...result.llmClusters];

  return {
    ...plan,
    clusters: finalClusters,
    activitiesToUpdate: result.updates,
    activityIdsToDelete: result.deleteIds,
    stats: {
      ...(plan?.stats || {}),
      clusters: finalClusters.length,
      mergedDocuments: result.deleteIds.length,
      deletedDocuments: result.deleteIds.length,
      unchanged: Math.max(0, result.catalog.length - result.updates.length)
    },
    llmReview: result.llmReview
  };
}

/**
 * Internal ingestion borderline review pass invoked by `deduplicateAndReviewIngestion`
 * and `reviewStagedActivities`.
 */
export async function reviewIngestionBorderlineDuplicates({
  activitiesToUpsert = [],
  catalog = [],
  existingIds = [],
  decisionClient = null,
  geminiClient = null,
  noLlm = false,
  concurrency = DEFAULT_DUPLICATE_REVIEW_CONCURRENCY,
  now = () => new Date().toISOString(),
  logger = console,
  ops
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

  const candidateClient = decisionClient || geminiClient;
  const activeClient =
    !noLlm &&
    candidateClient &&
    typeof candidateClient.createDecision === 'function'
      ? candidateClient
      : null;

  const result = await runBorderlineReviewPass({
    borderlinePairs,
    catalog,
    decisionClient: activeClient,
    recheck: false,
    concurrency,
    now,
    logger,
    ops
  });

  if (!activeClient || borderlinePairs.length === 0) {
    return {
      activitiesToUpsert,
      activityIdsToDelete: [],
      catalog,
      merges: [],
      llmReview: result.llmReview
    };
  }

  const nextUpsertMap = new Map(
    activitiesToUpsert.filter(doc => doc?.id).map(doc => [doc.id, doc])
  );
  const nextCatalogMap = new Map(
    catalog.filter(doc => doc?.id).map(doc => [doc.id, doc])
  );

  for (const delId of result.deleteIds) {
    nextUpsertMap.delete(delId);
    nextCatalogMap.delete(delId);
  }

  for (const updatedDoc of result.updates) {
    if (!updatedDoc?.id) continue;
    nextUpsertMap.set(updatedDoc.id, updatedDoc);
    nextCatalogMap.set(updatedDoc.id, updatedDoc);
  }

  const existingIdSet = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const activityIdsToDelete = result.deleteIds.filter(id => existingIdSet.has(id));

  const llmStats = result.llmReview?.stats || {};
  if ((llmStats.candidates ?? 0) > 0) {
    logger?.log?.(
      `[Dedupe Decision] Reviewed ${llmStats.evaluated ?? 0}/${llmStats.candidates} borderline pair(s): merged=${llmStats.merged ?? 0}, distinct=${llmStats.markedDistinct ?? 0}, admin=${llmStats.flaggedForAdmin ?? 0}, failed=${llmStats.failedBatches ?? 0}`
    );
  }

  return {
    activitiesToUpsert: Array.from(nextUpsertMap.values()),
    activityIdsToDelete,
    catalog: Array.from(nextCatalogMap.values()),
    merges: result.merges,
    llmReview: result.llmReview
  };
}
