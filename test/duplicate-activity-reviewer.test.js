import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computePairComparisonSignals,
  deduplicateAndReviewIngestion,
  deduplicateCatalog,
  reviewStagedActivities
} from '../src/activity-deduplicator.js';
import {
  buildDuplicateDecisionInput,
  formatDuplicateSignalReason,
  summarizeActivityForDuplicateReview
} from '../src/duplicate-activity-reviewer.js';
import { createActivityIngestionCommitter } from '../src/activity-ingestion-committer.js';
import { createGeminiDecisionClient } from '../src/gemini-decision-client.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

function makeActivity(overrides = {}) {
  return {
    id: 'act_default',
    source: 'eventbrite',
    source_url: 'https://eventbrite.com.au/e/default',
    verified: true,
    title: 'Social Badminton',
    category: 'sports',
    subcategory: 'Badminton',
    schedule: {
      recurrence: 'weekly',
      weekday: 'Tuesday',
      day_of_week: 2,
      start_date: null,
      start_time: '19:00',
      end_time: '21:00'
    },
    venue: {
      id: 'venue_loftus',
      name: 'Loftus Recreation Centre',
      suburb: 'Leederville',
      google_place_id: 'ChIJ_loftus',
      coordinates: { lat: -31.9369, lng: 115.8407 }
    },
    organizer: {
      id: 'org_perth_badminton',
      name: 'Perth Badminton'
    },
    needs_review: false,
    review_reason: null,
    created_at: '2026-10-01T00:00:00.000Z',
    ...overrides
  };
}

function makeFakeDecisionClient(scoreFn, { model = 'gemini-decision-2' } = {}) {
  return {
    model,
    async createDecision({ input, questions }) {
      const { pDuplicate } = scoreFn(input, { questions });
      return {
        answers: {
          is_duplicate: {
            type: 'noul',
            noul: pDuplicate,
            confidence: Math.max(pDuplicate, 1 - pDuplicate)
          }
        }
      };
    }
  };
}

describe('Activity deduplication + Decision 2 borderline review (deduplicateCatalog)', () => {
  it('resolves high-P(dup) merge, low-P(dup) distinct, and uncertain P(dup) with duplicate_review', async () => {
    const dupA = makeActivity({
      id: 'facebook_dup_a',
      source: 'facebook',
      source_url: 'https://facebook.com/events/1',
      title: 'Monday Night Futsal',
      needs_review: true,
      schedule: { recurrence: 'weekly', weekday: 'Monday', day_of_week: 1, start_date: null, start_time: '19:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const dupB = makeActivity({
      id: 'council_dup_b',
      source: 'council',
      source_url: 'https://council.wa.gov.au/events/1',
      title: 'Monday Night Futsal',
      schedule: { recurrence: 'weekly', weekday: 'Monday', day_of_week: 1, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'facebook_dup_a',
      created_at: '2026-10-05T00:00:00.000Z'
    });

    const distA = makeActivity({
      id: 'org_dist_a',
      source: 'organizer_website',
      source_url: 'https://club.org/kids',
      title: 'Tuesday Tennis',
      subcategory: 'Tennis',
      venue: { id: 'venue_bayswater', name: 'Bayswater Tennis', coordinates: { lat: -31.918, lng: 115.915 } },
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '17:00' },
      created_at: '2026-10-02T00:00:00.000Z'
    });
    // Real-schema unmatched_organizer (organizer.id is null) alongside possible_duplicate
    const distB = makeActivity({
      id: 'org_dist_b',
      source: 'organizer_website',
      source_url: 'https://club.org/adults',
      title: 'Tuesday Tennis',
      subcategory: 'Tennis',
      venue: { id: 'venue_bayswater', name: 'Bayswater Tennis', coordinates: { lat: -31.918, lng: 115.915 } },
      organizer: { id: null, name: 'Unmatched Tennis Club' },
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_dist_a',
      created_at: '2026-10-06T00:00:00.000Z'
    });

    // Distinct with unmatched venue still auto-dismisses when P(duplicate) <= 0.20
    const distUnmatchedVenueA = makeActivity({
      id: 'org_venue_a',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-a',
      title: 'Wednesday Morning Yoga',
      subcategory: 'Yoga',
      venue: { id: 'venue_subiaco', name: 'Subiaco Hall', coordinates: { lat: -31.948, lng: 115.826 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '08:00' },
      created_at: '2026-10-03T00:00:00.000Z'
    });
    const distUnmatchedVenueB = makeActivity({
      id: 'org_venue_b',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-b',
      title: 'Wednesday Morning Yoga',
      subcategory: 'Yoga',
      venue: { id: null, name: 'Subiaco Hall', coordinates: { lat: -31.948, lng: 115.826 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '08:00' },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_venue_a',
      created_at: '2026-10-07T00:00:00.000Z'
    });

    // Uncertain pair (0.20 < P(duplicate) < 0.75) stays flagged for /admin
    const lowA = makeActivity({
      id: 'eb_low_a',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/low-a',
      title: 'Saturday Park Run',
      subcategory: 'Running',
      venue: { id: 'venue_kings', name: 'Kings Park', coordinates: { lat: -31.961, lng: 115.832 } },
      schedule: { recurrence: 'weekly', weekday: 'Saturday', day_of_week: 6, start_date: null, start_time: '08:00' },
      created_at: '2026-10-03T00:00:00.000Z'
    });
    const lowB = makeActivity({
      id: 'fb_low_b',
      source: 'facebook',
      source_url: 'https://facebook.com/events/low-b',
      title: 'Saturday Park Run',
      subcategory: 'Running',
      venue: { id: 'venue_kings', name: 'Kings Park', coordinates: { lat: -31.961, lng: 115.832 } },
      schedule: { recurrence: 'weekly', weekday: 'Saturday', day_of_week: 6, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_low_a',
      created_at: '2026-10-07T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(input => {
      if (input.includes('Monday Night Futsal')) {
        return { pDuplicate: 0.94 };
      }
      if (input.includes('Tuesday Tennis')) {
        return { pDuplicate: 0.12 };
      }
      if (input.includes('Wednesday Morning Yoga')) {
        return { pDuplicate: 0.05 };
      }
      // Uncertain P(duplicate) (0.20 < P(dup) < 0.75) -> escalated to /admin
      return { pDuplicate: 0.55 };
    });

    const reviewed = await deduplicateCatalog({
      existingActivities: [
        dupA, dupB,
        distA, distB,
        distUnmatchedVenueA, distUnmatchedVenueB,
        lowA, lowB
      ],
      decisionClient,
      now: () => '2026-12-10T01:02:03.000Z',
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(reviewed.llmReview.stats.candidates, 4);
    assert.equal(reviewed.llmReview.stats.evaluated, 4);
    assert.equal(reviewed.llmReview.stats.merged, 1);
    assert.equal(reviewed.llmReview.stats.markedDistinct, 2);
    assert.equal(reviewed.llmReview.stats.flaggedForAdmin, 1);

    assert.deepEqual(reviewed.activityIdsToDelete, ['council_dup_b']);

    const byId = new Map(reviewed.activitiesToUpdate.map(d => [d.id, d]));

    const mergedDup = byId.get('facebook_dup_a');
    assert.ok(mergedDup);
    assert.equal(mergedDup.source_url, 'https://council.wa.gov.au/events/1');
    assert.equal(mergedDup.duplicate_candidate_id, null);

    // Distinct pair with missing organizer.id preserves real-schema unmatched_organizer
    const updatedDistA = byId.get('org_dist_a');
    const updatedDistB = byId.get('org_dist_b');
    assert.deepEqual(updatedDistA.not_duplicate_of, ['org_dist_b']);
    assert.deepEqual(updatedDistB.not_duplicate_of, ['org_dist_a']);
    assert.equal(updatedDistB.duplicate_candidate_id, null);
    assert.equal(updatedDistB.needs_review, true);
    assert.equal(updatedDistB.review_reason, 'unmatched_organizer');

    // Distinct pair with missing venue.id preserves real-schema unmatched_venue
    const updatedVenueB = byId.get('org_venue_b');
    assert.equal(updatedVenueB.duplicate_candidate_id, null);
    assert.equal(updatedVenueB.needs_review, true);
    assert.equal(updatedVenueB.review_reason, 'unmatched_venue');

    // Uncertain pair stays flagged with deterministic signal summary
    const updatedLowB = byId.get('fb_low_b');
    assert.equal(updatedLowB.needs_review, true);
    assert.equal(updatedLowB.review_reason, 'possible_duplicate');
    assert.equal(updatedLowB.duplicate_review.verdict, 'duplicate');
    assert.equal(updatedLowB.duplicate_review.confidence, 'low');
    assert.equal(updatedLowB.duplicate_review.candidate_id, 'eb_low_a');
    assert.equal(updatedLowB.duplicate_review.model, 'gemini-decision-2');
    assert.equal(updatedLowB.duplicate_review.reviewed_at, '2026-12-10T01:02:03.000Z');
    assert.match(updatedLowB.duplicate_review.reason, /55% duplicate/i);
    assert.doesNotMatch(updatedLowB.duplicate_review.reason, /info \d+%/i);
  });

  it('evaluates pairs with bounded concurrency, skips existing duplicate_review unless recheck is true, and handles transient vs circuit-breaker errors', async () => {
    const existingActivities = [];
    for (let i = 0; i < 12; i++) {
      const a = makeActivity({
        id: `a_${i}`,
        source: 'eventbrite',
        source_url: `https://eventbrite.com.au/e/a-${i}`,
        title: `Unique Sport ${i}`,
        venue: { id: `venue_${i}`, name: `Venue ${i}`, coordinates: { lat: -31.9 - i * 0.01, lng: 115.8 + i * 0.01 } },
        schedule: { recurrence: 'weekly', weekday: 'Monday', day_of_week: 1, start_date: null, start_time: '18:00' },
        created_at: '2026-10-01T00:00:00.000Z'
      });
      const b = makeActivity({
        id: `b_${i}`,
        source: 'facebook',
        source_url: `https://facebook.com/events/b-${i}`,
        title: `Unique Sport ${i}`,
        venue: { id: `venue_${i}`, name: `Venue ${i}`, coordinates: { lat: -31.9 - i * 0.01, lng: 115.8 + i * 0.01 } },
        schedule: { recurrence: 'weekly', weekday: 'Monday', day_of_week: 1, start_date: null, start_time: null },
        needs_review: true,
        review_reason: 'possible_duplicate',
        duplicate_candidate_id: `a_${i}`,
        ...(i === 0
          ? {
              duplicate_review: {
                verdict: 'distinct',
                confidence: 'low',
                reason: 'Previously checked.',
                candidate_id: 'a_0',
                model: 'gemini-decision-2',
                reviewed_at: '2026-12-01T00:00:00.000Z'
              }
            }
          : {}),
        created_at: '2026-10-02T00:00:00.000Z'
      });
      existingActivities.push(a, b);
    }

    let callCount = 0;
    const client = makeFakeDecisionClient(() => {
      callCount += 1;
      return { pDuplicate: 0.05 };
    });

    const firstPass = await deduplicateCatalog({
      existingActivities,
      decisionClient: client,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(callCount, 11);
    assert.equal(firstPass.llmReview.stats.skippedExistingReview, 1);
    assert.equal(firstPass.llmReview.stats.evaluated, 11);

    callCount = 0;
    const recheckPass = await deduplicateCatalog({
      existingActivities,
      decisionClient: client,
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(callCount, 12);
    assert.equal(recheckPass.llmReview.stats.skippedExistingReview, 0);
    assert.equal(recheckPass.llmReview.stats.evaluated, 12);

    // Transient failure on pair 1 still evaluates remaining pairs
    let reqNum = 0;
    const transientClient = createGeminiDecisionClient({
      apiKey: 'test-key',
      sleepFn: async () => {},
      fetchFn: async () => {
        reqNum += 1;
        if (reqNum === 1) {
          return new Response('server error', { status: 500 });
        }
        return new Response(
          JSON.stringify({
            answers: {
              is_duplicate: { type: 'noul', noul: 0.05, confidence: 0.95 }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    });

    const transientResult = await deduplicateCatalog({
      existingActivities,
      decisionClient: transientClient,
      concurrency: 1,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(transientResult.llmReview.circuitBreakerTripped, false);
    assert.equal(transientResult.llmReview.stats.failedBatches, 1);
    assert.equal(transientResult.llmReview.stats.batches, 10);
    assert.equal(transientResult.llmReview.stats.evaluated, 10);

    // 401 trips circuit breaker immediately and halts remaining pairs
    let authCalls = 0;
    const breakerClient = createGeminiDecisionClient({
      apiKey: 'bad-key',
      sleepFn: async () => {},
      fetchFn: async () => {
        authCalls += 1;
        return new Response('unauthorized', { status: 401 });
      }
    });

    const breakerResult = await deduplicateCatalog({
      existingActivities,
      decisionClient: breakerClient,
      concurrency: 1,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(authCalls, 1);
    assert.equal(breakerResult.llmReview.circuitBreakerTripped, true);
    assert.equal(breakerResult.llmReview.circuitBreakerReason, 'auth_error');
    assert.equal(breakerResult.llmReview.stats.failedBatches, 1);
  });

  it('sends comparison signals, compact Activity JSON, and a single is_duplicate noul question to /v1beta/decisions', async () => {
    const a = makeActivity({
      id: 'act_compact_a',
      title: 'Sunday Pickleball',
      description: 'Friendly social pickleball for all skill levels.   Extra spaces.',
      venue: { id: 'venue_1', name: 'Loftus Centre', suburb: 'Leederville', address: '99 Loftus St', coordinates: { lat: -31.9369, lng: 115.8407 } },
      schedule: { recurrence: 'weekly', weekday: 'Sunday', day_of_week: 0, start_date: null, start_time: '09:00', end_time: '11:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const b = makeActivity({
      id: 'act_compact_b',
      source: 'facebook',
      source_url: 'https://facebook.com/events/pickle-b',
      title: 'Sunday Pickleball',
      description: 'Friendly social pickleball.',
      venue: { id: 'venue_1', name: 'Loftus Centre', suburb: 'Leederville', address: '99 Loftus St', coordinates: { lat: -31.9369, lng: 115.8407 } },
      needs_review: true,
      schedule: { recurrence: 'weekly', weekday: 'Sunday', day_of_week: 0, start_date: null, start_time: null },
      created_at: '2026-10-02T00:00:00.000Z'
    });

    let capturedBody = null;
    const client = createGeminiDecisionClient({
      apiKey: 'test-key',
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            answers: {
              is_duplicate: { type: 'noul', noul: 0.96, confidence: 0.96 }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    });

    await deduplicateCatalog({
      existingActivities: [a, b],
      decisionClient: client,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.ok(capturedBody);
    assert.equal(capturedBody.model, 'gemini-decision-2');
    assert.deepEqual(Object.keys(capturedBody.questions), ['is_duplicate']);
    assert.equal(capturedBody.questions.is_duplicate.type, 'noul');
    assert.match(capturedBody.input, /Comparison Signals:/);
    assert.match(capturedBody.input, /Same Canonical Venue: yes/);
    assert.match(capturedBody.input, /Friendly social pickleball\./);
    assert.doesNotMatch(capturedBody.input, /coordinates/);
  });
});

describe('Ingestion deduplication + Decision 2 review (deduplicateAndReviewIngestion & reviewStagedActivities)', () => {
  it('auto-dismisses distinct borderline pairs and writes symmetric not_duplicate_of', async () => {
    const existing = makeActivity({
      id: 'org_existing',
      source: 'organizer_website',
      source_url: 'https://club.org/tuesday-kids',
      title: 'Tuesday Taekwondo',
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'org_incoming',
      source: 'organizer_website',
      source_url: 'https://club.org/tuesday-adults',
      title: 'Tuesday Taekwondo',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '19:45' },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.08 }));

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['org_existing']),
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.markedDistinct, 1);
    assert.deepEqual(res.deleteIds, []);
    const byId = new Map(res.activitiesToUpsert.map(d => [d.id, d]));
    assert.deepEqual(byId.get('org_incoming').not_duplicate_of, ['org_existing']);
    assert.deepEqual(byId.get('org_existing').not_duplicate_of, ['org_incoming']);
    assert.equal(byId.get('org_incoming').needs_review, false);
  });

  it('auto-merges duplicate borderline pairs into existing survivor, emits uniform merge delta, and omits unpersisted incoming from deleteIds', async () => {
    const existing = makeActivity({
      id: 'facebook_existing',
      source: 'facebook',
      source_url: 'https://facebook.com/events/123',
      title: 'Friday Night Volleyball',
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'eventbrite_incoming',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/123',
      title: 'Friday Night Volleyball',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '19:45' },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.93 }));

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['facebook_existing']),
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.merged, 1);
    assert.deepEqual(res.deleteIds, []);
    assert.equal(res.activitiesToUpsert.length, 1);
    assert.equal(res.activitiesToUpsert[0].id, 'facebook_existing');
    assert.equal(res.activitiesToUpsert[0].source_url, 'https://eventbrite.com.au/e/123');
    assert.deepEqual(res.merges, [{
      incomingId: 'eventbrite_incoming',
      survivorId: 'facebook_existing',
      survivorWasCurated: true,
      reason: 'llm_duplicate'
    }]);
  });

  it('includes superseded existing doc IDs in deleteIds when present in persistedIds', async () => {
    const existing = makeActivity({
      id: 'fb_newer_existing',
      source: 'facebook',
      source_url: 'https://facebook.com/events/999',
      title: 'Sunday Pickleball',
      created_at: '2026-11-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'eb_older_incoming',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/999',
      title: 'Sunday Pickleball',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '19:45' },
      created_at: '2026-10-01T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.92 }));

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['fb_newer_existing']),
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.deepEqual(res.deleteIds, ['fb_newer_existing']);
    assert.equal(res.activitiesToUpsert.length, 1);
    assert.equal(res.activitiesToUpsert[0].id, 'eb_older_incoming');
  });

  it('keeps uncertain pairs (0.20 < P(dup) < 0.75) flagged with deterministic duplicate_review rationale', async () => {
    const existing = makeActivity({
      id: 'eb_uncertain_1',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/u1',
      title: 'Saturday Social Run',
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'fb_uncertain_2',
      source: 'facebook',
      source_url: 'https://facebook.com/events/u2',
      title: 'Saturday Social Run',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: null },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.54 }));

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['eb_uncertain_1']),
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.flaggedForAdmin, 1);
    const flagged = res.activitiesToUpsert.find(d => d.id === 'fb_uncertain_2');
    assert.equal(flagged.needs_review, true);
    assert.equal(flagged.review_reason, 'possible_duplicate');
    assert.equal(flagged.duplicate_review.confidence, 'low');
    assert.match(flagged.duplicate_review.reason, /54% duplicate/i);
  });

  it('no-ops cleanly on null client, noLlm: true, client without createDecision, or API error', async () => {
    const existing = makeActivity({ id: 'a1' });
    const staged = makeActivity({
      id: 'b1',
      source: 'facebook',
      source_url: 'https://facebook.com/events/b1',
      title: 'Chess Night',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'a1',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', start_date: null, start_time: null }
    });

    const noClient = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      decisionClient: null,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(noClient.llmReview.enabled, false);
    assert.equal(noClient.activitiesToUpsert[0].review_reason, 'possible_duplicate');

    const noLlmRes = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      decisionClient: makeFakeDecisionClient(() => ({ pDuplicate: 0.1 })),
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(noLlmRes.llmReview.enabled, false);

    const bareClient = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      decisionClient: {},
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(bareClient.llmReview.enabled, false);

    const errClient = {
      model: 'gemini-decision-2',
      async createDecision() {
        throw new Error('503 unavailable');
      }
    };
    const errRes = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      decisionClient: errClient,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(errRes.llmReview.stats.failedBatches, 1);
    assert.equal(errRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  });
});

describe('createActivityIngestionCommitter inline Decision 2 review integration', () => {
  it('auto-dismisses borderline pair during commit() and respects noLlm', async () => {
    const existing = makeActivity({
      id: 'eb_commit_1',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/commit-1',
      title: 'Community Table Tennis',
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'council_commit_2',
      source: 'council',
      source_url: 'https://council.wa.gov.au/table-tennis',
      title: 'Community Table Tennis',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '19:45' },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    let decisionCalls = 0;
    const decisionClient = makeFakeDecisionClient((_input, { questions }) => {
      if (questions?.is_duplicate) {
        decisionCalls += 1;
      }
      return { pDuplicate: 0.08 };
    });

    const adapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter,
      decisionClient,
      noLlm: false,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.commit({ activities: [incoming] });
    assert.equal(decisionCalls, 1);
    assert.equal(adapter.activities.get('council_commit_2').needs_review, false);
    assert.deepEqual(adapter.activities.get('council_commit_2').not_duplicate_of, ['eb_commit_1']);

    const noLlmAdapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const noLlmCommitter = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter: noLlmAdapter,
      decisionClient,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    await noLlmCommitter.commit({ activities: [incoming] });
    assert.equal(decisionCalls, 1);
    assert.equal(noLlmAdapter.activities.get('council_commit_2').review_reason, 'possible_duplicate');
  });

  it('runs inline duplicate review during stage() + flush() before persisting', async () => {
    const existing = makeActivity({
      id: 'eb_stage_1',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/stage-1',
      title: 'Social Squash',
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const staged = makeActivity({
      id: 'fb_stage_2',
      source: 'facebook',
      source_url: 'https://facebook.com/events/stage-2',
      title: 'Social Squash',
      schedule: { recurrence: 'weekly', weekday: 'Tuesday', day_of_week: 2, start_date: null, start_time: '19:45' },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.11 }));

    const adapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter,
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.stage(staged);
    await committer.flush();

    assert.equal(adapter.activities.get('fb_stage_2').needs_review, false);
    assert.deepEqual(adapter.activities.get('fb_stage_2').not_duplicate_of, ['eb_stage_1']);
    assert.equal(committer.getStats().llmDuplicateReview.markedDistinct, 1);
  });

  it('retargets a 3rd Activity pointing to an LLM-merged redundant Activity to its survivor', async () => {
    const survivor = makeActivity({
      id: 'eb_surv_1',
      source: 'eventbrite',
      source_id: 'surv_1',
      title: 'Perth Social Badminton',
      schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '19:00' }
    });
    const redundant = makeActivity({
      id: 'fb_red_2',
      source: 'facebook',
      source_id: 'red_2',
      title: 'Tuesday Badminton Night',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_surv_1',
      schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '19:00' }
    });
    const third = makeActivity({
      id: 'council_third_3',
      source: 'council',
      source_id: 'third_3',
      title: 'Badminton Club Social',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'fb_red_2',
      duplicate_review: { verdict: 'duplicate', confidence: 'low', candidate_id: 'fb_red_2' },
      schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '19:00' }
    });

    const decisionClient = makeFakeDecisionClient(() => ({ pDuplicate: 0.92 }));

    const res = await deduplicateAndReviewIngestion({
      incoming: [redundant],
      catalog: [survivor, third],
      persistedIds: ['eb_surv_1', 'council_third_3'],
      decisionClient,
      now: () => '2026-12-01T00:00:00.000Z',
      logger: { log() {}, warn() {}, error() {} }
    });

    const updatedThird = res.activitiesToUpsert.find(a => a.id === 'council_third_3');
    assert.ok(updatedThird);
    assert.equal(updatedThird.duplicate_candidate_id, 'eb_surv_1');
    assert.equal(updatedThird.duplicate_review, null);
    assert.equal(updatedThird.review_reason, 'possible_duplicate');
  });

  it('auto-merges solely at P(dup) >= 0.75 while escalating below threshold', async () => {
    const mergeA = makeActivity({
      id: 'org_merge_a',
      source: 'organizer_website',
      source_url: 'https://club.org/fencing-a',
      title: 'General Fencing Session',
      venue: { id: null, name: 'Unknown Hall', is_fallback: true, coordinates: { lat: -31.95, lng: 115.86 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '18:30' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const mergeB = makeActivity({
      id: 'org_merge_b',
      source: 'organizer_website',
      source_url: 'https://club.org/fencing-b',
      title: 'General Fencing Session - Wednesday',
      venue: { id: null, name: 'Unknown Hall', is_fallback: true, coordinates: { lat: -31.95, lng: 115.86 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '18:30' },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_merge_a',
      created_at: '2026-10-05T00:00:00.000Z'
    });

    const lowDupA = makeActivity({
      id: 'org_lowdup_a',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-1',
      title: 'Thursday Evening Yoga',
      schedule: { recurrence: 'weekly', weekday: 'Thursday', day_of_week: 4, start_date: null, start_time: '18:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const lowDupB = makeActivity({
      id: 'org_lowdup_b',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-2',
      title: 'Thursday Evening Yoga',
      schedule: { recurrence: 'weekly', weekday: 'Thursday', day_of_week: 4, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_lowdup_a',
      created_at: '2026-10-05T00:00:00.000Z'
    });

    const boundaryA = makeActivity({
      id: 'org_boundary_a',
      source: 'organizer_website',
      source_url: 'https://club.org/pilates-1',
      title: 'Friday Morning Pilates',
      schedule: { recurrence: 'weekly', weekday: 'Friday', day_of_week: 5, start_date: null, start_time: '09:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const boundaryB = makeActivity({
      id: 'org_boundary_b',
      source: 'organizer_website',
      source_url: 'https://club.org/pilates-2',
      title: 'Friday Morning Pilates',
      schedule: { recurrence: 'weekly', weekday: 'Friday', day_of_week: 5, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_boundary_a',
      created_at: '2026-10-05T00:00:00.000Z'
    });

    const decisionClient = makeFakeDecisionClient(input => {
      if (input.includes('General Fencing Session')) {
        return { pDuplicate: 0.79 };
      }
      if (input.includes('Thursday Evening Yoga')) {
        return { pDuplicate: 0.74 };
      }
      return { pDuplicate: 0.75 };
    });

    const reviewed = await deduplicateCatalog({
      existingActivities: [mergeA, mergeB, lowDupA, lowDupB, boundaryA, boundaryB],
      decisionClient,
      now: () => '2026-12-16T00:00:00.000Z',
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(reviewed.llmReview.stats.merged, 2);
    assert.equal(reviewed.llmReview.stats.flaggedForAdmin, 1);
    assert.deepEqual(reviewed.activityIdsToDelete.sort(), ['org_boundary_b', 'org_merge_b']);

    const byId = new Map(reviewed.activitiesToUpdate.map(d => [d.id, d]));
    assert.equal(byId.get('org_lowdup_b').review_reason, 'possible_duplicate');
    assert.equal(byId.get('org_lowdup_b').duplicate_review.confidence, 'low');
    assert.ok(byId.has('org_merge_a'));
    assert.ok(byId.has('org_boundary_a'));
  });

  it('omits removed fields, source_url, and Shared Normalized URL from AI reviewer input', () => {
    const actA = makeActivity({
      id: 'act_url_a',
      source: 'facebook',
      source_url: 'https://www.facebook.com/events/1841998640304789',
      category: 'sports',
      subcategory: 'Badminton',
      venue: {
        id: 'venue_loftus',
        name: 'Loftus Recreation Centre',
        suburb: 'Leederville',
        address: '99 Loftus St, Leederville'
      },
      organizer: {
        id: 'org_perth_badminton',
        name: 'Perth Badminton'
      },
      cost: {
        is_free: false,
        description: '$15 per session'
      }
    });
    const actB = makeActivity({
      id: 'act_url_b',
      source: 'eventbrite',
      source_url: 'https://www.facebook.com/events/1748759550151585'
    });

    const summary = summarizeActivityForDuplicateReview(actA);
    assert.equal('id' in summary, false);
    assert.equal('category' in summary, false);
    assert.equal('subcategory' in summary, false);
    assert.equal('cost' in summary, false);
    assert.equal('source' in summary, false);
    assert.equal('source_url' in summary, false);
    assert.deepEqual(summary.venue, {
      name: 'Loftus Recreation Centre',
      suburb: 'Leederville',
      address: '99 Loftus St, Leederville'
    });
    assert.deepEqual(summary.organizer, {
      name: 'Perth Badminton'
    });

    const input = buildDuplicateDecisionInput(
      { activity: actA, candidate: actB },
      {
        scheduleDateMatches: true,
        timeDiffMinutes: 0,
        sameCanonicalVenue: false,
        distanceMeters: null,
        fallbackA: true,
        fallbackB: true,
        sameOrg: true,
        sharedUrl: true,
        jaccard: 0.5,
        allSmallerContained: false
      }
    );

    assert.doesNotMatch(input, /Fallback Venue Pin/);
    assert.doesNotMatch(input, /act_url_a|act_url_b/);
    assert.doesNotMatch(input, /venue_loftus/);
    assert.match(input, /99 Loftus St, Leederville/);
    assert.doesNotMatch(input, /org_perth_badminton/);
    assert.doesNotMatch(input, /\$15 per session/);
    assert.doesNotMatch(input, /"category"|"subcategory"|"cost"|"source"/);
    assert.doesNotMatch(input, /source_url/);
    assert.doesNotMatch(input, /Shared Normalized URL/);
    assert.doesNotMatch(input, /1841998640304789/);
    assert.doesNotMatch(input, /1748759550151585/);
  });

  it('includes Venue Name/Address Overlap signal for fallback-pin shorthand venue names', () => {
    const tavern = makeActivity({
      id: 'org_cobblers_a',
      title: 'INXS by KICK - Mandurah',
      venue: {
        id: 'venue_cobblers_tavern',
        name: 'Cobblers Tavern',
        suburb: 'Falcon',
        address: '101 Old Coast Rd, Falcon WA 6210'
      }
    });
    const shorthand = makeActivity({
      id: 'org_cobblers_b',
      title: 'INXS by KICK - Mandurah',
      venue: {
        id: null,
        name: 'Cobblers Falcon',
        is_fallback: true
      }
    });

    const overlapInput = buildDuplicateDecisionInput(
      { activity: tavern, candidate: shorthand },
      {
        scheduleDateMatches: true,
        timeDiffMinutes: 0,
        sameCanonicalVenue: false,
        distanceMeters: null,
        fallbackA: false,
        fallbackB: true,
        sameOrg: false,
        sharedUrl: false,
        jaccard: 1,
        allSmallerContained: true
      }
    );
    assert.match(overlapInput, /Venue Distance: unknown \(fallback pin — one or both venues unresolved\)/);
    assert.match(overlapInput, /Venue Name\/Address Overlap: yes/);

    const distinctVenue = makeActivity({
      id: 'org_other_b',
      title: 'INXS by KICK - Mandurah',
      venue: {
        id: null,
        name: 'Oceanic Bar Mandurah',
        is_fallback: true
      }
    });
    const noOverlapInput = buildDuplicateDecisionInput(
      { activity: tavern, candidate: distinctVenue },
      {
        scheduleDateMatches: true,
        timeDiffMinutes: 0,
        sameCanonicalVenue: false,
        distanceMeters: null,
        fallbackA: false,
        fallbackB: true,
        sameOrg: false,
        sharedUrl: false,
        jaccard: 1,
        allSmallerContained: true
      }
    );
    assert.match(noOverlapInput, /Venue Name\/Address Overlap: no/);
  });

  it('tells the reviewer an Organizer is unknown, not different, when a Listing names none', () => {
    const named = makeActivity({ id: 'victoria_park_2012', title: 'nom! Families', organizer: { id: 'org_vic_park', name: 'Town of Victoria Park' } });
    const review = (candidate) => {
      const signals = computePairComparisonSignals(named, candidate);
      return {
        input: buildDuplicateDecisionInput({ activity: named, candidate }, signals),
        reason: formatDuplicateSignalReason(0.35, signals)
      };
    };

    const unnamed = review(makeActivity({ id: 'humanitix_1', title: 'nom! Families', organizer: null }));
    assert.match(unnamed.input, /Same Canonical Organizer: unknown/);
    assert.match(unnamed.reason, /unknown Organizer/);

    // Records stored before Organizers could be absent carry the title in their place.
    const legacy = review(makeActivity({ id: 'humanitix_1', title: 'nom! Families', organizer: { id: 'org_nom_families', name: 'nom! Families' } }));
    assert.match(legacy.input, /Same Canonical Organizer: unknown/);
    assert.doesNotMatch(legacy.input, /"organizer":\{"name":"nom! Families"\}/);

    const different = review(makeActivity({ id: 'humanitix_1', title: 'nom! Families', organizer: { id: 'org_foodbank', name: 'Foodbank' } }));
    assert.match(different.input, /Same Canonical Organizer: no/);
    assert.match(different.reason, /different Organizer/);
  });

  it('derives schedule.weekday from day_of_week or start_date and preserves legacy weekday fallback', () => {
    const weeklyAct = makeActivity({
      schedule: {
        recurrence: 'weekly',
        day_of_week: 5,
        start_date: null,
        start_time: '17:30',
        end_time: '20:00'
      }
    });
    assert.equal(summarizeActivityForDuplicateReview(weeklyAct).schedule.weekday, 'Friday');

    const datedAct = makeActivity({
      schedule: {
        recurrence: 'none',
        start_date: '2026-12-18',
        start_time: '17:30',
        end_time: '20:00'
      }
    });
    assert.equal(summarizeActivityForDuplicateReview(datedAct).schedule.weekday, 'Friday');

    const legacyAct = makeActivity({
      schedule: {
        recurrence: 'weekly',
        weekday: 'Monday',
        start_time: '18:00'
      }
    });
    assert.equal(summarizeActivityForDuplicateReview(legacyAct).schedule.weekday, 'Monday');
  });
});
