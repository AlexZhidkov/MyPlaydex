import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpServer } from '../src/mcp/server.js';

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
});
