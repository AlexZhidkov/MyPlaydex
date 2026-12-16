import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  renderActivityCard,
  renderOrganizerCard,
  renderVenueCard,
  renderTabSwitcher,
  renderEmptyState,
  renderLocationGate,
  renderFilterView,
  renderActiveDateFilterChip,
  CANONICAL_CATEGORIES_META,
  CANONICAL_SPORTS,
  createOutboundDirectionsUrl,
  formatScheduleText,
  createSuggestActivityMailtoUrl,
  createSuggestEditMailtoUrl,
  sanitizeHttpUrl
} from '../public/js/discovery-ui.js';

test('Seam 3: createOutboundDirectionsUrl generates valid Google Maps query URL per ADR 0002', () => {
  const venue = {
    name: 'Loftus Recreation Centre',
    address: 'Corner Vincent and Loftus Streets, Leederville WA 6007',
    coordinates: { lat: -31.9366, lng: 115.8431 }
  };

  const url = createOutboundDirectionsUrl(venue);
  assert.ok(url.startsWith('https://www.google.com/maps/search/?api=1&query='));
  assert.ok(url.includes('Loftus') || url.includes('-31.9366'));

  const placeUrl = createOutboundDirectionsUrl({
    ...venue,
    google_place_id: 'ChIJ_loftus_123'
  });
  assert.equal(
    placeUrl,
    'https://www.google.com/maps/search/?api=1&query=Loftus%20Recreation%20Centre&query_place_id=ChIJ_loftus_123'
  );

  const nullPlaceUrl = createOutboundDirectionsUrl({
    ...venue,
    google_place_id: null
  });
  assert.equal(nullPlaceUrl, url);
});

test('Seam 3: formatScheduleText formats weekly, one-off, and ISO timestamp dates in Australian format (en-AU)', () => {
  const fridayRef = new Date('2026-11-13T00:00:00+08:00'); // Friday, 13 Nov 2026

  const weeklySunday = {
    start_time: '07:30',
    end_time: '11:30',
    recurrence: 'weekly',
    day_of_week: 0
  };
  const weeklySundayText = formatScheduleText(weeklySunday, fridayRef);
  assert.equal(weeklySundayText, 'Sunday, 15/11/2026 • 07:30 – 11:30');
  assert.ok(!weeklySundayText.includes('Weekly on Sundays'));

  const weeklyMonday = {
    start_date: '2026-11-09',
    start_time: '18:30',
    end_time: '20:00',
    recurrence: 'weekly',
    day_of_week: 1
  };
  const weeklyMondayText = formatScheduleText(weeklyMonday, fridayRef);
  assert.equal(weeklyMondayText, 'Monday, 16/11/2026 • 18:30 – 20:00');

  const weeklyNoDay = {
    recurrence: 'weekly'
  };
  assert.equal(formatScheduleText(weeklyNoDay, fridayRef), 'Weekly');

  const oneOff = {
    start_date: '2026-12-05',
    start_time: '09:00',
    end_time: '11:00',
    recurrence: 'none',
    day_of_week: 6
  };
  const oneOffText = formatScheduleText(oneOff);
  const expectedAuDate = new Date(2026, 11, 5).toLocaleDateString('en-AU');
  assert.ok(oneOffText.includes(expectedAuDate), `Expected "${oneOffText}" to include Australian date "${expectedAuDate}"`);
  assert.equal(oneOffText, 'Saturday, 05/12/2026 • 09:00 – 11:00');

  assert.equal(formatScheduleText({ start_date: '2026-11-18', recurrence: 'none' }), 'Wednesday, 18/11/2026');
  assert.equal(
    formatScheduleText({ start_date: '2026-11-18', start_time: '09:30', end_time: '11:30', recurrence: 'none' }),
    'Wednesday, 18/11/2026 • 09:30 – 11:30'
  );

  const isoSchedule = {
    start_time: '2026-11-08T12:12:05.553Z',
    end_time: '2026-11-08T12:12:05.553Z',
    recurrence: null
  };
  const isoText = formatScheduleText(isoSchedule);
  assert.equal(isoText, 'Sunday, 08/11/2026 • 20:12');
  assert.ok(!isoText.includes('2026-11-08T12:12:05.553Z'), 'Should not render raw UTC ISO timestamp');
});

test('Seam 3: Non-recurring activities with Date or Timestamp representations display identically to canonical schedule strings in Australia/Perth', () => {
  const canonical = formatScheduleText({
    start_date: '2026-11-18',
    start_time: '09:30',
    end_time: '11:30',
    recurrence: 'none'
  });

  const withDates = formatScheduleText({
    start_time: new Date('2026-11-18T01:30:00.000Z'),
    end_time: new Date('2026-11-18T03:30:00.000Z'),
    recurrence: 'none'
  });

  const withFirestoreTimestamps = formatScheduleText({
    start_time: { seconds: Math.floor(Date.parse('2026-11-18T01:30:00.000Z') / 1000), nanoseconds: 0 },
    end_time: { toDate: () => new Date('2026-11-18T03:30:00.000Z') },
    recurrence: 'none'
  });

  assert.equal(canonical, 'Wednesday, 18/11/2026 • 09:30 – 11:30');
  assert.equal(withDates, canonical);
  assert.equal(withFirestoreTimestamps, canonical);

  // Midnight boundary: 2026-11-14T22:30:00Z is Saturday 22:30 in UTC/London, but Sunday 15/11/2026 06:30 in Perth
  const midnightBoundary = formatScheduleText({
    start_time: new Date('2026-11-14T22:30:00.000Z'),
    recurrence: 'none'
  });
  assert.equal(midnightBoundary, 'Sunday, 15/11/2026 • 06:30');
});

test('Seam 3: Cross-timezone runtimes (Sydney, London, New York, UTC) preserve Australia/Perth session display', () => {
  const timezones = ['Australia/Sydney', 'Europe/London', 'America/New_York', 'UTC'];
  const script = `
    import assert from 'node:assert/strict';
    import { formatScheduleText, renderActivityCard } from './public/js/discovery-ui.js';

    const canonical = formatScheduleText({
      start_date: '2026-11-18',
      start_time: '09:30',
      end_time: '11:30',
      recurrence: 'none'
    });
    assert.equal(canonical, 'Wednesday, 18/11/2026 • 09:30 – 11:30');

    const timestampSchedule = {
      start_time: new Date('2026-11-18T01:30:00.000Z'),
      end_time: { toDate: () => new Date('2026-11-18T03:30:00.000Z') },
      recurrence: 'none'
    };
    assert.equal(formatScheduleText(timestampSchedule), canonical);

    const midnightBoundary = formatScheduleText({
      start_time: '2026-11-14T22:30:00.000Z',
      recurrence: 'none'
    });
    assert.equal(midnightBoundary, 'Sunday, 15/11/2026 • 06:30');

    // Weekly activity viewed at 2026-11-13T18:00:00Z (Sat 14 Nov 02:00 AWST, but Fri 13 Nov in London/NY)
    const weeklySaturday = formatScheduleText({
      start_time: '09:00',
      recurrence: 'weekly',
      day_of_week: 6
    }, new Date('2026-11-13T18:00:00.000Z'));
    assert.equal(weeklySaturday, 'Saturday, 14/11/2026 • 09:00');

    const cardHtml = renderActivityCard({
      id: 'act_tz_1',
      title: 'Perth Morning Tennis',
      subcategory: 'tennis',
      schedule: timestampSchedule,
      venue: { name: 'Perth Tennis Centre', coordinates: { lat: -31.95, lng: 115.86 } },
      source_url: 'https://example.com/tennis'
    });
    assert.ok(cardHtml.includes('Wednesday, 18/11/2026 • 09:30 – 11:30'));
  `;

  for (const tz of timezones) {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      stdio: 'pipe'
    });
  }
});


test('Seam 3: renderActivityCard outputs 4-tier semantic card structure with all required badges and outbound links', () => {
  const activity = {
    id: 'act_test_1',
    title: 'Casual Beach Volleyball',
    subcategory: 'volleyball',
    distanceKm: 2.45,
    cost: { is_free: true, display_price: 'Free' },
    venue: {
      name: 'Scarborough Beach Amphitheatre',
      address: 'The Esplanade, Scarborough',
      coordinates: { lat: -31.8942, lng: 115.7571 }
    },
    organizer: {
      name: 'Scarborough Beach Sports Club'
    },
    schedule: {
      start_date: '2026-11-14',
      start_time: '08:30',
      recurrence: 'weekly',
      day_of_week: 6
    },
    source_url: 'https://example.com/volleyball-scarborough'
  };

  const html = renderActivityCard(activity);

  // Tier 1: subcategory tag + cost badge + distance badge
  assert.ok(html.includes('volleyball'), 'Should include sport subcategory');
  assert.ok(html.includes('Free'), 'Should include cost badge');
  assert.ok(html.includes('2.5 km') || html.includes('2.45 km'), 'Should include distance badge');

  // Tier 2: title + schedule
  assert.ok(html.includes('Casual Beach Volleyball'), 'Should include title');
  assert.ok(html.includes('08:30'), 'Should include schedule time');

  // Tier 3: Venue name linking to Google Maps + Organizer name (no separate directions-link)
  assert.ok(html.includes('Scarborough Beach Amphitheatre'), 'Should include venue name');
  assert.ok(html.includes('class="venue-name"'), 'Should include venue-name link');
  assert.ok(html.includes('href="https://www.google.com/maps/search/?api=1'), 'Venue name must link to outbound Google Maps');
  assert.ok(html.includes('data-directions-url="https://www.google.com/maps/search/?api=1'), 'card-venue-row must have data-directions-url');
  assert.ok(!html.includes('directions-link'), 'directions-link button must be removed');
  assert.ok(!html.includes('Directions ↗'), 'Directions ↗ text must be removed');
  assert.ok(html.includes('Scarborough Beach Sports Club'), 'Should include organizer name');

  // Whole-card click navigation & button removal
  assert.ok(html.includes('data-url="https://example.com/volleyball-scarborough"'), 'Card must have data-url for whole-card click navigation');
  assert.ok(html.includes('tabindex="0"'), 'Card must have tabindex="0" for keyboard focus');
  assert.ok(!html.includes('View Club / Details'), 'View Club / Details button must be removed');
  assert.ok(!html.includes('btn-referral'), 'btn-referral class must be removed');
  assert.ok(html.includes('target="_blank"'), 'Outbound links must open in external tab');
  assert.ok(html.includes('rel="noopener'), 'Must have security rel for external tab');
});

test('Seam 3: renderEmptyState renders 1-tap recovery buttons', () => {
  const html = renderEmptyState({ radiusKm: 10, hasFilters: true });

  assert.ok(html.includes('Expand radius to 25 km'), 'Must render Expand radius recovery button');
  assert.ok(html.includes('Clear filters'), 'Must render Clear filters recovery button');
  assert.ok(html.includes('data-action="expand-radius"'), 'Must have action hook for expand radius');
  assert.ok(html.includes('data-action="clear-filters"'), 'Must have action hook for clear filters');
});

test('Seam 3: renderLocationGate renders GPS trigger and search input', () => {
  const html = renderLocationGate();

  assert.ok(html.includes('📍 Use My Current Location'), 'Must include GPS trigger button');
  assert.ok(html.includes('data-action="use-gps"'), 'Must have data-action for GPS');
  assert.ok(html.includes('id="suburb-search-input"') || html.includes('name="suburb-search"'), 'Must have suburb search input');
});

test('Seam A: CANONICAL_SPORTS defines all 17 sports and renderFilterView renders interactive chips and controls', () => {
  assert.equal(CANONICAL_SPORTS.length, 17, 'Must define exactly 17 canonical sport subcategories');
  const expectedSlugs = [
    'soccer', 'volleyball', 'basketball', 'afl', 'tennis',
    'pickleball', 'running', 'social-fitness', 'walking', 'cricket',
    'martial-arts', 'swimming', 'water-sports', 'cycling', 'netball', 'golf', 'other'
  ];
  for (const slug of expectedSlugs) {
    assert.ok(CANONICAL_SPORTS.some(s => s.slug === slug), `Missing canonical sport: ${slug}`);
  }

  // Render with soccer and pickleball selected
  const html = renderFilterView(['soccer', 'pickleball']);

  // All 11 sport chips present
  for (const slug of expectedSlugs) {
    assert.ok(html.includes(`data-sport="${slug}"`), `Must contain chip for ${slug}`);
  }

  // Verify active state for selected sports
  assert.ok(html.includes('data-sport="soccer"') && html.includes('aria-checked="true"'));
  assert.ok(html.includes('data-sport="pickleball"') && html.includes('aria-checked="true"'));

  // Action buttons
  assert.ok(html.includes('data-action="apply-filters"'), 'Must have Apply Filters action');
  assert.ok(html.includes('data-action="clear-filters"') || html.includes('data-action="clear-all"'), 'Must have Clear All action');
  assert.ok(html.includes('data-action="close-filters"'), 'Must have Close action');
});

test('Seam 1: createSuggestActivityMailtoUrl and createSuggestEditMailtoUrl generate pre-populated mailto drafts', () => {
  // Test suggest activity URL
  const suggestUrl = createSuggestActivityMailtoUrl();
  assert.ok(suggestUrl.startsWith('mailto:azhidkov@gmail.com?'), 'Must target azhidkov@gmail.com');
  assert.ok(suggestUrl.includes('subject='), 'Must include subject parameter');
  assert.ok(suggestUrl.includes('body='), 'Must include body parameter');
  const decodedSuggest = decodeURIComponent(suggestUrl);
  assert.ok(decodedSuggest.includes('Suggest an Activity'), 'Subject must mention Suggest an Activity');
  assert.ok(decodedSuggest.includes('Club / Organizer Name:'), 'Body must prompt for club name');
  assert.ok(decodedSuggest.includes('Sport / Activity:'), 'Body must prompt for sport');
  assert.ok(decodedSuggest.includes('Venue Name & Address / Suburb:'), 'Body must prompt for venue');

  // Test suggest edit URL with activity context
  const activity = {
    id: 'act_tennis_101',
    title: 'Social Doubles Tennis',
    subcategory: 'tennis',
    source_url: 'https://example.com/tennis-club',
    venue: {
      name: 'Robertson Park Tennis Centre',
      address: '176 Fitzgerald St, Perth WA 6000'
    },
    organizer: {
      name: 'Tennis WA'
    },
    schedule: {
      start_date: '2026-11-20',
      start_time: '18:00',
      end_time: '20:00',
      recurrence: 'weekly',
      day_of_week: 5
    }
  };

  const editUrl = createSuggestEditMailtoUrl(activity);
  assert.ok(editUrl.startsWith('mailto:azhidkov@gmail.com?'), 'Must target azhidkov@gmail.com');
  const decodedEdit = decodeURIComponent(editUrl);
  assert.ok(decodedEdit.includes('act_tennis_101'), 'Must include Activity ID');
  assert.ok(decodedEdit.includes('Social Doubles Tennis'), 'Must include Activity Title');
  assert.ok(decodedEdit.includes('tennis'), 'Must include sport subcategory');
  assert.ok(decodedEdit.includes('Tennis WA'), 'Must include organizer name');
  assert.ok(decodedEdit.includes('Robertson Park Tennis Centre'), 'Must include venue name');
  assert.ok(decodedEdit.includes('176 Fitzgerald St'), 'Must include venue address');
  assert.ok(decodedEdit.includes('https://example.com/tennis-club'), 'Must include source URL');

  // Verify renderActivityCard includes the "Suggest an edit" link
  const cardHtml = renderActivityCard(activity);
  assert.ok(cardHtml.includes('Suggest an edit'), 'Activity card must include "Suggest an edit" link');
  assert.ok(cardHtml.includes('mailto:azhidkov@gmail.com'), 'Card edit link must target mailto:azhidkov@gmail.com');
  assert.ok(cardHtml.includes('suggest-edit-link'), 'Card edit link must have suggest-edit-link class');
});

test('Seam 2: renderActivityCard and createSuggestEditMailtoUrl handle Unverified Listings and non-clickable styles', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');

  const unverifiedActivity = {
    id: 'act_unverified_1',
    title: 'Subiaco Social Basketball',
    subcategory: 'basketball',
    distanceKm: 3.2,
    cost: { is_free: false, display_price: '$10' },
    verified: false,
    source_url: null,
    raw_source_url: 'https://dead-link.example.com/subiaco-hoops',
    venue: {
      id: 'venue_lords_recreation_centre_qd66fd',
      name: 'Lords Recreation Centre',
      coordinates: { lat: -31.9445, lng: 115.8241 },
      geohash: 'qd66fd123'
    },
    organizer: {
      name: 'Subiaco Hoops Club'
    },
    schedule: {
      start_date: '2026-11-18',
      start_time: '19:00',
      recurrence: 'weekly',
      day_of_week: 3
    }
  };

  const html = renderActivityCard(unverifiedActivity);

  // 1. Unverified card applies .activity-card-unverified and omits data-url and tabindex="0"
  assert.ok(html.includes('activity-card-unverified'), 'Unverified card must have activity-card-unverified class');
  assert.ok(!html.includes('data-url='), 'Unverified card must omit data-url attribute');
  assert.ok(!html.includes('tabindex="0"'), 'Unverified card must omit tabindex="0"');

  // 2. Renders Unverified badge in Tier 1 alongside sport, cost, and distance badges
  assert.ok(html.includes('badge-unverified'), 'Tier 1 must include badge-unverified');
  assert.ok(html.includes('Unverified'), 'Tier 1 must render Unverified badge text');
  assert.ok(html.includes('basketball'), 'Tier 1 must still include sport badge');
  assert.ok(html.includes('$10'), 'Tier 1 must still include cost badge');
  assert.ok(html.includes('3.2 km'), 'Tier 1 must still include distance badge');
  assert.ok(!html.includes('km away'), 'Distance badge must omit "away"');

  // 3. Venue Google Maps outbound row and Suggest an edit link remain intact
  assert.ok(html.includes('card-venue-row'), 'Unverified card must keep card-venue-row');
  assert.ok(html.includes('data-directions-url="https://www.google.com/maps/search/?api=1'), 'Unverified card must keep Google Maps directions URL');
  assert.ok(html.includes('Suggest an edit'), 'Unverified card must keep Suggest an edit link');

  // 4. Suggest an edit mailto includes raw_source_url when source_url is null
  const editMailto = createSuggestEditMailtoUrl(unverifiedActivity);
  const decodedEdit = decodeURIComponent(editMailto);
  assert.ok(
    decodedEdit.includes('https://dead-link.example.com/subiaco-hoops'),
    'Edit mailto must include raw_source_url so curators can inspect/repair it'
  );

  // 5. Verified card does NOT include Unverified badge or activity-card-unverified
  const verifiedHtml = renderActivityCard({
    ...unverifiedActivity,
    id: 'act_verified_1',
    verified: true,
    source_url: 'https://valid.example.com/subiaco-hoops'
  });
  assert.ok(!verifiedHtml.includes('activity-card-unverified'), 'Verified card must not have activity-card-unverified');
  assert.ok(!verifiedHtml.includes('badge-unverified'), 'Verified card must not render Unverified badge');
  assert.ok(verifiedHtml.includes('data-url="https://valid.example.com/subiaco-hoops"'), 'Verified card must have data-url');
  assert.ok(verifiedHtml.includes('tabindex="0"'), 'Verified card must have tabindex="0"');

  // 6. styles.css defines non-clickable styling for .activity-card-unverified
  const css = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  assert.match(css, /\.activity-card-unverified\s*\{[^}]*cursor:\s*default/s, 'styles.css must set cursor: default on .activity-card-unverified');
  assert.match(css, /\.activity-card-unverified:hover\s*\{[^}]*transform:\s*none/s, 'styles.css must disable hover lift on .activity-card-unverified:hover');
});

test('Seam 2 (Issue #13): renderOrganizerCard outputs 4-tier layout for verified and unverified Organizer Listings', () => {
  const verifiedOrg = {
    id: 'org_perth_volleyball',
    name: 'Perth Coastal Volleyball Club',
    description: 'Community social volleyball and junior coaching sessions.',
    address: '123 Marine Parade, Cottesloe WA 6011',
    coordinates: { lat: -31.9934, lng: 115.7578 },
    subcategories: ['volleyball', 'social-fitness'],
    cost_description: 'KidSport eligible',
    contact: {
      phone: '08 9123 4567',
      email: 'info@perthcoastalvb.org.au'
    },
    source_url: 'https://perthcoastalvb.org.au',
    verified: true,
    distanceKm: 1.84
  };

  const verifiedHtml = renderOrganizerCard(verifiedOrg);

  // Tier 1: multi-sport badges, KidSport/cost badge, distance badge, no Unverified badge
  assert.ok(verifiedHtml.includes('organizer-card'), 'Should have organizer-card class');
  assert.ok(verifiedHtml.includes('volleyball'), 'Should render first subcategory');
  assert.ok(verifiedHtml.includes('social-fitness'), 'Should render second subcategory');
  assert.ok(verifiedHtml.includes('KidSport eligible'), 'Should render KidSport/cost badge');
  assert.ok(verifiedHtml.includes('1.8 km'), 'Should render rounded distance badge');
  assert.ok(!verifiedHtml.includes('badge-unverified'), 'Verified organizer should not render Unverified badge');

  // Tier 2: name, description, phone/email contact summary
  assert.ok(verifiedHtml.includes('Perth Coastal Volleyball Club'), 'Should include organizer name');
  assert.ok(verifiedHtml.includes('Community social volleyball'), 'Should include description');
  assert.ok(verifiedHtml.includes('08 9123 4567'), 'Should include public phone contact');
  assert.ok(verifiedHtml.includes('info@perthcoastalvb.org.au'), 'Should include public email contact');

  // Tier 3: address row with outbound Google Maps link
  assert.ok(verifiedHtml.includes('card-venue-row'), 'Should include address row');
  assert.ok(verifiedHtml.includes('123 Marine Parade, Cottesloe WA 6011'), 'Should display organizer address');
  assert.ok(verifiedHtml.includes('href="https://www.google.com/maps/search/?api=1'), 'Should link to Google Maps');

  // Tier 4: Suggest an edit mailto link
  assert.ok(verifiedHtml.includes('Suggest an edit'), 'Should include Suggest an edit link');
  assert.ok(verifiedHtml.includes('mailto:azhidkov@gmail.com'), 'Edit link must use mailto');
  assert.ok(decodeURIComponent(verifiedHtml).includes('org_perth_volleyball'), 'Edit mailto must include organizer id');

  // Whole-card click enabled for verified organizer
  assert.ok(verifiedHtml.includes('data-url="https://perthcoastalvb.org.au"'), 'Verified organizer card must expose data-url');
  assert.ok(verifiedHtml.includes('tabindex="0"'), 'Verified organizer card must be keyboard focusable');

  // Unverified organizer degrades whole-card click and shows Unverified badge
  const unverifiedOrg = {
    ...verifiedOrg,
    id: 'org_unverified',
    source_url: null,
    raw_source_url: 'https://broken.example.com/club',
    verified: false
  };
  const unverifiedHtml = renderOrganizerCard(unverifiedOrg);
  assert.ok(unverifiedHtml.includes('activity-card-unverified'), 'Unverified organizer must include activity-card-unverified');
  assert.ok(unverifiedHtml.includes('badge-unverified'), 'Unverified organizer must render Unverified badge');
  assert.ok(!unverifiedHtml.includes('data-url='), 'Unverified organizer must omit data-url');
  assert.ok(!unverifiedHtml.includes('tabindex="0"'), 'Unverified organizer must omit tabindex="0"');
  assert.ok(unverifiedHtml.includes('data-directions-url='), 'Unverified organizer still keeps Google Maps link');
  assert.ok(unverifiedHtml.includes('Suggest an edit'), 'Unverified organizer still keeps Suggest an edit link');
});

test('Seam 2 (Issue #13): renderVenueCard outputs 4-tier layout with verified URL or Google Maps fallback and Unverified badge on failed URL', () => {
  const verifiedVenue = {
    id: 'venue_lofts_qd66fd',
    name: 'Loftus Recreation Centre',
    address: '99 Loftus St, Leederville WA 6007',
    description: 'Indoor court centre for volleyball and basketball.',
    hours: 'Mon-Sun 06:00 - 22:00',
    coordinates: { lat: -31.9366, lng: 115.8431 },
    subcategories: ['volleyball', 'basketball'],
    source_url: 'https://loftusrecreationcentre.com.au',
    verified: true,
    distanceKm: 2.3
  };

  const verifiedHtml = renderVenueCard(verifiedVenue);
  assert.ok(verifiedHtml.includes('venue-card'), 'Should have venue-card class');
  assert.ok(verifiedHtml.includes('volleyball') && verifiedHtml.includes('basketball'), 'Should render sport badges');
  assert.ok(!verifiedHtml.includes('badge-unverified'), 'Verified venue should not render Unverified badge');
  assert.ok(verifiedHtml.includes('2.3 km'), 'Should render distance badge');
  assert.ok(verifiedHtml.includes('Loftus Recreation Centre'), 'Should render venue name');
  assert.ok(verifiedHtml.includes('99 Loftus St, Leederville WA 6007'), 'Should render formatted street address');
  assert.ok(verifiedHtml.includes('Indoor court centre'), 'Should render description');
  assert.ok(verifiedHtml.includes('Mon-Sun 06:00 - 22:00'), 'Should render hours summary');
  assert.ok(verifiedHtml.includes('data-directions-url="https://www.google.com/maps/search/?api=1'), 'Tier 3 should include Google Maps link');
  assert.ok(!verifiedHtml.includes('class="card-address"'), 'Venue card must not repeat street address in Tier 2 (deduplicated to Tier 3 maps link)');
  assert.ok(verifiedHtml.includes('Suggest an edit'), 'Tier 4 should include Suggest an edit link');
  assert.ok(verifiedHtml.includes('data-url="https://loftusrecreationcentre.com.au"'), 'Whole-card click opens verified URL');
  assert.ok(verifiedHtml.includes('tabindex="0"'), 'Venue card should be focusable');

  // Venue with failed external URL shows Unverified badge and falls back whole-card click to Google Maps directions
  const failedUrlVenue = {
    ...verifiedVenue,
    id: 'venue_failed_qd66fd',
    source_url: null,
    raw_source_url: 'https://dead-venue.example.com',
    verified: false
  };
  const failedHtml = renderVenueCard(failedUrlVenue);
  assert.ok(failedHtml.includes('badge-unverified'), 'Failed external URL venue must render Unverified badge');
  assert.ok(
    failedHtml.includes('data-url="https://www.google.com/maps/search/?api=1'),
    'Failed external URL venue whole-card click must fall back to Google Maps directions'
  );
  assert.ok(failedHtml.includes('tabindex="0"'), 'Venue card remains focusable with Google Maps fallback');
});

test('Seam 2 (Issue #13): renderTabSwitcher and renderEmptyState adapt copy per active tab while keeping recovery buttons', () => {
  const tabsHtml = renderTabSwitcher('organizers');
  assert.ok(tabsHtml.includes('role="tablist"'), 'Tab switcher must have role="tablist"');
  assert.ok(tabsHtml.includes('data-tab="activities"') && tabsHtml.includes('Activities'));
  assert.ok(tabsHtml.includes('data-tab="organizers"') && tabsHtml.includes('Organizers'));
  assert.ok(tabsHtml.includes('data-tab="venues"') && tabsHtml.includes('Venues'));
  assert.ok(tabsHtml.includes('id="tab-organizers"') && tabsHtml.includes('aria-selected="true"'));

  const emptyActivities = renderEmptyState({ radiusKm: 10, tab: 'activities' });
  assert.ok(emptyActivities.includes('No activities found nearby'));
  assert.ok(emptyActivities.includes('data-action="expand-radius"'));
  assert.ok(emptyActivities.includes('data-action="clear-filters"'));

  const emptyOrganizers = renderEmptyState({ radiusKm: 10, tab: 'organizers' });
  assert.ok(emptyOrganizers.includes('No organizers found nearby'));
  assert.ok(emptyOrganizers.includes('data-action="expand-radius"'));
  assert.ok(emptyOrganizers.includes('data-action="clear-filters"'));

  const emptyVenues = renderEmptyState({ radiusKm: 'all', tab: 'venues' });
  assert.ok(emptyVenues.includes('No venues found nearby'));
  assert.ok(!emptyVenues.includes('data-action="expand-radius"'), 'Expand button hidden when radius is all');
  assert.ok(emptyVenues.includes('data-action="clear-filters"'));
});

test('Seam 1 (Issue #16): Activity, Organizer, and Venue cards use query_place_id and omit Unverified badge on Google Places listings without websites', () => {
  const activityHtml = renderActivityCard({
    id: 'act_place_1',
    title: 'Social Basketball',
    subcategories: ['basketball'],
    schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '18:30', end_time: '20:00' },
    cost: { is_free: false, display_price: '$10' },
    source_url: 'https://example.com/bball',
    verified: true,
    venue: {
      name: 'Bendat Basketball Centre',
      address: '201 Underwood Ave, Floreat WA 6014',
      coordinates: { lat: -31.944, lng: 115.798 },
      google_place_id: 'ChIJ_bendat_789'
    }
  });
  assert.ok(
    activityHtml.includes('data-directions-url="https://www.google.com/maps/search/?api=1&amp;query=Bendat%20Basketball%20Centre&amp;query_place_id=ChIJ_bendat_789"'),
    'Activity card venue row must include query_place_id'
  );

  const placesOrganizerHtml = renderOrganizerCard({
    id: 'org_places_1',
    name: 'Subiaco Tennis Club',
    address: '200 Bagot Rd, Subiaco WA 6008',
    coordinates: { lat: -31.947, lng: 115.822 },
    subcategories: ['tennis'],
    google_place_id: 'ChIJ_subi_tennis',
    source_url: null,
    raw_source_url: null,
    verified: false
  });
  const expectedOrgMapsUrl = 'https://www.google.com/maps/search/?api=1&amp;query=Subiaco%20Tennis%20Club&amp;query_place_id=ChIJ_subi_tennis';
  assert.ok(!placesOrganizerHtml.includes('badge-unverified'), 'Google Places organizer without website must not display Unverified badge');
  assert.ok(!placesOrganizerHtml.includes('activity-card-unverified'), 'Google Places organizer without website must remain clickable');
  assert.ok(placesOrganizerHtml.includes(`data-url="${expectedOrgMapsUrl}"`), 'Google Places organizer whole-card click must open Google Maps Place URL');
  assert.ok(placesOrganizerHtml.includes('tabindex="0"'), 'Google Places organizer card must be focusable');
  assert.ok(placesOrganizerHtml.includes(`data-directions-url="${expectedOrgMapsUrl}"`), 'Google Places organizer maps row must use query_place_id');

  const placesVenueHtml = renderVenueCard({
    id: 'venue_places_1',
    name: 'Beatty Park Leisure Centre',
    address: '220 Vincent St, North Perth WA 6006',
    coordinates: { lat: -31.938, lng: 115.851 },
    subcategories: ['swimming'],
    category: 'recreation',
    google_place_id: 'ChIJ_beatty_park',
    source_url: null,
    raw_source_url: null,
    verified: false
  });
  const expectedVenueMapsUrl = 'https://www.google.com/maps/search/?api=1&amp;query=Beatty%20Park%20Leisure%20Centre&amp;query_place_id=ChIJ_beatty_park';
  assert.ok(!placesVenueHtml.includes('badge-unverified'), 'Google Places venue without website must not display Unverified badge');
  assert.ok(placesVenueHtml.includes(`data-url="${expectedVenueMapsUrl}"`), 'Google Places venue whole-card click must open Google Maps Place URL');
  assert.ok(placesVenueHtml.includes(`data-directions-url="${expectedVenueMapsUrl}"`), 'Google Places venue maps row must use query_place_id');
});

test('Issue #33: renderFilterView renders all 13 categories and conditionally renders sport subcategories when sports is active', () => {
  const expectedCategories = [
    'sports', 'health', 'arts', 'music', 'community',
    'family', 'food', 'hobbies', 'outdoors', 'business', 'markets', 'social', 'other'
  ];
  assert.equal(CANONICAL_CATEGORIES_META.length, 13, 'Must define all 13 canonical categories');
  for (const slug of expectedCategories) {
    assert.ok(CANONICAL_CATEGORIES_META.some((c) => c.slug === slug), `Missing category: ${slug}`);
  }

  // When 'sports' is NOT selected, sport subcategories section is hidden/not shown
  const musicOnlyHtml = renderFilterView({ categories: ['music'], sports: [] });
  for (const cat of CANONICAL_CATEGORIES_META) {
    assert.ok(musicOnlyHtml.includes(`data-category="${cat.slug}"`), `Must include category chip for ${cat.slug}`);
    assert.ok(musicOnlyHtml.includes(cat.icon), `Must include category icon for ${cat.slug}`);
  }
  assert.ok(musicOnlyHtml.includes('data-category="music"') && musicOnlyHtml.includes('aria-checked="true"'));
  assert.ok(!musicOnlyHtml.includes('data-sport="soccer"'), 'Sport subcategories must not be shown when sports is inactive');

  // When 'sports' IS selected, sport subcategories section is rendered
  const sportsHtml = renderFilterView({ categories: ['sports'], sports: ['soccer'] });
  assert.ok(sportsHtml.includes('data-sport="soccer"'), 'Sport subcategories must be shown when sports is active');
  assert.ok(sportsHtml.includes('data-sport="pickleball"'), 'All sport subcategories must be shown when sports is active');
});

test('Issue #33: non-sporting Listing cards render Category icon and label badge while sports cards render sport subcategory badges', () => {
  const musicCard = renderActivityCard({
    id: 'act_music_1',
    title: 'Perth Jazz Jam',
    category: 'music',
    subcategory: 'music',
    schedule: { recurrence: 'weekly', day_of_week: 4, start_time: '19:30' },
    cost: { is_free: true },
    source_url: 'https://example.com/jazz',
    verified: true,
    venue: { name: 'Ellington Jazz Club' }
  });
  assert.ok(musicCard.includes('badge-category'), 'Non-sporting card must render category badge');
  assert.ok(musicCard.includes('Music'), 'Non-sporting card must render category label');
  assert.ok(musicCard.includes('🎵'), 'Non-sporting card must render category icon');
  assert.ok(!musicCard.includes('badge-sport'), 'Non-sporting card must not render sport badge');

  const artsOrganizerCard = renderOrganizerCard({
    id: 'org_arts_1',
    name: 'Perth Printmakers',
    category: 'arts',
    address: '100 King St, Perth WA 6000',
    coordinates: { lat: -31.95, lng: 115.85 }
  });
  assert.ok(artsOrganizerCard.includes('badge-category'), 'Non-sporting organizer card must render category badge');
  assert.ok(artsOrganizerCard.includes('Arts, Theatre &amp; Comedy'), 'Non-sporting organizer card must render category label');

  const foodVenueCard = renderVenueCard({
    id: 'venue_food_1',
    name: 'Fremantle Markets',
    category: 'food',
    address: 'South Terrace, Fremantle WA 6160',
    coordinates: { lat: -32.05, lng: 115.74 }
  });
  assert.ok(foodVenueCard.includes('badge-category'), 'Non-sporting venue card must render category badge');
  assert.ok(foodVenueCard.includes('Food &amp; Drink'), 'Non-sporting venue card must render category label');

  const sportsCard = renderActivityCard({
    id: 'act_sport_1',
    title: 'Social Futsal',
    category: 'sports',
    subcategory: 'soccer',
    schedule: { recurrence: 'weekly', day_of_week: 2, start_time: '18:30' },
    cost: { is_free: false, display_price: '$10' },
    source_url: 'https://example.com/futsal',
    verified: true,
    venue: { name: 'Loftus Centre' }
  });
  assert.ok(sportsCard.includes('badge-sport'), 'Sports card must render sport subcategory badge');
  assert.ok(sportsCard.includes('soccer'), 'Sports card must render sport subcategory slug');
});

test('Issue #44: renderActivityCard renders Also on secondary links for multi-source Activities and omits row for single-source', () => {
  const multiSourceHtml = renderActivityCard({
    id: 'act_multi_1',
    title: 'Perth Social Basketball',
    category: 'sports',
    subcategory: 'basketball',
    schedule: { recurrence: 'weekly', day_of_week: 3, start_time: '19:00' },
    cost: { is_free: false, display_price: '$12' },
    source_url: 'https://www.eventbrite.com.au/e/social-hoops-1',
    verified: true,
    venue: { name: 'Herb Graham Recreation Centre' },
    sources: [
      {
        source: 'eventbrite',
        source_id: '1',
        source_key: 'eventbrite_1',
        source_url: 'https://www.eventbrite.com.au/e/social-hoops-1',
        verified: true
      },
      {
        source: 'facebook',
        source_id: '200',
        source_key: 'facebook_200',
        source_url: 'https://www.facebook.com/events/200',
        verified: true
      },
      {
        source: 'stirling',
        source_id: '300',
        source_key: 'stirling_300',
        source_url: 'https://www.stirling.wa.gov.au/events/hoops',
        verified: true
      }
    ]
  });

  assert.ok(multiSourceHtml.includes('card-secondary-sources'), 'Multi-source card must render secondary sources row');
  assert.ok(multiSourceHtml.includes('Also on:'), 'Multi-source card must include "Also on:" label');
  assert.ok(
    multiSourceHtml.includes('href="https://www.facebook.com/events/200"'),
    'Secondary row must link to Facebook source_url'
  );
  assert.ok(multiSourceHtml.includes('>Facebook</a>'), 'Secondary row must render human-readable Facebook label');
  assert.ok(
    multiSourceHtml.includes('href="https://www.stirling.wa.gov.au/events/hoops"'),
    'Secondary row must link to City of Stirling source_url'
  );
  assert.ok(
    multiSourceHtml.includes('>City of Stirling</a>'),
    'Secondary row must render human-readable City of Stirling label'
  );
  assert.ok(
    !multiSourceHtml.includes('>Eventbrite</a>'),
    'Primary source_url must be excluded from secondary links row'
  );
  assert.match(
    multiSourceHtml,
    /<a[^>]*class="secondary-source-link"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/,
    'Secondary links must open in a new tab with noopener noreferrer'
  );

  const singleSourceHtml = renderActivityCard({
    id: 'act_single_1',
    title: 'Solo Tennis',
    category: 'sports',
    subcategory: 'tennis',
    schedule: { recurrence: 'weekly', day_of_week: 1, start_time: '18:00' },
    cost: { is_free: true },
    source_url: 'https://www.eventbrite.com.au/e/solo-tennis-1',
    verified: true,
    venue: { name: 'Robertson Park' },
    sources: [
      {
        source: 'eventbrite',
        source_id: '1',
        source_key: 'eventbrite_1',
        source_url: 'https://www.eventbrite.com.au/e/solo-tennis-1',
        verified: true
      }
    ]
  });

  assert.ok(!singleSourceHtml.includes('card-secondary-sources'), 'Single-source card must not render secondary sources row');
  assert.ok(!singleSourceHtml.includes('Also on:'), 'Single-source card must not render "Also on:" text');
});

test('Issue #44: renderActivityCard excludes unverified and duplicate-URL Source References from secondary row', () => {
  const filteredHtml = renderActivityCard({
    id: 'act_filtered_1',
    title: 'Coastal Volleyball',
    category: 'sports',
    subcategory: 'volleyball',
    schedule: { recurrence: 'weekly', day_of_week: 6, start_time: '09:00' },
    cost: { is_free: true },
    source_url: 'https://www.meetup.com/perth-volley/events/1/',
    verified: true,
    venue: { name: 'Scarborough Beach' },
    sources: [
      {
        source: 'meetup',
        source_id: '1',
        source_key: 'meetup_1',
        source_url: 'https://www.meetup.com/perth-volley/events/1/',
        verified: true
      },
      {
        source: 'eventbrite',
        source_id: '2',
        source_key: 'eventbrite_2',
        source_url: 'https://www.eventbrite.com.au/e/dead-link',
        verified: false
      },
      {
        source: 'facebook',
        source_id: '3',
        source_key: 'facebook_3',
        source_url: 'https://www.meetup.com/perth-volley/events/1/', // duplicate of primary URL
        verified: true
      },
      {
        source: 'vincent',
        source_id: '4',
        source_key: 'vincent_4',
        source_url: 'https://www.vincent.wa.gov.au/events/volley',
        verified: true
      },
      {
        source: 'council',
        source_id: '5',
        source_key: 'council_5',
        source_url: 'https://www.vincent.wa.gov.au/events/volley', // duplicate of another secondary URL
        verified: true
      }
    ]
  });

  assert.ok(filteredHtml.includes('card-secondary-sources'), 'Card with one distinct verified secondary URL must render secondary row');
  assert.ok(filteredHtml.includes('>City of Vincent</a>'), 'Valid distinct secondary source must render');
  assert.ok(!filteredHtml.includes('>Eventbrite</a>'), 'Unverified Source Reference must be excluded');
  assert.ok(!filteredHtml.includes('>Facebook</a>'), 'Source Reference duplicating primary URL must be excluded');
  assert.ok(!filteredHtml.includes('>Council</a>'), 'Duplicate secondary URL must be excluded');

  const onlyUnverifiedSecondaryHtml = renderActivityCard({
    id: 'act_filtered_2',
    title: 'Morning Yoga',
    category: 'health',
    subcategory: 'health',
    schedule: { recurrence: 'weekly', day_of_week: 0, start_time: '08:00' },
    cost: { is_free: true },
    source_url: 'https://www.eventbrite.com.au/e/yoga-1',
    verified: true,
    venue: { name: 'Kings Park' },
    sources: [
      {
        source: 'eventbrite',
        source_id: '1',
        source_key: 'eventbrite_1',
        source_url: 'https://www.eventbrite.com.au/e/yoga-1',
        verified: true
      },
      {
        source: 'facebook',
        source_id: '2',
        source_key: 'facebook_2',
        source_url: null,
        raw_source_url: 'https://www.facebook.com/events/broken',
        verified: false
      }
    ]
  });

  assert.ok(
    !onlyUnverifiedSecondaryHtml.includes('card-secondary-sources'),
    'Card with only unverified secondary sources must not render secondary sources row'
  );
});

test('Seam 3: formatScheduleText rolls past-today weekly sessions to next week in AWST across timezones', () => {
  const wednesdaySchedule = {
    recurrence: 'weekly',
    day_of_week: 3,
    start_time: '09:00',
    end_time: '11:00'
  };

  // Before end time (10:30 AWST) -> stays on Wednesday, 11/11/2026
  assert.equal(
    formatScheduleText(wednesdaySchedule, new Date('2026-11-11T10:30:00+08:00')),
    'Wednesday, 11/11/2026 • 09:00 – 11:00'
  );

  // At/after end time (11:00 AWST) -> rolls forward to Wednesday, 18/11/2026
  assert.equal(
    formatScheduleText(wednesdaySchedule, new Date('2026-11-11T11:00:00+08:00')),
    'Wednesday, 18/11/2026 • 09:00 – 11:00'
  );

  // Timeless weekly schedule on the same day stays on today
  assert.equal(
    formatScheduleText({ recurrence: 'weekly', day_of_week: 3 }, new Date('2026-11-11T20:00:00+08:00')),
    'Wednesday, 11/11/2026'
  );

  // Verify consistent rollover across non-Perth process timezones
  const timezones = ['Australia/Sydney', 'Europe/London', 'America/New_York', 'UTC'];
  const script = `
    import assert from 'node:assert/strict';
    import { formatScheduleText } from './public/js/discovery-ui.js';
    const sched = { recurrence: 'weekly', day_of_week: 3, start_time: '09:00', end_time: '11:00' };
    assert.equal(
      formatScheduleText(sched, new Date('2026-11-11T02:30:00.000Z')),
      'Wednesday, 11/11/2026 • 09:00 – 11:00'
    );
    assert.equal(
      formatScheduleText(sched, new Date('2026-11-11T03:00:00.000Z')),
      'Wednesday, 18/11/2026 • 09:00 – 11:00'
    );
  `;
  for (const tz of timezones) {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      stdio: 'pipe'
    });
  }
});

test('URL Scheme Allowlist: sanitizeHttpUrl and card renderers reject non-http(s) URLs', () => {
  // Valid http/https URLs
  assert.equal(sanitizeHttpUrl('https://example.com/path?a=1#frag'), 'https://example.com/path?a=1#frag');
  assert.equal(sanitizeHttpUrl('http://example.com'), 'http://example.com');
  assert.equal(sanitizeHttpUrl('  HTTPS://Example.COM/club  '), 'HTTPS://Example.COM/club');

  // Disallowed / malformed URLs
  const disallowedUrls = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:user@example.com',
    '#',
    '/relative/path',
    '//protocol-relative.example.com',
    '',
    '   ',
    null,
    undefined,
    123
  ];
  for (const bad of disallowedUrls) {
    assert.equal(sanitizeHttpUrl(bad), '', `Expected sanitizeHttpUrl(${JSON.stringify(bad)}) to return ""`);
  }

  // Activity card with javascript: source_url degrades to unverified and omits data-url / tabindex
  const jsActivityHtml = renderActivityCard({
    id: 'act_xss_1',
    title: 'Suspicious Activity',
    subcategory: 'soccer',
    source_url: 'javascript:alert(document.domain)',
    verified: true,
    venue: { name: 'Test Park' },
    sources: [
      { source: 'meetup', source_url: 'https://www.meetup.com/legit/events/1', verified: true }
    ]
  });
  assert.ok(jsActivityHtml.includes('activity-card-unverified'), 'Activity with javascript: URL must degrade to unverified');
  assert.ok(jsActivityHtml.includes('badge-unverified'), 'Activity with javascript: URL must display Unverified badge');
  assert.ok(!jsActivityHtml.includes('data-url='), 'Activity with javascript: URL must omit data-url');
  assert.ok(!jsActivityHtml.includes('tabindex="0"'), 'Activity with javascript: URL must omit tabindex="0"');
  assert.ok(!/javascript:/i.test(jsActivityHtml), 'Rendered activity HTML must not contain javascript: scheme');

  // Activity card with valid primary URL filters out javascript:/data: secondary sources while keeping valid https: ones
  const mixedSourcesHtml = renderActivityCard({
    id: 'act_xss_2',
    title: 'Mixed Sources Activity',
    subcategory: 'tennis',
    source_url: 'https://example.com/primary',
    verified: true,
    venue: { name: 'Test Courts' },
    sources: [
      { source: 'facebook', source_url: 'javascript:alert(1)', verified: true },
      { source: 'eventbrite', source_url: 'data:text/html,<script>alert(1)</script>', verified: true },
      { source: 'meetup', source_url: 'https://www.meetup.com/perth-tennis/events/42', verified: true }
    ]
  });
  assert.ok(mixedSourcesHtml.includes('href="https://www.meetup.com/perth-tennis/events/42"'), 'Valid secondary https: URL must render');
  assert.ok(!/javascript:/i.test(mixedSourcesHtml), 'Secondary sources must strip javascript: URLs');
  assert.ok(!/data:text\/html/i.test(mixedSourcesHtml), 'Secondary sources must strip data: URLs');

  // Organizer card with data: source_url degrades to unverified and omits data-url
  const dataOrganizerHtml = renderOrganizerCard({
    id: 'org_xss_1',
    name: 'Test Club',
    subcategory: 'volleyball',
    source_url: 'data:text/html,<script>alert(1)</script>',
    verified: true
  });
  assert.ok(dataOrganizerHtml.includes('badge-unverified'), 'Organizer with data: URL must show Unverified badge');
  assert.ok(!dataOrganizerHtml.includes('data-url='), 'Organizer with data: URL must omit data-url');
  assert.ok(!/data:text\/html/i.test(dataOrganizerHtml), 'Rendered organizer HTML must not contain data: scheme');

  // Venue card with javascript: source_url shows Unverified badge and falls back data-url to Google Maps
  const jsVenueHtml = renderVenueCard({
    id: 'venue_xss_1',
    name: 'Test Venue',
    address: '100 St Georges Tce, Perth',
    subcategory: 'basketball',
    source_url: 'javascript:alert(1)',
    verified: true
  });
  assert.ok(jsVenueHtml.includes('badge-unverified'), 'Venue with javascript: URL must show Unverified badge');
  assert.ok(
    jsVenueHtml.includes('data-url="https://www.google.com/maps/search/?api=1'),
    'Venue with javascript: URL must fall back data-url to Google Maps'
  );
  assert.ok(!/javascript:/i.test(jsVenueHtml), 'Rendered venue HTML must not contain javascript: scheme');
});

test('renderActivityCard omits cost badge when cost is unknown, and preserves Free and priced badges', () => {
  const baseActivity = {
    id: 'act_cost_test',
    title: 'Social Badminton',
    subcategory: 'badminton',
    venue: { name: 'Kingsway Stadium' },
    schedule: { start_date: '2026-11-20', start_time: '19:00' },
    source_url: 'https://example.com/badminton'
  };

  const unknownEmptyHtml = renderActivityCard({
    ...baseActivity,
    cost: { is_free: false, display_price: '' }
  });
  assert.ok(!unknownEmptyHtml.includes('badge-cost'), 'Unknown cost (empty display_price, is_free: false) must omit badge-cost');
  assert.ok(!unknownEmptyHtml.includes('>$<'), 'Unknown cost must not render $ fallback');

  const unknownPlaceholderHtml = renderActivityCard({
    ...baseActivity,
    cost: { is_free: false, display_price: 'See listing details' }
  });
  assert.ok(!unknownPlaceholderHtml.includes('badge-cost'), 'Placeholder "See listing details" must omit badge-cost');
  assert.ok(!unknownPlaceholderHtml.includes('See listing details'), 'Placeholder "See listing details" must not render');

  const unknownMissingCostHtml = renderActivityCard({ ...baseActivity });
  assert.ok(!unknownMissingCostHtml.includes('badge-cost'), 'Missing cost object must omit badge-cost');

  const freeHtml = renderActivityCard({
    ...baseActivity,
    cost: { is_free: true, display_price: 'Free' }
  });
  assert.ok(freeHtml.includes('badge-cost badge-free'), 'Explicit Free activity must render badge-free');
  assert.ok(freeHtml.includes('>Free<'), 'Explicit Free activity must render Free label');

  const paidHtml = renderActivityCard({
    ...baseActivity,
    cost: { is_free: false, display_price: '$15' }
  });
  assert.ok(paidHtml.includes('badge-cost'), 'Priced activity must render badge-cost');
  assert.ok(!paidHtml.includes('badge-free'), 'Priced activity must not render badge-free');
  assert.ok(paidHtml.includes('>$15<'), 'Priced activity must render price label');
});

test('Issue #82: renderActivityCard, renderOrganizerCard, and renderVenueCard render pencil Edit link only when showAdminEdit is true', () => {
  const activity = {
    id: 'act-82',
    title: 'Social Basketball',
    sports: ['basketball'],
    schedule: { recurrence: 'weekly', day_of_week: 3, time_display: '7:00 PM' },
    venue: { name: 'Bendat Centre', latitude: -31.95, longitude: 115.83 },
    source_url: 'https://example.com/basketball'
  };
  const organizer = {
    id: 'org-82',
    name: 'Perth Hoops',
    sports: ['basketball'],
    latitude: -31.95,
    longitude: 115.83,
    source_url: 'https://example.com/hoops'
  };
  const venue = {
    id: 'ven-82',
    name: 'Bendat Basketball Centre',
    sports: ['basketball'],
    latitude: -31.95,
    longitude: 115.83
  };

  for (const [label, html] of [
    ['activity', renderActivityCard(activity, new Date('2026-03-10T10:00:00+08:00'))],
    ['organizer', renderOrganizerCard(organizer)],
    ['venue', renderVenueCard(venue)]
  ]) {
    assert.ok(!html.includes('admin-edit-link'), `${label} card without showAdminEdit must omit admin-edit-link`);
    assert.ok(!html.includes('/admin?edit='), `${label} card without showAdminEdit must omit /admin?edit=`);
  }

  const cases = [
    {
      label: 'activity',
      html: renderActivityCard(activity, new Date('2026-03-10T10:00:00+08:00'), { showAdminEdit: true }),
      expectedHref: '/admin?edit=activities:act-82'
    },
    {
      label: 'organizer',
      html: renderOrganizerCard(organizer, { showAdminEdit: true }),
      expectedHref: '/admin?edit=organizers:org-82'
    },
    {
      label: 'venue',
      html: renderVenueCard(venue, { showAdminEdit: true }),
      expectedHref: '/admin?edit=venues:ven-82'
    }
  ];

  for (const { label, html, expectedHref } of cases) {
    assert.ok(html.includes('class="admin-edit-link"'), `${label} card must include admin-edit-link`);
    assert.ok(html.includes(`href="${expectedHref}"`), `${label} card must link to ${expectedHref}`);
    assert.ok(
      html.includes('target="_blank" rel="noopener noreferrer"'),
      `${label} admin-edit-link must open in new tab safely`
    );
    assert.ok(html.includes('<svg'), `${label} admin-edit-link must render pencil SVG icon`);

    const tier4Idx = html.indexOf('card-tier-4');
    const adminEditIdx = html.indexOf('admin-edit-link');
    const suggestEditIdx = html.indexOf('suggest-edit-link');
    assert.ok(tier4Idx !== -1 && adminEditIdx > tier4Idx && adminEditIdx < suggestEditIdx,
      `${label} admin-edit-link must appear in card-tier-4 before suggest-edit-link`);

    assert.ok(!html.includes('Approve'), `${label} card must not render Approve button`);
    assert.ok(!html.includes('Delete'), `${label} card must not render Delete button`);
  }
});

test('renderActivityCard renders trimmed, escaped description in Tier 2 and omits it when empty', () => {
  const baseActivity = {
    id: 'act-desc-1',
    title: 'Social Futsal',
    sports: ['futsal'],
    schedule: { recurrence: 'weekly', day_of_week: 2, time_display: '6:30 PM' },
    venue: { name: 'Lords Recreation Centre' },
    source_url: 'https://example.com/futsal'
  };

  const withDescriptionHtml = renderActivityCard({
    ...baseActivity,
    description: '  Casual 5-a-side games <all levels> & beginners welcome!  '
  });

  assert.ok(
    withDescriptionHtml.includes(
      '<p class="card-description">Casual 5-a-side games &lt;all levels&gt; &amp; beginners welcome!</p>'
    ),
    'Should render trimmed and HTML-escaped card-description paragraph'
  );

  const scheduleIdx = withDescriptionHtml.indexOf('card-schedule');
  const descriptionIdx = withDescriptionHtml.indexOf('card-description');
  const tier3Idx = withDescriptionHtml.indexOf('card-tier-3');
  assert.ok(
    scheduleIdx !== -1 && descriptionIdx > scheduleIdx && descriptionIdx < tier3Idx,
    'card-description must appear inside card-tier-2 after card-schedule and before card-tier-3'
  );

  for (const emptyDescription of [undefined, null, '', '   ', 123, { text: 'ignored' }]) {
    const html = renderActivityCard({
      ...baseActivity,
      description: emptyDescription
    });
    assert.ok(
      !html.includes('card-description'),
      `Should omit card-description for ${JSON.stringify(emptyDescription)}`
    );
  }
});

test('From-date filter UI: renderFilterView renders Starting From date input at top before Categories', () => {
  const html = renderFilterView({
    categories: ['sports'],
    sports: [],
    fromDate: '2026-12-16',
    minDate: '2026-12-02'
  });

  assert.ok(html.includes('Starting From'), 'Must render Starting From section title');
  assert.ok(html.includes('type="date"'), 'Must render native date input');
  assert.ok(html.includes('id="filter-from-date"'), 'Must have filter-from-date id');
  assert.ok(html.includes('min="2026-12-02"'), 'Must set min date attribute');
  assert.ok(html.includes('value="2026-12-16"'), 'Must populate value with active fromDate');

  const dateIdx = html.indexOf('Starting From');
  const catIdx = html.indexOf('>Categories<');
  assert.ok(dateIdx !== -1 && catIdx !== -1 && dateIdx < catIdx, 'Starting From section must appear above Categories');
});

test('From-date filter UI: renderActiveDateFilterChip formats DD/MM/YYYY and renders clear action', () => {
  assert.equal(renderActiveDateFilterChip(null), '');
  assert.equal(renderActiveDateFilterChip(''), '');

  const chipHtml = renderActiveDateFilterChip('2026-12-16');
  assert.ok(chipHtml.includes('From 16/12/2026'), 'Must format date as DD/MM/YYYY');
  assert.ok(chipHtml.includes('data-action="clear-from-date"'), 'Must include clear-from-date action');
});

test('createOutboundDirectionsUrl handles missing venue name with coordinates and empty venues', () => {
  assert.equal(
    createOutboundDirectionsUrl({ name: '', coordinates: { lat: -31.8546163, lng: 115.8934389 } }),
    'https://www.google.com/maps/search/?api=1&query=-31.8546163%2C115.8934389'
  );
  assert.equal(createOutboundDirectionsUrl({ name: '' }), '');
  assert.equal(
    createOutboundDirectionsUrl({
      name: '',
      google_place_id: 'ChIJ_abc_123',
      coordinates: { lat: -31.8546163, lng: 115.8934389 }
    }),
    'https://www.google.com/maps/search/?api=1&query=Sports%20Venue&query_place_id=ChIJ_abc_123'
  );
});

test('renderActivityCard suppresses duplicate title-as-venue when venue is unlinked and falls back to coordinate map link', () => {
  const unlinkedHtml = renderActivityCard({
    id: 'act_boxing_dup',
    title: 'BOX n BURN',
    source_url: 'https://competitiveboxing.com.au/timetable',
    verified: true,
    schedule: { recurrence: 'weekly', day_of_week: 1 },
    venue: {
      id: null,
      name: 'BOX n BURN',
      coordinates: { lat: -31.8546163, lng: 115.8934389 }
    },
    organizer: {
      id: 'org_comp_boxing',
      name: 'COMPETITIVE BOXING AND FITNESS PTY LTD'
    }
  });

  assert.ok(unlinkedHtml.includes('View on map'), 'Must render neutral map label instead of duplicating title');
  assert.ok(
    unlinkedHtml.includes('href="https://www.google.com/maps/search/?api=1&amp;query=-31.8546163%2C115.8934389"'),
    'Must open Google Maps at exact coordinates instead of searching for class title'
  );
  assert.equal((unlinkedHtml.match(/BOX n BURN/g) || []).length, 1, 'Activity title must appear only once on the card');

  const canonicalHtml = renderActivityCard({
    id: 'act_canonical_match',
    title: 'Kings Park',
    source_url: 'https://example.com/kings-park',
    verified: true,
    schedule: { recurrence: 'weekly', day_of_week: 1 },
    venue: {
      id: 'venue_kings_park',
      name: 'Kings Park',
      coordinates: { lat: -31.9615, lng: 115.8435 }
    }
  });
  assert.equal((canonicalHtml.match(/Kings Park/g) || []).length, 2, 'Canonical venue matching title still renders in venue row');
});


