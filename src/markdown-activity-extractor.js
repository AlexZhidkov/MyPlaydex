/**
 * Markdown Activity Extractor & Quality Guardrails (ADR 0013)
 * Calls Gemini Flash structured-JSON extraction on scraped Markdown and enforces
 * deterministic hard-drop guardrails (noise, missing title/schedule, past or >6 months)
 * plus weekly vs discrete-dated schedule normalization.
 */

import { createHash } from 'node:crypto';
import { normalizeSport, parseSchedule } from './sanitizer.js';

export const MAX_HORIZON_MS = 183 * 24 * 60 * 60 * 1000;
export const DEFAULT_WEBSITE_SOURCE = 'organizer_website';
export const MARKDOWN_CACHE_KEY_PREFIX = 'markdown_extraction|';

const HAS_SCHEDULE_CUE_REGEX = /\b(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)|20\d{2}|ticket|tickets|book\s+now|register)\b/i;
const SKIP_LINK_LINE_REGEX = /^\s*(?:[-*•]\s*)?\[(?:skip\s+to\s+(?:main\s+)?content|skip\s+navigation|back\s+to\s+top|top\s+of\s+page|jump\s+to\s+content)\]\([^)]*\)\s*$/i;
const UTILITY_LINK_LINE_REGEX = /^\s*(?:[-*•]\s*)?\[(?:facebook|instagram|twitter|x|youtube|linkedin|tiktok|pinterest|privacy(?:\s+policy)?|terms(?:\s+(?:of\s+(?:service|use)|(?:&|and)\s+conditions))?|cookie(?:\s+policy)?|sitemap|accessibility|subscribe|newsletter|log\s*in|sign\s*in|menu|close|search)\]\([^)]*\)\s*$/i;
const COPYRIGHT_LINE_REGEX = /^\s*(?:©|copyright\b|all\s+rights\s+reserved\b|powered\s+by\b|website\s+by\b|built\s+by\b)/i;
const FOOTER_HEADING_REGEX = /^\s*#{1,6}\s*(?:quick\s+links|footer|follow\s+us|connect\s+with\s+us|legal|useful\s+links)\s*$/i;
const LINK_ONLY_LINE_REGEX = /^\s*(?:[-*+•]\s+|#{1,6}\s+)?\[([^\]]+)\]\([^)]*\)\s*$/;
const GENERIC_NAV_LABEL_REGEX = /^(?:home|about(?:\s+us)?|contact(?:\s+us)?|news|blog|faqs?|careers?|membership|donate|support|shop|store|gallery|venues?|hire|venue\s+hire|functions|corporate|accessibility|privacy(?:\s+policy)?|terms(?:\s+.*)?|log\s*in|sign\s*in|register|account|cart|search|menu)$/i;

function isInlineNavBarLine(line) {
  const linkMatches = line.match(/\[[^\]]+\]\([^)]*\)/g);
  if (!linkMatches || linkMatches.length < 3) return false;
  if (HAS_SCHEDULE_CUE_REGEX.test(line)) return false;
  const remainder = line
    .replace(/\[[^\]]+\]\([^)]*\)/g, '')
    .replace(/[\s|·•/,-]+/g, '');
  return remainder.length === 0;
}

function isNavLinkBlock(lines) {
  if (lines.length < 3) return false;
  let genericCount = 0;
  for (const line of lines) {
    if (HAS_SCHEDULE_CUE_REGEX.test(line)) return false;
    const match = line.match(LINK_ONLY_LINE_REGEX);
    if (!match) return false;
    if (GENERIC_NAV_LABEL_REGEX.test(match[1].trim())) {
      genericCount += 1;
    }
  }
  return genericCount / lines.length >= 0.5;
}

/**
 * Strips navigation menus, footers, images, social/utility links, and repeated
 * non-schedule boilerplate from scraped Markdown prior to Gemini extraction,
 * while preserving timetable/schedule content and ticketing/detail links.
 *
 * @param {string} [markdown='']
 * @returns {string}
 */
export function stripMarkdownBoilerplate(markdown = '') {
  if (typeof markdown !== 'string' || !markdown) return '';

  const withoutImagesAndEmptyLinks = markdown
    .replace(/\r\n?/g, '\n')
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/\[\s*\]\([^)]*\)/g, '');

  const rawLines = withoutImagesAndEmptyLinks.split('\n');
  const firstPass = [];

  for (const rawLine of rawLines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      firstPass.push('');
      continue;
    }
    if (
      SKIP_LINK_LINE_REGEX.test(trimmed)
      || UTILITY_LINK_LINE_REGEX.test(trimmed)
      || COPYRIGHT_LINE_REGEX.test(trimmed)
      || FOOTER_HEADING_REGEX.test(trimmed)
      || isInlineNavBarLine(trimmed)
    ) {
      continue;
    }
    firstPass.push(line);
  }

  // Drop runs of 3+ consecutive generic navigation link-only lines
  const secondPass = [];
  let idx = 0;
  while (idx < firstPass.length) {
    if (LINK_ONLY_LINE_REGEX.test(firstPass[idx].trim())) {
      let end = idx;
      while (end < firstPass.length && LINK_ONLY_LINE_REGEX.test(firstPass[end].trim())) {
        end += 1;
      }
      const run = firstPass.slice(idx, end);
      if (!isNavLinkBlock(run)) {
        secondPass.push(...run);
      }
      idx = end;
      continue;
    }
    secondPass.push(firstPass[idx]);
    idx += 1;
  }

  // Deduplicate repeated non-schedule boilerplate lines
  const deduped = [];
  const seenBoilerplateLines = new Set();
  let prevTrimmed = '';

  for (const line of secondPass) {
    const trimmed = line.trim();
    if (!trimmed) {
      deduped.push('');
      prevTrimmed = '';
      continue;
    }

    const isTableRow = /^\|/.test(trimmed);
    const isHeading = /^#{1,6}\s/.test(trimmed);

    if (trimmed === prevTrimmed && !isTableRow) {
      continue;
    }

    if (!isTableRow && !isHeading && trimmed.length >= 20 && !HAS_SCHEDULE_CUE_REGEX.test(trimmed)) {
      if (seenBoilerplateLines.has(trimmed)) {
        continue;
      }
      seenBoilerplateLines.add(trimmed);
    }

    deduped.push(line);
    prevTrimmed = trimmed;
  }

  return deduped
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Normalizes scraped Markdown so insignificant line-ending or trailing-whitespace
 * differences produce a stable content hash.
 *
 * @param {string} [markdown='']
 * @returns {string}
 */
export function normalizeMarkdownForHash(markdown = '') {
  if (typeof markdown !== 'string') return '';
  return markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Computes a deterministic SHA-256 hex digest of normalized scraped Markdown.
 *
 * @param {string} [markdown='']
 * @returns {string}
 */
export function computeMarkdownContentHash(markdown = '') {
  return createHash('sha256')
    .update(normalizeMarkdownForHash(markdown), 'utf8')
    .digest('hex');
}

/**
 * Builds the cache key for a page's Markdown extraction checkpoint.
 *
 * @param {string} scrapedUrl
 * @param {string} [source=DEFAULT_WEBSITE_SOURCE]
 * @returns {string}
 */
export function buildMarkdownExtractionCacheKey(scrapedUrl, source = DEFAULT_WEBSITE_SOURCE) {
  return `${MARKDOWN_CACHE_KEY_PREFIX}${normalizeWebsiteSource(source)}|${scrapedUrl}`;
}

const WEEKDAY_NAME_TO_INT = Object.freeze({
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6
});

const NOISE_PATTERNS = [
  /\b(agm|annual general meeting|special general meeting|sgm|committee meeting|board meeting|notice of meeting|committee notice|minutes of)\b/i,
  /\b(job vacancy|now hiring|we are hiring|position vacant|coach wanted|umpire wanted|volunteer(?:s)? needed|job advertisement|careers? at)\b/i,
  /\b(private lessons? enquir(?:y|ies)|enquire for private|book a private lesson|contact us for (?:private|one-on-one|1-on-1) (?:lessons|coaching|tuition))\b/i
];

function isNonActivityNoise(item) {
  if (!item || typeof item !== 'object') return true;
  if (item.is_noise === true) return true;
  const combined = `${item.title || ''} ${item.description || ''} ${item.noise_reason || ''}`;
  return NOISE_PATTERNS.some(pattern => pattern.test(combined));
}

function normalizeDateOnly(rawDate) {
  if (typeof rawDate !== 'string') return null;
  const trimmed = rawDate.trim();
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function normalizeTime24(rawTime) {
  if (typeof rawTime !== 'string') return null;
  const trimmed = rawTime.trim();
  return /^\d{2}:\d{2}$/.test(trimmed) ? trimmed : null;
}

function normalizeWeekdayInt(rawWeekday) {
  if (typeof rawWeekday === 'number' && Number.isInteger(rawWeekday) && rawWeekday >= 0 && rawWeekday <= 6) {
    return rawWeekday;
  }
  if (typeof rawWeekday === 'string') {
    const key = rawWeekday.trim().toLowerCase();
    if (key in WEEKDAY_NAME_TO_INT) {
      return WEEKDAY_NAME_TO_INT[key];
    }
  }
  return null;
}

function parseAwstDateTimeMs(dateOnly, time24 = null, defaultEndOfDay = false) {
  if (!dateOnly) return NaN;
  const timePart = time24 ? `${time24}:00` : (defaultEndOfDay ? '23:59:59' : '00:00:00');
  return Date.parse(`${dateOnly}T${timePart}+08:00`);
}

function formatTodayAwst(nowMs) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Perth',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
}

export function buildDeterministicSourceId(scrapedUrl, title, scheduleKey) {
  return createHash('sha256')
    .update(`${scrapedUrl}|${title}|${scheduleKey}`)
    .digest('hex')
    .slice(0, 16);
}

function normalizeWebsiteSource(source) {
  if (typeof source !== 'string') return DEFAULT_WEBSITE_SOURCE;
  const cleaned = source.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned || DEFAULT_WEBSITE_SOURCE;
}

/**
 * Resolves a preferred outbound Activity URL from a candidate direct ticketing URL,
 * upgrading `http://` to `https://` and resolving root-relative paths against `scrapedUrl`.
 * Falls back to `scrapedUrl` when `ticketUrl` is missing, non-HTTP(S), or prose.
 *
 * @param {string | null | undefined} ticketUrl
 * @param {string} scrapedUrl
 * @returns {string}
 */
export function resolvePreferredActivityUrl(ticketUrl, scrapedUrl) {
  if (typeof ticketUrl !== 'string') return scrapedUrl;
  const cleaned = ticketUrl.trim().replace(/^["'<(\[]+|[>"')\]]+$/g, '').trim();
  if (!cleaned) return scrapedUrl;

  let candidate = null;
  if (/^https:\/\//i.test(cleaned)) {
    candidate = cleaned;
  } else if (/^http:\/\//i.test(cleaned)) {
    candidate = cleaned.replace(/^http:\/\//i, 'https://');
  } else if (/^\/\//.test(cleaned)) {
    candidate = `https:${cleaned}`;
  } else if (cleaned.startsWith('/')) {
    try {
      candidate = new URL(cleaned, scrapedUrl).href;
    } catch {
      return scrapedUrl;
    }
  } else {
    return scrapedUrl;
  }

  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.includes('.')) {
      return parsed.href;
    }
  } catch {
    return scrapedUrl;
  }
  return scrapedUrl;
}

/**
 * Builds a single `verified: true` Source Reference for a scraped website Activity.
 *
 * @param {string} sourceId
 * @param {string} targetUrl
 * @param {string} [source=DEFAULT_WEBSITE_SOURCE]
 * @returns {object}
 */
export function buildWebsiteSourceRef(sourceId, targetUrl, source = DEFAULT_WEBSITE_SOURCE) {
  const normalizedSource = normalizeWebsiteSource(source);
  return {
    source: normalizedSource,
    source_id: sourceId,
    source_key: `${normalizedSource}_${sourceId}`,
    source_url: targetUrl,
    raw_source_url: targetUrl,
    verified: true
  };
}

export function buildOrganizerWebsiteSourceRef(sourceId, scrapedUrl) {
  return buildWebsiteSourceRef(sourceId, scrapedUrl, DEFAULT_WEBSITE_SOURCE);
}

function isLowConfidence(confidence) {
  return typeof confidence === 'string' && confidence.trim().toLowerCase() === 'low';
}

/**
 * Applies ADR 0013 hard-drop guardrails and weekly/dated schedule normalization
 * to raw structured items returned by Gemini Flash.
 *
 * @param {Array<object>} [rawItems=[]]
 * @param {object} [params={}]
 * @returns {Array<object>}
 */
export function filterAndNormalizeGeminiActivities(
  rawItems = [],
  { scrapedUrl, organizer = null, source = DEFAULT_WEBSITE_SOURCE, now = new Date() } = {}
) {
  if (!Array.isArray(rawItems) || !scrapedUrl) {
    return [];
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const nowIso = new Date(nowMs).toISOString();
  const maxFutureMs = nowMs + MAX_HORIZON_MS;
  const results = [];

  for (const item of rawItems) {
    if (isNonActivityNoise(item)) continue;

    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) continue;

    const startDate = normalizeDateOnly(item.start_date);
    const endDate = normalizeDateOnly(item.end_date);
    const startTime = normalizeTime24(item.start_time);
    const endTime = normalizeTime24(item.end_time);
    const weekdayInt = normalizeWeekdayInt(item.weekday ?? item.day_of_week);

    // Must have either an explicit calendar date OR a recurring weekday
    if (!startDate && weekdayInt === null) continue;

    let schedule;
    let scheduleKey;

    if (startDate) {
      const startMs = parseAwstDateTimeMs(startDate, startTime, !startTime);
      if (!Number.isFinite(startMs) || startMs > maxFutureMs) continue;

      const effectiveEndMs = endDate
        ? parseAwstDateTimeMs(endDate, endTime, !endTime)
        : startMs;
      if ((Number.isFinite(effectiveEndMs) ? effectiveEndMs : startMs) < nowMs) continue;

      schedule = parseSchedule(
        {
          recurrence: 'none',
          start_date: startDate,
          end_date: endDate || startDate,
          start_time: startTime,
          end_time: endTime
        },
        nowIso
      );
      scheduleKey = startTime ? `${startDate}T${startTime}` : startDate;
    } else {
      schedule = parseSchedule(
        {
          recurrence: 'weekly',
          day_of_week: weekdayInt,
          start_time: startTime,
          end_time: endTime
        },
        nowIso
      );
      scheduleKey = `weekly-${weekdayInt}-${startTime || 'tbd'}`;
    }

    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const venueName = typeof item.venue_name === 'string' ? item.venue_name.trim() : '';
    const venueAddress = typeof item.address === 'string' ? item.address.trim() : '';
    const costDescription = typeof item.cost_description === 'string' ? item.cost_description.trim() : '';
    const isFree = item.is_free === true || /^free$/i.test(costDescription);
    const sourceId = buildDeterministicSourceId(scrapedUrl, title, scheduleKey);
    const preferredUrl = resolvePreferredActivityUrl(item.ticket_url, scrapedUrl);
    const resolvedDetailUrl = item.detail_url
      ? resolvePreferredActivityUrl(item.detail_url, scrapedUrl)
      : null;
    const detailUrl = resolvedDetailUrl && resolvedDetailUrl !== scrapedUrl
      ? resolvedDetailUrl
      : undefined;
    const sourceRef = buildWebsiteSourceRef(sourceId, preferredUrl, source);

    results.push({
      ...sourceRef,
      sources: [sourceRef],
      source_keys: [sourceRef.source_key],
      title,
      description,
      category: typeof item.category === 'string' ? item.category.trim().toLowerCase() : undefined,
      subcategory: normalizeSport(`${title} ${description}`),
      ...(startDate ? { start_date: startTime ? `${startDate}T${startTime}:00+08:00` : startDate } : {}),
      ...(endDate ? { end_date: endTime ? `${endDate}T${endTime}:00+08:00` : endDate } : {}),
      schedule,
      venue_name: venueName || undefined,
      venue_address: venueAddress || undefined,
      location_text: venueAddress || venueName || undefined,
      is_free: isFree,
      cost_description: costDescription || (isFree ? 'Free' : ''),
      ...(detailUrl ? { _detailUrl: detailUrl } : {}),
      ...(organizer ? { organizer: { id: organizer.id, name: organizer.name } } : {}),
      _missingStartTime: !schedule.start_time,
      _lowConfidence: isLowConfidence(item.confidence)
    });
  }

  return results;
}

/**
 * Extracts and guardrails Activity candidates from scraped Markdown using Gemini Flash,
 * skipping the LLM call when a persisted content hash matches normalized Markdown.
 *
 * @param {object} [params={}]
 * @returns {Promise<{ activities: Array<object>, cacheHit: boolean, calledGemini: boolean, contentHash: string | null }>}
 */
export async function extractMarkdownActivitiesWithMeta({
  markdown = '',
  scrapedUrl,
  organizer = null,
  venueName = '',
  source = DEFAULT_WEBSITE_SOURCE,
  geminiClient = null,
  cacheStore = null,
  refresh = false,
  force = false,
  writeCache = true,
  now = new Date(),
  logger = console,
  throwOnError = false
} = {}) {
  const cleanedMarkdown = stripMarkdownBoilerplate(markdown);
  if (!geminiClient || typeof cleanedMarkdown !== 'string' || !cleanedMarkdown.trim() || !scrapedUrl) {
    return {
      activities: [],
      cacheHit: false,
      calledGemini: false,
      contentHash: null
    };
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const todayAwst = formatTodayAwst(nowMs);
  const contentHash = computeMarkdownContentHash(cleanedMarkdown);
  const cacheKey = buildMarkdownExtractionCacheKey(scrapedUrl, source);
  const bypassCache = Boolean(refresh || force);

  if (cacheStore && !bypassCache) {
    try {
      const cached = await cacheStore.read(cacheKey);
      if (
        cached
        && typeof cached.contentHash === 'string'
        && cached.contentHash === contentHash
        && Array.isArray(cached.rawActivities)
      ) {
        return {
          activities: filterAndNormalizeGeminiActivities(cached.rawActivities, {
            scrapedUrl,
            organizer,
            source,
            now
          }),
          cacheHit: true,
          calledGemini: false,
          contentHash
        };
      }
    } catch (cacheErr) {
      logger?.warn?.(`[Markdown Extractor] Cache read failed for ${scrapedUrl}: ${cacheErr.message}`);
    }
  }

  try {
    const response = await geminiClient.extractActivitiesFromMarkdown({
      markdown: cleanedMarkdown,
      sourceUrl: scrapedUrl,
      organizerName: organizer?.name || '',
      venueName,
      todayAwst
    });
    const rawActivities = Array.isArray(response?.activities) ? response.activities : [];

    if (cacheStore && writeCache) {
      try {
        await cacheStore.write(cacheKey, {
          url: scrapedUrl,
          source: normalizeWebsiteSource(source),
          contentHash,
          updatedAt: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date().toISOString(),
          rawActivities
        });
      } catch (cacheErr) {
        logger?.warn?.(`[Markdown Extractor] Cache write failed for ${scrapedUrl}: ${cacheErr.message}`);
      }
    }

    return {
      activities: filterAndNormalizeGeminiActivities(rawActivities, {
        scrapedUrl,
        organizer,
        source,
        now
      }),
      cacheHit: false,
      calledGemini: true,
      contentHash
    };
  } catch (err) {
    logger?.warn?.(`[Markdown Extractor] Gemini Flash fallback failed for ${scrapedUrl}: ${err.message}`);
    if (throwOnError) {
      throw err;
    }
    return {
      activities: [],
      cacheHit: false,
      calledGemini: true,
      contentHash
    };
  }
}

/**
 * Extracts and guardrails Activity candidates from scraped Markdown using Gemini Flash.
 * Skips cleanly (returns `[]`) when `geminiClient` is null or `markdown` is empty.
 *
 * @param {object} [params={}]
 * @returns {Promise<Array<object>>}
 */
export async function extractMarkdownActivities(params = {}) {
  const result = await extractMarkdownActivitiesWithMeta(params);
  return result.activities;
}
