import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGeminiDecisionClient,
  createGeminiDecisionClientFromEnv,
  DEFAULT_GEMINI_DECISION_MODEL,
  DECISION_CIRCUIT_OPEN_CODE
} from '../src/gemini-decision-client.js';

test('createGeminiDecisionClient returns null when apiKey is missing or blank', () => {
  assert.equal(createGeminiDecisionClient({}), null);
  assert.equal(createGeminiDecisionClient({ apiKey: '   ' }), null);
  assert.equal(createGeminiDecisionClientFromEnv({}), null);
});

test('createDecision sends POST /decisions with x-goog-api-key header and returns answers', async () => {
  const calls = [];
  const client = createGeminiDecisionClient({
    apiKey: 'test-key-123',
    fetchFn: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return {
        ok: true,
        async json() {
          return {
            answers: {
              category: { type: 'choice', choice: 'business', confidence: 0.94, probabilities: { business: 0.94 } }
            }
          };
        }
      };
    }
  });

  assert.equal(client.model, DEFAULT_GEMINI_DECISION_MODEL);
  const res = await client.createDecision({
    input: 'Title: BNI Networking Breakfast',
    questions: {
      category: {
        type: 'choice',
        instructions: 'Pick category',
        criteria: { business: 'Business events', other: 'Other' }
      }
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-key-123');
  assert.equal(calls[0].body.model, 'gemini-decision-2');
  assert.equal(res.answers.category.choice, 'business');
  assert.equal(res.answers.category.confidence, 0.94);
});

test('createDecision retries transient 503 and succeeds', async () => {
  let attempts = 0;
  const delays = [];
  const client = createGeminiDecisionClient({
    apiKey: 'test-key',
    maxRetries: 2,
    retryBaseDelayMs: 10,
    sleepFn: async (ms) => { delays.push(ms); },
    fetchFn: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 503, async text() { return 'unavailable'; } };
      }
      return {
        ok: true,
        async json() {
          return { answers: { category: { type: 'choice', choice: 'arts', confidence: 0.88 } } };
        }
      };
    }
  });

  const res = await client.createDecision({ input: 'Art show', questions: {} });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [10]);
  assert.equal(res.answers.category.choice, 'arts');
});

test('createDecision trips circuit breaker on 401/403 and fails fast afterward', async () => {
  let calls = 0;
  const client = createGeminiDecisionClient({
    apiKey: 'bad-key',
    logger: { warn: () => {} },
    fetchFn: async () => {
      calls += 1;
      return { ok: false, status: 403, async text() { return 'forbidden'; } };
    }
  });

  await assert.rejects(() => client.createDecision({ input: 'x', questions: {} }), /HTTP 403/);
  assert.equal(client.isCircuitOpen(), true);
  assert.equal(calls, 1);

  await assert.rejects(
    () => client.createDecision({ input: 'y', questions: {} }),
    (err) => err.code === DECISION_CIRCUIT_OPEN_CODE
  );
  assert.equal(calls, 1);
});
