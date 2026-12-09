import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLACES_TEXT_SEARCH_URL,
  buildCrawlerVenueFromPlace,
  createPlacesVenueLookup,
  evaluatePlaceMatch,
  isEligibleVenueLookupCandidate
} from '../src/places-venue-lookup.js';
import { PRO_TIER_FIELD_MASK } from '../src/places-sync.js';

function createMemoryCache() {
  const store = new Map();
  let flushCount = 0;
  return {
    store,
    get flushCount() { return flushCount; },
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, value) { store.set(key, value); },
    async flush() { flushCount += 1; }
  };
}

describe('On-Demand Google Places Venue Lookup (ADR 0020)', () => {
  it('filters out non-venue strings, leaked class titles, and interstate text while accepting studios/dojos', () => {
    assert.equal(isEligibleVenueLookupCandidate('ATI Martial Arts Joondalup - Floor 1'), true);
    assert.equal(isEligibleVenueLookupCandidate('ATI Malaga'), true);
    assert.equal(isEligibleVenueLookupCandidate('Adrenaline Vault Cockburn Central'), true);
    assert.equal(isEligibleVenueLookupCandidate('Midland Dojo'), true);

    assert.equal(isEligibleVenueLookupCandidate('Online'), false);
    assert.equal(isEligibleVenueLookupCandidate('TBA'), false);
    assert.equal(isEligibleVenueLookupCandidate('Perth'), false);
    assert.equal(isEligibleVenueLookupCandidate('Tiny Tumble', { title: 'Tiny Tumble' }), false);
    assert.equal(isEligibleVenueLookupCandidate('Mixed Kids and Adults', { title: 'Mixed Kids and Adults' }), false);
    assert.equal(isEligibleVenueLookupCandidate('Little Tigers 3-6 years'), false);
    assert.equal(isEligibleVenueLookupCandidate('Sydney Dojo, NSW'), false);
  });

  it('evaluates Google Place plausibility against Greater Perth bounds, operational status, type, and name similarity', () => {
    const atiJoondalup = {
      id: 'ChIJAtiJoondalup',
      displayName: { text: 'ATI Martial Arts Joondalup' },
      formattedAddress: '100 Winton Rd, Joondalup WA 6027, Australia',
      location: { latitude: -31.7429, longitude: 115.7617 },
      primaryType: 'martial_arts_school',
      types: ['martial_arts_school', 'gym'],
      businessStatus: 'OPERATIONAL'
    };

    assert.equal(evaluatePlaceMatch('ATI Martial Arts Joondalup - Floor 1', atiJoondalup).plausible, true);
    assert.equal(evaluatePlaceMatch('ATI Joondalup Floor 1', atiJoondalup).plausible, true);

    // Matches when Google Places uses the brand name in displayName and the suburb in formattedAddress
    const atiBrandMalaga = {
      ...atiJoondalup,
      id: 'ChIJAtiMalaga',
      displayName: { text: 'ATI Martial Arts' },
      formattedAddress: '200 Alexander Dr, Malaga WA 6090, Australia',
      location: { latitude: -31.8626, longitude: 115.8965 }
    };
    assert.equal(evaluatePlaceMatch('ATI Malaga', atiBrandMalaga).plausible, true);

    // Rejects closed, out-of-Perth, suburb-only, and unrelated places
    assert.equal(evaluatePlaceMatch('ATI Joondalup', { ...atiJoondalup, businessStatus: 'CLOSED_PERMANENTLY' }).plausible, false);
    assert.equal(evaluatePlaceMatch('ATI Joondalup', { ...atiJoondalup, location: { latitude: -33.8688, longitude: 151.2093 } }).plausible, false);
    assert.equal(evaluatePlaceMatch('Malaga', { ...atiJoondalup, displayName: { text: 'Malaga' }, primaryType: 'locality' }).plausible, false);
    assert.equal(evaluatePlaceMatch('ATI Joondalup', { ...atiJoondalup, displayName: { text: 'Bunnings Warehouse' } }).plausible, false);
  });

  it('builds a crawler_created Venue document with google_place_id, exact coords, and needs_review: true', () => {
    const venue = buildCrawlerVenueFromPlace({
      id: 'ChIJAtiMalaga',
      displayName: { text: 'ATI Martial Arts Malaga' },
      formattedAddress: '200 Alexander Dr, Malaga WA 6090, Australia',
      location: { latitude: -31.8626, longitude: 115.8965 },
      primaryType: 'martial_arts_school',
      types: ['martial_arts_school', 'fitness_center'],
      businessStatus: 'OPERATIONAL'
    });

    assert.ok(venue.id.startsWith('venue_ati_martial_arts_malaga_'));
    assert.equal(venue.name, 'ATI Martial Arts Malaga');
    assert.equal(venue.google_place_id, 'ChIJAtiMalaga');
    assert.equal(venue.category, 'sports');
    assert.equal(venue.needs_review, true);
    assert.equal(venue.review_reason, 'crawler_created');
    assert.deepEqual(venue.coordinates, { lat: -31.8626, lng: 115.8965 });
  });

  it('caches hits and misses for 30 days, reuses existing catalog venues, and enforces per-run API cap', async () => {
    const cache = createMemoryCache();
    const calls = [];
    let currentNow = Date.parse('2026-12-03T10:00:00Z');

    const fetchFn = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      const q = JSON.parse(init.body).textQuery;
      if (q.includes('ATI Martial Arts Joondalup')) {
        return {
          ok: true,
          async json() {
            return {
              places: [{
                id: 'ChIJAtiJoondalup',
                displayName: { text: 'ATI Martial Arts Joondalup' },
                formattedAddress: '100 Winton Rd, Joondalup WA 6027',
                location: { latitude: -31.7429, longitude: 115.7617 },
                primaryType: 'martial_arts_school',
                types: ['martial_arts_school'],
                businessStatus: 'OPERATIONAL'
              }]
            };
          }
        };
      }
      return {
        ok: true,
        async json() { return { places: [] }; }
      };
    };

    const lookup = createPlacesVenueLookup({
      apiKey: 'test-places-key',
      fetchFn,
      cacheStore: cache,
      maxLookupsPerRun: 2,
      now: () => currentNow,
      logger: { warn() {} }
    });

    // 1. First lookup hits Google Places API and creates a new crawler_created venue
    const res1 = await lookup.lookupVenue({
      venueName: 'ATI Martial Arts Joondalup - Floor 1',
      venuesCatalog: []
    });
    assert.equal(res1.status, 'created');
    assert.equal(res1.isNew, true);
    assert.equal(res1.venue.google_place_id, 'ChIJAtiJoondalup');
    assert.equal(res1.venue.needs_review, true);
    assert.equal(res1.venue.review_reason, 'crawler_created');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, PLACES_TEXT_SEARCH_URL);
    assert.equal(calls[0].headers['X-Goog-FieldMask'], PRO_TIER_FIELD_MASK);

    // 2. Second lookup with different sub-space suffix hits cache and reuses existing catalog venue
    const res2 = await lookup.lookupVenue({
      venueName: 'ATI Martial Arts Joondalup (Floor 2)',
      venuesCatalog: [res1.venue]
    });
    assert.equal(res2.status, 'matched_existing');
    assert.equal(res2.cached, true);
    assert.equal(res2.isNew, false);
    assert.equal(res2.venue.id, res1.venue.id);
    assert.equal(calls.length, 1);

    // 3. Miss is cached too (uses 2nd and final API slot)
    const miss1 = await lookup.lookupVenue({ venueName: 'Mystery Martial Arts Studio', venuesCatalog: [] });
    assert.equal(miss1.status, 'miss');
    assert.equal(miss1.cached, false);
    assert.equal(calls.length, 2);

    const miss2 = await lookup.lookupVenue({ venueName: 'Mystery Martial Arts Studio', venuesCatalog: [] });
    assert.equal(miss2.status, 'miss');
    assert.equal(miss2.cached, true);
    assert.equal(calls.length, 2);

    // 4. Budget cap enforced on 3rd uncached query
    const capped = await lookup.lookupVenue({ venueName: 'Another Uncached Dojo', venuesCatalog: [] });
    assert.equal(capped.status, 'budget_exhausted');
    assert.equal(calls.length, 2);

    await lookup.flushCache();
    assert.equal(cache.flushCount, 1);
  });
});
