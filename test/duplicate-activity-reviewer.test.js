import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deduplicateAndReviewIngestion,
  deduplicateCatalog,
  reviewStagedActivities
} from '../src/activity-deduplicator.js';
import { createActivityIngestionCommitter } from '../src/activity-ingestion-committer.js';
import { createGeminiFlashClient } from '../src/gemini-flash-client.js';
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

function makeFakeGeminiClient(verdictFn, { model = 'gemini-3.1-flash-lite' } = {}) {
  return {
    model,
    async generateStructuredJson({ systemInstruction, prompt, responseSchema }) {
      const jsonText = prompt.split('Pairs JSON:\n')[1] || '[]';
      const pairs = JSON.parse(jsonText);
      return {
        verdicts: verdictFn(pairs, { systemInstruction, prompt, responseSchema })
      };
    }
  };
}

function extractPairIds(prompt) {
  const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1] || '[]');
  return pairs.map(p => p.pair_id);
}

describe('Activity deduplication + LLM borderline review (deduplicateCatalog)', () => {
  it('resolves high/medium duplicate, high/medium distinct (preserving real-schema review reasons), and low confidence with duplicate_review', async () => {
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

    // Real-schema unmatched_venue (venue.id is null) alongside possible_duplicate
    const distUnmatchedVenueA = makeActivity({
      id: 'org_venue_a',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-a',
      title: 'Wednesday Morning Yoga',
      subcategory: 'Yoga',
      venue: { id: 'venue_yoga', name: 'Perth Yoga Hall', coordinates: { lat: -31.95, lng: 115.86 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '07:00' },
      created_at: '2026-10-02T00:00:00.000Z'
    });
    const distUnmatchedVenueB = makeActivity({
      id: 'org_venue_b',
      source: 'organizer_website',
      source_url: 'https://club.org/yoga-b',
      title: 'Wednesday Morning Yoga',
      subcategory: 'Yoga',
      venue: { id: null, name: 'Unknown Yoga Room', coordinates: { lat: -31.95, lng: 115.86 } },
      schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: null },
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'org_venue_a',
      created_at: '2026-10-06T00:00:00.000Z'
    });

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

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => {
        if (p.pair_id.includes('dup')) {
          return {
            pair_id: p.pair_id,
            verdict: 'duplicate',
            confidence: 'high',
            reason: 'Same weekly futsal session at Loftus.'
          };
        }
        if (p.pair_id.includes('dist')) {
          return {
            pair_id: p.pair_id,
            verdict: 'distinct',
            confidence: 'medium',
            reason: 'Kids and Adults sessions differ.'
          };
        }
        if (p.pair_id.includes('venue')) {
          return {
            pair_id: p.pair_id,
            verdict: 'distinct',
            confidence: 'high',
            reason: 'Different yoga venues.'
          };
        }
        return {
          pair_id: p.pair_id,
          verdict: 'duplicate',
          confidence: 'low',
          reason: 'Description too sparse to confirm.'
        };
      })
    );

    const reviewed = await deduplicateCatalog({
      existingActivities: [
        dupA, dupB,
        distA, distB,
        distUnmatchedVenueA, distUnmatchedVenueB,
        lowA, lowB
      ],
      geminiClient,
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

    // Low confidence stays flagged with duplicate_review
    const updatedLowB = byId.get('fb_low_b');
    assert.equal(updatedLowB.needs_review, true);
    assert.equal(updatedLowB.review_reason, 'possible_duplicate');
    assert.deepEqual(updatedLowB.duplicate_review, {
      verdict: 'duplicate',
      confidence: 'low',
      reason: 'Description too sparse to confirm.',
      candidate_id: 'eb_low_a',
      model: 'gemini-3.1-flash-lite',
      reviewed_at: '2026-12-10T01:02:03.000Z'
    });
  });

  it('batches pairs in chunks of 10, skips existing duplicate_review unless recheck is true, and handles transient vs circuit-breaker errors', async () => {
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
                model: 'gemini-3.1-flash-lite',
                reviewed_at: '2026-12-01T00:00:00.000Z'
              }
            }
          : {}),
        created_at: '2026-10-02T00:00:00.000Z'
      });
      existingActivities.push(a, b);
    }

    const batchSizes = [];
    const client = makeFakeGeminiClient(pairs => {
      batchSizes.push(pairs.length);
      return pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'distinct',
        confidence: 'high',
        reason: 'Distinct.'
      }));
    });

    const firstPass = await deduplicateCatalog({
      existingActivities,
      geminiClient: client,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.deepEqual(batchSizes, [10, 1]);
    assert.equal(firstPass.llmReview.stats.skippedExistingReview, 1);
    assert.equal(firstPass.llmReview.stats.evaluated, 11);

    batchSizes.length = 0;
    const recheckPass = await deduplicateCatalog({
      existingActivities,
      geminiClient: client,
      recheck: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.deepEqual(batchSizes, [10, 2]);
    assert.equal(recheckPass.llmReview.stats.skippedExistingReview, 0);
    assert.equal(recheckPass.llmReview.stats.evaluated, 12);

    // Transient failure on batch 1 still attempts batch 2
    let callNum = 0;
    const transientClient = createGeminiFlashClient({
      apiKey: 'test-key',
      sleepFn: async () => {},
      fetchFn: async (_url, init) => {
        callNum += 1;
        if (callNum === 1) {
          return new Response('server error', { status: 500 });
        }
        const body = JSON.parse(init.body);
        const promptText = body.contents[0].parts[0].text;
        const pairIds = extractPairIds(promptText);
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    verdicts: pairIds.map(id => ({
                      pair_id: id,
                      verdict: 'distinct',
                      confidence: 'high',
                      reason: 'Distinct.'
                    }))
                  })
                }]
              }
            }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    });

    const transientResult = await deduplicateCatalog({
      existingActivities,
      geminiClient: transientClient,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(transientResult.llmReview.circuitBreakerTripped, false);
    assert.equal(transientResult.llmReview.stats.failedBatches, 1);
    assert.equal(transientResult.llmReview.stats.batches, 1);
    assert.equal(transientResult.llmReview.stats.evaluated, 1);

    // 401 trips circuit breaker immediately and halts remaining batches
    let authCalls = 0;
    const breakerClient = createGeminiFlashClient({
      apiKey: 'bad-key',
      sleepFn: async () => {},
      fetchFn: async () => {
        authCalls += 1;
        return new Response('unauthorized', { status: 401 });
      }
    });

    const breakerResult = await deduplicateCatalog({
      existingActivities,
      geminiClient: breakerClient,
      recheck: false,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(authCalls, 1);
    assert.equal(breakerResult.llmReview.circuitBreakerTripped, true);
    assert.equal(breakerResult.llmReview.circuitBreakerReason, 'auth_error');
    assert.equal(breakerResult.llmReview.stats.failedBatches, 1);
  });

  it('sends compact pair JSON, systemInstruction, and responseSchema to Gemini', async () => {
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
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        const promptText = capturedBody.contents[0].parts[0].text;
        const pairIds = extractPairIds(promptText);
        return new Response(
          JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    verdicts: pairIds.map(id => ({
                      pair_id: id,
                      verdict: 'duplicate',
                      confidence: 'high',
                      reason: 'Same session.'
                    }))
                  })
                }]
              }
            }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    });

    await deduplicateCatalog({
      existingActivities: [a, b],
      geminiClient: client,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.ok(capturedBody);
    assert.match(capturedBody.systemInstruction.parts[0].text, /borderline duplicate Activity pairs/i);
    assert.deepEqual(capturedBody.generationConfig.responseSchema.required, ['verdicts']);
    const promptPairs = JSON.parse(capturedBody.contents[0].parts[0].text.split('Pairs JSON:\n')[1]);
    assert.equal(promptPairs.length, 1);
    assert.equal(promptPairs[0].pair_id, 'act_compact_b::act_compact_a');
    assert.equal(promptPairs[0].activity_a.description, 'Friendly social pickleball.');
    assert.equal(promptPairs[0].activity_b.description, 'Friendly social pickleball for all skill levels. Extra spaces.');
    assert.equal(promptPairs[0].activity_a.venue.coordinates, undefined);
  });
});

describe('Ingestion deduplication + LLM review (deduplicateAndReviewIngestion & reviewStagedActivities)', () => {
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

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'distinct',
        confidence: 'high',
        reason: 'Separate age groups.'
      }))
    );

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['org_existing']),
      geminiClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.markedDistinct, 1);
    assert.deepEqual(res.deleteIds, []);
    const byId = new Map(res.activitiesToUpsert.map(d => [d.id, d]));
    assert.equal(byId.get('org_incoming').needs_review, false);
    assert.equal(byId.get('org_incoming').review_reason, null);
    assert.equal(byId.get('org_incoming').duplicate_candidate_id, null);
    assert.deepEqual(byId.get('org_incoming').not_duplicate_of, ['org_existing']);
    assert.deepEqual(byId.get('org_existing').not_duplicate_of, ['org_incoming']);
  });

  it('auto-merges duplicate borderline pairs into existing survivor, emits uniform merge delta, and omits unpersisted incoming from deleteIds', async () => {
    const existing = makeActivity({
      id: 'eb_existing',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/1',
      title: 'Friday Night Volleyball',
      schedule: { recurrence: 'weekly', weekday: 'Friday', day_of_week: 5, start_date: null, start_time: '19:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'fb_incoming',
      source: 'facebook',
      source_url: 'https://facebook.com/events/1',
      title: 'Friday Night Volleyball',
      schedule: { recurrence: 'weekly', weekday: 'Friday', day_of_week: 5, start_date: null, start_time: null },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'duplicate',
        confidence: 'high',
        reason: 'Same weekly volleyball session.'
      }))
    );

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['eb_existing']),
      geminiClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.merged, 1);
    assert.deepEqual(res.deleteIds, []);
    assert.equal(res.activitiesToUpsert.length, 1);
    assert.equal(res.activitiesToUpsert[0].id, 'eb_existing');
    assert.equal(res.merges.length, 1);
    assert.equal(res.merges[0].survivorId, 'eb_existing');
    assert.equal(res.merges[0].incomingId, 'fb_incoming');
  });

  it('includes superseded existing doc IDs in deleteIds when present in persistedIds', async () => {
    const existingNewer = makeActivity({
      id: 'fb_existing_newer',
      source: 'facebook',
      source_url: 'https://facebook.com/events/2',
      title: 'Saturday Bowls',
      schedule: { recurrence: 'weekly', weekday: 'Saturday', day_of_week: 6, start_date: null, start_time: '19:00' },
      created_at: '2026-11-10T00:00:00.000Z'
    });
    const incomingOlder = makeActivity({
      id: 'eb_incoming_older',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/2',
      title: 'Saturday Bowls',
      schedule: { recurrence: 'weekly', weekday: 'Saturday', day_of_week: 6, start_date: null, start_time: null },
      created_at: '2026-10-01T00:00:00.000Z'
    });

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'duplicate',
        confidence: 'medium',
        reason: 'Same bowls session.'
      }))
    );

    const res = await deduplicateAndReviewIngestion({
      incoming: [incomingOlder],
      catalog: [existingNewer],
      persistedIds: new Set(['fb_existing_newer']),
      geminiClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.deepEqual(res.deleteIds, ['fb_existing_newer']);
    assert.equal(res.activitiesToUpsert[0].id, 'eb_incoming_older');
  });

  it('keeps low-confidence pairs flagged with duplicate_review rationale', async () => {
    const existing = makeActivity({
      id: 'eb_existing_low',
      source: 'eventbrite',
      source_url: 'https://eventbrite.com.au/e/low',
      title: 'Sunday Chess',
      schedule: { recurrence: 'weekly', weekday: 'Sunday', day_of_week: 0, start_date: null, start_time: '14:00' },
      created_at: '2026-10-01T00:00:00.000Z'
    });
    const incoming = makeActivity({
      id: 'fb_incoming_low',
      source: 'facebook',
      source_url: 'https://facebook.com/events/low',
      title: 'Sunday Chess',
      schedule: { recurrence: 'weekly', weekday: 'Sunday', day_of_week: 0, start_date: null, start_time: null },
      created_at: '2026-11-01T00:00:00.000Z'
    });

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'distinct',
        confidence: 'low',
        reason: 'Not enough detail.'
      }))
    );

    const res = await deduplicateAndReviewIngestion({
      incoming: [incoming],
      catalog: [existing],
      persistedIds: new Set(['eb_existing_low']),
      geminiClient,
      now: () => '2026-12-10T05:00:00.000Z',
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(res.llmReview.stats.flaggedForAdmin, 1);
    const flagged = res.activitiesToUpsert.find(a => a.id === 'fb_incoming_low');
    assert.equal(flagged.needs_review, true);
    assert.equal(flagged.review_reason, 'possible_duplicate');
    assert.equal(flagged.duplicate_review.confidence, 'low');
    assert.equal(flagged.duplicate_review.reason, 'Not enough detail.');
  });

  it('no-ops cleanly on null client, noLlm: true, client without generateStructuredJson, or API error', async () => {
    const existing = makeActivity({ id: 'a1', title: 'Chess Night' });
    const staged = makeActivity({
      id: 'a2',
      source: 'facebook',
      source_url: 'https://facebook.com/events/chess',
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
      geminiClient: null,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(noClient.llmReview.enabled, false);
    assert.equal(noClient.activitiesToUpsert[0].review_reason, 'possible_duplicate');

    const noLlmRes = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      geminiClient: makeFakeGeminiClient(() => []),
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(noLlmRes.llmReview.enabled, false);

    const bareClient = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      geminiClient: {},
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(bareClient.llmReview.enabled, false);

    const errClient = {
      model: 'gemini-3.1-flash-lite',
      async generateStructuredJson() {
        throw new Error('503 unavailable');
      }
    };
    const errRes = await reviewStagedActivities({
      stagedActivities: [staged],
      catalog: [existing, staged],
      persistedIds: new Set(['a1']),
      geminiClient: errClient,
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(errRes.llmReview.stats.failedBatches, 1);
    assert.equal(errRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  });
});

describe('createActivityIngestionCommitter inline LLM review integration', () => {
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

    let geminiCalls = 0;
    const geminiClient = makeFakeGeminiClient(pairs => {
      geminiCalls += 1;
      return pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'distinct',
        confidence: 'high',
        reason: 'Distinct sessions.'
      }));
    });

    const adapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter,
      geminiClient,
      noLlm: false,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.commit({ activities: [incoming] });
    assert.equal(geminiCalls, 1);
    assert.equal(adapter.activities.get('council_commit_2').needs_review, false);
    assert.deepEqual(adapter.activities.get('council_commit_2').not_duplicate_of, ['eb_commit_1']);

    const noLlmAdapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const noLlmCommitter = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter: noLlmAdapter,
      geminiClient,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    await noLlmCommitter.commit({ activities: [incoming] });
    assert.equal(geminiCalls, 1);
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

    const geminiClient = makeFakeGeminiClient(pairs =>
      pairs.map(p => ({
        pair_id: p.pair_id,
        verdict: 'distinct',
        confidence: 'high',
        reason: 'Separate squash grades.'
      }))
    );

    const adapter = createMemoryFirestoreAdapter({ activities: [existing] });
    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      adapter,
      geminiClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.stage(staged);
    await committer.flush();

    assert.equal(adapter.activities.get('fb_stage_2').needs_review, false);
    assert.deepEqual(adapter.activities.get('fb_stage_2').not_duplicate_of, ['eb_stage_1']);
    assert.equal(committer.getStats().llmDuplicateReview.markedDistinct, 1);
  });
});
