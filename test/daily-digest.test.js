import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpServer } from '../src/mcp/server.js';

const REFERENCE_DATE = new Date('2026-12-06T08:00:00Z'); // 2026-12-06 16:00 AWST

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

describe('GET /daily-digest', () => {
  it('returns indexable HTML with title, Venue, Organizer, description, and MyPlaydex link while omitting source_url', async () => {
    const { baseUrl } = await startTestServer([
      {
        id: 'act-1',
        title: 'Perth Twilight Tennis',
        description: 'Social doubles tennis under lights.',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        created_at: '2026-12-06T02:00:00Z',
        source_url: 'https://external.example.com/register',
        raw_source_url: 'https://internal.example.com/raw',
        curated_fields: ['title'],
        schedule: {
          recurrence: 'weekly',
          day_of_week: 0,
          start_date: '2026-12-06',
          start_time: '18:00'
        },
        venue: { id: 'ven-1', name: 'Robertson Park', suburb: 'Perth' },
        organizer: { id: 'org-1', name: 'Perth Social Tennis Club' }
      }
    ]);

    const response = await fetch(`${baseUrl}/daily-digest`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /^text\/html;\s*charset=utf-8/i);
    assert.equal(response.headers.get('x-robots-tag'), null);
    assert.doesNotMatch(html, /<meta\s+name=["']robots["'][^>]*noindex/i);

    assert.match(html, /https:\/\/myplaydex\.web\.app/);
    assert.match(html, /Perth Twilight Tennis/);
    assert.match(html, /Robertson Park/);
    assert.match(html, /Perth Social Tennis Club/);
    assert.match(html, /Social doubles tennis under lights\./);
    assert.doesNotMatch(html, /external\.example\.com/);
    assert.doesNotMatch(html, /internal\.example\.com/);
    assert.doesNotMatch(html, /curated_fields/);
  });

  it('filters to rolling 24h created_at across formats, excludes Expired Activity, and includes Unreviewed, Unverified, and all Regions', async () => {
    const { baseUrl } = await startTestServer([
      {
        id: 'act-iso-recent',
        title: 'Perth ISO Recent',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        created_at: '2026-12-05T08:00:00Z', // exactly 24h ago (inclusive)
        schedule: { start_date: '2026-12-06' }
      },
      {
        id: 'act-todate-unreviewed',
        title: 'Sydney Unreviewed Activity',
        region_id: 'sydney',
        verified: false,
        needs_review: true,
        created_at: { toDate: () => new Date('2026-12-06T04:00:00Z') },
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-seconds-unverified',
        title: 'Melbourne Unverified Activity',
        region_id: 'melbourne',
        verified: false,
        needs_review: false,
        created_at: { seconds: Math.floor(Date.parse('2026-12-06T06:00:00Z') / 1000), nanoseconds: 0 },
        schedule: { start_date: '2026-12-08' }
      },
      {
        id: 'act-too-old',
        title: 'Stale Activity',
        region_id: 'perth',
        created_at: '2026-12-05T07:59:59Z', // 1 second older than 24h
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-missing-created-at',
        title: 'No Timestamp Activity',
        region_id: 'perth',
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-expired',
        title: 'Expired Yesterday Activity',
        region_id: 'perth',
        created_at: '2026-12-06T05:00:00Z',
        schedule: { start_date: '2026-12-01', end_date: '2026-12-02' }
      }
    ]);

    const response = await fetch(`${baseUrl}/daily-digest`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(html, /3 new activities added in the last 24 hours\./);
    assert.match(html, /Perth ISO Recent/);
    assert.match(html, /Sydney Unreviewed Activity/);
    assert.match(html, /Melbourne Unverified Activity/);
    assert.doesNotMatch(html, /Stale Activity/);
    assert.doesNotMatch(html, /No Timestamp Activity/);
    assert.doesNotMatch(html, /Expired Yesterday Activity/);
  });

  it('orders newest created_at first, caps at 200 items with truncation notice, and escapes HTML', async () => {
    const manyActivities = Array.from({ length: 205 }, (_, index) => {
      const createdAtMs = Date.parse('2026-12-06T00:00:00Z') + index * 60_000;
      return {
        id: `act-${String(index).padStart(3, '0')}`,
        title: index === 204 ? 'Newest <script>alert(1)</script> & Fun' : `Activity #${index}`,
        description: index === 204 ? 'Bring "water" & snacks.' : '',
        venue: index === 204 ? { name: 'Central Park & Oval' } : {},
        organizer: index === 204 ? { name: '' } : { name: 'Local Club' },
        created_at: new Date(createdAtMs).toISOString(),
        schedule: { start_date: '2026-12-07' }
      };
    });

    const { baseUrl } = await startTestServer(manyActivities);
    const response = await fetch(`${baseUrl}/daily-digest`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(html, /Showing 200 of 205 new activities added in the last 24 hours\./);
    assert.equal((html.match(/<article>/g) || []).length, 200);

    // Newest item (index 204) appears first and is escaped; oldest 5 (0..4) are excluded
    assert.match(html, /Newest &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; Fun/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /Bring &quot;water&quot; &amp; snacks\./);
    assert.match(html, /Central Park &amp; Oval/);
    assert.doesNotMatch(html, /Activity #0<\/h2>/);
    assert.doesNotMatch(html, /Activity #4<\/h2>/);
    assert.match(html, /Activity #5<\/h2>/);

    const idxNewest = html.indexOf('Newest &lt;script&gt;');
    const idx203 = html.indexOf('Activity #203');
    assert.ok(idxNewest > 0 && idx203 > idxNewest, 'newest activity must appear before older ones');
  });

  it('returns HTTP 200 with explicit empty message and omits blank optional fields', async () => {
    const { baseUrl } = await startTestServer([]);
    const response = await fetch(`${baseUrl}/daily-digest`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(html, /No new activities were added in the last 24 hours\./);
    assert.doesNotMatch(html, /<ol>/);

    // Also verify a minimal activity with blank venue/organizer/description omits those paragraphs
    const minimalServer = await startTestServer([
      {
        id: 'act-minimal',
        title: 'Minimal Activity',
        description: '   ',
        venue: { name: '' },
        organizer: {},
        created_at: '2026-12-06T07:00:00Z',
        schedule: { start_date: '2026-12-07' }
      }
    ]);
    const minRes = await fetch(`${minimalServer.baseUrl}/daily-digest`);
    const minHtml = await minRes.text();
    assert.match(minHtml, /1 new activity added in the last 24 hours\./);
    assert.match(minHtml, /Minimal Activity/);
    assert.doesNotMatch(minHtml, /Venue:/);
    assert.doesNotMatch(minHtml, /Organizer:/);
  });

  it('rejects non-GET requests with 405 and reuses the collection cache across requests', async () => {
    const { baseUrl, getLoadCalls } = await startTestServer([]);

    const postRes = await fetch(`${baseUrl}/daily-digest`, { method: 'POST' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET');

    await fetch(`${baseUrl}/daily-digest`);
    await fetch(`${baseUrl}/daily-digest`);
    assert.equal(getLoadCalls(), 1);
  });

  it('omits Venue line when unlinked venue.name duplicates activity title', async () => {
    const { baseUrl } = await startTestServer([
      {
        id: 'act-dup-title',
        title: 'Open Gym',
        venue: { id: null, name: 'Open Gym' },
        organizer: { name: 'COMPETITIVE BOXING AND FITNESS PTY LTD' },
        created_at: '2026-12-06T07:00:00Z',
        schedule: { start_date: '2026-12-07' }
      }
    ]);
    const res = await fetch(`${baseUrl}/daily-digest`);
    const html = await res.text();
    assert.match(html, /<h2>Open Gym<\/h2>/);
    assert.doesNotMatch(html, /<strong>Venue:<\/strong>/);
  });

  it('falls back to real address or suburb when venue.name is missing or duplicates title', async () => {
    const { baseUrl } = await startTestServer([
      {
        id: 'act-addr-fallback',
        title: 'Story Time',
        venue: { id: null, name: 'Story Time', address: '25 Stirling St, Perth WA 6000' },
        created_at: '2026-12-06T07:00:00Z',
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-suburb-fallback',
        title: 'Rhyme Time',
        venue: { id: null, name: '' },
        suburb: 'Subiaco',
        created_at: '2026-12-06T06:00:00Z',
        schedule: { start_date: '2026-12-07' }
      },
      {
        id: 'act-canonical-match',
        title: 'Kings Park',
        venue: { id: 'venue_kings_park', name: 'Kings Park' },
        created_at: '2026-12-06T05:00:00Z',
        schedule: { start_date: '2026-12-07' }
      }
    ]);
    const res = await fetch(`${baseUrl}/daily-digest`);
    const html = await res.text();
    assert.match(html, /<h2>Story Time<\/h2>[\s\S]*?<p><strong>Venue:<\/strong> 25 Stirling St, Perth WA 6000<\/p>/);
    assert.match(html, /<h2>Rhyme Time<\/h2>[\s\S]*?<p><strong>Venue:<\/strong> Subiaco<\/p>/);
    assert.match(html, /<h2>Kings Park<\/h2>[\s\S]*?<p><strong>Venue:<\/strong> Kings Park<\/p>/);
  });
});
