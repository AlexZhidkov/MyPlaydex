import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVenueResolver,
  detectOutOfRegionLocation
} from '../src/venue-resolver.js';
import { getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';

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

test('createVenueResolver Slice 1: resolves explicit Greater Perth coordinates, rejects out-of-Region, and reports unresolved', async () => {
  const resolver = createVenueResolver();

  const resolved = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_explicit_1',
    title: 'Perth Basketball',
    organizer_name: 'Perth Hoops',
    coordinates: { lat: -31.9505, lng: 115.8605 }
  });
  assert.equal(resolved.status, 'resolved');
  assert.deepEqual(resolved.activity.venue.coordinates, { lat: -31.9505, lng: 115.8605 });
  assert.equal(resolved.activity.venue.geohash.length, 9);
  assert.deepEqual(resolver.getCreatedVenues(), []);

  const outOfRegionCoords = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_sydney_coords',
    title: 'Sydney Basketball',
    coordinates: { lat: -33.8688, lng: 151.2093 }
  });
  assert.deepEqual(outOfRegionCoords, {
    status: 'out_of_region',
    reason: 'explicit_out_of_region',
    activity: null
  });

  const outOfRegionText = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_bunbury_text',
    title: 'Bunbury Netball',
    address: 'Ocean Dr, Bunbury WA 6230'
  });
  assert.deepEqual(outOfRegionText, {
    status: 'out_of_region',
    reason: 'explicit_out_of_region',
    activity: null
  });

  const unresolved = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_unresolved',
    title: 'Mystery Session',
    venue_name: 'Mystery Hall'
  });
  assert.deepEqual(unresolved, {
    status: 'unresolved',
    reason: 'unresolved_coordinates',
    activity: null
  });
});

test('createVenueResolver Slice 2: resolves catalog sub-space match, geographic consistency guard, centroids, and atomic review flags', async () => {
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
    },
    {
      id: 'venue_main_street_piazza_qd66d1',
      name: 'Main Street Piazza',
      coordinates: { lat: -31.8942, lng: 115.7571 },
      geohash: 'qd66d1gdz'
    }
  ];
  const organizersCatalog = [
    {
      id: 'org_perth_club',
      name: 'Perth Rowing Club',
      coordinates: { lat: -31.9753, lng: 115.8978 }
    }
  ];

  const resolver = createVenueResolver({ venuesCatalog, organizersCatalog });

  // Sub-space qualifier stripped and matched cleanly
  const subSpaceMatch = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_subspace',
    title: 'Hoops Night',
    organizer_name: 'Perth Rowing Club',
    venue_name: 'Bendat Basketball Centre - Court 2'
  });
  assert.equal(subSpaceMatch.status, 'resolved');
  assert.equal(subSpaceMatch.activity.venue.id, 'venue_bendat_qd66hx');
  assert.equal(subSpaceMatch.activity.venue.name, 'Bendat Basketball Centre');
  assert.equal(subSpaceMatch.activity.venue.google_place_id, 'ChIJ_bendat');
  assert.equal(subSpaceMatch.activity.needs_review, false);
  assert.equal(subSpaceMatch.activity.review_reason, null);

  // Uncertain catalog match preserves uncertain_venue_match post-reconciliation
  const uncertainMatch = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_uncertain',
    title: 'Swim Session',
    organizer_name: 'Perth Rowing Club',
    venue_name: 'Lords Recreation Centre'
  });
  assert.equal(uncertainMatch.status, 'resolved');
  assert.equal(uncertainMatch.activity.venue.id, 'venue_lords_subiaco');
  assert.equal(uncertainMatch.activity.needs_review, true);
  assert.equal(uncertainMatch.activity.review_reason, 'uncertain_venue_match');

  // Geographic consistency guard rejects conflicting suburb and falls back to suburb centroid + unmatched_venue
  const ellenbrook = getSuburbByPostcodeOrName('Ellenbrook');
  const guardedFallback = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guarded',
      title: 'Twilight Market',
      description: 'Festive magic in Ellenbrook.',
      venue_name: 'Main Street Piazza',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: { lat: -31.8906, lng: 116.0028 } }
  );
  assert.equal(guardedFallback.status, 'resolved');
  assert.deepEqual(guardedFallback.activity.venue.coordinates, { lat: ellenbrook.lat, lng: ellenbrook.lng });
  assert.equal(guardedFallback.activity.venue.id, null);
  assert.equal(guardedFallback.activity.needs_review, true);
  assert.equal(guardedFallback.activity.review_reason, 'unmatched_venue');

  // Fallback centroid when no suburb in text
  const lgaCentroid = { lat: -31.8942, lng: 115.7571 };
  const fromFallback = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_lga',
      title: 'Craft Workshop',
      venue_name: 'Community Room B',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: lgaCentroid }
  );
  assert.equal(fromFallback.status, 'resolved');
  assert.deepEqual(fromFallback.activity.venue.coordinates, lgaCentroid);
  assert.equal(fromFallback.activity.venue.id, null);
  assert.equal(fromFallback.activity.review_reason, 'unmatched_venue');

  // Organizer centroid fallback when no suburb or fallbackCentroid
  const fromOrgCentroid = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_org_centroid',
    title: 'Learn to Row',
    venue_name: 'Boat Shed',
    organizer_name: 'Perth Rowing Club'
  });
  assert.equal(fromOrgCentroid.status, 'resolved');
  assert.deepEqual(fromOrgCentroid.activity.venue.coordinates, { lat: -31.9753, lng: 115.8978 });
  assert.equal(fromOrgCentroid.activity.venue.id, null);
  assert.equal(fromOrgCentroid.activity.review_reason, 'unmatched_venue');
});

test('createVenueResolver Slice 3: resolves Organizer home-Venue when parentOrganizer is supplied without overriding explicit different Venues', async () => {
  const venuesCatalog = [
    {
      id: 'venue_place_matched',
      name: 'Fremantle Leisure Centre',
      coordinates: { lat: -32.0544, lng: 115.7517 },
      geohash: 'qd6611111',
      google_place_id: 'ChIJ_fremantle_lc'
    },
    {
      id: 'venue_name_matched',
      name: 'Wembley Golf Course',
      coordinates: { lat: -31.9267, lng: 115.7889 },
      geohash: 'qd6622222',
      google_place_id: 'ChIJ_wembley_golf'
    },
    {
      id: 'venue_other_hall',
      name: 'Subiaco Community Hall',
      coordinates: { lat: -31.948, lng: 115.826 },
      geohash: 'qd6633333'
    }
  ];

  const resolver = createVenueResolver({ venuesCatalog });

  // 1. Explicit organizer.venue even when not present in venuesCatalog
  const explicitOrgVenue = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_home_explicit',
      title: 'Evening Karate'
    },
    {
      parentOrganizer: {
        id: 'org_karate',
        name: 'Perth Karate Dojo',
        venue: {
          id: 'venue_dojo_external',
          name: 'Perth Karate Dojo Hall',
          coordinates: { lat: -31.94, lng: 115.85 },
          geohash: 'qd6644444',
          google_place_id: 'ChIJ_dojo_ext'
        }
      }
    }
  );
  assert.equal(explicitOrgVenue.status, 'resolved');
  assert.equal(explicitOrgVenue.activity.venue.id, 'venue_dojo_external');
  assert.equal(explicitOrgVenue.activity.venue.name, 'Perth Karate Dojo Hall');
  assert.equal(explicitOrgVenue.activity.venue.google_place_id, 'ChIJ_dojo_ext');
  assert.equal(explicitOrgVenue.activity.organizer.id, 'org_karate');
  assert.equal(explicitOrgVenue.activity.needs_review, false);
  assert.equal(explicitOrgVenue.activity.review_reason, null);

  // 2. organizer.google_place_id matching a catalog Venue
  const placeIdHome = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_home_placeid',
      title: 'Lap Swimming'
    },
    {
      parentOrganizer: {
        id: 'org_swim',
        name: 'Fremantle Swim Club',
        google_place_id: 'ChIJ_fremantle_lc'
      }
    }
  );
  assert.equal(placeIdHome.status, 'resolved');
  assert.equal(placeIdHome.activity.venue.id, 'venue_place_matched');
  assert.equal(placeIdHome.activity.venue.name, 'Fremantle Leisure Centre');
  assert.equal(placeIdHome.activity.needs_review, false);

  // 3. Exact organizer.name matching a catalog Venue
  const nameHome = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_home_name',
      title: 'Social Nine Holes'
    },
    {
      parentOrganizer: {
        id: 'org_golf',
        name: 'Wembley Golf Course'
      }
    }
  );
  assert.equal(nameHome.status, 'resolved');
  assert.equal(nameHome.activity.venue.id, 'venue_name_matched');
  assert.equal(nameHome.activity.venue.name, 'Wembley Golf Course');
  assert.equal(nameHome.activity.needs_review, false);

  // 4. organizer.google_place_id-only fallback (no matching catalog Venue) -> id: null, no unmatched_venue flag
  const placeOnlyHome = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_home_place_only',
      title: 'Gymnastics Open Day'
    },
    {
      parentOrganizer: {
        id: 'org_gym',
        name: 'Leederville Gymnastics',
        google_place_id: 'ChIJ_gym_unlisted',
        coordinates: { lat: -31.936, lng: 115.841 }
      }
    }
  );
  assert.equal(placeOnlyHome.status, 'resolved');
  assert.equal(placeOnlyHome.activity.venue.id, null);
  assert.equal(placeOnlyHome.activity.venue.name, 'Leederville Gymnastics');
  assert.equal(placeOnlyHome.activity.venue.google_place_id, 'ChIJ_gym_unlisted');
  assert.equal(placeOnlyHome.activity.needs_review, false);
  assert.equal(placeOnlyHome.activity.review_reason, null);

  // 5. Activity explicitly naming a different Venue is NOT overridden by parentOrganizer home-Venue
  const explicitDifferentVenue = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_explicit_diff',
      title: 'Away Workshop',
      venue_name: 'Subiaco Community Hall'
    },
    {
      parentOrganizer: {
        id: 'org_swim',
        name: 'Fremantle Swim Club',
        google_place_id: 'ChIJ_fremantle_lc'
      }
    }
  );
  assert.equal(explicitDifferentVenue.status, 'resolved');
  assert.equal(explicitDifferentVenue.activity.venue.id, 'venue_other_hall');
  assert.equal(explicitDifferentVenue.activity.venue.name, 'Subiaco Community Hall');

  // 6. Sub-space suffix on home-Venue name matches parentOrganizer.venue and inherits organizer.google_place_id
  const subSpaceHomeVenue = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_home_subspace',
      title: 'Morning Kata',
      venue_name: 'Perth Karate Dojo Hall - Studio 2'
    },
    {
      parentOrganizer: {
        id: 'org_karate',
        name: 'Perth Karate Dojo',
        google_place_id: 'ChIJ_org_place_fallback',
        venue: {
          id: 'venue_dojo_external',
          name: 'Perth Karate Dojo Hall',
          coordinates: { lat: -31.94, lng: 115.85 }
        }
      }
    }
  );
  assert.equal(subSpaceHomeVenue.status, 'resolved');
  assert.equal(subSpaceHomeVenue.activity.venue.id, 'venue_dojo_external');
  assert.equal(subSpaceHomeVenue.activity.venue.google_place_id, 'ChIJ_org_place_fallback');
});

test('createVenueResolver Slice 4: optional Google Places lookup tracks created Venues, reuses them in-run without mutating caller catalog, and handles out_of_region', async () => {
  const existingVenue = {
    id: 'venue_existing_dojo',
    name: 'Existing Dojo',
    coordinates: { lat: -31.951, lng: 115.861 },
    geohash: 'qd66h1234',
    google_place_id: 'ChIJ_existing_dojo'
  };
  const callerVenuesCatalog = [existingVenue];

  const createdPlaceVenue = {
    id: 'venue_ati_joondalup_qd66y1',
    name: 'ATI Martial Arts Joondalup',
    coordinates: { lat: -31.745, lng: 115.766 },
    geohash: 'qd66y1abc',
    google_place_id: 'ChIJ_ati_joondalup',
    needs_review: true,
    review_reason: 'crawler_created'
  };

  let lookupCalls = [];
  const placesVenueLookup = {
    async lookupVenue(args) {
      lookupCalls.push(args);
      if (args.venueName.includes('ATI Joondalup')) {
        return { status: 'created', venue: createdPlaceVenue, isNew: true };
      }
      if (args.venueName.includes('Shogun Martial Arts Academy')) {
        return { status: 'matched_existing', venue: existingVenue, isNew: false };
      }
      if (args.venueName.includes('Interstate Gym')) {
        return { status: 'out_of_region', venue: null, isNew: false };
      }
      return { status: 'miss', venue: null, isNew: false };
    }
  };

  const resolver = createVenueResolver({
    venuesCatalog: callerVenuesCatalog,
    placesVenueLookup
  });

  // 1. First unmatched Venue triggers Places lookup and creates a new Venue
  const firstAti = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_ati_1',
    title: 'Taekwondo Kids',
    venue_name: 'ATI Joondalup - Floor 1',
    suburb: 'Joondalup',
    organizer_name: 'ATI Martial Arts'
  });
  assert.equal(firstAti.status, 'resolved');
  assert.equal(firstAti.activity.venue.id, 'venue_ati_joondalup_qd66y1');
  assert.equal(firstAti.activity.venue.name, 'ATI Martial Arts Joondalup');
  assert.equal(firstAti.activity.venue.google_place_id, 'ChIJ_ati_joondalup');
  assert.notEqual(firstAti.activity.review_reason, 'unmatched_venue');
  assert.equal(lookupCalls.length, 1);
  assert.equal(callerVenuesCatalog.length, 1, 'caller venuesCatalog must not be mutated');
  assert.deepEqual(resolver.getCreatedVenues(), [createdPlaceVenue]);

  // 2. Second Activity referencing the newly created Venue reuses it from internal catalog without another Places call
  const secondAti = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_ati_2',
    title: 'Taekwondo Adults',
    venue_name: 'ATI Martial Arts Joondalup - Floor 2',
    suburb: 'Joondalup',
    organizer_name: 'ATI Martial Arts'
  });
  assert.equal(secondAti.status, 'resolved');
  assert.equal(secondAti.activity.venue.id, 'venue_ati_joondalup_qd66y1');
  assert.equal(lookupCalls.length, 1, 'second Activity should reuse created Venue without calling Places again');

  // 3. Places matched_existing (isNew: false) resolves Venue without adding to getCreatedVenues()
  const matchedExisting = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_existing_alias',
    title: 'Karate Class',
    venue_name: 'Shogun Martial Arts Academy',
    suburb: 'Perth',
    organizer_name: 'Perth Karate'
  });
  assert.equal(matchedExisting.status, 'resolved');
  assert.equal(matchedExisting.activity.venue.id, 'venue_existing_dojo');
  assert.equal(lookupCalls.length, 2);
  assert.deepEqual(resolver.getCreatedVenues(), [createdPlaceVenue]);

  // 4. Places out_of_region drops the Activity as out_of_region
  const outOfRegion = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_interstate_places',
    title: 'Guest Seminar',
    venue_name: 'Interstate Gym',
    organizer_name: 'Guest Club'
  });
  assert.deepEqual(outOfRegion, {
    status: 'out_of_region',
    reason: 'explicit_out_of_region',
    activity: null
  });
  assert.equal(lookupCalls.length, 3);
});

test('createVenueResolver: rejects interstate location even on catalog match, resolves postcode/suburb fallbacks, and rejects out-of-Region fallbackCentroid', async () => {
  const venuesCatalog = [
    {
      id: 'venue_bendat_qd66hx',
      name: 'Bendat Basketball Centre',
      coordinates: { lat: -31.9412, lng: 115.7924 },
      geohash: 'qd66hx123',
      google_place_id: 'ChIJ_bendat'
    }
  ];
  const resolver = createVenueResolver({ venuesCatalog });

  const nonWa = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_interstate_catalog',
    title: 'Interstate',
    venue_name: 'Bendat Basketball Centre',
    location_text: 'Melbourne, VIC'
  });
  assert.deepEqual(nonWa, {
    status: 'out_of_region',
    reason: 'explicit_out_of_region',
    activity: null
  });

  const byPostcode = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_postcode_6008',
    title: 'Morning Yoga',
    venue_name: 'Unknown Studio',
    address: '123 Rokeby Rd, 6008'
  });
  assert.equal(byPostcode.status, 'resolved');
  const subiaco = getSuburbByPostcodeOrName('Subiaco');
  assert.deepEqual(byPostcode.activity.venue.coordinates, { lat: subiaco.lat, lng: subiaco.lng });
  assert.equal(byPostcode.activity.venue.id, null);
  assert.equal(byPostcode.activity.needs_review, true);
  assert.equal(byPostcode.activity.review_reason, 'unmatched_venue');

  const bySuburb = await resolver.resolveActivity({
    source: 'test_src',
    source_id: 'act_suburb_title',
    title: 'Community Run in Scarborough',
    venue_name: 'Coastal Reserve'
  });
  assert.equal(bySuburb.status, 'resolved');
  const scarborough = getSuburbByPostcodeOrName('Scarborough');
  assert.deepEqual(bySuburb.activity.venue.coordinates, { lat: scarborough.lat, lng: scarborough.lng });
  assert.equal(bySuburb.activity.venue.id, null);
  assert.equal(bySuburb.activity.needs_review, true);
  assert.equal(bySuburb.activity.review_reason, 'unmatched_venue');

  const outOfRegionFallback = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_out_of_region_fallback',
      title: 'Mystery Activity',
      venue_name: 'Mystery Hall'
    },
    { fallbackCentroid: { lat: -33.8688, lng: 151.2093 } }
  );
  assert.deepEqual(outOfRegionFallback, {
    status: 'unresolved',
    reason: 'unresolved_coordinates',
    activity: null
  });
});

test('createVenueResolver Step 2 guard: enforces geographic consistency with suburb mentions and fallbackCentroid distance', async () => {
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

  const resolver = createVenueResolver({
    venuesCatalog: [scarboroughPiazza, yanchepVenue],
    organizersCatalog: [
      { id: 'org_perth_club', name: 'Perth Rowing Club', coordinates: { lat: -31.9753, lng: 115.8978 } }
    ]
  });

  // 1. Conflicting suburb in description ("in Ellenbrook") falls through to Step 3 (Ellenbrook centroid)
  const conflictingSuburb = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guard_conflict',
      title: 'Christmas in Elfenbrook 2026',
      description: 'Six hours of festive magic in Ellenbrook.',
      venue_name: 'Main Street Piazza',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: swanLgaCentroid }
  );
  assert.equal(conflictingSuburb.status, 'resolved');
  assert.deepEqual(conflictingSuburb.activity.venue.coordinates, { lat: ellenbrook.lat, lng: ellenbrook.lng });
  assert.equal(conflictingSuburb.activity.venue.id, null);
  assert.equal(conflictingSuburb.activity.review_reason, 'unmatched_venue');

  // 2. No suburb mentioned, but fallbackCentroid is > 20 km away -> falls through to Step 4 (LGA centroid)
  const distantFallback = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guard_distant',
      title: 'Swan Twilight Market',
      description: 'Evening market with local stalls.',
      venue_name: 'Main Street Piazza',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: swanLgaCentroid }
  );
  assert.equal(distantFallback.status, 'resolved');
  assert.deepEqual(distantFallback.activity.venue.coordinates, swanLgaCentroid);
  assert.equal(distantFallback.activity.venue.id, null);
  assert.equal(distantFallback.activity.review_reason, 'unmatched_venue');

  // 3a. Generic "Perth" in description must NOT reject a valid name-only match
  const genericPerth = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guard_perth',
      title: 'Summer Fair',
      description: 'Join families across Perth for markets.',
      venue_name: 'Main Street Piazza',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: stirlingLgaCentroid }
  );
  assert.equal(genericPerth.status, 'resolved');
  assert.equal(genericPerth.activity.venue.id, 'venue_main_street_piazza_qd66d1');
  assert.equal(genericPerth.activity.review_reason, null);

  // 3b. Matching specific suburb within 8 km succeeds even when fallbackCentroid is > 20 km away
  const wideLgaWithMatchingSuburb = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guard_wide_lga',
      title: 'Yanchep Social Run',
      description: 'Meet in Yanchep for a 5km loop.',
      venue_name: 'Yanchep Community Hub',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: wannerooLgaCentroid }
  );
  assert.equal(wideLgaWithMatchingSuburb.status, 'resolved');
  assert.equal(wideLgaWithMatchingSuburb.activity.venue.id, 'venue_yanchep_hub');
  assert.equal(wideLgaWithMatchingSuburb.activity.review_reason, null);

  // 3c. No suburb mentioned and fallbackCentroid is within 20 km -> accepts match
  const closeFallback = await resolver.resolveActivity(
    {
      source: 'test_src',
      source_id: 'act_guard_close',
      title: 'Upcycle Markets',
      description: 'Local sustainable market.',
      venue_name: 'Main Street Piazza',
      organizer_name: 'Perth Rowing Club'
    },
    { fallbackCentroid: stirlingLgaCentroid }
  );
  assert.equal(closeFallback.status, 'resolved');
  assert.equal(closeFallback.activity.venue.id, 'venue_main_street_piazza_qd66d1');
  assert.equal(closeFallback.activity.review_reason, null);
});

test('createVenueResolver: guards generic Community Centre, resolves by street address, and rejects out-of-suburb Places matches', async () => {
  const vincentLgaCentroid = { lat: -31.9366, lng: 115.8431 };
  const venuesCatalog = [
    {
      id: 'venue_atwell_community_centre',
      name: 'Atwell Community Centre',
      address: '9 Lombe Gardens, Atwell WA 6164, Australia',
      coordinates: { lat: -32.1422, lng: 115.8622 },
      geohash: 'qd63m4abc',
      google_place_id: 'ChIJ_atwell'
    },
    {
      id: 'venue_loftus_community_centre',
      name: 'Loftus Community Centre',
      address: '99 Loftus Street, Leederville WA 6007, Australia',
      coordinates: { lat: -31.9383, lng: 115.8442 },
      geohash: 'qd66d4abc',
      google_place_id: 'ChIJ_loftus'
    }
  ];

  // 1. Generic "Community Centre" with Vincent LGA fallback and no street address stays unmatched_venue (never matches Atwell)
  const resolverNoPlaces = createVenueResolver({ venuesCatalog });
  const genericBare = await resolverNoPlaces.resolveActivity(
    {
      source: 'vincent',
      source_id: 'vincent_3764',
      title: 'Supersonic Science',
      venue_name: 'Community Centre',
      organizer_name: 'Community Development'
    },
    { fallbackCentroid: vincentLgaCentroid }
  );
  assert.equal(genericBare.status, 'resolved');
  assert.equal(genericBare.activity.venue.id, null);
  assert.equal(genericBare.activity.review_reason, 'unmatched_venue');
  assert.deepEqual(genericBare.activity.venue.coordinates, vincentLgaCentroid);

  // 2. Generic "Community Centre" with street address matches Loftus Community Centre from catalog (Step 2)
  const genericWithAddress = await resolverNoPlaces.resolveActivity(
    {
      source: 'humanitix',
      source_id: 'humanitix_1',
      title: 'Supersonic Science',
      venue_name: 'Community Centre',
      address: '99 Loftus St, Leederville WA 6007',
      suburb: 'Leederville',
      fallback_centroid: { lat: -31.9383, lng: 115.8442 }
    }
  );
  assert.equal(genericWithAddress.status, 'resolved');
  assert.equal(genericWithAddress.activity.venue.id, 'venue_loftus_community_centre');
  assert.equal(genericWithAddress.activity.venue.google_place_id, 'ChIJ_loftus');

  // 3. When absent from catalog, Step 5 Places lookup resolves it with inferred suburb
  const placesCalls = [];
  const resolverWithPlaces = createVenueResolver({
    venuesCatalog: [],
    placesVenueLookup: {
      async lookupVenue(args) {
        placesCalls.push(args);
        return {
          status: 'created',
          isNew: true,
          venue: {
            id: 'venue_loftus_places',
            name: 'Loftus Community Centre',
            address: '99 Loftus St, Leederville WA 6007',
            coordinates: { lat: -31.9383, lng: 115.8442 },
            geohash: 'qd66d4abc',
            google_place_id: 'ChIJ_loftus_places'
          }
        };
      }
    }
  });
  const viaPlaces = await resolverWithPlaces.resolveActivity({
    source: 'humanitix',
    source_id: 'humanitix_2',
    title: 'Supersonic Science',
    venue_name: 'Community Centre',
    address: '99 Loftus St, Leederville WA 6007'
  });
  assert.equal(placesCalls.length, 1);
  assert.equal(placesCalls[0].suburb, 'Leederville');
  assert.equal(viaPlaces.activity.venue.id, 'venue_loftus_places');

  // 4. Places result in a conflicting suburb is rejected by the geographic guard
  const resolverConflictingPlaces = createVenueResolver({
    venuesCatalog: [],
    placesVenueLookup: {
      async lookupVenue() {
        return {
          status: 'created',
          isNew: true,
          venue: {
            id: 'venue_wrong_suburb',
            name: 'Atwell Community Centre',
            address: '9 Lombe Gardens, Atwell WA 6164',
            coordinates: { lat: -32.1422, lng: 115.8622 },
            geohash: 'qd63m4abc',
            google_place_id: 'ChIJ_wrong'
          }
        };
      }
    }
  });
  const rejectedPlaces = await resolverConflictingPlaces.resolveActivity(
    {
      source: 'vincent',
      source_id: 'vincent_wrong',
      title: 'Supersonic Science',
      venue_name: 'Community Centre',
      suburb: 'Leederville'
    },
    { fallbackCentroid: vincentLgaCentroid }
  );
  assert.equal(rejectedPlaces.activity.venue.id, null);
  assert.equal(rejectedPlaces.activity.review_reason, 'unmatched_venue');
});
