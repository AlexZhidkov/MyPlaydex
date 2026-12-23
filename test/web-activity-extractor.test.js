import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
  ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION,
  DEFAULT_MAX_MARKDOWN_CHARS,
  buildDeterministicSourceId,
  computeMarkdownContentHash,
  createWebActivityExtractor,
  extractJsonLdWebsiteActivities,
  extractMarkdownActivities,
  extractMarkdownActivitiesWithMeta,
  filterAndNormalizeGeminiActivities,
  isLoginWallMarkdown,
  stripMarkdownBoilerplate
} from '../src/web-activity-extractor.js';

describe('Markdown Activity Extractor & Guardrails (Issue #54)', () => {
  const now = new Date('2026-11-25T10:00:00+08:00');
  const scrapedUrl = 'https://club.org.au/timetable';

  it('Seam 1: hard-drops noise (AGMs, committee notices, job ads, private-lesson enquiries), missing title/schedule, and past or >6-month dates', () => {
    const rawItems = [
      { title: 'Annual General Meeting (AGM)', weekday: 'Tuesday', start_time: '18:00', is_noise: false, confidence: 'high' },
      { title: 'Committee Notice: New Fees', start_date: '2026-12-01', start_time: '10:00', is_noise: false, confidence: 'high' },
      { title: 'Job Vacancy: Head Coach Wanted', start_date: '2026-12-05', start_time: '09:00', is_noise: false, confidence: 'high' },
      { title: 'Private Lessons Enquiry', weekday: 'Monday', start_time: '16:00', is_noise: false, confidence: 'high' },
      { title: 'LLM Flagged Noise', weekday: 'Wednesday', start_time: '19:00', is_noise: true, confidence: 'high' },
      { title: '', weekday: 'Thursday', start_time: '19:00', is_noise: false, confidence: 'high' },
      { title: 'No Date Or Weekday', weekday: null, start_date: null, start_time: '19:00', is_noise: false, confidence: 'high' },
      { title: 'Expired Past Activity', start_date: '2026-11-20', start_time: '18:00', is_noise: false, confidence: 'high' },
      { title: 'Too Far Future Activity', start_date: '2027-07-01', start_time: '18:00', is_noise: false, confidence: 'high' },
      { title: 'Valid Social Hit', weekday: 'Thursday', start_time: '19:00', end_time: '21:00', venue_name: 'Kings Park', is_noise: false, confidence: 'high' }
    ];

    const kept = filterAndNormalizeGeminiActivities(rawItems, {
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      now
    });

    assert.equal(kept.length, 1);
    assert.equal(kept[0].title, 'Valid Social Hit');
  });

  it('Seam 2: emits weekly recurrence (no start_date) for undated classes and discrete dated schedules for dated Activities, preserving confidence/start_time flags', async () => {
    const mockGeminiClient = {
      async generateStructuredJson() {
        return {
          activities: [
            {
              title: 'Tuesday Evening Badminton',
              category: 'sports',
              weekday: 'Tuesday',
              start_date: null,
              end_date: null,
              start_time: '19:00',
              end_time: '21:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            },
            {
              title: 'Summer Open Tournament',
              category: 'sports',
              weekday: null,
              start_date: '2026-12-12',
              end_date: null,
              start_time: null,
              end_time: null,
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'low'
            }
          ]
        };
      }
    };

    const extracted = await extractMarkdownActivities({
      markdown: '# Timetable\nTuesday Evening Badminton 7pm-9pm',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      now
    });

    assert.equal(extracted.length, 2);

    const weekly = extracted[0];
    assert.equal(weekly.schedule.recurrence, 'weekly');
    assert.equal(weekly.schedule.day_of_week, 2);
    assert.equal(weekly.schedule.start_date, null);
    assert.equal(weekly.schedule.start_time, '19:00');
    assert.equal(weekly._missingStartTime, false);
    assert.equal(weekly._lowConfidence, false);

    const dated = extracted[1];
    assert.equal(dated.schedule.recurrence, 'none');
    assert.equal(dated.schedule.start_date, '2026-12-12');
    assert.equal(dated.schedule.start_time, null);
    assert.equal(dated._missingStartTime, true);
    assert.equal(dated._lowConfidence, true);
    assert.equal(dated.source, 'organizer_website');
    assert.equal(dated.source_url, scrapedUrl);
  });

  it('Seam 3 (Issue #61): supports configurable source (venue_website vs organizer_website), prefers valid direct ticket_url, and falls back to scrapedUrl', async () => {
    const venuePageUrl = 'https://optusstadium.com.au/whats-on/big-bash-derby';
    const rawItems = [
      {
        title: 'Perth Scorchers vs Melbourne Stars',
        category: 'sports',
        start_date: '2026-12-20',
        start_time: '16:15',
        venue_name: 'Optus Stadium',
        ticket_url: 'http://premier.ticketek.com.au/shows/show.aspx?sh=SCORCHERS',
        is_noise: false,
        confidence: 'high'
      },
      {
        title: 'Stadium Tour Behind the Scenes',
        category: 'community',
        start_date: '2026-12-21',
        start_time: '10:00',
        venue_name: 'Optus Stadium',
        ticket_url: '/tickets/stadium-tour',
        is_noise: false,
        confidence: 'high'
      },
      {
        title: 'Free Fan Zone',
        category: 'family',
        start_date: '2026-12-22',
        start_time: '12:00',
        venue_name: 'Optus Stadium',
        ticket_url: 'mailto:boxoffice@optusstadium.com.au',
        is_noise: false,
        confidence: 'high'
      },
      {
        title: 'Mixed 6-A-Side Volleyball',
        category: 'sports',
        weekday: 'Monday',
        start_time: '18:00',
        venue_name: 'Canning Vale Indoor Beach Volleyball',
        ticket_url: 'https://indoorbeach.spawtz.com/External/Fixtures',
        is_noise: false,
        confidence: 'high'
      },
      {
        title: 'New Year Eve Fireworks',
        category: 'community',
        start_date: '2026-12-31',
        start_time: '20:00',
        venue_name: 'Optus Stadium',
        ticket_url: 'Call box office',
        is_noise: false,
        confidence: 'high'
      }
    ];

    const normalized = filterAndNormalizeGeminiActivities(rawItems, {
      scrapedUrl: venuePageUrl,
      source: 'venue_website',
      now
    });

    assert.equal(normalized.length, 5);

    const expectedFirstId = buildDeterministicSourceId(venuePageUrl, 'Perth Scorchers vs Melbourne Stars', '2026-12-20T16:15');
    assert.equal(normalized[0].source, 'venue_website');
    assert.equal(normalized[0].source_id, expectedFirstId);
    assert.equal(normalized[0].source_key, `venue_website_${expectedFirstId}`);
    assert.equal(normalized[0].source_url, 'https://premier.ticketek.com.au/shows/show.aspx?sh=SCORCHERS');
    assert.equal(normalized[0].raw_source_url, 'https://premier.ticketek.com.au/shows/show.aspx?sh=SCORCHERS');
    assert.equal(normalized[0].verified, true);
    assert.equal(normalized[0].sources.length, 1);
    assert.deepEqual(normalized[0].sources[0], {
      source: 'venue_website',
      source_id: expectedFirstId,
      source_key: `venue_website_${expectedFirstId}`,
      source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=SCORCHERS',
      raw_source_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=SCORCHERS',
      verified: true
    });
    assert.deepEqual(normalized[0].source_keys, [`venue_website_${expectedFirstId}`]);

    assert.equal(normalized[1].source_url, 'https://optusstadium.com.au/tickets/stadium-tour');
    assert.equal(normalized[1].sources.length, 1);

    assert.equal(normalized[2].source_url, venuePageUrl);
    assert.equal(normalized[2].raw_source_url, venuePageUrl);
    assert.equal(normalized[3].source_url, venuePageUrl);
    assert.equal(normalized[4].source_url, venuePageUrl);

    const excludedPageResult = filterAndNormalizeGeminiActivities(rawItems, {
      scrapedUrl: 'https://indoorbeach.spawtz.com/External/Fixtures',
      source: 'organizer_website',
      now
    });
    assert.deepEqual(excludedPageResult, []);

    const forwardedCalls = [];
    const mockGeminiClient = {
      async generateStructuredJson(params) {
        forwardedCalls.push(params);
        return {
          activities: [
            {
              title: 'Concert at RAC Arena',
              category: 'music',
              start_date: '2026-12-15',
              start_time: '20:00',
              venue_name: 'RAC Arena',
              ticket_url: 'https://www.ticketmaster.com.au/event/12345',
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    const extracted = await extractMarkdownActivities({
      markdown: '# Concert at RAC Arena',
      scrapedUrl: 'https://www.racarena.com.au/whats-on/concert',
      venueName: 'RAC Arena',
      source: 'Venue_Website',
      geminiClient: mockGeminiClient,
      now
    });

    assert.equal(forwardedCalls.length, 1);
    assert.ok(forwardedCalls[0].prompt.includes('Venue: RAC Arena'));
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].source, 'venue_website');
    assert.equal(extracted[0].source_url, 'https://www.ticketmaster.com.au/event/12345');
    assert.equal(extracted[0].verified, true);
    assert.equal(extracted[0].sources.length, 1);
  });

  it('Seam 4 (Issue #126): computes deterministic normalized SHA-256 hash, reuses cached extraction on unchanged Markdown, and bypasses on change or --refresh/--force', async () => {
    const hashA = computeMarkdownContentHash('  # Timetable  \r\n\r\n\r\nTuesday Badminton 7pm  \r\n');
    const hashB = computeMarkdownContentHash('# Timetable\n\nTuesday Badminton 7pm');
    const hashChanged = computeMarkdownContentHash('# Timetable\n\nWednesday Badminton 7pm');
    assert.equal(hashA, hashB);
    assert.equal(hashA.length, 64);
    assert.notEqual(hashA, hashChanged);

    const storeData = new Map();
    const cacheStore = {
      async read(key) {
        return storeData.has(key) ? structuredClone(storeData.get(key)) : null;
      },
      async write(key, val) {
        storeData.set(key, structuredClone(val));
      }
    };

    let geminiCalls = 0;
    let currentTitle = 'Tuesday Badminton';
    const mockGeminiClient = {
      async generateStructuredJson() {
        geminiCalls += 1;
        return {
          activities: [
            {
              title: currentTitle,
              category: 'sports',
              weekday: 'Tuesday',
              start_time: '19:00',
              venue_name: 'Kings Park',
              is_noise: false,
              confidence: 'high'
            }
          ]
        };
      }
    };

    // 1. Initial call: cache miss -> calls Gemini and writes hash + rawActivities
    const first = await extractMarkdownActivitiesWithMeta({
      markdown: '# Timetable\r\nTuesday Badminton 7pm  ',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      cacheStore,
      now
    });
    assert.equal(geminiCalls, 1);
    assert.equal(first.cacheHit, false);
    assert.equal(first.calledGemini, true);
    assert.equal(first.activities.length, 1);
    assert.equal(first.activities[0].title, 'Tuesday Badminton');

    // 2. Re-crawl with whitespace-normalized equivalent Markdown -> cache hit, zero Gemini calls
    const second = await extractMarkdownActivitiesWithMeta({
      markdown: '# Timetable\nTuesday Badminton 7pm\n',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      cacheStore,
      now
    });
    assert.equal(geminiCalls, 1);
    assert.equal(second.cacheHit, true);
    assert.equal(second.calledGemini, false);
    assert.equal(second.contentHash, first.contentHash);
    assert.equal(second.activities.length, 1);
    assert.equal(second.activities[0].title, 'Tuesday Badminton');

    // 3. Re-crawl with --refresh -> bypasses cache and calls Gemini
    currentTitle = 'Tuesday Badminton Refreshed';
    const refreshed = await extractMarkdownActivitiesWithMeta({
      markdown: '# Timetable\nTuesday Badminton 7pm',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      cacheStore,
      refresh: true,
      now
    });
    assert.equal(geminiCalls, 2);
    assert.equal(refreshed.cacheHit, false);
    assert.equal(refreshed.calledGemini, true);
    assert.equal(refreshed.activities[0].title, 'Tuesday Badminton Refreshed');

    // 4. Re-crawl with --force -> bypasses cache and calls Gemini
    currentTitle = 'Tuesday Badminton Forced';
    const forced = await extractMarkdownActivitiesWithMeta({
      markdown: '# Timetable\nTuesday Badminton 7pm',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      cacheStore,
      force: true,
      now
    });
    assert.equal(geminiCalls, 3);
    assert.equal(forced.cacheHit, false);
    assert.equal(forced.calledGemini, true);
    assert.equal(forced.activities[0].title, 'Tuesday Badminton Forced');

    // 5. Re-crawl with changed Markdown -> cache miss, calls Gemini and updates cache
    currentTitle = 'Wednesday Badminton';
    const changed = await extractMarkdownActivitiesWithMeta({
      markdown: '# Timetable\nWednesday Badminton 7pm',
      scrapedUrl,
      organizer: { id: 'org_club', name: 'Perth Club' },
      geminiClient: mockGeminiClient,
      cacheStore,
      now
    });
    assert.equal(geminiCalls, 4);
    assert.equal(changed.cacheHit, false);
    assert.equal(changed.calledGemini, true);
    assert.notEqual(changed.contentHash, first.contentHash);
    assert.equal(changed.activities[0].title, 'Wednesday Badminton');
  });

  it('Seam 5 (Issue #127): strips nav, footer, image, social/utility link, and repeated boilerplate while preserving schedule content and ticket/detail links', async () => {
    const rawMarkdown = [
      '[Skip to content](#main)',
      '[![Club Logo](https://club.org.au/logo.png)](https://club.org.au/)',
      '',
      '- [Home](https://club.org.au/)',
      '- [About Us](https://club.org.au/about)',
      '- [Contact](https://club.org.au/contact)',
      '- [FAQ](https://club.org.au/faq)',
      '',
      '[Home](https://club.org.au/) | [About](https://club.org.au/about) | [Privacy](https://club.org.au/privacy)',
      '',
      '# Weekly Timetable & Upcoming Shows',
      '![Hero Banner](https://club.org.au/banner.jpg)',
      '',
      '| Day | Class | Time | Cost |',
      '| --- | --- | --- | --- |',
      '| Tuesday | Social Badminton | 19:00 - 21:00 | $10 |',
      '| Thursday | Beginners Badminton | 18:30 - 20:00 | $10 |',
      '',
      'Join us for our [Swan Lake Gala](https://club.org.au/whats-on/swan-lake) on Saturday 2026-12-12 at 19:30.',
      '[Buy Tickets](https://premier.ticketek.com.au/shows/show.aspx?sh=SWANLAKE)',
      '',
      'Subscribe to our newsletter for updates and special offers.',
      'Subscribe to our newsletter for updates and special offers.',
      '',
      '### Quick Links',
      '- [Privacy Policy](https://club.org.au/privacy)',
      '- [Terms & Conditions](https://club.org.au/terms)',
      '- [Facebook](https://facebook.com/club)',
      '- [Instagram](https://instagram.com/club)',
      '© 2026 Perth Badminton Club. All rights reserved.'
    ].join('\n');

    const stripped = stripMarkdownBoilerplate(rawMarkdown);

    assert.equal(stripped.includes('Skip to content'), false);
    assert.equal(stripped.includes('logo.png'), false);
    assert.equal(stripped.includes('banner.jpg'), false);
    assert.equal(stripped.includes('[About Us]'), false);
    assert.equal(stripped.includes('Privacy Policy'), false);
    assert.equal(stripped.includes('Terms & Conditions'), false);
    assert.equal(stripped.includes('facebook.com'), false);
    assert.equal(stripped.includes('All rights reserved'), false);

    // Repeated non-schedule boilerplate appears at most once (or is stripped)
    const newsletterMatches = stripped.match(/Subscribe to our newsletter/g) || [];
    assert.ok(newsletterMatches.length <= 1);

    // Schedule/timetable content and ticketing/detail links are preserved
    assert.ok(stripped.includes('# Weekly Timetable & Upcoming Shows'));
    assert.ok(stripped.includes('| Tuesday | Social Badminton | 19:00 - 21:00 | $10 |'));
    assert.ok(stripped.includes('| Thursday | Beginners Badminton | 18:30 - 20:00 | $10 |'));
    assert.ok(stripped.includes('[Swan Lake Gala](https://club.org.au/whats-on/swan-lake)'));
    assert.ok(stripped.includes('[Buy Tickets](https://premier.ticketek.com.au/shows/show.aspx?sh=SWANLAKE)'));

    const receivedMarkdown = [];
    await extractMarkdownActivitiesWithMeta({
      markdown: rawMarkdown,
      scrapedUrl,
      geminiClient: {
        async generateStructuredJson({ prompt }) {
          receivedMarkdown.push(prompt.split('\nMarkdown:\n')[1]);
          return { activities: [] };
        }
      },
      now
    });

    assert.equal(receivedMarkdown.length, 1);
    assert.equal(receivedMarkdown[0], stripped);
    assert.ok(receivedMarkdown[0].length < rawMarkdown.length);
  });

  it('Seam 6: extractJsonLdWebsiteActivities flattens subEvent arrays, drops EventPostponed/cancelled/online-only, and supports organizer vs venue modes', () => {
    const html = `
      <html><head>
        <script type="application/ld+json">${JSON.stringify([
          {
            '@type': 'MusicEvent',
            name: 'Summer Concert Series',
            description: 'Live orchestra',
            url: '/shows/summer',
            location: { '@type': 'Place', name: 'Perth Concert Hall', address: '5 St Georges Tce, Perth' },
            subEvent: [
              { startDate: '2026-12-10T19:30:00+08:00', endDate: '2026-12-10T21:30:00+08:00' },
              { startDate: '2026-12-11T19:30:00+08:00', eventStatus: 'https://schema.org/EventPostponed' }
            ]
          },
          {
            '@type': 'Event',
            name: 'Online Webinar',
            eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
            startDate: '2026-12-12T10:00:00+08:00'
          }
        ])}</script>
      </head><body></body></html>
    `;

    const organizerItems = extractJsonLdWebsiteActivities(html, {
      scrapedUrl: 'https://club.org.au/events',
      mode: 'organizer',
      organizer: { id: 'org_1', name: 'Perth Club' },
      now
    });
    assert.equal(organizerItems.length, 1);
    assert.equal(organizerItems[0].title, 'Summer Concert Series');
    assert.equal(organizerItems[0].venue_name, 'Perth Concert Hall');
    assert.deepEqual(organizerItems[0].organizer, { id: 'org_1', name: 'Perth Club' });

    const venueItems = extractJsonLdWebsiteActivities(html, {
      scrapedUrl: 'https://perthconcerthall.com.au/whats-on',
      mode: 'venue',
      venueSeed: { name: 'Perth Concert Hall', address: '5 St Georges Tce, Perth', defaultCategory: 'arts' },
      resolveCategory: () => 'music',
      pickOutboundUrl: () => 'https://tickets.perthconcerthall.com.au/summer',
      now
    });
    assert.equal(venueItems.length, 1);
    assert.equal(venueItems[0].source, 'venue_website');
    assert.equal(venueItems[0].category, 'music');
    assert.equal(venueItems[0].source_url, 'https://tickets.perthconcerthall.com.au/summer');
    assert.equal(venueItems[0]._detailUrl, 'https://perthconcerthall.com.au/shows/summer');
  });

  it('Seam 7: createWebActivityExtractor short-circuits on JSON-LD, supports custom fallback hooks, and skips when Gemini circuit breaker trips', async () => {
    let geminiCalls = 0;
    let breaker = { tripped: false, reason: null, status: null };
    const extractor = createWebActivityExtractor({
      now,
      logger: { warn() {} },
      geminiClient: {
        getCircuitBreakerState() {
          return { ...breaker };
        },
        async generateStructuredJson() {
          geminiCalls += 1;
          if (geminiCalls === 1) {
            return {
              activities: [{
                title: 'LLM Session',
                category: 'sports',
                start_date: '2026-12-15',
                start_time: '18:00',
                is_noise: false,
                confidence: 'high'
              }]
            };
          }
          breaker = { tripped: true, reason: 'quota_exceeded', status: 429 };
          const err = new Error('Gemini API HTTP 429: RESOURCE_EXHAUSTED');
          err.status = 429;
          err.circuitBreakerTripped = true;
          err.circuitBreakerReason = 'quota_exceeded';
          throw err;
        }
      }
    });

    // 1. JSON-LD present -> skips Gemini
    const jsonLdHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Event',
      name: 'JSON-LD Activity',
      startDate: '2026-12-18T18:00:00+08:00'
    })}</script>`;
    const r1 = await extractor.extractFromPage({
      html: jsonLdHtml,
      markdown: '# Ignored markdown',
      scrapedUrl: 'https://club.org.au/1'
    });
    assert.equal(r1.activities.length, 1);
    assert.equal(r1.usedLlm, false);
    assert.equal(geminiCalls, 0);

    // 2. Custom shouldFallbackToLlm + selectActivities hook
    const r2 = await extractor.extractFromPage({
      html: jsonLdHtml,
      markdown: '# Better markdown',
      scrapedUrl: 'https://club.org.au/2',
      shouldFallbackToLlm: () => true,
      selectActivities: (_jsonLd, llm) => llm
    });
    assert.equal(r2.usedLlm, true);
    assert.equal(r2.activities[0].title, 'LLM Session');
    assert.equal(geminiCalls, 1);

    // 3. 429 trips circuit breaker; subsequent page skips Gemini
    const r3 = await extractor.extractFromPage({
      html: '<html></html>',
      markdown: '# Page 3',
      scrapedUrl: 'https://club.org.au/3'
    });
    assert.equal(r3.llmFailed, true);

    const r4 = await extractor.extractFromPage({
      html: '<html></html>',
      markdown: '# Page 4',
      scrapedUrl: 'https://club.org.au/4'
    });
    assert.equal(r4.llmSkippedDueToCircuitBreaker, true);
    assert.equal(geminiCalls, 2);
    assert.deepEqual(extractor.getStats(), {
      llmFallbackCalls: 2,
      llmSkippedUnchanged: 0,
      llmFailures: 1,
      llmCircuitBreakerTripped: true,
      llmCircuitBreakerReason: 'quota_exceeded'
    });
  });

  it('Seam 8 (Issues #61, #127, #128): owns extraction schema, stable systemInstruction, and maxMarkdownChars truncation', async () => {
    const ticketUrlProp = ACTIVITY_EXTRACTION_RESPONSE_SCHEMA.properties.activities.items.properties.ticket_url;
    assert.deepEqual(ticketUrlProp, { type: 'STRING', nullable: true });
    assert.equal(ACTIVITY_EXTRACTION_RESPONSE_SCHEMA.properties.activities.items.required.includes('ticket_url'), false);
    assert.equal(DEFAULT_MAX_MARKDOWN_CHARS, 16000);

    const requests = [];
    const mockClient = {
      async generateStructuredJson(req) {
        requests.push(req);
        return { activities: [] };
      }
    };

    const scheduleLine = 'Tuesday Badminton 19:00 - 21:00 at Loftus Recreation Centre';
    await extractMarkdownActivitiesWithMeta({
      markdown: `${scheduleLine}\n${'x'.repeat(25000)}`,
      scrapedUrl: 'https://club-a.org.au/timetable',
      organizer: { name: 'Perth Badminton Club' },
      venueName: 'Loftus Recreation Centre',
      geminiClient: mockClient,
      now
    });

    await extractMarkdownActivitiesWithMeta({
      markdown: `${scheduleLine}\n${'y'.repeat(1200)}`,
      scrapedUrl: 'https://club-b.org.au/yoga',
      maxMarkdownChars: 500,
      geminiClient: mockClient,
      now
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].systemInstruction, ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION);
    assert.equal(requests[1].systemInstruction, ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION);
    assert.match(requests[0].systemInstruction, /Extract scheduled, in-person Activities/);
    assert.match(requests[0].systemInstruction, /ticket_url/);

    assert.ok(requests[0].prompt.includes('Organizer: Perth Badminton Club'));
    assert.ok(requests[0].prompt.includes('Venue: Loftus Recreation Centre'));
    assert.equal(requests[0].prompt.includes('Rules:'), false);
    assert.equal(requests[0].prompt.split('\nMarkdown:\n')[1].length, DEFAULT_MAX_MARKDOWN_CHARS);

    assert.equal(requests[1].prompt.includes('Organizer:'), false);
    assert.equal(requests[1].prompt.includes('Venue:'), false);
    assert.equal(requests[1].prompt.split('\nMarkdown:\n')[1].length, 500);
  });

  it('Seam 9: skips Gemini extraction on Facebook and generic login-wall pages without skipping normal pages that include a Login nav link', async () => {
    const fbLoginWall = [
      '[Log in](https://www.facebook.com/login/device-based/regular/login/?login_attempt=1&next=%2Fevents%2F898334329878154)',
      'Log in',
      '[Forgotten account?](https://www.facebook.com/recover/initiate?ars=royal_blue_bar)',
      '# Events'
    ].join('\n\n');
    const genericLoginWall = 'You must log in to continue viewing this private page.';
    const normalClubPage = [
      '[Login](https://club.org.au/login)',
      '# Weekly Classes',
      'Tuesday 19:00 - 21:00 Social Badminton at Loftus Recreation Centre'
    ].join('\n\n');

    assert.equal(isLoginWallMarkdown(fbLoginWall), true);
    assert.equal(isLoginWallMarkdown(genericLoginWall), true);
    assert.equal(isLoginWallMarkdown(normalClubPage), false);

    let geminiCalls = 0;
    const mockClient = {
      async generateStructuredJson() {
        geminiCalls += 1;
        return { activities: [] };
      }
    };

    const fbResult = await extractMarkdownActivitiesWithMeta({
      markdown: fbLoginWall,
      scrapedUrl: 'https://www.facebook.com/events/898334329878154',
      geminiClient: mockClient,
      now
    });
    assert.equal(fbResult.calledGemini, false);
    assert.equal(fbResult.skippedLoginWall, true);
    assert.deepEqual(fbResult.activities, []);
    assert.equal(geminiCalls, 0);

    const normalResult = await extractMarkdownActivitiesWithMeta({
      markdown: normalClubPage,
      scrapedUrl: 'https://club.org.au/classes',
      geminiClient: mockClient,
      now
    });
    assert.equal(normalResult.calledGemini, true);
    assert.equal(geminiCalls, 1);
  });
});
