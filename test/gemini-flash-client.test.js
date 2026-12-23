import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_FLEX_TIMEOUT_MS,
  DEFAULT_GEMINI_TIMEOUT_MS,
  GEMINI_CIRCUIT_OPEN_CODE,
  GEMINI_TIMEOUT_CODE,
  createGeminiFlashClient,
  createGeminiFlashClientFromEnv
} from '../src/gemini-flash-client.js';

const SAMPLE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: { type: 'STRING' }
    }
  },
  required: ['items']
};

describe('Gemini Flash Client', () => {
  it('Seam 1: returns null when GEMINI_API_KEY is unset and sends generateContent with strict JSON schema', async () => {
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
                  parts: [{ text: JSON.stringify({ items: ['badminton'] }) }]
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
    assert.deepEqual(client.getCircuitBreakerState(), { tripped: false, reason: null, status: null });

    const result = await client.generateStructuredJson({
      systemInstruction: 'Return items.',
      prompt: 'List badminton.',
      responseSchema: SAMPLE_SCHEMA,
      contextLabel: 'sample-test'
    });

    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes(`/models/${DEFAULT_GEMINI_FLASH_MODEL}:generateContent`));
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.headers['x-goog-api-key'], 'test-gemini-key');
    assert.equal(requests[0].body.systemInstruction.parts[0].text, 'Return items.');
    assert.equal(requests[0].body.contents[0].parts[0].text, 'List badminton.');
    assert.equal(requests[0].body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(requests[0].body.generationConfig.responseSchema, SAMPLE_SCHEMA);
    assert.deepEqual(result, { items: ['badminton'] });
  });

  it('Seam 2: returns null on empty or malformed JSON responses without throwing', async () => {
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

    const parsed = await badJsonClient.generateStructuredJson({
      prompt: 'Hello',
      responseSchema: SAMPLE_SCHEMA,
      contextLabel: 'bad-json'
    });
    assert.equal(parsed, null);

    const emptyClient = createGeminiFlashClient({
      apiKey: 'test-key',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { candidates: [] };
        }
      }),
      logger: { warn() {}, error() {} }
    });

    const emptyParsed = await emptyClient.generateStructuredJson({
      prompt: 'Hello',
      responseSchema: SAMPLE_SCHEMA
    });
    assert.equal(emptyParsed, null);
  });

  it('Seam 3: retries transient 429/503 with exponential backoff and does not retry 401/403', async () => {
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
              candidates: [{ content: { parts: [{ text: JSON.stringify({ items: ['yoga'] }) }] } }]
            };
          }
        };
      },
      logger: { warn() {}, error() {} }
    });

    const recovered = await retrySuccessClient.generateStructuredJson({
      prompt: 'Recover',
      responseSchema: SAMPLE_SCHEMA
    });
    assert.equal(attemptCount, 3);
    assert.deepEqual(sleepCalls, [500, 1000]);
    assert.deepEqual(recovered, { items: ['yoga'] });
    assert.equal(retrySuccessClient.getCircuitBreakerState().tripped, false);

    // Exhausting 503 with fallback disabled throws without tripping the circuit breaker
    const sleeps503 = [];
    let fetches503 = 0;
    const client503 = createGeminiFlashClient({
      apiKey: 'test-key',
      fallbackToStandard: false,
      sleepFn: async (ms) => sleeps503.push(ms),
      fetchFn: async () => {
        fetches503 += 1;
        return { ok: false, status: 503, async text() { return 'Unavailable'; } };
      },
      logger: { warn() {}, error() {} }
    });

    await assert.rejects(
      () => client503.generateStructuredJson({ prompt: 'Test', responseSchema: SAMPLE_SCHEMA }),
      (err) => err?.status === 503
    );
    assert.equal(fetches503, 3);
    assert.deepEqual(sleeps503, [500, 1000]);
    assert.equal(client503.getCircuitBreakerState().tripped, false);
  });

  it('Seam 4: trips per-run circuit breaker on 401/403 and exhausted 429 and fast-fails subsequent calls without calling fetchFn', async () => {
    for (const authStatus of [401, 403]) {
      let fetchCalls = 0;
      const sleeps = [];
      const warnings = [];
      const client = createGeminiFlashClient({
        apiKey: 'bad-key',
        sleepFn: async (ms) => sleeps.push(ms),
        logger: { warn: (msg) => warnings.push(msg), error() {} },
        fetchFn: async () => {
          fetchCalls += 1;
          return { ok: false, status: authStatus, async text() { return 'Unauthorized'; } };
        }
      });

      await assert.rejects(
        () => client.generateStructuredJson({ prompt: 'Phase 1', responseSchema: SAMPLE_SCHEMA }),
        (err) => err?.status === authStatus && err?.circuitBreakerTripped === true && err?.circuitBreakerReason === 'auth_error'
      );
      assert.equal(fetchCalls, 1);
      assert.deepEqual(sleeps, []);
      assert.deepEqual(client.getCircuitBreakerState(), {
        tripped: true,
        reason: 'auth_error',
        status: authStatus
      });
      assert.ok(warnings.some(w => /circuit breaker/i.test(w)));

      // Second call (e.g. another phase or batch) must fast-fail without hitting fetchFn
      await assert.rejects(
        () => client.generateStructuredJson({ prompt: 'Phase 2', responseSchema: SAMPLE_SCHEMA }),
        (err) => err?.code === GEMINI_CIRCUIT_OPEN_CODE && err?.circuitBreakerReason === 'auth_error' && err?.status === authStatus
      );
      assert.equal(fetchCalls, 1);
    }

    // Exhausted 429 trips quota_exceeded and prevents subsequent fetch calls
    let quotaFetches = 0;
    const quotaClient = createGeminiFlashClient({
      apiKey: 'test-key',
      sleepFn: async () => {},
      logger: { warn() {}, error() {} },
      fetchFn: async () => {
        quotaFetches += 1;
        return { ok: false, status: 429, async text() { return 'Quota exceeded'; } };
      }
    });

    await assert.rejects(
      () => quotaClient.generateStructuredJson({ prompt: 'Batch 1', responseSchema: SAMPLE_SCHEMA }),
      (err) => err?.status === 429 && err?.circuitBreakerTripped === true && err?.circuitBreakerReason === 'quota_exceeded'
    );
    assert.equal(quotaFetches, 3);
    assert.deepEqual(quotaClient.getCircuitBreakerState(), {
      tripped: true,
      reason: 'quota_exceeded',
      status: 429
    });

    await assert.rejects(
      () => quotaClient.generateStructuredJson({ prompt: 'Batch 2', responseSchema: SAMPLE_SCHEMA }),
      (err) => err?.code === GEMINI_CIRCUIT_OPEN_CODE && err?.circuitBreakerReason === 'quota_exceeded'
    );
    assert.equal(quotaFetches, 3);
  });

  it('Seam 5: defaults to flex serviceTier and supports standard override via options and env', async () => {
    const requests = [];
    const mockFetch = async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [] }) }] } }] };
        }
      };
    };

    const defaultClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key' },
      { fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(defaultClient.serviceTier, 'flex');
    await defaultClient.generateStructuredJson({ prompt: 'A', responseSchema: SAMPLE_SCHEMA });
    assert.equal(requests[0].serviceTier, 'flex');

    const envStandardClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_SERVICE_TIER: 'standard' },
      { fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(envStandardClient.serviceTier, 'standard');
    await envStandardClient.generateStructuredJson({ prompt: 'B', responseSchema: SAMPLE_SCHEMA });
    assert.equal(requests[1].serviceTier, 'standard');

    const optionStandardClient = createGeminiFlashClientFromEnv(
      { GEMINI_API_KEY: 'test-key', GEMINI_SERVICE_TIER: 'flex' },
      { serviceTier: 'standard', fetchFn: mockFetch, logger: { warn() {}, error() {} } }
    );
    assert.equal(optionStandardClient.serviceTier, 'standard');
    await optionStandardClient.generateStructuredJson({ prompt: 'C', responseSchema: SAMPLE_SCHEMA });
    assert.equal(requests[2].serviceTier, 'standard');
  });

  it('Seam 6: extends default timeout for flex tier and honors GEMINI_TIMEOUT_MS and explicit timeoutMs overrides', async () => {
    const flexClient = createGeminiFlashClientFromEnv({ GEMINI_API_KEY: 'test-key' });
    assert.equal(flexClient.serviceTier, 'flex');
    assert.equal(flexClient.timeoutMs, 60000);
    assert.equal(DEFAULT_GEMINI_FLEX_TIMEOUT_MS, 60000);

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
        fallbackToStandard: false,
        fetchFn: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || new Error('aborted'));
          });
        })
      }
    );
    assert.equal(explicitClient.timeoutMs, 15);
    await assert.rejects(
      () => explicitClient.generateStructuredJson({ prompt: 'Slow', responseSchema: SAMPLE_SCHEMA }),
      (err) => /timed out after 15ms/i.test(err?.message) && err?.code === GEMINI_TIMEOUT_CODE && err?.isTimeout === true
    );
  });

  it('Seam 7: retries 503 on flex with backoff before optional fallback to standard, and does not fallback on 429', async () => {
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
                candidates: [{ content: { parts: [{ text: JSON.stringify({ items: ['fallback'] }) }] } }]
              };
            }
          };
        }
      }
    );

    assert.equal(client.fallbackToStandard, true);
    const result = await client.generateStructuredJson({ prompt: 'Fallback', responseSchema: SAMPLE_SCHEMA });
    assert.deepEqual(requests, ['flex', 'flex', 'flex', 'standard']);
    assert.deepEqual(sleeps, [500, 1000]);
    assert.ok(warnings.some(w => /falling back to standard/i.test(w)));
    assert.deepEqual(result, { items: ['fallback'] });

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
      () => quotaClient.generateStructuredJson({ prompt: 'Quota', responseSchema: SAMPLE_SCHEMA }),
      (err) => err?.status === 429
    );
    assert.deepEqual(quotaRequests, ['flex', 'flex', 'flex']);

    const defaultClient = createGeminiFlashClientFromEnv({ GEMINI_API_KEY: 'test-key' });
    assert.equal(defaultClient.fallbackToStandard, true);

    const optOutClient = createGeminiFlashClientFromEnv({
      GEMINI_API_KEY: 'test-key',
      GEMINI_FLEX_FALLBACK_TO_STANDARD: 'false'
    });
    assert.equal(optOutClient.fallbackToStandard, false);
  });

  it('Seam 8: falls back from flex to standard on timeout by default and tracks timeout/fallback stats', async () => {
    const tiers = [];
    const warnings = [];
    const client = createGeminiFlashClient({
      apiKey: 'test-key',
      timeoutMs: 15,
      logger: { warn: (msg) => warnings.push(msg), error() {} },
      fetchFn: (_url, init) => {
        const body = JSON.parse(init.body);
        tiers.push(body.serviceTier);
        if (body.serviceTier === 'flex') {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(init.signal.reason || new Error('aborted'));
            });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ items: ['recovered-from-timeout'] }) }] } }]
            };
          }
        });
      }
    });

    assert.equal(client.fallbackToStandard, true);
    const result = await client.generateStructuredJson({
      prompt: 'Stalled on flex',
      responseSchema: SAMPLE_SCHEMA,
      contextLabel: 'https://example.org/programs'
    });

    assert.deepEqual(tiers, ['flex', 'standard']);
    assert.deepEqual(result, { items: ['recovered-from-timeout'] });
    assert.ok(warnings.some(w => /timed out/i.test(w) && /falling back to standard/i.test(w)));
    assert.deepEqual(client.getStats(), {
      timeouts: 1,
      standardFallbacks: 1,
      standardFallbackSuccesses: 1
    });
    assert.equal(client.getCircuitBreakerState().tripped, false);
  });
});
