import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createActivityIngestionCommitter } from '../src/activity-ingestion-committer.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

function makeActivity(overrides = {}) {
  return {
    id: 'act_1',
    title: 'Morning Social Tennis',
    category: 'sports',
    subcategory: 'Tennis',
    cost: 10,
    is_free: false,
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-20',
      start_timestamp: '2026-12-20T09:00:00+08:00',
      day_of_week: 'Sunday',
      start_time: '09:00'
    },
    venue: {
      id: 'venue_kings_park',
      name: 'Kings Park Tennis Club',
      suburb: 'West Perth',
      coordinates: { lat: -31.9615, lng: 115.8435 }
    },
    organizer: {
      id: 'org_perth_tennis',
      name: 'Perth Tennis Club'
    },
    region: 'greater_perth',
    source: 'council',
    source_key: 'council:act_1',
    source_url: 'https://example.org/tennis-1',
    ...overrides
  };
}

describe('createActivityIngestionCommitter', () => {
  it('deduplicates against catalog, extracts side-effect Organizers/Regions, and suppresses curated Organizer overwrites on merge', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const existingCurated = makeActivity({
      id: 'act_existing',
      title: 'Morning Social Tennis',
      needs_review: false,
      curated_fields: ['organizer'],
      organizer: { id: 'org_curated', name: 'Curated Club' },
      source: 'facebook',
      source_key: 'facebook:act_existing',
      source_url: 'https://facebook.com/events/1'
    });

    const incomingDuplicate = makeActivity({
      id: 'act_incoming_dup',
      title: 'Morning Social Tennis',
      organizer: { id: 'org_new_should_suppress', name: 'New Uncurated Club' },
      source: 'council',
      source_key: 'council:act_incoming_dup',
      source_url: 'https://council.wa.gov.au/tennis'
    });

    const incomingDistinct = makeActivity({
      id: 'act_distinct',
      title: 'Evening Badminton Drop-In',
      subcategory: 'Badminton',
      organizer: { id: 'org_badminton', name: 'Perth Badminton' },
      source: 'council',
      source_key: 'council:act_distinct',
      source_url: 'https://council.wa.gov.au/badminton'
    });

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existingCurated],
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [incomingDuplicate, incomingDistinct]
    });

    assert.equal(res.upserted, 2);
    assert.equal(adapter.activities.size, 2);
    assert.ok(adapter.activities.has('act_existing'));
    assert.ok(adapter.activities.has('act_distinct'));

    // Side-effect Organizer from the curated survivor's merge must be suppressed,
    // while the distinct Activity's Organizer and Region are persisted.
    assert.deepEqual(Array.from(adapter.organizers.keys()), ['org_badminton']);
    assert.ok(adapter.regions.size >= 1);
    assert.ok(adapter.regions.has('perth'));
  });

  it('honors explicit canonicalEntitiesByActivityId overrides (including organizer: null)', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const act = makeActivity({
      id: 'act_unattributed',
      organizer: { id: 'org_fallback', name: 'Fallback Org' }
    });

    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const canonicalEntitiesByActivityId = new Map([
      ['act_unattributed', { organizer: null, region: { id: 'reg_greater_perth', name: 'Greater Perth' } }]
    ]);

    await committer.commit({
      activities: [act],
      canonicalEntitiesByActivityId
    });

    assert.equal(adapter.activities.size, 1);
    assert.equal(adapter.organizers.size, 0);
    assert.deepEqual(Array.from(adapter.regions.keys()), ['reg_greater_perth']);
  });

  it('runs inline LLM duplicate review: merges, deletes persisted redundant ID, and transfers/suppresses Organizer', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const existing = makeActivity({
      id: 'act_survivor',
      title: 'Sunday Pickleball Social',
      needs_review: false,
      curated_fields: ['organizer'],
      organizer: { id: 'org_curated', name: 'Curated Pickleball' },
      source: 'eventbrite',
      source_key: 'eventbrite:survivor',
      source_url: 'https://eventbrite.com.au/e/survivor',
      created_at: '2026-10-01T00:00:00.000Z'
    });

    // Different enough title to trigger borderline rather than deterministic merge
    const incomingBorderline = makeActivity({
      id: 'act_borderline',
      title: 'Sunday Pickleball Social',
      schedule: {
        recurrence: 'none',
        start_date: '2026-12-20',
        day_of_week: 'Sunday',
        start_time: null
      },
      organizer: { id: 'org_incoming', name: 'Incoming Pickleball' },
      source: 'facebook',
      source_key: 'facebook:borderline',
      source_url: 'https://facebook.com/events/999',
      created_at: '2026-11-15T00:00:00.000Z'
    });

    const decisionClient = {
      model: 'gemini-decision-2',
      async createDecision() {
        return {
          answers: {
            is_duplicate: { type: 'noul', noul: 0.94, confidence: 0.94 },
            has_enough_info: { type: 'noul', noul: 0.90, confidence: 0.90 }
          }
        };
      }
    };

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      persistedActivityIds: new Set(['act_survivor']),
      adapter,
      decisionClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [incomingBorderline]
    });

    assert.equal(res.deleteIds.length, 0);
    assert.equal(
      adapter.calls.filter(c => c.method === 'batchApplyActivityDeduplication').length,
      0
    );
    assert.equal(adapter.activities.size, 1);
    assert.ok(adapter.activities.has('act_survivor'));
    assert.equal(adapter.organizers.size, 0);
    assert.equal(committer.getStats().llmDuplicateReview.merged, 1);
  });

  it('serializes concurrent commit() calls and persists nonActivityItems via batchUpsertListings', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const act1 = makeActivity({ id: 'act_c1', title: 'Yoga in the Park' });
    const act2 = makeActivity({
      id: 'act_c2',
      title: 'Yoga in the Park',
      source: 'eventbrite',
      source_key: 'eventbrite:c2',
      source_url: 'https://eventbrite.com.au/e/2'
    });
    const orgListing = { id: 'org_standalone', name: 'Standalone Club', type: 'organizer' };

    const [r1, r2] = await Promise.all([
      committer.commit({ activities: [act1], nonActivityItems: [orgListing] }),
      committer.commit({ activities: [act2] })
    ]);

    assert.equal(r1.upserted, 2);
    assert.equal(r2.upserted, 1);
    const listingCalls = adapter.calls.filter(c => c.method === 'batchUpsertListings');
    assert.equal(listingCalls.length, 1);
    assert.equal(listingCalls[0].args.length, 2);
    assert.equal(adapter.activities.size, 1);
    assert.ok(adapter.organizers.has('org_standalone'));
    assert.equal(committer.getCatalog().length, 1);
  });

  it('supports buffered stage() and flush() with autoFlushSize and dryRun', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      dryRun: true,
      autoFlushSize: 2,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.stage(makeActivity({ id: 'act_s1', title: 'Archery Come and Try', source_key: 'fb:1', source_url: 'https://fb.com/1' }));
    await committer.stage(makeActivity({ id: 'act_s2', title: 'Boxing Fitness Class', source_key: 'fb:2', source_url: 'https://fb.com/2' }));
    await committer.stage(makeActivity({ id: 'act_s3', title: 'Rowing Learn to Row', source_key: 'fb:3', source_url: 'https://fb.com/3' }));
    await committer.flush();

    assert.equal(committer.getCommittedActivities().length, 3);
    assert.equal(adapter.activities.size, 0);
    assert.equal(committer.getStats().upsertedCount, 0);
  });

  it('reconciles stale weekly Activities without clobbering freshly upserted IDs', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const staleSingle = makeActivity({
      id: 'organizer_website_stale_weekly',
      title: 'Old Weekly Pilates',
      schedule: { recurrence: 'weekly', day_of_week: 'Monday', start_time: '18:00' },
      source: 'organizer_website',
      source_key: 'organizer_website:https://club.org.au/classes#old',
      source_url: 'https://club.org.au/classes',
      sources: [{
        source: 'organizer_website',
        source_key: 'organizer_website:https://club.org.au/classes#old',
        source_url: 'https://club.org.au/classes'
      }],
      source_keys: ['organizer_website:https://club.org.au/classes#old']
    });

    const freshWeekly = makeActivity({
      id: 'organizer_website_fresh_weekly',
      title: 'New Weekly Pilates',
      schedule: { recurrence: 'weekly', day_of_week: 'Wednesday', start_time: '18:00' },
      source: 'organizer_website',
      source_key: 'organizer_website:https://club.org.au/classes#new',
      source_url: 'https://club.org.au/classes',
      sources: [{
        source: 'organizer_website',
        source_key: 'organizer_website:https://club.org.au/classes#new',
        source_url: 'https://club.org.au/classes'
      }],
      source_keys: ['organizer_website:https://club.org.au/classes#new']
    });

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [staleSingle],
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [freshWeekly],
      staleWeeklyCleanUrlSourceKeys: new Map([
        ['https://club.org.au/classes', new Set(['organizer_website:https://club.org.au/classes#new'])]
      ])
    });

    assert.deepEqual(res.deleteIds, ['organizer_website_stale_weekly']);
    const dedupCalls = adapter.calls.filter(c => c.method === 'batchApplyActivityDeduplication');
    assert.deepEqual(dedupCalls.flatMap(c => c.args.deleteIds), ['organizer_website_stale_weekly']);
    assert.deepEqual(Array.from(adapter.activities.keys()), ['organizer_website_fresh_weekly']);
    assert.deepEqual(committer.getCatalog().map(a => a.id), ['organizer_website_fresh_weekly']);
  });

  it('persists newly created Venues from venueResolver across commit() and flush(), deduplicated and dryRun-safe', async () => {
    const adapter = createMemoryFirestoreAdapter();
    const createdVenues = [
      { id: 'venue_dojo_1', name: 'Perth Dojo', google_place_id: 'ChIJ_1', needs_review: true, review_reason: 'crawler_created' }
    ];
    const venueResolver = {
      getCreatedVenues: () => [...createdVenues]
    };

    const committer = createActivityIngestionCommitter({
      adapter,
      venueResolver,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const firstCommit = await committer.commit({
      activities: [makeActivity({ id: 'act_v1', title: 'Karate Beginners' })]
    });
    assert.equal(firstCommit.upsertedVenues, 1);
    assert.equal(adapter.venues.size, 1);

    // Repeating commit() with the same venue already in venueResolver must not re-upsert it
    const secondCommit = await committer.commit({
      activities: [makeActivity({ id: 'act_v2', title: 'Judo Beginners', source_key: 'council:act_v2', source_url: 'https://example.org/judo' })]
    });
    assert.equal(secondCommit.upsertedVenues, 0);

    // Adding a second created venue and calling flush() (even with 0 staged activities) persists only the new one
    createdVenues.push({ id: 'venue_dojo_2', name: 'Joondalup Dojo', google_place_id: 'ChIJ_2', needs_review: true, review_reason: 'crawler_created' });
    const flushRes = await committer.flush();
    assert.equal(flushRes.upsertedVenues, 1);
    assert.deepEqual(Array.from(adapter.venues.keys()), ['venue_dojo_1', 'venue_dojo_2']);
    assert.equal(committer.getStats().upsertedVenuesCount, 2);

    // Dry-run must never write created Venues
    const dryAdapter = createMemoryFirestoreAdapter();
    const dryCommitter = createActivityIngestionCommitter({
      adapter: dryAdapter,
      venueResolver,
      noLlm: true,
      dryRun: true,
      logger: { log() {}, warn() {}, error() {} }
    });
    const dryRes = await dryCommitter.flush();
    assert.equal(dryRes.upsertedVenues, 0);
    assert.equal(dryAdapter.venues.size, 0);
  });

  it('classifies new Activities via decisionClient, reuses unchanged input_hash on re-crawl, and respects noLlm', async () => {
    const adapter = createMemoryFirestoreAdapter();
    let apiCalls = 0;
    const decisionClient = {
      model: 'gemini-decision-2',
      isCircuitOpen: () => false,
      async createDecision() {
        apiCalls += 1;
        return {
          answers: {
            category: { type: 'choice', choice: 'business', confidence: 0.93 },
            sport_subcategory: { type: 'choice', choice: 'other', confidence: 0.9 }
          }
        };
      }
    };

    const rawAct = makeActivity({
      id: 'eventbrite_bni_1',
      source: 'eventbrite',
      source_id: 'bni_1',
      title: 'BNI Networking Breakfast',
      description: 'Weekly business referral meeting',
      category: 'other',
      subcategory: 'other'
    });

    const committer1 = createActivityIngestionCommitter({
      activitiesCatalog: [],
      adapter,
      decisionClient
    });

    const first = await committer1.commit({ activities: [rawAct] });
    assert.equal(apiCalls, 1);
    assert.equal(first.activitiesToUpsert[0].category, 'business');
    assert.equal(first.activitiesToUpsert[0].subcategory, 'business');
    assert.ok(first.activitiesToUpsert[0].classification_meta?.input_hash);
    assert.equal(committer1.getStats().classification.classified, 1);

    const committer2 = createActivityIngestionCommitter({
      activitiesCatalog: first.activitiesToUpsert,
      adapter,
      decisionClient
    });
    const second = await committer2.commit({ activities: [{ ...rawAct, category: 'other', subcategory: 'other' }] });
    assert.equal(apiCalls, 1);
    assert.equal(second.activitiesToUpsert[0].category, 'business');
    assert.equal(committer2.getStats().classification.reused, 1);
  });

  it('clears dangling possible_duplicate flags on stale weekly pruning and TTL-orphaned catalog entries', async () => {
    const staleWeekly = makeActivity({
      id: 'organizer_website_stale_1',
      source: 'organizer_website',
      source_id: 'stale_1',
      source_key: 'organizer_website:stale_1',
      source_url: 'https://organizer.org/sessions',
      raw_source_url: 'https://organizer.org/sessions',
      title: 'Old Wednesday Session',
      schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '18:00' }
    });
    const survivingReferencingStale = makeActivity({
      id: 'organizer_website_surv_2',
      source: 'organizer_website',
      source_id: 'surv_2',
      source_key: 'organizer_website:surv_2',
      source_url: 'https://organizer.org/sessions',
      raw_source_url: 'https://organizer.org/sessions',
      title: 'U7 to U11 Training',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'organizer_website_stale_1',
      duplicate_review: { verdict: 'duplicate', confidence: 'low', candidate_id: 'organizer_website_stale_1' },
      venue: { id: 'venue_unmatched_1', name: 'Melville Oval', is_fallback: true },
      schedule: { recurrence: 'weekly', day_of_week: 3, start_time: null }
    });
    const orphanedByTtl = makeActivity({
      id: 'eb_ttl_orphan_3',
      source: 'eventbrite',
      source_id: 'ttl_orphan_3',
      title: 'Saturday Run',
      needs_review: true,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'eb_expired_gone',
      schedule: { recurrence: 'weekly', day_of_week: 6, start_time: '08:00' }
    });

    const adapter = createMemoryFirestoreAdapter({
      activities: [staleWeekly, survivingReferencingStale, orphanedByTtl]
    });
    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [staleWeekly, survivingReferencingStale, orphanedByTtl],
      adapter,
      noLlm: true
    });

    // Re-crawl https://organizer.org/sessions with only survivingReferencingStale present
    const cleanMap = new Map([
      ['https://organizer.org/sessions', new Set([survivingReferencingStale.source_key])]
    ]);

    const res = await committer.commit({
      activities: [survivingReferencingStale],
      staleWeeklyCleanUrlSourceKeys: cleanMap
    });

    assert.equal(res.deleted, 1);
    assert.equal(adapter.activities.has('organizer_website_stale_1'), false);

    const updatedSurv = adapter.activities.get('organizer_website_surv_2');
    assert.equal(updatedSurv.needs_review, true);
    assert.equal(updatedSurv.review_reason, 'unmatched_venue');
    assert.equal(updatedSurv.duplicate_candidate_id, null);

    const updatedOrphan = adapter.activities.get('eb_ttl_orphan_3');
    assert.equal(updatedOrphan.needs_review, false);
    assert.equal(updatedOrphan.review_reason, null);
    assert.equal(updatedOrphan.duplicate_candidate_id, null);
  });
});
