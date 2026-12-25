import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { main } from '../src/repair-venues-cli.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

const GYM = { id: 'venue_jetts', name: 'Jetts Victoria Park', address: '828 Albany Hwy, East Victoria Park WA 6101', coordinates: { lat: -31.98414, lng: 115.90333 }, geohash: 'qd66j3qnz', google_place_id: 'place_gym' };
const CENTRE = { id: 'venue_vpcc', name: 'Victoria Park Community Centre', address: '248 Gloucester St, East Victoria Park WA 6101, Australia', coordinates: { lat: -31.98364, lng: 115.89895 }, geohash: 'qd66j3e1c', google_place_id: 'place_centre' };
const LIBRARY = { id: 'venue_library', name: 'Victoria Park Library', address: '27 Sussex St, East Victoria Park WA 6101, Australia', coordinates: { lat: -31.98115, lng: 115.90385 }, geohash: 'qd66j3w00', google_place_id: 'place_library' };

const snapshot = ({ id, name, coordinates, geohash, google_place_id }) => ({ id, name, coordinates, geohash, google_place_id });
const pageUrl = id => `https://events.humanitix.com/${id}`;

function activity(id, overrides = {}) {
  return {
    id: `humanitix_${id}`,
    source: 'humanitix',
    source_id: id,
    source_url: pageUrl(id),
    raw_source_url: pageUrl(id),
    title: 'nom! Families',
    organizer: { id: 'org_foodbank', name: 'Foodbank' },
    venue: snapshot(GYM),
    needs_review: false,
    review_reason: null,
    created_at: '2026-12-07T00:00:00.000Z',
    updated_at: '2026-12-07T00:00:00.000Z',
    ...overrides
  };
}

function page(...venues) {
  const events = venues.map(({ name, address }) => ({
    '@type': 'Event',
    name: 'nom! Families',
    location: { '@type': 'Place', name, address: { '@type': 'PostalAddress', streetAddress: address, addressLocality: 'East Victoria Park' } }
  }));
  return `<html><script type="application/ld+json">${JSON.stringify(events)}</script></html>`;
}

async function repair(activities, { pages = {}, argv = ['--venue=venue_jetts', '--apply'], venues = [GYM, CENTRE], placesVenueLookup = null, failOn, onFetch } = {}) {
  const adapter = createMemoryFirestoreAdapter({ activities, venues, organizers: [{ id: 'org_foodbank', name: 'Foodbank' }], failOn });
  const lines = [];
  const log = line => lines.push(line);
  const fetched = [];
  const run = main(argv, {}, {
    adapter,
    placesVenueLookup,
    delayMs: 0,
    logger: { log, warn: log, error: log },
    fetchFn: async (url) => {
      fetched.push(url);
      onFetch?.(adapter, url.split('/').pop());
      const html = pages[url];
      if (html instanceof Error) throw html;
      return { ok: html !== undefined, status: html === undefined ? 404 : 200, text: async () => html ?? '' };
    }
  });
  const error = await run.then(() => null, err => err);
  return {
    error,
    fetched,
    report: lines.join('\n'),
    writes: adapter.calls.filter(call => !call.method.startsWith('scan')).map(call => call.method),
    stored: id => adapter.activities.get(`humanitix_${id}`),
    venue: id => adapter.venues.get(id)
  };
}

describe('Repair of Activities stored at the wrong Venue', () => {
  it('previews by default: writes nothing and lists each change', async () => {
    for (const argv of [['--venue=venue_jetts'], ['--venue=venue_jetts', '--apply', '--dry-run']]) {
      const { writes, report } = await repair([activity('a')], { argv, pages: { [pageUrl('a')]: page(CENTRE) } });
      assert.deepEqual(writes, []);
      assert.match(report, /DRY-RUN/);
      assert.match(report, /humanitix_a \| nom! Families/);
      assert.match(report, /Jetts Victoria Park -> Victoria Park Community Centre/);
    }
  });

  it('moves an approved Activity to the Venue its source page states, changing nothing else', async () => {
    const { stored } = await repair([activity('a')], { pages: { [pageUrl('a')]: page(CENTRE) } });
    assert.deepEqual(stored('a'), { ...activity('a'), venue: snapshot(CENTRE) });
  });

  it('settles a Venue review but keeps any other review reason', async () => {
    const pages = { [pageUrl('a')]: page(CENTRE), [pageUrl('b')]: page(CENTRE) };
    const { stored } = await repair([
      activity('a', { needs_review: true, review_reason: 'uncertain_venue_match' }),
      activity('b', { needs_review: true, review_reason: 'possible_duplicate', duplicate_candidate_id: 'victoria_park_2012' })
    ], { pages });
    assert.equal(stored('a').needs_review, false);
    assert.equal(stored('a').review_reason, null);
    assert.equal(stored('b').review_reason, 'possible_duplicate');
    assert.equal(stored('b').duplicate_candidate_id, 'victoria_park_2012');
    assert.equal(stored('b').venue.id, 'venue_vpcc');
  });

  it('stores a Venue that Google Places had to find', async () => {
    const placesVenueLookup = { lookupVenue: async () => ({ status: 'created', venue: LIBRARY, isNew: true }) };
    const { stored, venue } = await repair([activity('a')], { pages: { [pageUrl('a')]: page(LIBRARY) }, placesVenueLookup });
    assert.equal(stored('a').venue.id, 'venue_library');
    assert.equal(venue('venue_library').name, 'Victoria Park Library');
  });

  it('leaves and reports an Activity whose page gives no single Venue that can be matched', async () => {
    const pages = {
      [pageUrl('down')]: new Error('timeout'),
      [pageUrl('silent')]: '<html></html>',
      [pageUrl('two')]: page(CENTRE, LIBRARY),
      [pageUrl('unknown')]: page(LIBRARY)
    };
    const ids = ['down', 'missing', 'silent', 'two', 'unknown'];
    const { stored, writes, report } = await repair(ids.map(id => activity(id)), { pages });
    assert.deepEqual(writes, []);
    for (const id of ids) {
      assert.equal(stored(id).venue.id, 'venue_jetts');
      assert.match(report, new RegExp(`humanitix_${id} \\|`));
    }
  });

  it('leaves an Activity whose page confirms the stored Venue, or whose Venue an Admin set', async () => {
    const { writes, report } = await repair(
      [activity('right'), activity('curated', { curated_fields: ['venue.name'] })],
      { pages: { [pageUrl('right')]: page(GYM), [pageUrl('curated')]: page(CENTRE) } }
    );
    assert.deepEqual(writes, []);
    assert.match(report, /kept, Admin-curated/);
  });

  it('reads only the Activities at the given Venue, and needs one that exists', async () => {
    const elsewhere = activity('elsewhere', { venue: snapshot(CENTRE) });
    const { fetched } = await repair([elsewhere, activity('a')], { pages: { [pageUrl('a')]: page(CENTRE) } });
    assert.deepEqual(fetched, [pageUrl('a')]);
    for (const argv of [['--apply'], ['--venue=venue_typo', '--apply']]) {
      const { error, writes } = await repair([activity('a')], { argv });
      assert.match(error.message, /--venue/);
      assert.deepEqual(writes, []);
    }
  });

  it('keeps edits an Admin makes while the source pages are being read', async () => {
    const edits = {
      a: { title: 'Renamed', curated_fields: ['title'] },
      b: { venue: { ...snapshot(GYM), name: 'Level 1' }, curated_fields: ['venue.name'] }
    };
    const { stored } = await repair([activity('a'), activity('b')], {
      pages: { [pageUrl('a')]: page(CENTRE), [pageUrl('b')]: page(CENTRE) },
      onFetch: (adapter, id) => adapter.activities.set(`humanitix_${id}`, activity(id, edits[id]))
    });
    assert.equal(stored('a').title, 'Renamed');
    assert.equal(stored('a').venue.id, 'venue_vpcc');
    assert.equal(stored('b').venue.name, 'Level 1');
  });

  it('fails when Firestore rejects the writes', async () => {
    const { error } = await repair([activity('a')], {
      pages: { [pageUrl('a')]: page(CENTRE) },
      failOn: { batchApplyActivityDeduplication: new Error('denied') }
    });
    assert.match(error.message, /denied/);
  });

  it('is registered as an npm script', async () => {
    const { scripts } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(scripts['repair:venues'], 'node src/repair-venues-cli.js');
  });
});
