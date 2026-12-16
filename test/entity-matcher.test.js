import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isGenericVenueName,
  matchVenueCandidate,
  matchVenueByAddress,
  matchVenueByNameOnly,
  matchOrganizerCandidate,
  reconcileListingWithCatalog,
  stripVenueSubSpace
} from '../src/entity-matcher.js';

const VENUES_CATALOG = [
  {
    id: 'venue_scarborough_beach_amphitheatre_qd66s4',
    name: 'Scarborough Beach Amphitheatre',
    coordinates: { lat: -31.8942, lng: 115.7571 },
    geohash: 'qd66s4b9x',
    google_place_id: 'ChIJScarboroughPlace'
  },
  {
    id: 'venue_terry_tyzack_aquatic_centre_qd66h8',
    name: 'Stirling Leisure Centres - Terry Tyzack Aquatic Centre',
    coordinates: { lat: -31.9020, lng: 115.8820 },
    geohash: 'qd66h8abc',
    google_place_id: 'ChIJTerryTyzackPlace'
  },
  {
    id: 'venue_rosalie_park_qd66h2',
    name: 'Rosalie Park',
    coordinates: { lat: -31.9540, lng: 115.8220 },
    geohash: 'qd66h2xyz',
    google_place_id: 'ChIJRosalieParkPlace'
  }
];

const ORGANIZERS_CATALOG = [
  {
    id: 'org_city_of_stirling',
    name: 'City of Stirling',
    coordinates: { lat: -31.8830, lng: 115.8050 },
    needs_review: false
  },
  {
    id: 'org_chequers_volleyball_club',
    name: 'Chequers Volleyball Club',
    coordinates: { lat: -31.9450, lng: 115.8387 },
    needs_review: false
  }
];

test('Entity Matcher: matchVenueCandidate returns matched, uncertain, and unmatched based on normalized name and coordinate proximity', () => {
  // 1. Exact slug within 1km -> matched
  const exact = matchVenueCandidate(
    { name: 'Scarborough Beach Amphitheatre', coordinates: { lat: -31.8945, lng: 115.7575 } },
    VENUES_CATALOG
  );
  assert.equal(exact.status, 'matched');
  assert.equal(exact.candidate.id, 'venue_scarborough_beach_amphitheatre_qd66s4');

  // 2. Strong containment within 0.5km -> matched
  const contained = matchVenueCandidate(
    { name: 'Terry Tyzack Aquatic Centre', coordinates: { lat: -31.9025, lng: 115.8822 } },
    VENUES_CATALOG
  );
  assert.equal(contained.status, 'matched');
  assert.equal(contained.candidate.id, 'venue_terry_tyzack_aquatic_centre_qd66h8');

  // 3. Partial overlap within 2.5km -> uncertain
  const uncertainPartial = matchVenueCandidate(
    { name: 'Scarborough Beach', coordinates: { lat: -31.8960, lng: 115.7580 } },
    VENUES_CATALOG
  );
  assert.equal(uncertainPartial.status, 'uncertain');
  assert.equal(uncertainPartial.candidate.id, 'venue_scarborough_beach_amphitheatre_qd66s4');

  // 4. Exact name but ~2.5km away -> uncertain
  const uncertainFar = matchVenueCandidate(
    { name: 'Rosalie Park', coordinates: { lat: -31.9750, lng: 115.8220 } },
    VENUES_CATALOG
  );
  assert.equal(uncertainFar.status, 'uncertain');
  assert.equal(uncertainFar.candidate.id, 'venue_rosalie_park_qd66h2');

  // 5. Completely unrelated venue -> unmatched
  const unmatched = matchVenueCandidate(
    { name: 'Fremantle Leisure Centre', coordinates: { lat: -32.0560, lng: 115.7490 } },
    VENUES_CATALOG
  );
  assert.equal(unmatched.status, 'unmatched');
  assert.equal(unmatched.candidate, null);
});

test('Entity Matcher: matchOrganizerCandidate returns matched, uncertain, and unmatched', () => {
  // 1. Exact / legal-suffix-normalized match regardless of distance -> matched
  const exact = matchOrganizerCandidate(
    { id: 'org_chequers_volleyball_club_inc', name: 'Chequers Volleyball Club Inc.', coordinates: { lat: -32.05, lng: 115.75 } },
    ORGANIZERS_CATALOG
  );
  assert.equal(exact.status, 'matched');
  assert.equal(exact.candidate.id, 'org_chequers_volleyball_club');

  // 2. Partial name overlap -> uncertain
  const uncertain = matchOrganizerCandidate(
    { id: 'org_chequers_volleyball', name: 'Chequers Volleyball', coordinates: { lat: -31.9450, lng: 115.8387 } },
    ORGANIZERS_CATALOG
  );
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.candidate.id, 'org_chequers_volleyball_club');

  // 3. Unknown organizer -> unmatched
  const unmatched = matchOrganizerCandidate(
    { id: 'org_fremantle_beach_club', name: 'Fremantle Beach Club', coordinates: { lat: -32.05, lng: 115.75 } },
    ORGANIZERS_CATALOG
  );
  assert.equal(unmatched.status, 'unmatched');
  assert.equal(unmatched.candidate, null);
});

test('Entity Matcher: reconcileListingWithCatalog sets canonical links, needs_review, and review_reason across all Activity and Organizer outcomes', () => {
  const catalog = {
    venuesCatalog: VENUES_CATALOG,
    organizersCatalog: ORGANIZERS_CATALOG
  };

  // 1. Confident Venue + Confident Organizer
  const confidentActivity = reconcileListingWithCatalog({
    id: 'stirling_1',
    venue: {
      id: 'venue_raw_1',
      name: 'Scarborough Beach Amphitheatre',
      coordinates: { lat: -31.8942, lng: 115.7571 },
      geohash: 'qd66s4000'
    },
    organizer: {
      id: 'org_city_of_stirling',
      name: 'City of Stirling'
    }
  }, catalog, 'activity');

  assert.equal(confidentActivity.needs_review, false);
  assert.equal(confidentActivity.review_reason, null);
  assert.equal(confidentActivity.venue.id, 'venue_scarborough_beach_amphitheatre_qd66s4');
  assert.equal(confidentActivity.venue.google_place_id, 'ChIJScarboroughPlace');
  assert.equal(confidentActivity.organizer.id, 'org_city_of_stirling');

  // 2. Uncertain Venue
  const uncertainVenueActivity = reconcileListingWithCatalog({
    id: 'stirling_2',
    venue: {
      id: 'venue_raw_2',
      name: 'Scarborough Beach',
      coordinates: { lat: -31.8960, lng: 115.7580 },
      geohash: 'qd66s4001'
    },
    organizer: {
      id: 'org_city_of_stirling',
      name: 'City of Stirling'
    }
  }, catalog, 'activity');

  assert.equal(uncertainVenueActivity.needs_review, true);
  assert.equal(uncertainVenueActivity.review_reason, 'uncertain_venue_match');
  assert.equal(uncertainVenueActivity.venue.id, 'venue_scarborough_beach_amphitheatre_qd66s4');

  // 3. Unmatched Venue
  const unmatchedVenueActivity = reconcileListingWithCatalog({
    id: 'stirling_3',
    venue: {
      id: 'venue_raw_3',
      name: 'Secret Hidden Court',
      coordinates: { lat: -32.1000, lng: 115.9000 },
      geohash: 'qd66z9999'
    },
    organizer: {
      id: 'org_city_of_stirling',
      name: 'City of Stirling'
    }
  }, catalog, 'activity');

  assert.equal(unmatchedVenueActivity.needs_review, true);
  assert.equal(unmatchedVenueActivity.review_reason, 'unmatched_venue');
  assert.equal(unmatchedVenueActivity.venue.id, null);
  assert.equal(unmatchedVenueActivity.venue.name, 'Secret Hidden Court');
  assert.deepEqual(unmatchedVenueActivity.venue.coordinates, { lat: -32.1000, lng: 115.9000 });
  assert.equal(unmatchedVenueActivity.venue.geohash, 'qd66z9999');

  // 4. Unmatched Organizer
  const unmatchedOrgActivity = reconcileListingWithCatalog({
    id: 'stirling_4',
    venue: {
      id: 'venue_raw_4',
      name: 'Rosalie Park',
      coordinates: { lat: -31.9540, lng: 115.8220 },
      geohash: 'qd66h2xyz'
    },
    organizer: {
      id: 'org_brand_new_club',
      name: 'Brand New Club'
    }
  }, catalog, 'activity');

  assert.equal(unmatchedOrgActivity.needs_review, true);
  assert.equal(unmatchedOrgActivity.review_reason, 'unmatched_organizer');
  assert.equal(unmatchedOrgActivity.organizer.id, 'org_brand_new_club');

  // 5. Standalone Organizer not in catalog -> crawler_created
  const newOrg = reconcileListingWithCatalog({
    id: 'org_brand_new_club',
    name: 'Brand New Club',
    coordinates: { lat: -31.95, lng: 115.86 }
  }, catalog, 'organizer');

  assert.equal(newOrg.needs_review, true);
  assert.equal(newOrg.review_reason, 'crawler_created');
});

test('Entity Matcher (ADR 0020): stripVenueSubSpace strips room/floor/studio qualifiers while preserving real facility names', () => {
  assert.equal(stripVenueSubSpace('ATI Martial Arts Joondalup - Floor 1'), 'ATI Martial Arts Joondalup');
  assert.equal(stripVenueSubSpace('ATI Joondalup Floor 1'), 'ATI Joondalup');
  assert.equal(stripVenueSubSpace('ATI Martial Arts Joondalup (Floor 2)'), 'ATI Martial Arts Joondalup');
  assert.equal(stripVenueSubSpace('Room B1, Kalamunda Christian School'), 'Kalamunda Christian School');
  assert.equal(stripVenueSubSpace('Room 1 and playground at Kalamunda Christian School'), 'Kalamunda Christian School');
  assert.equal(stripVenueSubSpace('HBF Arena - Court 3'), 'HBF Arena');
  assert.equal(stripVenueSubSpace('Scarborough Sportsmans Club - Main Hall'), 'Scarborough Sportsmans Club');

  // Must preserve legitimate facility names
  assert.equal(stripVenueSubSpace('Kalamunda Community Hall'), 'Kalamunda Community Hall');
  assert.equal(stripVenueSubSpace('Stirling Leisure Centres - Terry Tyzack Aquatic Centre'), 'Stirling Leisure Centres - Terry Tyzack Aquatic Centre');
  assert.equal(stripVenueSubSpace('Floor 1'), 'Floor 1');

  const catalogWithAti = [
    ...VENUES_CATALOG,
    {
      id: 'venue_ati_martial_arts_joondalup_qd67h2',
      name: 'ATI Martial Arts Joondalup',
      coordinates: { lat: -31.7429, lng: 115.7617 },
      geohash: 'qd67h2abc',
      google_place_id: 'ChIJAtiJoondalup'
    }
  ];

  const byName = matchVenueByNameOnly('ATI Martial Arts Joondalup - Floor 1', catalogWithAti);
  assert.equal(byName.status, 'matched');
  assert.equal(byName.candidate.id, 'venue_ati_martial_arts_joondalup_qd67h2');

  const withCoords = matchVenueCandidate(
    { name: 'ATI Martial Arts Joondalup - Floor 1', coordinates: { lat: -31.7430, lng: 115.7618 } },
    catalogWithAti
  );
  assert.equal(withCoords.status, 'matched');
  assert.equal(withCoords.candidate.id, 'venue_ati_martial_arts_joondalup_qd67h2');

  // Disambiguates multi-branch venues sharing the same brand name using candidate.address
  const multiBranchCatalog = [
    {
      id: 'venue_ati_martial_arts_qd676j',
      name: 'ATI Martial Arts',
      address: '2/10 Mercer Ln, Joondalup WA 6027, Australia',
      coordinates: { lat: -31.7429, lng: 115.7617 },
      geohash: 'qd676jabc'
    },
    {
      id: 'venue_ati_martial_arts_qd664e',
      name: 'ATI Martial Arts',
      address: '5/20 Graylands Rd, Claremont WA 6010, Australia',
      coordinates: { lat: -31.9756, lng: 115.7828 },
      geohash: 'qd664eabc'
    }
  ];
  const joondalupBranch = matchVenueByNameOnly('ATI Martial Arts Joondalup - Floor 1', multiBranchCatalog);
  assert.equal(joondalupBranch.status, 'matched');
  assert.equal(joondalupBranch.candidate.id, 'venue_ati_martial_arts_qd676j');

  const claremontBranch = matchVenueByNameOnly('ATI Martial Arts Claremont', multiBranchCatalog);
  assert.equal(claremontBranch.status, 'matched');
  assert.equal(claremontBranch.candidate.id, 'venue_ati_martial_arts_qd664e');
});

test('Entity Matcher: guards generic venue names, resolves ties safely, and matches by street address', () => {
  assert.equal(isGenericVenueName('Community Centre'), true);
  assert.equal(isGenericVenueName('Town Hall'), true);
  assert.equal(isGenericVenueName('Recreation Centre'), true);
  assert.equal(isGenericVenueName('Perth Venue'), true);
  assert.equal(isGenericVenueName('Atwell Community Centre'), false);
  assert.equal(isGenericVenueName('Loftus Community Centre'), false);

  const communityCatalog = [
    {
      id: 'venue_atwell_community_centre',
      name: 'Atwell Community Centre',
      address: '9 Lombe Gardens, Atwell WA 6164, Australia',
      coordinates: { lat: -32.1422, lng: 115.8622 },
      geohash: 'qd63m4abc'
    },
    {
      id: 'venue_loftus_community_centre',
      name: 'Loftus Community Centre',
      address: '99 Loftus Street, Leederville WA 6007, Australia',
      coordinates: { lat: -31.9383, lng: 115.8442 },
      geohash: 'qd66d4abc'
    }
  ];

  // Generic "Community Centre" must never falsely match Atwell Community Centre
  const genericMatch = matchVenueByNameOnly('Community Centre', communityCatalog);
  assert.equal(genericMatch.status, 'unmatched');
  assert.equal(genericMatch.candidate, null);

  // filterCandidate selects the geographically consistent candidate even when another exists elsewhere
  const filteredMatch = matchVenueByNameOnly('Community Centre', communityCatalog, {
    filterCandidate: (v) => v.id === 'venue_loftus_community_centre'
  });
  assert.equal(filteredMatch.status, 'unmatched');

  const multiClubCatalog = [
    { id: 'venue_a', name: 'Perth North Squash Club', coordinates: { lat: -31.80, lng: 115.80 } },
    { id: 'venue_b', name: 'Perth South Squash Club', coordinates: { lat: -32.10, lng: 115.85 } }
  ];
  const geoFiltered = matchVenueByNameOnly('Squash Club', multiClubCatalog, {
    filterCandidate: (v) => v.coordinates.lat > -31.90
  });
  assert.equal(geoFiltered.status, 'uncertain');
  assert.equal(geoFiltered.candidate.id, 'venue_a');

  // Tied partial scores return unmatched instead of picking arbitrarily
  const tiedMatch = matchVenueByNameOnly('Squash Club', multiClubCatalog);
  assert.equal(tiedMatch.status, 'unmatched');
  assert.equal(tiedMatch.candidate, null);

  // Street address matching resolves Loftus Community Centre
  const addressMatch = matchVenueByAddress('99 Loftus St, Leederville WA 6007', communityCatalog);
  assert.equal(addressMatch.status, 'matched');
  assert.equal(addressMatch.candidate.id, 'venue_loftus_community_centre');

  // Bare suburb-only string must not match by address
  const bareSuburb = matchVenueByAddress('Atwell WA 6164', communityCatalog);
  assert.equal(bareSuburb.status, 'unmatched');
  assert.equal(bareSuburb.candidate, null);
});
