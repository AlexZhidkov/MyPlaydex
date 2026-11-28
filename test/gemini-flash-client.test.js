import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
  DEFAULT_GEMINI_FLASH_MODEL,
  classifyGeminiError,
  createGeminiFlashClient,
  createGeminiFlashClientFromEnv
} from '../src/gemini-flash-client.js';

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
    assert.ok(promptWithVenue.includes('Venue: His Majesty\'s Theatre'));
    assert.ok(promptWithVenue.includes('ticket_url'));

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
    assert.match(promptText, /Tuesday Social Badminton/);
    assert.match(promptText, /Social Badminton - Tue Night/);
    assert.match(promptText, /cross-source/i);
    assert.match(promptText, /skill level/i);
    assert.match(promptText, /age group/i);
    assert.match(promptText, /gender/i);
    assert.match(promptText, /concurrent/i);
    assert.match(promptText, /low/i);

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
});
