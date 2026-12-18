import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  CANONICAL_AGES,
  CANONICAL_CATEGORIES,
  CANONICAL_GENDERS
} from '../../public/shared/listing-domain.js';
import { createCollectionCache, DEFAULT_TTL_MS } from './cache.js';
import { buildDailyDigestHtml } from './daily-digest.js';
import { buildUpcomingDigestHtml, buildUpcomingDigestJson } from './upcoming-digest.js';
import { createFirestoreCollectionLoader } from './firestore-loader.js';
import {
  getCollectionForListingType,
  getListing,
  LISTING_TYPES
} from './get-listing.js';
import { searchActivities } from './search-activities.js';
import { searchOrganizers, searchVenues } from './search-entities.js';

const BASE_SEARCH_INPUT_SCHEMA = {
  region_id: z.string().optional().describe('Region ID to query (defaults to "perth").'),
  suburb: z.string().optional().describe('Perth suburb name or slug (e.g. "Fremantle", "south-perth").'),
  postcode: z.string().optional().describe('Perth 4-digit postcode (e.g. "6000", "6160").'),
  lat: z.number().optional().describe('Explicit latitude (must be paired with lng).'),
  lng: z.number().optional().describe('Explicit longitude (must be paired with lat).'),
  radius_km: z.union([z.number().positive(), z.literal('all')]).optional().describe('Search radius in km (default 10) or "all".'),
  category: z.enum([...CANONICAL_CATEGORIES, 'travel']).optional().describe('Canonical listing category (legacy "travel" maps to "outdoors").'),
  subcategory: z.string().optional().describe('Sport or activity subcategory slug (e.g. "tennis", "pickleball").'),
  limit: z.number().int().min(1).max(25).optional().describe('Maximum results to return (default 10, max 25).')
};

const SEARCH_ACTIVITIES_INPUT_SCHEMA = {
  ...BASE_SEARCH_INPUT_SCHEMA,
  date: z.string().optional().describe('Exact date filter (YYYY-MM-DD in AWST).'),
  from_date: z.string().optional().describe('Start date filter (YYYY-MM-DD in AWST).'),
  day_of_week: z.union([z.number().int().min(0).max(6), z.string()]).optional().describe('Day of week (0=Sunday..6=Saturday or day name like "Thursday").'),
  cost: z.enum(['all', 'free', 'paid']).optional().describe('Filter by cost: "free", "paid", or "all".'),
  free_only: z.boolean().optional().describe('If true, return only free Activities.'),
  gender: z.enum(CANONICAL_GENDERS).optional().describe('Target gender filter.'),
  age: z.enum(CANONICAL_AGES).optional().describe('Target age group filter.'),
  keyword: z.string().optional().describe('Keyword search across title, description, sport, venue, and organizer.')
};

const SEARCH_ORGANIZERS_INPUT_SCHEMA = {
  ...BASE_SEARCH_INPUT_SCHEMA,
  keyword: z.string().optional().describe('Keyword search across name, description, sport, subcategory, and suburb.')
};

const SEARCH_VENUES_INPUT_SCHEMA = {
  ...BASE_SEARCH_INPUT_SCHEMA,
  keyword: z.string().optional().describe('Keyword search across name, description, sport, subcategory, suburb, and address.')
};

const GET_LISTING_INPUT_SCHEMA = {
  type: z.enum(LISTING_TYPES).describe('Listing type: "activity", "organizer", or "venue".'),
  id: z.string().trim().min(1).describe('Published Listing document ID.')
};

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

function registerCachedTool(server, cache, { name, title, description, inputSchema, collectionName, run }) {
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema,
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => {
      try {
        const resolvedCollection = typeof collectionName === 'function'
          ? collectionName(args)
          : collectionName;
        const items = await cache.get(resolvedCollection);
        const result = run(items, args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result)
            }
          ]
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error instanceof Error ? error.message : String(error)
            }
          ]
        };
      }
    }
  );
}

/**
 * Creates a configured stateless McpServer instance backed by the provided collection cache.
 *
 * @param {object} options
 * @param {{ get: (name: string) => Promise<Array<object>> }} options.cache
 * @param {Date|string} [options.referenceDate]
 * @returns {McpServer}
 */
export function createMcpServer({ cache, referenceDate }) {
  const server = new McpServer({
    name: 'myplaydex',
    version: '0.1.0'
  });

  registerCachedTool(server, cache, {
    name: 'search_activities',
    title: 'Search Activities',
    description: 'Search published, non-expired MyPlaydex Activities by location, schedule, category, cost, demographics, and keyword.',
    inputSchema: SEARCH_ACTIVITIES_INPUT_SCHEMA,
    collectionName: 'activities',
    run: (activities, args) => searchActivities(activities, args, { referenceDate })
  });

  registerCachedTool(server, cache, {
    name: 'search_organizers',
    title: 'Search Organizers',
    description: 'Search published MyPlaydex Organizers (clubs and groups) by location, category, subcategory, and keyword.',
    inputSchema: SEARCH_ORGANIZERS_INPUT_SCHEMA,
    collectionName: 'organizers',
    run: (organizers, args) => searchOrganizers(organizers, args)
  });

  registerCachedTool(server, cache, {
    name: 'search_venues',
    title: 'Search Venues',
    description: 'Search published MyPlaydex Venues (parks, courts, centres, and facilities) by location, category, subcategory, and keyword.',
    inputSchema: SEARCH_VENUES_INPUT_SCHEMA,
    collectionName: 'venues',
    run: (venues, args) => searchVenues(venues, args)
  });

  registerCachedTool(server, cache, {
    name: 'get_listing',
    title: 'Get Listing',
    description: 'Fetch full public details for a single published MyPlaydex Activity, Organizer, or Venue by type and ID.',
    inputSchema: GET_LISTING_INPUT_SCHEMA,
    collectionName: (args) => getCollectionForListingType(args.type),
    run: (items, args) => getListing(items, args, { referenceDate })
  });

  return server;
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function parseAcceptQuality(acceptHeader, targetType) {
  if (typeof acceptHeader !== 'string' || !acceptHeader.trim()) {
    return null;
  }

  let bestQuality = null;
  for (const rawRange of acceptHeader.split(',')) {
    const parts = rawRange.split(';').map((part) => part.trim().toLowerCase());
    if (parts[0] !== targetType) {
      continue;
    }

    let quality = 1;
    for (const param of parts.slice(1)) {
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed)) {
          quality = parsed;
        }
      }
    }

    if (quality > 0 && (bestQuality === null || quality > bestQuality)) {
      bestQuality = quality;
    }
  }
  return bestQuality;
}

function wantsJsonResponse(url, req) {
  const formatParam = url?.searchParams.get('format')?.trim().toLowerCase();
  if (formatParam === 'json') {
    return true;
  }
  if (formatParam === 'html') {
    return false;
  }

  const acceptHeader = req.headers.accept;
  const jsonQuality = parseAcceptQuality(acceptHeader, 'application/json');
  if (jsonQuality === null) {
    return false;
  }
  const htmlQuality = parseAcceptQuality(acceptHeader, 'text/html');
  return htmlQuality === null || jsonQuality >= htmlQuality;
}

const DIGEST_CACHE_CONTROL = 'public, max-age=300';

async function handleDigestRequest(req, res, { url, cache, options, buildHtml, buildJson }) {
  if (req.method !== 'GET') {
    writeJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' });
    return;
  }

  try {
    const activities = await cache.get('activities');
    const effectiveNow = options.referenceDate
      ? new Date(options.referenceDate)
      : (typeof options.now === 'function' ? new Date(options.now()) : new Date());

    if (buildJson && wantsJsonResponse(url, req)) {
      const payload = buildJson(activities, { now: effectiveNow });
      writeJson(res, 200, payload, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': DIGEST_CACHE_CONTROL
      });
      return;
    }

    const html = buildHtml(activities, { now: effectiveNow });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': DIGEST_CACHE_CONTROL
    });
    res.end(html);
  } catch (error) {
    if (!res.headersSent) {
      writeJson(res, 500, {
        error: error instanceof Error ? error.message : 'Internal server error'
      });
    }
  }
}

/**
 * Creates a stateless Streamable HTTP server exposing `POST /mcp` and `GET /health`.
 *
 * @param {object} [options={}]
 * @param {(name: string) => Promise<Array<object>>} [options.loadCollection]
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now]
 * @param {Date|string} [options.referenceDate]
 */
export function createMcpHttpServer(options = {}) {
  const loadCollection = options.loadCollection || createFirestoreCollectionLoader();
  const cache = createCollectionCache({
    loadCollection,
    ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
    now: options.now
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/health' && req.method === 'GET') {
      writeJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/daily-digest') {
      await handleDigestRequest(req, res, {
        url,
        cache,
        options,
        buildHtml: buildDailyDigestHtml
      });
      return;
    }

    if (url.pathname === '/upcoming-digest') {
      await handleDigestRequest(req, res, {
        url,
        cache,
        options,
        buildHtml: buildUpcomingDigestHtml,
        buildJson: buildUpcomingDigestJson
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      writeJson(res, 404, { error: 'Not found' });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null
      });
      return;
    }

    const mcpServer = createMcpServer({
      cache,
      referenceDate: options.referenceDate
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : 'Internal server error'
          },
          id: null
        });
      }
    }
  });

  return { server, cache };
}

/**
 * Installs idempotent SIGTERM/SIGINT graceful shutdown handlers for an HTTP server.
 *
 * @param {import('node:http').Server} server
 * @param {object} [options={}]
 * @param {NodeJS.EventEmitter & { exit: (code?: number) => void }} [options.processRef]
 * @param {number} [options.timeoutMs=5000]
 * @returns {{ closed: Promise<void>, shutdown: () => Promise<void> }}
 */
export function installShutdownHandlers(server, options = {}) {
  const processRef = options.processRef || process;
  const timeoutMs = options.timeoutMs ?? 5000;
  let shutdownPromise = null;
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        processRef.off?.('SIGTERM', onSignal);
        processRef.off?.('SIGINT', onSignal);
        processRef.exit(code);
        resolve();
        resolveClosed();
      };

      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        finish(0);
      }, timeoutMs);
      timer.unref?.();

      server.close((error) => {
        finish(error ? 1 : 0);
      });
      server.closeIdleConnections?.();
    });

    return shutdownPromise;
  }

  const onSignal = () => {
    shutdown();
  };

  processRef.on('SIGTERM', onSignal);
  processRef.on('SIGINT', onSignal);

  return { closed, shutdown };
}
