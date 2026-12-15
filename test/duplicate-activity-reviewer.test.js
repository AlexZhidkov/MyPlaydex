import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planActivityDeduplication } from '../src/activity-deduplicator.js';
import { runCrawlerHarness } from '../src/crawler-runner.js';
import {
  DUPLICATE_REVIEW_RESPONSE_SCHEMA,
  DUPLICATE_REVIEW_SYSTEM_INSTRUCTION,
  buildDuplicatePairId,
  reviewBorderlineDuplicatePairs,
  reviewIngestionBorderlineDuplicates
} from '../src/duplicate-activity-reviewer.js';
import { runFacebookSync } from '../src/facebook-sync.js';
import { createGeminiFlashClient } from '../src/gemini-flash-client.js';
import { runOrganizerWebsiteSync } from '../src/organizer-website-sync.js';
import { runVenueWebsiteSync } from '../src/venue-website-sync.js';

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
      async generateStructuredJson({ prompt }) {
        const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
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
        async generateStructuredJson({ prompt }) {
          const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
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
        async generateStructuredJson({ prompt }) {
          const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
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
        async generateStructuredJson() {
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
    const authClient = createGeminiFlashClient({
      apiKey: 'test-key',
      sleepFn: async () => {},
      logger: { log() {}, warn() {}, error() {} },
      fetchFn: async () => {
        authCalls += 1;
        return { ok: false, status: 401, async text() { return 'Unauthorized'; } };
      }
    });
    const authRes = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: authClient,
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(authCalls, 1);
    assert.equal(authRes.llmReview.circuitBreakerTripped, true);
    assert.equal(authRes.llmReview.circuitBreakerReason, 'auth_error');

    let quotaCalls = 0;
    const quotaClient = createGeminiFlashClient({
      apiKey: 'test-key',
      maxRetries: 0,
      sleepFn: async () => {},
      logger: { log() {}, warn() {}, error() {} },
      fetchFn: async () => {
        quotaCalls += 1;
        return { ok: false, status: 429, async text() { return 'Quota exceeded'; } };
      }
    });
    const quotaRes = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: quotaClient,
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(quotaCalls, 1);
    assert.equal(quotaRes.llmReview.circuitBreakerTripped, true);
    assert.equal(quotaRes.llmReview.circuitBreakerReason, 'quota_exceeded');

    // Cross-batch persistence: a second call with the already-tripped client must make 0 fetch calls
    const secondPass = await reviewBorderlineDuplicatePairs({
      plan: basePlan,
      activities,
      geminiClient: quotaClient,
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(quotaCalls, 1);
    assert.equal(secondPass.llmReview.circuitBreakerTripped, true);
    assert.equal(secondPass.llmReview.circuitBreakerReason, 'quota_exceeded');
  });

  it('Seam 5 (Issues #127, #128): owns duplicate-review schema, stable systemInstruction, and compact pair serialization', async () => {
    assert.deepEqual(DUPLICATE_REVIEW_RESPONSE_SCHEMA.properties.verdicts.items.properties.verdict.enum, ['duplicate', 'distinct']);
    assert.deepEqual(DUPLICATE_REVIEW_RESPONSE_SCHEMA.properties.verdicts.items.properties.confidence.enum, ['high', 'medium', 'low']);

    const requests = [];
    const mockClient = {
      model: 'gemini-3.1-flash-lite',
      async generateStructuredJson(req) {
        requests.push(req);
        return { verdicts: [] };
      }
    };

    const a1 = makeActivity({
      id: 'act_1',
      title: 'Tuesday Badminton',
      description: '   ',
      subcategory: '',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', start_date: null, end_date: '', start_time: '19:00', end_time: null },
      venue: { id: null, name: 'Loftus Rec Centre', suburb: 'Leederville', address: '' },
      organizer: { id: null, name: '' },
      cost: { is_free: false, description: '' },
      demographics: { age_groups: [], skill_levels: [] }
    });
    const a2 = makeActivity({
      id: 'act_2',
      title: 'Tuesday Badminton Social',
      schedule: {},
      venue: null,
      organizer: null,
      cost: { is_free: null, description: null },
      demographics: null
    });

    await reviewBorderlineDuplicatePairs({
      plan: {
        borderlinePairs: [{ activityId: 'act_1', candidateId: 'act_2' }],
        activitiesToUpdate: [],
        activityIdsToDelete: [],
        clusters: [],
        stats: {}
      },
      activities: [a1, a2],
      geminiClient: mockClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].systemInstruction, DUPLICATE_REVIEW_SYSTEM_INSTRUCTION);
    assert.match(requests[0].systemInstruction, /You are reviewing borderline duplicate Activity pairs/);
    assert.match(requests[0].systemInstruction, /Rubric:/);
    assert.ok(requests[0].prompt.startsWith('Pairs JSON:\n'));
    const jsonSection = requests[0].prompt.slice('Pairs JSON:\n'.length);
    assert.equal(jsonSection.includes('\n'), false);
    const [pair] = JSON.parse(jsonSection);
    assert.equal(pair.pair_id, 'act_1::act_2');
    assert.equal('description' in pair.activity_a, false);
    assert.equal('organizer' in pair.activity_a, false);
    assert.equal('demographics' in pair.activity_a, false);
    assert.deepEqual(pair.activity_a.venue, { name: 'Loftus Rec Centre', suburb: 'Leederville' });
    assert.equal('venue' in pair.activity_b, false);
  });
});

describe('reviewIngestionBorderlineDuplicates', () => {
  const silentLogger = { log() {}, warn() {}, error() {} };

  it('auto-dismisses distinct borderline pairs and writes symmetric not_duplicate_of', async () => {
    const existing = makeActivity({
      id: 'humanitix_scarb',
      source: 'humanitix',
      source_id: 'scarb',
      title: "Brothers WA - Scarborough Men's Circle",
      schedule: { recurrence: 'weekly', day_of_week: 6, start_time: '06:30', end_time: '08:30', start_date: '2026-12-05', end_date: null }
    });
    const incoming = makeActivity({
      id: 'swan_24262',
      source: 'swan',
      source_id: '24262',
      title: 'Christmas in Elfenbrook 2026',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'humanitix_scarb',
      schedule: { recurrence: 'none', day_of_week: 6, start_time: null, end_time: null, start_date: null, end_date: null }
    });

    const pairId = buildDuplicatePairId('swan_24262', 'humanitix_scarb');
    const result = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      existingIds: ['humanitix_scarb'],
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson() {
          return {
            verdicts: [{
              pair_id: pairId,
              verdict: 'distinct',
              confidence: 'high',
              reason: 'Unrelated community Christmas event vs weekly men circle.'
            }]
          };
        }
      },
      logger: silentLogger
    });

    assert.equal(result.activityIdsToDelete.length, 0);
    assert.equal(result.activitiesToUpsert.length, 2);
    const updatedIncoming = result.activitiesToUpsert.find(a => a.id === 'swan_24262');
    const updatedExisting = result.activitiesToUpsert.find(a => a.id === 'humanitix_scarb');
    assert.equal(updatedIncoming.review_reason, 'missing_start_time');
    assert.equal(updatedIncoming.duplicate_candidate_id, null);
    assert.deepEqual(updatedIncoming.not_duplicate_of, ['humanitix_scarb']);
    assert.deepEqual(updatedExisting.not_duplicate_of, ['swan_24262']);
    assert.equal(result.llmReview.stats.markedDistinct, 1);
  });

  it('auto-merges duplicate borderline pairs into existing survivor and omits unpersisted incoming from deletes', async () => {
    const existing = makeActivity({
      id: 'eb_existing',
      source: 'eventbrite',
      source_id: 'existing',
      title: 'Saturday Morning Yoga',
      needs_review: false,
      curated_fields: ['organizer'],
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'fb_new',
      source: 'facebook',
      source_id: 'new',
      title: 'Morning Yoga Saturday',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_existing',
      created_at: '2026-11-15T00:00:00.000Z'
    });

    const pairId = buildDuplicatePairId('fb_new', 'eb_existing');
    const result = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      existingIds: ['eb_existing'],
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson() {
          return {
            verdicts: [{
              pair_id: pairId,
              verdict: 'duplicate',
              confidence: 'high',
              reason: 'Same weekly yoga session.'
            }]
          };
        }
      },
      logger: silentLogger
    });

    assert.deepEqual(result.activityIdsToDelete, []);
    assert.equal(result.activitiesToUpsert.length, 1);
    const survivor = result.activitiesToUpsert[0];
    assert.equal(survivor.id, 'eb_existing');
    assert.ok(survivor.source_keys.includes('facebook_new'));
    assert.equal(result.llmReview.stats.merged, 1);
  });

  it('includes superseded existing doc IDs in activityIdsToDelete when present in existingIds', async () => {
    const existingNewer = makeActivity({
      id: 'fb_persisted',
      source: 'facebook',
      source_id: 'persisted',
      title: 'Parkrun Perth',
      created_at: '2026-11-20T00:00:00.000Z'
    });
    const incomingOlder = makeActivity({
      id: 'eb_older',
      source: 'eventbrite',
      source_id: 'older',
      title: 'Perth Parkrun',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'fb_persisted',
      created_at: '2026-10-01T00:00:00.000Z'
    });

    const pairId = buildDuplicatePairId('eb_older', 'fb_persisted');
    const result = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incomingOlder],
      catalog: [existingNewer, incomingOlder],
      existingIds: ['fb_persisted'],
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson() {
          return {
            verdicts: [{
              pair_id: pairId,
              verdict: 'duplicate',
              confidence: 'medium',
              reason: 'Same event.'
            }]
          };
        }
      },
      logger: silentLogger
    });

    assert.deepEqual(result.activityIdsToDelete, ['fb_persisted']);
    assert.equal(result.activitiesToUpsert.length, 1);
    assert.equal(result.activitiesToUpsert[0].id, 'eb_older');
  });

  it('keeps low-confidence pairs flagged with duplicate_review rationale', async () => {
    const existing = makeActivity({ id: 'act_a', title: 'Community Run' });
    const incoming = makeActivity({
      id: 'act_b',
      source: 'meetup',
      source_id: 'b',
      title: 'Community Jog',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'act_a'
    });

    const pairId = buildDuplicatePairId('act_b', 'act_a');
    const result = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      existingIds: ['act_a'],
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson() {
          return {
            verdicts: [{
              pair_id: pairId,
              verdict: 'distinct',
              confidence: 'low',
              reason: 'Ambiguous sparse listing.'
            }]
          };
        }
      },
      logger: silentLogger
    });

    assert.equal(result.activityIdsToDelete.length, 0);
    assert.equal(result.activitiesToUpsert.length, 1);
    const flagged = result.activitiesToUpsert[0];
    assert.equal(flagged.review_reason, 'possible_duplicate');
    assert.equal(flagged.duplicate_review?.confidence, 'low');
    assert.equal(flagged.duplicate_review?.reason, 'Ambiguous sparse listing.');
    assert.equal(result.llmReview.stats.flaggedForAdmin, 1);
  });

  it('no-ops cleanly on null client, noLlm: true, client lacking generateStructuredJson, or API error', async () => {
    const existing = makeActivity({ id: 'act_1' });
    const incoming = makeActivity({
      id: 'act_2',
      source: 'meetup',
      source_id: '2',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'act_1'
    });

    const resNull = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      geminiClient: null,
      logger: silentLogger
    });
    assert.equal(resNull.activitiesToUpsert[0].review_reason, 'possible_duplicate');

    let called = 0;
    const resNoLlm = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      geminiClient: {
        async generateStructuredJson() {
          called += 1;
          return { verdicts: [] };
        }
      },
      noLlm: true,
      logger: silentLogger
    });
    assert.equal(called, 0);
    assert.equal(resNoLlm.activitiesToUpsert[0].review_reason, 'possible_duplicate');

    const resExtractionOnly = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      geminiClient: { model: 'gemini-3.1-flash-lite' },
      logger: silentLogger
    });
    assert.equal(resExtractionOnly.activitiesToUpsert[0].review_reason, 'possible_duplicate');

    const resError = await reviewIngestionBorderlineDuplicates({
      activitiesToUpsert: [incoming],
      catalog: [existing, incoming],
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson() {
          const err = new Error('HTTP 503 Unavailable');
          err.status = 503;
          throw err;
        }
      },
      logger: silentLogger
    });
    assert.equal(resError.activitiesToUpsert[0].review_reason, 'possible_duplicate');
    assert.equal(resError.llmReview.stats.failedBatches, 1);
  });
});

describe('Inline LLM duplicate review integration across sync pipelines', () => {
  const silentLogger = { log() {}, warn() {}, error() {} };

  it('runCrawlerHarness auto-dismisses borderline pair via geminiClient and respects noLlm', async () => {
    const existingVenue = {
      id: 'venue_loftus',
      name: 'Loftus Recreation Centre',
      suburb: 'Leederville',
      coordinates: { lat: -31.937, lng: 115.84 },
      geohash: 'qd66h1234'
    };
    const existingOrg = { id: 'org_psb', name: 'Perth Social Badminton' };
    const existingActivity = makeActivity({
      id: 'eventbrite_existing_1',
      source: 'eventbrite',
      source_id: 'existing_1',
      title: 'Tuesday Badminton Social',
      schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '19:00', end_time: '21:00', start_date: null, end_date: null },
      venue: { ...existingVenue, google_place_id: 'place_loftus' },
      organizer: existingOrg
    });

    const crawler = {
      name: 'swan',
      minExpectedListings: 0,
      async fetchListings() {
        return [{
          source: 'swan',
          source_id: '999',
          source_url: 'https://www.swan.wa.gov.au/events/different-sport',
          title: 'Tuesday Volleyball Night',
          category: 'sports',
          subcategory: 'volleyball',
          venue_name: 'Loftus Recreation Centre',
          organizer_name: 'Perth Social Badminton',
          schedule: { recurrence: 'none', start_date: '2026-12-15', start_time: '19:00', end_time: '21:00' }
        }];
      }
    };

    const upsertedBatches = [];
    const adapter = {
      async scanVenues() { return [existingVenue]; },
      async scanOrganizers() { return [existingOrg]; },
      async scanActivities() { return [existingActivity]; },
      async batchUpsertListings(items) {
        upsertedBatches.push(items);
        return { upserted: items.length, failed: 0 };
      }
    };

    const pairId = buildDuplicatePairId('swan_999', 'eventbrite_existing_1');
    const summary = await runCrawlerHarness({
      crawlers: [crawler],
      adapter,
      options: {
        crawler: 'swan',
        skipUrlVerification: true,
        geminiClient: {
          model: 'gemini-3.1-flash-lite',
          async generateStructuredJson() {
            return {
              verdicts: [{
                pair_id: pairId,
                verdict: 'distinct',
                confidence: 'high',
                reason: 'Badminton vs Volleyball.'
              }]
            };
          }
        },
        logger: silentLogger
      }
    });

    assert.equal(summary.llmDuplicateReview.markedDistinct, 1);
    const persistedSwan = upsertedBatches.flat().find(a => a.id === 'swan_999');
    assert.ok(persistedSwan);
    assert.equal(persistedSwan.review_reason, null);
    assert.deepEqual(persistedSwan.not_duplicate_of, ['eventbrite_existing_1']);

    const noLlmBatches = [];
    const noLlmSummary = await runCrawlerHarness({
      crawlers: [crawler],
      adapter: {
        ...adapter,
        async batchUpsertListings(items) {
          noLlmBatches.push(items);
          return { upserted: items.length, failed: 0 };
        }
      },
      options: {
        crawler: 'swan',
        skipUrlVerification: true,
        noLlm: true,
        geminiClient: {
          async generateStructuredJson() {
            throw new Error('Should not be called when noLlm is true');
          }
        },
        logger: silentLogger
      }
    });

    assert.equal(noLlmSummary.llmDuplicateReview.evaluated, 0);
    const flaggedSwan = noLlmBatches.flat().find(a => a.id === 'swan_999');
    assert.equal(flaggedSwan.review_reason, 'possible_duplicate');
  });

  it('runVenueWebsiteSync runs inline duplicate review before upserting', async () => {
    const venue = {
      id: 'venue_his_majestys',
      name: "His Majesty's Theatre",
      suburb: 'Perth',
      coordinates: { lat: -31.9531, lng: 115.8548 },
      geohash: 'qd66h1234',
      google_place_id: 'ChIJ_hmt'
    };
    const existing = makeActivity({
      id: 'eb_hmt_1',
      source: 'eventbrite',
      source_id: 'hmt_1',
      title: 'Swan Lake Ballet',
      schedule: { recurrence: 'weekly', start_date: null, start_time: '19:30', end_time: '21:30', day_of_week: 0, end_date: null },
      venue
    });

    const upserted = [];
    let reviewCalls = 0;
    const summary = await runVenueWebsiteSync({
      adapter: {
        async scanVenues() { return [venue]; },
        async scanActivities() { return [existing]; },
        async batchUpsertActivities(items) {
          upserted.push(...items);
          return { upserted: items.length };
        }
      },
      firecrawlClient: {
        async scrape() {
          return {
            html: `<script type="application/ld+json">${JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'TheaterEvent',
              name: 'Nutcracker Ballet',
              startDate: '2027-01-10T19:30:00+08:00',
              url: 'https://www.artsculturetrust.wa.gov.au/venues/his-majestys-theatre/whats-on/nutcracker'
            })}</script>`,
            markdown: ''
          };
        }
      },
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson({ prompt }) {
          const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
          reviewCalls += 1;
          return {
            verdicts: pairs.map(p => ({
              pair_id: p.pair_id,
              verdict: 'distinct',
              confidence: 'high',
              reason: 'Different shows.'
            }))
          };
        }
      },
      seeds: [{
        slug: 'his-majestys-theatre',
        name: "His Majesty's Theatre",
        whatsOnUrl: 'https://www.artsculturetrust.wa.gov.au/venues/his-majestys-theatre/whats-on',
        defaultCategory: 'arts',
        aliases: [],
        coordinates: venue.coordinates
      }],
      options: { dryRun: false, force: true, now: new Date('2026-12-11T00:00:00Z') },
      logger: silentLogger
    });

    assert.equal(reviewCalls, 1);
    assert.equal(summary.llmDuplicateReview.markedDistinct, 1);
    assert.ok(upserted.some(a => a.review_reason !== 'possible_duplicate' && Array.isArray(a.not_duplicate_of)));
  });

  it('runOrganizerWebsiteSync runs inline duplicate review and respects noLlm', async () => {
    const venue = {
      id: 'venue_loftus',
      name: 'Loftus Recreation Centre',
      suburb: 'Leederville',
      coordinates: { lat: -31.937, lng: 115.84 },
      geohash: 'qd66h1234',
      google_place_id: 'place_loftus'
    };
    const organizer = {
      id: 'org_psb',
      name: 'Perth Social Badminton',
      website: 'https://perthbadminton.org.au',
      contact: { website: 'https://perthbadminton.org.au' }
    };
    const existing = makeActivity({
      id: 'eb_psb_1',
      source: 'eventbrite',
      source_id: 'psb_1',
      title: 'Tuesday Badminton Club',
      schedule: { recurrence: 'weekly', start_date: null, start_time: '19:00', end_time: '21:00', day_of_week: 2, end_date: null },
      venue,
      organizer
    });

    let reviewCalls = 0;
    const upserted = [];
    const summary = await runOrganizerWebsiteSync({
      adapter: {
        async scanVenues() { return [venue]; },
        async scanOrganizers() { return [organizer]; },
        async scanActivities() { return [existing]; },
        async batchUpsertActivities(items) {
          upserted.push(...items);
          return { upserted: items.length };
        }
      },
      firecrawlClient: {
        async map(url) {
          return {
            url,
            links: ['https://perthbadminton.org.au/events'],
            fromCache: false
          };
        },
        async scrape(url) {
          return {
            url,
            html: '',
            markdown: 'Tuesday Pickleball Social 19:45 at Loftus Recreation Centre',
            links: []
          };
        }
      },
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson({ systemInstruction, prompt }) {
          if (systemInstruction?.includes('Extract scheduled, in-person Activities')) {
            return {
              activities: [{
                title: 'Tuesday Pickleball Social',
                category: 'sports',
                weekday: 'Tuesday',
                start_date: null,
                end_date: null,
                start_time: '19:45',
                end_time: '21:15',
                venue_name: 'Loftus Recreation Centre',
                is_noise: false,
                confidence: 'high'
              }]
            };
          }
          const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
          reviewCalls += 1;
          return {
            verdicts: pairs.map(p => ({
              pair_id: p.pair_id,
              verdict: 'distinct',
              confidence: 'high',
              reason: 'Badminton vs Pickleball.'
            }))
          };
        }
      },
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      options: {
        dryRun: false,
        force: true,
        harvestDirectories: false,
        includePdfSeeds: false,
        now: new Date('2026-12-11T00:00:00Z')
      },
      logger: silentLogger
    });

    assert.equal(reviewCalls, 1);
    assert.equal(summary.llmDuplicateReview.markedDistinct, 1);
    assert.ok(upserted.some(a => a.title === 'Tuesday Pickleball Social' && a.review_reason !== 'possible_duplicate'));
  });

  it('runFacebookSync runs inline duplicate review in flushUpsertBatch', async () => {
    const venue = {
      id: 'venue_bendat_123',
      name: 'Bendat Basketball Centre',
      coordinates: { lat: -31.9465, lng: 115.7924 },
      geohash: 'qd66h1234',
      google_place_id: 'place_bendat'
    };
    const organizer = { id: 'org_perth_hoops', name: 'Perth Hoops' };
    const existing = makeActivity({
      id: 'eb_bendat_1',
      source: 'eventbrite',
      source_id: 'bendat_1',
      title: 'Perth Social Basketball',
      schedule: { recurrence: 'none', start_date: '2027-01-15', start_time: '18:30', end_time: '20:30', day_of_week: 5, end_date: null },
      venue,
      organizer
    });

    const upserted = [];
    let reviewCalls = 0;
    const html = `<html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Perth Social Netball',
      url: 'https://www.facebook.com/events/999001/',
      startDate: '2027-01-15T19:15:00+08:00',
      endDate: '2027-01-15T20:45:00+08:00',
      location: {
        '@type': 'Place',
        name: 'Bendat Basketball Centre',
        geo: { '@type': 'GeoCoordinates', latitude: -31.9465, longitude: 115.7924 }
      },
      organizer: { '@type': 'Organization', name: 'Perth Hoops' }
    })}</script></head><body></body></html>`;

    const summary = await runFacebookSync({
      adapter: {
        async scanVenues() { return [venue]; },
        async scanOrganizers() { return [organizer]; },
        async scanActivities() { return [existing]; },
        async batchUpsertActivities(items) {
          upserted.push(...items);
          return { upserted: items.length };
        }
      },
      fetchFn: async () => ({ ok: true, status: 200, text: async () => html }),
      geminiClient: {
        model: 'gemini-3.1-flash-lite',
        async generateStructuredJson({ prompt }) {
          const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
          reviewCalls += 1;
          return {
            verdicts: pairs.map(p => ({
              pair_id: p.pair_id,
              verdict: 'distinct',
              confidence: 'high',
              reason: 'Basketball vs Netball.'
            }))
          };
        }
      },
      options: {
        url: 'https://www.facebook.com/events/999001/',
        dryRun: false,
        now: new Date('2026-12-11T00:00:00Z')
      },
      logger: silentLogger
    });

    assert.equal(reviewCalls, 1);
    assert.equal(summary.llmDuplicateReview.markedDistinct, 1);
    assert.ok(upserted.some(a => a.id === 'facebook_999001' && a.review_reason !== 'possible_duplicate'));
  });
});
