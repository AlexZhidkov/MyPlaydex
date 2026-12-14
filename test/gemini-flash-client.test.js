import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_FLEX_TIMEOUT_MS,
  DEFAULT_GEMINI_TIMEOUT_MS,
  DEFAULT_MAX_MARKDOWN_CHARS,
  classifyGeminiError,
  createGeminiFlashClient,
  createGeminiFlashClientFromEnv
} from '../src/gemini-flash-client.js';
import { parseGeminiCliArgs } from '../src/gemini-cli-options.js';

describe('Gemini Flash Client (Issue #54)', () => {
  it('Seam 1: returns null when GEMINI_API_KEY is unset and calls generateContent with strict JSON schema via injectable fetchFn', async () => {
    assert.equal(createGeminiFlashClient({ apiKey: '' }), null);
    assert.equal(createGeminiFlashClientFromEnv({}), null);

    const requests = [];
    const mockFetch = async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        activities: [
                          {
                            title: 'Tuesday Social Badminton',
                            description: 'All skill levels welcome',
                            category: 'sports',
                            weekday: 'Tuesday',
                            start_date: null,
                            end_date: null,
                            start_time: '19:00',
                            end_time: '21:00',
                            venue_name: 'Kings Park',
                            address: null,
                            cost_description: '$10',
                            is_free: false,
                            is_noise: false,
                            confidence: 'high'
                          }
                        ]
                      })
                    }
                  ]
                }
              }
            ]
          };
        }
      };
    };

    const client = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-gemini-key' },
      { fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.ok(client);

    const result = await client.extractActivitiesFromMarkdown({
      markdown: '# Tuesday Social Badminton\nEvery Tuesday 7pm - 9pm at Kings Park. $10.',
      sourceUrl: 'https://club.org.au/timetable',
      organizerName: 'Perth Badminton Club',
      todayAwst: '2026-11-25'
    });

    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes(`/models/${DEFAULT_GEMINI_FLASH_MODEL}:generateContent`));
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.headers['x-goog-api-key'], 'test-gemini-key');
    assert.equal(requests[0].body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(requests[0].body.generationConfig.responseSchema, ACTIVITY_EXTRACTION_RESPONSE_SCHEMA);

    assert.equal(result.activities.length, 1);
    assert.equal(result.activities[0].title, 'Tuesday Social Badminton');
    assert.equal(result.activities[0].weekday, 'Tuesday');
  });

  it('Seam 2: handles malformed JSON or HTTP errors gracefully without throwing raw parse crashes', async () => {
    const errorFetch = async () => ({
      ok: false,
      status: 429,
      async text() {
        return 'Rate limit exceeded';
      }
    });

    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: errorFetch,
      sleepFn: async () => {},
      logger: { warn() {}, error() {} }
    });

    await assert.rejects(
      () => client.extractActivitiesFromMarkdown({
        markdown: '# Classes',
        sourceUrl: 'https://club.org.au/classes',
        todayAwst: '2026-11-25'
      }),
      /429/
    );

    const badJsonClient = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [{ content: { parts: [{ text: 'not valid json {' }] } }]
          };
        }
      }),
      logger: { warn() {}, error() {} }
    });

    const parsed = await badJsonClient.extractActivitiesFromMarkdown({
      markdown: '# Classes',
      sourceUrl: 'https://club.org.au/classes',
      todayAwst: '2026-11-25'
    });
    assert.deepEqual(parsed.activities, []);
  });

  it('Seam 3 (Issue #61): schema includes nullable ticket_url and prompt forwards optional venueName and ticketing rule', async () => {
    const ticketUrlProp = ACTIVITY_EXTRACTION_RESPONSE_SCHEMA.properties.activities.items.properties.ticket_url;
    assert.deepEqual(ticketUrlProp, { type: 'STRING', nullable: true });
    assert.equal(ACTIVITY_EXTRACTION_RESPONSE_SCHEMA.properties.activities.items.required.includes('ticket_url'), false);

    const requests = [];
    const mockFetch = async (url, init) => {
      requests.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        activities: [
                          {
                            title: 'Swan Lake Ballet',
                            category: 'arts',
                            start_date: '2026-12-10',
                            start_time: '19:30',
                            venue_name: 'His Majesty\'s Theatre',
                            ticket_url: 'https://premier.ticketek.com.au/shows/show.aspx?sh=SWANLAKE',
                            is_noise: false,
                            confidence: 'high'
                          }
                        ]
                      })
                    }
                  ]
                }
              }
            ]
          };
        }
      };
    };

    const client = createGeminiFlashClient({ apiKey: 'test-key', fetchFn: mockFetch });
    const withVenue = await client.extractActivitiesFromMarkdown({
      markdown: '# Swan Lake\n[Buy Tickets](https://premier.ticketek.com.au/shows/show.aspx?sh=SWANLAKE)',
      sourceUrl: 'https://www.artsculturetrust.wa.gov.au/whats-on/swan-lake',
      venueName: 'His Majesty\'s Theatre',
      todayAwst: '2026-11-27'
    });

    assert.equal(withVenue.activities.length, 1);
    assert.equal(withVenue.activities[0].ticket_url, 'https://premier.ticketek.com.au/shows/show.aspx?sh=SWANLAKE');

    const promptWithVenue = requests[0].contents[0].parts[0].text;
    const systemWithVenue = requests[0].systemInstruction?.parts?.[0]?.text || '';
    assert.ok(promptWithVenue.includes('Venue: His Majesty\'s Theatre'));
    assert.ok(systemWithVenue.includes('ticket_url'));

    await client.extractActivitiesFromMarkdown({
      markdown: '# Community Yoga',
      sourceUrl: 'https://club.org.au/yoga',
      todayAwst: '2026-11-27'
    });
    const promptWithoutVenue = requests[1].contents[0].parts[0].text;
    assert.equal(promptWithoutVenue.includes('Venue:'), false);
  });

  it('Seam 4 (Issue #71): retries transient 429/503 with exponential backoff via injectable sleepFn, does not retry 401/403, and classifies errors', async () => {
    // 1. Transient 429 -> 503 -> 200 succeeds after 2 sleeps (500ms, 1000ms)
    const sleepCalls = [];
    let attemptCount = 0;
    const retrySuccessClient = createGeminiFlashClient({
      apiKey: 'test-key',
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchFn: async () => {
        attemptCount += 1;
        if (attemptCount === 1) {
          return { ok: false, status: 429, async text() { return 'Rate limited'; } };
        }
        if (attemptCount === 2) {
          return { ok: false, status: 503, async text() { return 'Service unavailable'; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify({
                      activities: [{
                        title: 'Recovered Yoga Class',
                        category: 'fitness',
                        weekday: 'Monday',
                        is_noise: false,
                        confidence: 'high'
                      }]
                    })
                  }]
                }
              }]
            };
          }
        };
      },
      logger: { warn() {}, error() {} }
    });

    const recovered = await retrySuccessClient.extractActivitiesFromMarkdown({
      markdown: '# Recovered Yoga Class\nEvery Monday',
      sourceUrl: 'https://club.org.au/yoga',
      todayAwst: '2026-11-28'
    });
    assert.equal(attemptCount, 3);
    assert.deepEqual(sleepCalls, [500, 1000]);
    assert.equal(recovered.activities.length, 1);
    assert.equal(recovered.activities[0].title, 'Recovered Yoga Class');

    // 2. Exhausting retries on 429/503 throws with .status and no extra trailing sleep
    for (const status of [429, 503]) {
      const exhaustedSleeps = [];
      let fetchCount = 0;
      const exhaustedClient = createGeminiFlashClient({
        apiKey: 'test-key',
        sleepFn: async (ms) => {
          exhaustedSleeps.push(ms);
        },
        fetchFn: async () => {
          fetchCount += 1;
          return { ok: false, status, async text() { return `HTTP ${status} error`; } };
        },
        logger: { warn() {}, error() {} }
      });

      await assert.rejects(
        () => exhaustedClient.extractActivitiesFromMarkdown({
          markdown: '# Classes',
          sourceUrl: 'https://club.org.au/classes',
          todayAwst: '2026-11-28'
        }),
        (err) => err?.status === status
      );
      assert.equal(fetchCount, 3);
      assert.deepEqual(exhaustedSleeps, [500, 1000]);
    }

    // 3. Fatal auth errors (401, 403) are NOT retried (1 fetch call, 0 sleeps)
    for (const authStatus of [401, 403]) {
      const authSleeps = [];
      let authFetchCount = 0;
      const authFailClient = createGeminiFlashClient({
        apiKey: 'bad-key',
        sleepFn: async (ms) => {
          authSleeps.push(ms);
        },
        fetchFn: async () => {
          authFetchCount += 1;
          return { ok: false, status: authStatus, async text() { return 'Unauthorized'; } };
        },
        logger: { warn() {}, error() {} }
      });

      await assert.rejects(
        () => authFailClient.extractActivitiesFromMarkdown({
          markdown: '# Classes',
          sourceUrl: 'https://club.org.au/classes',
          todayAwst: '2026-11-28'
        }),
        (err) => err?.status === authStatus
      );
      assert.equal(authFetchCount, 1);
      assert.deepEqual(authSleeps, []);
    }

    // 4. classifyGeminiError classifies 401/403, 429, 503, and generic errors
    assert.deepEqual(classifyGeminiError({ status: 401, message: 'HTTP 401' }), {
      status: 401,
      tripCircuitBreaker: true,
      reason: 'auth_error'
    });
    assert.deepEqual(classifyGeminiError({ status: 403, message: 'HTTP 403' }), {
      status: 403,
      tripCircuitBreaker: true,
      reason: 'auth_error'
    });
    assert.deepEqual(classifyGeminiError(new Error('Gemini Flash HTTP 429: quota exceeded')), {
      status: 429,
      tripCircuitBreaker: true,
      reason: 'quota_exceeded'
    });
    assert.deepEqual(classifyGeminiError({ status: 503, message: 'Service unavailable' }), {
      status: 503,
      tripCircuitBreaker: false,
      reason: 'transient_error'
    });
    assert.deepEqual(classifyGeminiError(new Error('network timeout')), {
      status: null,
      tripCircuitBreaker: false,
      reason: 'transient_error'
    });
  });

  it('Seam 5 (Issue #78): reviewDuplicateActivityPairs sends rubric + stored fields with strict JSON schema and handles empty/malformed responses', async () => {
    const requests = [];
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify({
                      verdicts: [
                        {
                          pair_id: 'act_1::act_2',
                          verdict: 'duplicate',
                          confidence: 'high',
                          reason: 'Same weekly Tuesday social badminton session at Loftus.'
                        }
                      ]
                    })
                  }]
                }
              }]
            };
          }
        };
      },
      logger: { warn() {}, error() {} }
    });

    const empty = await client.reviewDuplicateActivityPairs({ pairs: [] });
    assert.deepEqual(empty, { verdicts: [] });
    assert.equal(requests.length, 0);

    const result = await client.reviewDuplicateActivityPairs({
      pairs: [
        {
          pairId: 'act_1::act_2',
          activity: {
            id: 'act_1',
            title: 'Tuesday Social Badminton',
            category: 'sports',
            schedule: { recurrence: 'weekly', weekday: 'Tuesday', start_time: '19:00', end_time: '21:00' },
            venue: { name: 'Loftus Recreation Centre', suburb: 'Leederville' },
            organizer: { name: 'Perth Social Badminton' },
            source: 'meetup',
            source_url: 'https://meetup.com/badminton-1'
          },
          candidate: {
            id: 'act_2',
            title: 'Social Badminton - Tue Night',
            category: 'sports',
            schedule: { recurrence: 'none', start_date: '2026-12-01', start_time: '19:00' },
            venue: { name: 'Loftus Rec Centre', suburb: 'Leederville' },
            organizer: { name: 'Perth Social Badminton' },
            source: 'eventbrite',
            source_url: 'https://eventbrite.com.au/e/badminton-2'
          }
        }
      ]
    });

    assert.equal(requests.length, 1);
    const body = requests[0].body;
    const promptText = body.contents[0].parts[0].text;
    const systemText = body.systemInstruction?.parts?.[0]?.text || '';
    assert.match(promptText, /Tuesday Social Badminton/);
    assert.match(promptText, /Social Badminton - Tue Night/);
    assert.match(systemText, /cross-source/i);
    assert.match(systemText, /skill level/i);
    assert.match(systemText, /age group/i);
    assert.match(systemText, /gender/i);
    assert.match(systemText, /concurrent/i);
    assert.match(systemText, /low/i);

    const schema = body.generationConfig.responseSchema;
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.ok(schema.properties.verdicts);
    assert.deepEqual(schema.properties.verdicts.items.properties.verdict.enum, ['duplicate', 'distinct']);
    assert.deepEqual(schema.properties.verdicts.items.properties.confidence.enum, ['high', 'medium', 'low']);

    assert.equal(result.verdicts.length, 1);
    assert.deepEqual(result.verdicts[0], {
      pair_id: 'act_1::act_2',
      verdict: 'duplicate',
      confidence: 'high',
      reason: 'Same weekly Tuesday social badminton session at Loftus.'
    });

    const malformedClient = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: '{not json' }] } }] };
        }
      }),
      logger: { warn() {}, error() {} }
    });
    const malformed = await malformedClient.reviewDuplicateActivityPairs({
      pairs: [{ pairId: 'a::b', activity: { id: 'a', title: 'A' }, candidate: { id: 'b', title: 'B' } }]
    });
    assert.deepEqual(malformed, { verdicts: [] });
  });

  it('Seam 6 (Issue #125): defaults to flex serviceTier in generateContent payload and supports explicit standard override via options and env', async () => {
    const requests = [];
    const mockFetch = async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({ activities: [] })
                }]
              }
            }]
          };
        }
      };
    };

    // 1. Default from createGeminiFlashClientFromEnv uses flex
    const defaultClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key' },
      { fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(defaultClient.serviceTier, 'flex');
    await defaultClient.extractActivitiesFromMarkdown({
      markdown: '# Yoga',
      sourceUrl: 'https://club.org.au/yoga',
      todayAwst: '2026-12-14'
    });
    assert.equal(requests[0].body.serviceTier, 'flex');

    // Also verify duplicate Activity review succeeds on flex tier by default
    const flexReviewRequests = [];
    const flexReviewClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key' },
      {
        logger: { warn() {}, error() {} },
        fetchFn: async (_url, init) => {
          flexReviewRequests.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        verdicts: [{
                          pair_id: 'a::b',
                          verdict: 'duplicate',
                          confidence: 'high',
                          reason: 'Same weekly session.'
                        }]
                      })
                    }]
                  }
                }]
              };
            }
          };
        }
      }
    );
    const flexVerdicts = await flexReviewClient.reviewDuplicateActivityPairs({
      pairs: [{ pairId: 'a::b', activity: { id: 'a', title: 'A' }, candidate: { id: 'b', title: 'B' } }]
    });
    assert.equal(flexReviewRequests[0].serviceTier, 'flex');
    assert.equal(flexVerdicts.verdicts.length, 1);
    assert.equal(flexVerdicts.verdicts[0].verdict, 'duplicate');

    // 2. GEMINI_SERVICE_TIER=standard overrides default
    const envStandardClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_SERVICE_TIER: 'standard' },
      { fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(envStandardClient.serviceTier, 'standard');
    await envStandardClient.extractActivitiesFromMarkdown({
      markdown: '# Yoga',
      sourceUrl: 'https://club.org.au/yoga',
      todayAwst: '2026-12-14'
    });
    assert.equal(requests[1].body.serviceTier, 'standard');

    // 3. Explicit client option serviceTier overrides env
    const optionStandardClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_SERVICE_TIER: 'flex' },
      { serviceTier: 'standard', fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(optionStandardClient.serviceTier, 'standard');
    await optionStandardClient.reviewDuplicateActivityPairs({
      pairs: [{ pairId: 'a::b', activity: { id: 'a', title: 'A' }, candidate: { id: 'b', title: 'B' } }]
    });
    assert.equal(requests[2].body.serviceTier, 'standard');
  });

  it('Seam 7 (Issue #125): extends default timeout for flex tier and honors GEMINI_TIMEOUT_MS and explicit timeoutMs overrides', async () => {
    const flexClient = createGeminiFlashClientFromEnv({ GEMINI_API_KEY: 'test-key' });
    assert.equal(flexClient.serviceTier, 'flex');
    assert.equal(flexClient.timeoutMs, DEFAULT_GEMINI_FLEX_TIMEOUT_MS);
    assert.ok(flexClient.timeoutMs >= 600000);

    const standardClient = createGeminiFlashClientFromEnv({
      GEMINI_API_KEY: 'test-key',
      GEMINI_SERVICE_TIER: 'standard'
    });
    assert.equal(standardClient.timeoutMs, DEFAULT_GEMINI_TIMEOUT_MS);

    const envOverrideClient = createGeminiFlashClientFromEnv({
      GEMINI_API_KEY: 'test-key',
      GEMINI_TIMEOUT_MS: '120000'
    });
    assert.equal(envOverrideClient.timeoutMs, 120000);

    const explicitClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_TIMEOUT_MS: '120000' },
      {
        timeoutMs: 15,
        fetchFn: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || new Error('aborted'));
          });
        })
      }
    );
    assert.equal(explicitClient.timeoutMs, 15);
    await assert.rejects(
      () => explicitClient.extractActivitiesFromMarkdown({
        markdown: '# Slow Flex Queue',
        sourceUrl: 'https://club.org.au/slow',
        todayAwst: '2026-12-14'
      }),
      /timed out after 15ms/i
    );
  });

  it('Seam 8 (Issue #125): retries 503 on flex with backoff before optional fallback to standard, and does not fallback on 429', async () => {
    // 1. Flex 503 x3 -> fallback to standard -> 200 succeeds
    const requests = [];
    const sleeps = [];
    const warnings = [];
    const client = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_FLEX_FALLBACK_TO_STANDARD: 'true' },
      {
        sleepFn: async (ms) => sleeps.push(ms),
        logger: { warn: (msg) => warnings.push(msg), error() {} },
        fetchFn: async (_url, init) => {
          const body = JSON.parse(init.body);
          requests.push(body.serviceTier);
          if (body.serviceTier === 'flex') {
            return { ok: false, status: 503, async text() { return 'Flex capacity shed'; } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        activities: [{
                          title: 'Fallback Yoga',
                          category: 'fitness',
                          weekday: 'Wednesday',
                          is_noise: false,
                          confidence: 'high'
                        }]
                      })
                    }]
                  }
                }]
              };
            }
          };
        }
      }
    );

    assert.equal(client.fallbackToStandard, true);
    const result = await client.extractActivitiesFromMarkdown({
      markdown: '# Fallback Yoga\nEvery Wednesday',
      sourceUrl: 'https://club.org.au/yoga',
      todayAwst: '2026-12-14'
    });
    assert.deepEqual(requests, ['flex', 'flex', 'flex', 'standard']);
    assert.deepEqual(sleeps, [500, 1000]);
    assert.ok(warnings.some(w => /falling back to standard/i.test(w)));
    assert.equal(result.activities.length, 1);
    assert.equal(result.activities[0].title, 'Fallback Yoga');

    // 2. 429 quota error does NOT fallback to standard even when fallbackToStandard is true
    const quotaRequests = [];
    const quotaClient = createGeminiFlashClient({
      apiKey: 'test-key',
      fallbackToStandard: true,
      sleepFn: async () => {},
      logger: { warn() {}, error() {} },
      fetchFn: async (_url, init) => {
        quotaRequests.push(JSON.parse(init.body).serviceTier);
        return { ok: false, status: 429, async text() { return 'Quota exceeded'; } };
      }
    });

    await assert.rejects(
      () => quotaClient.reviewDuplicateActivityPairs({
        pairs: [{ pairId: 'a::b', activity: { id: 'a', title: 'A' }, candidate: { id: 'b', title: 'B' } }]
      }),
      (err) => err?.status === 429
    );
    assert.deepEqual(quotaRequests, ['flex', 'flex', 'flex']);

    // 3. Default fallbackToStandard is false
    const defaultClient = createGeminiFlashClientFromEnv({ GEMINI_API_KEY: 'test-key' });
    assert.equal(defaultClient.fallbackToStandard, false);
  });

  it('Seam 9 (Issue #125): parseGeminiCliArgs parses --gemini-tier, --gemini-fallback-standard, and --gemini-timeout-ms without overriding unset env defaults', () => {
    assert.deepEqual(parseGeminiCliArgs([]), {});

    const parsed = parseGeminiCliArgs([
      '--apply',
      '--gemini-tier=standard',
      '--gemini-fallback-standard',
      '--gemini-timeout-ms=45000'
    ]);
    assert.deepEqual(parsed, {
      serviceTier: 'standard',
      fallbackToStandard: true,
      timeoutMs: 45000
    });

    const client = createGeminiFlashClientFromEnv(
      {
        GEMINI_API_KEY: 'test-key',
        GEMINI_SERVICE_TIER: 'flex',
        GEMINI_FLEX_FALLBACK_TO_STANDARD: 'true'
      },
      parseGeminiCliArgs(['--gemini-tier', 'standard', '--no-gemini-fallback-standard'])
    );
    assert.equal(client.serviceTier, 'standard');
    assert.equal(client.fallbackToStandard, false);
  });

  it('Seam 10 (Issue #127): tightens DEFAULT_MAX_MARKDOWN_CHARS while remaining configurable via options, env, and CLI args', async () => {
    assert.ok(DEFAULT_MAX_MARKDOWN_CHARS > 0 && DEFAULT_MAX_MARKDOWN_CHARS < 30000);
    assert.equal(DEFAULT_MAX_MARKDOWN_CHARS, 16000);

    const prompts = [];
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      prompts.push(body.contents[0].parts[0].text);
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({ activities: [] }) }] } }] };
        }
      };
    };

    const defaultClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key' },
      { fetchFn: mockFetch }
    );
    assert.equal(defaultClient.maxMarkdownChars, DEFAULT_MAX_MARKDOWN_CHARS);

    const scheduleLine = 'Tuesday Badminton 19:00 - 21:00 at Loftus Recreation Centre';
    const longMarkdown = `${scheduleLine}\n${'x'.repeat(25000)}`;
    await defaultClient.extractActivitiesFromMarkdown({
      markdown: longMarkdown,
      sourceUrl: 'https://club.org.au/timetable',
      todayAwst: '2026-12-14'
    });
    assert.ok(prompts[0].includes(scheduleLine));
    const markdownSection = prompts[0].split('\nMarkdown:\n')[1];
    assert.equal(markdownSection.length, DEFAULT_MAX_MARKDOWN_CHARS);

    // Configurable via GEMINI_MAX_MARKDOWN_CHARS env var and CLI override
    const envClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_MAX_MARKDOWN_CHARS: '500' },
      { fetchFn: mockFetch }
    );
    assert.equal(envClient.maxMarkdownChars, 500);

    await envClient.extractActivitiesFromMarkdown({
      markdown: `${scheduleLine}\n${'y'.repeat(1200)}`,
      sourceUrl: 'https://club.org.au/timetable',
      todayAwst: '2026-12-14'
    });
    assert.equal(prompts[1].split('\nMarkdown:\n')[1].length, 500);

    const cliOverrides = parseGeminiCliArgs(['--gemini-max-markdown-chars=22000']);
    assert.deepEqual(cliOverrides, { maxMarkdownChars: 22000 });
    const cliClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_MAX_MARKDOWN_CHARS: '500' },
      { ...cliOverrides, fetchFn: mockFetch }
    );
    assert.equal(cliClient.maxMarkdownChars, 22000);
  });

  it('Seam 11 (Issue #127): reviewDuplicateActivityPairs serializes pairs as compact JSON and omits null or empty fields', async () => {
    const prompts = [];
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body);
        prompts.push(body.contents[0].parts[0].text);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ verdicts: [] }) }] } }]
            };
          }
        };
      }
    });

    await client.reviewDuplicateActivityPairs({
      pairs: [
        {
          pairId: 'act_1::act_2',
          activity: {
            id: 'act_1',
            title: 'Tuesday Badminton',
            description: '   ',
            category: 'sports',
            subcategory: '',
            schedule: { recurrence: 'weekly', weekday: 'Tuesday', start_date: null, end_date: '', start_time: '19:00', end_time: null },
            venue: { id: null, name: 'Loftus Rec Centre', suburb: 'Leederville', address: '' },
            organizer: { id: null, name: '' },
            cost: { is_free: false, description: '' },
            demographics: { age_groups: [], skill_levels: [] },
            source: 'meetup',
            source_url: 'https://meetup.com/badminton-1'
          },
          candidate: {
            id: 'act_2',
            title: 'Tuesday Badminton Social',
            category: 'sports',
            schedule: {},
            venue: null,
            organizer: null,
            cost: { is_free: null, description: null },
            demographics: null,
            source: 'eventbrite',
            source_url: 'https://eventbrite.com.au/e/badminton-2'
          }
        }
      ]
    });

    assert.equal(prompts.length, 1);
    const jsonSection = prompts[0].split('Pairs JSON:\n')[1];
    assert.equal(jsonSection.includes('\n'), false, 'Pairs JSON must be compact single-line JSON without pretty-print indentation');

    const parsedPairs = JSON.parse(jsonSection);
    assert.equal(parsedPairs.length, 1);
    const [pair] = parsedPairs;

    assert.equal('description' in pair.activity_a, false);
    assert.equal('subcategory' in pair.activity_a, false);
    assert.equal('organizer' in pair.activity_a, false);
    assert.equal('demographics' in pair.activity_a, false);
    assert.deepEqual(pair.activity_a.schedule, {
      recurrence: 'weekly',
      weekday: 'Tuesday',
      start_time: '19:00'
    });
    assert.deepEqual(pair.activity_a.venue, {
      name: 'Loftus Rec Centre',
      suburb: 'Leederville'
    });
    assert.deepEqual(pair.activity_a.cost, { is_free: false });

    assert.equal('schedule' in pair.activity_b, false);
    assert.equal('venue' in pair.activity_b, false);
    assert.equal('organizer' in pair.activity_b, false);
    assert.equal('cost' in pair.activity_b, false);
    assert.equal('demographics' in pair.activity_b, false);
  });

  it('Seam 12 (Issue #128): extractActivitiesFromMarkdown sends static rules in systemInstruction and only page metadata + markdown in user contents', async () => {
    const requests = [];
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ activities: [] }) }] } }]
            };
          }
        };
      }
    });

    await client.extractActivitiesFromMarkdown({
      markdown: '# Tuesday Social Badminton\nEvery Tuesday 7pm at Loftus.',
      sourceUrl: 'https://club-a.org.au/timetable',
      organizerName: 'Perth Badminton Club',
      venueName: 'Loftus Recreation Centre',
      todayAwst: '2026-12-14'
    });

    await client.extractActivitiesFromMarkdown({
      markdown: '# Friday Yoga\nEvery Friday 9am at Beatty Park.',
      sourceUrl: 'https://club-b.org.au/yoga',
      todayAwst: '2026-12-15'
    });

    assert.equal(requests.length, 2);
    const sys0 = requests[0].systemInstruction?.parts?.[0]?.text;
    const sys1 = requests[1].systemInstruction?.parts?.[0]?.text;
    assert.equal(typeof sys0, 'string');
    assert.equal(sys0, sys1, 'systemInstruction must be identical across extraction calls for context caching');
    assert.match(sys0, /Extract scheduled, in-person Activities/);
    assert.match(sys0, /Rules:/);
    assert.match(sys0, /ticket_url/);

    const user0 = requests[0].contents[0].parts[0].text;
    assert.ok(user0.includes('Today (AWST): 2026-12-14'));
    assert.ok(user0.includes('Source URL: https://club-a.org.au/timetable'));
    assert.ok(user0.includes('Organizer: Perth Badminton Club'));
    assert.ok(user0.includes('Venue: Loftus Recreation Centre'));
    assert.ok(user0.includes('Tuesday Social Badminton'));
    assert.equal(user0.includes('Rules:'), false, 'static rules must not be duplicated in user contents');
    assert.equal(user0.includes('Extract scheduled, in-person Activities'), false);

    const user1 = requests[1].contents[0].parts[0].text;
    assert.ok(user1.includes('Today (AWST): 2026-12-15'));
    assert.ok(user1.includes('Source URL: https://club-b.org.au/yoga'));
    assert.equal(user1.includes('Organizer:'), false);
    assert.equal(user1.includes('Venue:'), false);
    assert.equal(user1.includes('Rules:'), false);
  });

  it('Seam 13 (Issue #128): reviewDuplicateActivityPairs sends static rubric in systemInstruction and only serialized pairs in user contents', async () => {
    const requests = [];
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ verdicts: [] }) }] } }]
            };
          }
        };
      }
    });

    await client.reviewDuplicateActivityPairs({
      pairs: [
        {
          pairId: 'a1::b1',
          activity: { id: 'a1', title: 'Badminton A', category: 'sports' },
          candidate: { id: 'b1', title: 'Badminton B', category: 'sports' }
        }
      ]
    });

    await client.reviewDuplicateActivityPairs({
      pairs: [
        {
          pairId: 'a2::b2',
          activity: { id: 'a2', title: 'Yoga C', category: 'fitness' },
          candidate: { id: 'b2', title: 'Yoga D', category: 'fitness' }
        }
      ]
    });

    assert.equal(requests.length, 2);
    const sys0 = requests[0].systemInstruction?.parts?.[0]?.text;
    const sys1 = requests[1].systemInstruction?.parts?.[0]?.text;
    assert.equal(typeof sys0, 'string');
    assert.equal(sys0, sys1, 'systemInstruction must be identical across duplicate-review calls for context caching');
    assert.match(sys0, /You are reviewing borderline duplicate Activity pairs/);
    assert.match(sys0, /Rubric:/);

    const user0 = requests[0].contents[0].parts[0].text;
    assert.ok(user0.startsWith('Pairs JSON:\n'));
    assert.ok(user0.includes('Badminton A'));
    assert.equal(user0.includes('Rubric:'), false, 'static rubric must not be duplicated in user contents');
    assert.equal(user0.includes('You are reviewing borderline duplicate Activity pairs'), false);
    const parsed0 = JSON.parse(user0.slice('Pairs JSON:\n'.length));
    assert.equal(parsed0[0].pair_id, 'a1::b1');

    const user1 = requests[1].contents[0].parts[0].text;
    assert.ok(user1.startsWith('Pairs JSON:\n'));
    assert.ok(user1.includes('Yoga C'));
    assert.equal(user1.includes('Rubric:'), false);
  });
});
