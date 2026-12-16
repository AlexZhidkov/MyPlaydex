import test from 'node:test';
import assert from 'node:assert/strict';
import { runClassifyCategories } from '../src/classify-categories-cli.js';

function createInMemoryAdapter({ activities = [], organizers = [], venues = [] } = {}) {
  const upsertedActivities = [];
  const upsertedOrganizers = [];
  const upsertedVenues = [];
  return {
    upsertedActivities,
    upsertedOrganizers,
    upsertedVenues,
    adapter: {
      async scanActivities() { return activities; },
      async scanOrganizers() { return organizers; },
      async scanVenues() { return venues; },
      async batchUpsertActivities(docs) { upsertedActivities.push(...docs); return { upserted: docs.length }; },
      async batchUpsertOrganizers(docs) { upsertedOrganizers.push(...docs); return { upserted: docs.length }; },
      async batchUpsertVenues(docs) { upsertedVenues.push(...docs); return { upserted: docs.length }; }
    }
  };
}

test('runClassifyCategories classifies Activities, rolls up Organizer/Venue modes, and respects dryRun', async () => {
  const activities = [
    {
      id: 'act_1',
      title: 'BNI Breakfast',
      source: 'eventbrite',
      category: 'sports',
      subcategory: 'other',
      organizer: { id: 'org_1', name: 'BNI Perth' },
      venue: { id: 'venue_1', name: 'Perth Hotel' }
    },
    {
      id: 'act_2',
      title: 'Curated Show',
      source: 'eventbrite',
      category: 'arts',
      subcategory: 'arts',
      curated_fields: ['category'],
      organizer: { id: 'org_2', name: 'Arts Org' },
      venue: { id: 'venue_2', name: 'Gallery' }
    }
  ];
  const organizers = [
    { id: 'org_1', name: 'BNI Perth', category: 'sports', subcategory: 'other', subcategories: ['other'] },
    { id: 'org_2', name: 'Arts Org', category: 'arts', subcategory: 'arts', subcategories: ['arts'], curated_fields: ['category'] }
  ];
  const venues = [
    { id: 'venue_1', name: 'Perth Hotel', category: 'sports', subcategory: 'other', subcategories: ['other'] }
  ];

  const decisionClient = {
    model: 'gemini-decision-2',
    isCircuitOpen: () => false,
    async createDecision() {
      return {
        answers: {
          category: { type: 'choice', choice: 'business', confidence: 0.95 },
          sport_subcategory: { type: 'choice', choice: 'other', confidence: 0.9 }
        }
      };
    }
  };

  const dryStore = createInMemoryAdapter({ activities, organizers, venues });
  const dryRes = await runClassifyCategories({
    adapter: dryStore.adapter,
    decisionClient,
    dryRun: true,
    logger: { log() {}, warn() {} }
  });

  assert.equal(dryRes.activitiesChanged, 1);
  assert.equal(dryRes.organizersChanged, 1);
  assert.equal(dryRes.venuesChanged, 1);
  assert.equal(dryStore.upsertedActivities.length, 0);
  assert.equal(dryStore.upsertedOrganizers.length, 0);
  assert.equal(dryStore.upsertedVenues.length, 0);

  const applyStore = createInMemoryAdapter({ activities, organizers, venues });
  const applyRes = await runClassifyCategories({
    adapter: applyStore.adapter,
    decisionClient,
    dryRun: false,
    logger: { log() {}, warn() {} }
  });

  assert.equal(applyRes.activitiesChanged, 1);
  assert.equal(applyStore.upsertedActivities[0].category, 'business');
  assert.equal(applyStore.upsertedOrganizers[0].category, 'business');
  assert.equal(applyStore.upsertedVenues[0].category, 'business');
});
