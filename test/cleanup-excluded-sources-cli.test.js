import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCleanupReport,
  parseCliArgs,
  planExcludedSourceCleanup,
  runExcludedSourceCleanup
} from '../src/cleanup-excluded-sources-cli.js';

describe('Excluded Sources Cleanup CLI', () => {
  it('defaults to dry-run and parses --apply, --dry-run, --project, and --use-adc flags', () => {
    const def = parseCliArgs([], {});
    assert.equal(def.dryRun, true);
    assert.equal(def.apply, false);
    assert.equal(def.project, 'myplaydex');
    assert.equal(def.useAdc, false);

    const apply = parseCliArgs(['--apply', '--use-adc', '--project=demo-proj'], {});
    assert.equal(apply.dryRun, false);
    assert.equal(apply.apply, true);
    assert.equal(apply.project, 'demo-proj');
    assert.equal(apply.useAdc, true);

    const override = parseCliArgs(['--apply', '--dry-run'], {});
    assert.equal(override.dryRun, true);
    assert.equal(override.apply, false);
  });

  it('plans deletion of single-source fixture Activities, prunes multi-source refs, clears dangling duplicate flags, and reports flagged Organizers read-only', () => {
    const activities = [
      {
        id: 'organizer_website_spawtz_1',
        title: 'Monday Mixed 6-A-Side Summer 2027 Div A',
        source: 'organizer_website',
        source_id: 'spawtz_1',
        source_key: 'organizer_website_spawtz_1',
        source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        raw_source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        verified: true,
        sources: [
          {
            source: 'organizer_website',
            source_id: 'spawtz_1',
            source_key: 'organizer_website_spawtz_1',
            source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            raw_source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            verified: true
          }
        ]
      },
      {
        id: 'organizer_website_keep_dup',
        title: 'Mixed 6-A-Side Volleyball',
        source: 'organizer_website',
        source_id: 'keep_dup',
        source_key: 'organizer_website_keep_dup',
        source_url: 'https://indoorbeach.com.au/player-hub',
        raw_source_url: 'https://indoorbeach.com.au/player-hub',
        verified: true,
        needs_review: true,
        review_reason: 'possible_duplicate',
        duplicate_candidate_id: 'organizer_website_spawtz_1',
        duplicate_review: {
          verdict: 'duplicate',
          confidence: 'low',
          candidate_id: 'organizer_website_spawtz_1'
        },
        sources: [
          {
            source: 'organizer_website',
            source_id: 'keep_dup',
            source_key: 'organizer_website_keep_dup',
            source_url: 'https://indoorbeach.com.au/player-hub',
            raw_source_url: 'https://indoorbeach.com.au/player-hub',
            verified: true
          }
        ]
      },
      {
        id: 'multi_source_keep_1',
        title: 'Tuesday Indoor Beach Social',
        source: 'organizer_website',
        source_id: 'spawtz_2',
        source_key: 'organizer_website_spawtz_2',
        source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        raw_source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        verified: true,
        sources: [
          {
            source: 'organizer_website',
            source_id: 'spawtz_2',
            source_key: 'organizer_website_spawtz_2',
            source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            raw_source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            verified: true
          },
          {
            source: 'facebook',
            source_id: 'fb_99',
            source_key: 'facebook_fb_99',
            source_url: 'https://www.facebook.com/events/99',
            raw_source_url: 'https://www.facebook.com/events/99',
            verified: true
          }
        ],
        source_keys: ['organizer_website_spawtz_2', 'facebook_fb_99']
      }
    ];

    const organizers = [
      { id: 'org_spawtz', name: 'Spawtz League', website: 'https://indoorbeach.spawtz.com/External/Fixtures' },
      { id: 'org_ok', name: 'Indoor Beach', website: 'https://indoorbeach.com.au/player-hub' }
    ];

    const plan = planExcludedSourceCleanup({ activities, organizers });

    assert.deepEqual(plan.deleteIds, ['organizer_website_spawtz_1']);
    assert.equal(plan.prunedSummaries.length, 1);
    assert.equal(plan.prunedSummaries[0].id, 'multi_source_keep_1');
    assert.equal(plan.prunedSummaries[0].promotedSource, 'facebook');
    assert.deepEqual(plan.duplicateClearedIds, ['organizer_website_keep_dup']);
    assert.equal(plan.updates.length, 2);

    const updatedDup = plan.updates.find(u => u.id === 'organizer_website_keep_dup');
    assert.equal(updatedDup.duplicate_candidate_id, null);
    assert.equal(updatedDup.duplicate_review, null);

    const updatedMulti = plan.updates.find(u => u.id === 'multi_source_keep_1');
    assert.equal(updatedMulti.source, 'facebook');
    assert.deepEqual(updatedMulti.source_keys, ['facebook_fb_99']);

    assert.deepEqual(
      plan.flaggedOrganizers.map(o => o.id),
      ['org_spawtz']
    );

    const report = formatCleanupReport({ dryRun: true, ...plan });
    assert.match(report, /organizer_website_spawtz_1/);
    assert.match(report, /multi_source_keep_1/);
    assert.match(report, /org_spawtz/);
  });

  it('does not write in dry-run mode and applies atomically in apply mode', async () => {
    const activities = [
      {
        id: 'organizer_website_fixture_1',
        title: 'Div A Fixtures',
        source: 'organizer_website',
        source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        sources: [
          {
            source: 'organizer_website',
            source_id: 'f1',
            source_key: 'organizer_website_f1',
            source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            raw_source_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
            verified: true
          }
        ]
      }
    ];
    const appliedCalls = [];
    const adapter = {
      async scanActivities() { return activities; },
      async scanOrganizers() { return []; },
      async batchApplyActivityDeduplication(payload) {
        appliedCalls.push(payload);
        return { deleted: payload.deleteIds.length, updated: payload.updates.length, failed: 0, batches: 1, errors: [], dryRun: false };
      }
    };

    const dryRes = await runExcludedSourceCleanup({ adapter, dryRun: true, logger: { log() {} } });
    assert.equal(dryRes.dryRun, true);
    assert.equal(appliedCalls.length, 0);

    const applyRes = await runExcludedSourceCleanup({ adapter, dryRun: false, logger: { log() {} } });
    assert.equal(applyRes.dryRun, false);
    assert.equal(appliedCalls.length, 1);
    assert.deepEqual(appliedCalls[0].deleteIds, ['organizer_website_fixture_1']);
  });
});
