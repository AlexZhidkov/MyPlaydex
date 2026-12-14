/**
 * Zero-Dependency Gemini Flash Structured-JSON REST Client
 * Uses Node `fetch` (`GEMINI_API_KEY`, `responseMimeType: 'application/json'`, `responseSchema`)
 * with an injectable `fetchFn` for unit testing (ADR 0013).
 */

import { CANONICAL_CATEGORIES } from './sanitizer.js';
import { stripMarkdownBoilerplate } from './markdown-activity-extractor.js';

export const DEFAULT_GEMINI_FLASH_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_SERVICE_TIER_FLEX = 'flex';
export const GEMINI_SERVICE_TIER_STANDARD = 'standard';
export const DEFAULT_GEMINI_SERVICE_TIER = GEMINI_SERVICE_TIER_FLEX;
export const GEMINI_SERVICE_TIERS = new Set([GEMINI_SERVICE_TIER_FLEX, GEMINI_SERVICE_TIER_STANDARD]);
export const DEFAULT_GEMINI_TIMEOUT_MS = 30000;
export const DEFAULT_GEMINI_FLEX_TIMEOUT_MS = 600000;
export const DEFAULT_MAX_MARKDOWN_CHARS = 16000;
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

export const DUPLICATE_REVIEW_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    verdicts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pair_id: { type: 'STRING' },
          verdict: { type: 'STRING', enum: ['duplicate', 'distinct'] },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          reason: { type: 'STRING' }
        },
        required: ['pair_id', 'verdict', 'confidence', 'reason']
      }
    }
  },
  required: ['verdicts']
};

function compactValue(value) {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const items = value.map(compactValue).filter(item => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      const compacted = compactValue(entry);
      if (compacted !== undefined) {
        result[key] = compacted;
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return value;
}

function summarizeActivityForDuplicateReview(activity = {}) {
  const description = typeof activity.description === 'string'
    ? activity.description.replace(/\s+/g, ' ').trim().slice(0, 400)
    : null;

  const scheduleSummary = activity.schedule
    ? compactValue({
        weekday: activity.schedule.weekday,
        start_date: activity.schedule.start_date,
        end_date: activity.schedule.end_date,
        start_time: activity.schedule.start_time,
        end_time: activity.schedule.end_time
      })
    : undefined;
  const schedule = scheduleSummary || (activity.schedule?.recurrence && activity.schedule.recurrence !== 'none')
    ? {
        recurrence: activity.schedule.recurrence || 'none',
        ...(scheduleSummary || {})
      }
    : undefined;

  return compactValue({
    id: activity.id,
    title: activity.title,
    description,
    category: activity.category,
    subcategory: activity.subcategory,
    schedule,
    venue: activity.venue
      ? {
          id: activity.venue.id,
          name: activity.venue.name,
          suburb: activity.venue.suburb,
          address: activity.venue.address
        }
      : undefined,
    organizer: activity.organizer
      ? {
          id: activity.organizer.id,
          name: activity.organizer.name
        }
      : undefined,
    cost: activity.cost
      ? {
          is_free: activity.cost.is_free,
          description: activity.cost.description
        }
      : undefined,
    demographics: activity.demographics,
    source: activity.source,
    source_url: activity.source_url
  }) || {};
}

export function buildDuplicatePairId(activityId, candidateId) {
  return `${activityId}::${candidateId}`;
}

export const DUPLICATE_REVIEW_SYSTEM_INSTRUCTION = [
  'You are reviewing borderline duplicate Activity pairs for MyPlaydex (an amateur sports, fitness, cultural, and community activity discovery platform in Greater Perth, Western Australia).',
  'Evaluate ONLY the stored Firestore fields provided in the user message. Do not assume or invent external page details.',
  '',
  'Rubric:',
  '- Return verdict "duplicate" for:',
  '  * Cross-source matches of the same Activity (e.g., listed on Eventbrite, Humanitix, Meetup, Facebook, council, venue, or organizer website).',
  '  * The same event cross-posted or scraped under different Organizer records (e.g., identical specific title, date, and Venue/Online or shared base URL with differing tracking parameters).',
  '  * Minor title, punctuation, or time/end-time wording variance for the same session at the same Venue.',
  '  * A dated occurrence of the same weekly recurring Activity at the same Venue and time.',
  '- Return verdict "distinct" for:',
  '  * Different Venues, branches, campuses, or suburbs (e.g., different branch names or location-specific timetable URLs such as /timetables/joondalup vs /timetables/claremont), even when the title, schedule, or parent organization is the same.',
  '  * Different skill levels (e.g., Beginner vs Intermediate/Advanced).',
  '  * Different age groups (e.g., Kids/Juniors vs Adults/Seniors).',
  '  * Different gender divisions (e.g., Men\'s vs Women\'s vs Mixed).',
  '  * Concurrent multi-room, multi-court, or separate-class sessions at the same Venue.',
  '  * Distinct dates of a multi-date series or separate sessions.',
  '- Confidence tiers:',
  '  * "high" or "medium": Stored fields clearly support "duplicate" or "distinct".',
  '  * "low": Stored fields are sparse, truncated, or ambiguous so a human Admin should inspect the external links.',
  '- Provide a concise 1-sentence reason for every pair.'
].join('\n');

function buildDuplicateReviewPrompt(pairs = []) {
  const serializedPairs = pairs.map((pair, idx) => ({
    pair_id: pair.pairId || buildDuplicatePairId(pair.activity?.id || idx, pair.candidate?.id || idx),
    activity_a: summarizeActivityForDuplicateReview(pair.activity),
    activity_b: summarizeActivityForDuplicateReview(pair.candidate)
  }));

  return [
    'Pairs JSON:',
    JSON.stringify(serializedPairs)
  ].join('\n');
}

function normalizeMaxMarkdownChars(value) {
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_MAX_MARKDOWN_CHARS;
}

export const ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION = [
  'Extract scheduled, in-person Activities (social sports, fitness classes, cultural performances, family activities, workshops, community gatherings) in Greater Perth, Western Australia from the scraped Markdown provided in the user message.',
  '',
  'Rules:',
  '- Only extract real, scheduled in-person activities with either an explicit calendar date (start_date as YYYY-MM-DD) OR a recurring weekly weekday (weekday as Sunday..Saturday with start_date null).',
  '- For undated recurring weekly timetable classes, set weekday (e.g. "Tuesday") and leave start_date and end_date as null.',
  '- For multi-row weekly timetables (tables or grouped-by-day class schedules), emit one separate activity entry per class session row with its specific weekday, start_time, end_time, and facility-level venue_name.',
  '- Set venue_name to the building or facility name only (e.g. "ATI Martial Arts Joondalup" rather than "ATI Martial Arts Joondalup - Floor 1" or "Room B1, Kalamunda Christian School"); omit room, floor, mat, studio, or court suffixes from venue_name and put them in description if helpful. Never put a class title into venue_name.',
  '- For dated Activities, set start_date (and end_date if multi-day) as YYYY-MM-DD in AWST.',
  '- For multi-performance runs (multiple dates or session times on a show page), emit one separate dated activity entry per discrete performance date/time.',
  '- Format start_time and end_time as 24-hour HH:mm when known, or null if missing.',
  '- When the page includes a direct ticketing or booking checkout URL for an Activity (e.g. Ticketek, Ticketmaster, Moshtix, Eventbrite, Humanitix, Oztix, TryBooking), set ticket_url to that exact URL; otherwise set ticket_url to null.',
  '- When an index listing links to a show detail page without a direct ticketing URL, set detail_url to that show detail URL; otherwise set detail_url to null.',
  '- Mark is_noise: true (or omit) for AGMs, committee notices, job ads, volunteer recruitment, generic "contact us for private lessons" enquiries, or news articles without a scheduled session.',
  '- Set confidence to "high", "medium", or "low" based on how clearly the schedule and venue are stated.'
].join('\n');

function buildExtractionPrompt({
  markdown,
  sourceUrl,
  organizerName,
  venueName,
  todayAwst,
  maxMarkdownChars = DEFAULT_MAX_MARKDOWN_CHARS
}) {
  const effectiveCap = normalizeMaxMarkdownChars(maxMarkdownChars);
  const truncated = markdown.length > effectiveCap
    ? markdown.slice(0, effectiveCap)
    : markdown;

  return [
    `Today (AWST): ${todayAwst || 'unknown'}`,
    `Source URL: ${sourceUrl || 'unknown'}`,
    organizerName ? `Organizer: ${organizerName}` : null,
    venueName ? `Venue: ${venueName}` : null,
    '',
    'Markdown:',
    truncated
  ].filter(line => line !== null).join('\n');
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
  fallbackToStandard = false,
  fetchFn = globalThis.fetch,
  timeoutMs,
  maxMarkdownChars = DEFAULT_MAX_MARKDOWN_CHARS,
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
  const effectiveMaxMarkdownChars = normalizeMaxMarkdownChars(maxMarkdownChars);
  const effectiveMaxRetries = Number.isFinite(maxRetries) && maxRetries >= 0
    ? Math.floor(maxRetries)
    : DEFAULT_GEMINI_MAX_RETRIES;
  const effectiveRetryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0
    ? retryBaseDelayMs
    : DEFAULT_GEMINI_RETRY_BASE_DELAY_MS;
  const effectiveSleep = typeof sleepFn === 'function' ? sleepFn : defaultSleep;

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
        ? setTimeout(() => controller.abort(new Error(`Gemini Flash request timed out after ${requestTimeoutMs}ms`)), requestTimeoutMs)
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

      if (err.retryable && attempt < maxRetryAttempts) {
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

  async function generateStructuredJson({ systemInstruction, prompt, responseSchema, contextLabel = 'unknown' }) {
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
      if (err?.status === 503 && effectiveServiceTier === GEMINI_SERVICE_TIER_FLEX && effectiveFallbackToStandard) {
        logger?.warn?.(
          `[Gemini Flash] Flex tier exhausted retries on HTTP 503 for ${contextLabel}; falling back to standard tier`
        );
        return sendGenerateContent({
          systemInstruction,
          prompt,
          responseSchema,
          contextLabel,
          tier: GEMINI_SERVICE_TIER_STANDARD,
          requestTimeoutMs: explicitTimeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS,
          maxRetryAttempts: 0
        });
      }
      throw err;
    }
  }

  async function extractActivitiesFromMarkdown({
    markdown = '',
    sourceUrl = '',
    organizerName = '',
    venueName = '',
    todayAwst = '',
    maxMarkdownChars: callMaxMarkdownChars
  } = {}) {
    const cleanedMarkdown = stripMarkdownBoilerplate(markdown);
    if (!cleanedMarkdown) {
      return { activities: [] };
    }

    const parsed = await generateStructuredJson({
      systemInstruction: ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION,
      prompt: buildExtractionPrompt({
        markdown: cleanedMarkdown,
        sourceUrl,
        organizerName,
        venueName,
        todayAwst,
        maxMarkdownChars: callMaxMarkdownChars ?? effectiveMaxMarkdownChars
      }),
      responseSchema: ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
      contextLabel: sourceUrl || 'unknown'
    });
    const activities = Array.isArray(parsed?.activities) ? parsed.activities : [];
    return { activities };
  }

  async function reviewDuplicateActivityPairs({ pairs = [] } = {}) {
    if (!Array.isArray(pairs) || pairs.length === 0) {
      return { verdicts: [] };
    }

    const parsed = await generateStructuredJson({
      systemInstruction: DUPLICATE_REVIEW_SYSTEM_INSTRUCTION,
      prompt: buildDuplicateReviewPrompt(pairs),
      responseSchema: DUPLICATE_REVIEW_RESPONSE_SCHEMA,
      contextLabel: `duplicate-review (${pairs.length} pairs)`
    });
    const verdicts = Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
    return { verdicts };
  }

  return {
    model: cleanModel,
    serviceTier: effectiveServiceTier,
    timeoutMs: effectiveTimeoutMs,
    maxMarkdownChars: effectiveMaxMarkdownChars,
    fallbackToStandard: effectiveFallbackToStandard,
    extractActivitiesFromMarkdown,
    reviewDuplicateActivityPairs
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
  const envMaxMarkdownChars = parseOptionalNonNegativeNumber(env?.GEMINI_MAX_MARKDOWN_CHARS);
  return createGeminiFlashClient({
    apiKey: env?.GEMINI_API_KEY,
    model: env?.GEMINI_FLASH_MODEL || DEFAULT_GEMINI_FLASH_MODEL,
    serviceTier: env?.GEMINI_SERVICE_TIER || DEFAULT_GEMINI_SERVICE_TIER,
    ...(envFallback !== undefined ? { fallbackToStandard: envFallback } : {}),
    ...(envTimeoutMs !== undefined ? { timeoutMs: envTimeoutMs } : {}),
    ...(envMaxMarkdownChars !== undefined && envMaxMarkdownChars > 0 ? { maxMarkdownChars: envMaxMarkdownChars } : {}),
    ...overrides
  });
}
