import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION,
  extractJsonLdWebsiteActivities,
  filterAndNormalizeGeminiActivities
} from '../src/web-activity-extractor.js';

const now = new Date('2026-12-24T10:00:00+08:00');
const scrapedUrl = 'https://www.club.example.com/events';

const HOURS_TITLES = [
  'The Cruising Yacht Club of WA Office Hours',
  'Nedlands Yacht Club Office Hours',
  'Adrenaline Vault Belmont Opening Hours - Thursday',
  'Adrenaline Vault Belmont Opening Hours',
  'Opening Hours',
  'Club Opening Times: Monday to Friday',
  'Bar Trading Hours (Sat & Sun)',
  'Reception Hours 9am - 5pm',
  'Christmas Opening Hours 24 December 2026',
  'Opening Hours: Christmas Eve',
  'Opening Hours - Adrenaline Vault Belmont',
  'Trading Hours at the Clubhouse',
  'Office-Hours [Thursday].',
  'Office Hours (Closed Good Friday)'
];

const ACTIVITY_TITLES = [
  'Season Opening Regatta',
  'Exhibition Opening',
  'Saints Club Open Day',
  'Open Gym',
  'Friday Happy Hour',
  'Seniors Adult Lunch Hour Karate - Monday',
  'Outside School Hours Care - After School Care',
  'Library Quiet Hours',
  '24 parkruns in 24 hours WA Edition',
  'After Office Hours Social Tennis',
  'Social Tennis After Office Hours',
  'Office Hours Comedy Night',
  'Guided Tour During Opening Hours',
  'Climbing Before Public Opening Hours',
  'Walk-in Climbing During Extended Opening Hours'
];

const HOURS_DESCRIPTION = 'Opening hours: Mon-Fri 9am-5pm. Office hours for enquiries: 10am-4pm.';

function titlesFromMarkdown(items) {
  const rawItems = items.map(item => ({ weekday: 'Thursday', start_time: '10:00', is_noise: false, confidence: 'high', ...item }));
  return filterAndNormalizeGeminiActivities(rawItems, { scrapedUrl, now }).map(({ title }) => title);
}

function titlesFromJsonLd(items, mode) {
  const events = items.map(({ title, description }) => ({ '@type': 'Event', name: title, description, startDate: '2027-01-07T10:00:00+08:00' }));
  const html = `<script type="application/ld+json">${JSON.stringify(events)}</script>`;
  return extractJsonLdWebsiteActivities(html, { scrapedUrl, mode, now }).map(({ title }) => title);
}

describe('Office and opening hours are not Activities (Issue #144)', () => {
  const extractors = {
    'scraped Markdown': titlesFromMarkdown,
    'Organizer website JSON-LD': items => titlesFromJsonLd(items, 'organizer'),
    'Venue website JSON-LD': items => titlesFromJsonLd(items, 'venue')
  };

  for (const [name, extractTitles] of Object.entries(extractors)) {
    it(`rejects office-hours and opening-hours entries from ${name}`, () => {
      assert.deepEqual(extractTitles(HOURS_TITLES.map(title => ({ title }))), []);
    });

    it(`keeps Activities with similar wording from ${name}, whatever hours the description mentions`, () => {
      const items = ACTIVITY_TITLES.map(title => ({ title, description: HOURS_DESCRIPTION }));
      assert.deepEqual(extractTitles(items), ACTIVITY_TITLES);
    });
  }

  it('tells the model to leave them out', () => {
    assert.match(ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION, /is_noise: true[^\n]*opening hours/);
  });
});
