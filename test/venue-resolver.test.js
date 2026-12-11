import test from 'node:test';
import assert from 'node:assert/strict';
import { detectOutOfRegionLocation, resolveActivityVenueAndCoordinates } from '../src/venue-resolver.js';
import { getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';

test('Step 1: resolves explicit coordinates within Greater Perth and rejects out-of-area coordinates', () => {
  const inPerth = resolveActivityVenueAndCoordinates({
    title: 'Perth Basketball',
    coordinates: { lat: -31.9505, lng: 115.8605 }
  });
  assert.equal(inPerth.outOfArea, false);
  assert.deepEqual(inPerth.coordinates, { lat: -31.9505, lng: 115.8605 });
  assert.equal(inPerth.geohash.length, 9);
  assert.equal(inPerth.venueOverride, null);
  assert.equal(inPerth.fallbackReviewReason, null);

  const outOfArea = resolveActivityVenueAndCoordinates({
    title: 'Sydney Basketball',
    coordinates: { lat: -33.8688, lng: 151.2093 }
  });
  assert.equal(outOfArea.outOfArea, true);
});

test('Step 2: resolves Venue from /venues catalog by name/slug when raw coordinates are omitted and flags uncertain matches', () => {
  const venuesCatalog = [
    {
      id: 'venue_bendat_qd66hx',
      name: 'Bendat Basketball Centre',
      coordinates: { lat: -31.9412, lng: 115.7924 },
      geohash: 'qd66hx123',
      google_place_id: 'ChIJ_bendat'
    },
    {
      id: 'venue_lords_subiaco',
      name: 'Lords Recreation Centre Subiaco',
      coordinates: { lat: -31.9463, lng: 115.8234 },
      geohash: 'qd66hx456',
      google_place_id: 'ChIJ_lords'
    }
  ];

  const exactMatch = resolveActivityVenueAndCoordinates(
    { title: 'Hoops Night', venue_name: 'Bendat Basketball Centre' },
    { venuesCatalog }
  );
  assert.equal(exactMatch.outOfArea, false);
  assert.deepEqual(exactMatch.coordinates, { lat: -31.9412, lng: 115.7924 });
  assert.equal(exactMatch.geohash, 'qd66hx123');
  assert.equal(exactMatch.venueOverride.id, 'venue_bendat_qd66hx');
  assert.equal(exactMatch.venueOverride.google_place_id, 'ChIJ_bendat');
  assert.equal(exactMatch.fallbackReviewReason, null);

  const uncertainMatch = resolveActivityVenueAndCoordinates(
    { title: 'Swim Session', venue: { name: 'Lords Recreation Centre' } },
    { venuesCatalog }
  );
  assert.equal(uncertainMatch.outOfArea, false);
  assert.equal(uncertainMatch.venueOverride.id, 'venue_lords_subiaco');
  assert.equal(uncertainMatch.fallbackReviewReason, 'uncertain_venue_match');

  const nonWa = resolveActivityVenueAndCoordinates(
    { title: 'Interstate', venue_name: 'Bendat Basketball Centre', location_text: 'Melbourne, VIC' },
    { venuesCatalog }
  );
  assert.equal(nonWa.outOfArea, true);
});

test('Step 3: falls back to Greater Perth suburb/postcode centroid and flags unmatched_venue', () => {
  const byPostcode = resolveActivityVenueAndCoordinates({
    title: 'Morning Yoga',
    venue_name: 'Unknown Studio',
    address: '123 Rokeby Rd, 6008'
  });
  assert.equal(byPostcode.outOfArea, false);
  const subiaco = getSuburbByPostcodeOrName('Subiaco');
  assert.deepEqual(byPostcode.coordinates, { lat: subiaco.lat, lng: subiaco.lng });
  assert.equal(byPostcode.geohash.length, 9);
  assert.equal(byPostcode.venueOverride, null);
  assert.equal(byPostcode.fallbackReviewReason, 'unmatched_venue');

  const bySuburb = resolveActivityVenueAndCoordinates({
    title: 'Community Run in Scarborough',
    venue_name: 'Coastal Reserve'
  });
  assert.equal(bySuburb.outOfArea, false);
  assert.equal(bySuburb.fallbackReviewReason, 'unmatched_venue');
});

test('Step 4: falls back to supplied fallbackCentroid or Organizer centroid and flags unmatched_venue', () => {
  const lgaCentroid = { lat: -31.8942, lng: 115.7571 };
  const fromLga = resolveActivityVenueAndCoordinates(
    { title: 'Council Craft Workshop', venue_name: 'Community Room B' },
    { fallbackCentroid: lgaCentroid }
  );
  assert.equal(fromLga.outOfArea, false);
  assert.deepEqual(fromLga.coordinates, lgaCentroid);
  assert.equal(fromLga.fallbackReviewReason, 'unmatched_venue');

  const organizersCatalog = [
    {
      id: 'org_perth_club',
      name: 'Perth Rowing Club',
      coordinates: { lat: -31.9753, lng: 115.8978 }
    }
  ];
  const fromOrg = resolveActivityVenueAndCoordinates(
    { title: 'Learn to Row', venue_name: 'Boat Shed', organizer_name: 'Perth Rowing Club' },
    { organizersCatalog }
  );
  assert.equal(fromOrg.outOfArea, false);
  assert.deepEqual(fromOrg.coordinates, { lat: -31.9753, lng: 115.8978 });
  assert.equal(fromOrg.fallbackReviewReason, 'unmatched_venue');

  // Out-of-area fallbackCentroid should be rejected
  const outOfAreaFallback = resolveActivityVenueAndCoordinates(
    { title: 'Mystery Activity', venue_name: 'Mystery Hall' },
    { fallbackCentroid: { lat: -33.8688, lng: 151.2093 } }
  );
  assert.equal(outOfAreaFallback.outOfArea, true);
});

test('detectOutOfRegionLocation flags regional WA postcodes, regional WA towns, and interstate structured fields without false-positives on title/description or Perth postcodes', () => {
  // Regional WA postcode (6216-6799) in structured fields
  const busseltonPostcode = detectOutOfRegionLocation({
    address: '1 Queen Elizabeth Ave, Busselton WA 6280'
  });
  assert.equal(busseltonPostcode.outOfRegion, true);
  assert.equal(busseltonPostcode.reason, 'regional_wa');
  assert.match(busseltonPostcode.matchedLocation, /6280|Busselton/i);

  // Regional WA town name in suburb or venue.address
  const bunburyTown = detectOutOfRegionLocation({
    venue: { address: 'Ocean Dr, Bunbury WA' }
  });
  assert.equal(bunburyTown.outOfRegion, true);
  assert.equal(bunburyTown.reason, 'regional_wa');
  assert.match(bunburyTown.matchedLocation, /Bunbury/i);

  // Interstate structured field
  const sydney = detectOutOfRegionLocation({
    location_text: '123 George St, Sydney NSW 2000'
  });
  assert.equal(sydney.outOfRegion, true);
  assert.equal(sydney.reason, 'non_wa');

  // Greater Perth postcodes (6000-6215, 68xx/69xx) must NOT trigger
  assert.equal(detectOutOfRegionLocation({ address: 'Mandurah WA 6210', suburb: 'Mandurah' }).outOfRegion, false);
  assert.equal(detectOutOfRegionLocation({ address: 'Perth GPO WA 6800' }).outOfRegion, false);
  assert.equal(detectOutOfRegionLocation({ address: 'Subiaco WA 6008' }).outOfRegion, false);

  // Regional WA town/postcode only in title/description must NOT trigger
  assert.equal(detectOutOfRegionLocation({
    title: 'Perth vs Busselton Friendly Match (6280)',
    description: 'Road trip prep for Albany and Bunbury carnival',
    suburb: 'Scarborough'
  }).outOfRegion, false);
});

test('Step 2 guard: rejects name-only /venues match when conflicting with suburb or distant fallbackCentroid', () => {
  const scarboroughPiazza = {
    id: 'venue_main_street_piazza_qd66d1',
    name: 'Main Street Piazza',
    coordinates: { lat: -31.8942, lng: 115.7571 },
    geohash: 'qd66d1gdz'
  };
  const yanchepVenue = {
    id: 'venue_yanchep_hub',
    name: 'Yanchep Community Hub',
    coordinates: { lat: -31.5495, lng: 115.7280 },
    geohash: 'qd66y1234'
  };
  const swanLgaCentroid = { lat: -31.8906, lng: 116.0028 };
  const wannerooLgaCentroid = { lat: -31.7508, lng: 115.8039 };
  const stirlingLgaCentroid = { lat: -31.8847, lng: 115.8079 };
  const ellenbrook = getSuburbByPostcodeOrName('Ellenbrook');

  // 1. Conflicting suburb in description ("in Ellenbrook") falls through to Step 3 (Ellenbrook centroid)
  const conflictingSuburb = resolveActivityVenueAndCoordinates(
    {
      title: 'Christmas in Elfenbrook 2026',
      description: 'Six hours of festive magic in Ellenbrook.',
      venue_name: 'Main Street Piazza'
    },
    { venuesCatalog: [scarboroughPiazza], fallbackCentroid: swanLgaCentroid }
  );
  assert.equal(conflictingSuburb.outOfArea, false);
  assert.deepEqual(conflictingSuburb.coordinates, { lat: ellenbrook.lat, lng: ellenbrook.lng });
  assert.equal(conflictingSuburb.venueOverride, null);
  assert.equal(conflictingSuburb.fallbackReviewReason, 'unmatched_venue');

  // 2. No suburb mentioned, but fallbackCentroid is > 20 km away -> falls through to Step 4 (LGA centroid)
  const distantFallback = resolveActivityVenueAndCoordinates(
    {
      title: 'Swan Twilight Market',
      description: 'Evening market with local stalls.',
      venue_name: 'Main Street Piazza'
    },
    { venuesCatalog: [scarboroughPiazza], fallbackCentroid: swanLgaCentroid }
  );
  assert.equal(distantFallback.outOfArea, false);
  assert.deepEqual(distantFallback.coordinates, swanLgaCentroid);
  assert.equal(distantFallback.venueOverride, null);
  assert.equal(distantFallback.fallbackReviewReason, 'unmatched_venue');

  // 3a. Generic "Perth" in description must NOT reject a valid name-only match
  const genericPerth = resolveActivityVenueAndCoordinates(
    {
      title: 'Summer Fair',
      description: 'Join families across Perth for markets.',
      venue_name: 'Main Street Piazza'
    },
    { venuesCatalog: [scarboroughPiazza], fallbackCentroid: stirlingLgaCentroid }
  );
  assert.equal(genericPerth.outOfArea, false);
  assert.equal(genericPerth.venueOverride?.id, 'venue_main_street_piazza_qd66d1');
  assert.equal(genericPerth.fallbackReviewReason, null);

  // 3b. Matching specific suburb within 8 km succeeds even when fallbackCentroid is > 20 km away
  const wideLgaWithMatchingSuburb = resolveActivityVenueAndCoordinates(
    {
      title: 'Yanchep Social Run',
      description: 'Meet in Yanchep for a 5km loop.',
      venue_name: 'Yanchep Community Hub'
    },
    { venuesCatalog: [yanchepVenue], fallbackCentroid: wannerooLgaCentroid }
  );
  assert.equal(wideLgaWithMatchingSuburb.outOfArea, false);
  assert.equal(wideLgaWithMatchingSuburb.venueOverride?.id, 'venue_yanchep_hub');
  assert.equal(wideLgaWithMatchingSuburb.fallbackReviewReason, null);

  // 3c. No suburb mentioned and fallbackCentroid is within 20 km -> accepts match
  const closeFallback = resolveActivityVenueAndCoordinates(
    {
      title: 'Upcycle Markets',
      description: 'Local sustainable market.',
      venue_name: 'Main Street Piazza'
    },
    { venuesCatalog: [scarboroughPiazza], fallbackCentroid: stirlingLgaCentroid }
  );
  assert.equal(closeFallback.outOfArea, false);
  assert.equal(closeFallback.venueOverride?.id, 'venue_main_street_piazza_qd66d1');
  assert.equal(closeFallback.fallbackReviewReason, null);
});
