/**
 * Zero-Dependency Gemini Flash Structured-JSON REST Client
 * Uses Node `fetch` (`GEMINI_API_KEY`, `responseMimeType: 'application/json'`, `responseSchema`)
 * with an injectable `fetchFn` for unit testing (ADR 0013).
 */

import { CANONICAL_CATEGORIES } from './sanitizer.js';

export const DEFAULT_GEMINI_FLASH_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_TIMEOUT_MS = 30000;
export const DEFAULT_MAX_MARKDOWN_CHARS = 30000;
export const DEFAULT_GEMINI_MAX_RETRIES = 2;
export const DEFAULT_GEMINI_RETRY_BASE_DELAY_MS = 500;
export const RETRYABLE_GEMINI_HTTP_STATUSES = new Set([429, 503]);
export const FATAL_GEMINI_AUTH_STATUSES = new Set([401, 403]);

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Classifies a Gemini Flash error to determine whether it should trip the per-run
 * LLM circuit breaker (`401`/`403` auth errors or persistent `429` quota errors).
 *
 * @param {unknown} err
 * @returns {{ status: number | null, tripCircuitBreaker: boolean, reason: 'auth_error' | 'quota_exceeded' | 'transient_error' }}
 */
export function classifyGeminiError(err) {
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

export const ACTIVITY_EXTRACTION_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    activities: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          description: { type: 'STRING', nullable: true },
          category: { type: 'STRING', enum: [...CANONICAL_CATEGORIES] },
          weekday: {
            type: 'STRING',
            nullable: true,
            enum: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
          },
          start_date: { type: 'STRING', nullable: true },
          end_date: { type: 'STRING', nullable: true },
          start_time: { type: 'STRING', nullable: true },
          end_time: { type: 'STRING', nullable: true },
          venue_name: { type: 'STRING', nullable: true },
          address: { type: 'STRING', nullable: true },
          cost_description: { type: 'STRING', nullable: true },
          is_free: { type: 'BOOLEAN', nullable: true },
          ticket_url: { type: 'STRING', nullable: true },
          detail_url: { type: 'STRING', nullable: true },
          is_noise: { type: 'BOOLEAN' },
          noise_reason: { type: 'STRING', nullable: true },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] }
        },
        required: ['title', 'is_noise', 'confidence']
      }
    }
  },
  required: ['activities']
};

function buildExtractionPrompt({ markdown, sourceUrl, organizerName, venueName, todayAwst }) {
  const truncated = markdown.length > DEFAULT_MAX_MARKDOWN_CHARS
    ? markdown.slice(0, DEFAULT_MAX_MARKDOWN_CHARS)
    : markdown;

  return [
    'Extract scheduled, in-person Activities (social sports, fitness classes, cultural performances, family activities, workshops, community gatherings) in Greater Perth, Western Australia from the scraped Markdown below.',
    `Today (AWST): ${todayAwst || 'unknown'}`,
    `Source URL: ${sourceUrl || 'unknown'}`,
    organizerName ? `Organizer: ${organizerName}` : null,
    venueName ? `Venue: ${venueName}` : null,
    '',
    'Rules:',
    '- Only extract real, scheduled in-person activities with either an explicit calendar date (start_date as YYYY-MM-DD) OR a recurring weekly weekday (weekday as Sunday..Saturday with start_date null).',
    '- For undated recurring weekly timetable classes, set weekday (e.g. "Tuesday") and leave start_date and end_date as null.',
    '- For multi-row weekly timetables (tables or grouped-by-day class schedules), emit one separate activity entry per class session row with its specific weekday, start_time, end_time, and venue/studio name.',
    '- For dated Activities, set start_date (and end_date if multi-day) as YYYY-MM-DD in AWST.',
    '- For multi-performance runs (multiple dates or session times on a show page), emit one separate dated activity entry per discrete performance date/time.',
    '- Format start_time and end_time as 24-hour HH:mm when known, or null if missing.',
    '- When the page includes a direct ticketing or booking checkout URL for an Activity (e.g. Ticketek, Ticketmaster, Moshtix, Eventbrite, Humanitix, Oztix, TryBooking), set ticket_url to that exact URL; otherwise set ticket_url to null.',
    '- When an index listing links to a show detail page without a direct ticketing URL, set detail_url to that show detail URL; otherwise set detail_url to null.',
    '- Mark is_noise: true (or omit) for AGMs, committee notices, job ads, volunteer recruitment, generic "contact us for private lessons" enquiries, or news articles without a scheduled session.',
    '- Set confidence to "high", "medium", or "low" based on how clearly the schedule and venue are stated.',
    '',
    'Markdown:',
    truncated
  ].filter(line => line !== null).join('\n');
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
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS,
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
  const effectiveMaxRetries = Number.isFinite(maxRetries) && maxRetries >= 0
    ? Math.floor(maxRetries)
    : DEFAULT_GEMINI_MAX_RETRIES;
  const effectiveRetryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0
    ? retryBaseDelayMs
    : DEFAULT_GEMINI_RETRY_BASE_DELAY_MS;
  const effectiveSleep = typeof sleepFn === 'function' ? sleepFn : defaultSleep;

  async function extractActivitiesFromMarkdown({
    markdown = '',
    sourceUrl = '',
    organizerName = '',
    venueName = '',
    todayAwst = ''
  } = {}) {
    if (typeof markdown !== 'string' || !markdown.trim()) {
      return { activities: [] };
    }

    const endpoint = `${normalizedBaseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;
    const requestBody = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: buildExtractionPrompt({ markdown, sourceUrl, organizerName, venueName, todayAwst })
            }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
        temperature: 0.1
      }
    });

    let response;
    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Gemini Flash request timed out after ${timeoutMs}ms`)), timeoutMs)
        : null;

      try {
        response = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey
          },
          body: requestBody,
          ...(controller ? { signal: controller.signal } : {})
        });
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

      if (err.retryable && attempt < effectiveMaxRetries) {
        const delayMs = effectiveRetryBaseDelayMs * (2 ** attempt);
        logger?.warn?.(
          `[Gemini Flash] Transient HTTP ${response.status} for ${sourceUrl || 'unknown'}; retrying in ${delayMs}ms (attempt ${attempt + 1}/${effectiveMaxRetries})`
        );
        await effectiveSleep(delayMs);
        continue;
      }

      throw err;
    }

    const payload = await response.json();
    const rawText = payload?.candidates?.[0]?.content?.parts
      ?.map(part => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();

    if (!rawText) {
      return { activities: [] };
    }

    try {
      const parsed = JSON.parse(rawText);
      const activities = Array.isArray(parsed?.activities) ? parsed.activities : [];
      return { activities };
    } catch (err) {
      logger?.warn?.(`[Gemini Flash] Failed to parse structured JSON response for ${sourceUrl}: ${err.message}`);
      return { activities: [] };
    }
  }

  return {
    model: cleanModel,
    extractActivitiesFromMarkdown
  };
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
  return createGeminiFlashClient({
    apiKey: env?.GEMINI_API_KEY,
    model: env?.GEMINI_FLASH_MODEL || DEFAULT_GEMINI_FLASH_MODEL,
    ...overrides
  });
}
