import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { main } from '../src/repair-one-offs-cli.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

const now = new Date('2026-12-24T10:00:00+08:00');

const VENUE = {
  id: 'venue_metro-city',
  name: 'Metro City',
  google_place_id: 'place_metro',
  coordinates: { lat: -31.9478, lng: 115.8605 }
};

function sourceReference(source, sourceId, url) {
  return { source, source_id: sourceId, source_key: `${source}_${sourceId}`, source_url: url, raw_source_url: url, verified: true };
}

function activity(overrides = {}) {
  const { source = 'venue_website', source_id: sourceId = 'hybrid', schedule, ...rest } = overrides;
  const ref = sourceReference(source, sourceId, `https://${source}.example.com/${sourceId}`);
  return {
    id: ref.source_key,
    ...ref,
    sources: [ref],
    source_keys: [ref.source_key],
    title: 'HYBRID MINDS - PERTH',
    description: 'Friday 5th March 2027 || 6pm',
    venue: VENUE,
    organizer: { id: 'org_metro-city', name: 'Metro City' },
    cost: { is_free: false, display_price: '$60' },
    schedule: {
      recurrence: 'weekly',
      start_date: null,
      end_date: null,
      start_time: '18:00',
      end_time: null,
      day_of_week: 5,
      ...schedule
    },
    expire_at: null,
    needs_review: false,
    review_reason: null,
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    ...rest
  };
}

const datedSchedule = (date, day) => ({ recurrence: 'none', start_date: date, end_date: date, day_of_week: day });

async function repair(activities, { argv = ['--apply'], adapter = createMemoryFirestoreAdapter({ activities }) } = {}) {
  const lines = [];
  const logger = { log: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) };
  const summary = await main(argv, {}, { adapter, logger, now });
  const writes = adapter.calls.filter(call => !call.method.startsWith('scan'));
  return { adapter, summary, writes, report: lines.join('\n'), stored: id => adapter.activities.get(id) };
}

describe('Repair of one-off Activities saved as weekly (Issue #142)', () => {
  it('previews by default: writes nothing and lists evidence, current schedule and proposed action', async () => {
    const original = activity({ description: 'Friday 5th March 2027 || 6pm. See you Friday 5th March 2027!' });
    const { writes, report, stored } = await repair([original], { argv: [] });

    assert.deepEqual(writes, []);
    assert.deepEqual(stored(original.id), original);
    assert.match(report, /DRY-RUN/);
    assert.match(report, /venue_website_hybrid/);
    assert.match(report, /HYBRID MINDS - PERTH/);
    assert.match(report, /Evidence:\s+"Friday 5th March 2027"/);
    assert.match(report, /Current:\s+weekly on Friday at 18:00/);
    assert.match(report, /Proposed:\s+set date to 2027-03-05/);
  });

  it('stays in preview when --dry-run accompanies --apply', async () => {
    const { writes } = await repair([activity()], { argv: ['--apply', '--dry-run'] });
    assert.deepEqual(writes, []);
  });

  it('corrects a one-off with a future date, keeping its times and expiring it after the retention window', async () => {
    const { stored } = await repair([activity()]);
    const repaired = stored('venue_website_hybrid');

    assert.deepEqual(repaired.schedule, {
      recurrence: 'none',
      start_date: '2027-03-05',
      end_date: '2027-03-05',
      start_time: '18:00',
      end_time: null,
      day_of_week: 5
    });
    assert.equal(new Date(repaired.expire_at).toISOString(), '2027-03-06T16:00:00.000Z');
    assert.equal(repaired.needs_review, false);
  });

  it('corrects a one-off happening today', async () => {
    const { stored } = await repair([activity({ description: 'Thursday 24 December 2026', schedule: { day_of_week: 4 } })]);
    assert.equal(stored('venue_website_hybrid').schedule.start_date, '2026-12-24');
  });

  it('removes a one-off whose date has passed', async () => {
    const past = activity({ description: 'Friday 18 December 2026', created_at: '2026-12-01T00:00:00.000Z' });
    const { report, stored } = await repair([past]);
    assert.equal(stored(past.id), undefined);
    assert.match(report, /Proposed:\s+remove, 2026-12-18 has passed/);
  });

  it('flags a one-off with no resolvable date for Admin review instead of guessing or deleting', async () => {
    const undated = activity({
      title: 'FINAL Super Sundowner of Summer | Breathwork + Live Music',
      description: 'Breathwork and live music at the Quarry.',
      schedule: { day_of_week: 4, start_time: '17:30' }
    });
    const { report, stored } = await repair([undated]);
    const flagged = stored(undated.id);

    assert.equal(flagged.needs_review, true);
    assert.equal(flagged.review_reason, 'missing_date');
    assert.equal(flagged.schedule.recurrence, 'none');
    assert.equal(flagged.schedule.start_date, null);
    assert.equal(flagged.schedule.start_time, '17:30');
    assert.equal(flagged.expire_at, null);
    assert.match(report, /Evidence:\s+"FINAL Super Sundowner of Summer"/);
    assert.match(report, /Proposed:\s+flag for Admin review/);
  });

  it('flags a year-less date that could mean either year, rather than deleting on a guess', async () => {
    const ambiguous = activity({
      description: 'Join us on 5 March',
      schedule: { day_of_week: null },
      created_at: '2026-02-01T00:00:00.000Z',
      updated_at: '2026-12-20T00:00:00.000Z'
    });
    const { stored } = await repair([ambiguous]);
    assert.equal(stored(ambiguous.id).review_reason, 'missing_date');
    assert.equal(stored(ambiguous.id).schedule.start_date, null);
  });

  it('reads a year-less date as of when the Activity was crawled, from native Firestore timestamps', async () => {
    const crawledAt = { toMillis: () => Date.parse('2025-12-10T00:00:00Z') };
    const lastYear = activity({ description: 'Join us on 20 December', schedule: { day_of_week: null }, created_at: crawledAt, updated_at: crawledAt });
    const { stored } = await repair([lastYear]);
    assert.equal(stored(lastYear.id), undefined);
  });

  it('leaves genuine weekly and already dated Activities untouched', async () => {
    const weekly = activity({ source_id: 'weekly', title: 'Social Volleyball', description: 'Every Friday at 6pm. Next session Friday 5 March 2027.' });
    const dated = activity({ source_id: 'dated', title: 'Comedy Gala', schedule: datedSchedule('2027-03-12', 5) });
    const { report, writes } = await repair([weekly, dated]);
    assert.deepEqual(writes, []);
    assert.match(report, /One-offs saved as weekly: 0/);
  });

  it('never changes a schedule an Admin has curated, and says so', async () => {
    const curated = activity({ description: 'Friday 18 December 2026', curated_fields: ['schedule'] });
    const { report, writes } = await repair([curated]);
    assert.deepEqual(writes, []);
    assert.match(report, /Proposed:\s+none, the schedule is Admin-curated/);
  });

  describe('when a correct record already exists', () => {
    const eventbrite = overrides => activity({
      source: 'eventbrite',
      source_id: '900',
      title: 'Hybrid Minds Perth',
      description: 'Drum and bass at Metro City.',
      schedule: datedSchedule('2027-03-05', 5),
      expire_at: '2027-03-06T16:00:00.000Z',
      created_at: '2026-12-22T00:00:00.000Z',
      ...overrides
    });
    const bothKeys = ['eventbrite_900', 'venue_website_hybrid'];

    it('leaves the first-seen Activity with the date and both Source References', async () => {
      const { adapter, report, stored } = await repair([activity(), eventbrite()]);
      const survivor = stored('venue_website_hybrid');

      assert.equal(adapter.activities.size, 1);
      assert.deepEqual(survivor.source_keys, bothKeys);
      assert.deepEqual(survivor.sources.map(ref => ref.source_key), bothKeys);
      assert.equal(survivor.source_url, 'https://eventbrite.example.com/900');
      assert.equal(survivor.schedule.recurrence, 'none');
      assert.equal(survivor.schedule.start_date, '2027-03-05');
      assert.equal(new Date(survivor.expire_at).toISOString(), '2027-03-06T16:00:00.000Z');
      assert.match(report, /Proposed:\s+merge with eventbrite_900 on 2027-03-05, keeping venue_website_hybrid/);
    });

    it('keeps the correct record when it was seen first', async () => {
      const { adapter, stored } = await repair([activity(), eventbrite({ created_at: '2026-12-01T00:00:00.000Z' })]);
      assert.deepEqual([...adapter.activities.keys()], ['eventbrite_900']);
      assert.deepEqual(stored('eventbrite_900').source_keys, bothKeys);
    });

    it('takes the date from it when the weekly record names none', async () => {
      const undated = activity({ title: 'Hybrid Minds Perth', description: 'One night only.' });
      const { adapter, stored } = await repair([undated, eventbrite()]);
      assert.equal(adapter.activities.size, 1);
      assert.equal(stored(undated.id).schedule.start_date, '2027-03-05');
      assert.equal(stored(undated.id).needs_review, false);
    });

    it('does not pick between correct records on different dates', async () => {
      const undated = activity({ title: 'Hybrid Minds Perth', description: 'One night only.' });
      const other = eventbrite({ source_id: '901', schedule: datedSchedule('2027-03-12', 5) });
      const { adapter, stored } = await repair([undated, eventbrite(), other]);
      assert.equal(adapter.activities.size, 3);
      assert.equal(stored(undated.id).review_reason, 'missing_date');
    });

    it('never deletes on a date taken from it', async () => {
      const undated = activity({ title: 'Hybrid Minds Perth', description: 'One night only.' });
      const past = eventbrite({ schedule: datedSchedule('2026-12-18', 5) });
      const { stored } = await repair([undated, past]);
      assert.equal(stored(undated.id).review_reason, 'missing_date');
      assert.deepEqual(stored(past.id), past);
    });

    it('does not take the date of a differently titled session', async () => {
      const final = activity({ title: 'FINAL Super Sundowner of Summer', description: '' });
      const ordinary = eventbrite({ title: 'Super Sundowner', schedule: datedSchedule('2027-01-08', 5) });
      const { stored } = await repair([final, ordinary]);
      assert.equal(stored(final.id).review_reason, 'missing_date');
      assert.deepEqual(stored(ordinary.id), ordinary);
    });

    it('merges into a multi-day record that covers the stated day', async () => {
      const secondDay = activity({ description: 'Sunday 17 January 2027', schedule: { day_of_week: 0 } });
      const weekend = eventbrite({ schedule: { ...datedSchedule('2027-01-16', 6), end_date: '2027-01-17' } });
      const { adapter, stored } = await repair([secondDay, weekend]);
      const survivor = stored(secondDay.id);
      assert.equal(adapter.activities.size, 1);
      assert.deepEqual(survivor.source_keys, bothKeys);
      assert.equal(survivor.schedule.start_date, '2027-01-16');
      assert.equal(survivor.schedule.end_date, '2027-01-17');
      assert.equal(survivor.schedule.day_of_week, 6);
      assert.equal(new Date(survivor.expire_at).toISOString(), '2027-01-18T16:00:00.000Z');
    });

    it('merges rather than removes when the stated day has passed but the record is still running', async () => {
      const firstDay = activity({ description: 'Friday 18 December 2026' });
      const running = eventbrite({ schedule: { ...datedSchedule('2026-12-18', 5), end_date: '2026-12-27' } });
      const { adapter, stored } = await repair([firstDay, running]);
      assert.equal(adapter.activities.size, 1);
      assert.deepEqual(stored(firstDay.id).source_keys, bothKeys);
      assert.equal(stored(firstDay.id).schedule.end_date, '2026-12-27');
    });

    it('leaves one Activity when several weekly copies describe the same one-off', async () => {
      const copy = activity({ source: 'organizer_website', source_id: 'copy', created_at: '2026-12-21T00:00:00.000Z' });
      const { adapter, stored } = await repair([copy, activity(), eventbrite()]);
      assert.equal(adapter.activities.size, 1);
      assert.deepEqual(stored('venue_website_hybrid').source_keys, ['eventbrite_900', 'organizer_website_copy', 'venue_website_hybrid']);
    });

    it('does not merge into a genuine weekly Activity', async () => {
      const weekly = activity({ source_id: 'weekly', title: 'Hybrid Minds Perth', description: 'Every Friday.' });
      const { stored } = await repair([weekly, activity()]);
      assert.deepEqual(stored(weekly.id), weekly);
      assert.equal(stored('venue_website_hybrid').schedule.start_date, '2027-03-05');
    });

    it('keeps the fields an Admin curated on either record', async () => {
      const weekly = activity({
        title: 'Hybrid Minds (Admin title)',
        curated_fields: ['title']
      });
      const correct = eventbrite({
        cost: { is_free: false, display_price: '$75 (Admin price)' },
        created_at: '2026-12-01T00:00:00.000Z',
        curated_fields: ['cost']
      });
      const { stored } = await repair([weekly, correct]);
      const survivor = stored('eventbrite_900');
      assert.equal(survivor.title, 'Hybrid Minds (Admin title)');
      assert.equal(survivor.cost.display_price, '$75 (Admin price)');
      assert.deepEqual([...survivor.curated_fields].sort(), ['cost', 'title']);
    });
  });

  it('clears duplicate flags pointing at a removed Activity without touching other flags', async () => {
    const removed = activity({ description: 'Friday 18 December 2026' });
    const flagged = (id, candidate) => activity({
      source_id: id, title: 'Social Volleyball', description: 'Every Friday',
      needs_review: true, review_reason: 'possible_duplicate', duplicate_candidate_id: candidate
    });
    const unrelated = flagged('unrelated', 'purged_by_ttl');
    const { stored } = await repair([removed, flagged('dependent', removed.id), unrelated]);

    assert.equal(stored('venue_website_dependent').duplicate_candidate_id, null);
    assert.equal(stored('venue_website_dependent').needs_review, false);
    assert.equal(stored('venue_website_dependent').schedule.recurrence, 'weekly');
    assert.deepEqual(stored(unrelated.id), unrelated);
  });

  it('finds nothing further to change on a second run', async () => {
    const activities = [
      activity(),
      activity({ source: 'eventbrite', source_id: '900', schedule: datedSchedule('2027-03-05', 5) }),
      activity({ source_id: 'future', title: 'Kidchella', description: 'Thursday 31 December', schedule: { day_of_week: 4 } }),
      activity({ source_id: 'past', title: 'Old Gig', description: 'Friday 18 December 2026' }),
      activity({ source_id: 'undated', title: 'Farewell party', description: '', schedule: { day_of_week: 3 } }),
      activity({ source_id: 'weekly', title: 'Social Volleyball', description: 'Every Friday' })
    ];
    const first = await repair(activities);
    assert.deepEqual(first.summary.repairs.map(({ action }) => action).sort(), ['correct', 'flag', 'merge', 'remove']);

    const second = await repair([], { adapter: createMemoryFirestoreAdapter({ activities: [...first.adapter.activities.values()] }) });
    assert.deepEqual(second.summary.repairs, []);
    assert.deepEqual(second.writes, []);
  });

  it('fails when Firestore rejects the writes', async () => {
    const adapter = createMemoryFirestoreAdapter({ activities: [activity()] });
    adapter.batchApplyActivityDeduplication = async () => ({ updated: 0, deleted: 0, failed: 1, errors: [new Error('quota exceeded')] });
    await assert.rejects(repair([], { adapter }), /1 failed Firestore writes: quota exceeded/);
  });

  it('is registered as an npm script', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['repair:one-offs'], 'node src/repair-one-offs-cli.js');
  });
});
