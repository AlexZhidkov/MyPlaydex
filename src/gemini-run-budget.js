/**
 * One budget per CLI invocation, shared by Flash and Decisions. Reserve each
 * transport attempt synchronously so parallel workers cannot spend the same slot.
 */
export function createGeminiRunBudget(rawLimit, logger = console) {
  const configured = String(rawLimit ?? '').trim();
  let limit = Infinity;
  if (configured) {
    limit = Number(configured);
    if (!/^\d+$/.test(configured) || !Number.isSafeInteger(limit)) {
      logger?.warn?.('[Gemini] Invalid GEMINI_MAX_CALLS_PER_RUN. Skipping Gemini requests for this run.');
      limit = 0;
    }
  }

  let calls = 0;
  const tokens = {
    promptTokenCount: 0,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    cachedContentTokenCount: 0
  };

  return {
    get exhausted() {
      return calls >= limit;
    },
    reserve(openCode) {
      if (calls >= limit) {
        const err = new Error('Gemini call budget exhausted for this run');
        err.code = openCode;
        err.circuitBreakerTripped = true;
        err.circuitBreakerReason = 'call_budget_exhausted';
        throw err;
      }
      calls++;
    },
    record(usage) {
      for (const field of Object.keys(tokens)) {
        const count = usage?.[field];
        if (Number.isSafeInteger(count) && count >= 0) tokens[field] += count;
      }
    },
    circuitState(state) {
      return calls >= limit && !state.tripped
        ? { tripped: true, reason: 'call_budget_exhausted', status: null }
        : { ...state };
    },
    snapshot() {
      return { calls, ...tokens, budgetExhausted: calls >= limit };
    }
  };
}
