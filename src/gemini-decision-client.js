/**
 * Zero-Dependency Gemini Decisions API Client (`gemini-decision-2`)
 * Uses Node `fetch` against `POST /v1beta/decisions` with injectable `fetchFn`
 * for unit testing, retry/backoff on transient 429/503, and a per-run circuit breaker.
 */

import { createGeminiRunBudget } from './gemini-run-budget.js';

export const DEFAULT_GEMINI_DECISION_MODEL = 'gemini-decision-2';
export const DEFAULT_GEMINI_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_DECISION_TIMEOUT_MS = 15000;
export const DEFAULT_DECISION_MAX_RETRIES = 2;
export const DEFAULT_DECISION_RETRY_BASE_DELAY_MS = 400;
export const DECISION_CIRCUIT_OPEN_CODE = 'GEMINI_DECISION_CIRCUIT_OPEN';

const RETRYABLE_STATUSES = new Set([429, 503]);
const FATAL_AUTH_STATUSES = new Set([401, 403]);

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function classifyDecisionError(err) {
  let status = Number.isInteger(err?.status) ? err.status : null;
  if (status === null && typeof err?.message === 'string') {
    const match = err.message.match(/\bHTTP\s+(\d{3})\b/i);
    if (match) {
      status = parseInt(match[1], 10);
    }
  }
  if (status !== null && FATAL_AUTH_STATUSES.has(status)) {
    return { status, tripCircuitBreaker: true, reason: 'auth_error' };
  }
  if (status === 429) {
    return { status, tripCircuitBreaker: true, reason: 'quota_exceeded' };
  }
  return { status: status ?? null, tripCircuitBreaker: false, reason: 'transient_error' };
}

/**
 * Creates a zero-dependency Gemini Decisions API client.
 * Returns `null` if `apiKey` is missing or blank.
 *
 * @param {object} [options={}]
 * @returns {object|null}
 */
export function createGeminiDecisionClient({
  apiKey,
  model = DEFAULT_GEMINI_DECISION_MODEL,
  baseUrl = DEFAULT_GEMINI_DECISION_BASE_URL,
  fetchFn = globalThis.fetch,
  runBudget = createGeminiRunBudget(),
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  maxRetries = DEFAULT_DECISION_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_DECISION_RETRY_BASE_DELAY_MS,
  sleepFn = defaultSleep,
  logger = console
} = {}) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey) {
    return null;
  }

  const normalizedBaseUrl = String(baseUrl || DEFAULT_GEMINI_DECISION_BASE_URL).replace(/\/+$/, '');
  const cleanModel = String(model || DEFAULT_GEMINI_DECISION_MODEL).trim();
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_DECISION_TIMEOUT_MS;
  const effectiveMaxRetries = Number.isFinite(maxRetries) && maxRetries >= 0
    ? Math.floor(maxRetries)
    : DEFAULT_DECISION_MAX_RETRIES;
  const effectiveRetryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0
    ? retryBaseDelayMs
    : DEFAULT_DECISION_RETRY_BASE_DELAY_MS;
  const effectiveSleep = typeof sleepFn === 'function' ? sleepFn : defaultSleep;

  let circuitBreakerState = {
    tripped: false,
    reason: null,
    status: null
  };

  function tripCircuitBreaker(reason, status) {
    circuitBreakerState = {
      tripped: true,
      reason,
      status
    };
    logger?.warn?.(
      `Gemini Decisions circuit breaker tripped (${reason}, HTTP ${status})`
    );
  }

  async function sendDecisionRequest({ input, questions }) {
    const endpoint = `${normalizedBaseUrl}/decisions`;
    const body = {
      model: cleanModel,
      input,
      questions
    };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && effectiveTimeoutMs > 0
      ? setTimeout(() => controller.abort(), effectiveTimeoutMs)
      : null;

    try {
      runBudget.reserve(DECISION_CIRCUIT_OPEN_CODE);
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cleanKey
        },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {})
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const err = new Error(`Gemini Decisions HTTP ${response.status}: ${errText.slice(0, 300)}`);
        err.status = response.status;
        throw err;
      }

      const data = await response.json();
      runBudget.record(data?.usageMetadata);
      if (!data || typeof data !== 'object' || !data.answers) {
        throw new Error('Gemini Decisions returned malformed response missing answers');
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Evaluates one or more decision questions against a shared input.
   *
   * @param {object} params
   * @param {string|Array|object} params.input
   * @param {object} params.questions
   * @returns {Promise<object>}
   */
  async function createDecision({ input, questions }) {
    if (circuitBreakerState.tripped) {
      const err = new Error(
        `Gemini Decisions circuit breaker is open (${circuitBreakerState.reason || 'tripped'})`
      );
      err.code = DECISION_CIRCUIT_OPEN_CODE;
      err.status = circuitBreakerState.status;
      throw err;
    }

    let lastError = null;
    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      try {
        return await sendDecisionRequest({ input, questions });
      } catch (err) {
        lastError = err;
        const classified = classifyDecisionError(err);

        if (classified.status !== null && FATAL_AUTH_STATUSES.has(classified.status)) {
          tripCircuitBreaker(classified.reason, classified.status);
          throw err;
        }

        const isRetryable = classified.status !== null && RETRYABLE_STATUSES.has(classified.status);
        if (isRetryable && attempt < effectiveMaxRetries && !runBudget.exhausted) {
          const delayMs = effectiveRetryBaseDelayMs * Math.pow(2, attempt);
          if (delayMs > 0) {
            await effectiveSleep(delayMs);
          }
          continue;
        }

        if (classified.tripCircuitBreaker) {
          tripCircuitBreaker(classified.reason, classified.status);
        }
        throw err;
      }
    }

    throw lastError;
  }

  return {
    model: cleanModel,
    createDecision,
    getUsage: runBudget.snapshot,
    isCircuitOpen: () => runBudget.circuitState(circuitBreakerState).tripped,
    getCircuitBreakerState: () => runBudget.circuitState(circuitBreakerState)
  };
}

/**
 * Creates a Gemini Decisions client from environment variables (`GEMINI_API_KEY`).
 *
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {object|null}
 */
export function createGeminiDecisionClientFromEnv(env = process.env, options = {}) {
  const apiKey = env?.GEMINI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return null;
  }
  return createGeminiDecisionClient({
    apiKey,
    model: options.model || env?.GEMINI_DECISION_MODEL || DEFAULT_GEMINI_DECISION_MODEL,
    ...options
  });
}
