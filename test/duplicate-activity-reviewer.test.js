import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planActivityDeduplication } from '../src/activity-deduplicator.js';
import { reviewBorderlineDuplicatePairs } from '../src/duplicate-activity-reviewer.js';

function makeActivity(overrides = {}) {
  return {
    id: 'act_default',
    source: 'eventbrite',
    source_id: 'default',
    source_url: 'https://eventbrite.com.au/e/default',
    verified: true,
    title: 'Social Badminton',
    category: 'sports',
    subcategory: 'Badminton',
    schedule: {
      recurrence: 'weekly',
      weekday: 'Tuesday',
      start_date: null,
      start_time: '19:00',
      end_time: '21:00'
    },
    venue: {
      id: 'venue_loftus',
      name: 'Loftus Recreation Centre',
      suburb: 'Leederville',
      lat: -31.937,
      lng: 115.84,
      resolution_status: 'matched'
    },
    organizer: {
      id: 'org_psb',
      name: 'Perth Social Badminton',
      resolution_status: 'matched'
    },
    needs_review: false,
    review_reason: null,
    created_at: '2026-11-01T00:00:00.000Z',
    ...overrides
  };
}

describe('Duplicate Activity Reviewer (Issue #78)', () => {
  it('resolves high/medium duplicate, high/medium distinct (preserving other review reasons), and low confidence with persisted duplicate_review', async () => {
    // Pair 1: high confidence duplicate -> merge into survivor (curated_fields preserved, redundant deleted)
    const dupSurvivor = makeActivity({
      id: 'meetup_dup_1',
      source: 'meetup',
      source_id: 'dup1',
      source_url: 'https://meetup.com/badminton-1',
      title: 'Tuesday Social Badminton',
      curated_fields: ['title'],
      needs_review: false,
      created_at: '2026-11-01T00:00:00.000Z'
    });
    const dupRedundant = makeActivity({
      id: 'facebook_dup_2',
      source: 'facebook',
      source_id: 'dup2',
      source_url: 'https://facebook.com/events/222',
      title: 'Social Badminton (Tue)',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'meetup_dup_1',
      created_at: '2026-11-05T00:00:00.000Z'
    });

    // Pair 2: medium confidence distinct, where flagged doc also has unmatched_venue -> keeps needs_review: true
    const distA = makeActivity({
      id: 'eb_dist_1',
      source: 'eventbrite',
      source_id: 'd1',
      title: 'Beginner Yoga Flow',
      needs_review: false,
      created_at: '2026-11-02T00:00:00.000Z'
    });
    const distB = makeActivity({
      id: 'fb_dist_2',
      source: 'facebook',
      source_id: 'd2',
      title: 'Intermediate Yoga Flow',
      venue: { id: null, name: 'Some Hall', resolution_status: 'unmatched' },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_dist_1',
      created_at: '2026-11-06T00:00:00.000Z'
    });

    // Pair 3: high confidence distinct, no other review reason -> clears needs_review to false
    const distC = makeActivity({
      id: 'eb_dist_3',
      source: 'eventbrite',
      source_id: 'd3',
      title: 'Juniors Futsal',
      needs_review: false,
      created_at: '2026-11-03T00:00:00.000Z'
    });
    const distD = makeActivity({
      id: 'fb_dist_4',
      source: 'facebook',
      source_id: 'd4',
      title: 'Adults Futsal',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_dist_3',
      created_at: '2026-11-07T00:00:00.000Z'
    });

    // Pair 4: low confidence -> stays flagged with duplicate_review persisted
    const lowA = makeActivity({
      id: 'eb_low_1',
      source: 'eventbrite',
      source_id: 'l1',
      title: 'Community Run',
      needs_review: false,
      created_at: '2026-11-04T00:00:00.000Z'
    });
    const lowB = makeActivity({
      id: 'fb_low_2',
      source: 'facebook',
      source_id: 'l2',
      title: 'Community Run Club',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_low_1',
      created_at: '2026-11-08T00:00:00.000Z'
    });

    // Pair 5: medium confidence duplicate -> also auto-merges into survivor
    const medDupA = makeActivity({
      id: 'meetup_med_1',
      source: 'meetup',
      source_id: 'm1',
      title: 'Thursday Evening Volleyball',
      needs_review: false,
      created_at: '2026-11-04T01:00:00.000Z'
    });
    const medDupB = makeActivity({
      id: 'fb_med_2',
      source: 'facebook',
      source_id: 'm2',
      title: 'Thu Night Volleyball Social',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'meetup_med_1',
      created_at: '2026-11-08T01:00:00.000Z'
    });

    const activities = [dupSurvivor, dupRedundant, distA, distB, distC, distD, lowA, lowB, medDupA, medDupB];
    const plan = {
      scannedCount: activities.length,
      clusters: [],
      borderlinePairs: [
        { activityId: 'facebook_dup_2', title: dupRedundant.title, candidateId: 'meetup_dup_1', candidateTitle: dupSurvivor.title, alreadyFlagged: true },
        { activityId: 'fb_dist_2', title: distB.title, candidateId: 'eb_dist_1', candidateTitle: distA.title, alreadyFlagged: true },
        { activityId: 'fb_dist_4', title: distD.title, candidateId: 'eb_dist_3', candidateTitle: distC.title, alreadyFlagged: true },
        { activityId: 'fb_low_2', title: lowB.title, candidateId: 'eb_low_1', candidateTitle: lowA.title, alreadyFlagged: true },
        { activityId: 'fb_med_2', title: medDupB.title, candidateId: 'meetup_med_1', candidateTitle: medDupA.title, alreadyFlagged: true }
      ],
      activitiesToUpdate: [],
      activityIdsToDelete: [],
      stats: { scanned: activities.length, clusters: 0, mergedDocuments: 0, deletedDocuments: 0, borderlineFlagged: 0, borderlinePairs: 5, unchanged: 10 }
    };

    const geminiClient = {
      model: 'gemini-2.5-flash-lite',
      async reviewDuplicateActivityPairs({ pairs }) {
        assert.equal(pairs.length, 5);
        return {
          verdicts: [
            { pair_id: 'facebook_dup_2::meetup_dup_1', verdict: 'duplicate', confidence: 'high', reason: 'Same Tuesday badminton session.' },
            { pair_id: 'fb_dist_2::eb_dist_1', verdict: 'distinct', confidence: 'medium', reason: 'Beginner vs Intermediate skill level.' },
            { pair_id: 'fb_dist_4::eb_dist_3', verdict: 'distinct', confidence: 'high', reason: 'Juniors vs Adults age group.' },
            { pair_id: 'fb_low_2::eb_low_1', verdict: 'duplicate', confidence: 'low', reason: 'Sparse description; unclear if same group.' },
            { pair_id: 'fb_med_2::meetup_med_1', verdict: 'duplicate', confidence: 'medium', reason: 'Same Thursday volleyball session.' }
          ]
        };
      }
    };

    const result = await reviewBorderlineDuplicatePairs({
      plan,
      activities,
      geminiClient,
      now: () => '2026-11-29T00:00:00.000Z',
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.deepEqual(result.activityIdsToDelete, ['facebook_dup_2', 'fb_med_2']);

    const updatesById = new Map(result.activitiesToUpdate.map(d => [d.id, d]));
    // 1. Merged survivor retains curated title & combines sources
    const mergedSurvivor = updatesById.get('meetup_dup_1');
    assert.ok(mergedSurvivor);
    assert.equal(mergedSurvivor.title, 'Tuesday Social Badminton');
    assert.equal(mergedSurvivor.sources.length, 2);
    assert.equal(mergedSurvivor.needs_review, false);

    // 2. Distinct with other review reason keeps needs_review: true and sets symmetric not_duplicate_of
    const updatedDistB = updatesById.get('fb_dist_2');
    const updatedDistA = updatesById.get('eb_dist_1');
    assert.equal(updatedDistB.needs_review, true);
    assert.equal(updatedDistB.review_reason, 'unmatched_venue');
    assert.equal(updatedDistB.duplicate_candidate_id, null);
    assert.deepEqual(updatedDistB.not_duplicate_of, ['eb_dist_1']);
    assert.deepEqual(updatedDistA.not_duplicate_of, ['fb_dist_2']);

    // 3. Distinct without other review reason clears needs_review to false and sets symmetric not_duplicate_of
    const updatedDistD = updatesById.get('fb_dist_4');
    const updatedDistC = updatesById.get('eb_dist_3');
    assert.equal(updatedDistD.needs_review, false);
    assert.equal(updatedDistD.review_reason, null);
    assert.equal(updatedDistD.duplicate_candidate_id, null);
    assert.deepEqual(updatedDistD.not_duplicate_of, ['eb_dist_3']);
    assert.deepEqual(updatedDistC.not_duplicate_of, ['fb_dist_4']);

    // 4. Low confidence keeps flagged + persists duplicate_review
    const updatedLowB = updatesById.get('fb_low_2');
    assert.equal(updatedLowB.needs_review, true);
    assert.equal(updatedLowB.review_reason, 'possible_duplicate');
    assert.equal(updatedLowB.duplicate_candidate_id, 'eb_low_1');
    assert.deepEqual(updatedLowB.duplicate_review, {
      verdict: 'duplicate',
      confidence: 'low',
      reason: 'Sparse description; unclear if same group.',
      candidate_id: 'eb_low_1',
      model: 'gemini-2.5-flash-lite',
      reviewed_at: '2026-11-29T00:00:00.000Z'
    });

    assert.equal(result.llmReview.stats.merged, 2);
    assert.equal(result.llmReview.stats.markedDistinct, 2);
    assert.equal(result.llmReview.stats.flaggedForAdmin, 1);
  });

  it('batches pairs in chunks of 10, skips existing duplicate_review unless recheck is true, and handles transient vs circuit-breaker errors', async () => {
    const activities = [];
    const borderlinePairs = [];
    for (let i = 0; i < 12; i++) {
      const a = makeActivity({ id: `a_${i}`, title: `Run ${i}`, created_at: `2026-11-01T00:00:0${i % 10}.000Z` });
      const b = makeActivity({
        id: `b_${i}`,
        title: `Run ${i} B`,
        needs_review: true,
        review_reason: 'possible_duplicate',
        duplicate_candidate_id: `a_${i}`,
        ...(i === 0
          ? {
              duplicate_review: {
                verdict: 'distinct',
                confidence: 'low',
                reason: 'Previously checked',
                candidate_id: `a_${i}`,
                model: 'gemini-2.5-flash-lite',
                reviewed_at: '2026-11-28T00:00:00.000Z'
              }
            }
          : {})
      });
      activities.push(a, b);
      borderlinePairs.push({ activityId: b.id, title: b.title, candidateId: a.id, candidateTitle: a.title, alreadyFlagged: true });
    }

    const basePlan = {
      scannedCount: activities.length,
      clusters: [],
      borderlinePairs,
      activitiesToUpdate: [],
      activityIdsToDelete: [],
      stats: { scanned: activities.length, clusters: 0, mergedDocuments: 0, deletedDocuments: 0, borderlineFlagged: 0, borderlinePairs: 12, unchanged: 24 }
    };

    // 1. Without recheck: 11 eligible pairs -> 2 batches (10 + 1); 1 skipped
    const batchSizes = [];
    const resNoRecheck = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async reviewDuplicateActivityPairs({ pairs }) {
          batchSizes.push(pairs.length);
          return { verdicts: [] };
        }
      },
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.deepEqual(batchSizes, [10, 1]);
    assert.equal(resNoRecheck.llmReview.stats.skippedExistingReview, 1);

    // 2. With recheck: 12 eligible pairs -> 2 batches (10 + 2)
    const recheckSizes = [];
    const resRecheck = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async reviewDuplicateActivityPairs({ pairs }) {
          recheckSizes.push(pairs.length);
          return { verdicts: [] };
        }
      },
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.deepEqual(recheckSizes, [10, 2]);
    assert.equal(resRecheck.llmReview.stats.skippedExistingReview, 0);

    // 3. Transient error on batch 1 continues to batch 2; 401/429 trips circuit breaker and stops
    let transientCalls = 0;
    const transientRes = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async reviewDuplicateActivityPairs() {
          transientCalls += 1;
          if (transientCalls === 1) {
            const err = new Error('Gemini Flash HTTP 503: Unavailable');
            err.status = 503;
            throw err;
          }
          return { verdicts: [] };
        }
      },
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(transientCalls, 2);
    assert.equal(transientRes.llmReview.circuitBreakerTripped, false);
    assert.equal(transientRes.llmReview.stats.failedBatches, 1);

    let authCalls = 0;
    const authRes = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async reviewDuplicateActivityPairs() {
          authCalls += 1;
          const err = new Error('Gemini Flash HTTP 401: Unauthorized');
          err.status = 401;
          throw err;
        }
      },
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(authCalls, 1);
    assert.equal(authRes.llmReview.circuitBreakerTripped, true);
    assert.equal(authRes.llmReview.circuitBreakerReason, 'auth_error');

    let quotaCalls = 0;
    const quotaRes = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async reviewDuplicateActivityPairs() {
          quotaCalls += 1;
          const err = new Error('Gemini Flash HTTP 429: Quota exceeded');
          err.status = 429;
          throw err;
        }
      },
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(quotaCalls, 1);
    assert.equal(quotaRes.llmReview.circuitBreakerTripped, true);
    assert.equal(quotaRes.llmReview.circuitBreakerReason, 'quota_exceeded');
  });
});
