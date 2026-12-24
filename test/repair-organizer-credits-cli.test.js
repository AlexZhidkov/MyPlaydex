import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { main } from '../src/repair-organizer-credits-cli.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

const CITY_OF_SWAN = { id: 'org_city_of_swan', name: 'City of Swan', website: 'https://www.swan.wa.gov.au' };
const TITANS = { id: 'org_titans', name: 'Swan City Titans Incorporated', website: 'https://www.sctitans.com.au/' };
const ROLLERS = {
  id: 'org_rollers',
  name: 'Joondalup City Rollers',
  website: 'https://www.joondalup.wa.gov.au/whats-on/events-calendar/family-history-help',
  contact: { email: 'hi@rollers.example.org', phone: null, facebook: null }
};
const PARKRUN = { id: 'org_parkrun', name: 'Bibra Lake parkrun', website: 'https://www.facebook.com/events/1501354238548544/' };

function activity(source, sourceId, title, organizer, sourceUrl, overrides = {}) {
  const ref = { source, source_id: sourceId, source_key: `${source}_${sourceId}`, source_url: sourceUrl, raw_source_url: sourceUrl, verified: true };
  return {
    id: ref.source_key,
    ...ref,
    sources: [ref],
    source_keys: [ref.source_key],
    title,
    description: '',
    organizer: organizer && { id: organizer.id, name: organizer.name },
    needs_review: false,
    review_reason: null,
    created_at: '2026-12-14T00:00:00.000Z',
    updated_at: '2026-12-14T00:00:00.000Z',
    ...overrides
  };
}

const lifeDrawing = overrides => activity('swan', '21664', 'Life Drawing with David Leith', TITANS, 'https://www.swan.wa.gov.au/explore-and-do/events/life-drawing', overrides);
const diceClub = overrides => activity('joondalup', 'dice', 'Dice adventure club', ROLLERS, 'https://www.joondalup.wa.gov.au/whats-on/dice', overrides);
const goldenHour = overrides => activity('organizer_website', 'golden', 'Golden Hour', PARKRUN, 'https://therechabite.com.au/event/golden-hour/', overrides);
const craigDavid = overrides => activity('organizer_website', 'craig', 'Craig David', PARKRUN, 'https://www.ticketmaster.com.au/craig-david/event/1', overrides);

async function repair(activities, { organizers = [CITY_OF_SWAN, TITANS, ROLLERS, PARKRUN], argv = ['--apply'], adapter } = {}) {
  const store = adapter ?? createMemoryFirestoreAdapter({ activities, organizers });
  const lines = [];
  const logger = { log: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) };
  const summary = await main(argv, {}, { adapter: store, logger });
  return {
    adapter: store,
    summary,
    report: lines.join('\n'),
    writes: store.calls.filter(call => !call.method.startsWith('scan')),
    stored: id => store.activities.get(id),
    organizer: id => store.organizers.get(id)
  };
}

describe('Repair of wrong Organizer credits and websites (Issue #143)', () => {
  it('previews by default: writes nothing and lists each change', async () => {
    for (const argv of [[], ['--apply', '--dry-run']]) {
      const { writes, report } = await repair([lifeDrawing(), goldenHour()], { argv });
      assert.deepEqual(writes, []);
      assert.match(report, /DRY-RUN/);
      assert.match(report, /swan_21664 \| Life Drawing with David Leith/);
      assert.match(report, /Swan City Titans Incorporated -> City of Swan/);
      assert.match(report, /Bibra Lake parkrun -> no Organizer/);
      assert.match(report, /org_rollers \| Joondalup City Rollers/);
      assert.match(report, /family-history-help/);
    }
  });

  it('credits a council Activity to its council, changing nothing else', async () => {
    const { stored } = await repair([lifeDrawing()]);
    assert.deepEqual(stored('swan_21664'), { ...lifeDrawing(), organizer: { id: 'org_city_of_swan', name: 'City of Swan' } });
  });

  it('names the council unlinked, for review, when it has no Organizer record', async () => {
    const { stored } = await repair([diceClub()]);
    const repaired = stored('joondalup_dice');
    assert.deepEqual(repaired.organizer, { id: null, name: 'City of Joondalup' });
    assert.equal(repaired.needs_review, true);
    assert.equal(repaired.review_reason, 'unmatched_organizer');
  });

  it('settles an Organizer review but keeps any other review reason', async () => {
    const uncertain = lifeDrawing({ needs_review: true, review_reason: 'uncertain_organizer_match' });
    assert.equal((await repair([uncertain])).stored('swan_21664').needs_review, false);
    const unmatched = lifeDrawing({ needs_review: true, review_reason: 'unmatched_organizer' });
    assert.equal((await repair([unmatched])).stored('swan_21664').review_reason, null);
    const venue = lifeDrawing({ needs_review: true, review_reason: 'unmatched_venue' });
    assert.equal((await repair([venue])).stored('swan_21664').review_reason, 'unmatched_venue');
  });

  it("removes the credit for a Venue's own show, as Venue syncs do", async () => {
    const { stored } = await repair([goldenHour()]);
    assert.deepEqual(stored('organizer_website_golden'), { ...goldenHour(), organizer: null });
  });

  it("removes it too when a Facebook copy was merged in later", async () => {
    const facebookRef = { source: 'facebook', source_id: '9', source_key: 'facebook_9', source_url: 'https://www.facebook.com/events/9', raw_source_url: null, verified: true };
    const merged = goldenHour();
    merged.sources.push(facebookRef);
    merged.source_keys.unshift(facebookRef.source_key);
    const { stored } = await repair([merged]);
    assert.equal(stored(merged.id).organizer, null);
  });

  it("removes and flags credits that came from crawling a website that was never the Organizer's", async () => {
    const { stored } = await repair([craigDavid()]);
    const repaired = stored('organizer_website_craig');
    assert.equal(repaired.organizer, null);
    assert.equal(repaired.needs_review, true);
    assert.equal(repaired.review_reason, 'unmatched_organizer');
  });

  it('leaves credits that have other support', async () => {
    const parkrunBirthday = activity('organizer_website', 'birthday', 'Bibra Lake parkrun is turning 12!', PARKRUN, PARKRUN.website);
    const facebookEvent = activity('facebook', '1', 'Kids Xmas costume run!', PARKRUN, 'https://www.facebook.com/events/1');
    const ownSite = activity('organizer_website', 'own', 'Tryouts', TITANS, 'https://www.sctitans.com.au/tryouts');
    const ownTicketLink = activity('organizer_website', 'tickets', 'Season opener', TITANS, 'https://www.ticketmaster.com.au/opener/event/2');
    const namedByCouncil = activity('swan', '2', 'Netball', { id: 'org_guildford', name: 'Guildford Netball Club' }, 'https://www.swan.wa.gov.au/netball');
    const { writes } = await repair(
      [parkrunBirthday, facebookEvent, ownSite, ownTicketLink, namedByCouncil],
      { organizers: [CITY_OF_SWAN, TITANS, { ...PARKRUN, website: null }] }
    );
    assert.deepEqual(writes, []);
    const { stored } = await repair([parkrunBirthday, facebookEvent]);
    assert.deepEqual(stored(parkrunBirthday.id), parkrunBirthday);
    assert.deepEqual(stored(facebookEvent.id), facebookEvent);
  });

  it("keeps a credit found on a site named after the Organizer, although its stored website is wrong", async () => {
    const clubs = [
      ['Royal Perth Yacht Club of Western Australia (Inc)', 'https://rpyc.com.au/calendar'],
      ['MIDLAND CYCLE CLUB INC', 'https://www.midlandcycleclub.com.au/rides'],
      ['Secret Harbour Golf Club Ltd', 'http://www.secretsgolf.com.au/Whats-On']
    ].map(([name, url], index) => ({ organizer: { id: `org_${index}`, name, website: PARKRUN.website }, url }));
    const activities = clubs.map(({ organizer, url }) => activity('organizer_website', organizer.id, 'Weekly social', organizer, url));
    const { stored, organizer } = await repair(activities, { organizers: clubs.map(club => club.organizer) });
    for (const original of activities) assert.deepEqual(stored(original.id), original);
    assert.equal(organizer('org_0').website, null);
  });

  it("clears only the website of an Organizer that does not own it", async () => {
    const { organizer } = await repair([]);
    assert.deepEqual(organizer('org_rollers'), { ...ROLLERS, website: null });
    assert.deepEqual(organizer('org_parkrun'), { ...PARKRUN, website: null });
    assert.deepEqual(organizer('org_titans'), TITANS);
    assert.deepEqual(organizer('org_city_of_swan'), CITY_OF_SWAN);
  });

  it('never changes what an Admin has curated, and says so', async () => {
    const curatedRollers = { ...ROLLERS, curated_fields: ['website'] };
    const curated = [lifeDrawing({ curated_fields: ['organizer.id', 'organizer.name'] }), goldenHour({ curated_fields: ['organizer'] })];
    const { writes, report } = await repair(curated, { organizers: [CITY_OF_SWAN, TITANS, curatedRollers] });
    assert.deepEqual(writes, []);
    assert.equal(report.match(/kept, Admin-curated/g).length, 3);
  });

  it('finds nothing further to change on a second run', async () => {
    const first = await repair([lifeDrawing(), diceClub(), goldenHour(), craigDavid()]);
    first.adapter.calls.length = 0;
    const second = await repair([], { adapter: first.adapter });
    assert.deepEqual(second.writes, []);
  });

  it('keeps the wrong websites, which are its evidence, when the credits could not be saved', async () => {
    const adapter = createMemoryFirestoreAdapter({ activities: [craigDavid()], organizers: [PARKRUN] });
    adapter.batchApplyActivityDeduplication = async () => ({ updated: 0, deleted: 0, failed: 1, errors: [new Error('quota exceeded')] });
    await assert.rejects(repair([], { adapter }), /1 failed Firestore writes: quota exceeded/);
    assert.equal(adapter.organizers.get('org_parkrun').website, PARKRUN.website);
  });

  it('is registered as an npm script', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['repair:organizer-credits'], 'node src/repair-organizer-credits-cli.js');
  });
});
