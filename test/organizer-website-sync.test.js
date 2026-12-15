import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createFileCacheStore } from '../src/file-cache.js';
import { createFirecrawlClient } from '../src/firecrawl-client.js';
import { createGeminiFlashClient } from '../src/gemini-flash-client.js';
import {
  DEFAULT_DEAD_DOMAIN_BACKOFF_MS,
  DEFAULT_FAILURE_BACKOFF_MS,
  DEFAULT_MAP_CACHE_TTL_MS,
  DEFAULT_MAX_DOMAINS,
  DEFAULT_MAX_URLS_PER_DOMAIN,
  DEFAULT_PRODUCTIVE_COOLDOWN_MS,
  DEFAULT_SKIPPED_ORGANIZER_DOMAINS,
  DEFAULT_TRANSIENT_DNS_COOLDOWN_MS,
  DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD,
  DEFAULT_ZERO_YIELD_BACKOFF_MS,
  extractOrganizerWebsiteActivities,
  filterCandidateUrls,
  isSkippedOrganizerDomain,
  main,
  normalizeWebsiteUrl,
  parseCliArgs,
  runOrganizerWebsiteSync,
  selectCanonicalOrganizerForSharedHost,
  selectDripOrganizerTargets
} from '../src/organizer-website-sync.js';

const okDnsLookup = async () => ({ address: '93.184.216.34', family: 4 });

function createMemoryAdapter({ organizers = [], venues = [], activities = [] } = {}) {
  const upsertedBatches = [];
  const upsertedVenueBatches = [];
  return {
    upsertedBatches,
    upsertedVenueBatches,
    async scanOrganizers() {
      return organizers;
    },
    async scanVenues() {
      return venues;
    },
    async scanActivities() {
      return activities;
    },
    async batchUpsertVenues(batch) {
      upsertedVenueBatches.push(batch);
      return { upserted: batch.length };
    },
    async batchUpsertActivities(items) {
      upsertedBatches.push(items);
      return { upserted: items.length };
    }
  };
}

describe('Organizer Website Drip Sync (Issue #53)', () => {
  it('Seam 1: parseCliArgs handles --dry-run, --apply, domain caps, and main degrades cleanly when FIRECRAWL_LOCAL_URL is unset', async () => {
    const defaultArgs = parseCliArgs([], {});
    assert.equal(defaultArgs.dryRun, true);
    assert.equal(defaultArgs.maxDomains, DEFAULT_MAX_DOMAINS);
    assert.equal(defaultArgs.maxUrlsPerDomain, DEFAULT_MAX_URLS_PER_DOMAIN);
    assert.equal(defaultArgs.firecrawlUrl, null);

    const applyArgs = parseCliArgs([
      '--apply',
      '--max-domains=7',
      '--max-urls-per-domain=3',
      '--firecrawl-url=http://127.0.0.1:3002',
      '--organizer=org_1'
    ], {});
    assert.equal(applyArgs.dryRun, false);
    assert.equal(applyArgs.maxDomains, 7);
    assert.equal(applyArgs.maxUrlsPerDomain, 3);
    assert.equal(applyArgs.firecrawlUrl, 'http://127.0.0.1:3002');
    assert.equal(applyArgs.organizer, 'org_1');

    const bothFlags = parseCliArgs(['--apply', '--dry-run'], {});
    assert.equal(bothFlags.dryRun, true);

    const disabledArgs = parseCliArgs(['--no-firecrawl'], { FIRECRAWL_LOCAL_URL: 'http://127.0.0.1:3002' });
    assert.equal(disabledArgs.firecrawlUrl, null);

    const logs = [];
    const summary = await main(['--dry-run'], {}, {
      adapter: createMemoryAdapter(),
      logger: { log: msg => logs.push(msg), warn: msg => logs.push(msg), error: msg => logs.push(msg) }
    });
    assert.equal(summary.firecrawlAvailable, false);
    assert.equal(summary.skippedReason, 'firecrawl_unconfigured');
    assert.equal(summary.processedDomains, 0);
    assert.equal(summary.upsertedCount, 0);
  });

  it('Seam 2: filterCandidateUrls selects high-signal paths and PDFs, caps to 3-5 URLs, and falls back to homepage', () => {
    const baseUrl = 'https://www.perthclub.org.au/';
    const links = [
      'https://www.perthclub.org.au/about',
      'https://www.perthclub.org.au/contact',
      'https://www.perthclub.org.au/events',
      'https://www.perthclub.org.au/calendar',
      'https://www.perthclub.org.au/whats-on',
      'https://www.perthclub.org.au/timetable',
      'https://www.perthclub.org.au/schedule',
      'https://www.perthclub.org.au/classes',
      'https://www.perthclub.org.au/sessions',
      'https://www.perthclub.org.au/fixtures',
      'https://www.perthclub.org.au/docs/spring-timetable.pdf',
      'https://www.perthclub.org.au/events#top',
      'https://other-domain.com/events'
    ];

    const filtered5 = filterCandidateUrls(links, baseUrl, { maxUrls: 5 });
    assert.equal(filtered5.length, 5);
    assert.ok(filtered5.every(u => u.includes('perthclub.org.au')));
    assert.ok(!filtered5.some(u => u.includes('/about') || u.includes('/contact')));
    assert.ok(!filtered5.some(u => u.includes('other-domain.com')));

    const filtered3 = filterCandidateUrls(links, baseUrl, { maxUrls: 3 });
    assert.equal(filtered3.length, 3);

    const fallback = filterCandidateUrls([
      'https://www.perthclub.org.au/about',
      'https://www.perthclub.org.au/privacy-policy'
    ], baseUrl, { maxUrls: 5 });
    assert.deepEqual(fallback, ['https://www.perthclub.org.au/']);
  });

  it('Seam 3: selectDripOrganizerTargets prioritizes Tier-1 Organizers and applies 7-day productive / 30-day zero-yield backoff', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-drip-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-25T10:00:00+08:00');
    const nowMs = now.getTime();

    // Productive domain crawled 3 days ago -> within 7-day cooldown (skipped)
    await cacheStore.write('drip_checkpoint|https://productive-recent.org.au/', {
      lastCrawledAt: new Date(nowMs - 3 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 2
    });
    // Productive domain crawled 8 days ago -> past 7-day cooldown (eligible!)
    await cacheStore.write('drip_checkpoint|https://productive-due.org.au/', {
      lastCrawledAt: new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 3
    });
    // Zero-yield domain crawled 15 days ago -> within 30-day backoff (skipped)
    await cacheStore.write('drip_checkpoint|https://zero-recent.org.au/', {
      lastCrawledAt: new Date(nowMs - 15 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 0
    });
    // Zero-yield domain crawled 31 days ago -> past 30-day backoff (eligible!)
    await cacheStore.write('drip_checkpoint|https://zero-due.org.au/', {
      lastCrawledAt: new Date(nowMs - 31 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 0
    });

    const organizersCatalog = [
      { id: 'org_has_fb', name: 'FB Club', website: 'https://fbclub.org.au', contact: { facebook: 'https://facebook.com/fbclub' } },
      { id: 'org_has_active', name: 'Active Club', website: 'https://activeclub.org.au' },
      { id: 'org_prod_recent', name: 'Prod Recent', website: 'https://productive-recent.org.au' },
      { id: 'org_prod_due', name: 'Prod Due', website: 'https://productive-due.org.au' },
      { id: 'org_zero_recent', name: 'Zero Recent', website: 'https://zero-recent.org.au' },
      { id: 'org_zero_due', name: 'Zero Due', website: 'https://zero-due.org.au' },
      { id: 'org_never', name: 'Never Crawled Tier 1', website: 'https://nevercrawled.org.au' }
    ];

    const activitiesCatalog = [
      {
        id: 'council_1',
        source: 'council',
        organizer: { id: 'org_has_active', name: 'Active Club' },
        expire_at: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString()
      }
    ];

    const targets = await selectDripOrganizerTargets({
      organizersCatalog,
      activitiesCatalog,
      cacheStore,
      now
    });

    const selectedIds = targets.map(t => t.organizer.id);
    assert.ok(!selectedIds.includes('org_prod_recent'));
    assert.ok(!selectedIds.includes('org_zero_recent'));

    // Tier 1 (0 active activities, no FB/EB/Meetup) must come before Tier 2 (org_has_fb, org_has_active)
    const neverIdx = selectedIds.indexOf('org_never');
    const zeroDueIdx = selectedIds.indexOf('org_zero_due');
    const prodDueIdx = selectedIds.indexOf('org_prod_due');
    const activeIdx = selectedIds.indexOf('org_has_active');
    const fbIdx = selectedIds.indexOf('org_has_fb');

    assert.equal(neverIdx, 0);
    assert.ok(zeroDueIdx > neverIdx && zeroDueIdx < activeIdx);
    assert.ok(prodDueIdx > neverIdx && prodDueIdx < activeIdx);
    assert.ok(activeIdx > prodDueIdx && fbIdx > prodDueIdx);
    assert.equal(DEFAULT_PRODUCTIVE_COOLDOWN_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(DEFAULT_ZERO_YIELD_BACKOFF_MS, 30 * 24 * 60 * 60 * 1000);
    assert.ok(DEFAULT_MAP_CACHE_TTL_MS >= 14 * 24 * 60 * 60 * 1000);
  });

  it('Seam 4: extractOrganizerWebsiteActivities parses Schema.org Event JSON-LD, enforces guardrails, and grounds to scraped URL', () => {
    const now = new Date('2026-11-25T10:00:00+08:00');
    const scrapedUrl = 'https://www.perthvolleyball.org.au/events';
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "SportsEvent",
                "name": "Thursday Social Volleyball",
                "description": "Mixed social 6v6 volleyball night.",
                "startDate": "2026-12-03T18:30:00",
                "endDate": "2026-12-03T20:30:00",
                "location": {
                  "@type": "Place",
                  "name": "Loftus Recreation Centre",
                  "address": {
                    "@type": "PostalAddress",
                    "streetAddress": "99 Loftus St",
                    "addressLocality": "Leederville",
                    "addressRegion": "WA",
                    "postalCode": "6007",
                    "addressCountry": "AU"
                  },
                  "geo": { "latitude": -31.9369, "longitude": 115.8442 }
                },
                "offers": { "@type": "Offer", "price": "12", "priceCurrency": "AUD" }
              },
              {
                "@type": "Event",
                "name": "PastAGM Meeting",
                "startDate": "2026-10-01T18:00:00"
              },
              {
                "@type": "Event",
                "name": "Online Webinar",
                "eventAttendanceMode": "https://schema.org/OnlineEventAttendanceMode",
                "startDate": "2026-12-10T18:00:00"
              }
            ]
          }
        </script>
      </head><body></body></html>
    `;

    const extracted = extractOrganizerWebsiteActivities(html, {
      scrapedUrl,
      organizer: { id: 'org_perth_vb', name: 'Perth Volleyball' },
      now
    });

    assert.equal(extracted.length, 1);
    const activity = extracted[0];
    assert.equal(activity.title, 'Thursday Social Volleyball');
    assert.equal(activity.source, 'organizer_website');
    assert.equal(activity.source_url, scrapedUrl);
    assert.equal(activity.raw_source_url, scrapedUrl);
    assert.equal(activity.verified, true);
    assert.equal(activity.start_date, '2026-12-03T18:30:00+08:00');
    assert.equal(activity.venue_name, 'Loftus Recreation Centre');
    assert.deepEqual(activity.coordinates, { lat: -31.9369, lng: 115.8442 });
    assert.equal(activity.cost_description, '$12 AUD');
  });

  it('Seam 5: runOrganizerWebsiteSync runs map->scrape->sanitize->reconcile->dedupe and persists only on --apply', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-sync-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-25T10:00:00+08:00');

    const mapCalls = [];
    const scrapeCalls = [];
    const firecrawlClient = {
      async map(url, opts) {
        mapCalls.push({ url, opts });
        return {
          url,
          links: [
            'https://club.org.au/about',
            'https://club.org.au/events',
            'https://club.org.au/timetable'
          ],
          fromCache: false
        };
      },
      async scrape(url) {
        scrapeCalls.push(url);
        if (url === 'https://club.org.au/events') {
          return {
            url,
            html: `<script type="application/ld+json">${JSON.stringify({
              '@type': 'Event',
              name: 'Saturday Club Run',
              startDate: '2026-12-05T08:00:00',
              location: {
                '@type': 'Place',
                name: 'Kings Park',
                geo: { latitude: -31.9615, longitude: 115.8435 }
              }
            })}</script>`,
            links: []
          };
        }
        return { url, html: '<html><body>No JSON-LD here</body></html>', links: [] };
      },
      async flushCache() {}
    };

    const organizers = [
      { id: 'org_club', name: 'Perth Running Club', website: 'https://club.org.au' }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    const dryAdapter = createMemoryAdapter({ organizers, venues });
    const drySummary = await runOrganizerWebsiteSync({
      adapter: dryAdapter,
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: true, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(drySummary.firecrawlAvailable, true);
    assert.equal(drySummary.processedDomains, 1);
    assert.equal(drySummary.extractedCount, 1);
    assert.equal(drySummary.validCount, 1);
    assert.equal(drySummary.upsertedCount, 0);
    assert.equal(dryAdapter.upsertedBatches.length, 0);
    assert.ok(mapCalls[0].opts.cacheTtlMs >= 14 * 24 * 60 * 60 * 1000);
    assert.deepEqual(scrapeCalls, ['https://club.org.au/events', 'https://club.org.au/timetable']);

    const applyAdapter = createMemoryAdapter({ organizers, venues });
    const applySummary = await runOrganizerWebsiteSync({
      adapter: applyAdapter,
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(applySummary.upsertedCount, 1);
    assert.equal(applyAdapter.upsertedBatches.length, 1);
    const saved = applyAdapter.upsertedBatches[0][0];
    assert.equal(saved.source, 'organizer_website');
    assert.equal(saved.source_url, 'https://club.org.au/events');
    assert.equal(saved.verified, true);
    assert.equal(saved.organizer.id, 'org_club');
    assert.equal(saved.venue.id, 'venue_kings_park');
    assert.ok(saved.sources.some(s => s.source === 'organizer_website' && s.source_url === 'https://club.org.au/events'));

    // Second run with same now should skip org_club because productive checkpoint was written on apply
    const secondAdapter = createMemoryAdapter({ organizers, venues });
    const secondSummary = await runOrganizerWebsiteSync({
      adapter: secondAdapter,
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(secondSummary.processedDomains, 0);

    // Date-only Activity flags needs_review and zero-yield domain records 0-yield checkpoint
    const zeroAndDateOnlyClient = {
      async map(url) {
        return { url, links: [`${url}/events`], fromCache: false };
      },
      async scrape(url) {
        if (url.includes('dateonly.org.au')) {
          return {
            url,
            html: `<script type="application/ld+json">${JSON.stringify({
              '@type': 'Event',
              name: 'Open Day',
              startDate: '2026-12-12',
              location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
            })}</script>`,
            links: []
          };
        }
        return { url, html: '<html><body>Brochure</body></html>', links: [] };
      },
      async flushCache() {}
    };
    const mixedAdapter = createMemoryAdapter({
      organizers: [
        { id: 'org_dateonly', name: 'Date Only Club', website: 'https://dateonly.org.au' },
        { id: 'org_brochure', name: 'Brochure Club', website: 'https://brochure.org.au' }
      ],
      venues
    });
    const mixedSummary = await runOrganizerWebsiteSync({
      adapter: mixedAdapter,
      firecrawlClient: zeroAndDateOnlyClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(mixedSummary.processedDomains, 2);
    assert.equal(mixedSummary.upsertedCount, 1);
    assert.equal(mixedAdapter.upsertedBatches[0][0].needs_review, true);
    const brochureCp = await cacheStore.read('drip_checkpoint|https://brochure.org.au/');
    assert.equal(brochureCp.lastYieldCount, 0);
  });

  it('Seam 6: invokes Gemini Flash Markdown fallback only when JSON-LD yields 0, skips when GEMINI_API_KEY is unset, and enforces weekly/dated + Unreviewed Listing guardrails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-gemini-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-25T10:00:00+08:00');

    const geminiCalls = [];
    const firecrawlClient = {
      async map(url) {
        return {
          url,
          links: [new URL('/events', url).href, new URL('/timetable', url).href],
          fromCache: false
        };
      },
      async scrape(url) {
        if (url.endsWith('/events')) {
          return {
            url,
            html: `<script type="application/ld+json">${JSON.stringify({
              '@type': 'Event',
              name: 'JSON-LD Club Event',
              startDate: '2026-12-05T08:00:00',
              location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
            })}</script>`,
            markdown: '# JSON-LD Club Event\nDec 5 8am at Kings Park',
            links: []
          };
        }
        return {
          url,
          html: '<html><body><p>Tuesday Social Badminton 7pm-9pm</p></body></html>',
          markdown: '# Timetable\n- Tuesday Social Badminton 7pm-9pm\n- Beginners Clinic 2026-12-10\n- AGM Notice',
          links: []
        };
      },
      async flushCache() {}
    };

    const geminiClient = {
      async generateStructuredJson({ prompt, contextLabel }) {
        geminiCalls.push({
          markdown: prompt.split('\nMarkdown:\n')[1] || '',
          contextLabel,
          prompt
        });
        return {
          activities: [
            {
              title: 'Tuesday Social Badminton',
              category: 'sports',
              weekday: 'Tuesday',
              start_date: null,
              end_date: null,
              start_time: '19:00',
              end_time: '21:00',
              venue_name: null,
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Friday Park Run',
              category: 'sports',
              weekday: 'Friday',
              start_date: null,
              end_date: null,
              start_time: '07:00',
              end_time: '08:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Unmatched Venue Class',
              category: 'sports',
              weekday: null,
              start_date: '2026-12-10',
              end_date: null,
              start_time: '18:00',
              end_time: null,
              venue_name: 'Mystery Unlisted Hall',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Low Confidence Clinic',
              category: 'sports',
              weekday: null,
              start_date: '2026-12-11',
              end_date: null,
              start_time: '18:00',
              end_time: null,
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'low'
            },
            {
              title: 'Missing Time Open Day',
              category: 'sports',
              weekday: null,
              start_date: '2026-12-12',
              end_date: null,
              start_time: null,
              end_time: null,
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Annual General Meeting',
              category: 'community',
              weekday: 'Wednesday',
              start_time: '18:00',
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    const organizers = [
      {
        id: 'org_home',
        name: 'Perth Badminton Club',
        website: 'https://badminton.org.au',
        venue: {
          id: 'venue_home_hall',
          name: 'Perth Badminton Hall',
          coordinates: { lat: -31.9505, lng: 115.8605 }
        }
      }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    const adapter = createMemoryAdapter({ organizers, venues });
    const summary = await runOrganizerWebsiteSync({
      adapter,
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    // Only /timetable (0 JSON-LD) should invoke Gemini; /events (1 JSON-LD) must NOT invoke Gemini
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiCalls[0].contextLabel, 'https://badminton.org.au/timetable');
    assert.equal(summary.llmFallbackCalls, 1);
    assert.equal(summary.upsertedCount, 6);

    const saved = adapter.upsertedBatches[0];
    const weekly = saved.find(a => a.title === 'Tuesday Social Badminton');
    assert.ok(weekly);
    assert.equal(weekly.schedule.recurrence, 'weekly');
    assert.equal(weekly.expire_at, null);
    assert.equal(weekly.venue.id, 'venue_home_hall');
    assert.equal(weekly.needs_review, false);

    const canonicalDirect = saved.find(a => a.title === 'Friday Park Run');
    assert.ok(canonicalDirect);
    assert.equal(canonicalDirect.venue.id, 'venue_kings_park');
    assert.equal(canonicalDirect.needs_review, false);

    const unmatchedVenue = saved.find(a => a.title === 'Unmatched Venue Class');
    assert.ok(unmatchedVenue);
    assert.equal(unmatchedVenue.schedule.recurrence, 'none');
    assert.ok(unmatchedVenue.expire_at instanceof Date);
    assert.equal(unmatchedVenue.needs_review, true);
    assert.equal(unmatchedVenue.review_reason, 'unmatched_venue');

    const lowConf = saved.find(a => a.title === 'Low Confidence Clinic');
    assert.ok(lowConf);
    assert.equal(lowConf.needs_review, true);
    assert.equal(lowConf.review_reason, 'low_confidence');

    const missingTime = saved.find(a => a.title === 'Missing Time Open Day');
    assert.ok(missingTime);
    assert.equal(missingTime.needs_review, true);
    assert.equal(missingTime.review_reason, 'missing_start_time');

    // When GEMINI_API_KEY is unset in main(), sync skips Gemini fallback cleanly
    const unsetSummary = await main(
      ['--apply', '--max-domains', '1', '--no-pdf-seeds'],
      { FIRECRAWL_LOCAL_URL: 'http://127.0.0.1:3002' },
      {
        adapter: createMemoryAdapter({ organizers, venues }),
        firecrawlClient,
        dnsLookup: okDnsLookup,
        cacheStore: createFileCacheStore(path.join(tmpDir, 'cache-unset.json')),
        now,
        logger: { log() {}, warn() {}, error() {} }
      }
    );
    assert.equal(unsetSummary.llmFallbackCalls, 0);
    assert.equal(unsetSummary.upsertedCount, 1);

    // Verify main() genuinely enforces injected now (drops 2026-12-05 Activity when now is 2026-12-10)
    const pastSummary = await main(
      ['--apply', '--max-domains', '1', '--no-pdf-seeds'],
      { FIRECRAWL_LOCAL_URL: 'http://127.0.0.1:3002' },
      {
        adapter: createMemoryAdapter({ organizers, venues }),
        firecrawlClient,
        dnsLookup: okDnsLookup,
        cacheStore: createFileCacheStore(path.join(tmpDir, 'cache-unset-past.json')),
        now: new Date('2026-12-10T10:00:00+08:00'),
        logger: { log() {}, warn() {}, error() {} }
      }
    );
    assert.equal(pastSummary.llmFallbackCalls, 0);
    assert.equal(pastSummary.upsertedCount, 0);
  });

  it('Seam 7: skips known dead domains, rejects credentialed URLs, and backs off failing domains without stalling the queue', async () => {
    assert.equal(normalizeWebsiteUrl('https://paul.hempsall@oss.wa.gov.au/'), null);
    assert.equal(normalizeWebsiteUrl('https://user:pass@example.com/'), null);

    assert.ok(DEFAULT_SKIPPED_ORGANIZER_DOMAINS.includes('applecrossswimmingclub.com.au'));
    assert.equal(isSkippedOrganizerDomain('https://www.applecrossswimmingclub.com.au/'), true);
    assert.equal(isSkippedOrganizerDomain('https://sub.apacherebels.com/events'), true);
    assert.equal(isSkippedOrganizerDomain('https://validclub.org.au/'), false);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-skip-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-27T19:00:00+08:00');
    const nowMs = now.getTime();

    const organizers = [
      { id: 'org_dead_list', name: 'Dead Listed', website: 'https://www.applecrossswimmingclub.com.au/' },
      { id: 'org_cred', name: 'Email As URL', website: 'https://paul.hempsall@oss.wa.gov.au/' },
      { id: 'org_a_socks_fail', name: 'Socks Fail', website: 'https://dead-socks.org.au/' },
      { id: 'org_b_timeout_fail', name: 'Timeout Fail', website: 'https://flaky-timeout.org.au/' },
      { id: 'org_c_healthy', name: 'Healthy Club', website: 'https://healthy-club.org.au/' }
    ];

    // Skip list excludes org_dead_list by default, but allows explicit --organizer or --force
    const defaultTargets = await selectDripOrganizerTargets({ organizersCatalog: organizers, cacheStore, now });
    assert.deepEqual(
      defaultTargets.map(t => t.organizer.id),
      ['org_a_socks_fail', 'org_b_timeout_fail', 'org_c_healthy']
    );

    const forcedTargets = await selectDripOrganizerTargets({ organizersCatalog: organizers, cacheStore, now, force: true });
    assert.ok(forcedTargets.some(t => t.organizer.id === 'org_dead_list'));

    const explicitTargets = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now,
      organizerId: 'org_dead_list'
    });
    assert.deepEqual(explicitTargets.map(t => t.organizer.id), ['org_dead_list']);

    // Run 1 (maxDomains=2): org_socks_fail (ERR_SOCKS_CONNECTION_FAILED) + org_timeout_fail (timeout)
    let timeoutShouldSucceed = false;
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];
    const firecrawlClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        if (url.includes('dead-socks.org.au')) {
          throw new Error('Firecrawl /v2/scrape HTTP 502: {"success":false,"code":"RENDER_FAILED","error":"navigation failed: net::ERR_SOCKS_CONNECTION_FAILED"}');
        }
        if (url.includes('flaky-timeout.org.au') && !timeoutShouldSucceed) {
          throw new Error('Firecrawl /v2/scrape HTTP 502: {"success":false,"code":"RENDER_FAILED","error":"the page did not finish loading in time"}');
        }
        return {
          url,
          html: `<script type="application/ld+json">${JSON.stringify({
            '@type': 'Event',
            name: 'Club Session',
            startDate: '2027-02-05T08:00:00',
            location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
          })}</script>`,
          links: []
        };
      },
      async flushCache() {}
    };

    const run1 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      fetchFn: async () => ({ ok: false, status: 504, headers: new Headers() }),
      options: { dryRun: false, maxDomains: 2, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run1.processedDomains, 2);
    assert.equal(run1.failedDomains, 2);

    const socksCp = await cacheStore.read('drip_checkpoint|https://dead-socks.org.au/');
    assert.equal(socksCp.consecutiveFailures, 1);
    assert.match(socksCp.lastError, /ERR_SOCKS_CONNECTION_FAILED/);

    // Run 2 (1 day later): both failed domains are in backoff -> org_healthy is picked!
    const plus1Day = new Date(nowMs + 1 * 24 * 60 * 60 * 1000);
    const run2 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 2, now: plus1Day },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run2.processedDomains, 1);
    assert.equal(run2.failedDomains, 0);
    assert.equal(run2.upsertedCount, 1);

    // 8 days later (> 7-day failure backoff, < 30-day dead-domain backoff):
    // org_b_timeout_fail is eligible again, while org_a_socks_fail (hard dead error) is still skipped for 30 days
    const plus8Days = new Date(nowMs + 8 * 24 * 60 * 60 * 1000);
    const after8DaysTargets = await selectDripOrganizerTargets({ organizersCatalog: organizers, cacheStore, now: plus8Days });
    assert.ok(!after8DaysTargets.some(t => t.organizer.id === 'org_a_socks_fail'));
    assert.ok(after8DaysTargets.some(t => t.organizer.id === 'org_b_timeout_fail'));

    // 2nd consecutive failure on org_timeout_fail escalates to 30-day dead-domain backoff
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizers[3]], venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      fetchFn: async () => ({ ok: false, status: 504, headers: new Headers() }),
      options: { dryRun: false, maxDomains: 1, now: plus8Days },
      logger: { log() {}, warn() {}, error() {} }
    });
    const timeoutCp2 = await cacheStore.read('drip_checkpoint|https://flaky-timeout.org.au/');
    assert.equal(timeoutCp2.consecutiveFailures, 2);

    const plus16Days = new Date(nowMs + 16 * 24 * 60 * 60 * 1000);
    const after16DaysTargets = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[3]],
      cacheStore,
      now: plus16Days
    });
    assert.equal(after16DaysTargets.length, 0);

    // 40 days later (> 30-day dead-domain backoff): eligible again, and a clean scrape resets consecutiveFailures
    const plus40Days = new Date(nowMs + 40 * 24 * 60 * 60 * 1000);
    timeoutShouldSucceed = true;
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizers[3]], venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: plus40Days },
      logger: { log() {}, warn() {}, error() {} }
    });
    const timeoutCpRecovered = await cacheStore.read('drip_checkpoint|https://flaky-timeout.org.au/');
    assert.equal(timeoutCpRecovered.consecutiveFailures, 0);
    assert.equal(timeoutCpRecovered.lastFailedAt, null);
    assert.equal(timeoutCpRecovered.lastYieldCount, 1);

    // Local sidecar unavailable error (fetch failed / ECONNREFUSED) must NOT write a failure checkpoint
    const downSidecarClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape() {
        const err = new Error('fetch failed');
        err.cause = { code: 'ECONNREFUSED' };
        throw err;
      },
      async flushCache() {}
    };
    const downCache = createFileCacheStore(path.join(tmpDir, 'cache-down.json'));
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [{ id: 'org_sidecar_down', name: 'Down', website: 'https://sidecar-down.org.au/' }], venues }),
      firecrawlClient: downSidecarClient,
      cacheStore: downCache,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(await downCache.read('drip_checkpoint|https://sidecar-down.org.au/'), null);
    assert.equal(DEFAULT_FAILURE_BACKOFF_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(DEFAULT_DEAD_DOMAIN_BACKOFF_MS, 30 * 24 * 60 * 60 * 1000);
  });

  it('Seam 8 (Issue #74): prioritizes unattempted Tier-1 PDF seeds before unattempted Tier-1 Organizers without starving Organizers after crawl', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-pdf-priority-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const nowMs = now.getTime();

    const pdfSeeds = [
      {
        name: 'cockburn_arc_group_fitness',
        url: 'https://www.cockburnarc.com.au/docs/group-fitness-timetable.pdf',
        organizerName: 'City of Cockburn - Cockburn ARC',
        venueName: 'Cockburn ARC'
      },
      {
        name: 'beatty_park_group_fitness',
        url: 'https://www.beattypark.com.au/docs/group-fitness-timetable.pdf',
        organizerName: 'City of Vincent - Beatty Park Leisure Centre',
        venueName: 'Beatty Park Leisure Centre'
      }
    ];
    const organizersCatalog = [
      { id: 'org_a_tier1', name: 'Alpha Tier 1 Club', website: 'https://alphaclub.org.au/' },
      { id: 'org_b_tier1', name: 'Beta Tier 1 Club', website: 'https://betaclub.org.au/' }
    ];

    // Unattempted PDF seeds must be selected before unattempted Tier-1 Organizers even under maxDomains cap
    const initialBatch = await selectDripOrganizerTargets({
      organizersCatalog,
      pdfTimetableSeeds: pdfSeeds,
      cacheStore,
      now,
      maxDomains: 2
    });
    assert.equal(initialBatch.length, 2);
    assert.ok(initialBatch.every(t => t.isPdfSeed === true));

    // Once PDF seeds are crawled and within cooldown (2 days ago: 7d productive, 30d zero-yield),
    // they are skipped and unattempted Tier-1 Organizers are selected
    await cacheStore.write(`drip_checkpoint|${pdfSeeds[0].url}`, {
      lastCrawledAt: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 5
    });
    await cacheStore.write(`drip_checkpoint|${pdfSeeds[1].url}`, {
      lastCrawledAt: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(),
      lastYieldCount: 0
    });

    const duringCooldownBatch = await selectDripOrganizerTargets({
      organizersCatalog,
      pdfTimetableSeeds: pdfSeeds,
      cacheStore,
      now,
      maxDomains: 2
    });
    assert.deepEqual(
      duringCooldownBatch.map(t => t.organizer.id),
      ['org_a_tier1', 'org_b_tier1']
    );

    // Once a crawled PDF seed is past its 7-day productive cooldown, unattempted Tier-1 Organizers
    // (lastAttemptAtMs === -Infinity) still precede the previously crawled PDF seed so Organizers are never starved
    const plus8Days = new Date(nowMs + 8 * 24 * 60 * 60 * 1000);
    const afterCooldownAll = await selectDripOrganizerTargets({
      organizersCatalog,
      pdfTimetableSeeds: pdfSeeds,
      cacheStore,
      now: plus8Days,
      maxDomains: 10
    });
    assert.deepEqual(
      afterCooldownAll.map(t => t.isPdfSeed ? t.websiteUrl : t.organizer.id),
      ['org_a_tier1', 'org_b_tier1', pdfSeeds[0].url]
    );
  });

  it('Seam 9 (Issue #74): rejects non-FQDN and malformed Organizer website URLs during normalization and target selection', async () => {
    const invalidUrls = [
      'https://nil/',
      'http://localhost/',
      'https://none/',
      'https://nil./',
      'https://.com/',
      'https://club..org.au/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://club.a/',
      'https://club.123/',
      'https://my club.org.au/',
      'https://my\tclub.org.au/',
      'https://my\nclub.org.au/',
      'https://bad_host.org.au/',
      'https://-bad.org.au/',
      'https://bad-.org.au/'
    ];
    for (const badUrl of invalidUrls) {
      assert.equal(normalizeWebsiteUrl(badUrl), null, `Expected null for ${JSON.stringify(badUrl)}`);
    }

    assert.equal(
      normalizeWebsiteUrl('https://www.cockburnarc.com.au/docs/Group-Fitness-Timetable.pdf'),
      'https://www.cockburnarc.com.au/docs/Group-Fitness-Timetable.pdf'
    );
    assert.equal(
      normalizeWebsiteUrl('https://sub.my-club.wa.gov.au/events#top'),
      'https://sub.my-club.wa.gov.au/events'
    );
    assert.equal(normalizeWebsiteUrl('https://a.co/'), 'https://a.co/');

    const targets = await selectDripOrganizerTargets({
      organizersCatalog: [
        { id: 'org_nil', name: 'Nil Host', website: 'https://nil/' },
        { id: 'org_space', name: 'Space Host', website: 'https://my club.org.au/' },
        { id: 'org_ip', name: 'IP Host', website: 'https://127.0.0.1/' },
        { id: 'org_valid', name: 'Valid Club', website: 'https://validclub.org.au/' }
      ],
      now: new Date('2026-11-28T10:00:00+08:00')
    });
    assert.deepEqual(targets.map(t => t.organizer.id), ['org_valid']);
  });

  it('Seam 10 (Issue #75): ENOTFOUND pre-flight checkpoints 30-day dead-domain backoff, skips Firecrawl, preserves --max-domains budget, and never mutates /organizers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-enotfound-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const nowMs = now.getTime();

    const organizers = [
      { id: 'org_dead_dns', name: 'Dead DNS Club', website: 'https://dead-dns-club.org.au/' },
      { id: 'org_healthy_1', name: 'Healthy Club 1', website: 'https://healthy1.org.au/' },
      { id: 'org_healthy_2', name: 'Healthy Club 2', website: 'https://healthy2.org.au/' }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    const mapCalls = [];
    const scrapeCalls = [];
    const firecrawlClient = {
      async map(url) {
        mapCalls.push(url);
        return { url, links: [`${url.replace(/\/$/, '')}/events`], fromCache: false };
      },
      async scrape(url) {
        scrapeCalls.push(url);
        return {
          url,
          html: `<script type="application/ld+json">${JSON.stringify({
            '@type': 'Event',
            name: 'Healthy Session',
            startDate: '2026-12-05T08:00:00',
            location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
          })}</script>`,
          links: []
        };
      },
      async flushCache() {}
    };

    const upsertedOrganizerBatches = [];
    const adapter = {
      ...createMemoryAdapter({ organizers, venues }),
      async batchUpsertOrganizers(items) {
        upsertedOrganizerBatches.push(items);
        return { upserted: items.length };
      }
    };

    const dnsLookup = async (hostname) => {
      if (hostname === 'dead-dns-club.org.au') {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        throw err;
      }
      return { address: '93.184.216.34', family: 4 };
    };

    const summary = await runOrganizerWebsiteSync({
      adapter,
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 2, maxUrlsPerDomain: 2, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(summary.preflightRejectedDomains, 1);
    assert.equal(summary.dnsDeadDomains, 1);
    assert.equal(summary.processedDomains, 2);
    assert.equal(summary.upsertedCount, 2);
    assert.equal(upsertedOrganizerBatches.length, 0);
    assert.ok(!mapCalls.some(u => u.includes('dead-dns-club.org.au')));
    assert.ok(!scrapeCalls.some(u => u.includes('dead-dns-club.org.au')));
    assert.equal(mapCalls.length, 2);

    const deadCp = await cacheStore.read('drip_checkpoint|https://dead-dns-club.org.au/');
    assert.equal(deadCp.consecutiveFailures, 1);
    assert.match(deadCp.lastError, /ENOTFOUND/);

    // At +15 days (< 30d dead-domain backoff), dead domain is still skipped
    const plus15Days = new Date(nowMs + 15 * 24 * 60 * 60 * 1000);
    const midTargets = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[0]],
      cacheStore,
      now: plus15Days
    });
    assert.equal(midTargets.length, 0);

    // At +31 days (> 30d dead-domain backoff), dead domain is eligible again
    const plus31Days = new Date(nowMs + 31 * 24 * 60 * 60 * 1000);
    const afterTargets = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[0]],
      cacheStore,
      now: plus31Days
    });
    assert.equal(afterTargets.length, 1);
    assert.equal(afterTargets[0].organizer.id, 'org_dead_dns');
  });

  it('Seam 11 (Issue #75): caps pre-flight rejections at maxDomains * 5 so a large dead backlog cannot stall a run', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-cap-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');

    const organizers = [];
    for (let i = 1; i <= 12; i++) {
      organizers.push({
        id: `org_dead_${String(i).padStart(2, '0')}`,
        name: `Dead Club ${i}`,
        website: `https://dead-${i}.org.au/`
      });
    }
    organizers.push({
      id: 'org_z_healthy',
      name: 'Healthy Tail Club',
      website: 'https://healthy-tail.org.au/'
    });

    const firecrawlCalls = [];
    const firecrawlClient = {
      async map(url) {
        firecrawlCalls.push(`map:${url}`);
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        firecrawlCalls.push(`scrape:${url}`);
        return { url, html: '<html></html>', links: [] };
      },
      async flushCache() {}
    };

    const dnsLookup = async (hostname) => {
      if (hostname.startsWith('dead-')) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        throw err;
      }
      return { address: '93.184.216.34', family: 4 };
    };

    const summary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 2, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(summary.preflightRejectedDomains, 10);
    assert.equal(summary.dnsDeadDomains, 10);
    assert.equal(summary.processedDomains, 0);
    assert.equal(summary.dnsOutageAborted, false);
    assert.equal(firecrawlCalls.length, 0);
  });

  it('Seam 12 (Issue #75): transient DNS errors (EAI_AGAIN, ETIMEDOUT) do not trigger 30-day dead-domain backoff or consume drip budget', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-transient-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');

    const organizers = [
      { id: 'org_eai_again', name: 'Temp DNS Club', website: 'https://temp-eai.org.au/' },
      { id: 'org_etimedout', name: 'Slow DNS Club', website: 'https://slow-timeout.org.au/' },
      { id: 'org_healthy', name: 'Healthy Club', website: 'https://healthy-after-transient.org.au/' }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    const firecrawlClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        return {
          url,
          html: `<script type="application/ld+json">${JSON.stringify({
            '@type': 'Event',
            name: 'Healthy Event',
            startDate: '2026-12-05T08:00:00',
            location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
          })}</script>`,
          links: []
        };
      },
      async flushCache() {}
    };

    const dnsLookup = async (hostname) => {
      if (hostname === 'temp-eai.org.au') {
        const err = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
        err.code = 'EAI_AGAIN';
        throw err;
      }
      if (hostname === 'slow-timeout.org.au') {
        const err = new Error(`DNS lookup timed out for ${hostname}`);
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return { address: '93.184.216.34', family: 4 };
    };

    const summary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(summary.preflightRejectedDomains, 2);
    assert.equal(summary.dnsTransientFailures, 2);
    assert.equal(summary.dnsDeadDomains, 0);
    assert.equal(summary.processedDomains, 1);
    assert.equal(summary.upsertedCount, 1);

    assert.equal(await cacheStore.read('drip_checkpoint|https://temp-eai.org.au/'), null);
    assert.equal(await cacheStore.read('drip_checkpoint|https://slow-timeout.org.au/'), null);

    // Transient-error domains remain immediately eligible on the next run
    const nextTargets = await selectDripOrganizerTargets({
      organizersCatalog: organizers.slice(0, 2),
      cacheStore,
      now
    });
    assert.deepEqual(nextTargets.map(t => t.organizer.id), ['org_eai_again', 'org_etimedout']);
  });

  it('Seam 13 (Issue #75): aborts cleanly without writing dead-domain checkpoints when startup or mid-run canary DNS check fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-dns-outage-'));
    const startupCache = createFileCacheStore(path.join(tmpDir, 'startup-cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');

    const organizers = [
      { id: 'org_1', name: 'Club 1', website: 'https://club1.org.au/' },
      { id: 'org_2', name: 'Club 2', website: 'https://club2.org.au/' },
      { id: 'org_3', name: 'Club 3', website: 'https://club3.org.au/' }
    ];

    const firecrawlCalls = [];
    const firecrawlClient = {
      async map(url) {
        firecrawlCalls.push(url);
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        firecrawlCalls.push(url);
        return { url, html: '<html></html>', links: [] };
      },
      async flushCache() {}
    };

    // 1. Startup canary failure
    const startupSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers }),
      firecrawlClient,
      cacheStore: startupCache,
      dnsLookup: async (hostname) => {
        const err = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
        err.code = 'EAI_AGAIN';
        throw err;
      },
      options: { dryRun: false, maxDomains: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(startupSummary.dnsOutageAborted, true);
    assert.equal(startupSummary.skippedReason, 'dns_outage');
    assert.equal(startupSummary.processedDomains, 0);
    assert.equal(startupSummary.dnsDeadDomains, 0);
    assert.equal(firecrawlCalls.length, 0);
    assert.equal(await startupCache.read('drip_checkpoint|https://club1.org.au/'), null);

    // 2. Mid-run outage: startup canary succeeds, then 3 consecutive ENOTFOUND failures occur and canary fails
    const midRunCache = createFileCacheStore(path.join(tmpDir, 'midrun-cache.json'));
    let canaryChecks = 0;
    const midRunSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers }),
      firecrawlClient,
      cacheStore: midRunCache,
      dnsLookup: async (hostname) => {
        if (hostname === 'google.com') {
          canaryChecks += 1;
          if (canaryChecks === 1) {
            return { address: '142.250.70.46', family: 4 };
          }
          const err = new Error('getaddrinfo EAI_AGAIN google.com');
          err.code = 'EAI_AGAIN';
          throw err;
        }
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        throw err;
      },
      options: { dryRun: false, maxDomains: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(midRunSummary.dnsOutageAborted, true);
    assert.equal(midRunSummary.skippedReason, 'dns_outage');
    assert.equal(midRunSummary.dnsDeadDomains, 0);
    assert.equal(firecrawlCalls.length, 0);
    // Buffered ENOTFOUND checkpoints must be discarded on outage
    assert.equal(await midRunCache.read('drip_checkpoint|https://club1.org.au/'), null);
    assert.equal(await midRunCache.read('drip_checkpoint|https://club2.org.au/'), null);
    assert.equal(await midRunCache.read('drip_checkpoint|https://club3.org.au/'), null);
  });

  it('Seam 14 (Issue #71): emits startup warning when Gemini is unconfigured and logs llmEnabled, llmCalls, failedDomains, and dnsDeadDomains in run summary', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-obs-'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const organizers = [
      { id: 'org_dead', name: 'Dead Organizer', website: 'https://dead-obs.org.au/' },
      { id: 'org_fail', name: 'Fail Organizer', website: 'https://fail-obs.org.au/' },
      { id: 'org_ok', name: 'OK Organizer', website: 'https://ok-obs.org.au/' }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    const firecrawlClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        if (url.includes('fail-obs.org.au')) {
          throw new Error('Firecrawl /v2/scrape HTTP 502: timeout');
        }
        return {
          url,
          html: '<html><body><p>Tuesday Social Tennis 7pm</p></body></html>',
          markdown: '# Tuesday Social Tennis 7pm',
          links: []
        };
      },
      async flushCache() {}
    };

    const dnsLookup = async (hostname) => {
      if (hostname === 'dead-obs.org.au') {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        throw err;
      }
      return { address: '93.184.216.34', family: 4 };
    };

    // 1. Unconfigured Gemini -> explicit startup warning + llmEnabled=false in summary log & return object
    const unsetLogs = [];
    const unsetWarnings = [];
    const unsetSummary = await main(
      ['--apply', '--max-domains', '3', '--no-pdf-seeds', '--no-directories'],
      { FIRECRAWL_LOCAL_URL: 'http://127.0.0.1:3002' },
      {
        adapter: createMemoryAdapter({ organizers, venues }),
        firecrawlClient,
        dnsLookup,
        rawFetchFn: async () => ({ ok: false, status: 504, headers: new Headers() }),
        cacheStore: createFileCacheStore(path.join(tmpDir, 'cache-unset.json')),
        now,
        logger: {
          log: msg => unsetLogs.push(msg),
          warn: msg => unsetWarnings.push(msg),
          error: () => {}
        }
      }
    );

    assert.ok(unsetWarnings.some(w => /GEMINI_API_KEY/i.test(w) && /JSON-LD/i.test(w)));
    assert.equal(unsetSummary.llmEnabled, false);
    assert.equal(unsetSummary.llmCalls, 0);
    assert.equal(unsetSummary.failedDomains, 1);
    assert.equal(unsetSummary.dnsDeadDomains, 1);
    const unsetSummaryLine = unsetLogs.find(l => l.includes('[Organizer Website Sync] Domains:'));
    assert.ok(unsetSummaryLine);
    assert.match(unsetSummaryLine, /llmEnabled=false/);
    assert.match(unsetSummaryLine, /llmCalls=0/);
    assert.match(unsetSummaryLine, /failedDomains=1/);
    assert.match(unsetSummaryLine, /dnsDeadDomains=1/);

    // 2. Configured Gemini -> NO startup warning + llmEnabled=true, llmCalls=1 in summary log & return object
    const enabledLogs = [];
    const enabledWarnings = [];
    const enabledSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      geminiClient: {
        async generateStructuredJson() {
          return {
            activities: [{
              title: 'Tuesday Social Tennis',
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '19:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            }]
          };
        }
      },
      cacheStore: createFileCacheStore(path.join(tmpDir, 'cache-enabled.json')),
      dnsLookup,
      fetchFn: async () => ({ ok: false, status: 504, headers: new Headers() }),
      options: { dryRun: false, maxDomains: 3, now },
      logger: {
        log: msg => enabledLogs.push(msg),
        warn: msg => enabledWarnings.push(msg),
        error: () => {}
      }
    });

    assert.equal(enabledWarnings.some(w => /GEMINI_API_KEY/i.test(w)), false);
    assert.equal(enabledSummary.llmEnabled, true);
    assert.equal(enabledSummary.llmCalls, 1);
    assert.equal(enabledSummary.failedDomains, 1);
    assert.equal(enabledSummary.dnsDeadDomains, 1);
    const enabledSummaryLine = enabledLogs.find(l => l.includes('[Organizer Website Sync] Domains:'));
    assert.ok(enabledSummaryLine);
    assert.match(enabledSummaryLine, /llmEnabled=true/);
    assert.match(enabledSummaryLine, /llmCalls=1/);
    assert.match(enabledSummaryLine, /failedDomains=1/);
    assert.match(enabledSummaryLine, /dnsDeadDomains=1/);
  });

  it('Seam 15 (Issue #71): records llmEnabled on drip checkpoints and invalidates legacy/false zero-yield checkpoints when Gemini is enabled', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-llmenabled-cp-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const nowMs = now.getTime();
    const fiveDaysAgo = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Legacy zero-yield checkpoint (lacking llmEnabled)
    await cacheStore.write('drip_checkpoint|https://zero-legacy.org.au/', {
      lastCrawledAt: fiveDaysAgo,
      lastYieldCount: 0
    });
    // 2. Explicit llmEnabled: false zero-yield checkpoint
    await cacheStore.write('drip_checkpoint|https://zero-no-llm.org.au/', {
      lastCrawledAt: fiveDaysAgo,
      lastYieldCount: 0,
      llmEnabled: false
    });
    // 3. Explicit llmEnabled: true zero-yield checkpoint (must still wait 30 days)
    await cacheStore.write('drip_checkpoint|https://zero-with-llm.org.au/', {
      lastCrawledAt: fiveDaysAgo,
      lastYieldCount: 0,
      llmEnabled: true
    });
    // 4. Productive checkpoint lacking llmEnabled (must still respect 7-day productive cooldown)
    await cacheStore.write('drip_checkpoint|https://prod-legacy.org.au/', {
      lastCrawledAt: fiveDaysAgo,
      lastYieldCount: 2
    });

    const organizers = [
      { id: 'org_zero_legacy', name: 'Zero Legacy', website: 'https://zero-legacy.org.au/' },
      { id: 'org_zero_no_llm', name: 'Zero No LLM', website: 'https://zero-no-llm.org.au/' },
      { id: 'org_zero_with_llm', name: 'Zero With LLM', website: 'https://zero-with-llm.org.au/' },
      { id: 'org_prod_legacy', name: 'Prod Legacy', website: 'https://prod-legacy.org.au/' }
    ];

    // With llmEnabled: false -> all 4 remain in backoff
    const targetsWithoutLlm = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now,
      llmEnabled: false
    });
    assert.deepEqual(targetsWithoutLlm, []);

    // With llmEnabled: true -> zero-yield checkpoints lacking llmEnabled: true become eligible
    const targetsWithLlm = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now,
      llmEnabled: true
    });
    assert.deepEqual(
      targetsWithLlm.map(t => t.organizer.id).sort(),
      ['org_zero_legacy', 'org_zero_no_llm']
    );

    // runOrganizerWebsiteSync persists llmEnabled: false when Gemini is disabled,
    // and llmEnabled: true when Gemini is enabled
    const syncCache = createFileCacheStore(path.join(tmpDir, 'sync-cache.json'));
    const firecrawlClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        return { url, html: '<html><body>Brochure</body></html>', markdown: '# Brochure', links: [] };
      },
      async flushCache() {}
    };

    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({
        organizers: [{ id: 'org_1', name: 'Organizer 1', website: 'https://club1-cp.org.au/' }]
      }),
      firecrawlClient,
      geminiClient: null,
      cacheStore: syncCache,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    const cpWithoutLlm = await syncCache.read('drip_checkpoint|https://club1-cp.org.au/');
    assert.equal(cpWithoutLlm.llmEnabled, false);
    assert.equal(cpWithoutLlm.lastYieldCount, 0);

    // Re-running with Gemini enabled picks up club1-cp immediately and updates checkpoint to llmEnabled: true
    const rerunSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({
        organizers: [{ id: 'org_1', name: 'Organizer 1', website: 'https://club1-cp.org.au/' }]
      }),
      firecrawlClient,
      geminiClient: {
        async generateStructuredJson() {
          return { activities: [] };
        }
      },
      cacheStore: syncCache,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(rerunSummary.processedDomains, 1);
    const cpWithLlm = await syncCache.read('drip_checkpoint|https://club1-cp.org.au/');
    assert.equal(cpWithLlm.llmEnabled, true);
    assert.equal(cpWithLlm.lastYieldCount, 0);
  });

  it('Seam 16 (Issue #71): skips 30-day zero-yield checkpoint on LLM failure and trips per-run circuit breaker on 401/403/429', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-llm-cb-'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];
    const organizers = [
      { id: 'org_1', name: 'Organizer 1', website: 'https://club1-cb.org.au/' },
      { id: 'org_2', name: 'Organizer 2', website: 'https://club2-cb.org.au/' },
      { id: 'org_3', name: 'Organizer 3', website: 'https://club3-cb.org.au/' }
    ];

    const firecrawlClient = {
      async map(url) {
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        return {
          url,
          html: '<html><body><p>Tuesday Social Badminton 7pm</p></body></html>',
          markdown: '# Tuesday Social Badminton 7pm',
          links: []
        };
      },
      async flushCache() {}
    };

    // 1. Transient 503 on org_1 -> does NOT checkpoint org_1 as 30-day zero-yield, does NOT trip circuit breaker
    const transientCache = createFileCacheStore(path.join(tmpDir, 'transient-cache.json'));
    let transientCalls = 0;
    const transientSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: organizers.slice(0, 2), venues }),
      firecrawlClient,
      geminiClient: {
        async generateStructuredJson() {
          transientCalls += 1;
          if (transientCalls === 1) {
            const err = new Error('Gemini Flash HTTP 503: Service Unavailable');
            err.status = 503;
            throw err;
          }
          return {
            activities: [{
              title: 'Tuesday Social Badminton',
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '19:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            }]
          };
        }
      },
      cacheStore: transientCache,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 2, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(transientCalls, 2);
    assert.equal(transientSummary.llmCalls, 2);
    assert.equal(transientSummary.llmFailures, 1);
    assert.equal(transientSummary.llmCircuitBreakerTripped, false);
    assert.equal(transientSummary.upsertedCount, 1);
    assert.equal(await transientCache.read('drip_checkpoint|https://club1-cb.org.au/'), null);
    const club2Cp = await transientCache.read('drip_checkpoint|https://club2-cb.org.au/');
    assert.equal(club2Cp.lastYieldCount, 1);
    assert.equal(club2Cp.llmEnabled, true);

    // 2. Fatal auth errors (401 and 403) trip the per-run circuit breaker and skip subsequent LLM calls & 0-yield checkpoints
    for (const authStatus of [401, 403]) {
      const authCache = createFileCacheStore(path.join(tmpDir, `auth-${authStatus}-cache.json`));
      let authCalls = 0;
      let authBreaker = false;
      const authSummary = await runOrganizerWebsiteSync({
        adapter: createMemoryAdapter({ organizers, venues }),
        firecrawlClient,
        geminiClient: {
          getCircuitBreakerState() {
            return { tripped: authBreaker, reason: authBreaker ? 'auth_error' : null, status: authBreaker ? authStatus : null };
          },
          async generateStructuredJson() {
            authCalls += 1;
            authBreaker = true;
            const err = new Error(`Gemini Flash HTTP ${authStatus}: Unauthorized`);
            err.status = authStatus;
            err.circuitBreakerTripped = true;
            err.circuitBreakerReason = 'auth_error';
            throw err;
          }
        },
        cacheStore: authCache,
        dnsLookup: okDnsLookup,
        options: { dryRun: false, maxDomains: 3, now },
        logger: { log() {}, warn() {}, error() {} }
      });

      assert.equal(authCalls, 1);
      assert.equal(authSummary.llmCalls, 1);
      assert.equal(authSummary.llmFailures, 1);
      assert.equal(authSummary.llmCircuitBreakerTripped, true);
      assert.equal(authSummary.llmCircuitBreakerReason, 'auth_error');
      assert.equal(await authCache.read('drip_checkpoint|https://club1-cb.org.au/'), null);
      assert.equal(await authCache.read('drip_checkpoint|https://club2-cb.org.au/'), null);
      assert.equal(await authCache.read('drip_checkpoint|https://club3-cb.org.au/'), null);
    }

    // 3. End-to-end with real createGeminiFlashClient returning persistent 429:
    // retries 1st domain (3 fetch calls), trips circuit breaker on persistent 429, skips 2nd & 3rd domains
    const quotaCache = createFileCacheStore(path.join(tmpDir, 'quota-cache.json'));
    let fetchCalls = 0;
    const sleepCalls = [];
    const realQuotaClient = createGeminiFlashClient({
      apiKey: 'test-key',
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return { ok: false, status: 429, async text() { return 'Quota exceeded'; } };
      },
      logger: { warn() {}, error() {} }
    });

    const quotaSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      geminiClient: realQuotaClient,
      cacheStore: quotaCache,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(fetchCalls, 3);
    assert.deepEqual(sleepCalls, [500, 1000]);
    assert.equal(quotaSummary.llmCalls, 1);
    assert.equal(quotaSummary.llmFailures, 1);
    assert.equal(quotaSummary.llmCircuitBreakerTripped, true);
    assert.equal(quotaSummary.llmCircuitBreakerReason, 'quota_exceeded');
    assert.equal(await quotaCache.read('drip_checkpoint|https://club1-cb.org.au/'), null);
    assert.equal(await quotaCache.read('drip_checkpoint|https://club2-cb.org.au/'), null);
    assert.equal(await quotaCache.read('drip_checkpoint|https://club3-cb.org.au/'), null);
  });

  it('Seam 17 (Issue #72): probes Firecrawl /health at startup and aborts cleanly without scanning or checkpointing when unreachable or unhealthy', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-health-abort-'));

    // 1. Unreachable /health (rejects)
    let unreachableScanCalls = 0;
    let unreachableMapCalls = 0;
    let unreachableScrapeCalls = 0;
    const unreachableWarnings = [];
    const unreachableCache = createFileCacheStore(path.join(tmpDir, 'unreachable-cache.json'));

    const unreachableSummary = await runOrganizerWebsiteSync({
      adapter: {
        async scanOrganizers() { unreachableScanCalls += 1; return []; },
        async scanVenues() { unreachableScanCalls += 1; return []; },
        async scanActivities() { unreachableScanCalls += 1; return []; }
      },
      firecrawlClient: {
        async health() {
          throw new Error('connect ECONNREFUSED 127.0.0.1:3002');
        },
        async map() { unreachableMapCalls += 1; return { links: [] }; },
        async scrape() { unreachableScrapeCalls += 1; return {}; },
        async flushCache() {}
      },
      cacheStore: unreachableCache,
      options: { dryRun: false, maxDomains: 5 },
      logger: { log() {}, warn: msg => unreachableWarnings.push(msg), error() {} }
    });

    assert.equal(unreachableSummary.firecrawlAvailable, false);
    assert.equal(unreachableSummary.skippedReason, 'firecrawl_unavailable');
    assert.equal(unreachableScanCalls, 0);
    assert.equal(unreachableMapCalls, 0);
    assert.equal(unreachableScrapeCalls, 0);
    assert.ok(unreachableWarnings.some(w => /health|unavailable/i.test(w)));

    // 2. Unhealthy /health payload ({ status: 'error' } and { ok: false })
    for (const badPayload of [{ status: 'error' }, { ok: false }]) {
      let badScanCalls = 0;
      const badWarnings = [];
      const badSummary = await runOrganizerWebsiteSync({
        adapter: {
          async scanOrganizers() { badScanCalls += 1; return []; },
          async scanVenues() { badScanCalls += 1; return []; },
          async scanActivities() { badScanCalls += 1; return []; }
        },
        firecrawlClient: {
          async health() { return badPayload; },
          async map() { throw new Error('map should not be called'); },
          async scrape() { throw new Error('scrape should not be called'); },
          async flushCache() {}
        },
        cacheStore: unreachableCache,
        options: { dryRun: false, maxDomains: 5 },
        logger: { log() {}, warn: msg => badWarnings.push(msg), error() {} }
      });

      assert.equal(badSummary.firecrawlAvailable, false);
      assert.equal(badSummary.skippedReason, 'firecrawl_unhealthy');
      assert.equal(badScanCalls, 0);
      assert.ok(badWarnings.some(w => /unhealthy|health/i.test(w)));
    }

    // 3. Healthy /health ({ status: 'ok' }) proceeds normally
    let healthChecks = 0;
    const healthySummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({
        organizers: [{ id: 'org_h1', name: 'Healthy Org', website: 'https://healthy.org.au/' }]
      }),
      firecrawlClient: {
        async health() {
          healthChecks += 1;
          return { status: 'ok' };
        },
        async map(url) { return { url, links: [url], fromCache: false }; },
        async scrape(url) { return { url, html: '<html><body>Brochure</body></html>', markdown: '# Brochure', links: [] }; },
        async flushCache() {}
      },
      cacheStore: createFileCacheStore(path.join(tmpDir, 'healthy-cache.json')),
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: new Date('2026-11-28T10:00:00+08:00') },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(healthChecks, 1);
    assert.equal(healthySummary.firecrawlAvailable, true);
    assert.equal(healthySummary.processedDomains, 1);
  });

  it('Seam 18 (Issue #72): falls back to raw HTTP fetch on RENDER_FAILED or timeout for HTML pages and runs JSON-LD and Gemini Flash extraction', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-raw-fallback-'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];
    const organizers = [
      { id: 'org_jsonld', name: 'JSON-LD Club', website: 'https://jsonld-fallback.org.au/' },
      { id: 'org_llm', name: 'LLM Club', website: 'https://llm-fallback.org.au/' }
    ];

    const rawFetchCalls = [];
    const fetchFn = async (url, init) => {
      if (url === 'http://firecrawl.local/health') {
        return { ok: true, status: 200, async json() { return { status: 'ok' }; } };
      }
      if (url === 'http://firecrawl.local/v2/map') {
        const body = JSON.parse(init.body);
        return { ok: true, status: 200, async json() { return { success: true, links: [body.url] }; } };
      }
      if (url === 'http://firecrawl.local/v2/scrape') {
        const body = JSON.parse(init.body);
        if (body.url.includes('jsonld-fallback.org.au')) {
          return {
            ok: true,
            status: 200,
            async json() { return { success: false, code: 'RENDER_FAILED', error: 'chrome-error://chromewebdata/' }; }
          };
        }
        return {
          ok: true,
          status: 200,
          async json() { return { success: false, code: 'RENDER_FAILED', error: 'the page did not finish loading in time' }; }
        };
      }
      rawFetchCalls.push(url);
      if (url.includes('jsonld-fallback.org.au')) {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          async text() {
            return `<html><head><script type="application/ld+json">${JSON.stringify({
              '@type': 'SportsEvent',
              name: 'Sunday Morning Run',
              startDate: '2027-02-07T08:00:00+08:00',
              location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
            })}</script></head><body><p>Run</p></body></html>`;
          }
        };
      }
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        async text() {
          return `<html><body>
            <style>.x{color:red}</style>
            <script>console.log('noise')</script>
            <noscript>Enable JS</noscript>
            <svg><circle r="5"/><text>Icon</text></svg>
            <p>Join <a href="/club/badminton">Social Badminton</a> every Tuesday at 7pm.</p>
          </body></html>`;
        }
      };
    };

    const firecrawlClient = createFirecrawlClient({
      baseUrl: 'http://firecrawl.local',
      fetchFn,
      sleepFn: async () => {},
      delayMs: 0,
      logger: { log() {}, warn() {}, error() {} }
    });

    const seenMarkdown = [];
    const adapter = createMemoryAdapter({ organizers, venues });
    const summary = await runOrganizerWebsiteSync({
      adapter,
      firecrawlClient,
      geminiClient: {
        async generateStructuredJson({ prompt }) {
          seenMarkdown.push(prompt.split('\nMarkdown:\n')[1] || '');
          return {
            activities: [{
              title: 'Social Badminton',
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '19:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            }]
          };
        }
      },
      cacheStore: createFileCacheStore(path.join(tmpDir, 'cache.json')),
      dnsLookup: okDnsLookup,
      fetchFn,
      options: { dryRun: false, maxDomains: 2, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(rawFetchCalls.length, 2);
    assert.equal(summary.rawHttpFallbackCalls, 2);
    assert.equal(summary.rawHttpFallbackSuccesses, 2);
    assert.equal(summary.failedDomains, 0);
    assert.equal(summary.upsertedCount, 2);
    assert.equal(seenMarkdown.length, 1);
    assert.doesNotMatch(seenMarkdown[0], /console\.log|Enable JS|Icon|\.x\{/);
    assert.match(seenMarkdown[0], /\[Social Badminton\]\(https:\/\/llm-fallback\.org\.au\/club\/badminton\)/);
  });

  it('Seam 19 (Issue #72): never invokes raw HTTP fallback for .pdf URLs or hard DNS / connection-refused failures', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-no-fallback-'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const organizers = [
      { id: 'org_refused', name: 'Refused Club', website: 'https://refused-fallback.org.au/' },
      { id: 'org_dns_err', name: 'DNS Err Club', website: 'https://dns-err-fallback.org.au/' }
    ];
    const pdfSeeds = [
      { organizerId: 'org_pdf', organizerName: 'Council PDF', url: 'https://council.wa.gov.au/timetable.pdf', venueName: 'Kings Park' }
    ];

    const rawFetchCalls = [];
    const firecrawlClient = createFirecrawlClient({
      baseUrl: 'http://firecrawl.local',
      sleepFn: async () => {},
      delayMs: 0,
      logger: { log() {}, warn() {}, error() {} },
      fetchFn: async (url, init) => {
        if (url === 'http://firecrawl.local/health') {
          return { ok: true, status: 200, async json() { return { status: 'ok' }; } };
        }
        if (url === 'http://firecrawl.local/v2/map') {
          const body = JSON.parse(init.body);
          return { ok: true, status: 200, async json() { return { success: true, links: [body.url] }; } };
        }
        if (url === 'http://firecrawl.local/v2/scrape') {
          const body = JSON.parse(init.body);
          if (body.url.endsWith('.pdf')) {
            return { ok: true, status: 200, async json() { return { success: false, code: 'RENDER_FAILED', error: 'timeout' }; } };
          }
          if (body.url.includes('refused-fallback.org.au')) {
            return { ok: false, status: 502, async text() { return '{"success":false,"code":"RENDER_FAILED","error":"net::ERR_CONNECTION_REFUSED"}'; } };
          }
          return { ok: false, status: 502, async text() { return '{"success":false,"code":"RENDER_FAILED","error":"net::ERR_NAME_NOT_RESOLVED"}'; } };
        }
        rawFetchCalls.push(url);
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), async text() { return '<html/>'; } };
      }
    });

    const summary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers }),
      firecrawlClient,
      cacheStore: createFileCacheStore(path.join(tmpDir, 'cache.json')),
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 3, pdfTimetableSeeds: pdfSeeds, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    assert.equal(rawFetchCalls.length, 0);
    assert.equal(summary.rawHttpFallbackCalls, 0);
    assert.equal(summary.rawHttpFallbackSuccesses, 0);
    assert.equal(summary.failedDomains, 3);
  });

  it('Seam 20 (Issue #73): filterCandidateUrls matches expanded club schedule keywords', () => {
    const baseUrl = 'https://www.perthclub.org.au/';
    const expandedPaths = [
      '/training',
      '/programs',
      '/programmes',
      '/play',
      '/social',
      '/competitions',
      '/workshops',
      '/activities'
    ];

    for (const p of expandedPaths) {
      const candidate = `https://www.perthclub.org.au${p}`;
      const result = filterCandidateUrls([candidate, 'https://www.perthclub.org.au/about'], baseUrl, { maxUrls: 5 });
      assert.deepEqual(result, [candidate], `Expected ${p} to match candidate filter`);
    }
  });

  it('Seam 21 (Issue #73): falls back to homepage HTML link discovery when /v2/map yields only homepage, excluding off-domain and already-scraped URLs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-home-links-'));
    const now = new Date('2026-11-28T10:00:00+08:00');
    const organizers = [
      { id: 'org_home_only', name: 'Perth Rowing Club', website: 'https://rowingwa.org.au/' },
      { id: 'org_no_links', name: 'Quiet Club', website: 'https://quietclub.org.au/' },
      { id: 'org_has_map', name: 'Mapped Club', website: 'https://mappedclub.org.au/' }
    ];

    const scrapedOrder = [];
    const firecrawlClient = {
      async health() { return { status: 'ok' }; },
      async map(url) {
        if (url.includes('rowingwa.org.au')) {
          return { url, links: ['https://rowingwa.org.au/', 'https://rowingwa.org.au/about'], fromCache: false };
        }
        if (url.includes('quietclub.org.au')) {
          return { url, links: ['https://quietclub.org.au/'], fromCache: false };
        }
        return {
          url,
          links: ['https://mappedclub.org.au/', 'https://mappedclub.org.au/events'],
          fromCache: false
        };
      },
      async scrape(url) {
        scrapedOrder.push(url);
        if (url === 'https://rowingwa.org.au/') {
          return {
            url,
            html: `<html><body>
              <nav>
                <a href="/">Home</a>
                <a href="https://rowingwa.org.au/">Home Full</a>
                <a href="/about">About</a>
                <a href="/training">Training</a>
                <a href="/training">Training Duplicate</a>
                <a href="https://rowingwa.org.au/programs">Programs</a>
                <a href="/workshops">Workshops</a>
                <a href="https://external-club.org.au/events">External Events</a>
                <a href="mailto:info@rowingwa.org.au">Email</a>
              </nav>
            </body></html>`,
            markdown: '# Perth Rowing Club'
          };
        }
        if (url === 'https://rowingwa.org.au/training') {
          return {
            url,
            html: `<html><body><script type="application/ld+json">${JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'Event',
              name: 'Morning Squad Training',
              startDate: '2026-12-01T06:00:00+08:00',
              location: { '@type': 'Place', name: 'Swan River Shed', address: 'Perth WA 6000' }
            })}</script></body></html>`,
            markdown: 'Morning Squad Training'
          };
        }
        if (url === 'https://rowingwa.org.au/programs') {
          return {
            url,
            html: `<html><body><script type="application/ld+json">${JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'Event',
              name: 'Learn to Row Program',
              startDate: '2026-12-02T07:00:00+08:00',
              location: { '@type': 'Place', name: 'Swan River Shed', address: 'Perth WA 6000' }
            })}</script></body></html>`,
            markdown: 'Learn to Row Program'
          };
        }
        if (url === 'https://quietclub.org.au/') {
          return {
            url,
            html: '<html><body><a href="/">Home</a><a href="/contact">Contact</a><a href="https://other.org.au/events">Other</a></body></html>',
            markdown: '# Quiet Club'
          };
        }
        if (url === 'https://mappedclub.org.au/events') {
          return {
            url,
            html: '<html><body><a href="/training">Training</a></body></html>',
            markdown: '# Mapped Club Events'
          };
        }
        return { url, html: '<html></html>', markdown: '' };
      },
      async flushCache() {}
    };

    const summary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers }),
      firecrawlClient,
      cacheStore: createFileCacheStore(path.join(tmpDir, 'cache.json')),
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, maxUrlsPerDomain: 3, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    // rowingwa: homepage + 2 highest-scoring discovered subpages (/training, /programs) = 3 total (workshops capped out by maxUrlsPerDomain: 3)
    const rowingScrapes = scrapedOrder.filter(u => u.includes('rowingwa.org.au'));
    assert.deepEqual(rowingScrapes, [
      'https://rowingwa.org.au/',
      'https://rowingwa.org.au/training',
      'https://rowingwa.org.au/programs'
    ]);
    // Off-domain never scraped
    assert.equal(scrapedOrder.some(u => u.includes('external-club.org.au') || u.includes('other.org.au')), false);
    // quietclub: only homepage scraped, no re-scrape
    assert.deepEqual(scrapedOrder.filter(u => u.includes('quietclub.org.au')), ['https://quietclub.org.au/']);
    // mappedclub: /v2/map returned /events, so homepage link-discovery fallback is not triggered
    assert.deepEqual(scrapedOrder.filter(u => u.includes('mappedclub.org.au')), ['https://mappedclub.org.au/events']);
    assert.equal(summary.upsertedCount, 2);
  });

  it('Seam 22 (Issue #89): activates temporary cooldown after repeated EAI_AGAIN failures, skips during cooldown, and recovers cleanly when DNS resolves again', async () => {
    assert.equal(DEFAULT_TRANSIENT_DNS_FAILURE_THRESHOLD, 3);
    assert.equal(DEFAULT_TRANSIENT_DNS_COOLDOWN_MS, 48 * 60 * 60 * 1000);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-eai-cooldown-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const t0 = new Date('2026-11-28T10:00:00+08:00');
    const t0Ms = t0.getTime();
    const hourMs = 60 * 60 * 1000;

    const organizers = [
      { id: 'org_flaky', name: 'Flaky Organizer', website: 'https://flaky-eai.org.au/' },
      { id: 'org_steady', name: 'Steady Organizer', website: 'https://steady-org.org.au/' }
    ];
    const venues = [
      { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
    ];

    let flakyResolves = false;
    const dnsLookupCalls = [];
    const dnsLookup = async (hostname) => {
      dnsLookupCalls.push(hostname);
      if (hostname === 'flaky-eai.org.au' && !flakyResolves) {
        const err = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
        err.code = 'EAI_AGAIN';
        throw err;
      }
      return { address: '93.184.216.34', family: 4 };
    };

    const firecrawlCalls = [];
    const firecrawlClient = {
      async health() { return { status: 'ok' }; },
      async map(url) {
        firecrawlCalls.push(`map:${url}`);
        return { url, links: [url], fromCache: false };
      },
      async scrape(url) {
        firecrawlCalls.push(`scrape:${url}`);
        return {
          url,
          html: `<script type="application/ld+json">${JSON.stringify({
            '@type': 'Event',
            name: 'Recovered Social Session',
            startDate: '2026-12-20T08:00:00',
            location: { '@type': 'Place', name: 'Kings Park', geo: { latitude: -31.9615, longitude: 115.8435 } }
          })}</script>`,
          links: []
        };
      },
      async flushCache() {}
    };

    // Run 1 (t=0h) and Run 2 (t=+4h): below threshold -> skipped without cooldown activation
    const run1 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t0 },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run1.dnsTransientFailures, 1);
    assert.equal(run1.dnsTransientCooldowns, 0);
    assert.equal(run1.dnsDeadDomains, 0);
    assert.equal(run1.processedDomains, 1);
    assert.equal(await cacheStore.read('drip_checkpoint|https://flaky-eai.org.au/'), null);

    // Run 2 (t=+4h): steady-org is on 7d cooldown; flaky-eai fails a 2nd time
    const t4h = new Date(t0Ms + 4 * hourMs);
    const eligibleBeforeRun2 = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now: t4h
    });
    assert.deepEqual(eligibleBeforeRun2.map(t => t.organizer.id), ['org_flaky']);

    const run2 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t4h },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run2.dnsTransientFailures, 1);
    assert.equal(run2.dnsTransientCooldowns, 0);
    assert.equal(run2.processedDomains, 0);

    // Run 3 (t=+8h): 3rd consecutive EAI_AGAIN activates 48h cooldown
    const t8h = new Date(t0Ms + 8 * hourMs);
    const eligibleBeforeRun3 = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now: t8h
    });
    assert.deepEqual(eligibleBeforeRun3.map(t => t.organizer.id), ['org_flaky']);

    const run3 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t8h },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run3.dnsTransientFailures, 1);
    assert.equal(run3.dnsTransientCooldowns, 1);
    assert.equal(run3.dnsDeadDomains, 0);
    assert.equal(await cacheStore.read('drip_checkpoint|https://flaky-eai.org.au/'), null);

    // Run 4 (t=+12h, during 48h cooldown): target skipped before DNS lookup or Firecrawl
    const t12h = new Date(t0Ms + 12 * hourMs);
    const duringCooldownTargets = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      cacheStore,
      now: t12h
    });
    assert.equal(duringCooldownTargets.length, 0);

    // --force and --refresh still bypass the temporary cooldown
    const forcedTargets = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[0]],
      cacheStore,
      now: t12h,
      force: true
    });
    assert.deepEqual(forcedTargets.map(t => t.organizer.id), ['org_flaky']);
    const refreshedTargets = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[0]],
      cacheStore,
      now: t12h,
      refresh: true
    });
    assert.deepEqual(refreshedTargets.map(t => t.organizer.id), ['org_flaky']);

    dnsLookupCalls.length = 0;
    firecrawlCalls.length = 0;
    const run4 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers, venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t12h },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run4.eligibleDomains, 0);
    assert.equal(run4.preflightRejectedDomains, 0);
    assert.equal(run4.dnsTransientFailures, 0);
    assert.equal(run4.dnsTransientCooldowns, 0);
    assert.equal(dnsLookupCalls.length, 0);
    assert.equal(firecrawlCalls.length, 0);

    // Run 5 (t=+57h, past 48h cooldown): DNS recovers -> syncs Activity and clears transient DNS failure state
    const t57h = new Date(t8h.getTime() + 49 * hourMs);
    flakyResolves = true;
    const recoveryAdapter = createMemoryAdapter({ organizers, venues });
    const run5 = await runOrganizerWebsiteSync({
      adapter: recoveryAdapter,
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t57h },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run5.processedDomains, 1);
    assert.equal(run5.upsertedCount, 1);
    assert.equal(run5.dnsTransientFailures, 0);
    assert.equal(run5.dnsTransientCooldowns, 0);

    const recoveredCheckpoint = await cacheStore.read('drip_checkpoint|https://flaky-eai.org.au/');
    assert.equal(recoveredCheckpoint.lastYieldCount, 1);
    assert.equal(recoveredCheckpoint.consecutiveFailures, 0);

    // Post-recovery resilience: after 7d productive cooldown expires, a single EAI_AGAIN must NOT re-trigger cooldown
    const postRecoveryNow = new Date(t57h.getTime() + 8 * 24 * hourMs);
    flakyResolves = false;
    const run6 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizers[0]], venues }),
      firecrawlClient,
      cacheStore,
      dnsLookup,
      options: { dryRun: false, maxDomains: 1, now: postRecoveryNow },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(run6.dnsTransientFailures, 1);
    assert.equal(run6.dnsTransientCooldowns, 0);

    const stillEligible = await selectDripOrganizerTargets({
      organizersCatalog: [organizers[0]],
      cacheStore,
      now: new Date(postRecoveryNow.getTime() + 4 * hourMs)
    });
    assert.deepEqual(stillEligible.map(t => t.organizer.id), ['org_flaky']);
  });

  it('Seam 23 (Issue #89): handles persistent EAI_AGAIN re-cooldown, shared-domain deduplication, dry-run cache isolation, and canary outage discarding', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-eai-edge-'));
    const hourMs = 60 * 60 * 1000;
    const t0 = new Date('2026-11-28T10:00:00+08:00');
    const t0Ms = t0.getTime();

    const makeOkFirecrawl = () => ({
      async health() { return { status: 'ok' }; },
      async map(url) { return { url, links: [url], fromCache: false }; },
      async scrape(url) { return { url, html: '<html><body><p>Timetable</p></body></html>', markdown: '', links: [] }; },
      async flushCache() {}
    });

    // 1. Persistent EAI_AGAIN after cooldown expires immediately re-enters 48h cooldown
    const persistentCache = createFileCacheStore(path.join(tmpDir, 'persistent.json'));
    const persistentOrg = [{ id: 'org_persist', name: 'Persistent Flaky Organizer', website: 'https://persist-eai.org.au/' }];
    const persistentDnsCalls = [];
    const alwaysEaiDns = async (hostname) => {
      persistentDnsCalls.push(hostname);
      if (hostname === 'google.com') {
        return { address: '142.250.70.46', family: 4 };
      }
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    for (let i = 0; i < 3; i += 1) {
      await runOrganizerWebsiteSync({
        adapter: createMemoryAdapter({ organizers: persistentOrg }),
        firecrawlClient: makeOkFirecrawl(),
        cacheStore: persistentCache,
        dnsLookup: alwaysEaiDns,
        options: { dryRun: false, maxDomains: 1, now: new Date(t0Ms + i * 4 * hourMs) },
        logger: { log() {}, warn() {}, error() {} }
      });
    }

    // Past 48h from 3rd failure (t0 + 8h + 49h = t0 + 57h), fails again -> immediately re-enters cooldown
    const t57h = new Date(t0Ms + 57 * hourMs);
    const reFailSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: persistentOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: persistentCache,
      dnsLookup: alwaysEaiDns,
      options: { dryRun: false, maxDomains: 1, now: t57h },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(reFailSummary.dnsTransientFailures, 1);
    assert.equal(reFailSummary.dnsTransientCooldowns, 1);

    // 4h later, skipped cleanly without invoking DNS lookup
    persistentDnsCalls.length = 0;
    const skippedAgain = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: persistentOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: persistentCache,
      dnsLookup: alwaysEaiDns,
      options: { dryRun: false, maxDomains: 1, now: new Date(t57h.getTime() + 4 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(skippedAgain.eligibleDomains, 0);
    assert.equal(persistentDnsCalls.length, 0);

    // 2. Two targets sharing the same domain only count once per run and both skip once cooldown activates
    const sharedCache = createFileCacheStore(path.join(tmpDir, 'shared.json'));
    const sharedSeeds = [
      { organizerId: 'org_shared_1', organizerName: 'Shared Leisure 1', url: 'https://shared-flaky.wa.gov.au/pool.pdf', venueName: 'Pool' },
      { organizerId: 'org_shared_2', organizerName: 'Shared Leisure 2', url: 'https://shared-flaky.wa.gov.au/gym.pdf', venueName: 'Gym' }
    ];
    for (let runIdx = 0; runIdx < 2; runIdx += 1) {
      const res = await runOrganizerWebsiteSync({
        adapter: createMemoryAdapter(),
        firecrawlClient: makeOkFirecrawl(),
        cacheStore: sharedCache,
        dnsLookup: alwaysEaiDns,
        options: { dryRun: false, maxDomains: 5, pdfTimetableSeeds: sharedSeeds, now: new Date(t0Ms + runIdx * 4 * hourMs) },
        logger: { log() {}, warn() {}, error() {} }
      });
      assert.equal(res.dnsTransientFailures, 2);
      assert.equal(res.dnsTransientCooldowns, 0);
      const stillQueued = await selectDripOrganizerTargets({
        pdfTimetableSeeds: sharedSeeds,
        cacheStore: sharedCache,
        now: new Date(t0Ms + (runIdx * 4 + 1) * hourMs)
      });
      assert.equal(stillQueued.length, 2);
    }

    const sharedRun3 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter(),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: sharedCache,
      dnsLookup: alwaysEaiDns,
      options: { dryRun: false, maxDomains: 5, pdfTimetableSeeds: sharedSeeds, now: new Date(t0Ms + 8 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(sharedRun3.dnsTransientCooldowns, 1);
    const sharedAfterCooldown = await selectDripOrganizerTargets({
      pdfTimetableSeeds: sharedSeeds,
      cacheStore: sharedCache,
      now: new Date(t0Ms + 12 * hourMs)
    });
    assert.equal(sharedAfterCooldown.length, 0);

    // 3. dryRun: true leaves cache untouched (neither increments failures nor clears existing failure state)
    const dryCache = createFileCacheStore(path.join(tmpDir, 'dry.json'));
    const dryOrg = [{ id: 'org_dry', name: 'Dry Organizer', website: 'https://dry-eai.org.au/' }];
    let dryShouldResolve = false;
    const dryDnsLookup = async (hostname) => {
      if (hostname === 'google.com' || dryShouldResolve) {
        return { address: '93.184.216.34', family: 4 };
      }
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    // Seed 2 real failures
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: dryOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: dryCache,
      dnsLookup: dryDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t0 },
      logger: { log() {}, warn() {}, error() {} }
    });
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: dryOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: dryCache,
      dnsLookup: dryDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: new Date(t0Ms + 4 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    const beforeDry = await dryCache.read('dns_transient|dry-eai.org.au');
    assert.equal(beforeDry.consecutiveFailures, 2);

    // Dry-run failure must not increment to 3 or activate cooldown
    const dryFailRun = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: dryOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: dryCache,
      dnsLookup: dryDnsLookup,
      options: { dryRun: true, maxDomains: 1, now: new Date(t0Ms + 8 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(dryFailRun.dnsTransientFailures, 1);
    assert.equal(dryFailRun.dnsTransientCooldowns, 0);
    assert.equal((await dryCache.read('dns_transient|dry-eai.org.au')).consecutiveFailures, 2);

    // Dry-run recovery must not clear the existing failure state
    dryShouldResolve = true;
    await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: dryOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: dryCache,
      dnsLookup: dryDnsLookup,
      options: { dryRun: true, maxDomains: 1, now: new Date(t0Ms + 9 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal((await dryCache.read('dns_transient|dry-eai.org.au')).consecutiveFailures, 2);

    // 4. Mid-run / post-run DNS canary failure discards buffered transient failures so outage never poisons cooldown
    const outageCache = createFileCacheStore(path.join(tmpDir, 'outage.json'));
    const outageOrg = [{ id: 'org_outage', name: 'Outage Organizer', website: 'https://outage-eai.org.au/' }];
    for (let i = 0; i < 2; i += 1) {
      await runOrganizerWebsiteSync({
        adapter: createMemoryAdapter({ organizers: outageOrg }),
        firecrawlClient: makeOkFirecrawl(),
        cacheStore: outageCache,
        dnsLookup: alwaysEaiDns,
        options: { dryRun: false, maxDomains: 1, now: new Date(t0Ms + i * 4 * hourMs) },
        logger: { log() {}, warn() {}, error() {} }
      });
    }
    assert.equal((await outageCache.read('dns_transient|outage-eai.org.au')).consecutiveFailures, 2);

    let canaryChecks = 0;
    const postRunOutageDns = async (hostname) => {
      if (hostname === 'google.com') {
        canaryChecks += 1;
        if (canaryChecks === 1) {
          return { address: '142.250.70.46', family: 4 };
        }
        throw Object.assign(new Error('getaddrinfo EAI_AGAIN google.com'), { code: 'EAI_AGAIN' });
      }
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' });
    };

    const outageSummary = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: outageOrg }),
      firecrawlClient: makeOkFirecrawl(),
      cacheStore: outageCache,
      dnsLookup: postRunOutageDns,
      options: { dryRun: false, maxDomains: 1, now: new Date(t0Ms + 8 * hourMs) },
      logger: { log() {}, warn() {}, error() {} }
    });
    assert.equal(outageSummary.dnsOutageAborted, true);
    assert.equal(outageSummary.skippedReason, 'dns_outage');
    assert.equal(outageSummary.dnsTransientCooldowns, 0);
    assert.equal((await outageCache.read('dns_transient|outage-eai.org.au')).consecutiveFailures, 2);
    const stillEligibleAfterOutage = await selectDripOrganizerTargets({
      organizersCatalog: outageOrg,
      cacheStore: outageCache,
      now: new Date(t0Ms + 9 * hourMs)
    });
    assert.deepEqual(stillEligibleAfterOutage.map(t => t.organizer.id), ['org_outage']);
  });

  it('Seam 20 (ADR 0020): deduplicates shared-host multi-branch Organizers to canonical parent while preserving multi-tenant platforms', async () => {
    const now = new Date('2026-12-03T10:00:00+08:00');
    const organizers = [
      { id: 'org_ati_scarborough', name: 'ATI Martial Arts Scarborough', website: 'https://www.atimartialarts.com.au/timetables/malaga', needs_review: true },
      { id: 'org_ati_clj', name: 'CLJ TAE KWON DO (JOONDALUP) PTY LTD', website: 'http://www.atimartialarts.com.au', needs_review: true },
      { id: 'org_ati_parent', name: 'ATI Martial Arts', website: 'https://www.atimartialarts.com.au/', needs_review: false },
      { id: 'org_ati_hamersley', name: 'ATI Martial Arts Hamersley', website: 'https://www.atimartialarts.com.au/timetables/malaga', needs_review: true },
      // Multi-tenant platform clubs on revolutionise.com.au must stay separate
      { id: 'org_club_a', name: 'Breakaways Softball Club', website: 'https://www.revolutionise.com.au/breakaways/', needs_review: false },
      { id: 'org_club_b', name: 'Canning Districts Hockey Club', website: 'https://www.revolutionise.com.au/canning/', needs_review: false }
    ];

    const selected = await selectDripOrganizerTargets({
      organizersCatalog: organizers,
      activitiesCatalog: [],
      now,
      maxDomains: 10
    });

    const atiTargets = selected.filter(t => t.websiteUrl.includes('atimartialarts.com.au'));
    assert.equal(atiTargets.length, 1);
    assert.equal(atiTargets[0].organizer.id, 'org_ati_parent');

    const revTargets = selected.filter(t => t.websiteUrl.includes('revolutionise.com.au'));
    assert.equal(revTargets.length, 2);

    // Even when all shared-host orgs are crawler_created, non-legal non-suburb shortest name wins
    const winner = selectCanonicalOrganizerForSharedHost([
      { organizer: { id: 'org_1', name: 'CLJ TAE KWON DO PTY LTD', needs_review: true }, activeActivityCount: 0 },
      { organizer: { id: 'org_2', name: 'ATI Martial Arts Scarborough', needs_review: true }, activeActivityCount: 0 },
      { organizer: { id: 'org_3', name: 'ATI Martial Arts', needs_review: true }, activeActivityCount: 0 }
    ]);
    assert.equal(winner.organizer.id, 'org_3');
  });

  it('Seam 21 (ADR 0020): resolves unmatched website venues via on-demand Places lookup, creates crawler_created Venue, and links Activities cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-places-lookup-'));
    const now = new Date('2026-12-03T10:00:00+08:00');
    const organizers = [
      { id: 'org_ati_martial_arts', name: 'ATI Martial Arts', website: 'https://www.atimartialarts.com.au/', needs_review: false }
    ];

    const initialVenues = [];
    const adapter = createMemoryAdapter({ organizers, venues: initialVenues, activities: [] });
    let lookupCalls = 0;
    const placesVenueLookup = {
      async lookupVenue({ venueName }) {
        lookupCalls += 1;
        if (venueName.includes('Joondalup')) {
          return {
            status: 'created',
            isNew: true,
            venue: {
              id: 'venue_ati_martial_arts_joondalup_qd67h2',
              name: 'ATI Martial Arts Joondalup',
              coordinates: { lat: -31.7429, lng: 115.7617 },
              geohash: 'qd67h2abc',
              google_place_id: 'ChIJAtiJoondalup',
              needs_review: true,
              review_reason: 'crawler_created'
            }
          };
        }
        return { status: 'miss', isNew: false, venue: null };
      },
      getStats() { return { apiCalls: lookupCalls }; },
      async flushCache() {}
    };

    const summary = await runOrganizerWebsiteSync({
      adapter,
      firecrawlClient: {
        async map() { return { links: ['https://www.atimartialarts.com.au/timetables/joondalup'] }; },
        async scrape(url) { return { url, html: '<html><body>Timetable</body></html>', markdown: '# Joondalup Timetable' }; },
        async flushCache() {}
      },
      geminiClient: {
        async generateStructuredJson() {
          return {
            activities: [
              {
                title: 'Little Dragons (3-4 Years Old)',
                category: 'sports',
                subcategory: 'martial arts',
                weekday: 'Monday',
                start_date: null,
                end_date: null,
                start_time: '16:00',
                end_time: '16:45',
                venue_name: 'ATI Martial Arts Joondalup - Floor 1',
                is_noise: false,
                confidence: 'high'
              },
              {
                title: 'Junior Taekwondo Intermediate',
                category: 'sports',
                subcategory: 'martial arts',
                weekday: 'Tuesday',
                start_date: null,
                end_date: null,
                start_time: '17:00',
                end_time: '18:00',
                venue_name: 'ATI Martial Arts Joondalup - Floor 1',
                is_noise: false,
                confidence: 'high'
              }
            ]
          };
        }
      },
      placesVenueLookup,
      cacheStore: createFileCacheStore(path.join(tmpDir, 'cache.json')),
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    // Lookup called only once — second activity matches the newly added venue in-memory via stripVenueSubSpace
    // without mutating the caller-provided venues catalog array.
    assert.equal(lookupCalls, 1);
    assert.equal(initialVenues.length, 0);
    assert.equal(summary.createdVenuesCount, 1);
    assert.equal(summary.upsertedVenuesCount, 1);
    assert.equal(adapter.upsertedVenueBatches.length, 1);
    assert.equal(adapter.upsertedVenueBatches[0][0].id, 'venue_ati_martial_arts_joondalup_qd67h2');
    assert.equal(adapter.upsertedVenueBatches[0][0].needs_review, true);
    assert.equal(adapter.upsertedVenueBatches[0][0].review_reason, 'crawler_created');

    assert.equal(adapter.upsertedBatches.length, 1);
    assert.equal(adapter.upsertedBatches[0].length, 2);
    for (const act of adapter.upsertedBatches[0]) {
      assert.equal(act.venue.id, 'venue_ati_martial_arts_joondalup_qd67h2');
      assert.equal(act.venue.name, 'ATI Martial Arts Joondalup');
      assert.equal(act.venue.google_place_id, 'ChIJAtiJoondalup');
      assert.equal(act.needs_review, false);
      assert.equal(act.review_reason, null);
    }
  });

  it('does not copy title into venue.name when unmatched, and resolves organizer canonical venue by google_place_id or name', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-venue-fallback-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'cache.json'));
    const now = new Date('2026-12-07T00:00:00Z');

    const adapter = createMemoryAdapter({
      organizers: [
        {
          id: 'org_unmatched_gym',
          name: 'COMPETITIVE BOXING AND FITNESS PTY LTD',
          website: 'https://competitiveboxing.example.com/timetable',
          coordinates: { lat: -31.8546163, lng: 115.8934389 }
        },
        {
          id: 'org_matched_by_place',
          name: 'Canning South Perth Football Club',
          website: 'https://cspfc.example.com/sessions',
          google_place_id: 'ChIJ_cspfc_place_1',
          coordinates: { lat: -32.0100936, lng: 115.9130783 }
        }
      ],
      venues: [
        {
          id: 'venue_wyong_reserve',
          name: 'Wyong Reserve',
          google_place_id: 'ChIJ_cspfc_place_1',
          coordinates: { lat: -32.0100936, lng: 115.9130783 }
        }
      ]
    });

    const firecrawlClient = {
      async health() { return { ok: true }; },
      async map(url) { return { links: [url] }; },
      async scrape(url) { return { url, markdown: `Timetable for ${url}`, html: '<html><body>Timetable</body></html>' }; },
      async flushCache() {}
    };

    const geminiClient = {
      async generateStructuredJson({ contextLabel }) {
        if (contextLabel.includes('competitiveboxing')) {
          return {
            activities: [
              {
                title: 'BOX n BURN',
                category: 'sports',
                weekday: 'Monday',
                start_time: '18:00',
                venue_name: null,
                is_noise: false,
                confidence: 'high'
              }
            ]
          };
        }
        return {
          activities: [
            {
              title: 'Junior Training',
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '17:00',
              venue_name: null,
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    await runOrganizerWebsiteSync({
      adapter,
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, now },
      logger: { log() {}, warn() {}, error() {} }
    });

    const upserted = adapter.upsertedBatches.flat();
    const boxing = upserted.find((a) => a.title === 'BOX n BURN');
    assert.ok(boxing);
    assert.equal(boxing.venue.name, '');
    assert.equal(boxing.venue.id, null);

    const training = upserted.find((a) => a.title === 'Junior Training');
    assert.ok(training);
    assert.equal(training.venue.id, 'venue_wyong_reserve');
    assert.equal(training.venue.name, 'Wyong Reserve');
    assert.equal(training.venue.google_place_id, 'ChIJ_cspfc_place_1');
  });

  it('Issue #118: drops out_of_region Activities and avoids inheriting Organizer suburb onto Activities that name their own Venue', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-out-of-region-'));
    const now = new Date('2026-12-09T00:00:00Z');

    // Part A: Organizer target drops out_of_region Activities instead of keeping Organizer fallback coordinates
    const orgAdapter = createMemoryAdapter({
      organizers: [
        {
          id: 'org_perth_swim',
          name: 'Perth Swim Academy',
          website: 'https://perthswim.example.com/timetable',
          coordinates: { lat: -31.9505, lng: 115.8605 }
        }
      ],
      venues: [
        {
          id: 'venue_perth_pool',
          name: 'Perth Swim Academy',
          coordinates: { lat: -31.9505, lng: 115.8605 }
        }
      ]
    });

    const lookupCalls = [];
    const placesVenueLookup = {
      async lookupVenue(params) {
        lookupCalls.push(params);
        if (params.venueName === 'Geographe Leisure Centre') {
          return { status: 'out_of_region', cached: false, venue: null, isNew: false };
        }
        return { status: 'miss', cached: false, venue: null, isNew: false };
      },
      getStats() { return { apiCalls: lookupCalls.length }; },
      async flushCache() {}
    };

    const firecrawlClient = {
      async health() { return { ok: true }; },
      async map(url) { return { links: [url] }; },
      async scrape(url) { return { url, markdown: 'Timetable', html: '<html><body>Timetable</body></html>' }; },
      async flushCache() {}
    };

    const orgGeminiClient = {
      async generateStructuredJson() {
        return {
          activities: [
            {
              title: 'Busselton Regional Squad',
              category: 'sports',
              weekday: 'Monday',
              start_time: '17:00',
              venue_name: 'Geographe Leisure Centre',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Unmatched Named Studio Session',
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '18:00',
              venue_name: 'Mystery Named Studio',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Home Venue Squad',
              category: 'sports',
              weekday: 'Wednesday',
              start_time: '19:00',
              venue_name: null,
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    const orgSummary = await runOrganizerWebsiteSync({
      adapter: orgAdapter,
      firecrawlClient,
      geminiClient: orgGeminiClient,
      placesVenueLookup,
      cacheStore: createFileCacheStore(path.join(tmpDir, 'org-cache.json')),
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 5, now, pdfTimetableSeeds: [] },
      logger: { log() {}, warn() {}, error() {} }
    });

    const orgUpserted = orgAdapter.upsertedBatches.flat();
    assert.equal(orgSummary.upsertedCount, 2);
    assert.equal(orgUpserted.find(a => a.title === 'Busselton Regional Squad'), undefined);
    assert.ok(orgUpserted.find(a => a.title === 'Unmatched Named Studio Session'));
    assert.equal(orgUpserted.find(a => a.title === 'Home Venue Squad')?.venue?.id, 'venue_perth_pool');
    assert.equal(lookupCalls.find(c => c.venueName === 'Geographe Leisure Centre')?.suburb, '');

    // Part B: PDF seed target with suburb inherits suburb on home-venue fallback, not on named venue
    const pdfAdapter = createMemoryAdapter({
      organizers: [],
      venues: [
        { id: 'venue_kings_park', name: 'Kings Park', coordinates: { lat: -31.9615, lng: 115.8435 } }
      ]
    });
    const pdfLookupCalls = [];
    const pdfPlacesLookup = {
      async lookupVenue(params) {
        pdfLookupCalls.push(params);
        return { status: 'miss', cached: false, venue: null, isNew: false };
      },
      getStats() { return { apiCalls: pdfLookupCalls.length }; },
      async flushCache() {}
    };

    await runOrganizerWebsiteSync({
      adapter: pdfAdapter,
      firecrawlClient,
      geminiClient: {
        async generateStructuredJson() {
          return {
            activities: [
              {
                title: 'Kings Park Run',
                category: 'sports',
                weekday: 'Saturday',
                start_time: '08:00',
                venue_name: 'Kings Park',
                is_noise: false,
                confidence: 'high'
              },
              {
                title: 'Fallback Pool Session',
                category: 'sports',
                weekday: 'Sunday',
                start_time: '09:00',
                venue_name: null,
                is_noise: false,
                confidence: 'high'
              }
            ]
          };
        }
      },
      placesVenueLookup: pdfPlacesLookup,
      cacheStore: createFileCacheStore(path.join(tmpDir, 'pdf-cache.json')),
      dnsLookup: okDnsLookup,
      options: {
        dryRun: false,
        maxDomains: 1,
        now,
        pdfTimetableSeeds: [
          {
            url: 'https://perthswim.example.com/perth-aquatic.pdf',
            organizerId: 'org_perth_swim',
            organizerName: 'Perth Swim Academy',
            venueName: 'Unmatched Home Pool',
            suburb: 'Perth'
          }
        ]
      },
      logger: { log() {}, warn() {}, error() {} }
    });

    const homeCall = pdfLookupCalls.find(c => c.venueName === 'Unmatched Home Pool');
    assert.ok(homeCall);
    assert.equal(homeCall.suburb, 'Perth');
    const pdfUpserted = pdfAdapter.upsertedBatches.flat();
    assert.equal(pdfUpserted.find(a => a.title === 'Kings Park Run')?.venue?.id, 'venue_kings_park');
  });

  it('Issue #126: skips Gemini extraction when Organizer website Markdown is unchanged and bypasses on content change or --refresh/--force', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myplaydex-org-hash-'));
    const cacheStore = createFileCacheStore(path.join(tmpDir, 'org-cache.json'));
    const t0 = new Date('2026-11-01T10:00:00+08:00');
    const t8d = new Date('2026-11-09T10:00:00+08:00');
    const t16d = new Date('2026-11-17T10:00:00+08:00');
    const t24d = new Date('2026-11-25T10:00:00+08:00');
    const t32d = new Date('2026-12-03T10:00:00+08:00');

    const organizer = {
      id: 'org_fremantle_rowing',
      name: 'Fremantle Rowing Club',
      website: 'https://freorowing.example.com',
      tier: 1,
      suburb: 'Fremantle'
    };
    const venue = {
      id: 'venue_kings_park',
      name: 'Kings Park',
      suburb: 'Perth',
      lat: -31.961,
      lng: 115.833,
      address: 'Kings Park, Perth WA',
      status: 'active'
    };

    let currentMarkdown = '# Weekly Schedule\r\nTuesday Social Row 6pm at Kings Park  ';
    let currentTitle = 'Tuesday Social Row';
    let geminiCalls = 0;

    const firecrawlClient = {
      async map() {
        return { links: ['https://freorowing.example.com'] };
      },
      async scrape() {
        return {
          html: '<html><body><p>No JSON-LD</p></body></html>',
          markdown: currentMarkdown
        };
      },
      async flushCache() {}
    };

    const geminiClient = {
      async generateStructuredJson() {
        geminiCalls += 1;
        return {
          activities: [
            {
              title: currentTitle,
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '18:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    const logger = { log() {}, warn() {}, error() {} };

    // 1. Initial crawl: calls Gemini and persists content hash + extraction
    const run1 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizer], venues: [venue] }),
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t0 },
      logger
    });
    assert.equal(geminiCalls, 1);
    assert.equal(run1.llmFallbackCalls, 1);
    assert.equal(run1.llmSkippedUnchanged, 0);
    assert.equal(run1.extractedCount, 1);

    // 2. Re-crawl after cooldown with whitespace-equivalent Markdown: skips Gemini
    currentMarkdown = '# Weekly Schedule\nTuesday Social Row 6pm at Kings Park\n';
    const adapter2 = createMemoryAdapter({ organizers: [organizer], venues: [venue] });
    const run2 = await runOrganizerWebsiteSync({
      adapter: adapter2,
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t8d },
      logger
    });
    assert.equal(geminiCalls, 1);
    assert.equal(run2.llmFallbackCalls, 0);
    assert.equal(run2.llmSkippedUnchanged, 1);
    assert.equal(run2.extractedCount, 1);
    assert.equal(adapter2.upsertedBatches.flat()[0].title, 'Tuesday Social Row');

    // 3. Re-crawl with --refresh: bypasses hash cache and calls Gemini
    currentTitle = 'Tuesday Social Row (Refreshed)';
    const run3 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizer], venues: [venue] }),
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, refresh: true, now: t16d },
      logger
    });
    assert.equal(geminiCalls, 2);
    assert.equal(run3.llmFallbackCalls, 1);
    assert.equal(run3.llmSkippedUnchanged, 0);

    // 4. Re-crawl with --force: bypasses hash cache and calls Gemini
    currentTitle = 'Tuesday Social Row (Forced)';
    const run4 = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizer], venues: [venue] }),
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, force: true, now: t24d },
      logger
    });
    assert.equal(geminiCalls, 3);
    assert.equal(run4.llmFallbackCalls, 1);
    assert.equal(run4.llmSkippedUnchanged, 0);

    // 5. Re-crawl with changed Markdown (no --refresh/--force): calls Gemini and updates cache
    currentMarkdown = '# Weekly Schedule\nThursday Social Row 6pm at Kings Park';
    currentTitle = 'Thursday Social Row';
    const adapter5 = createMemoryAdapter({ organizers: [organizer], venues: [venue] });
    const run5 = await runOrganizerWebsiteSync({
      adapter: adapter5,
      firecrawlClient,
      geminiClient,
      cacheStore,
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now: t32d },
      logger
    });
    assert.equal(geminiCalls, 4);
    assert.equal(run5.llmFallbackCalls, 1);
    assert.equal(run5.llmSkippedUnchanged, 0);
    assert.equal(adapter5.upsertedBatches.flat()[0].title, 'Thursday Social Row');
  });

  it('Seam 6 (Issue #127): preserves full HTML for JSON-LD extraction while stripping Markdown boilerplate before Gemini', async () => {
    const now = new Date('2026-11-01T10:00:00+08:00');
    const organizer = {
      id: 'org_freo_row',
      name: 'Fremantle Rowing Club',
      website: 'https://freorowing.example.com',
      tier: 1,
      suburb: 'Fremantle'
    };
    const venue = {
      id: 'venue_kings_park',
      name: 'Kings Park',
      suburb: 'Perth',
      lat: -31.961,
      lng: 115.833,
      address: 'Kings Park, Perth WA',
      status: 'active'
    };

    const scrapeCalls = [];
    const geminiMarkdowns = [];
    const logger = { log() {}, warn() {}, error() {} };

    // 1. JSON-LD extraction remains unaffected (onlyMainContent: false)
    const jsonLdAdapter = createMemoryAdapter({ organizers: [organizer], venues: [venue] });
    const jsonLdRun = await runOrganizerWebsiteSync({
      adapter: jsonLdAdapter,
      firecrawlClient: {
        async map() { return { links: ['https://freorowing.example.com'] }; },
        async scrape(url, opts) {
          scrapeCalls.push({ url, opts });
          return {
            html: `<html><head><script type="application/ld+json">${JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'SportsEvent',
              name: 'Swan River Regatta',
              startDate: '2026-12-15T08:00:00+08:00',
              location: { '@type': 'Place', name: 'Kings Park' }
            })}</script></head><body><footer>Footer</footer></body></html>`,
            markdown: '- [Home](/)\n- [About](/about)\n- [Contact](/contact)'
          };
        },
        async flushCache() {}
      },
      geminiClient: {
        async generateStructuredJson({ prompt }) {
          geminiMarkdowns.push(prompt.split('\nMarkdown:\n')[1] || '');
          return { activities: [] };
        }
      },
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger
    });

    assert.equal(scrapeCalls[0].opts.onlyMainContent, false);
    assert.equal(jsonLdRun.extractedCount, 1);
    assert.equal(geminiMarkdowns.length, 0);
    assert.equal(jsonLdAdapter.upsertedBatches.flat()[0].title, 'Swan River Regatta');

    // 2. Fallback to Gemini strips Markdown boilerplate while preserving schedule content
    const fallbackRun = await runOrganizerWebsiteSync({
      adapter: createMemoryAdapter({ organizers: [organizer], venues: [venue] }),
      firecrawlClient: {
        async map() { return { links: ['https://freorowing.example.com'] }; },
        async scrape() {
          return {
            html: '<html><body><p>No JSON-LD</p></body></html>',
            markdown: [
              '- [Home](https://freorowing.example.com/)',
              '- [About](https://freorowing.example.com/about)',
              '- [Contact](https://freorowing.example.com/contact)',
              '![Club Photo](https://freorowing.example.com/hero.jpg)',
              '# Weekly Timetable',
              'Tuesday Social Row — Every Tuesday 06:00 - 07:30 at Kings Park',
              '© 2026 Fremantle Rowing Club. All rights reserved.'
            ].join('\n')
          };
        },
        async flushCache() {}
      },
      geminiClient: {
        async generateStructuredJson({ prompt }) {
          geminiMarkdowns.push(prompt.split('\nMarkdown:\n')[1] || '');
          return {
            activities: [
              {
                title: 'Tuesday Social Row',
                category: 'sports',
                weekday: 'Tuesday',
                start_time: '06:00',
                end_time: '07:30',
                venue_name: 'Kings Park',
                is_noise: false,
                confidence: 'high'
              }
            ]
          };
        }
      },
      dnsLookup: okDnsLookup,
      options: { dryRun: false, maxDomains: 1, now },
      logger
    });

    assert.equal(fallbackRun.extractedCount, 1);
    assert.equal(geminiMarkdowns.length, 1);
    assert.equal(geminiMarkdowns[0].includes('hero.jpg'), false);
    assert.equal(geminiMarkdowns[0].includes('All rights reserved'), false);
    assert.ok(geminiMarkdowns[0].includes('Tuesday Social Row — Every Tuesday 06:00 - 07:30 at Kings Park'));
  });

  it('main honors --no-llm for Markdown extraction even when GEMINI_API_KEY is set', async () => {
    const adapter = createMemoryAdapter({
      organizers: [
        {
          id: 'org_nollm',
          name: 'No LLM Club',
          website: 'https://nollm-club.org.au/',
          needs_review: false,
          review_reason: null
        }
      ],
      venues: []
    });

    let geminiFetchCalls = 0;
    const summary = await main(
      ['--dry-run', '--no-llm', '--max-domains=1'],
      { GEMINI_API_KEY: 'test-key' },
      {
        adapter,
        logger: { log() {}, warn() {}, error() {} },
        dnsLookup: okDnsLookup,
        cacheStore: { async read() { return null; }, async write() {}, async flush() {} },
        fetchFn: async () => {
          geminiFetchCalls += 1;
          throw new Error('Gemini fetch must not be called when --no-llm is passed');
        },
        firecrawlClient: {
          async checkHealth() { return { ok: true }; },
          async map() { return ['https://nollm-club.org.au/classes']; },
          async scrape(url) {
            return {
              url,
              html: '<html><body><h1>Classes</h1></body></html>',
              markdown: '# Classes\nEvery Tuesday 7pm',
              links: []
            };
          }
        }
      }
    );

    assert.equal(summary.llmEnabled, false);
    assert.equal(summary.llmCalls, 0);
    assert.equal(geminiFetchCalls, 0);
  });
});
