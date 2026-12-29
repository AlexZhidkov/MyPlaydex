/**
 * Zero-Dependency Gemini Flash Structured-JSON REST Client
 * Uses Node `fetch` (`GEMINI_API_KEY`, `responseMimeType: 'application/json'`, `responseSchema`)
 * with an injectable `fetchFn` for unit testing (ADR 0013) and a per-run circuit breaker.
 */

import { createGeminiRunBudget } from './gemini-run-budget.js';

export const DEFAULT_GEMINI_FLASH_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_SERVICE_TIER_FLEX = 'flex';
export const GEMINI_SERVICE_TIER_STANDARD = 'standard';
export const DEFAULT_GEMINI_SERVICE_TIER = GEMINI_SERVICE_TIER_FLEX;
export const GEMINI_SERVICE_TIERS = new Set([GEMINI_SERVICE_TIER_FLEX, GEMINI_SERVICE_TIER_STANDARD]);
export const DEFAULT_GEMINI_TIMEOUT_MS = 30000;
export const DEFAULT_GEMINI_FLEX_TIMEOUT_MS = 60000;
export const DEFAULT_GEMINI_MAX_RETRIES = 2;
export const DEFAULT_GEMINI_RETRY_BASE_DELAY_MS = 500;
export const RETRYABLE_GEMINI_HTTP_STATUSES = new Set([429, 503]);
export const FATAL_GEMINI_AUTH_STATUSES = new Set([401, 403]);
export const GEMINI_CIRCUIT_OPEN_CODE = 'GEMINI_CIRCUIT_OPEN';
export const GEMINI_TIMEOUT_CODE = 'GEMINI_TIMEOUT';

function createTimeoutError(requestTimeoutMs) {
  const err = new Error(`Gemini Flash request timed out after ${requestTimeoutMs}ms`);
  err.code = GEMINI_TIMEOUT_CODE;
  err.isTimeout = true;
  return err;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function classifyGeminiError(err) {
  let status = Number.isInteger(err?.status) ? err.status : null;
  if (status === null && typeof err?.message === 'string') {
    const match = err.message.match(/\bHTTP\s+(\d{3})\b/i);
    if (match) {
      status = parseInt(match[1], 10);
    }
  }

  if (status !== null && FATAL_GEMINI_AUTH_STATUSES.has(status)) {
    return { status, tripCircuitBreaker: true, reason: 'auth_error' };
  }
  if (status === 429) {
    return { status, tripCircuitBreaker: true, reason: 'quota_exceeded' };
  }
  return { status: status ?? null, tripCircuitBreaker: false, reason: 'transient_error' };
}

function normalizeServiceTier(value, fallback = DEFAULT_GEMINI_SERVICE_TIER) {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase();
  return GEMINI_SERVICE_TIERS.has(normalized) ? normalized : fallback;
}

/**
 * Creates a zero-dependency Gemini Flash structured-JSON client.
 * Returns `null` if `apiKey` is missing or blank so callers skip cleanly.
 *
 * @param {object} [options={}]
 * @returns {object|null}
 */
export function createGeminiFlashClient({
  apiKey,
  model = DEFAULT_GEMINI_FLASH_MODEL,
  baseUrl = DEFAULT_GEMINI_API_BASE_URL,
  serviceTier = DEFAULT_GEMINI_SERVICE_TIER,
  fallbackToStandard = true,
  fetchFn = globalThis.fetch,
  runBudget = createGeminiRunBudget(),
  timeoutMs,
  maxRetries = DEFAULT_GEMINI_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_GEMINI_RETRY_BASE_DELAY_MS,
  sleepFn = defaultSleep,
  logger = console
} = {}) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey) {
    return null;
  }

  const normalizedBaseUrl = String(baseUrl || DEFAULT_GEMINI_API_BASE_URL).replace(/\/+$/, '');
  const cleanModel = String(model || DEFAULT_GEMINI_FLASH_MODEL).trim();
  const effectiveServiceTier = normalizeServiceTier(serviceTier, DEFAULT_GEMINI_SERVICE_TIER);
  const effectiveFallbackToStandard = Boolean(fallbackToStandard);
  const explicitTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : undefined;
  const defaultTimeoutForTier = effectiveServiceTier === GEMINI_SERVICE_TIER_FLEX
    ? DEFAULT_GEMINI_FLEX_TIMEOUT_MS
    : DEFAULT_GEMINI_TIMEOUT_MS;
  const effectiveTimeoutMs = explicitTimeoutMs ?? defaultTimeoutForTier;
  const effectiveMaxRetries = Number.isFinite(maxRetries) && maxRetries >= 0
    ? Math.floor(maxRetries)
    : DEFAULT_GEMINI_MAX_RETRIES;
  const effectiveRetryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0
    ? retryBaseDelayMs
    : DEFAULT_GEMINI_RETRY_BASE_DELAY_MS;
  const effectiveSleep = typeof sleepFn === 'function' ? sleepFn : defaultSleep;

  let circuitBreakerState = {
    tripped: false,
    reason: null,
    status: null
  };
  const stats = {
    timeouts: 0,
    standardFallbacks: 0,
    standardFallbackSuccesses: 0
  };

  async function sendGenerateContent({
    systemInstruction,
    prompt,
    responseSchema,
    contextLabel,
    tier,
    requestTimeoutMs,
    maxRetryAttempts
  }) {
    const endpoint = `${normalizedBaseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;
    const requestBody = JSON.stringify({
      ...(systemInstruction
        ? {
            systemInstruction: {
              parts: [{ text: systemInstruction }]
            }
          }
        : {}),
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }]
        }
      ],
      serviceTier: tier,
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema,
        temperature: 0.1
      }
    });

    let response;
    for (let attempt = 0; attempt <= maxRetryAttempts; attempt++) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller && requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(createTimeoutError(requestTimeoutMs)), requestTimeoutMs)
        : null;

      try {
        runBudget.reserve(GEMINI_CIRCUIT_OPEN_CODE);
        response = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey
          },
          body: requestBody,
          ...(controller ? { signal: controller.signal } : {})
        });
      } catch (fetchErr) {
        const timeoutErr = controller?.signal?.aborted && controller.signal.reason?.isTimeout
          ? controller.signal.reason
          : (fetchErr?.isTimeout || fetchErr?.code === GEMINI_TIMEOUT_CODE ? fetchErr : null);
        if (timeoutErr) {
          stats.timeouts += 1;
          throw timeoutErr;
        }
        throw fetchErr;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (response.ok) {
        break;
      }

      const errorText = await response.text().catch(() => '');
      const err = new Error(`Gemini Flash HTTP ${response.status}: ${errorText.slice(0, 300)}`);
      err.status = response.status;
      err.retryable = RETRYABLE_GEMINI_HTTP_STATUSES.has(response.status);

      if (err.retryable && attempt < maxRetryAttempts && !runBudget.exhausted) {
        const delayMs = effectiveRetryBaseDelayMs * (2 ** attempt);
        logger?.warn?.(
          `[Gemini Flash] Transient HTTP ${response.status} for ${contextLabel}; retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetryAttempts})`
        );
        await effectiveSleep(delayMs);
        continue;
      }

      throw err;
    }

    const payload = await response.json();
    runBudget.record(payload?.usageMetadata);
    const rawText = payload?.candidates?.[0]?.content?.parts
      ?.map(part => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();

    if (!rawText) {
      return null;
    }

    try {
      return JSON.parse(rawText);
    } catch (err) {
      logger?.warn?.(`[Gemini Flash] Failed to parse structured JSON response for ${contextLabel}: ${err.message}`);
      return null;
    }
  }

  async function generateStructuredJson({ systemInstruction, prompt, responseSchema, contextLabel = 'unknown' } = {}) {
    if (circuitBreakerState.tripped) {
      const err = new Error(
        `Gemini Flash circuit breaker open (${circuitBreakerState.reason || 'unknown'}); skipping ${contextLabel}`
      );
      err.code = GEMINI_CIRCUIT_OPEN_CODE;
      err.circuitBreakerTripped = true;
      err.circuitBreakerReason = circuitBreakerState.reason;
      err.status = circuitBreakerState.status;
      throw err;
    }

    try {
      return await sendGenerateContent({
        systemInstruction,
        prompt,
        responseSchema,
        contextLabel,
        tier: effectiveServiceTier,
        requestTimeoutMs: effectiveTimeoutMs,
        maxRetryAttempts: effectiveMaxRetries
      });
    } catch (err) {
      const isFlexFallbackEligible = (err?.status === 503 || err?.isTimeout === true)
        && effectiveServiceTier === GEMINI_SERVICE_TIER_FLEX
        && effectiveFallbackToStandard
        && !runBudget.exhausted;
      if (isFlexFallbackEligible) {
        stats.standardFallbacks += 1;
        logger?.warn?.(
          err?.isTimeout
            ? `[Gemini Flash] Flex tier timed out after ${effectiveTimeoutMs}ms for ${contextLabel}; falling back to standard tier`
            : `[Gemini Flash] Flex tier exhausted retries on HTTP 503 for ${contextLabel}; falling back to standard tier`
        );
        try {
          const fallbackResult = await sendGenerateContent({
            systemInstruction,
            prompt,
            responseSchema,
            contextLabel,
            tier: GEMINI_SERVICE_TIER_STANDARD,
            requestTimeoutMs: explicitTimeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS,
            maxRetryAttempts: 0
          });
          stats.standardFallbackSuccesses += 1;
          return fallbackResult;
        } catch (fallbackErr) {
          return handleFailure(fallbackErr);
        }
      }
      return handleFailure(err);
    }
  }

  function handleFailure(err) {
    const classification = classifyGeminiError(err);
    if (classification.tripCircuitBreaker && !circuitBreakerState.tripped) {
      circuitBreakerState = {
        tripped: true,
        reason: classification.reason,
        status: classification.status
      };
      logger?.warn?.(
        `[Gemini Flash] Tripping per-run circuit breaker (${classification.reason}, HTTP ${classification.status}); skipping further LLM calls for this run.`
      );
    }
    if (classification.tripCircuitBreaker && err && typeof err === 'object') {
      err.circuitBreakerTripped = true;
      err.circuitBreakerReason = classification.reason;
    }
    throw err;
  }

  return {
    model: cleanModel,
    serviceTier: effectiveServiceTier,
    timeoutMs: effectiveTimeoutMs,
    fallbackToStandard: effectiveFallbackToStandard,
    generateStructuredJson,
    getUsage: runBudget.snapshot,
    getStats() {
      return { ...stats };
    },
    getCircuitBreakerState() {
      return runBudget.circuitState(circuitBreakerState);
    }
  };
}

function parseOptionalNonNegativeNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseOptionalBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

/**
 * Builds a Gemini Flash client from environment variables (`GEMINI_API_KEY`).
 * Returns `null` when `GEMINI_API_KEY` is unset.
 *
 * @param {object} [env=process.env]
 * @param {object} [overrides={}]
 * @returns {object|null}
 */
export function createGeminiFlashClientFromEnv(env = process.env, overrides = {}) {
  const envTimeoutMs = parseOptionalNonNegativeNumber(env?.GEMINI_TIMEOUT_MS);
  const envFallback = parseOptionalBoolean(env?.GEMINI_FLEX_FALLBACK_TO_STANDARD);
  return createGeminiFlashClient({
    apiKey: env?.GEMINI_API_KEY,
    model: env?.GEMINI_FLASH_MODEL || DEFAULT_GEMINI_FLASH_MODEL,
    serviceTier: env?.GEMINI_SERVICE_TIER || DEFAULT_GEMINI_SERVICE_TIER,
    ...(envFallback !== undefined ? { fallbackToStandard: envFallback } : {}),
    ...(envTimeoutMs !== undefined ? { timeoutMs: envTimeoutMs } : {}),
    ...overrides
  });
}
