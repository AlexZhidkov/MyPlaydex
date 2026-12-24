import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findCouncilByName, findCouncilBySource, findCouncilByUrl } from '../src/councils.js';
import { runCrawlerHarness } from '../src/crawler-runner.js';
import { BASSENDEAN_CONFIG } from '../src/crawlers/bassendean-crawler.js';
import { CAMBRIDGE_CONFIG } from '../src/crawlers/cambridge-crawler.js';
import { COCKBURN_CONFIG } from '../src/crawlers/cockburn-crawler.js';
import { FREMANTLE_CONFIG } from '../src/crawlers/fremantle-crawler.js';
import { GOSNELLS_CONFIG } from '../src/crawlers/gosnells-crawler.js';
import { JOONDALUP_CONFIG } from '../src/crawlers/joondalup-crawler.js';
import { NEDLANDS_CONFIG } from '../src/crawlers/nedlands-crawler.js';
import { ROCKINGHAM_CONFIG } from '../src/crawlers/rockingham-crawler.js';
import { STIRLING_CONFIG } from '../src/crawlers/stirling-crawler.js';
import { SWAN_CONFIG } from '../src/crawlers/swan-crawler.js';
import { VICTORIA_PARK_CONFIG } from '../src/crawlers/victoria-park-crawler.js';
import { VINCENT_CONFIG } from '../src/crawlers/vincent-crawler.js';
import { WANNEROO_CONFIG } from '../src/crawlers/wanneroo-crawler.js';
import { matchOrganizerCandidate } from '../src/entity-matcher.js';
import { runOrganizerEnricher } from '../src/organizer-enricher.js';
import { selectDripOrganizerTargets } from '../src/organizer-website-sync.js';
import { isOwnOrganizerWebsite } from '../src/organizer-website-policy.js';
import { extractCanonicalEntities, sanitizeActivity, sanitizeOrganizer } from '../src/sanitizer.js';
import { createVenueResolver } from '../src/venue-resolver.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

const quietLogger = { log() {}, warn() {}, error() {} };

const MIDLAND_ARTS_CENTRE = {
  id: 'venue_midland_junction_arts_centre',
  name: 'Midland Junction Arts Centre',
  coordinates: { lat: -31.8893, lng: 116.0107 },
  geohash: 'qd68n0000'
};
const TITANS = {
  id: 'org_swan_city_titans_incorporated',
  name: 'Swan City Titans Incorporated',
  website: 'https://www.sctitans.com.au/',
  coordinates: { lat: -31.89, lng: 116.0 }
};
const ROLLERS = {
  id: 'org_joondalup_city_rollers',
  name: 'Joondalup City Rollers',
  website: null,
  coordinates: { lat: -31.7456, lng: 115.766 }
};

async function crawl(item, { organizers = [], venues = [] } = {}) {
  const adapter = createMemoryFirestoreAdapter({ organizers, venues });
  await runCrawlerHarness({
    crawlers: [{ name: item.source, fetchListings: async () => [item] }],
    adapter,
    logger: quietLogger,
    options: { skipUrlVerification: true }
  });
  return { adapter, activity: [...adapter.activities.values()][0] };
}

function councilItem(overrides) {
  return {
    category: 'arts',
    start_time: '2027-02-10T18:00:00+08:00',
    verified: true,
    ...overrides
  };
}

const LIFE_DRAWING = councilItem({
  source: 'swan',
  source_id: '21664',
  title: 'Life Drawing with David Leith',
  venue_name: 'Midland Junction Arts Centre',
  fallbackCentroid: { lat: -31.8906, lng: 116.0028 },
  source_url: 'https://www.swan.wa.gov.au/explore-and-do/events/life-drawing-with-david-leith',
  organizer: { id: 'org_city_of_swan', name: 'City of Swan', website: 'https://www.swan.wa.gov.au' }
});
const DICE_CLUB = councilItem({
  source: 'joondalup',
  source_id: 'dice',
  title: 'Dice adventure club',
  venue_name: 'Whitford Public Library',
  coordinates: { lat: -31.7956, lng: 115.7527 },
  source_url: 'https://www.joondalup.wa.gov.au/whats-on/events-calendar/dice-adventure-club',
  organizer: { id: 'org_city_of_joondalup', name: 'City of Joondalup', website: 'https://www.joondalup.wa.gov.au' }
});

describe('Crediting the Organizer named by the source (Issue #143)', () => {
  it('credits "Life Drawing with David Leith" to the City of Swan, not Swan City Titans', async () => {
    const { adapter, activity } = await crawl(LIFE_DRAWING, { organizers: [TITANS], venues: [MIDLAND_ARTS_CENTRE] });
    assert.deepEqual(activity.organizer, { id: 'org_city_of_swan', name: 'City of Swan' });
    assert.equal(adapter.organizers.get('org_city_of_swan').website, 'https://www.swan.wa.gov.au');
    assert.deepEqual(adapter.organizers.get(TITANS.id), TITANS);
  });

  it('credits "Dice adventure club" to the City of Joondalup and leaves the Rollers record alone', async () => {
    const { adapter, activity } = await crawl(DICE_CLUB, { organizers: [ROLLERS] });
    assert.deepEqual(activity.organizer, { id: 'org_city_of_joondalup', name: 'City of Joondalup' });
    assert.deepEqual(adapter.organizers.get(ROLLERS.id), ROLLERS);
  });

  it('keeps the source name unlinked and asks for review when a match is uncertain, even once the Venue is resolved', async () => {
    const titansGridiron = { ...LIFE_DRAWING, source: 'eventbrite', organizer: { name: 'Swan City Titans Gridiron', website: 'https://wrong.example.org' } };
    const { adapter, activity } = await crawl(titansGridiron, { organizers: [TITANS], venues: [MIDLAND_ARTS_CENTRE] });
    assert.equal(activity.venue.id, MIDLAND_ARTS_CENTRE.id);
    assert.deepEqual(activity.organizer, { id: null, name: 'Swan City Titans Gridiron' });
    assert.equal(activity.needs_review, true);
    assert.equal(activity.review_reason, 'uncertain_organizer_match');
    assert.deepEqual([...adapter.organizers.values()], [TITANS]);
  });

  it('does not write to the uncertain candidate when the Venue is what gets flagged', async () => {
    const unknownVenue = { ...DICE_CLUB, organizer: { name: 'City Rollers', website: 'https://www.joondalup.wa.gov.au' } };
    const { adapter, activity } = await crawl(unknownVenue, { organizers: [ROLLERS] });
    assert.equal(activity.review_reason, 'unmatched_venue');
    assert.deepEqual(activity.organizer, { id: null, name: 'City Rollers' });
    assert.deepEqual([...adapter.organizers.values()], [ROLLERS]);
  });

  it('matches a council only to a record with its own name', () => {
    const candidates = [
      ['City of Rockingham', 'ROCKINGHAM CITY FC INC'],
      ['City of Fremantle', 'City of Fremantle - Fremantle Leisure Centre'],
      ['City of Perth', 'City of South Perth']
    ];
    for (const [council, other] of candidates) {
      assert.equal(matchOrganizerCandidate({ name: council }, [{ id: 'org_other', name: other }]).status, 'unmatched', `${council} / ${other}`);
      assert.equal(matchOrganizerCandidate({ name: council }, [{ id: 'org_other', name: other }, { id: 'org_own', name: council.toUpperCase() }]).candidate.id, 'org_own');
    }
  });

  it('still matches across legal suffixes, case and punctuation', () => {
    const pairs = [
      ['Swan City Titans', 'Swan City Titans Incorporated'],
      ['Perth Glory Football', 'PERTH GLORY FOOTBALL PTY LTD'],
      ['St. Mary\'s Netball Club, Inc.', 'St Mary s Netball Club'],
      ['The City of Swan', 'City of Swan']
    ];
    for (const [sourceName, catalogName] of pairs) {
      const match = matchOrganizerCandidate({ name: sourceName }, [{ id: 'org_own', name: catalogName }]);
      assert.equal(match.status, 'matched', `${sourceName} / ${catalogName}`);
    }
  });
});

describe('Uncertain Organizer matches after the first crawl (Issue #143)', () => {
  const GRIDIRON = { ...DICE_CLUB, source: 'visit_perth', organizer: { name: 'Swan City Titans Gridiron' } };

  it('replaces a wrong credit from an earlier crawl that a Venue review reason had hidden', async () => {
    const { adapter, activity } = await crawl(GRIDIRON, { organizers: [TITANS] });
    adapter.activities.set(activity.id, { ...activity, organizer: { id: TITANS.id, name: TITANS.name } });
    await runCrawlerHarness({
      crawlers: [{ name: 'visit_perth', fetchListings: async () => [GRIDIRON] }],
      adapter,
      logger: quietLogger,
      options: { skipUrlVerification: true }
    });
    assert.equal(adapter.activities.get(activity.id).review_reason, 'unmatched_venue');
    assert.deepEqual(adapter.activities.get(activity.id).organizer, { id: null, name: 'Swan City Titans Gridiron' });
  });

  it("does not place an Activity at the uncertain candidate's location", async () => {
    const { coordinates, venue_name, ...unplaced } = GRIDIRON;
    const resolver = createVenueResolver({ organizersCatalog: [TITANS] });
    assert.equal((await resolver.resolveActivity(unplaced)).status, 'unresolved');
    const certain = await resolver.resolveActivity({ ...unplaced, organizer: { name: 'Swan City Titans Inc' } });
    assert.deepEqual(certain.activity.venue.coordinates, TITANS.coordinates);
  });
});

describe('Councils (Issue #143)', () => {
  it('are recognised by the source, name and website their crawlers use', () => {
    const configs = [
      BASSENDEAN_CONFIG, CAMBRIDGE_CONFIG, COCKBURN_CONFIG, FREMANTLE_CONFIG, GOSNELLS_CONFIG, JOONDALUP_CONFIG, NEDLANDS_CONFIG,
      ROCKINGHAM_CONFIG, STIRLING_CONFIG, SWAN_CONFIG, VICTORIA_PARK_CONFIG, VINCENT_CONFIG, WANNEROO_CONFIG
    ];
    for (const { source, defaultOrganizer } of configs) {
      const council = findCouncilBySource(source);
      assert.equal(council?.name, defaultOrganizer.name, source);
      assert.equal(findCouncilByName(defaultOrganizer.name), council, source);
      assert.equal(findCouncilByUrl(defaultOrganizer.website), council, source);
    }
  });
});

describe("An Organizer's own website (Issue #143)", () => {
  const PARKRUN_EVENT = 'https://www.facebook.com/events/1501354238548544/';
  const birthday = {
    source: 'facebook',
    source_id: '1501354238548544',
    title: 'Bibra Lake parkrun is turning 12!',
    organizer: { name: 'Bibra Lake parkrun' },
    coordinates: { lat: -32.0876, lng: 115.8218 },
    start_time: '2027-01-30T08:00:00+08:00',
    source_url: PARKRUN_EVENT,
    verified: true
  };

  it("does not take an Activity's link as the Organizer's website", () => {
    const { organizer } = extractCanonicalEntities(sanitizeActivity(birthday), birthday);
    assert.equal(organizer.name, 'Bibra Lake parkrun');
    assert.equal(organizer.website, null);
    assert.equal(organizer.contact.facebook, null);
    assert.equal(organizer.source_url, PARKRUN_EVENT);
  });

  it('does not store a website that belongs to a council, a Venue or an unrelated site', () => {
    const cases = [
      ['Joondalup City Rollers', 'https://www.joondalup.wa.gov.au/whats-on/events-calendar/family-history-help'],
      ['Gosnells City Football Club', 'https://www.gosnells.wa.gov.au'],
      ['Bibra Lake parkrun', 'https://therechabite.com.au/whats-on/'],
      ['Cannington Bingo', 'https://optusstadium.com.au/whats-on'],
      ['Bibra Lake parkrun', PARKRUN_EVENT],
      ['Bibra Lake parkrun', 'https://m.facebook.com/events/173-gildercliffe-st/yoga/2341887336030019/'],
      ['AMMA Gym Muay Thai', 'https://events.humanitix.com/play-date'],
      ['Curtin STEM Outreach', 'https://premier.ticketek.com.au/Shows/Show.aspx?sh=MJSHOWPE27'],
      ['Celebrate WA', 'https://likeit-loveit.com/au/events/r-and-b-fest-the-court-59/summer-bbq'],
      ['Elizabeth Quay', 'https://www.visitperth.com/events/25-steak-frites-thursdays'],
      ['Freo Touch', 'https://www.eventbrite.com.au/e/touch-carnival-tickets-123'],
      ['Perth Social Racquets', 'https://www.meetup.com/perth-social-racquets/events/312312069/']
    ];
    for (const [name, website] of cases) {
      assert.equal(isOwnOrganizerWebsite(website, name), false, `${name} / ${website}`);
      const stored = sanitizeOrganizer({ id: 'org_x', name, website, coordinates: { lat: -31.95, lng: 115.86 } });
      assert.equal(stored.website, null, `${name} / ${website}`);
      const raw = { ...birthday, organizer: { name, website } };
      assert.equal(extractCanonicalEntities(sanitizeActivity(raw), raw).organizer.website, null, `${name} / ${website}`);
    }
  });

  it('accepts the websites Organizers do own', () => {
    const cases = [
      ['Swan City Titans Incorporated', 'https://www.sctitans.com.au/'],
      ['City of Swan', 'https://www.swan.wa.gov.au'],
      ['City of Gosnells - Leisure World Swim School', 'https://www.gosnells.wa.gov.au/Lifestyle/Leisure_World'],
      ['Leisurepark - City of Stirling', 'http://www.stirling.wa.gov.au/home/recreation/Leisurepark/'],
      ['The Rechabite', 'https://therechabite.com.au/'],
      ['Rechabite Hall', 'https://therechabite.com.au/whats-on/'],
      ['Australian Army Cadets Western Australia', 'https://www.armycadets.gov.au/'],
      ['Alkimos Tigers', 'https://www.facebook.com/AlkimosTigers'],
      ['Freo Touch', 'https://www.eventbrite.com.au/o/freo-touch-99001'],
      ['Perth Social Racquets', 'https://www.meetup.com/perth-social-racquets'],
      ['Events Club', 'https://eventsclub.org.au/events/'],
      ['Midland Cycle Club Inc', 'https://www.midlandcycleclub.com.au/events/open-day'],
      ['Frontier Touring', 'https://www.frontiertouring.com/']
    ];
    for (const [name, website] of cases) {
      assert.equal(isOwnOrganizerWebsite(website, name), true, `${name} / ${website}`);
    }
  });

  it("does not crawl The Rechabite's website on behalf of Bibra Lake parkrun", async () => {
    const parkrun = { id: 'org_bibra_lake_parkrun', name: 'Bibra Lake parkrun', website: 'https://therechabite.com.au/event/studio-224/' };
    const titans = { id: TITANS.id, name: TITANS.name, website: TITANS.website };
    const targets = await selectDripOrganizerTargets({ organizersCatalog: [parkrun, titans] });
    assert.deepEqual(targets.map(target => target.organizer.id), [TITANS.id]);
  });

  it("does not take a club's Facebook Page from its council's website", async () => {
    const adapter = createMemoryFirestoreAdapter({
      organizers: [{ id: 'org_gosnells_city_football_club', name: 'Gosnells City Football Club', website: 'https://www.gosnells.wa.gov.au' }]
    });
    const summary = await runOrganizerEnricher({
      adapter,
      fetchFn: async () => new Response('<a href="https://www.facebook.com/CityofGosnells">Facebook</a>'),
      logger: quietLogger
    });
    assert.equal(summary.eligible, 0);
    assert.deepEqual(summary.updates, []);
  });
});
