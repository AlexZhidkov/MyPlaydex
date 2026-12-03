import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getCollectionForListingType,
  getListing,
  LISTING_TYPES
} from '../src/mcp/get-listing.js';

const REFERENCE_DATE = new Date('2026-12-03T04:00:00Z'); // 2026-12-03 12:00 AWST

describe('get_listing domain module', () => {
  it('maps listing types to Firestore collection names', () => {
    assert.deepEqual(LISTING_TYPES, ['activity', 'organizer', 'venue']);
    assert.equal(getCollectionForListingType('activity'), 'activities');
    assert.equal(getCollectionForListingType('organizer'), 'organizers');
    assert.equal(getCollectionForListingType('venue'), 'venues');
    assert.throws(() => getCollectionForListingType('event'), /Invalid listing type/i);
  });

  it('returns sanitized public details with verified, safe source_url, and deep link for Activity, Organizer, and Venue', () => {
    const activity = {
      id: 'act-1',
      title: 'Perth Twilight Tennis',
      category: 'sports',
      region_id: 'perth',
      verified: true,
      needs_review: false,
      source_url: 'https://example.com/tennis',
      raw_source_url: 'https://internal.example.com/raw-tennis',
      curated_fields: ['title'],
      not_duplicate_of: ['act-2'],
      schedule: {
        recurrence: 'weekly',
        day_of_week: 4,
        start_date: '2026-12-03',
        start_time: '18:00'
      }
    };

    const actRes = getListing([activity], { type: 'activity', id: 'act-1' }, { referenceDate: REFERENCE_DATE });
    assert.equal(actRes.found, true);
    assert.equal(actRes.type, 'activity');
    assert.equal(actRes.id, 'act-1');
    assert.equal(actRes.listing.id, 'act-1');
    assert.equal(actRes.listing.title, 'Perth Twilight Tennis');
    assert.equal(actRes.listing.verified, true);
    assert.equal(actRes.listing.source_url, 'https://example.com/tennis');
    assert.equal(actRes.listing.myplaydex_url, 'https://myplaydex.web.app/?activity=act-1');
    assert.equal('raw_source_url' in actRes.listing, false);
    assert.equal('curated_fields' in actRes.listing, false);
    assert.equal('not_duplicate_of' in actRes.listing, false);
    assert.equal('distance_km' in actRes.listing, false);

    const unverifiedOrganizer = {
      id: 'org-1',
      name: 'Freo Yoga Collective',
      category: 'health',
      verified: false,
      needs_review: true,
      source_url: 'https://unverified.example.com/org',
      raw_source_url: 'https://internal.example.com/raw-org',
      curated_fields: ['name']
    };

    const orgRes = getListing([unverifiedOrganizer], { type: 'organizer', id: 'org-1' });
    assert.equal(orgRes.found, true);
    assert.equal(orgRes.type, 'organizer');
    assert.equal(orgRes.listing.verified, false);
    assert.equal(orgRes.listing.source_url, null);
    assert.equal(orgRes.listing.myplaydex_url, 'https://myplaydex.web.app/?organizer=org-1');
    assert.equal('raw_source_url' in orgRes.listing, false);
    assert.equal('curated_fields' in orgRes.listing, false);

    const unsafeVenue = {
      id: 'ven-1',
      name: 'Robertson Park',
      category: 'sports',
      verified: true,
      source_url: 'javascript:alert(1)',
      raw_source_url: 'https://internal.example.com/raw-ven',
      curated_fields: ['address']
    };

    const venRes = getListing([unsafeVenue], { type: 'venue', id: 'ven-1' });
    assert.equal(venRes.found, true);
    assert.equal(venRes.type, 'venue');
    assert.equal(venRes.listing.verified, true);
    assert.equal(venRes.listing.source_url, null);
    assert.equal(venRes.listing.myplaydex_url, 'https://myplaydex.web.app/?venue=ven-1');
    assert.equal('raw_source_url' in venRes.listing, false);
    assert.equal('curated_fields' in venRes.listing, false);
  });

  it('returns a clean structured not-found result for unknown IDs and Expired Activities', () => {
    const expiredByDate = {
      id: 'act-expired-date',
      title: 'Old One-Off Tournament',
      category: 'sports',
      verified: true,
      source_url: 'https://example.com/old',
      schedule: {
        recurrence: 'none',
        start_date: '2026-11-20',
        end_date: '2026-11-20'
      }
    };

    const expiredByTimestamp = {
      id: 'act-expired-ts',
      title: 'Expired via TTL Timestamp',
      category: 'sports',
      verified: true,
      expire_at: '2026-12-01T00:00:00Z',
      schedule: {
        recurrence: 'none',
        start_date: '2026-11-29'
      }
    };

    const activeOneOff = {
      id: 'act-upcoming',
      title: 'Upcoming One-Off',
      category: 'sports',
      verified: true,
      schedule: {
        recurrence: 'none',
        start_date: '2026-12-10'
      }
    };

    const items = [expiredByDate, expiredByTimestamp, activeOneOff];

    const missingRes = getListing(items, { type: 'activity', id: 'act-does-not-exist' }, { referenceDate: REFERENCE_DATE });
    assert.deepEqual(missingRes, {
      found: false,
      type: 'activity',
      id: 'act-does-not-exist',
      listing: null,
      error: 'Listing not found (activity:act-does-not-exist).'
    });

    const expiredDateRes = getListing(items, { type: 'activity', id: 'act-expired-date' }, { referenceDate: REFERENCE_DATE });
    assert.equal(expiredDateRes.found, false);
    assert.equal(expiredDateRes.listing, null);
    assert.equal(expiredDateRes.id, 'act-expired-date');

    const expiredTsRes = getListing(items, { type: 'activity', id: 'act-expired-ts' }, { referenceDate: REFERENCE_DATE });
    assert.equal(expiredTsRes.found, false);
    assert.equal(expiredTsRes.listing, null);

    const activeRes = getListing(items, { type: 'activity', id: '  act-upcoming  ' }, { referenceDate: REFERENCE_DATE });
    assert.equal(activeRes.found, true);
    assert.equal(activeRes.id, 'act-upcoming');
    assert.equal(activeRes.listing.title, 'Upcoming One-Off');
  });

  it('rejects invalid type or empty id', () => {
    assert.throws(() => getListing([], { type: 'club', id: 'org-1' }), /Invalid listing type/i);
    assert.throws(() => getListing([], { type: 'organizer', id: '   ' }), /non-empty string/i);
    assert.throws(() => getListing([], { type: 'venue', id: '' }), /non-empty string/i);
  });
});
