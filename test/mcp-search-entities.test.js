import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  projectPublicOrganizer,
  projectPublicVenue,
  searchOrganizers,
  searchVenues
} from '../src/mcp/search-entities.js';

function makeOrganizer(overrides = {}) {
  return {
    id: 'org-1',
    name: 'Perth Social Tennis Club',
    description: 'Community social tennis club near CBD',
    category: 'sports',
    sport: 'tennis',
    subcategories: ['tennis'],
    suburb: 'Perth',
    region_id: 'perth',
    verified: true,
    needs_review: false,
    source_url: 'https://example.com/org-1',
    raw_source_url: 'https://internal.example.com/org-1-raw',
    curated_fields: ['name'],
    not_duplicate_of: ['org-other'],
    coordinates: { lat: -31.9445, lng: 115.8588 },
    ...overrides
  };
}

function makeVenue(overrides = {}) {
  return {
    id: 'ven-1',
    name: 'Robertson Park Tennis Centre',
    description: 'Public clay and hard courts in Perth',
    category: 'sports',
    sport: 'tennis',
    subcategories: ['tennis', 'pickleball'],
    suburb: 'Perth',
    address: '176 Fitzgerald St, Perth WA 6000',
    region_id: 'perth',
    verified: true,
    needs_review: false,
    source_url: 'https://example.com/ven-1',
    raw_source_url: 'https://internal.example.com/ven-1-raw',
    curated_fields: ['address'],
    not_duplicate_of: ['ven-other'],
    coordinates: { lat: -31.9445, lng: 115.8588 },
    ...overrides
  };
}

describe('search_organizers and search_venues payload projection', () => {
  it('strips internal/admin fields, enforces safe source_url, and adds ?organizer= / ?venue= deep links', () => {
    const org = projectPublicOrganizer(makeOrganizer({
      id: 'org-verified',
      verified: true,
      source_url: 'https://example.com/club',
      raw_source_url: 'https://secret.example.com/raw',
      curated_fields: ['name'],
      not_duplicate_of: ['org-2']
    }));
    assert.equal(org.verified, true);
    assert.equal(org.source_url, 'https://example.com/club');
    assert.equal(org.myplaydex_url, 'https://myplaydex.web.app/?organizer=org-verified');
    assert.equal('raw_source_url' in org, false);
    assert.equal('curated_fields' in org, false);
    assert.equal('not_duplicate_of' in org, false);

    const unverifiedVenue = projectPublicVenue(makeVenue({
      id: 'ven-unverified',
      verified: false,
      source_url: 'https://unverified.example.com/venue'
    }));
    assert.equal(unverifiedVenue.verified, false);
    assert.equal(unverifiedVenue.source_url, null);
    assert.equal(unverifiedVenue.myplaydex_url, 'https://myplaydex.web.app/?venue=ven-unverified');

    const unsafeVenue = projectPublicVenue(makeVenue({
      id: 'ven-unsafe',
      verified: true,
      source_url: 'javascript:alert(1)'
    }));
    assert.equal(unsafeVenue.verified, true);
    assert.equal(unsafeVenue.source_url, null);
  });
});

describe('search_organizers filtering, ranking, and limits', () => {
  it('filters by region_id (default perth), keeps unverified/unreviewed, and ranks by proximity', () => {
    const organizers = [
      makeOrganizer({
        id: 'org-far',
        name: 'Fremantle Tennis Club',
        suburb: 'Fremantle',
        coordinates: { lat: -32.0569, lng: 115.7439 } // ~16 km from Perth CBD
      }),
      makeOrganizer({
        id: 'org-near-unverified',
        name: 'Northbridge Social Club',
        region_id: undefined,
        verified: false,
        needs_review: true,
        coordinates: { lat: -31.947, lng: 115.859 } // ~0.6 km from Perth CBD
      }),
      makeOrganizer({
        id: 'org-sydney',
        name: 'Sydney Tennis Club',
        region_id: 'sydney',
        coordinates: { lat: -33.8688, lng: 151.2093 }
      })
    ];

    const res = searchOrganizers(organizers, { radius_km: 25 });
    assert.equal(res.region_id, 'perth');
    assert.deepEqual(res.results.map((r) => r.id), ['org-near-unverified', 'org-far']);
    assert.ok(res.results[0].distance_km <= res.results[1].distance_km);

    const sydneyRes = searchOrganizers(organizers, { region_id: 'sydney', radius_km: 'all' });
    assert.equal(sydneyRes.region_id, 'sydney');
    assert.deepEqual(sydneyRes.results.map((r) => r.id), ['org-sydney']);
  });

  it('filters by category, subcategory, and keyword, and enforces default 10 / max 25 limit', () => {
    const organizers = [
      makeOrganizer({
        id: 'org-match',
        name: 'Swan River Pickleball',
        category: 'sports',
        sport: undefined,
        subcategories: ['pickleball'],
        suburb: 'South Perth',
        coordinates: { lat: -31.975, lng: 115.862 }
      }),
      makeOrganizer({
        id: 'org-other-sport',
        name: 'Swan River Rowing',
        category: 'sports',
        subcategories: ['rowing'],
        suburb: 'South Perth',
        coordinates: { lat: -31.975, lng: 115.862 }
      }),
      makeOrganizer({
        id: 'org-arts',
        name: 'Perth Pottery Collective',
        category: 'arts',
        sport: undefined,
        subcategories: ['pottery'],
        coordinates: { lat: -31.951, lng: 115.86 }
      })
    ];

    const filtered = searchOrganizers(organizers, {
      suburb: 'South Perth',
      category: 'sports',
      subcategory: 'pickleball',
      keyword: 'river'
    });
    assert.deepEqual(filtered.results.map((r) => r.id), ['org-match']);

    const many = Array.from({ length: 30 }, (_, i) => makeOrganizer({
      id: `org-${i}`,
      name: `Club ${i}`,
      coordinates: { lat: -31.9526 + i * 0.001, lng: 115.861 }
    }));

    assert.equal(searchOrganizers(many, { radius_km: 'all' }).results.length, 10);
    assert.equal(searchOrganizers(many, { radius_km: 'all', limit: 50 }).results.length, 25);
  });
});

describe('search_venues filtering, ranking, and limits', () => {
  it('filters by location, category, subcategory, keyword, and enforces default 10 / max 25 limit', () => {
    const venues = [
      makeVenue({
        id: 'ven-freo',
        name: 'Fremantle Leisure Centre',
        category: 'sports',
        subcategories: ['swimming', 'basketball'],
        suburb: 'Fremantle',
        address: '10 Shuffrey St, Fremantle',
        coordinates: { lat: -32.053, lng: 115.751 }
      }),
      makeVenue({
        id: 'ven-perth',
        name: 'Perth City Rec Centre',
        category: 'sports',
        subcategories: ['basketball'],
        suburb: 'Perth',
        coordinates: { lat: -31.952, lng: 115.861 }
      })
    ];

    const res = searchVenues(venues, {
      postcode: '6160',
      radius_km: 5,
      category: 'sports',
      subcategory: 'basketball',
      keyword: 'shuffrey'
    });
    assert.deepEqual(res.results.map((r) => r.id), ['ven-freo']);
    assert.equal(res.location.postcode, '6160');

    const many = Array.from({ length: 30 }, (_, i) => makeVenue({
      id: `ven-${i}`,
      name: `Venue ${i}`,
      coordinates: { lat: -31.9526 + i * 0.001, lng: 115.861 }
    }));

    assert.equal(searchVenues(many, { radius_km: 'all' }).results.length, 10);
    assert.equal(searchVenues(many, { radius_km: 'all', limit: 40 }).results.length, 25);
  });
});
