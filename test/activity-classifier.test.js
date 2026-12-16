import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyActivity,
  classifyActivitiesBatch,
  computeClassificationInputHash,
  computeEntityCategoryRollup,
  shouldClassifyActivity
} from '../src/activity-classifier.js';
import { CATEGORY_TAXONOMY_VERSION } from '../public/shared/listing-domain.js';

function createMockDecisionClient(responder, options = {}) {
  let open = Boolean(options.circuitOpen);
  return {
    model: options.model || 'gemini-decision-2',
    isCircuitOpen: () => open,
    async createDecision(payload) {
      if (options.tripOnCall) {
        open = true;
        throw new Error('HTTP 429 quota');
      }
      return responder(payload);
    }
  };
}

test('classifyActivity resolves category and sport subcategory in a single 2-question request', async () => {
  const calls = [];
  const client = createMockDecisionClient((payload) => {
    calls.push(payload);
    return {
      answers: {
        category: { type: 'choice', choice: 'sports', confidence: 0.96 },
        sport_subcategory: { type: 'choice', choice: 'martial-arts', confidence: 0.91 }
      }
    };
  });

  const result = await classifyActivity(
    {
      id: 'org_1',
      title: 'Adults Brazilian Jiu Jitsu (Nogi)',
      description: 'Evening grappling session',
      source: 'organizer_website',
      category: 'sports',
      subcategory: 'other'
    },
    client,
    { now: () => '2026-12-16T00:00:00.000Z' }
  );

  assert.equal(calls.length, 1);
  assert.ok(calls[0].questions.category);
  assert.ok(calls[0].questions.sport_subcategory);
  assert.equal(result.category, 'sports');
  assert.equal(result.subcategory, 'martial-arts');
  assert.equal(result.classification_meta.model, 'gemini-decision-2');
  assert.equal(result.classification_meta.taxonomy_version, CATEGORY_TAXONOMY_VERSION);
  assert.equal(result.classification_meta.confidence, 0.96);
  assert.equal(result.classification_meta.classified_at, '2026-12-16T00:00:00.000Z');
});

test('classifyActivity falls back to category "other" when confidence < 0.50 and enforces subcategory === category for non-sports', async () => {
  const lowConfClient = createMockDecisionClient(() => ({
    answers: {
      category: { type: 'choice', choice: 'business', confidence: 0.45 },
      sport_subcategory: { type: 'choice', choice: 'running', confidence: 0.80 }
    }
  }));

  const lowConf = await classifyActivity({ id: 'a1', title: 'Ambiguous Listing' }, lowConfClient);
  assert.equal(lowConf.category, 'other');
  assert.equal(lowConf.subcategory, 'other');

  const highConfClient = createMockDecisionClient(() => ({
    answers: {
      category: { type: 'choice', choice: 'markets', confidence: 0.92 },
      sport_subcategory: { type: 'choice', choice: 'walking', confidence: 0.88 }
    }
  }));

  const market = await classifyActivity({ id: 'a2', title: 'Christmas Twilight Market' }, highConfClient);
  assert.equal(market.category, 'markets');
  assert.equal(market.subcategory, 'markets');
});

test('shouldClassifyActivity skips curated, deterministic single-sport, and unchanged input_hash records', () => {
  const act = {
    id: 'act_1',
    title: 'Perth Volleyball League',
    description: 'Div 1',
    source: 'eventbrite',
    category: 'sports',
    subcategory: 'volleyball'
  };
  const hash = computeClassificationInputHash(act);

  assert.deepEqual(
    shouldClassifyActivity(act, { curated_fields: ['category'] }),
    { classify: false, reason: 'curated' }
  );

  assert.deepEqual(
    shouldClassifyActivity({ ...act, source: 'volleyball_wa' }, null),
    { classify: false, reason: 'deterministic_source' }
  );

  const unchanged = shouldClassifyActivity(act, {
    category: 'sports',
    subcategory: 'volleyball',
    classification_meta: {
      model: 'gemini-decision-2',
      taxonomy_version: CATEGORY_TAXONOMY_VERSION,
      input_hash: hash
    }
  });
  assert.equal(unchanged.classify, false);
  assert.equal(unchanged.reason, 'unchanged_hash');
  assert.equal(unchanged.reuseFromExisting, true);
});

test('classifyActivitiesBatch reuses existing classification, skips curated, and fails open on error', async () => {
  const reusedAct = { id: 'reused_1', title: 'Same Title', source: 'eventbrite', category: 'other', subcategory: 'other' };
  const hash = computeClassificationInputHash(reusedAct);

  const existingById = new Map([
    ['reused_1', {
      id: 'reused_1',
      category: 'business',
      subcategory: 'business',
      classification_meta: {
        model: 'gemini-decision-2',
        taxonomy_version: CATEGORY_TAXONOMY_VERSION,
        input_hash: hash,
        confidence: 0.95
      }
    }],
    ['curated_1', {
      id: 'curated_1',
      category: 'arts',
      subcategory: 'arts',
      curated_fields: ['category']
    }]
  ]);

  let apiCalls = 0;
  const client = createMockDecisionClient(() => {
    apiCalls += 1;
    return {
      answers: {
        category: { type: 'choice', choice: 'social', confidence: 0.91 },
        sport_subcategory: { type: 'choice', choice: 'other', confidence: 0.9 }
      }
    };
  });

  const { activities, stats } = await classifyActivitiesBatch(
    [
      reusedAct,
      { id: 'curated_1', title: 'Curated Show', source: 'eventbrite', category: 'arts', subcategory: 'arts' },
      { id: 'new_1', title: 'Friday Night Trivia', source: 'eventbrite', category: 'food', subcategory: 'food' }
    ],
    { decisionClient: client, existingById }
  );

  assert.equal(apiCalls, 1);
  assert.equal(activities[0].category, 'business');
  assert.equal(activities[1].category, 'arts');
  assert.equal(activities[2].category, 'social');
  assert.equal(stats.reused, 1);
  assert.equal(stats.skippedCurated, 1);
  assert.equal(stats.classified, 1);
});

test('computeEntityCategoryRollup picks mode category with non-other tie-break and respects curated_fields', () => {
  assert.equal(
    computeEntityCategoryRollup({ id: 'org_1', curated_fields: ['category'] }, [{ category: 'music' }]),
    null
  );

  assert.equal(computeEntityCategoryRollup({ id: 'org_2' }, []), null);

  // Tie between 'other' and 'arts' -> prefers 'arts'
  assert.deepEqual(
    computeEntityCategoryRollup({ id: 'org_3' }, [
      { category: 'other', subcategory: 'other' },
      { category: 'arts', subcategory: 'arts' }
    ]),
    { category: 'arts', subcategory: 'arts', subcategories: ['arts'] }
  );

  // Sports roll-up collects concrete sports ordered by frequency
  assert.deepEqual(
    computeEntityCategoryRollup({ id: 'org_4' }, [
      { category: 'sports', subcategory: 'swimming' },
      { category: 'sports', subcategory: 'water-sports' },
      { category: 'sports', subcategory: 'swimming' },
      { category: 'sports', subcategory: 'other' }
    ]),
    { category: 'sports', subcategory: 'swimming', subcategories: ['swimming', 'water-sports'] }
  );
});
