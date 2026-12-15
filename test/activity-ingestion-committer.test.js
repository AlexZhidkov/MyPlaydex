import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createActivityIngestionCommitter } from '../src/activity-ingestion-committer.js';

function createInMemoryAdapter() {
  const activities = [];
  const listings = [];
  const organizers = [];
  const regions = [];
  const deletions = [];

  return {
    activities,
    listings,
    organizers,
    regions,
    deletions,
    async batchUpsertActivities(items = []) {
      activities.push(...items);
      return { total: items.length, upserted: items.length, failed: 0, batches: 1, errors: [], dryRun: false };
    },
    async batchUpsertListings(items = []) {
      listings.push(...items);
      return { total: items.length, upserted: items.length, failed: 0, batches: 1, errors: [], dryRun: false };
    },
    async batchUpsertOrganizers(items = []) {
      organizers.push(...items);
      return { total: items.length, upserted: items.length, failed: 0, batches: 1, errors: [], dryRun: false };
    },
    async batchUpsertRegions(items = []) {
      regions.push(...items);
      return { total: items.length, upserted: items.length, failed: 0, batches: 1, errors: [], dryRun: false };
    },
    async batchApplyActivityDeduplication({ updates = [], deleteIds = [] } = {}) {
      deletions.push(...deleteIds);
      return { updated: updates.length, deleted: deleteIds.length, failed: 0, batches: 1, errors: [], dryRun: false };
    }
  };
}

function makeActivity(overrides = {}) {
  return {
    id: 'act_1',
    title: 'Morning Social Tennis',
    category: 'sports',
    subcategory: 'Tennis',
    cost: 10,
    is_free: false,
    schedule: {
      recurrence: 'none',
      start_date: '2026-12-20',
      start_timestamp: '2026-12-20T09:00:00+08:00',
      day_of_week: 'Sunday',
      start_time: '09:00'
    },
    venue: {
      id: 'venue_kings_park',
      name: 'Kings Park Tennis Club',
      suburb: 'West Perth',
      coordinates: { lat: -31.9615, lng: 115.8435 }
    },
    organizer: {
      id: 'org_perth_tennis',
      name: 'Perth Tennis Club'
    },
    region: 'greater_perth',
    source: 'council',
    source_key: 'council:act_1',
    source_url: 'https://example.org/tennis-1',
    ...overrides
  };
}

describe('createActivityIngestionCommitter', () => {
  it('deduplicates against catalog, extracts side-effect Organizers/Regions, and suppresses curated Organizer overwrites on merge', async () => {
    const adapter = createInMemoryAdapter();
    const existingCurated = makeActivity({
      id: 'act_existing',
      title: 'Morning Social Tennis',
      needs_review: false,
      curated_fields: ['organizer'],
      organizer: { id: 'org_curated', name: 'Curated Club' },
      source: 'facebook',
      source_key: 'facebook:act_existing',
      source_url: 'https://facebook.com/events/1'
    });

    const incomingDuplicate = makeActivity({
      id: 'act_incoming_dup',
      title: 'Morning Social Tennis',
      organizer: { id: 'org_new_should_suppress', name: 'New Uncurated Club' },
      source: 'council',
      source_key: 'council:act_incoming_dup',
      source_url: 'https://council.wa.gov.au/tennis'
    });

    const incomingDistinct = makeActivity({
      id: 'act_distinct',
      title: 'Evening Badminton Drop-In',
      subcategory: 'Badminton',
      organizer: { id: 'org_badminton', name: 'Perth Badminton' },
      source: 'council',
      source_key: 'council:act_distinct',
      source_url: 'https://council.wa.gov.au/badminton'
    });

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existingCurated],
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [incomingDuplicate, incomingDistinct]
    });

    assert.equal(res.upserted, 2);
    assert.equal(adapter.activities.length, 2);
    assert.ok(adapter.activities.some(a => a.id === 'act_existing'));
    assert.ok(adapter.activities.some(a => a.id === 'act_distinct'));

    // Side-effect Organizer from the curated survivor's merge must be suppressed,
    // while the distinct Activity's Organizer and Region are persisted.
    assert.deepEqual(adapter.organizers.map(o => o.id), ['org_badminton']);
    assert.ok(adapter.regions.length >= 1);
    assert.equal(adapter.regions[0].id, 'perth');
  });

  it('honors explicit canonicalEntitiesByActivityId overrides (including organizer: null)', async () => {
    const adapter = createInMemoryAdapter();
    const act = makeActivity({
      id: 'act_unattributed',
      organizer: { id: 'org_fallback', name: 'Fallback Org' }
    });

    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const canonicalEntitiesByActivityId = new Map([
      ['act_unattributed', { organizer: null, region: { id: 'reg_greater_perth', name: 'Greater Perth' } }]
    ]);

    await committer.commit({
      activities: [act],
      canonicalEntitiesByActivityId
    });

    assert.equal(adapter.activities.length, 1);
    assert.equal(adapter.organizers.length, 0);
    assert.deepEqual(adapter.regions.map(r => r.id), ['reg_greater_perth']);
  });

  it('runs inline LLM duplicate review: merges, deletes persisted redundant ID, and transfers/suppresses Organizer', async () => {
    const adapter = createInMemoryAdapter();
    const existing = makeActivity({
      id: 'act_survivor',
      title: 'Sunday Pickleball Social',
      needs_review: false,
      curated_fields: ['organizer'],
      organizer: { id: 'org_curated', name: 'Curated Pickleball' },
      source: 'eventbrite',
      source_key: 'eventbrite:survivor',
      source_url: 'https://eventbrite.com.au/e/survivor',
      created_at: '2026-10-01T00:00:00.000Z'
    });

    // Different enough title to trigger borderline rather than deterministic merge
    const incomingBorderline = makeActivity({
      id: 'act_borderline',
      title: 'Sunday Pickleball Social',
      schedule: {
        recurrence: 'none',
        start_date: '2026-12-20',
        day_of_week: 'Sunday',
        start_time: null
      },
      organizer: { id: 'org_incoming', name: 'Incoming Pickleball' },
      source: 'facebook',
      source_key: 'facebook:borderline',
      source_url: 'https://facebook.com/events/999',
      created_at: '2026-11-15T00:00:00.000Z'
    });

    const geminiClient = {
      model: 'gemini-test',
      async generateStructuredJson({ prompt }) {
        const pairs = JSON.parse(prompt.split('Pairs JSON:\n')[1]);
        return {
          verdicts: pairs.map(p => ({
            pair_id: p.pair_id,
            verdict: 'duplicate',
            confidence: 'high',
            reason: 'Same Sunday pickleball session at Kings Park'
          }))
        };
      }
    };

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [existing],
      persistedActivityIds: new Set(['act_survivor']),
      adapter,
      geminiClient,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [incomingBorderline]
    });

    assert.equal(res.deleteIds.length, 0);
    assert.equal(adapter.deletions.length, 0);
    assert.equal(adapter.activities.length, 1);
    assert.equal(adapter.activities[0].id, 'act_survivor');
    assert.equal(adapter.organizers.length, 0);
    assert.equal(committer.getStats().llmDuplicateReview.merged, 1);
  });

  it('serializes concurrent commit() calls and persists nonActivityItems via batchUpsertListings', async () => {
    const adapter = createInMemoryAdapter();
    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const act1 = makeActivity({ id: 'act_c1', title: 'Yoga in the Park' });
    const act2 = makeActivity({
      id: 'act_c2',
      title: 'Yoga in the Park',
      source: 'eventbrite',
      source_key: 'eventbrite:c2',
      source_url: 'https://eventbrite.com.au/e/2'
    });
    const orgListing = { id: 'org_standalone', name: 'Standalone Club', listing_type: 'organizer' };

    const [r1, r2] = await Promise.all([
      committer.commit({ activities: [act1], nonActivityItems: [orgListing] }),
      committer.commit({ activities: [act2] })
    ]);

    assert.equal(r1.upserted, 2);
    assert.equal(r2.upserted, 1);
    assert.equal(adapter.listings.length, 2);
    assert.equal(adapter.activities.length, 1);
    assert.equal(committer.getCatalog().length, 1);
  });

  it('supports buffered stage() and flush() with autoFlushSize and dryRun', async () => {
    const adapter = createInMemoryAdapter();
    const committer = createActivityIngestionCommitter({
      adapter,
      noLlm: true,
      dryRun: true,
      autoFlushSize: 2,
      logger: { log() {}, warn() {}, error() {} }
    });

    await committer.stage(makeActivity({ id: 'act_s1', title: 'Archery Come and Try', source_key: 'fb:1', source_url: 'https://fb.com/1' }));
    await committer.stage(makeActivity({ id: 'act_s2', title: 'Boxing Fitness Class', source_key: 'fb:2', source_url: 'https://fb.com/2' }));
    await committer.stage(makeActivity({ id: 'act_s3', title: 'Rowing Learn to Row', source_key: 'fb:3', source_url: 'https://fb.com/3' }));
    await committer.flush();

    assert.equal(committer.getCommittedActivities().length, 3);
    assert.equal(adapter.activities.length, 0);
    assert.equal(committer.getStats().upsertedCount, 0);
  });

  it('reconciles stale weekly Activities without clobbering freshly upserted IDs', async () => {
    const adapter = createInMemoryAdapter();
    const staleSingle = makeActivity({
      id: 'organizer_website_stale_weekly',
      title: 'Old Weekly Pilates',
      schedule: { recurrence: 'weekly', day_of_week: 'Monday', start_time: '18:00' },
      source: 'organizer_website',
      source_key: 'organizer_website:https://club.org.au/classes#old',
      source_url: 'https://club.org.au/classes',
      sources: [{
        source: 'organizer_website',
        source_key: 'organizer_website:https://club.org.au/classes#old',
        source_url: 'https://club.org.au/classes'
      }],
      source_keys: ['organizer_website:https://club.org.au/classes#old']
    });

    const freshWeekly = makeActivity({
      id: 'organizer_website_fresh_weekly',
      title: 'New Weekly Pilates',
      schedule: { recurrence: 'weekly', day_of_week: 'Wednesday', start_time: '18:00' },
      source: 'organizer_website',
      source_key: 'organizer_website:https://club.org.au/classes#new',
      source_url: 'https://club.org.au/classes',
      sources: [{
        source: 'organizer_website',
        source_key: 'organizer_website:https://club.org.au/classes#new',
        source_url: 'https://club.org.au/classes'
      }],
      source_keys: ['organizer_website:https://club.org.au/classes#new']
    });

    const committer = createActivityIngestionCommitter({
      activitiesCatalog: [staleSingle],
      adapter,
      noLlm: true,
      logger: { log() {}, warn() {}, error() {} }
    });

    const res = await committer.commit({
      activities: [freshWeekly],
      staleWeeklyCleanUrlSourceKeys: new Map([
        ['https://club.org.au/classes', new Set(['organizer_website:https://club.org.au/classes#new'])]
      ])
    });

    assert.deepEqual(res.deleteIds, ['organizer_website_stale_weekly']);
    assert.deepEqual(adapter.deletions, ['organizer_website_stale_weekly']);
    assert.deepEqual(adapter.activities.map(a => a.id), ['organizer_website_fresh_weekly']);
    assert.deepEqual(committer.getCatalog().map(a => a.id), ['organizer_website_fresh_weekly']);
  });
});
