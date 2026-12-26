import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { main } from '../src/cleanup-timetabled-classes-cli.js';
import { filterCandidateUrls } from '../src/organizer-website-sync.js';
import { DEFAULT_PDF_TIMETABLE_SEEDS, isLeisureCentreTimetableUrl } from '../src/pdf-timetable-seeds.js';
import {
  ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
  ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION,
  filterAndNormalizeGeminiActivities
} from '../src/web-activity-extractor.js';
import { createMemoryFirestoreAdapter } from './helpers/memory-firestore-adapter.js';

const now = new Date('2026-12-26T10:00:00+08:00');
const CLUB_URL = 'https://www.club.example.com/programs';
const LEISURE_CENTRE_PDF = DEFAULT_PDF_TIMETABLE_SEEDS[0].url;

function extractTitles(items, scrapedUrl = CLUB_URL) {
  const rawItems = items.map(item => ({ weekday: 'Tuesday', start_time: '18:00', is_noise: false, confidence: 'high', ...item }));
  return filterAndNormalizeGeminiActivities(rawItems, { scrapedUrl, now }).map(({ title }) => title);
}

describe('Timetabled classes are not extracted from Organizer websites (ADR 0024)', () => {
  it('drops weekly classes and general access, and keeps weekly open sessions', () => {
    assert.deepEqual(extractTitles([
      { title: 'MMA Intermediate', session_type: 'class_or_training' },
      { title: 'General Gym Access and Classes', session_type: 'not_a_session' },
      { title: 'Social Tennis', session_type: 'open_session' }
    ]), ['Social Tennis']);
  });

  it('keeps dated classes, because only timetables are excluded', () => {
    const workshop = { title: 'Pottery Workshop', session_type: 'class_or_training', weekday: null, start_date: '2027-01-16' };
    assert.deepEqual(extractTitles([workshop]), ['Pottery Workshop']);
  });

  it('keeps classes from leisure-centre group fitness PDFs only', () => {
    const zumba = [{ title: 'Zumba', session_type: 'class_or_training' }];
    assert.deepEqual(extractTitles(zumba, LEISURE_CENTRE_PDF), ['Zumba']);
    assert.deepEqual(extractTitles(zumba, 'https://www.club.example.com/group-fitness-timetable.pdf'), []);
  });

  it('asks the model for the session type and to ignore opening hours', () => {
    const { properties, required } = ACTIVITY_EXTRACTION_RESPONSE_SCHEMA.properties.activities.items;
    assert.deepEqual(properties.session_type.enum, ['open_session', 'class_or_training', 'not_a_session']);
    assert.ok(required.includes('session_type'));
    assert.match(ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION, /Never take a weekday or time from opening hours/);
  });
});

describe('Class and timetable pages are not crawled (ADR 0024)', () => {
  it('skips them however deep they are', () => {
    const links = [
      'https://club.example.com/classes/',
      'https://club.example.com/classes/bootcamp/',
      'https://club.example.com/timetable',
      'https://club.example.com/programs/class-timetable',
      'https://club.example.com/classes-2',
      'https://club.example.com/social',
      'https://club.example.com/events/dance-classes-open-day'
    ];
    assert.deepEqual(filterCandidateUrls(links, 'https://club.example.com/'), [
      'https://club.example.com/events/dance-classes-open-day',
      'https://club.example.com/social'
    ]);
  });

  it('recognises every leisure-centre seed, and newer editions on the same hosts', () => {
    for (const { url } of DEFAULT_PDF_TIMETABLE_SEEDS) assert.ok(isLeisureCentreTimetableUrl(url), url);
    assert.ok(isLeisureCentreTimetableUrl('https://www.cockburnarc.com.au/files/2027/Group%20Fitness.pdf'));
    assert.equal(isLeisureCentreTimetableUrl('https://www.cockburnarc.com.au/files/swim-school.pdf'), false);
    assert.equal(isLeisureCentreTimetableUrl(null), false);
  });
});

function activity(id, title, { source = 'organizer_website', url = `https://www.club.example.com/${id}`, ...overrides } = {}) {
  const ref = { source, source_id: id, source_key: `${source}_${id}`, source_url: url, raw_source_url: url, verified: true };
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

function memoryStore() {
  const entries = new Map();
  return { read: async key => entries.get(key) ?? null, write: async (key, value) => { entries.set(key, value); } };
}

const PROBABILITIES = {
  Class: { open_session: 0.05, class_or_training: 0.9, not_a_session: 0.05 },
  Torn: { open_session: 0.06, class_or_training: 0.31, not_a_session: 0.63 },
  Maybe: { open_session: 0.3, class_or_training: 0.6, not_a_session: 0.1 },
  Social: { open_session: 0.9, class_or_training: 0.05, not_a_session: 0.05 }
};

/** Judges by the word in the title that PROBABILITIES lists; "Broken" fails. */
function fakeDecisionClient() {
  const inputs = [];
  return {
    inputs,
    async createDecision({ input }) {
      inputs.push(input);
      if (input.includes('Broken')) throw new Error('HTTP 429');
      const word = Object.keys(PROBABILITIES).find(key => input.includes(key));
      return { answers: { session_type: { probabilities: PROBABILITIES[word] } } };
    }
  };
}

async function cleanup(activities, {
  argv = [],
  adapter = createMemoryFirestoreAdapter({ activities }),
  judgementStore = memoryStore(),
  decisionClient = fakeDecisionClient()
} = {}) {
  const lines = [];
  const log = line => lines.push(line);
  const run = args => main(args, {}, { adapter, judgementStore, decisionClient, logger: { log, warn: log, error: log } });
  await run(argv);
  return {
    run,
    decisionClient,
    report: () => lines.join('\n'),
    remainingIds: () => [...adapter.activities.keys()],
    stored: id => adapter.activities.get(id),
    writes: () => adapter.calls.filter(call => !call.method.startsWith('scan'))
  };
}

describe('Cleanup of published timetabled classes (ADR 0024)', () => {
  it('previews by default, asking once per class however many days it runs', async () => {
    const result = await cleanup([activity('mon', 'Karate Class'), activity('tue', 'Karate Class'), activity('social', 'Social Tennis')]);
    assert.deepEqual(result.writes(), []);
    assert.equal(result.decisionClient.inputs.length, 2);
    assert.match(result.report(), /DRY-RUN/);
    assert.match(result.report(), /to remove: 2\n {2}Club\n {4}- Karate Class \(x2\)/);
    assert.match(result.report(), /Open sessions, kept: 1\n {2}Club\n {4}- Social Tennis/);
  });

  it('removes only what a preview judged, without asking again', async () => {
    const result = await cleanup([activity('karate', 'Karate Class'), activity('social', 'Social Tennis')]);
    await result.run(['--apply']);
    assert.deepEqual(result.remainingIds(), ['social']);
    assert.equal(result.decisionClient.inputs.length, 2);

    const unpreviewed = await cleanup([activity('karate', 'Karate Class')], { argv: ['--apply'] });
    assert.deepEqual(unpreviewed.remainingIds(), ['karate']);
    assert.deepEqual(unpreviewed.decisionClient.inputs, []);
    assert.match(unpreviewed.report(), /Not judged, kept: 1/);
  });

  it('removes one the model is torn over when both answers exclude it', async () => {
    const result = await cleanup([activity('torn', 'Torn')]);
    assert.match(result.report(), /to remove: 1/);
  });

  it('keeps unsure and failed judgements, and judges the failed ones next time', async () => {
    const result = await cleanup([activity('maybe', 'Maybe'), activity('broken', 'Broken Class')]);
    await result.run(['--apply']);
    assert.deepEqual(result.remainingIds(), ['maybe', 'broken']);
    assert.match(result.report(), /Unsure, kept: 1/);
    await result.run([]);
    assert.equal(result.decisionClient.inputs.filter(input => input.includes('Broken')).length, 2);
  });

  it('never judges dated, curated, leisure-centre or other-source Activities', async () => {
    const dated = activity('dated', 'Class');
    dated.schedule = { ...dated.schedule, recurrence: 'none', start_date: '2027-01-16' };
    const result = await cleanup([
      dated,
      activity('curated', 'Class', { curated_fields: ['title'] }),
      activity('pdf', 'Class', { url: LEISURE_CENTRE_PDF }),
      activity('council', 'Class', { source: 'joondalup' })
    ]);
    assert.deepEqual(result.decisionClient.inputs, []);
  });

  it('clears duplicate flags pointing at a removed class', async () => {
    const flagged = activity('flagged', 'Social Tennis', { needs_review: true, review_reason: 'possible_duplicate', duplicate_candidate_id: 'karate' });
    const result = await cleanup([activity('karate', 'Karate Class'), flagged]);
    await result.run(['--apply']);
    assert.equal(result.stored('flagged').duplicate_candidate_id, null);
    assert.equal(result.stored('flagged').needs_review, false);
  });

  it('fails when Firestore rejects the writes', async () => {
    const adapter = createMemoryFirestoreAdapter({ activities: [activity('karate', 'Karate Class')] });
    adapter.batchApplyActivityDeduplication = async () => ({ updated: 0, deleted: 0, failed: 1, errors: [new Error('quota exceeded')] });
    const result = await cleanup([], { adapter });
    await assert.rejects(result.run(['--apply']), /1 failed Firestore writes: quota exceeded/);
  });

  it('is registered as an npm script', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['cleanup:timetabled-classes'], 'node src/cleanup-timetabled-classes-cli.js');
  });
});
