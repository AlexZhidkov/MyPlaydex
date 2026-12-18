import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpServer } from '../src/mcp/server.js';
import {
  buildUpcomingDigestHtml,
  selectUpcomingDigestActivities
} from '../src/mcp/upcoming-digest.js';

const REFERENCE_DATE = new Date('2026-12-06T08:00:00Z'); // 2026-12-06 16:00 AWST (Sunday)

const serversToClose = [];

async function startTestServer(activities, options = {}) {
  let loadCalls = 0;
  const { server } = createMcpHttpServer({
    loadCollection: async (name) => {
      loadCalls += 1;
      if (name === 'activities') return activities;
      return [];
    },
    referenceDate: REFERENCE_DATE,
    ...options
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serversToClose.push(server);

  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getLoadCalls: () => loadCalls
  };
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    const server = serversToClose.pop();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('selectUpcomingDigestActivities', () => {
  it('filters to perth Region, verified, reviewed, non-expired Activities within 7-day AWST window', () => {
    const result = selectUpcomingDigestActivities([
      {
        id: 'act-perth-ok',
        title: 'Perth Twilight Tennis',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/tennis',
        schedule: { start_date: '2026-12-08', start_time: '18:00' }
      },
      {
        id: 'act-boundary-day7',
        title: 'Next Sunday Run',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/run',
        schedule: { start_date: '2026-12-13', start_time: '07:00' }
      },
      {
        id: 'act-boundary-day7-after-window',
        title: 'Next Sunday Evening',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/run-evening',
        schedule: { start_date: '2026-12-13', start_time: '19:00' }
      },
      {
        id: 'act-beyond-window',
        title: 'Too Far Ahead',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/far',
        schedule: { start_date: '2026-12-14', start_time: '09:00' }
      },
      {
        id: 'act-sydney',
        title: 'Sydney Harbour Swim',
        region_id: 'sydney',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/sydney',
        schedule: { start_date: '2026-12-08', start_time: '09:00' }
      },
      {
        id: 'act-unreviewed',
        title: 'Unreviewed Activity',
        region_id: 'perth',
        verified: true,
        needs_review: true,
        source_url: 'https://example.com/unreviewed',
        schedule: { start_date: '2026-12-08', start_time: '10:00' }
      },
      {
        id: 'act-unverified',
        title: 'Unverified Activity',
        region_id: 'perth',
        verified: false,
        needs_review: false,
        source_url: 'https://example.com/unverified',
        schedule: { start_date: '2026-12-08', start_time: '11:00' }
      },
      {
        id: 'act-expired',
        title: 'Yesterday Activity',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/past',
        schedule: { start_date: '2026-12-05', start_time: '10:00' }
      },
      {
        id: 'act-past-today',
        title: 'Earlier Today Activity',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/earlier',
        schedule: { start_date: '2026-12-06', start_time: '09:00' }
      }
    ], { now: REFERENCE_DATE });

    assert.deepEqual(result.items.map((item) => item.id), ['act-perth-ok', 'act-boundary-day7']);
    assert.equal(result.totalCount, 2);
    assert.equal(result.truncated, false);
  });

  it('orders chronologically (soonest AWST date/time first, untimed last on same day) and caps results', () => {
    const activities = [
      {
        id: 'act-day3-evening',
        title: 'Wednesday Evening Yoga',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        schedule: { start_date: '2026-12-09', start_time: '18:30' }
      },
      {
        id: 'act-day1-untimed',
        title: 'Monday All-Day Market',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-day1-morning',
        title: 'Monday Morning Run',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        schedule: { start_date: '2026-12-07', start_time: '07:00' }
      },
      {
        id: 'act-weekly-sunday-passed',
        title: 'Weekly Sunday Morning Bowls',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        schedule: { recurrence: 'weekly', day_of_week: 0, start_time: '10:00' }
      },
      {
        id: 'act-today-tonight',
        title: 'Sunday Night Basketball',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        schedule: { start_date: '2026-12-06', start_time: '19:00' }
      }
    ];

    const ordered = selectUpcomingDigestActivities(activities, { now: REFERENCE_DATE });
    assert.deepEqual(ordered.items.map((item) => item.id), [
      'act-today-tonight',
      'act-day1-morning',
      'act-day1-untimed',
      'act-day3-evening',
      'act-weekly-sunday-passed'
    ]);
    assert.equal(ordered.truncated, false);

    const capped = selectUpcomingDigestActivities(activities, { now: REFERENCE_DATE, maxItems: 3 });
    assert.deepEqual(capped.items.map((item) => item.id), [
      'act-today-tonight',
      'act-day1-morning',
      'act-day1-untimed'
    ]);
    assert.equal(capped.totalCount, 5);
    assert.equal(capped.truncated, true);
  });
});

describe('buildUpcomingDigestHtml', () => {
  it('renders semantic HTML with title, AWST date/time, Category, Subcategory, Venue/suburb, Organizer, description, outbound link, and MyPlaydex link', () => {
    const html = buildUpcomingDigestHtml([
      {
        id: 'act-1',
        title: 'Perth Twilight <Tennis> & Social',
        description: 'Social doubles tennis under lights.',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        category: 'sports',
        subcategory: 'tennis',
        source_url: 'https://club.example.com/register?ref=1',
        raw_source_url: 'https://internal.example.com/raw',
        curated_fields: ['title'],
        schedule: {
          start_date: '2026-12-08',
          start_time: '18:00'
        },
        venue: { id: 'ven-1', name: 'Robertson Park', suburb: 'Perth' },
        organizer: { id: 'org-1', name: 'Perth Social Tennis Club' }
      },
      {
        id: 'act-2',
        title: 'Fremantle Markets Walk',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        category: 'markets',
        source_url: 'https://markets.example.com/walk',
        schedule: {
          start_date: '2026-12-09'
        },
        suburb: 'Fremantle'
      }
    ], { now: REFERENCE_DATE });

    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /https:\/\/myplaydex\.web\.app\//);
    assert.match(html, /Perth Twilight &lt;Tennis&gt; &amp; Social/);
    assert.match(html, /2026-12-08.*18:00.*AWST/);
    assert.match(html, /<strong>Category:<\/strong>\s*sports/);
    assert.match(html, /<strong>Subcategory:<\/strong>\s*tennis/);
    assert.match(html, /Robertson Park/);
    assert.match(html, /Perth Social Tennis Club/);
    assert.match(html, /Social doubles tennis under lights\./);
    assert.match(html, /<a[^>]+href="https:\/\/club\.example\.com\/register\?ref=1"/);
    assert.doesNotMatch(html, /internal\.example\.com/);
    assert.doesNotMatch(html, /curated_fields/);

    assert.match(html, /Fremantle Markets Walk/);
    assert.match(html, /2026-12-09.*AWST/);
    assert.match(html, /Fremantle/);
    assert.match(html, /<strong>Category:<\/strong>\s*markets/);
  });

  it('renders an empty-state message when no upcoming verified Perth Activities match', () => {
    const html = buildUpcomingDigestHtml([], { now: REFERENCE_DATE });
    assert.match(html, /https:\/\/myplaydex\.web\.app\//);
    assert.match(html, /No upcoming verified activities/i);
    assert.doesNotMatch(html, /<ol>/);
  });
});

describe('GET /upcoming-digest', () => {
  it('returns 200 indexable HTML, caches collection loads, and rejects non-GET with 405', async () => {
    const { baseUrl, getLoadCalls } = await startTestServer([
      {
        id: 'act-1',
        title: 'Perth Twilight Tennis',
        description: 'Social doubles tennis under lights.',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        category: 'sports',
        subcategory: 'tennis',
        source_url: 'https://club.example.com/register',
        schedule: { start_date: '2026-12-08', start_time: '18:00' },
        venue: { id: 'ven-1', name: 'Robertson Park', suburb: 'Perth' },
        organizer: { id: 'org-1', name: 'Perth Social Tennis Club' }
      }
    ]);

    const getRes = await fetch(`${baseUrl}/upcoming-digest`);
    const html = await getRes.text();

    assert.equal(getRes.status, 200);
    assert.match(getRes.headers.get('content-type') || '', /^text\/html;\s*charset=utf-8/i);
    assert.match(getRes.headers.get('cache-control') || '', /max-age=300/);
    assert.equal(getRes.headers.get('x-robots-tag'), null);
    assert.doesNotMatch(html, /<meta\s+name=["']robots["'][^>]*noindex/i);
    assert.match(html, /Perth Twilight Tennis/);
    assert.match(html, /https:\/\/club\.example\.com\/register/);

    await fetch(`${baseUrl}/upcoming-digest`);
    assert.equal(getLoadCalls(), 1);

    const postRes = await fetch(`${baseUrl}/upcoming-digest`, { method: 'POST' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET');
  });
});
