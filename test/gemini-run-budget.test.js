import assert from 'node:assert/strict';
import test from 'node:test';
import { withCliRuntime } from '../src/cli-runtime.js';
import { createWebActivityExtractor } from '../src/web-activity-extractor.js';

async function run(limit, fetchFn, handler) {
  const logs = [];
  await withCliRuntime({
    argv: [],
    env: { GEMINI_API_KEY: 'test', GEMINI_MAX_CALLS_PER_RUN: limit },
    needsFirestore: false,
    needsGemini: true,
    options: {
      fetchFn,
      sleepFn: async () => {},
      logger: { log: line => logs.push(line), warn() {} }
    }
  }, handler);
  const reports = logs.filter(line => line.startsWith('[Gemini usage] '));
  assert.equal(reports.length, 1);
  return JSON.parse(reports[0].slice('[Gemini usage] '.length));
}

const flash = usageMetadata => Response.json({
  candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }],
  usageMetadata
});

test('Flash and Decisions share a run summary, including empty results and missing metadata', async () => {
  const responses = [
    flash({ promptTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2, cachedContentTokenCount: 5 }),
    Response.json({ usageMetadata: { promptTokenCount: 3 } }),
    Response.json({ answers: {}, usageMetadata: { promptTokenCount: 7 } }),
    flash()
  ];
  const summary = await run(undefined, async () => responses.shift(), async ({ geminiClient, decisionClient }) => {
    assert.deepEqual(await geminiClient.generateStructuredJson(), { items: [] });
    assert.equal(await geminiClient.generateStructuredJson(), null);
    await decisionClient.createDecision({ input: 'pair', questions: {} });
    await geminiClient.generateStructuredJson();
  });
  assert.deepEqual(summary, {
    calls: 4, promptTokenCount: 18, candidatesTokenCount: 4, thoughtsTokenCount: 2, cachedContentTokenCount: 5,
    budgetExhausted: false
  });
});

test('concurrent reviews cannot exceed the remaining call budget after extraction', async () => {
  let calls = 0;
  const summary = await run('2', async () => ++calls === 1 ? flash() : Response.json({ answers: {} }),
    async ({ geminiClient, decisionClient }) => {
      await geminiClient.generateStructuredJson();
      const results = await Promise.allSettled(Array.from({ length: 4 }, () =>
        decisionClient.createDecision({ input: 'pair', questions: {} })));
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(decisionClient.isCircuitOpen(), true);
      assert.equal(geminiClient.getCircuitBreakerState().reason, 'call_budget_exhausted');
      await assert.rejects(geminiClient.generateStructuredJson(), { code: 'GEMINI_CIRCUIT_OPEN' });
    });
  assert.equal(calls, 2);
  assert.equal(summary.calls, 2);
  assert.equal(summary.budgetExhausted, true);
});

test('each retry costs a call and the Flex fallback cannot bypass the cap', async () => {
  let calls = 0;
  await run('3', async () => {
    calls++;
    return new Response('busy', { status: 503 });
  }, async ({ geminiClient }) => {
    await assert.rejects(geminiClient.generateStructuredJson(), { status: 503 });
    assert.equal(geminiClient.getStats().standardFallbacks, 0);
  });
  assert.equal(calls, 3);
});

test('a zero budget still allows deterministic Activity ingestion', async () => {
  let calls = 0;
  const summary = await run('0', async () => { calls++; return flash(); }, async ({ geminiClient }) => {
    const extractor = createWebActivityExtractor({ geminiClient });
    const activities = [{ title: 'Open Session' }];
    const result = await extractor.extractFromPage({
      extractJsonLd: () => activities,
      markdown: 'Venue details',
      shouldFallbackToLlm: () => true
    });
    assert.deepEqual(result.activities, activities);
    assert.equal(result.llmSkippedDueToCircuitBreaker, true);
  });
  assert.equal(calls, 0);
  assert.equal(summary.calls, 0);
});

test('invalid caps fail closed without sending any Decisions request', async () => {
  let calls = 0;
  const summary = await run('2.5', async () => { calls++; }, async ({ decisionClient }) => {
    await assert.rejects(decisionClient.createDecision({ input: 'pair', questions: {} }),
      { code: 'GEMINI_DECISION_CIRCUIT_OPEN' });
  });
  assert.equal(calls, 0);
  assert.equal(summary.budgetExhausted, true);
});
