import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMcpHttpServer, installShutdownHandlers } from '../src/mcp/server.js';

const REFERENCE_DATE = new Date('2026-12-03T04:00:00Z'); // 2026-12-03 12:00 AWST (Thursday)

function makeSampleActivities() {
  return [
    {
      id: 'act-perth-tennis',
      title: 'Perth Twilight Tennis',
      category: 'sports',
      sport: 'tennis',
      subcategories: ['tennis'],
      region_id: 'perth',
      verified: true,
      needs_review: false,
      source_url: 'https://example.com/perth-tennis',
      raw_source_url: 'https://internal.example.com/raw-tennis',
      curated_fields: ['title'],
      cost: { is_free: false, display: '$15' },
      demographics: { gender: 'all', age: 'adults' },
      schedule: {
        recurrence: 'weekly',
        day_of_week: 4,
        start_date: '2026-12-03',
        start_time: '18:00'
      },
      venue: {
        id: 'ven-1',
        name: 'Robertson Park',
        suburb: 'Perth',
        coordinates: { lat: -31.9445, lng: 115.8588 }
      }
    },
    {
      id: 'act-freo-yoga',
      title: 'Fremantle Beach Yoga',
      category: 'health',
      sport: 'yoga',
      subcategories: ['yoga'],
      region_id: 'perth',
      verified: false,
      needs_review: true,
      source_url: 'https://unverified.example.com/yoga',
      raw_source_url: 'https://internal.example.com/raw-yoga',
      curated_fields: ['venue.name'],
      cost: { is_free: true },
      demographics: { gender: 'all', age: 'all' },
      schedule: {
        recurrence: 'weekly',
        day_of_week: 5,
        start_date: '2026-12-04',
        start_time: '07:00'
      },
      venue: {
        id: 'ven-2',
        name: 'South Beach',
        suburb: 'Fremantle',
        coordinates: { lat: -32.067, lng: 115.752 }
      }
    }
  ];
}

async function postMcp(baseUrl, body) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify(body)
  });

  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();

  let json;
  if (contentType.includes('text/event-stream')) {
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '));
    json = dataLine ? JSON.parse(dataLine.slice(6)) : null;
  } else {
    json = text ? JSON.parse(text) : null;
  }

  return { status: response.status, headers: response.headers, json };
}

describe('Stateless Streamable HTTP MCP Server', () => {
  let activeServer = null;

  afterEach(async () => {
    if (activeServer) {
      await new Promise((resolve) => activeServer.close(resolve));
      activeServer = null;
    }
  });

  it('handles stateless initialization, tools/list, and search_activities tool calls with TTL cache', async () => {
    let loadCount = 0;
    const sampleActivities = makeSampleActivities();

    const { server } = createMcpHttpServer({
      loadCollection: async (name) => {
        assert.equal(name, 'activities');
        loadCount += 1;
        return sampleActivities;
      },
      referenceDate: REFERENCE_DATE
    });
    activeServer = server;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);

    // Stateless GET /mcp should be rejected with 405
    const getMcpRes = await fetch(`${baseUrl}/mcp`);
    assert.equal(getMcpRes.status, 405);

    // 1. Initialize
    const initRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('mcp-session-id'), null);
    assert.equal(initRes.json.result.serverInfo.name, 'myplaydex');

    // 2. tools/list
    const listRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {}
    });
    assert.equal(listRes.status, 200);
    const toolNames = listRes.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('search_activities'));

    // 3. tools/call search_activities (Fremantle, free_only)
    const callRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'search_activities',
        arguments: {
          suburb: 'Fremantle',
          free_only: true
        }
      }
    });
    assert.equal(callRes.status, 200);
    assert.equal(callRes.json.result.isError, undefined);
    const payload = JSON.parse(callRes.json.result.content[0].text);
    assert.equal(payload.count, 1);
    assert.equal(payload.results[0].id, 'act-freo-yoga');
    assert.equal(payload.results[0].verified, false);
    assert.equal(payload.results[0].source_url, null);
    assert.equal(payload.results[0].myplaydex_url, 'https://myplaydex.web.app/?activity=act-freo-yoga');
    assert.equal('raw_source_url' in payload.results[0], false);
    assert.equal('curated_fields' in payload.results[0], false);
    assert.equal(loadCount, 1);

    // 4. Second tools/call reuses the 10-minute TTL cache
    const secondCallRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'search_activities',
        arguments: { category: 'sports' }
      }
    });
    assert.equal(secondCallRes.status, 200);
    const secondPayload = JSON.parse(secondCallRes.json.result.content[0].text);
    assert.equal(secondPayload.results[0].id, 'act-perth-tennis');
    assert.equal(secondPayload.results[0].source_url, 'https://example.com/perth-tennis');
    assert.equal(loadCount, 1);

    // 5. Invalid suburb returns MCP tool error without crashing
    const errRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'search_activities',
        arguments: { suburb: 'NowhereLand' }
      }
    });
    assert.equal(errRes.status, 200);
    assert.equal(errRes.json.result.isError, true);
    assert.match(errRes.json.result.content[0].text, /Unknown Perth suburb/i);
  });

  it('registers search_organizers and search_venues and lazily caches organizers and venues', async () => {
    const loadCounts = { organizers: 0, venues: 0 };
    const sampleOrganizers = [
      {
        id: 'org-perth-tennis',
        name: 'Perth Social Tennis Club',
        category: 'sports',
        subcategories: ['tennis'],
        suburb: 'Perth',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/org-tennis',
        raw_source_url: 'https://internal.example.com/raw-org',
        curated_fields: ['name'],
        coordinates: { lat: -31.9445, lng: 115.8588 }
      },
      {
        id: 'org-freo-yoga',
        name: 'Freo Yoga Collective',
        category: 'health',
        subcategories: ['yoga'],
        suburb: 'Fremantle',
        region_id: 'perth',
        verified: false,
        needs_review: true,
        source_url: 'https://unverified.example.com/org-yoga',
        coordinates: { lat: -32.0569, lng: 115.7439 }
      }
    ];
    const sampleVenues = [
      {
        id: 'ven-robertson',
        name: 'Robertson Park Tennis Centre',
        category: 'sports',
        subcategories: ['tennis'],
        suburb: 'Perth',
        region_id: 'perth',
        verified: true,
        needs_review: false,
        source_url: 'https://example.com/robertson',
        raw_source_url: 'https://internal.example.com/raw-ven',
        curated_fields: ['address'],
        coordinates: { lat: -31.9445, lng: 115.8588 }
      }
    ];

    const { server } = createMcpHttpServer({
      loadCollection: async (name) => {
        loadCounts[name] = (loadCounts[name] || 0) + 1;
        if (name === 'organizers') return sampleOrganizers;
        if (name === 'venues') return sampleVenues;
        return [];
      },
      referenceDate: REFERENCE_DATE
    });
    activeServer = server;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. tools/list includes search_organizers and search_venues
    const listRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    });
    assert.equal(listRes.status, 200);
    const toolNames = listRes.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('search_organizers'));
    assert.ok(toolNames.includes('search_venues'));

    // 2. tools/call search_organizers (unverified Fremantle organizer)
    const orgRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'search_organizers',
        arguments: { suburb: 'Fremantle', category: 'health' }
      }
    });
    assert.equal(orgRes.status, 200);
    assert.equal(orgRes.json.result.isError, undefined);
    const orgPayload = JSON.parse(orgRes.json.result.content[0].text);
    assert.equal(orgPayload.count, 1);
    assert.equal(orgPayload.results[0].id, 'org-freo-yoga');
    assert.equal(orgPayload.results[0].verified, false);
    assert.equal(orgPayload.results[0].source_url, null);
    assert.equal(orgPayload.results[0].myplaydex_url, 'https://myplaydex.web.app/?organizer=org-freo-yoga');
    assert.equal(loadCounts.organizers, 1);
    assert.equal(loadCounts.venues, 0);

    // 3. Second search_organizers reuses TTL cache
    const orgRes2 = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'search_organizers',
        arguments: { keyword: 'tennis' }
      }
    });
    assert.equal(orgRes2.status, 200);
    const orgPayload2 = JSON.parse(orgRes2.json.result.content[0].text);
    assert.equal(orgPayload2.results[0].id, 'org-perth-tennis');
    assert.equal(orgPayload2.results[0].source_url, 'https://example.com/org-tennis');
    assert.equal('raw_source_url' in orgPayload2.results[0], false);
    assert.equal('curated_fields' in orgPayload2.results[0], false);
    assert.equal(loadCounts.organizers, 1);

    // 4. tools/call search_venues
    const venRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'search_venues',
        arguments: { subcategory: 'tennis' }
      }
    });
    assert.equal(venRes.status, 200);
    const venPayload = JSON.parse(venRes.json.result.content[0].text);
    assert.equal(venPayload.count, 1);
    assert.equal(venPayload.results[0].id, 'ven-robertson');
    assert.equal(venPayload.results[0].source_url, 'https://example.com/robertson');
    assert.equal(venPayload.results[0].myplaydex_url, 'https://myplaydex.web.app/?venue=ven-robertson');
    assert.equal('raw_source_url' in venPayload.results[0], false);
    assert.equal('curated_fields' in venPayload.results[0], false);
    assert.equal(loadCounts.venues, 1);

    // 5. Invalid suburb returns MCP tool error
    const errRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'search_venues',
        arguments: { suburb: 'Atlantis' }
      }
    });
    assert.equal(errRes.status, 200);
    assert.equal(errRes.json.result.isError, true);
    assert.match(errRes.json.result.content[0].text, /Unknown Perth suburb/i);
  });

  it('registers get_listing, reuses the shared TTL cache, sanitizes payloads, and returns clean not-found for unknown/expired listings', async () => {
    const loadCounts = { activities: 0, organizers: 0, venues: 0 };
    const sampleActivities = [
      ...makeSampleActivities(),
      {
        id: 'act-expired',
        title: 'Expired One-Off Game',
        category: 'sports',
        region_id: 'perth',
        verified: true,
        source_url: 'https://example.com/expired',
        schedule: {
          recurrence: 'none',
          start_date: '2026-11-01',
          end_date: '2026-11-01'
        },
        venue: {
          id: 'ven-1',
          name: 'Robertson Park',
          suburb: 'Perth',
          coordinates: { lat: -31.9445, lng: 115.8588 }
        }
      }
    ];
    const sampleOrganizers = [
      {
        id: 'org-perth-tennis',
        name: 'Perth Social Tennis Club',
        category: 'sports',
        suburb: 'Perth',
        region_id: 'perth',
        verified: false,
        needs_review: true,
        source_url: 'https://unverified.example.com/org',
        raw_source_url: 'https://internal.example.com/raw-org',
        curated_fields: ['name'],
        coordinates: { lat: -31.9445, lng: 115.8588 }
      }
    ];
    const sampleVenues = [
      {
        id: 'ven-robertson',
        name: 'Robertson Park Tennis Centre',
        category: 'sports',
        suburb: 'Perth',
        region_id: 'perth',
        verified: true,
        source_url: 'https://example.com/robertson',
        raw_source_url: 'https://internal.example.com/raw-ven',
        curated_fields: ['address'],
        coordinates: { lat: -31.9445, lng: 115.8588 }
      }
    ];

    const { server } = createMcpHttpServer({
      loadCollection: async (name) => {
        loadCounts[name] = (loadCounts[name] || 0) + 1;
        if (name === 'activities') return sampleActivities;
        if (name === 'organizers') return sampleOrganizers;
        if (name === 'venues') return sampleVenues;
        return [];
      },
      referenceDate: REFERENCE_DATE
    });
    activeServer = server;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. tools/list includes get_listing
    const listRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    });
    assert.equal(listRes.status, 200);
    const toolNames = listRes.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('get_listing'));

    // 2. Warm activities cache via search_activities, then call get_listing (should reuse cache)
    const searchRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'search_activities',
        arguments: { category: 'sports' }
      }
    });
    assert.equal(searchRes.status, 200);
    assert.equal(loadCounts.activities, 1);

    const actRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'activity', id: 'act-perth-tennis' }
      }
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.json.result.isError, undefined);
    const actPayload = JSON.parse(actRes.json.result.content[0].text);
    assert.equal(actPayload.found, true);
    assert.equal(actPayload.type, 'activity');
    assert.equal(actPayload.listing.id, 'act-perth-tennis');
    assert.equal(actPayload.listing.verified, true);
    assert.equal(actPayload.listing.source_url, 'https://example.com/perth-tennis');
    assert.equal(actPayload.listing.myplaydex_url, 'https://myplaydex.web.app/?activity=act-perth-tennis');
    assert.equal('raw_source_url' in actPayload.listing, false);
    assert.equal('curated_fields' in actPayload.listing, false);
    assert.equal(loadCounts.activities, 1);

    // 3. Organizer (unverified) and Venue (verified) details
    const orgRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'organizer', id: 'org-perth-tennis' }
      }
    });
    assert.equal(orgRes.status, 200);
    const orgPayload = JSON.parse(orgRes.json.result.content[0].text);
    assert.equal(orgPayload.found, true);
    assert.equal(orgPayload.listing.verified, false);
    assert.equal(orgPayload.listing.source_url, null);
    assert.equal(orgPayload.listing.myplaydex_url, 'https://myplaydex.web.app/?organizer=org-perth-tennis');
    assert.equal('raw_source_url' in orgPayload.listing, false);
    assert.equal('curated_fields' in orgPayload.listing, false);
    assert.equal(loadCounts.organizers, 1);

    const venRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'venue', id: 'ven-robertson' }
      }
    });
    assert.equal(venRes.status, 200);
    const venPayload = JSON.parse(venRes.json.result.content[0].text);
    assert.equal(venPayload.found, true);
    assert.equal(venPayload.listing.verified, true);
    assert.equal(venPayload.listing.source_url, 'https://example.com/robertson');
    assert.equal(venPayload.listing.myplaydex_url, 'https://myplaydex.web.app/?venue=ven-robertson');
    assert.equal('raw_source_url' in venPayload.listing, false);
    assert.equal('curated_fields' in venPayload.listing, false);
    assert.equal(loadCounts.venues, 1);

    // 4. Clean not-found for unknown ID and Expired Activity
    const missingRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'organizer', id: 'org-missing' }
      }
    });
    assert.equal(missingRes.status, 200);
    assert.equal(missingRes.json.result.isError, undefined);
    const missingPayload = JSON.parse(missingRes.json.result.content[0].text);
    assert.equal(missingPayload.found, false);
    assert.equal(missingPayload.listing, null);
    assert.equal(loadCounts.organizers, 1);

    const expiredRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'activity', id: 'act-expired' }
      }
    });
    assert.equal(expiredRes.status, 200);
    assert.equal(expiredRes.json.result.isError, undefined);
    const expiredPayload = JSON.parse(expiredRes.json.result.content[0].text);
    assert.equal(expiredPayload.found, false);
    assert.equal(expiredPayload.listing, null);
    assert.equal(loadCounts.activities, 1);

    // 5. Invalid type or empty id fails input validation
    const invalidTypeRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'invalid', id: 'act-perth-tennis' }
      }
    });
    assert.equal(invalidTypeRes.status, 200);
    assert.ok(invalidTypeRes.json.error || invalidTypeRes.json.result?.isError);

    const emptyIdRes = await postMcp(baseUrl, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'get_listing',
        arguments: { type: 'venue', id: '   ' }
      }
    });
    assert.equal(emptyIdRes.status, 200);
    assert.ok(emptyIdRes.json.error || emptyIdRes.json.result?.isError);
  });

  it('gracefully shuts down on SIGTERM/SIGINT once and closes the HTTP server', async () => {
    const { server } = createMcpHttpServer({
      loadCollection: async () => []
    });
    activeServer = server;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);

    const fakeProcess = new EventEmitter();
    const exitCodes = [];
    fakeProcess.exit = (code) => exitCodes.push(code);

    const shutdown = installShutdownHandlers(server, {
      processRef: fakeProcess,
      timeoutMs: 1000
    });

    // Emit duplicate signals; shutdown should run only once
    fakeProcess.emit('SIGTERM');
    fakeProcess.emit('SIGINT');
    await shutdown.closed;

    assert.deepEqual(exitCodes, [0]);
    assert.equal(server.listening, false);
    activeServer = null;
  });
});
