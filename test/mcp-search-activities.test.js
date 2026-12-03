import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  searchActivities,
  resolveSearchLocation,
  projectPublicActivity
} from '../src/mcp/search-activities.js';

const REFERENCE_DATE = new Date('2026-12-03T04:00:00Z'); // 2026-12-03 12:00 AWST (Thursday)

function makeActivity(overrides = {}) {
  return {
    id: 'act-1',
    title: 'Twilight Social Tennis',
    description: 'Friendly social tennis in Perth',
    category: 'sports',
    sport: 'tennis',
    subcategories: ['tennis'],
    region_id: 'perth',
    verified: true,
    needs_review: false,
    source_url: 'https://example.com/tennis',
    raw_source_url: 'https://raw-admin-only.example.com/feed',
    curated_fields: ['title', 'venue.name'],
    cost: { is_free: false, display: '$10' },
    demographics: { gender: 'all', age: 'adults' },
    schedule: {
      recurrence: 'weekly',
      day_of_week: 4, // Thursday
      start_date: '2026-12-03',
      start_time: '18:00'
    },
    venue: {
      id: 'ven-1',
      name: 'Robertson Park Tennis Centre',
      suburb: 'Perth',
      coordinates: { lat: -31.9445, lng: 115.8588 }
    },
    organizer: {
      id: 'org-1',
      name: 'Perth Social Tennis'
    },
    ...overrides
  };
}

describe('search_activities location resolution', () => {
  it('defaults to Perth CBD when no location parameters are provided', () => {
    const loc = resolveSearchLocation({});
    assert.equal(loc.lat, -31.9526);
    assert.equal(loc.lng, 115.861);
  });

  it('resolves Perth suburb name, slug, and postcode', () => {
    const byName = resolveSearchLocation({ suburb: 'Fremantle' });
    assert.equal(byName.name, 'Fremantle');
    assert.ok(Math.abs(byName.lat - (-32.0569)) < 0.05);

    const byPostcode = resolveSearchLocation({ postcode: '6160' });
    assert.equal(byPostcode.postcode, '6160');

    const bySlug = resolveSearchLocation({ suburb: 'south-perth' });
    assert.equal(bySlug.name, 'South Perth');
  });

  it('uses explicit lat/lng when both are provided and rejects partial or unknown locations', () => {
    const explicit = resolveSearchLocation({ lat: -31.95, lng: 115.86 });
    assert.deepEqual(explicit, { lat: -31.95, lng: 115.86, label: 'coordinates' });

    assert.throws(() => resolveSearchLocation({ lat: -31.95 }), /lat and lng/i);
    assert.throws(() => resolveSearchLocation({ suburb: 'Atlantis' }), /Unknown Perth suburb/i);
  });
});

describe('search_activities payload projection', () => {
  it('strips internal/admin fields, enforces safe source_url, and adds MyPlaydex deep link', () => {
    const verifiedProjected = projectPublicActivity(makeActivity({
      id: 'act-verified',
      verified: true,
      source_url: 'https://example.com/ok',
      raw_source_url: 'https://secret.example.com/raw',
      curated_fields: ['title']
    }));

    assert.equal(verifiedProjected.verified, true);
    assert.equal(verifiedProjected.source_url, 'https://example.com/ok');
    assert.equal(verifiedProjected.myplaydex_url, 'https://myplaydex.web.app/?activity=act-verified');
    assert.equal('raw_source_url' in verifiedProjected, false);
    assert.equal('curated_fields' in verifiedProjected, false);

    const unverifiedProjected = projectPublicActivity(makeActivity({
      id: 'act-unverified',
      verified: false,
      source_url: 'https://broken-or-unverified.example.com'
    }));
    assert.equal(unverifiedProjected.verified, false);
    assert.equal(unverifiedProjected.source_url, null);

    const unsafeUrlProjected = projectPublicActivity(makeActivity({
      id: 'act-unsafe',
      verified: true,
      source_url: 'javascript:alert(1)'
    }));
    assert.equal(unsafeUrlProjected.verified, true);
    assert.equal(unsafeUrlProjected.source_url, null);
  });
});

describe('search_activities filtering, ranking, and limits', () => {
  it('filters by region_id (defaulting to perth) and excludes expired activities while keeping unverified/unreviewed', () => {
    const activities = [
      makeActivity({ id: 'perth-ok', region_id: 'perth' }),
      makeActivity({ id: 'perth-legacy', region_id: undefined, verified: false, needs_review: true }),
      makeActivity({ id: 'sydney-other', region_id: 'sydney' }),
      makeActivity({
        id: 'perth-expired',
        schedule: { recurrence: 'none', start_date: '2026-11-01', start_time: '10:00' }
      })
    ];

    const defaultResult = searchActivities(activities, {}, { referenceDate: REFERENCE_DATE });
    assert.deepEqual(defaultResult.results.map((r) => r.id).sort(), ['perth-legacy', 'perth-ok']);

    const sydneyResult = searchActivities(
      activities,
      { region_id: 'sydney', radius_km: 'all' },
      { referenceDate: REFERENCE_DATE }
    );
    assert.deepEqual(sydneyResult.results.map((r) => r.id), ['sydney-other']);
  });

  it('filters by category, subcategory, date, from_date, day_of_week, free_only, gender, age, and keyword', () => {
    const activities = [
      makeActivity({
        id: 'match',
        title: 'Women Free Pickleball Night',
        category: 'sports',
        sport: 'pickleball',
        subcategories: ['pickleball'],
        cost: { is_free: true },
        demographics: { gender: 'women_only', age: 'adults' },
        schedule: { recurrence: 'weekly', day_of_week: 5, start_date: '2026-12-04', start_time: '18:30' } // Friday
      }),
      makeActivity({
        id: 'wrong-day',
        title: 'Women Free Pickleball Morning',
        category: 'sports',
        sport: 'pickleball',
        subcategories: ['pickleball'],
        cost: { is_free: true },
        demographics: { gender: 'women_only', age: 'adults' },
        schedule: { recurrence: 'weekly', day_of_week: 6, start_date: '2026-12-05', start_time: '09:00' } // Saturday
      }),
      makeActivity({
        id: 'paid-pickleball',
        title: 'Paid Pickleball',
        category: 'sports',
        sport: 'pickleball',
        subcategories: ['pickleball'],
        cost: { is_free: false },
        demographics: { gender: 'women_only', age: 'adults' },
        schedule: { recurrence: 'weekly', day_of_week: 5, start_date: '2026-12-04', start_time: '19:00' }
      })
    ];

    const res = searchActivities(
      activities,
      {
        category: 'sports',
        subcategory: 'pickleball',
        day_of_week: 'Friday',
        free_only: true,
        gender: 'women_only',
        age: 'adults',
        keyword: 'pickleball',
        date: '2026-12-04'
      },
      { referenceDate: REFERENCE_DATE }
    );

    assert.deepEqual(res.results.map((r) => r.id), ['match']);
  });

  it('supports paid-only filtering, non-sports subcategories, and date/day_of_week on non-weekly activities', () => {
    const activities = [
      makeActivity({
        id: 'nonweekly-paid-yoga',
        title: 'Sunday Sunrise Yoga',
        category: 'health',
        sport: undefined,
        subcategories: ['yoga'],
        cost: { is_free: false, display: '$20' },
        schedule: {
          recurrence: 'none',
          start_date: '2026-12-06', // Sunday, no schedule.day_of_week
          start_time: '08:00'
        }
      }),
      makeActivity({
        id: 'nonweekly-free-yoga',
        title: 'Sunday Free Yoga',
        category: 'health',
        sport: undefined,
        subcategories: ['yoga'],
        cost: { is_free: true },
        schedule: {
          recurrence: 'none',
          start_date: '2026-12-06',
          start_time: '09:00'
        }
      })
    ];

    const paidResult = searchActivities(
      activities,
      {
        category: 'health',
        subcategory: 'yoga',
        day_of_week: 'Sunday',
        date: '2026-12-06',
        cost: 'paid'
      },
      { referenceDate: REFERENCE_DATE }
    );
    assert.deepEqual(paidResult.results.map((r) => r.id), ['nonweekly-paid-yoga']);

    const freeWithoutCategory = searchActivities(
      activities,
      {
        subcategory: 'yoga',
        cost: 'free'
      },
      { referenceDate: REFERENCE_DATE }
    );
    assert.deepEqual(freeWithoutCategory.results.map((r) => r.id), ['nonweekly-free-yoga']);
  });

  it('enforces default limit of 10 and maximum limit of 25', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      makeActivity({ id: `act-${i + 1}`, title: `Activity ${i + 1}` })
    );

    const defaultLimit = searchActivities(many, {}, { referenceDate: REFERENCE_DATE });
    assert.equal(defaultLimit.results.length, 10);

    const cappedLimit = searchActivities(many, { limit: 100 }, { referenceDate: REFERENCE_DATE });
    assert.equal(cappedLimit.results.length, 25);
  });
});
