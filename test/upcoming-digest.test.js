import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpServer } from '../src/mcp/server.js';
import {
  buildUpcomingDigestHtml,
  buildUpcomingDigestJson,
  selectUpcomingDigestActivities
} from '../src/mcp/upcoming-digest.js';

const REFERENCE_DATE = new Date('2026-12-06T08:00:00Z'); // 2026-12-06 16:00 AWST (Sunday)

const serversToClose = [];

function buildEligibleActivity(id, schedule) {
  return {
    id,
    title: `Activity ${id}`,
    region_id: 'perth',
    verified: true,
    needs_review: false,
    schedule
  };
}

function buildOneOffs(prefix, count, date) {
  return Array.from({ length: count }, (_, index) =>
    buildEligibleActivity(`${prefix}-${String(index).padStart(3, '0')}`, { start_date: date, start_time: '18:00' })
  );
}

function countByDate(entries) {
  const counts = {};
  for (const { date } of entries) {
    counts[date] = (counts[date] || 0) + 1;
  }
  return counts;
}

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
      'act-day3-evening'
    ]);
    assert.equal(capped.totalCount, 5);
    assert.equal(capped.truncated, true);
  });

  it('represents every day of an over-cap window and shares the cap evenly between busy days', () => {
    const activities = [
      ...buildOneOffs('sun', 110, '2026-12-06'),
      ...buildOneOffs('mon', 90, '2026-12-07'),
      ...buildOneOffs('tue', 60, '2026-12-08'),
      ...buildOneOffs('wed', 60, '2026-12-09'),
      ...buildOneOffs('thu', 60, '2026-12-10'),
      ...buildOneOffs('fri', 60, '2026-12-11'),
      ...buildOneOffs('sat', 60, '2026-12-12')
    ];

    const result = selectUpcomingDigestActivities(activities, { now: REFERENCE_DATE });

    // 200 slots over 7 days is 28 each, with the 4 left over going to the soonest days.
    assert.deepEqual(countByDate(result.entries), {
      '2026-12-06': 29,
      '2026-12-07': 29,
      '2026-12-08': 29,
      '2026-12-09': 29,
      '2026-12-10': 28,
      '2026-12-11': 28,
      '2026-12-12': 28
    });
    assert.equal(result.totalCount, 500);
    assert.equal(result.truncated, true);
  });

  it('redistributes slots that quiet days do not need so the cap is still filled', () => {
    const activities = [
      ...buildOneOffs('sun', 20, '2026-12-06'),
      ...buildOneOffs('mon', 1, '2026-12-07'),
      ...buildOneOffs('wed', 4, '2026-12-09'),
      ...buildOneOffs('sat', 20, '2026-12-12')
    ];

    const result = selectUpcomingDigestActivities(activities, { now: REFERENCE_DATE, maxItems: 20 });

    assert.deepEqual(countByDate(result.entries), {
      '2026-12-06': 8,
      '2026-12-07': 1,
      '2026-12-09': 4,
      '2026-12-12': 7
    });
  });

  it('skips Activities stored with an impossible calendar date without losing the rest of the digest', () => {
    const result = selectUpcomingDigestActivities([
      buildEligibleActivity('impossible-timed', { start_date: '2026-11-31', start_time: '10:00' }),
      buildEligibleActivity('impossible-untimed', { start_date: '2026-11-31' }),
      buildEligibleActivity('real', { start_date: '2026-12-01', start_time: '10:00' })
    ], { now: new Date('2026-11-28T02:00:00Z') });

    assert.deepEqual(result.items.map((item) => item.id), ['real']);
    assert.equal(result.totalCount, 1);
  });

  it('selects one-off Activities ahead of weekly ones on an over-share day, then displays them chronologically', () => {
    const activities = [
      buildEligibleActivity('weekly-early', { recurrence: 'weekly', day_of_week: 1, start_time: '06:00' }),
      buildEligibleActivity('weekly-midday', { recurrence: 'weekly', day_of_week: 1, start_time: '12:00' }),
      buildEligibleActivity('one-off-untimed', { start_date: '2026-12-07' }),
      buildEligibleActivity('one-off-evening', { start_date: '2026-12-07', start_time: '19:00' }),
      { ...buildEligibleActivity('weekly-legacy', { day_of_week: 1, start_time: '05:00' }), recurrence: 'weekly' }
    ];

    const result = selectUpcomingDigestActivities(activities, { now: REFERENCE_DATE, maxItems: 3 });

    assert.deepEqual(result.items.map((item) => item.id), [
      'weekly-legacy',
      'one-off-evening',
      'one-off-untimed'
    ]);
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

describe('buildUpcomingDigestJson', () => {
  it('returns structured JSON metadata and all expected item fields', () => {
    const payload = buildUpcomingDigestJson(
      [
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
          schedule: { start_date: '2026-12-08', start_time: '18:00', end_date: '2026-12-08' },
          venue: { id: 'ven-1', name: 'Robertson Park', suburb: 'Perth' },
          organizer: { id: 'org-1', name: 'Perth Social Tennis Club' }
        },
        {
          id: 'act-2',
          title: 'Fremantle Markets',
          region_id: 'perth',
          verified: true,
          needs_review: false,
          category: 'markets',
          suburb: 'Fremantle',
          schedule: { start_date: '2026-12-09' }
        }
      ],
      { now: REFERENCE_DATE }
    );

    assert.equal(payload.generated_at, REFERENCE_DATE.toISOString());
    assert.equal(payload.window_days, 7);
    assert.equal(payload.region_id, 'perth');
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.items, [
      {
        id: 'act-1',
        title: 'Perth Twilight Tennis',
        category: 'sports',
        subcategory: 'tennis',
        start_date: '2026-12-08',
        start_time: '18:00',
        end_date: '2026-12-08',
        venue: 'Robertson Park',
        suburb: 'Perth',
        organizer: 'Perth Social Tennis Club',
        url: 'https://club.example.com/register',
        description: 'Social doubles tennis under lights.'
      },
      {
        id: 'act-2',
        title: 'Fremantle Markets',
        category: 'markets',
        subcategory: null,
        start_date: '2026-12-09',
        start_time: null,
        end_date: null,
        venue: 'Fremantle',
        suburb: 'Fremantle',
        organizer: null,
        url: null,
        description: null
      }
    ]);
  });
});

describe('upcoming digest totals and day grouping', () => {
  const activities = [
    ...buildOneOffs('sun', 5, '2026-12-06'),
    ...buildOneOffs('mon', 1, '2026-12-07'),
    ...buildOneOffs('sat', 2, '2026-12-12')
  ];

  it('reports total, truncation, and per-day eligible and returned counts in JSON when over the cap', () => {
    const payload = buildUpcomingDigestJson(activities, { now: REFERENCE_DATE, maxItems: 5 });

    assert.equal(payload.count, 5);
    assert.equal(payload.total_count, 8);
    assert.equal(payload.truncated, true);
    // The rolling window ends at 16:00 on 13 December, so it touches eight calendar dates.
    assert.deepEqual(payload.days, [
      { date: '2026-12-06', eligible_count: 5, returned_count: 2 },
      { date: '2026-12-07', eligible_count: 1, returned_count: 1 },
      { date: '2026-12-08', eligible_count: 0, returned_count: 0 },
      { date: '2026-12-09', eligible_count: 0, returned_count: 0 },
      { date: '2026-12-10', eligible_count: 0, returned_count: 0 },
      { date: '2026-12-11', eligible_count: 0, returned_count: 0 },
      { date: '2026-12-12', eligible_count: 2, returned_count: 2 },
      { date: '2026-12-13', eligible_count: 0, returned_count: 0 }
    ]);
  });

  it('returns everything and reports no truncation when under the cap', () => {
    const payload = buildUpcomingDigestJson(activities, { now: REFERENCE_DATE });

    assert.equal(payload.count, 8);
    assert.equal(payload.total_count, 8);
    assert.equal(payload.truncated, false);
    for (const day of payload.days) {
      assert.equal(day.returned_count, day.eligible_count);
    }
  });

  it('groups HTML items under one heading per day, with the same selection as JSON and honest totals', () => {
    const options = { now: REFERENCE_DATE, maxItems: 5 };
    const html = buildUpcomingDigestHtml(activities, options);
    const payload = buildUpcomingDigestJson(activities, options);

    const outline = [...html.matchAll(/<h([23])>(.*?)<\/h\1>/g)].map((match) => match[2]);
    assert.deepEqual(outline, [
      'Sunday 2026-12-06',
      'Activity sun-000',
      'Activity sun-001',
      'Monday 2026-12-07',
      'Activity mon-000',
      'Saturday 2026-12-12',
      'Activity sat-000',
      'Activity sat-001'
    ]);
    assert.deepEqual(
      outline.filter((heading) => heading.startsWith('Activity ')),
      payload.items.map((item) => item.title)
    );
    assert.match(html, /Showing 5 of 8 upcoming verified activities/);
    assert.match(html, /Showing 2 of 5 activities on this day\./);
    assert.equal(html.match(/on this day/g).length, 1);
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

  it('returns JSON for ?format=json and Accept: application/json with parity to HTML selection, while keeping browser Accept as HTML', async () => {
    const activities = [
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
        schedule: { start_date: '2026-12-08', start_time: '18:00', end_date: '2026-12-08' },
        venue: { id: 'ven-1', name: 'Robertson Park', suburb: 'Perth' },
        organizer: { id: 'org-1', name: 'Perth Social Tennis Club' }
      },
      {
        id: 'act-unverified',
        title: 'Unverified Activity',
        region_id: 'perth',
        verified: false,
        needs_review: false,
        schedule: { start_date: '2026-12-08', start_time: '19:00' }
      }
    ];

    const { baseUrl } = await startTestServer(activities);

    const queryRes = await fetch(`${baseUrl}/upcoming-digest?format=json`, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    });
    assert.equal(queryRes.status, 200);
    assert.equal(queryRes.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(queryRes.headers.get('cache-control'), 'public, max-age=300');
    const queryJson = await queryRes.json();

    assert.equal(queryJson.generated_at, REFERENCE_DATE.toISOString());
    assert.equal(queryJson.window_days, 7);
    assert.equal(queryJson.region_id, 'perth');
    assert.equal(queryJson.count, 1);
    assert.deepEqual(queryJson.items, [
      {
        id: 'act-1',
        title: 'Perth Twilight Tennis',
        category: 'sports',
        subcategory: 'tennis',
        start_date: '2026-12-08',
        start_time: '18:00',
        end_date: '2026-12-08',
        venue: 'Robertson Park',
        suburb: 'Perth',
        organizer: 'Perth Social Tennis Club',
        url: 'https://club.example.com/register',
        description: 'Social doubles tennis under lights.'
      }
    ]);

    const acceptRes = await fetch(`${baseUrl}/upcoming-digest`, {
      headers: { accept: 'application/json' }
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(acceptRes.headers.get('cache-control'), 'public, max-age=300');
    const acceptJson = await acceptRes.json();
    assert.deepEqual(acceptJson, queryJson);

    const preferJsonRes = await fetch(`${baseUrl}/upcoming-digest`, {
      headers: { accept: 'application/json, text/html;q=0.9' }
    });
    assert.equal(preferJsonRes.headers.get('content-type'), 'application/json; charset=utf-8');

    const preferHtmlRes = await fetch(`${baseUrl}/upcoming-digest`, {
      headers: { accept: 'text/html, application/json;q=0.5' }
    });
    assert.match(preferHtmlRes.headers.get('content-type') || '', /^text\/html;\s*charset=utf-8/i);

    const htmlRes = await fetch(`${baseUrl}/upcoming-digest`, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    });
    const html = await htmlRes.text();
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /^text\/html;\s*charset=utf-8/i);
    assert.match(html, /Perth Twilight Tennis/);
    assert.doesNotMatch(html, /Unverified Activity/);
  });
});
