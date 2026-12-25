import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deduplicateActivities,
  getSourcePriority,
  mergeMatchedActivities,
  planActivityDeduplication,
  reconcileDanglingDuplicateReferences
} from '../src/activity-deduplicator.js';
import { runCrawlerHarness } from '../src/crawler-runner.js';
import { runFacebookSync } from '../src/facebook-sync.js';
import { getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

function makeActivity(overrides = {}) {
  return {
    id: 'facebook_1001',
    region_id: 'perth',
    source: 'facebook',
    source_id: '1001',
    source_url: 'https://www.facebook.com/events/1001/',
    raw_source_url: 'https://www.facebook.com/events/1001/',
    title: 'Perth Social Basketball',
    description: '',
    category: 'sports',
    subcategory: 'basketball',
    organizer: { id: 'org_perth_hoops', name: 'Perth Hoops' },
    venue: {
      id: 'venue_bendat_123',
      name: 'Bendat Basketball Centre',
      coordinates: { lat: -31.9465, lng: 115.7924 },
      geohash: 'qd66h1234'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-01',
      start_time: '18:30',
      end_date: '2026-12-01',
      end_time: '20:30',
      day_of_week: 2
    },
    expire_at: null,
    cost: { is_free: false, display_price: '' },
    demographics: { gender: 'all', age: 'all' },
    verified: true,
    created_at: '2026-11-20T00:00:00.000Z',
    updated_at: '2026-11-20T00:00:00.000Z',
    ...overrides
  };
}

test('Slice 1: merges high-confidence cross-source duplicate into first-seen ID with source_url precedence', () => {
  const existingFacebook = makeActivity({
    id: 'facebook_1001',
    source: 'facebook',
    source_id: '1001',
    source_url: 'https://www.facebook.com/events/1001/',
    raw_source_url: 'https://www.facebook.com/events/1001/',
    verified: true,
    description: '',
    cost: { is_free: false, display_price: '' }
  });

  const incomingEventbrite = makeActivity({
    id: 'eventbrite_2002',
    source: 'eventbrite',
    source_id: '2002',
    source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-2002',
    raw_source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-2002',
    verified: true,
    description: 'Weekly social basketball games for all skill levels.',
    cost: { is_free: false, display_price: '$15' },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-01',
      start_time: '18:45',
      end_date: '2026-12-01',
      end_time: '20:45',
      day_of_week: 2
    },
    venue: {
      id: 'venue_bendat_123',
      name: 'Bendat Basketball Centre',
      coordinates: { lat: -31.9465, lng: 115.7924 },
      geohash: 'qd66h1234'
    }
  });

  const result = deduplicateActivities([incomingEventbrite], [existingFacebook]);

  assert.equal(result.activitiesToUpsert.length, 1);
  const merged = result.activitiesToUpsert[0];
  assert.equal(merged.id, 'facebook_1001');
  assert.equal(merged.source_url, 'https://www.eventbrite.com.au/e/perth-social-basketball-2002');
  assert.equal(merged.verified, true);
  assert.equal(merged.description, 'Weekly social basketball games for all skill levels.');
  assert.equal(merged.cost.display_price, '$15');
  assert.deepEqual(merged.source_keys, ['eventbrite_2002', 'facebook_1001']);
  assert.equal(merged.sources.length, 2);
});

test('Slice 2: idempotent source_key lookup retains canonical ID and prefers verified over unverified across priority tiers', () => {
  const existingCanonical = makeActivity({
    id: 'facebook_1001',
    source: 'facebook',
    source_id: '1001',
    source_url: 'https://www.meetup.com/perth-hoops/events/3003/',
    raw_source_url: 'https://www.meetup.com/perth-hoops/events/3003/',
    verified: true,
    source_keys: ['eventbrite_2002', 'facebook_1001', 'meetup_3003'],
    sources: [
      {
        source: 'eventbrite',
        source_id: '2002',
        source_key: 'eventbrite_2002',
        source_url: null,
        raw_source_url: 'https://www.eventbrite.com.au/e/dead-2002',
        verified: false
      },
      {
        source: 'facebook',
        source_id: '1001',
        source_key: 'facebook_1001',
        source_url: 'https://www.facebook.com/events/1001/',
        raw_source_url: 'https://www.facebook.com/events/1001/',
        verified: true
      },
      {
        source: 'meetup',
        source_id: '3003',
        source_key: 'meetup_3003',
        source_url: 'https://www.meetup.com/perth-hoops/events/3003/',
        raw_source_url: 'https://www.meetup.com/perth-hoops/events/3003/',
        verified: true
      }
    ]
  });

  // Re-crawl Eventbrite with slightly drifted title and still-unverified URL
  const recrawledEventbrite = makeActivity({
    id: 'eventbrite_2002',
    source: 'eventbrite',
    source_id: '2002',
    title: 'Perth Social Basketball - Tuesday Night',
    source_url: null,
    raw_source_url: 'https://www.eventbrite.com.au/e/dead-2002',
    verified: false
  });

  const firstPass = deduplicateActivities([recrawledEventbrite], [existingCanonical]);
  assert.equal(firstPass.activitiesToUpsert.length, 1);
  const afterFirst = firstPass.activitiesToUpsert[0];
  assert.equal(afterFirst.id, 'facebook_1001');
  assert.equal(afterFirst.verified, true);
  // Verified meetup beats unverified eventbrite
  assert.equal(afterFirst.source_url, 'https://www.meetup.com/perth-hoops/events/3003/');
  assert.equal(firstPass.stats.idempotentSourceHits, 1);

  // Re-crawling again produces identical canonical ID and source_url (no flipping)
  const secondPass = deduplicateActivities([recrawledEventbrite], [afterFirst]);
  assert.equal(secondPass.activitiesToUpsert.length, 1);
  assert.equal(secondPass.activitiesToUpsert[0].id, 'facebook_1001');
  assert.equal(secondPass.activitiesToUpsert[0].source_url, 'https://www.meetup.com/perth-hoops/events/3003/');
});

test('Slice 3: suburb-centroid and unmatched_venue fallback pins never auto-merge, and distinct dates/venues/times stay separate', () => {
  const perthCentroid = getSuburbByPostcodeOrName('Perth');
  const centroidA = makeActivity({
    id: 'eventbrite_c1',
    source: 'eventbrite',
    source_id: 'c1',
    source_url: 'https://www.eventbrite.com.au/e/perth-social-run-club-c1',
    raw_source_url: 'https://www.eventbrite.com.au/e/perth-social-run-club-c1',
    title: 'Perth Social Run Club',
    organizer: { id: 'org_run_club', name: 'Perth Run Club' },
    venue: {
      id: 'venue_perth_qd66hx',
      name: 'Perth',
      coordinates: { lat: perthCentroid.lat, lng: perthCentroid.lng },
      geohash: 'qd66hx123'
    }
  });

  const centroidB = makeActivity({
    id: 'meetup_c2',
    source: 'meetup',
    source_id: 'c2',
    source_url: 'https://www.meetup.com/other-run-group/events/c2/',
    raw_source_url: 'https://www.meetup.com/other-run-group/events/c2/',
    title: 'Perth Social Run Club',
    organizer: { id: 'org_other_run', name: 'Other Run Group' },
    venue: {
      id: 'venue_perth_qd66hx',
      name: 'Perth CBD',
      coordinates: { lat: perthCentroid.lat, lng: perthCentroid.lng },
      geohash: 'qd66hx123'
    }
  });

  const unmatchedA = makeActivity({
    id: 'stirling_u1',
    source: 'stirling',
    source_id: 'u1',
    source_url: 'https://www.stirling.wa.gov.au/events/morning-yoga-u1',
    raw_source_url: 'https://www.stirling.wa.gov.au/events/morning-yoga-u1',
    title: 'Morning Yoga in the Park',
    needs_review: true,
    review_reason: 'unmatched_venue',
    organizer: { id: 'org_stirling', name: 'City of Stirling' },
    venue: {
      id: null,
      name: 'Stirling',
      coordinates: { lat: -31.8819, lng: 115.8108 },
      geohash: 'qd66k1234'
    }
  });

  const unmatchedB = makeActivity({
    id: 'facebook_u2',
    source: 'facebook',
    source_id: 'u2',
    source_url: 'https://www.facebook.com/events/2002/',
    raw_source_url: 'https://www.facebook.com/events/2002/',
    title: 'Morning Yoga in the Park',
    needs_review: true,
    review_reason: 'unmatched_venue',
    organizer: { id: 'org_yoga_wa', name: 'Yoga WA' },
    venue: {
      id: null,
      name: 'Stirling Park',
      coordinates: { lat: -31.8819, lng: 115.8108 },
      geohash: 'qd66k1234'
    }
  });

  // Same venue/title but different date (multi-date series)
  const nextWeek = makeActivity({
    id: 'eventbrite_nextweek',
    source: 'eventbrite',
    source_id: 'nextweek',
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-08',
      start_time: '18:30',
      end_date: '2026-12-08',
      end_time: '20:30',
      day_of_week: 2
    }
  });

  const resCentroids = deduplicateActivities([centroidB], [centroidA]);
  assert.equal(resCentroids.activitiesToUpsert.length, 1);
  assert.equal(resCentroids.stats.merged, 0);
  assert.equal(resCentroids.activitiesToUpsert[0].id, 'meetup_c2');

  const resUnmatched = deduplicateActivities([unmatchedB], [unmatchedA]);
  assert.equal(resUnmatched.activitiesToUpsert.length, 1);
  assert.equal(resUnmatched.stats.merged, 0);
  assert.equal(resUnmatched.activitiesToUpsert[0].id, 'facebook_u2');

  const baseActivity = makeActivity();
  const resDifferentDate = deduplicateActivities([nextWeek], [baseActivity]);
  assert.equal(resDifferentDate.stats.merged, 0);
  assert.equal(resDifferentDate.stats.distinct, 1);
});

test('Slice 4: weekly Activity absorbs high-confidence dated occurrence while divergent-title overlap is flagged as Unreviewed Listing', () => {
  const weeklyActivity = makeActivity({
    id: 'stirling_weekly_1',
    source: 'stirling',
    source_id: 'weekly_1',
    source_url: 'https://www.stirling.wa.gov.au/events/weekly-basketball',
    raw_source_url: 'https://www.stirling.wa.gov.au/events/weekly-basketball',
    title: 'Tuesday Night Social Basketball',
    schedule: {
      recurrence: 'weekly',
      start_date: null,
      start_time: '18:30',
      end_date: null,
      end_time: '20:30',
      day_of_week: 2 // Tuesday
    },
    expire_at: null
  });

  // 2026-12-01 is a Tuesday
  const datedMatch = makeActivity({
    id: 'meetup_dated_1',
    source: 'meetup',
    source_id: 'dated_1',
    source_url: 'https://www.meetup.com/perth-hoops/events/dated_1/',
    raw_source_url: 'https://www.meetup.com/perth-hoops/events/dated_1/',
    title: 'Tuesday Night Social Basketball',
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-01',
      start_time: '18:30',
      end_date: '2026-12-01',
      end_time: '20:30',
      day_of_week: 2
    },
    expire_at: '2026-12-09T00:00:00.000Z'
  });

  const datedDivergent = makeActivity({
    id: 'facebook_dated_2',
    source: 'facebook',
    source_id: 'dated_2',
    title: 'Junior Coaching Clinic',
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-01',
      start_time: '18:30',
      end_date: '2026-12-01',
      end_time: '20:30',
      day_of_week: 2
    }
  });

  const res = deduplicateActivities([datedMatch, datedDivergent], [weeklyActivity]);
  assert.equal(res.activitiesToUpsert.length, 2);

  const absorbed = res.activitiesToUpsert.find(a => a.id === 'stirling_weekly_1');
  assert.ok(absorbed);
  assert.equal(absorbed.schedule.recurrence, 'weekly');
  assert.equal(absorbed.expire_at, null);
  assert.deepEqual(absorbed.source_keys, ['meetup_dated_1', 'stirling_weekly_1']);
  assert.equal(absorbed.source_url, 'https://www.meetup.com/perth-hoops/events/dated_1/');

  const divergent = res.activitiesToUpsert.find(a => a.id === 'facebook_dated_2');
  assert.ok(divergent);
  assert.equal(divergent.needs_review, true);
  assert.equal(divergent.review_reason, 'possible_duplicate');
  assert.equal(divergent.duplicate_candidate_id, 'stirling_weekly_1');
});

test('Slice 5: borderline matches remain separate and are flagged as Unreviewed Listing with duplicate_candidate_id', () => {
  const existing = makeActivity({
    id: 'eventbrite_1',
    source: 'eventbrite',
    source_id: '1',
    title: 'Perth Community Badminton Social Session',
    organizer: { id: 'org_badminton', name: 'Perth Badminton' },
    venue: {
      id: 'venue_lords',
      name: 'Lords Recreation Centre',
      coordinates: { lat: -31.9465, lng: 115.8235 },
      geohash: 'qd66h1234'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-05',
      start_time: '10:00',
      end_date: '2026-12-05',
      end_time: '12:00',
      day_of_week: 6
    }
  });

  // Missing start_time, ~400m away, weak title overlap (Jaccard >= 0.25)
  const borderline = makeActivity({
    id: 'facebook_2',
    source: 'facebook',
    source_id: '2',
    title: 'Perth Badminton Weekend Meetup',
    organizer: { id: 'org_other', name: 'Other Group' },
    venue: {
      id: 'venue_subiaco_hall',
      name: 'Subiaco Hall',
      coordinates: { lat: -31.9495, lng: 115.8235 }, // ~333m south
      geohash: 'qd66h1200'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-05',
      start_time: null,
      end_date: '2026-12-05',
      end_time: null,
      day_of_week: 6
    }
  });

  const res = deduplicateActivities([borderline], [existing]);
  assert.equal(res.activitiesToUpsert.length, 1);
  assert.equal(res.stats.flaggedBorderline, 1);
  const flagged = res.activitiesToUpsert[0];
  assert.equal(flagged.id, 'facebook_2');
  assert.equal(flagged.needs_review, true);
  assert.equal(flagged.review_reason, 'possible_duplicate');
  assert.equal(flagged.duplicate_candidate_id, 'eventbrite_1');
});

test('Slice 6: human-approved curation (needs_review === false) is preserved during cross-source merges', () => {
  const curatedExisting = makeActivity({
    id: 'facebook_curated',
    source: 'facebook',
    source_id: 'curated',
    title: 'Curated Perth Basketball Night',
    needs_review: false,
    review_reason: null,
    venue: {
      id: 'venue_bendat_123',
      name: 'Bendat Basketball Centre (Curated)',
      coordinates: { lat: -31.9465, lng: 115.7924 },
      geohash: 'qd66h1234'
    },
    organizer: { id: 'org_perth_hoops', name: 'Perth Hoops (Curated)' }
  });

  const incomingEventbrite = makeActivity({
    id: 'eventbrite_999',
    source: 'eventbrite',
    source_id: '999',
    source_url: 'https://www.eventbrite.com.au/e/perth-basketball-999',
    raw_source_url: 'https://www.eventbrite.com.au/e/perth-basketball-999',
    title: 'Perth Basketball Night',
    needs_review: true,
    review_reason: 'uncertain_venue_match',
    venue: {
      id: 'venue_bendat_123',
      name: 'Bendat Centre',
      coordinates: { lat: -31.9465, lng: 115.7924 },
      geohash: 'qd66h1234'
    },
    organizer: { id: 'org_perth_hoops', name: 'Perth Hoops' }
  });

  const res = deduplicateActivities([incomingEventbrite], [curatedExisting]);
  assert.equal(res.activitiesToUpsert.length, 1);
  const merged = res.activitiesToUpsert[0];
  assert.equal(merged.id, 'facebook_curated');
  assert.equal(merged.needs_review, false);
  assert.equal(merged.review_reason, null);
  assert.equal(merged.title, 'Curated Perth Basketball Night');
  assert.equal(merged.venue.name, 'Bendat Basketball Centre (Curated)');
  assert.equal(merged.organizer.name, 'Perth Hoops (Curated)');
  assert.equal(merged.source_url, 'https://www.eventbrite.com.au/e/perth-basketball-999');
});

test('Slice 7: runCrawlerHarness deduplicates across crawlers and existing /activities before writing', async () => {
  const upsertedBatches = [];
  const existingActivities = [
    makeActivity({
      id: 'facebook_existing_55',
      source: 'facebook',
      source_id: 'existing_55',
      source_url: 'https://www.facebook.com/events/55/',
      raw_source_url: 'https://www.facebook.com/events/55/',
      title: 'Perth Social Basketball',
      verified: true
    })
  ];

  const adapter = createMemoryFirestoreAdapter({
    venues: [
      {
        id: 'venue_bendat_123',
        name: 'Bendat Basketball Centre',
        coordinates: { lat: -31.9465, lng: 115.7924 },
        geohash: 'qd66h1234'
      }
    ],
    organizers: [{ id: 'org_perth_hoops', name: 'Perth Hoops' }],
    activities: existingActivities
  });
  const origUpsertActivities = adapter.batchUpsertActivities.bind(adapter);
  adapter.batchUpsertActivities = async (items = []) => {
    upsertedBatches.push(items);
    return origUpsertActivities(items);
  };

  const crawlers = [
    {
      name: 'eventbrite',
      async fetchListings() {
        return [
          {
            source: 'eventbrite',
            source_id: 'eb_55',
            source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-55',
            title: 'Perth Social Basketball',
            description: 'Join us for social basketball.',
            category: 'sports',
            subcategory: 'basketball',
            organizer_name: 'Perth Hoops',
            venue_name: 'Bendat Basketball Centre',
            coordinates: { lat: -31.9465, lng: 115.7924 },
            start_date: '2026-12-01',
            start_time: '18:30',
            end_date: '2026-12-01',
            end_time: '20:30'
          }
        ];
      }
    }
  ];

  const summary = await runCrawlerHarness({
    crawlers,
    adapter,
    options: {
      skipUrlVerification: true,
      logger: { log() {}, error() {}, warn() {} }
    }
  });

  assert.equal(summary.results[0].status, 'ok');
  assert.equal(upsertedBatches.length, 1);
  const persisted = upsertedBatches[0].filter(item => !String(item.id).startsWith('org_') && !String(item.id).startsWith('venue_'));
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, 'facebook_existing_55');
  assert.equal(persisted[0].source_url, 'https://www.eventbrite.com.au/e/perth-social-basketball-55');
  assert.deepEqual(persisted[0].source_keys, ['eventbrite_eb_55', 'facebook_existing_55']);
});

test('Slice 8: runFacebookSync deduplicates incoming Facebook Activities against existing /activities before writing', async () => {
  const upsertedBatches = [];
  const existingActivities = [
    makeActivity({
      id: 'eventbrite_777',
      source: 'eventbrite',
      source_id: '777',
      source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-777',
      raw_source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-777',
      title: 'Perth Social Basketball',
      verified: true,
      description: 'Eventbrite canonical description'
    })
  ];

  const adapter = createMemoryFirestoreAdapter({
    venues: [
      {
        id: 'venue_bendat_123',
        name: 'Bendat Basketball Centre',
        coordinates: { lat: -31.9465, lng: 115.7924 },
        geohash: 'qd66h1234'
      }
    ],
    organizers: [{ id: 'org_perth_hoops', name: 'Perth Hoops' }],
    activities: existingActivities
  });
  const origUpsertActivities = adapter.batchUpsertActivities.bind(adapter);
  adapter.batchUpsertActivities = async (items = []) => {
    upsertedBatches.push(items);
    return origUpsertActivities(items);
  };

  const jsonLdHtml = `
    <html><head>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@type": "Event",
          "name": "Perth Social Basketball",
          "url": "https://www.facebook.com/events/888/",
          "startDate": "2026-12-01T18:30:00+08:00",
          "endDate": "2026-12-01T20:30:00+08:00",
          "location": {
            "@type": "Place",
            "name": "Bendat Basketball Centre",
            "geo": { "@type": "GeoCoordinates", "latitude": -31.9465, "longitude": 115.7924 }
          },
          "organizer": { "@type": "Organization", "name": "Perth Hoops" }
        }
      </script>
    </head><body></body></html>
  `;

  const result = await runFacebookSync({
    adapter,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      text: async () => jsonLdHtml
    }),
    options: {
      url: 'https://www.facebook.com/events/888/',
      now: new Date('2026-11-25T00:00:00.000Z')
    },
    logger: { log() {}, error() {}, warn() {} }
  });

  assert.equal(result.upserted, 1);
  assert.equal(upsertedBatches.length, 1);
  assert.equal(upsertedBatches[0].length, 1);
  const persisted = upsertedBatches[0][0];
  assert.equal(persisted.id, 'eventbrite_777');
  assert.equal(persisted.source_url, 'https://www.eventbrite.com.au/e/perth-social-basketball-777');
  assert.deepEqual(persisted.source_keys, ['eventbrite_777', 'facebook_888']);
});

test('Slice 9 (Issue #52): organizer_website precedence ranks above facebook and below council, promoting/retaining Source References and merging metadata', () => {
  assert.ok(getSourcePriority('eventbrite') > getSourcePriority('meetup'));
  assert.ok(getSourcePriority('meetup') > getSourcePriority('council'));
  assert.ok(getSourcePriority('council') > getSourcePriority('organizer_website'));
  assert.ok(getSourcePriority('stirling') > getSourcePriority('organizer_website'));
  assert.ok(getSourcePriority('organizer_website') > getSourcePriority('facebook'));

  // 1. Merging organizer_website onto an existing Facebook-sourced Activity promotes organizer_website URL and merges metadata
  const existingFacebook = makeActivity({
    id: 'facebook_1001',
    source: 'facebook',
    source_id: '1001',
    source_url: 'https://www.facebook.com/events/1001/',
    raw_source_url: 'https://www.facebook.com/events/1001/',
    verified: true,
    title: 'Social Basketball',
    description: 'Facebook event post',
    cost: { is_free: false, display_price: '' }
  });

  const incomingOrganizerSite = makeActivity({
    id: 'organizer_website_club_1',
    source: 'organizer_website',
    source_id: 'club_1',
    source_url: 'https://perthhoops.org.au/social-basketball',
    raw_source_url: 'https://perthhoops.org.au/social-basketball',
    verified: true,
    title: 'Perth Social Basketball',
    description: 'Official club timetable for Tuesday social basketball.',
    cost: { is_free: false, display_price: '$12' },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-01',
      start_time: '18:30',
      end_date: '2026-12-01',
      end_time: '20:30',
      day_of_week: 2
    }
  });

  const fbToOrgResult = deduplicateActivities([incomingOrganizerSite], [existingFacebook]);
  assert.equal(fbToOrgResult.activitiesToUpsert.length, 1);
  const promoted = fbToOrgResult.activitiesToUpsert[0];
  assert.equal(promoted.id, 'facebook_1001');
  assert.equal(promoted.source_url, 'https://perthhoops.org.au/social-basketball');
  assert.equal(promoted.verified, true);
  assert.equal(promoted.description, 'Official club timetable for Tuesday social basketball.');
  assert.equal(promoted.cost.display_price, '$12');
  assert.deepEqual(promoted.source_keys, ['facebook_1001', 'organizer_website_club_1']);
  assert.equal(promoted.sources.length, 2);
  assert.equal(
    promoted.sources.find(s => s.source_key === 'facebook_1001').source_url,
    'https://www.facebook.com/events/1001/'
  );

  // 2. Merging higher-priority sources (council, meetup, eventbrite) over organizer_website promotes the higher-priority URL and preserves organizer_website
  for (const higher of [
    {
      id: 'council_501',
      source: 'council',
      source_id: '501',
      source_url: 'https://perth.wa.gov.au/whats-on/basketball',
      description: 'Council listing description'
    },
    {
      id: 'meetup_502',
      source: 'meetup',
      source_id: '502',
      source_url: 'https://www.meetup.com/perth-hoops/events/502/',
      description: 'Meetup listing description'
    },
    {
      id: 'eventbrite_503',
      source: 'eventbrite',
      source_id: '503',
      source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-503',
      description: 'Eventbrite listing description'
    }
  ]) {
    const existingOrgSite = makeActivity({
      id: 'organizer_website_club_1',
      source: 'organizer_website',
      source_id: 'club_1',
      source_url: 'https://perthhoops.org.au/social-basketball',
      raw_source_url: 'https://perthhoops.org.au/social-basketball',
      verified: true,
      description: 'Official club timetable'
    });

    const incomingHigher = makeActivity({
      ...higher,
      raw_source_url: higher.source_url,
      verified: true
    });

    const res = deduplicateActivities([incomingHigher], [existingOrgSite]);
    assert.equal(res.activitiesToUpsert.length, 1);
    const merged = res.activitiesToUpsert[0];
    assert.equal(merged.id, 'organizer_website_club_1');
    assert.equal(merged.source_url, higher.source_url);
    assert.equal(merged.description, higher.description);
    assert.ok(merged.source_keys.includes('organizer_website_club_1'));
    assert.ok(merged.source_keys.includes(`${higher.source}_${higher.source_id}`));
    assert.equal(
      merged.sources.find(s => s.source_key === 'organizer_website_club_1').source_url,
      'https://perthhoops.org.au/social-basketball'
    );
  }
});

test('Humanitix source priority equals Eventbrite (6) and outranks Meetup/Facebook', () => {
  assert.equal(getSourcePriority('humanitix'), 6);
  assert.equal(getSourcePriority('humanitix'), getSourcePriority('eventbrite'));
  assert.ok(getSourcePriority('humanitix') > getSourcePriority('meetup'));

  const existingMeetup = makeActivity({
    id: 'meetup_801',
    source: 'meetup',
    source_id: '801',
    source_url: 'https://www.meetup.com/perth-hoops/events/801/',
    raw_source_url: 'https://www.meetup.com/perth-hoops/events/801/',
    verified: true
  });
  const incomingHumanitix = makeActivity({
    id: 'humanitix_802',
    source: 'humanitix',
    source_id: '802',
    source_url: 'https://events.humanitix.com/perth-social-basketball',
    raw_source_url: 'https://events.humanitix.com/perth-social-basketball',
    verified: true
  });

  const res = deduplicateActivities([incomingHumanitix], [existingMeetup]);
  assert.equal(res.activitiesToUpsert.length, 1);
  assert.equal(res.activitiesToUpsert[0].id, 'meetup_801');
  assert.equal(res.activitiesToUpsert[0].source_url, 'https://events.humanitix.com/perth-social-basketball');
});

test('Issue #61: venue_website ranks above council/visit_perth/organizer_website/facebook and below meetup/eventbrite/humanitix', () => {
  assert.equal(getSourcePriority('eventbrite'), getSourcePriority('humanitix'));
  assert.ok(getSourcePriority('eventbrite') > getSourcePriority('meetup'));
  assert.ok(getSourcePriority('meetup') > getSourcePriority('venue_website'));
  assert.ok(getSourcePriority('venue_website') > getSourcePriority('council'));
  assert.ok(getSourcePriority('venue_website') > getSourcePriority('visit_perth'));
  assert.ok(getSourcePriority('council') > getSourcePriority('organizer_website'));
  assert.ok(getSourcePriority('organizer_website') > getSourcePriority('facebook'));

  // 1. Incoming venue_website with direct Ticketek URL outranks existing visit_perth aggregator blurb
  const existingVisitPerth = makeActivity({
    id: 'visit_perth_901',
    source: 'visit_perth',
    source_id: '901',
    source_url: 'https://visitperth.com/events/big-bash-derby',
    raw_source_url: 'https://visitperth.com/events/big-bash-derby',
    verified: true,
    description: 'Short Visit Perth blurb',
    cost: { is_free: false, display_price: '' }
  });

  const incomingVenueWebsite = makeActivity({
    id: 'venue_website_optus_1',
    source: 'venue_website',
    source_id: 'optus_1',
    source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=BBLDERBY',
    raw_source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=BBLDERBY',
    verified: true,
    description: 'Official Optus Stadium matchday details and gates schedule.',
    cost: { is_free: false, display_price: 'From $29' }
  });

  const venueOverAggregator = deduplicateActivities([incomingVenueWebsite], [existingVisitPerth]);
  assert.equal(venueOverAggregator.activitiesToUpsert.length, 1);
  const promoted = venueOverAggregator.activitiesToUpsert[0];
  assert.equal(promoted.id, 'visit_perth_901');
  assert.equal(promoted.source_url, 'https://premier.ticketek.com.au/shows/show.aspx?sh=BBLDERBY');
  assert.equal(promoted.description, 'Official Optus Stadium matchday details and gates schedule.');
  assert.equal(promoted.cost.display_price, 'From $29');
  assert.deepEqual(promoted.source_keys, ['venue_website_optus_1', 'visit_perth_901']);

  // 2. Incoming meetup / eventbrite / humanitix outrank existing venue_website while retaining venue_website ref
  for (const higher of [
    {
      id: 'meetup_902',
      source: 'meetup',
      source_id: '902',
      source_url: 'https://www.meetup.com/perth-sports/events/902/'
    },
    {
      id: 'eventbrite_903',
      source: 'eventbrite',
      source_id: '903',
      source_url: 'https://www.eventbrite.com.au/e/big-bash-derby-903'
    },
    {
      id: 'humanitix_904',
      source: 'humanitix',
      source_id: '904',
      source_url: 'https://events.humanitix.com/big-bash-derby-904'
    }
  ]) {
    const existingVenue = makeActivity({
      id: 'venue_website_optus_1',
      source: 'venue_website',
      source_id: 'optus_1',
      source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=BBLDERBY',
      raw_source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=BBLDERBY',
      verified: true
    });
    const incomingHigher = makeActivity({
      ...higher,
      raw_source_url: higher.source_url,
      verified: true
    });

    const res = deduplicateActivities([incomingHigher], [existingVenue]);
    assert.equal(res.activitiesToUpsert.length, 1);
    const merged = res.activitiesToUpsert[0];
    assert.equal(merged.id, 'venue_website_optus_1');
    assert.equal(merged.source_url, higher.source_url);
    assert.ok(merged.source_keys.includes('venue_website_optus_1'));
    assert.ok(merged.source_keys.includes(`${higher.source}_${higher.source_id}`));
  }
});

test('Issue #66: deduplicateActivities preserves curated_fields and suppresses organizer overwrite while merging new Source References', () => {
  const curatedSchedule = {
    start_date: '2026-12-10',
    end_date: '2026-12-10',
    start_time: '18:00',
    end_time: '19:30',
    recurrence: 'none',
    day_of_week: 4
  };
  const curatedExisting = makeActivity({
    id: 'facebook_curated_66',
    source: 'facebook',
    source_id: 'curated_66',
    source_url: null,
    raw_source_url: 'https://www.facebook.com/events/curated_66/',
    verified: false,
    title: 'Perth Social Basketball',
    description: 'Admin-curated description',
    cost: { is_free: true, display_price: 'Free' },
    schedule: curatedSchedule,
    expire_at: '2026-12-12T16:00:00.000Z',
    demographics: { gender: 'all', age: 'adults' },
    organizer: { id: 'org_curated_hoops', name: 'Curated Hoops' },
    needs_review: true,
    review_reason: 'crawler_created',
    curated_fields: ['description', 'cost', 'source_url', 'verified', 'schedule', 'organizer']
  });

  const incomingEventbrite = makeActivity({
    id: 'eventbrite_6601',
    source: 'eventbrite',
    source_id: '6601',
    source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-6601',
    raw_source_url: 'https://www.eventbrite.com.au/e/perth-social-basketball-6601',
    verified: true,
    title: 'Perth Social Basketball',
    description: 'Eventbrite description',
    cost: { is_free: false, display_price: '$15' },
    schedule: {
      start_date: '2026-12-10',
      end_date: '2026-12-10',
      start_time: '18:15',
      end_time: '20:00',
      recurrence: 'none',
      day_of_week: 4
    },
    expire_at: '2026-12-13T16:00:00.000Z',
    demographics: { gender: 'women', age: 'adults' },
    organizer: { id: 'org_eb_hoops', name: 'Eventbrite Hoops' }
  });

  const res = deduplicateActivities([incomingEventbrite], [curatedExisting]);
  assert.equal(res.activitiesToUpsert.length, 1);
  const merged = res.activitiesToUpsert[0];

  assert.equal(merged.id, 'facebook_curated_66');
  assert.equal(merged.description, 'Admin-curated description');
  assert.deepEqual(merged.cost, { is_free: true, display_price: 'Free' });
  assert.equal(merged.source_url, null);
  assert.equal(merged.verified, false);
  assert.deepEqual(merged.schedule, curatedSchedule);
  assert.equal(merged.expire_at, '2026-12-12T16:00:00.000Z');
  assert.deepEqual(merged.organizer, { id: 'org_curated_hoops', name: 'Curated Hoops' });
  assert.equal(res.merges.length, 1);
  assert.equal(res.merges[0].incomingId, incomingEventbrite.id);
  assert.equal(res.merges[0].survivorId, 'facebook_curated_66');
  assert.equal(res.merges[0].survivorWasCurated, true);
  // Untouched fields and Source References still merge
  assert.equal(merged.demographics.gender, 'women');
  assert.deepEqual(merged.source_keys, ['eventbrite_6601', 'facebook_curated_66']);
  assert.deepEqual(merged.curated_fields, ['description', 'cost', 'source_url', 'verified', 'schedule', 'organizer']);
});

test('Issue #66: planActivityDeduplication preserves curated_fields when a newer duplicate has curated_fields and older survivor does not', () => {
  const olderSurvivor = makeActivity({
    id: 'facebook_older_66',
    source: 'facebook',
    source_id: 'older_66',
    title: 'Perth Social Basketball',
    description: 'Older uncurated description',
    cost: { is_free: false, display_price: '$10' },
    needs_review: false,
    review_reason: null,
    created_at: '2026-11-01T00:00:00.000Z'
  });

  const newerCurated = makeActivity({
    id: 'eventbrite_newer_66',
    source: 'eventbrite',
    source_id: 'newer_66',
    source_url: 'https://www.eventbrite.com.au/e/newer-66',
    raw_source_url: 'https://www.eventbrite.com.au/e/newer-66',
    verified: true,
    title: 'Perth Social Basketball',
    description: 'Admin-curated newer description',
    cost: { is_free: true, display_price: 'Free' },
    needs_review: false,
    review_reason: null,
    curated_fields: ['description', 'cost'],
    created_at: '2026-11-05T00:00:00.000Z'
  });

  const plan = planActivityDeduplication([olderSurvivor, newerCurated]);
  assert.equal(plan.activitiesToUpdate.length, 1);
  assert.deepEqual(plan.activityIdsToDelete, ['eventbrite_newer_66']);
  const updated = plan.activitiesToUpdate[0];
  assert.equal(updated.id, 'facebook_older_66');
  assert.equal(updated.created_at, '2026-11-01T00:00:00.000Z');
  assert.equal(updated.description, 'Admin-curated newer description');
  assert.deepEqual(updated.cost, { is_free: true, display_price: 'Free' });
  assert.deepEqual(updated.curated_fields, ['description', 'cost']);
  assert.deepEqual(updated.source_keys, ['eventbrite_newer_66', 'facebook_older_66']);
});

test('Issue #77: deduplicateActivities and planActivityDeduplication skip merging or flagging pairs suppressed via not_duplicate_of', () => {
  // 1. High-confidence match suppressed when existing lists incoming ID in not_duplicate_of
  const existingA = makeActivity({
    id: 'eventbrite_77_a',
    source: 'eventbrite',
    source_id: '77_a',
    title: 'Perth Social Basketball',
    not_duplicate_of: ['facebook_77_b'],
    created_at: '2026-11-01T00:00:00.000Z'
  });
  const incomingB = makeActivity({
    id: 'facebook_77_b',
    source: 'facebook',
    source_id: '77_b',
    title: 'Perth Social Basketball',
    created_at: '2026-11-02T00:00:00.000Z'
  });

  const ingestRes = deduplicateActivities([incomingB], [existingA]);
  assert.equal(ingestRes.stats.merged, 0);
  assert.equal(ingestRes.stats.flaggedBorderline, 0);
  assert.equal(ingestRes.stats.distinct, 1);
  assert.equal(ingestRes.activitiesToUpsert.length, 1);
  assert.equal(ingestRes.activitiesToUpsert[0].id, 'facebook_77_b');
  assert.notEqual(ingestRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  assert.equal(ingestRes.activitiesToUpsert[0].duplicate_candidate_id, undefined);

  // 2. Borderline match suppressed in batch planActivityDeduplication when either side lists the other
  const borderlineA = makeActivity({
    id: 'eventbrite_77_c',
    source: 'eventbrite',
    source_id: '77_c',
    title: 'Perth Badminton Social',
    organizer: { id: 'org_1', name: 'Org 1' },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-05',
      start_time: '10:00',
      end_date: '2026-12-05',
      end_time: '12:00',
      day_of_week: 6
    },
    created_at: '2026-11-01T00:00:00.000Z'
  });
  const borderlineB = makeActivity({
    id: 'facebook_77_d',
    source: 'facebook',
    source_id: '77_d',
    title: 'Perth Badminton Weekend Meetup',
    organizer: { id: 'org_2', name: 'Org 2' },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-05',
      start_time: null,
      end_date: '2026-12-05',
      end_time: null,
      day_of_week: 6
    },
    not_duplicate_of: ['eventbrite_77_c'],
    created_at: '2026-11-02T00:00:00.000Z'
  });

  const plan = planActivityDeduplication([existingA, incomingB, borderlineA, borderlineB]);
  assert.equal(plan.clusters.length, 0);
  assert.equal(plan.borderlinePairs.length, 0);
  assert.equal(plan.activitiesToUpdate.length, 0);
  assert.equal(plan.activityIdsToDelete.length, 0);

  // 3. Same-ID re-crawl still merges idempotently even when not_duplicate_of is populated
  const recrawlA = makeActivity({
    id: 'eventbrite_77_a',
    source: 'eventbrite',
    source_id: '77_a',
    title: 'Perth Social Basketball Updated',
    created_at: '2026-11-01T00:00:00.000Z'
  });
  const recrawlRes = deduplicateActivities([recrawlA], [existingA]);
  assert.equal(recrawlRes.stats.merged, 1);
  assert.equal(recrawlRes.stats.idempotentSourceHits, 1);
  assert.equal(recrawlRes.activitiesToUpsert[0].id, 'eventbrite_77_a');
});

test('Issue #77: automated merges and re-crawls preserve and union not_duplicate_of entries', () => {
  // 1. Re-crawl of existing doc preserves existing not_duplicate_of when incoming has none
  const existing = makeActivity({
    id: 'eventbrite_77_keep',
    source: 'eventbrite',
    source_id: '77_keep',
    title: 'Perth Social Basketball',
    not_duplicate_of: ['facebook_other_1', 'meetup_other_2'],
    created_at: '2026-11-01T00:00:00.000Z'
  });
  const recrawl = makeActivity({
    id: 'eventbrite_77_keep',
    source: 'eventbrite',
    source_id: '77_keep',
    title: 'Perth Social Basketball Updated',
    created_at: '2026-11-01T00:00:00.000Z'
  });

  const recrawlMerged = mergeMatchedActivities(existing, recrawl);
  assert.deepEqual(recrawlMerged.not_duplicate_of, ['facebook_other_1', 'meetup_other_2']);

  // 2. Cross-source merge unions not_duplicate_of from both existing and incoming without duplicates
  const duplicateIncoming = makeActivity({
    id: 'meetup_77_dup',
    source: 'meetup',
    source_id: '77_dup',
    title: 'Perth Social Basketball',
    not_duplicate_of: ['meetup_other_2', 'council_other_3'],
    created_at: '2026-11-02T00:00:00.000Z'
  });

  const dedupeRes = deduplicateActivities([duplicateIncoming], [existing]);
  assert.equal(dedupeRes.stats.merged, 1);
  assert.deepEqual(dedupeRes.activitiesToUpsert[0].not_duplicate_of, [
    'council_other_3',
    'facebook_other_1',
    'meetup_other_2'
  ]);
});

test('Screenshot regression: Online unmatched_venue duplicates with missing start_time, different organizers, and tracking-param Facebook URLs auto-merge and clear stale possible_duplicate flags', () => {
  const existingCandidate = makeActivity({
    id: 'organizer_website_0065910316aa92ce',
    source: 'organizer_website',
    source_id: '0065910316aa92ce',
    source_url: 'https://www.facebook.com/events/?acontext=%7B%22event_action_history%22%3A[%7B%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D]%2C%22ref_notif_type%22%3Anull%7D',
    raw_source_url: 'https://www.facebook.com/events/?acontext=%7B%22event_action_history%22%3A[%7B%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D]%2C%22ref_notif_type%22%3Anull%7D',
    title: 'Talk for Writing 2 Day Introductory Workshop',
    organizer: { id: 'org_auscycling', name: 'AusCycling Road & Esports' },
    venue: {
      id: null,
      name: 'Online',
      coordinates: { lat: -31.9505, lng: 115.8605 },
      geohash: 'qd66hx000'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-14',
      start_time: null,
      end_date: '2026-12-14',
      end_time: null,
      day_of_week: 1
    },
    needs_review: true,
    review_reason: 'unmatched_venue',
    created_at: '2026-11-20T00:00:00.000Z'
  });

  const incomingFlagged = makeActivity({
    id: 'organizer_website_2d0cbd1d66b3a02c',
    source: 'organizer_website',
    source_id: '2d0cbd1d66b3a02c',
    source_url: 'https://www.facebook.com/events/?acontext=%7B%22event_action_history%22%3A[%7B%22extra_data%22%3A%22%22%2C%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D%2C%7B%22extra_data%22%3A%22%22%2C%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D]%2C%22ref_notif_type%22%3Anull%7D',
    raw_source_url: 'https://www.facebook.com/events/?acontext=%7B%22event_action_history%22%3A[%7B%22extra_data%22%3A%22%22%2C%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D%2C%7B%22extra_data%22%3A%22%22%2C%22mechanism%22%3A%22left_rail%22%2C%22surface%22%3A%22bookmark%22%7D]%2C%22ref_notif_type%22%3Anull%7D',
    title: 'Talk for Writing 2 Day Introductory Workshop',
    organizer: { id: 'org_waverley_68', name: '68 Waverley Community Spaces and Groups' },
    venue: {
      id: null,
      name: 'Online',
      coordinates: { lat: -31.9505, lng: 115.8605 },
      geohash: 'qd66hx000'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-14',
      start_time: null,
      end_date: '2026-12-14',
      end_time: null,
      day_of_week: 1
    },
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'organizer_website_0065910316aa92ce',
    created_at: '2026-11-21T00:00:00.000Z'
  });

  // 1. Ingestion-time deduplication auto-merges into existing survivor
  const ingestRes = deduplicateActivities([incomingFlagged], [existingCandidate]);
  assert.equal(ingestRes.stats.merged, 1);
  assert.equal(ingestRes.stats.flaggedBorderline, 0);
  assert.equal(ingestRes.activitiesToUpsert.length, 1);
  assert.equal(ingestRes.activitiesToUpsert[0].id, 'organizer_website_0065910316aa92ce');
  assert.deepEqual(ingestRes.activitiesToUpsert[0].source_keys, [
    'organizer_website_0065910316aa92ce',
    'organizer_website_2d0cbd1d66b3a02c'
  ]);
  assert.equal(ingestRes.activitiesToUpsert[0].duplicate_candidate_id, null);
  assert.equal(ingestRes.activitiesToUpsert[0].review_reason, 'unmatched_venue');

  // 2. CLI planActivityDeduplication merges when survivor or redundant had stale possible_duplicate flag
  const plan = planActivityDeduplication([
    {
      ...existingCandidate,
      review_reason: 'possible_duplicate',
      duplicate_candidate_id: 'organizer_website_2d0cbd1d66b3a02c'
    },
    incomingFlagged
  ]);
  assert.equal(plan.clusters.length, 1);
  assert.deepEqual(plan.activityIdsToDelete, ['organizer_website_2d0cbd1d66b3a02c']);
  assert.equal(plan.borderlinePairs.length, 0);
  assert.equal(plan.activitiesToUpdate.length, 1);
  const updatedSurvivor = plan.activitiesToUpdate[0];
  assert.equal(updatedSurvivor.id, 'organizer_website_0065910316aa92ce');
  assert.equal(updatedSurvivor.duplicate_candidate_id, null);
  assert.equal(updatedSurvivor.needs_review, true);
  assert.equal(updatedSurvivor.review_reason, 'unmatched_venue');
  assert.deepEqual(updatedSurvivor.source_keys, [
    'organizer_website_0065910316aa92ce',
    'organizer_website_2d0cbd1d66b3a02c'
  ]);
});

test('Shared normalized URL with tracking params merges exact-title compatible-time duplicates, but keeps different titles or >60m apart distinct', () => {
  const base = makeActivity({
    id: 'organizer_website_u1',
    source: 'organizer_website',
    source_id: 'u1',
    source_url: 'https://www.example.org.au/events/workshop/?utm_source=newsletter&fbclid=abc123',
    raw_source_url: 'https://www.example.org.au/events/workshop/?utm_source=newsletter&fbclid=abc123',
    title: 'Community Pottery Workshop',
    organizer: { id: 'org_a', name: 'Org A' },
    venue: { id: null, name: 'Fremantle Hall', coordinates: { lat: -32.0569, lng: 115.7439 }, geohash: 'qd63q0000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-15', start_time: '10:00', end_date: '2026-12-15', end_time: '12:00', day_of_week: 2 }
  });

  const sameEventDifferentTracking = makeActivity({
    id: 'organizer_website_u2',
    source: 'organizer_website',
    source_id: 'u2',
    source_url: 'https://example.org.au/events/workshop?utm_medium=social&acontext=%7B%22ref%22%3A1%7D',
    raw_source_url: 'https://example.org.au/events/workshop?utm_medium=social&acontext=%7B%22ref%22%3A1%7D',
    title: 'Community Pottery Workshop',
    organizer: { id: 'org_b', name: 'Org B' },
    venue: { id: null, name: 'Fremantle Community Centre', coordinates: { lat: -32.0569, lng: 115.7439 }, geohash: 'qd63q0000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-15', start_time: '10:15', end_date: '2026-12-15', end_time: '12:15', day_of_week: 2 }
  });

  const mergedRes = deduplicateActivities([sameEventDifferentTracking], [base]);
  assert.equal(mergedRes.stats.merged, 1);
  assert.equal(mergedRes.activitiesToUpsert[0].id, 'organizer_website_u1');

  const differentTitleSameCalendar = makeActivity({
    ...sameEventDifferentTracking,
    id: 'organizer_website_u3',
    source_id: 'u3',
    title: 'Advanced Wheel Throwing'
  });
  const diffTitleRes = deduplicateActivities([differentTitleSameCalendar], [base]);
  assert.equal(diffTitleRes.stats.merged, 0);
  assert.equal(diffTitleRes.stats.distinct, 1);

  const laterSessionSameCalendar = makeActivity({
    ...sameEventDifferentTracking,
    id: 'organizer_website_u4',
    source_id: 'u4',
    schedule: { recurrence: 'none', start_date: '2026-12-15', start_time: '14:00', end_date: '2026-12-15', end_time: '16:00', day_of_week: 2 }
  });
  const laterRes = deduplicateActivities([laterSessionSameCalendar], [base]);
  assert.equal(laterRes.stats.merged, 0);
  assert.equal(laterRes.stats.distinct, 1);
});

test('Both missing start_time at canonical venue auto-merges exact title, while one missing start_time remains borderline', () => {
  const existingMissingTime = makeActivity({
    id: 'council_nt1',
    source: 'council',
    source_id: 'nt1',
    source_url: 'https://council.wa.gov.au/events/nt1',
    raw_source_url: 'https://council.wa.gov.au/events/nt1',
    title: 'Summer Twilight Market',
    schedule: { recurrence: 'none', start_date: '2026-12-20', start_time: null, end_date: '2026-12-20', end_time: null, day_of_week: 0 }
  });

  const incomingMissingTime = makeActivity({
    id: 'facebook_nt2',
    source: 'facebook',
    source_id: 'nt2',
    source_url: 'https://www.facebook.com/events/99999/',
    raw_source_url: 'https://www.facebook.com/events/99999/',
    title: 'Summer Twilight Market',
    organizer: { id: 'org_other', name: 'Other Org' },
    schedule: { recurrence: 'none', start_date: '2026-12-20', start_time: null, end_date: '2026-12-20', end_time: null, day_of_week: 0 }
  });

  const bothMissingRes = deduplicateActivities([incomingMissingTime], [existingMissingTime]);
  assert.equal(bothMissingRes.stats.merged, 1);
  assert.equal(bothMissingRes.activitiesToUpsert[0].id, 'council_nt1');

  const incomingWithTime = makeActivity({
    ...incomingMissingTime,
    id: 'facebook_nt3',
    source_id: 'nt3',
    schedule: { recurrence: 'none', start_date: '2026-12-20', start_time: '17:00', end_date: '2026-12-20', end_time: '20:00', day_of_week: 0 }
  });
  const oneMissingRes = deduplicateActivities([incomingWithTime], [existingMissingTime]);
  assert.equal(oneMissingRes.stats.merged, 0);
  assert.equal(oneMissingRes.stats.flaggedBorderline, 1);
});

test('Virtual/Online venue with exact title, same date, compatible time auto-merges even with different URLs and organizers', () => {
  const onlineA = makeActivity({
    id: 'eventbrite_on1',
    source: 'eventbrite',
    source_id: 'on1',
    source_url: 'https://www.eventbrite.com.au/e/grant-writing-webinar-1',
    raw_source_url: 'https://www.eventbrite.com.au/e/grant-writing-webinar-1',
    title: 'Grant Writing Fundamentals',
    organizer: { id: 'org_1', name: 'Org 1' },
    venue: { id: null, name: 'Online', coordinates: { lat: -31.9505, lng: 115.8605 }, geohash: 'qd66hx000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-18', start_time: '12:00', end_date: '2026-12-18', end_time: '13:00', day_of_week: 5 }
  });

  const onlineB = makeActivity({
    id: 'humanitix_on2',
    source: 'humanitix',
    source_id: 'on2',
    source_url: 'https://events.humanitix.com/grant-writing-fundamentals',
    raw_source_url: 'https://events.humanitix.com/grant-writing-fundamentals',
    title: 'Grant Writing Fundamentals',
    organizer: { id: 'org_2', name: 'Org 2' },
    venue: { id: null, name: 'Online', coordinates: { lat: -31.9505, lng: 115.8605 }, geohash: 'qd66hx000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-18', start_time: '12:00', end_date: '2026-12-18', end_time: '13:00', day_of_week: 5 }
  });

  const res = deduplicateActivities([onlineB], [onlineA]);
  assert.equal(res.stats.merged, 1);
  assert.equal(res.activitiesToUpsert[0].id, 'eventbrite_on1');
});

test('Physical unmatched_venue with same venue name, exact title, different URLs and organizers flags as possible_duplicate without auto-merging', () => {
  const physA = makeActivity({
    id: 'organizer_website_p1',
    source: 'organizer_website',
    source_id: 'p1',
    source_url: 'https://org1.org.au/events/pilates',
    raw_source_url: 'https://org1.org.au/events/pilates',
    title: 'Mat Pilates Community Class',
    organizer: { id: 'org_1', name: 'Org 1' },
    venue: { id: null, name: 'Subiaco Community Centre', coordinates: { lat: -31.948, lng: 115.826 }, geohash: 'qd66h0000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-19', start_time: '09:00', end_date: '2026-12-19', end_time: '10:00', day_of_week: 6 }
  });

  const physB = makeActivity({
    id: 'facebook_p2',
    source: 'facebook',
    source_id: 'p2',
    source_url: 'https://www.facebook.com/events/555555/',
    raw_source_url: 'https://www.facebook.com/events/555555/',
    title: 'Mat Pilates Community Class',
    organizer: { id: 'org_2', name: 'Org 2' },
    venue: { id: null, name: 'Subiaco Community Centre', coordinates: { lat: -31.948, lng: 115.826 }, geohash: 'qd66h0000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'none', start_date: '2026-12-19', start_time: '09:00', end_date: '2026-12-19', end_time: '10:00', day_of_week: 6 }
  });

  const res = deduplicateActivities([physB], [physA]);
  assert.equal(res.stats.merged, 0);
  assert.equal(res.stats.flaggedBorderline, 1);
  assert.equal(res.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  assert.equal(res.activitiesToUpsert[0].duplicate_candidate_id, 'organizer_website_p1');
});

test('Multi-branch Activities in different Perth suburbs (e.g. Joondalup vs Claremont) stay distinct even with unmatched_venue, exact title, and same organizer', () => {
  const claremontUnmatched = makeActivity({
    id: 'organizer_website_1d11be7b8f120607',
    source: 'organizer_website',
    source_id: '1d11be7b8f120607',
    source_url: 'https://www.atimartialarts.com.au/timetables/claremont',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/claremont',
    title: 'Adults Taekwondo',
    organizer: { id: 'org_ati_shared', name: 'ATI Martial Arts Scarborough' },
    venue: {
      id: null,
      name: 'ATI Martial Arts Claremont',
      coordinates: { lat: -31.9842, lng: 115.778 },
      geohash: 'qd6650000'
    },
    schedule: { recurrence: 'weekly', start_date: null, start_time: null, end_date: null, end_time: null, day_of_week: 3 },
    needs_review: true,
    review_reason: 'unmatched_venue',
    created_at: '2026-11-20T00:00:00.000Z'
  });

  const joondalupMatched = makeActivity({
    id: 'organizer_website_9f7e65cfd90dd470',
    source: 'organizer_website',
    source_id: '9f7e65cfd90dd470',
    source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    title: 'Adults Taekwondo',
    organizer: { id: 'org_ati_shared', name: 'ATI Martial Arts Cloverdale & North Perth' },
    venue: {
      id: 'venue_ati_joondalup',
      name: 'ATI Joondalup Floor 1',
      google_place_id: 'ChIJ_joondalup',
      coordinates: { lat: -31.7339, lng: 115.7657 },
      geohash: 'qd67w0000'
    },
    schedule: { recurrence: 'weekly', start_date: null, start_time: '18:45', end_date: null, end_time: '19:45', day_of_week: 3 },
    needs_review: false,
    review_reason: null,
    created_at: '2026-11-21T00:00:00.000Z'
  });

  // 1. Ingestion-time deduplication keeps them distinct (not merged, not flagged)
  const ingestRes = deduplicateActivities([joondalupMatched], [claremontUnmatched]);
  assert.equal(ingestRes.stats.merged, 0);
  assert.equal(ingestRes.stats.flaggedBorderline, 0);
  assert.equal(ingestRes.stats.distinct, 1);
  assert.equal(ingestRes.activitiesToUpsert[0].review_reason, null);
  assert.equal(ingestRes.activitiesToUpsert[0].duplicate_candidate_id, undefined);

  // 2. CLI planActivityDeduplication clears a pre-existing stale possible_duplicate flag
  const staleFlaggedJoondalup = {
    ...joondalupMatched,
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: claremontUnmatched.id
  };
  const plan = planActivityDeduplication([claremontUnmatched, staleFlaggedJoondalup]);
  assert.equal(plan.clusters.length, 0);
  assert.equal(plan.borderlinePairs.length, 0);
  assert.equal(plan.stats.staleFlagsCleared, 1);
  assert.equal(plan.activitiesToUpdate.length, 1);
  assert.equal(plan.activitiesToUpdate[0].id, staleFlaggedJoondalup.id);
  assert.equal(plan.activitiesToUpdate[0].needs_review, false);
  assert.equal(plan.activitiesToUpdate[0].review_reason, null);
  assert.equal(plan.activitiesToUpdate[0].duplicate_candidate_id, null);
});

test('Conflicting branch URL paths or canonical coordinates vs explicit suburb keep Activities distinct, while same suburb or generic Perth still flag borderline', () => {
  const urlBranchA = makeActivity({
    id: 'organizer_website_url_j',
    source: 'organizer_website',
    source_id: 'url_j',
    source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    title: 'Adults Taekwondo',
    organizer: { id: 'org_ati', name: 'ATI Martial Arts' },
    venue: { id: null, name: 'ATI Martial Arts', coordinates: { lat: -31.9505, lng: 115.8605 }, geohash: 'qd66hx000' },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'weekly', start_date: null, start_time: '18:45', end_date: null, end_time: null, day_of_week: 3 }
  });

  const urlBranchB = makeActivity({
    ...urlBranchA,
    id: 'organizer_website_url_c',
    source_id: 'url_c',
    source_url: 'https://www.atimartialarts.com.au/timetables/claremont',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/claremont'
  });

  const urlRes = deduplicateActivities([urlBranchB], [urlBranchA]);
  assert.equal(urlRes.stats.merged, 0);
  assert.equal(urlRes.stats.flaggedBorderline, 0);
  assert.equal(urlRes.stats.distinct, 1);

  // Canonical venue with no suburb in name (HBF Arena in Joondalup) vs unmatched Claremont venue
  const canonicalJoondalup = makeActivity({
    id: 'organizer_website_hbf',
    source: 'organizer_website',
    source_id: 'hbf',
    source_url: 'https://example.org/classes/1',
    raw_source_url: 'https://example.org/classes/1',
    title: 'Adults Taekwondo',
    organizer: { id: 'org_ati', name: 'ATI Martial Arts' },
    venue: {
      id: 'venue_hbf_arena',
      name: 'HBF Arena',
      google_place_id: 'ChIJ_hbf_arena',
      coordinates: { lat: -31.7339, lng: 115.7657 },
      geohash: 'qd67w0000'
    },
    schedule: { recurrence: 'weekly', start_date: null, start_time: '18:45', end_date: null, end_time: null, day_of_week: 3 }
  });
  const unmatchedClaremont = makeActivity({
    ...urlBranchB,
    id: 'organizer_website_claremont_2',
    source_id: 'claremont_2',
    venue: { id: null, name: 'ATI Martial Arts Claremont', coordinates: { lat: -31.9505, lng: 115.8605 }, geohash: 'qd66hx000' }
  });

  const coordVsSuburbRes = deduplicateActivities([unmatchedClaremont], [canonicalJoondalup]);
  assert.equal(coordVsSuburbRes.stats.merged, 0);
  assert.equal(coordVsSuburbRes.stats.flaggedBorderline, 0);
  assert.equal(coordVsSuburbRes.stats.distinct, 1);

  // Same suburb (Joondalup) with organizer name mentioning another suburb (Cloverdale & North Perth) still flags borderline
  const joondalupUnmatched = makeActivity({
    ...unmatchedClaremont,
    id: 'organizer_website_joondalup_u',
    source_id: 'joondalup_u',
    source_url: 'https://www.atimartialarts.com.au/timetables/joondalup-2',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/joondalup-2',
    organizer: { id: 'org_ati', name: 'ATI Martial Arts Cloverdale & North Perth' },
    venue: { id: null, name: 'ATI Martial Arts Joondalup', coordinates: { lat: -31.7339, lng: 115.7657 }, geohash: 'qd67w0000' }
  });
  const sameSuburbRes = deduplicateActivities([joondalupUnmatched], [canonicalJoondalup]);
  assert.equal(sameSuburbRes.stats.flaggedBorderline, 1);

  // Generic "Perth" venue name does not falsely conflict with a specific suburb
  const perthGeneric = makeActivity({
    ...unmatchedClaremont,
    id: 'organizer_website_perth_gen',
    source_id: 'perth_gen',
    source_url: 'https://www.atimartialarts.com.au/timetable',
    raw_source_url: 'https://www.atimartialarts.com.au/timetable',
    venue: { id: null, name: 'ATI Martial Arts Perth', coordinates: { lat: -31.9505, lng: 115.8605 }, geohash: 'qd66hx000' }
  });
  const genericPerthRes = deduplicateActivities([perthGeneric], [unmatchedClaremont]);
  assert.equal(genericPerthRes.stats.flaggedBorderline, 1);
});

test('planActivityDeduplication preserves remaining review reasons when clearing a stale possible_duplicate flag', () => {
  const claremont = makeActivity({
    id: 'organizer_website_stale_c',
    source: 'organizer_website',
    source_id: 'stale_c',
    source_url: 'https://www.atimartialarts.com.au/timetables/claremont',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/claremont',
    title: 'Adults Taekwondo',
    venue: { id: 'venue_claremont', name: 'ATI Claremont', google_place_id: 'ChIJ_c', coordinates: { lat: -31.9842, lng: 115.778 }, geohash: 'qd6650000' },
    schedule: { recurrence: 'weekly', start_date: null, start_time: '18:45', end_date: null, end_time: null, day_of_week: 3 },
    needs_review: false,
    review_reason: null
  });

  const joondalupMissingTime = makeActivity({
    id: 'organizer_website_stale_j',
    source: 'organizer_website',
    source_id: 'stale_j',
    source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    raw_source_url: 'https://www.atimartialarts.com.au/timetables/joondalup',
    title: 'Adults Taekwondo',
    venue: { id: 'venue_joondalup', name: 'ATI Joondalup', google_place_id: 'ChIJ_j', coordinates: { lat: -31.7339, lng: 115.7657 }, geohash: 'qd67w0000' },
    schedule: { recurrence: 'weekly', start_date: null, start_time: null, end_date: null, end_time: null, day_of_week: 3 },
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: claremont.id
  });

  const plan = planActivityDeduplication([claremont, joondalupMissingTime]);
  assert.equal(plan.stats.staleFlagsCleared, 1);
  assert.equal(plan.activitiesToUpdate.length, 1);
  assert.equal(plan.activitiesToUpdate[0].duplicate_candidate_id, null);
  assert.equal(plan.activitiesToUpdate[0].needs_review, true);
  assert.equal(plan.activitiesToUpdate[0].review_reason, 'missing_start_time');
});

test('Unrelated weekly-vs-dated pairs within 500m stay distinct without title or organizer overlap, while weak-title overlaps still flag', () => {
  const weeklyMensCircle = makeActivity({
    id: 'humanitix_6a27a6956cdfe65b8a18de9b',
    source: 'humanitix',
    source_id: '6a27a6956cdfe65b8a18de9b',
    title: "Brothers WA - Scarborough Men's Circle",
    organizer: { id: 'org_brothers_wa', name: "Brothers WA - Scarborough Men's Circle" },
    venue: {
      id: 'venue_scarborough_amphitheatre_qd66d1',
      name: 'Scarborough Amphitheatre',
      google_place_id: 'ChIJIwNibNWoMioRYYmfuDYBW_w',
      coordinates: { lat: -31.8944254, lng: 115.755615 },
      geohash: 'qd66d1f9t'
    },
    schedule: {
      recurrence: 'weekly',
      start_date: '2026-12-05',
      start_time: '06:30',
      end_date: null,
      end_time: '08:30',
      day_of_week: 6
    },
    needs_review: false,
    review_reason: null
  });

  const nonWeeklyUnrelated = makeActivity({
    id: 'swan_24262',
    source: 'swan',
    source_id: '24262',
    title: 'Christmas in Elfenbrook 2026',
    organizer: { id: 'org_swan_city_titans_incorporated', name: 'Swan City Titans Incorporated' },
    venue: {
      id: 'venue_main_street_piazza_qd66d1',
      name: 'Main Street Piazza',
      google_place_id: null,
      coordinates: { lat: -31.8942, lng: 115.7571 },
      geohash: 'qd66d1gdz'
    },
    schedule: {
      recurrence: 'none',
      start_date: null,
      start_time: null,
      end_date: null,
      end_time: null,
      day_of_week: 6
    }
  });

  // 1. Unrelated titles and different organizers within ~140m stay distinct
  const distinctRes = deduplicateActivities([nonWeeklyUnrelated], [weeklyMensCircle]);
  assert.equal(distinctRes.stats.flaggedBorderline, 0);
  assert.equal(distinctRes.stats.distinct, 1);
  assert.notEqual(distinctRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  assert.equal(distinctRes.activitiesToUpsert[0].duplicate_candidate_id ?? null, null);

  // 2. Weak title overlap (Jaccard >= 0.25) with different organizer within 500m still flags borderline
  const weakTitleOverlap = makeActivity({
    ...nonWeeklyUnrelated,
    id: 'swan_weak_overlap',
    source_id: 'weak_overlap',
    title: "Scarborough Men's Circle Gathering"
  });
  const borderlineRes = deduplicateActivities([weakTitleOverlap], [weeklyMensCircle]);
  assert.equal(borderlineRes.stats.flaggedBorderline, 1);
  assert.equal(borderlineRes.activitiesToUpsert[0].needs_review, true);
  assert.equal(borderlineRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  assert.equal(borderlineRes.activitiesToUpsert[0].duplicate_candidate_id, weeklyMensCircle.id);

  // 3. planActivityDeduplication clears stale possible_duplicate flag and preserves missing_start_time
  const staleFlagged = {
    ...nonWeeklyUnrelated,
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: weeklyMensCircle.id
  };
  const plan = planActivityDeduplication([weeklyMensCircle, staleFlagged]);
  assert.equal(plan.stats.staleFlagsCleared, 1);
  assert.equal(plan.activitiesToUpdate.length, 1);
  assert.equal(plan.activitiesToUpdate[0].id, 'swan_24262');
  assert.equal(plan.activitiesToUpdate[0].duplicate_candidate_id, null);
  assert.equal(plan.activitiesToUpdate[0].needs_review, true);
  assert.equal(plan.activitiesToUpdate[0].review_reason, 'missing_start_time');
});

test('ADR 0022: widens borderline funnel for fallback/<=2km pairs with jaccard >= 0.45 or contained title, while keeping conflicting suburbs and <=500m paraphrases distinct', () => {
  // 1. Fallback venue pair with minor title variance (jaccard >= 0.45) and different organizers -> flags borderline
  const kayakA = makeActivity({
    id: 'humanitix_kayak_1',
    source: 'humanitix',
    source_id: 'kayak_1',
    title: 'Seal & Penguin Islands Kayak Day Tour',
    organizer: { id: 'org_a', name: 'Kayak Tour A' },
    venue: {
      id: 'venue_unmatched_shoalwater',
      name: 'Shoalwater Bay',
      suburb: 'Shoalwater',
      is_fallback: true,
      coordinates: { lat: -32.301, lng: 115.706 }
    },
    schedule: { recurrence: 'none', start_date: '2026-12-20', start_time: '09:00', day_of_week: 0 }
  });
  const kayakB = makeActivity({
    id: 'eventbrite_kayak_2',
    source: 'eventbrite',
    source_id: 'kayak_2',
    title: 'Penguin Island Kayak Day Tour',
    organizer: { id: 'org_b', name: 'Kayak Tour B' },
    venue: {
      id: 'venue_unmatched_marine',
      name: 'Shoalwater Islands Marine Park',
      suburb: 'Shoalwater',
      is_fallback: true,
      coordinates: { lat: -32.305, lng: 115.709 }
    },
    schedule: { recurrence: 'none', start_date: '2026-12-20', start_time: null, day_of_week: 0 }
  });

  const fallbackRes = deduplicateActivities([kayakB], [kayakA]);
  assert.equal(fallbackRes.stats.flaggedBorderline, 1);
  assert.equal(fallbackRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');
  assert.equal(fallbackRes.activitiesToUpsert[0].duplicate_candidate_id, kayakA.id);

  // 2. Non-fallback pair ~1.1km apart (<= 2km) with contained title -> flags borderline
  const parkA = makeActivity({
    id: 'eb_park_1',
    source: 'eventbrite',
    source_id: 'park_1',
    title: 'Lessons from History?',
    organizer: { id: 'org_x', name: 'Org X' },
    venue: {
      id: 'venue_library',
      name: 'State Library of WA',
      suburb: 'Perth',
      google_place_id: 'ChIJ_lib',
      coordinates: { lat: -31.9495, lng: 115.8608 }
    },
    schedule: { recurrence: 'none', start_date: '2026-12-21', start_time: '10:00', day_of_week: 1 }
  });
  const parkB = makeActivity({
    id: 'vp_park_2',
    source: 'visit_perth',
    source_id: 'park_2',
    title: 'Lessons from History? Imperial Milestones and Historical Responsibility',
    organizer: { id: 'org_y', name: 'Org Y' },
    venue: {
      id: 'venue_francis',
      name: '25 Francis Street',
      suburb: 'Perth',
      google_place_id: 'ChIJ_francis',
      coordinates: { lat: -31.9410, lng: 115.8608 } // ~945m north
    },
    schedule: { recurrence: 'none', start_date: '2026-12-21', start_time: '10:00', day_of_week: 1 }
  });

  const within2kmRes = deduplicateActivities([parkB], [parkA]);
  assert.equal(within2kmRes.stats.flaggedBorderline, 1);
  assert.equal(within2kmRes.activitiesToUpsert[0].review_reason, 'possible_duplicate');

  // 3. Fallback pair in conflicting suburbs stays distinct
  const conflictingSuburb = makeActivity({
    ...kayakB,
    id: 'eb_kayak_joondalup',
    source_id: 'kayak_joondalup',
    venue: {
      id: 'venue_unmatched_joondalup',
      name: 'Joondalup Foreshore',
      suburb: 'Joondalup',
      is_fallback: true,
      coordinates: { lat: -31.745, lng: 115.766 }
    }
  });
  const conflictRes = deduplicateActivities([conflictingSuburb], [kayakA]);
  assert.equal(conflictRes.stats.flaggedBorderline, 0);
  assert.equal(conflictRes.stats.distinct, 1);

  // 4. Same-venue paraphrased title (jaccard < 0.25, different organizer) stays distinct (Widened A excluded)
  const paraphrase = makeActivity({
    ...parkB,
    id: 'vp_paraphrase',
    source_id: 'paraphrase',
    title: 'Evening Jazz Concert',
    venue: parkA.venue
  });
  const paraphraseRes = deduplicateActivities([paraphrase], [parkA]);
  assert.equal(paraphraseRes.stats.flaggedBorderline, 0);
  assert.equal(paraphraseRes.stats.distinct, 1);
});

test('reconcileDanglingDuplicateReferences clears deleted/missing targets with fallback and retargets valid merges', () => {
  const survivor = makeActivity({
    id: 'eb_survivor',
    source: 'eventbrite',
    source_id: 'survivor',
    title: 'Perth Social Basketball',
    venue: {
      id: 'venue_bendat_123',
      name: 'Bendat Basketball Centre',
      google_place_id: 'ChIJ_bendat',
      coordinates: { lat: -31.9465, lng: 115.7924 }
    },
    schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '18:30' }
  });

  // 1. Flagged pointing to merged candidate -> retargeted to survivor when compatible
  const retargeted = makeActivity({
    id: 'fb_retarget',
    source: 'facebook',
    source_id: 'retarget',
    title: 'Social Basketball Night',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'fb_merged_old',
    duplicate_review: { verdict: 'duplicate', confidence: 'low', candidate_id: 'fb_merged_old' },
    venue: survivor.venue,
    schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '18:30' }
  });

  // 2. Flagged pointing to merged candidate, but already in not_duplicate_of with survivor -> cleared
  const suppressedRetarget = makeActivity({
    id: 'fb_suppressed',
    source: 'facebook',
    source_id: 'suppressed',
    title: 'Social Basketball Night',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'fb_merged_old',
    not_duplicate_of: ['eb_survivor'],
    venue: survivor.venue,
    schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '18:30' }
  });

  // 3. Flagged pointing to deleted/TTL-missing candidate -> cleared with remaining review reason
  const missingTarget = makeActivity({
    id: 'org_missing_target',
    source: 'organizer_website',
    source_id: 'missing_target',
    title: 'U7 to U11 Training',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'org_deleted_cand',
    duplicate_review: { verdict: 'duplicate', confidence: 'low', candidate_id: 'org_deleted_cand' },
    venue: {
      id: 'venue_unmatched_melville',
      name: 'Melville Roar',
      is_fallback: true,
      coordinates: { lat: -32.04, lng: 115.83 }
    },
    schedule: { recurrence: 'weekly', day_of_week: 3, start_time: null }
  });

  const mergedInto = new Map([
    ['fb_merged_old', 'fb_merged_mid'],
    ['fb_merged_mid', 'eb_survivor']
  ]);

  const res = reconcileDanglingDuplicateReferences({
    catalog: [survivor, retargeted, suppressedRetarget, missingTarget],
    mergedInto,
    deletedIds: new Set(['org_deleted_cand'])
  });

  const byId = new Map(res.updatedActivities.map(a => [a.id, a]));
  assert.equal(byId.get('fb_retarget').duplicate_candidate_id, 'eb_survivor');
  assert.equal(byId.get('fb_retarget').duplicate_review, null);
  assert.equal(byId.get('fb_retarget').review_reason, 'possible_duplicate');

  assert.equal(byId.get('fb_suppressed').needs_review, false);
  assert.equal(byId.get('fb_suppressed').review_reason, null);
  assert.equal(byId.get('fb_suppressed').duplicate_candidate_id, null);

  assert.equal(byId.get('org_missing_target').needs_review, true);
  assert.equal(byId.get('org_missing_target').review_reason, 'unmatched_venue');
  assert.equal(byId.get('org_missing_target').duplicate_candidate_id, null);
  assert.equal(byId.get('org_missing_target').duplicate_review, null);
});

test('Shared normalized URL with same organizer, compatible time, and strong title auto-merges even with fallback venues', () => {
  const existing = makeActivity({
    id: 'organizer_website_144c3d2aeda3272d',
    source: 'organizer_website',
    source_id: '144c3d2aeda3272d',
    source_url: 'https://cavaliers.com.au/sessions',
    raw_source_url: 'https://cavaliers.com.au/sessions',
    title: 'General Fencing Session',
    organizer: { id: 'org_cavalier', name: 'CAVALIER SCHOOL OF FENCING INC' },
    venue: { id: null, name: null, is_fallback: true, coordinates: { lat: -31.9505, lng: 115.8605 } },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '18:30' }
  });

  const incomingSameOrgStrongTitle = makeActivity({
    id: 'organizer_website_ec6c29be47c3b216',
    source: 'organizer_website',
    source_id: 'ec6c29be47c3b216',
    source_url: 'https://cavaliers.com.au/sessions/',
    raw_source_url: 'https://cavaliers.com.au/sessions/',
    title: 'General Fencing Session - Wednesday',
    organizer: { id: 'org_cavalier', name: 'CAVALIER SCHOOL OF FENCING INC' },
    venue: { id: null, name: null, is_fallback: true, coordinates: { lat: -31.9505, lng: 115.8605 } },
    needs_review: true,
    review_reason: 'unmatched_venue',
    schedule: { recurrence: 'weekly', weekday: 'Wednesday', day_of_week: 3, start_date: null, start_time: '18:30' }
  });

  const mergedRes = deduplicateActivities([incomingSameOrgStrongTitle], [existing]);
  assert.equal(mergedRes.stats.merged, 1);
  assert.equal(mergedRes.activitiesToUpsert[0].id, 'organizer_website_144c3d2aeda3272d');

  // Different organizer with non-exact title should NOT auto-merge (flagged borderline instead)
  const diffOrg = makeActivity({
    ...incomingSameOrgStrongTitle,
    id: 'organizer_website_diff_org',
    source_id: 'diff_org',
    organizer: { id: 'org_other', name: 'Other Fencing Club' }
  });
  const diffOrgRes = deduplicateActivities([diffOrg], [existing]);
  assert.equal(diffOrgRes.stats.merged, 0);
  assert.equal(diffOrgRes.stats.flaggedBorderline, 1);

  // Weak title overlap (< 0.65 and not contained) on same URL & same organizer should NOT auto-merge
  const weakTitle = makeActivity({
    ...incomingSameOrgStrongTitle,
    id: 'organizer_website_weak_title',
    source_id: 'weak_title',
    title: 'Beginner Sabre Class'
  });
  const weakTitleRes = deduplicateActivities([weakTitle], [existing]);
  assert.equal(weakTitleRes.stats.merged, 0);
});

test('CatalogMatchIndex preserves tie-breaking, cross-date source_key matching, weekly-vs-dated matching, and in-place re-indexing', () => {
  const datedEarlier = makeActivity({
    id: 'eventbrite_dup_1',
    source: 'eventbrite',
    source_id: 'dup_1',
    title: 'Perth Social Badminton',
    venue: {
      id: 'venue_lords',
      name: 'Lords Recreation Centre',
      coordinates: { lat: -31.9465, lng: 115.8266 },
      geohash: 'qd66hx001'
    },
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-20',
      start_time: '18:00',
      end_date: '2026-12-20',
      end_time: '20:00',
      day_of_week: 0
    },
    created_at: '2026-12-01T00:00:00.000Z'
  });

  const datedSecond = makeActivity({
    ...datedEarlier,
    id: 'meetup_dup_2',
    source: 'meetup',
    source_id: 'dup_2',
    created_at: '2026-12-02T00:00:00.000Z'
  });

  // Cross-date idempotent source_key update must still match despite different start_date
  const sameKeyDifferentDate = makeActivity({
    ...datedEarlier,
    id: 'eventbrite_dup_1',
    source: 'eventbrite',
    source_id: 'dup_1',
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-27',
      start_time: '18:00',
      end_date: '2026-12-27',
      end_time: '20:00',
      day_of_week: 0
    }
  });

  const keyMatchRes = deduplicateActivities([sameKeyDifferentDate], [datedSecond, datedEarlier]);
  assert.equal(keyMatchRes.stats.merged, 1);
  assert.equal(keyMatchRes.stats.idempotentSourceHits, 1);
  assert.equal(keyMatchRes.activitiesToUpsert[0].id, 'eventbrite_dup_1');

  // Weekly-vs-dated matching and in-place re-indexing after merge in planActivityDeduplication
  const weeklyDoc = makeActivity({
    id: 'organizer_website_weekly_badminton',
    source: 'organizer_website',
    source_id: 'weekly_badminton',
    title: 'Perth Social Badminton',
    venue: {
      id: 'venue_lords',
      name: 'Lords Recreation Centre',
      coordinates: { lat: -31.9465, lng: 115.8266 },
      geohash: 'qd66hx001'
    },
    schedule: {
      recurrence: 'weekly',
      weekday: 'Sunday',
      day_of_week: 0,
      start_date: null,
      start_time: '18:00'
    },
    created_at: '2026-11-15T00:00:00.000Z'
  });

  const plan = planActivityDeduplication([weeklyDoc, datedEarlier, datedSecond]);
  assert.equal(plan.clusters.length, 1);
  assert.equal(plan.clusters[0].survivorId, 'organizer_website_weekly_badminton');
  assert.deepEqual(plan.activityIdsToDelete, ['eventbrite_dup_1', 'meetup_dup_2']);

  // Equal-score borderline tie-breaking picks the earliest catalog entry (index 0)
  const candA = makeActivity({
    id: 'cand_a',
    source: 'council',
    source_id: 'ca',
    title: 'Subiaco Social Run Club',
    venue: { id: 'venue_subiaco_park', name: 'Subiaco Common', coordinates: { lat: -31.944, lng: 115.824 }, geohash: 'qd66hx002' },
    schedule: { recurrence: 'none', start_date: '2026-12-21', start_time: '07:00', day_of_week: 1 }
  });
  const candB = makeActivity({
    ...candA,
    id: 'cand_b',
    source_id: 'cb',
    schedule: { recurrence: 'none', start_date: '2026-12-21', start_time: '08:20', day_of_week: 1 }
  });
  const incomingTie = makeActivity({
    ...candA,
    id: 'incoming_tie',
    source: 'facebook',
    source_id: 'inc_tie',
    title: 'Subiaco Social Run Club Morning',
    schedule: { recurrence: 'none', start_date: '2026-12-21', start_time: '07:40', day_of_week: 1 }
  });
  const tieRes = deduplicateActivities([incomingTie], [candA, candB]);
  assert.equal(tieRes.stats.flaggedBorderline, 1);
  assert.equal(tieRes.activitiesToUpsert[0].duplicate_candidate_id, 'cand_a');
});

test('Performance regression: planActivityDeduplication completes 4,000 activities well under 2 seconds', () => {
  const suburbs = [
    { name: 'Joondalup', lat: -31.745, lng: 115.766 },
    { name: 'Fremantle', lat: -32.0569, lng: 115.7439 },
    { name: 'Subiaco', lat: -31.944, lng: 115.824 },
    { name: 'Midland', lat: -31.889, lng: 116.01 },
    { name: 'Mandurah', lat: -32.5269, lng: 115.7217 }
  ];
  const activities = [];
  for (let i = 0; i < 4000; i++) {
    const suburb = suburbs[i % suburbs.length];
    const isWeekly = i % 4 === 0;
    const day = i % 7;
    const dateDay = String((i % 28) + 1).padStart(2, '0');
    activities.push(
      makeActivity({
        id: `perf_act_${i}`,
        source: i % 2 === 0 ? 'organizer_website' : 'eventbrite',
        source_id: `perf_${i}`,
        source_url: `https://example.org.au/events/${suburb.name.toLowerCase()}/activity-${i}`,
        raw_source_url: `https://example.org.au/events/${suburb.name.toLowerCase()}/activity-${i}`,
        title: `Community Sport Session ${i} ${suburb.name}`,
        venue: {
          id: `venue_${suburb.name.toLowerCase()}_${i % 20}`,
          name: `${suburb.name} Recreation Centre`,
          suburb: suburb.name,
          coordinates: { lat: suburb.lat, lng: suburb.lng }
        },
        organizer: { id: `org_${i % 50}`, name: `Club ${i % 50}` },
        schedule: isWeekly
          ? { recurrence: 'weekly', day_of_week: day, start_date: null, start_time: '18:00' }
          : { recurrence: 'none', start_date: `2026-12-${dateDay}`, start_time: '18:00', day_of_week: day },
        created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString()
      })
    );
  }

  const startMs = performance.now();
  const plan = planActivityDeduplication(activities);
  const elapsedMs = performance.now() - startMs;

  assert.equal(plan.scannedCount, 4000);
  assert.ok(elapsedMs < 2000, `Expected planActivityDeduplication(4000) < 2000ms, got ${elapsedMs.toFixed(1)}ms`);
});





describe('Booking links between a council Listing and its ticketing copy', () => {
  const BOOKING_URL = 'https://events.humanitix.com/nom-families-g75hh47f';
  const schedule = { recurrence: 'none', start_date: '2027-01-29', start_time: '10:30', end_time: '12:30' };
  const ticketing = overrides => makeActivity({
    id: 'humanitix_6b079e07',
    source: 'humanitix',
    source_id: '6b079e07',
    source_url: BOOKING_URL,
    raw_source_url: BOOKING_URL,
    title: 'nom! Families',
    organizer: null,
    venue: { id: 'venue_jetts', name: 'Jetts Victoria Park', coordinates: { lat: -31.98414, lng: 115.90333 } },
    schedule,
    ...overrides
  });
  const council = overrides => makeActivity({
    id: 'victoria_park_2012',
    source: 'victoria_park',
    source_id: '2012',
    source_url: 'https://www.victoriapark.wa.gov.au/events/nom!-families/2012',
    raw_source_url: 'https://www.victoriapark.wa.gov.au/events/nom!-families/2012',
    booking_url: BOOKING_URL,
    title: 'nom! Families',
    organizer: { id: 'org_town_of_victoria_park', name: 'Town of Victoria Park' },
    venue: { id: 'venue_vpcc', name: 'Victoria Park Community Centre', coordinates: { lat: -31.98364, lng: 115.89895 } },
    schedule,
    ...overrides
  });

  it('merges the pair whichever arrives first, although their Venues are 420m apart', () => {
    for (const [incoming, existing] of [[council(), ticketing()], [ticketing(), council()]]) {
      const { stats, activitiesToUpsert } = deduplicateActivities([incoming], [existing]);
      assert.equal(stats.merged, 1);
      assert.deepEqual(activitiesToUpsert[0].source_keys, ['humanitix_6b079e07', 'victoria_park_2012']);
      assert.equal(activitiesToUpsert[0].organizer.name, 'Town of Victoria Park');
      assert.equal(activitiesToUpsert[0].booking_url, BOOKING_URL);
    }
  });

  it('merges a pair already stored and flagged', () => {
    const flagged = council({ needs_review: true, review_reason: 'possible_duplicate', duplicate_candidate_id: 'humanitix_6b079e07' });
    assert.equal(planActivityDeduplication([ticketing(), flagged]).stats.clusters, 1);
  });

  it('merges when one title extends the other', () => {
    const short = council({ title: 'How to Start a Side Hustle' });
    const long = ticketing({ title: 'Life Skills for Young People: How to Start a Side Hustle (Ages 16-25)' });
    assert.equal(deduplicateActivities([short], [long]).stats.merged, 1);
  });

  it('merges even when a wrong Venue puts them in different suburbs', () => {
    const elsewhere = ticketing({ venue: { id: 'venue_far', name: 'Joondalup Library', coordinates: { lat: -31.7447, lng: 115.7661 } } });
    assert.equal(deduplicateActivities([council()], [elsewhere]).stats.merged, 1);
  });

  describe('Organizer of the merged Activity', () => {
    const titleAsOrganizer = { id: 'org_nom_families', name: 'nom! Families' };
    const merge = (incoming, existing) => deduplicateActivities([incoming], [existing]).activitiesToUpsert[0];

    it('is the one the council names, not a title stored as an Organizer, even on an approved record', () => {
      for (const organizer of [titleAsOrganizer, null]) {
        for (const review of [{ needs_review: false, review_reason: null }, { needs_review: true, review_reason: 'unmatched_organizer' }]) {
          const stored = ticketing({ organizer, ...review });
          assert.equal(merge(council(), stored).organizer.name, 'Town of Victoria Park');
          assert.equal(merge(stored, council()).organizer.name, 'Town of Victoria Park');
        }
      }
    });

    it('is kept when only one side names it, although it is not matched yet', () => {
      const unmatched = council({ organizer: { id: null, name: 'Foodbank WA' }, needs_review: true, review_reason: 'uncertain_organizer_match' });
      assert.equal(merge(ticketing(), unmatched).organizer.name, 'Foodbank WA');
      assert.equal(merge(unmatched, ticketing()).organizer.name, 'Foodbank WA');
    });

    it('settles a review that was only about the missing Organizer', () => {
      const merged = merge(council(), ticketing({ needs_review: true, review_reason: 'unmatched_organizer' }));
      assert.equal(merged.needs_review, false);
      assert.equal(merged.review_reason, null);
    });

    it('is dropped by a re-crawl when it was only the title, but not when it is a real one', () => {
      const approved = { needs_review: false, review_reason: null };
      const recrawl = ticketing({ needs_review: true, review_reason: 'unmatched_organizer' });
      assert.equal(merge(recrawl, ticketing({ organizer: titleAsOrganizer, ...approved })).organizer, null);
      const real = { id: 'org_foodbank', name: 'Foodbank' };
      assert.deepEqual(merge(recrawl, ticketing({ organizer: real, ...approved })).organizer, real);
      const curated = ticketing({ organizer: titleAsOrganizer, ...approved, curated_fields: ['organizer.name'] });
      assert.equal(merge(council(), curated).organizer.name, 'nom! Families', 'an Admin chose it');
    });
  });

  it('does not merge on the link alone', () => {
    const unlike = {
      'another date': council({ schedule: { ...schedule, start_date: '2027-02-05' } }),
      'another time': council({ schedule: { ...schedule, start_time: '11:15', end_time: '13:00' } }),
      'no start time': council({ schedule: { ...schedule, start_time: null } }),
      'another title': council({ title: 'Seniors Morning Tea' }),
      'another booking page': council({ booking_url: 'https://events.humanitix.com/other' }),
      'no booking page': council({ booking_url: undefined }),
      'dismissed by an Admin': council({ not_duplicate_of: ['humanitix_6b079e07'] })
    };
    for (const [reason, listing] of Object.entries(unlike)) {
      assert.equal(deduplicateActivities([listing], [ticketing()]).stats.merged, 0, reason);
    }
  });
});
