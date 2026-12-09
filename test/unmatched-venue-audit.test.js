import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditUnmatchedVenueActivities,
  formatAuditReport,
  parseCliArgs,
  runUnmatchedVenueAudit
} from '../src/unmatched-venue-audit.js';

test('parseCliArgs defaults to dry-run and supports --apply, --use-adc, --project, --max-lookups, --source', () => {
  const defaults = parseCliArgs([], {});
  assert.equal(defaults.dryRun, true);
  assert.equal(defaults.apply, false);
  assert.equal(defaults.project, 'myplaydex');
  assert.equal(defaults.maxLookups, 2000);
  assert.equal(defaults.source, null);

  const applyArgs = parseCliArgs(
    ['--apply', '--use-adc', '--project=demo-proj', '--max-lookups=75', '--source=organizer_website'],
    {}
  );
  assert.equal(applyArgs.dryRun, false);
  assert.equal(applyArgs.apply, true);
  assert.equal(applyArgs.useAdc, true);
  assert.equal(applyArgs.project, 'demo-proj');
  assert.equal(applyArgs.maxLookups, 75);
  assert.equal(applyArgs.source, 'organizer_website');

  // --dry-run overrides --apply for safety
  const bothArgs = parseCliArgs(['--apply', '--dry-run'], {});
  assert.equal(bothArgs.dryRun, true);
  assert.equal(bothArgs.apply, false);
});

test('auditUnmatchedVenueActivities identifies regional WA and Places out_of_region candidates across all sources while retaining Greater Perth unmatched_venue Activities', async () => {
  const activities = [
    // 1. Confirmed via Places out_of_region (the #119 regression record)
    {
      id: 'organizer_website_abc5f9beaf9f6092',
      title: "2026 Let's Play Futsal - Term 4 / 2026",
      source: 'organizer_website',
      review_reason: 'unmatched_venue',
      venue: { id: null, name: 'Geographe Leisure Centre', address: '' }
    },
    // 2. Confirmed via regional WA postcode in structured address
    {
      id: 'facebook_bunbury_1',
      title: 'Bunbury Social Touch',
      source: 'facebook',
      review_reason: 'unmatched_venue',
      address: '10 Ocean Dr, Bunbury WA 6230',
      venue: { id: null, name: 'Hay Park' }
    },
    // 3. Genuine Greater Perth unmatched_venue (Places returns miss) -> must be retained
    {
      id: 'stirling_perth_1',
      title: 'Scarborough Community Yoga',
      source: 'stirling',
      review_reason: 'unmatched_venue',
      suburb: 'Scarborough',
      venue: { id: null, name: 'Scarborough Pop-Up Lawn' }
    },
    // 4. Greater Perth Activity mentioning Busselton only in title -> must NOT be flagged
    {
      id: 'eventbrite_perth_2',
      title: 'Perth vs Busselton Friendly',
      source: 'eventbrite',
      review_reason: 'unmatched_venue',
      suburb: 'Subiaco',
      venue: { id: null, name: 'Subiaco Pop-Up Pitch' }
    },
    // 5. Activity without unmatched_venue review_reason -> ignored
    {
      id: 'stirling_matched_1',
      title: 'Matched Activity',
      source: 'stirling',
      review_reason: null,
      venue: { id: 'venue_1', name: 'Geographe Leisure Centre' }
    }
  ];

  const lookupCalls = [];
  const placesVenueLookup = {
    async lookupVenue(params) {
      lookupCalls.push(params.venueName);
      if (params.venueName === 'Geographe Leisure Centre') {
        return { status: 'out_of_region', cached: false, venue: null, isNew: false };
      }
      return { status: 'miss', cached: false, venue: null, isNew: false };
    },
    getStats: () => ({ apiCalls: lookupCalls.length })
  };

  const result = await auditUnmatchedVenueActivities({
    activities,
    venuesCatalog: [],
    placesVenueLookup
  });

  assert.equal(result.scannedCount, 5);
  assert.equal(result.unmatchedVenueCount, 4);
  assert.equal(result.retainedCount, 2);
  assert.deepEqual(
    result.confirmedOutOfRegion.map(c => ({ id: c.id, reason: c.reason })),
    [
      { id: 'organizer_website_abc5f9beaf9f6092', reason: 'places_out_of_region' },
      { id: 'facebook_bunbury_1', reason: 'regional_wa' }
    ]
  );
  // Regional WA match should not waste a Places API call
  assert.ok(!lookupCalls.includes('Hay Park'));
});

test('runUnmatchedVenueAudit does not delete in dry-run mode and deletes only confirmed out_of_region IDs in apply mode', async () => {
  const storedActivities = [
    {
      id: 'organizer_website_abc5f9beaf9f6092',
      title: "2026 Let's Play Futsal - Term 4 / 2026",
      source: 'organizer_website',
      review_reason: 'unmatched_venue',
      venue: { id: null, name: 'Geographe Leisure Centre' }
    },
    {
      id: 'stirling_perth_1',
      title: 'Scarborough Yoga',
      source: 'stirling',
      review_reason: 'unmatched_venue',
      venue: { id: null, name: 'Scarborough Lawn' }
    }
  ];

  const deletedBatches = [];
  const adapter = {
    async scanActivities() {
      return storedActivities;
    },
    async scanVenues() {
      return [];
    },
    async batchDeleteActivities(ids) {
      deletedBatches.push(ids);
      return { total: ids.length, deleted: ids.length, failed: 0, batches: 1, errors: [], dryRun: false };
    }
  };

  const placesVenueLookup = {
    async lookupVenue({ venueName }) {
      if (venueName === 'Geographe Leisure Centre') {
        return { status: 'out_of_region', cached: false, venue: null, isNew: false };
      }
      return { status: 'miss', cached: false, venue: null, isNew: false };
    },
    getStats: () => ({ apiCalls: 2 }),
    flushCache() {}
  };

  // Dry-run: zero deletes
  const drySummary = await runUnmatchedVenueAudit({
    adapter,
    placesVenueLookup,
    dryRun: true
  });
  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.confirmedOutOfRegion.length, 1);
  assert.equal(deletedBatches.length, 0);

  const report = formatAuditReport(drySummary);
  assert.match(report, /DRY-RUN/);
  assert.match(report, /organizer_website_abc5f9beaf9f6092/);
  assert.match(report, /places_out_of_region/);

  // Apply: deletes only confirmed out-of-Region ID
  const applySummary = await runUnmatchedVenueAudit({
    adapter,
    placesVenueLookup,
    dryRun: false
  });
  assert.equal(applySummary.dryRun, false);
  assert.deepEqual(deletedBatches, [['organizer_website_abc5f9beaf9f6092']]);
  assert.equal(applySummary.deleteResult.deleted, 1);
});
