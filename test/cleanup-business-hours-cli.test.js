import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { main } from '../src/cleanup-business-hours-cli.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

function activity(id, title, overrides = {}) {
  const url = `https://www.club.example.com/${id}`;
  const ref = { source: 'organizer_website', source_id: id, source_key: `organizer_website_${id}`, source_url: url, raw_source_url: url, verified: true };
  return {
    id,
    ...ref,
    sources: [ref],
    source_keys: [ref.source_key],
    title,
    description: '',
    venue: { id: 'venue_club', name: 'Club', google_place_id: 'place_club', coordinates: { lat: -31.9478, lng: 115.8605 } },
    organizer: { id: 'org_club', name: 'Club' },
    schedule: { recurrence: 'weekly', start_date: null, end_date: null, start_time: '10:00', end_time: null, day_of_week: 4 },
    needs_review: false,
    review_reason: null,
    ...overrides
  };
}

const HOURS = [
  activity('cruising', 'The Cruising Yacht Club of WA Office Hours'),
  activity('nedlands', 'Nedlands Yacht Club Office Hours'),
  activity('vault', 'Adrenaline Vault Belmont Opening Hours - Thursday')
];
const REAL = [
  activity('regatta', 'Season Opening Regatta', { description: 'Office hours: 10am-4pm.' }),
  activity('openday', 'Saints Club Open Day', { description: 'Opening hours 9am to 5pm.' })
];

async function cleanup(activities, { argv = ['--apply'], adapter = createMemoryFirestoreAdapter({ activities }) } = {}) {
  const lines = [];
  const logger = { log: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) };
  await main(argv, {}, { adapter, logger });
  const writes = adapter.calls.filter(call => !call.method.startsWith('scan'));
  return { writes, report: lines.join('\n'), remainingIds: [...adapter.activities.keys()], stored: id => adapter.activities.get(id) };
}

describe('Cleanup of office and opening hours published as Activities (Issue #144)', () => {
  for (const argv of [[], ['--apply', '--dry-run']]) {
    it(`lists them and writes nothing with ${argv.join(' ') || 'no flags'}`, async () => {
      const { writes, report } = await cleanup([...HOURS, ...REAL], { argv });
      assert.deepEqual(writes, []);
      assert.match(report, /DRY-RUN/);
      for (const { id, title, source_url: url } of HOURS) {
        assert.ok(report.includes(`${id} | ${title}`));
        assert.ok(report.includes(url));
      }
      for (const { title } of REAL) assert.equal(report.includes(title), false);
    });
  }

  it('removes only them with --apply', async () => {
    const { remainingIds, report } = await cleanup([...HOURS, ...REAL]);
    assert.deepEqual(remainingIds, ['regatta', 'openday']);
    assert.match(report, /Applied: deleted=3, updated=0, failed=0/);
  });

  it('leaves Activities from other sources alone, because their syncs would publish them again', async () => {
    const fromEventbrite = activity('startup', 'Startup Office Hours');
    fromEventbrite.source = 'eventbrite';
    fromEventbrite.sources[0].source = 'eventbrite';
    const alsoOnEventbrite = activity('mentor', 'Mentor Office Hours');
    alsoOnEventbrite.sources.push({ ...fromEventbrite.sources[0], source_id: 'm', source_key: 'eventbrite_m' });
    const { report, writes } = await cleanup([fromEventbrite, alsoOnEventbrite]);
    assert.deepEqual(writes, []);
    assert.match(report, /Office or opening hours: 0/);
  });

  it('lists but keeps one whose title an Admin has curated', async () => {
    const curated = { ...HOURS[0], curated_fields: ['title'] };
    const { writes, report } = await cleanup([curated]);
    assert.deepEqual(writes, []);
    assert.match(report, /cruising \| .*kept, Admin-curated/);
  });

  it('clears duplicate flags pointing at a removed Activity without touching other flags', async () => {
    const flagged = (id, candidate) => activity(id, 'Twilight Sailing', {
      needs_review: true, review_reason: 'possible_duplicate', duplicate_candidate_id: candidate
    });
    const unrelated = flagged('unrelated', 'purged_by_ttl');
    const { report, stored } = await cleanup([...HOURS, flagged('dependent', 'nedlands'), unrelated]);
    assert.equal(stored('dependent').duplicate_candidate_id, null);
    assert.equal(stored('dependent').needs_review, false);
    assert.deepEqual(stored('unrelated'), unrelated);
    assert.match(report, /Duplicate flags to clear on other Activities: dependent/);
  });

  it('fails when Firestore rejects the writes', async () => {
    const adapter = createMemoryFirestoreAdapter({ activities: HOURS });
    adapter.batchApplyActivityDeduplication = async () => ({ updated: 0, deleted: 0, failed: 3, errors: [new Error('quota exceeded')] });
    await assert.rejects(cleanup([], { adapter }), /3 failed Firestore writes: quota exceeded/);
  });

  it('is registered as an npm script', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['cleanup:business-hours'], 'node src/cleanup-business-hours-cli.js');
  });
});
