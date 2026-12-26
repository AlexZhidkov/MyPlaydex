/**
 * Web Activity Extractor & Quality Guardrails (ADR 0013, ADR 0015)
 * Unifies Schema.org Event JSON-LD extraction, content-hashed Gemini Flash
 * Markdown fallback, deterministic hard-drop guardrails, and per-run Gemini
 * circuit-breaker tracking behind a single page-extraction interface.
 */

import { createHash } from 'node:crypto';
import {
  anchorAwstTimestamp,
  extractJsonLdActivities,
  formatSchemaAddress,
  parseActivityCost,
  resolvePerthCoordinates
} from './crawlers/eventbrite-parser.js';
import { isBusinessHoursTitle } from './business-hours.js';
import { GEMINI_CIRCUIT_OPEN_CODE } from './gemini-flash-client.js';
import { isExcludedFixtureUrl } from './excluded-sources.js';
import { CANONICAL_CATEGORIES, normalizeSport, parseSchedule } from './sanitizer.js';
import { resolveOneOffSchedule } from './schedule-recurrence.js';
import {
  SESSION_TYPES,
  SESSION_TYPE_CRITERIA,
  SESSION_TYPE_RULE_VERSION,
  isCoveredByTimetableRule,
  isExcludedSessionType
} from './timetabled-classes.js';

export const MAX_HORIZON_MS = 183 * 24 * 60 * 60 * 1000;
export const DEFAULT_WEBSITE_SOURCE = 'organizer_website';
// Versioned so that pages cached before a rule change are extracted again.
export const MARKDOWN_CACHE_KEY_PREFIX = `markdown_extraction_sessions${SESSION_TYPE_RULE_VERSION}|`;
export const DEFAULT_MAX_MARKDOWN_CHARS = 16000;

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
          session_type: { type: 'STRING', enum: [...SESSION_TYPES] },
          is_noise: { type: 'BOOLEAN' },
          noise_reason: { type: 'STRING', nullable: true },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] }
        },
        required: ['title', 'session_type', 'is_noise', 'confidence']
      }
    }
  },
  required: ['activities']
};

export const ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION = [
  'Extract scheduled, in-person Activities (social sports, fitness classes, cultural performances, family activities, workshops, community gatherings) in Greater Perth, Western Australia from the scraped Markdown provided in the user message.',
  '',
  'Rules:',
  '- Only extract real, scheduled in-person activities with either an explicit calendar date (start_date as YYYY-MM-DD) OR a recurring weekly weekday (weekday as Sunday..Saturday with start_date null).',
  '- A weekday beside a calendar date describes that one date, not a recurrence (e.g. "Friday 5th March 2027" or "Thursday 31 December"): set start_date and leave weekday as null. When the year is missing, use the next occurrence of that date on or after Today.',
  '- Only set weekday when the source presents a repeating session. Never use it for a one-off (e.g. a concert, party, New Year\'s Eve or "final" session) whose date is missing; leave both weekday and start_date as null.',
  '- For undated recurring weekly timetable classes, set weekday (e.g. "Tuesday") and leave start_date and end_date as null.',
  '- For multi-row weekly timetables (tables or grouped-by-day class schedules), emit one separate activity entry per class session row with its specific weekday, start_time, end_time, and facility-level venue_name.',
  '- Set venue_name to the building or facility name only (e.g. "ATI Martial Arts Joondalup" rather than "ATI Martial Arts Joondalup - Floor 1" or "Room B1, Kalamunda Christian School"); omit room, floor, mat, studio, or court suffixes from venue_name and put them in description if helpful. Never put a class title into venue_name.',
  '- For dated Activities, set start_date (and end_date if multi-day) as YYYY-MM-DD in AWST.',
  '- For multi-performance runs (multiple dates or session times on a show page), emit one separate dated activity entry per discrete performance date/time.',
  '- Format start_time and end_time as 24-hour HH:mm when known, or null if missing.',
  '- When the page includes a direct ticketing or booking checkout URL for an Activity (e.g. Ticketek, Ticketmaster, Moshtix, Eventbrite, Humanitix, Oztix, TryBooking), set ticket_url to that exact URL; otherwise set ticket_url to null.',
  '- When an index listing links to a show detail page without a direct ticketing URL, set detail_url to that show detail URL; otherwise set detail_url to null.',
  '- Mark is_noise: true (or omit) for AGMs, committee notices, job ads, volunteer recruitment, generic "contact us for private lessons" enquiries, or news articles without a scheduled session.',
  '- Mark is_noise: true (or omit) for entries that only say when an office, shop, bar or facility is open, such as office hours, opening hours or trading hours. Still extract real Activities whose description mentions opening hours, and gatherings such as a season opening or an open day.',
  '- Never take a weekday or time from opening hours. When a page describes classes or gym access without giving their own days and times, omit them.',
  '- Set session_type to the best match, judging by how a newcomer would attend and not by the title alone:',
  ...Object.entries(SESSION_TYPE_CRITERIA).map(([type, criteria]) => `  - "${type}": ${criteria}`),
  '- Mark is_noise: true (or omit) for league match fixtures, division draws, ladders, standings, results, and team-vs-team round schedules (e.g. "Monday Mixed 6-A-Side Summer 2027 Div A", "Round 4: Team A vs Team B"), while still extracting high-level recurring social or competition sessions (e.g. "Mixed 6-A-Side Volleyball" on Mondays at 18:00).',
  '- Set confidence to "high", "medium", or "low" based on how clearly the schedule and venue are stated.'
].join('\n');

function normalizeMaxMarkdownChars(value) {
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_MAX_MARKDOWN_CHARS;
}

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
  if (item.is_noise === true || isBusinessHoursTitle(item.title)) return true;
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
      if (isExcludedFixtureUrl(parsed.href)) {
        return scrapedUrl;
      }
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
 * Settles whether an extracted item is dated or weekly. The model sometimes reports a dated
 * one-off as a bare weekday, so an undated weekday is checked against the item's own text.
 */
function resolveExtractedDates({ item, title, description, weekdayInt, now }) {
  const startDate = normalizeDateOnly(item.start_date);
  if (startDate) {
    return { startDate, endDate: normalizeDateOnly(item.end_date), isWeekly: false };
  }
  if (weekdayInt === null) {
    return { startDate: null, endDate: null, isWeekly: false };
  }
  const resolved = resolveOneOffSchedule({
    schedule: { recurrence: 'weekly', start_date: null, end_date: null, day_of_week: weekdayInt },
    title,
    description,
    referenceDate: now
  });
  return { startDate: resolved.start_date, endDate: resolved.end_date, isWeekly: resolved.recurrence === 'weekly' };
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
  if (!Array.isArray(rawItems) || !scrapedUrl || isExcludedFixtureUrl(scrapedUrl)) {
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

    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const startTime = normalizeTime24(item.start_time);
    const endTime = normalizeTime24(item.end_time);
    const weekdayInt = normalizeWeekdayInt(item.weekday ?? item.day_of_week);
    const { startDate, endDate, isWeekly } = resolveExtractedDates({ item, title, description, weekdayInt, now: nowMs });

    // Must have either an explicit calendar date OR a genuinely recurring weekday
    if (!startDate && !isWeekly) continue;
    if (isExcludedSessionType(item.session_type) && isCoveredByTimetableRule({ isWeekly, sourceUrls: [scrapedUrl] })) continue;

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

const FACEBOOK_DEVICE_LOGIN_REGEX = /facebook\.com\/login\/device-based\//i;
const FACEBOOK_LOGIN_URL_REGEX = /facebook\.com\/login/i;
const FACEBOOK_LOGIN_WALL_CUE_REGEX = /(?:forgotten\s+account\?|create\s+new\s+account|log\s+into\s+facebook)/i;
const GENERIC_LOGIN_WALL_CUE_REGEX = /(?:you\s+must\s+log\s*in\s+to\s+continue|please\s+log\s*in\s+to\s+(?:view|continue)|log\s*in\s+to\s+continue|sign\s*in\s+to\s+continue)/i;

/**
 * Returns true if scraped Markdown represents an unauthenticated login wall
 * (such as a Facebook login redirect or a short "log in to continue" gate)
 * rather than substantive public page content.
 *
 * @param {string} [markdown='']
 * @returns {boolean}
 */
export function isLoginWallMarkdown(markdown = '', strippedMarkdown = undefined) {
  if (typeof markdown !== 'string' || !markdown.trim()) return false;
  if (FACEBOOK_DEVICE_LOGIN_REGEX.test(markdown)) {
    return true;
  }
  if (FACEBOOK_LOGIN_URL_REGEX.test(markdown) && FACEBOOK_LOGIN_WALL_CUE_REGEX.test(markdown)) {
    return true;
  }
  const stripped = typeof strippedMarkdown === 'string' ? strippedMarkdown : stripMarkdownBoilerplate(markdown);
  if (stripped.length > 0 && stripped.length < 600 && GENERIC_LOGIN_WALL_CUE_REGEX.test(stripped)) {
    return true;
  }
  return false;
}

/**
 * Extracts and guardrails Activity candidates from scraped Markdown using Gemini Flash,
 * skipping the LLM call when a persisted content hash matches normalized Markdown.
 *
 * @param {object} [params={}]
 * @returns {Promise<{ activities: Array<object>, cacheHit: boolean, calledGemini: boolean, contentHash: string | null, skippedLoginWall?: boolean }>}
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
  maxMarkdownChars = DEFAULT_MAX_MARKDOWN_CHARS,
  now = new Date(),
  logger = console,
  throwOnError = false
} = {}) {
  const cleanedMarkdown = stripMarkdownBoilerplate(markdown);
  if (isLoginWallMarkdown(markdown, cleanedMarkdown)) {
    return {
      activities: [],
      cacheHit: false,
      calledGemini: false,
      contentHash: null,
      skippedLoginWall: true
    };
  }
  if (
    !geminiClient
    || typeof geminiClient.generateStructuredJson !== 'function'
    || typeof cleanedMarkdown !== 'string'
    || !cleanedMarkdown.trim()
    || !scrapedUrl
  ) {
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
    const response = await geminiClient.generateStructuredJson({
      systemInstruction: ACTIVITY_EXTRACTION_SYSTEM_INSTRUCTION,
      prompt: buildExtractionPrompt({
        markdown: cleanedMarkdown,
        sourceUrl: scrapedUrl,
        organizerName: organizer?.name || '',
        venueName,
        todayAwst,
        maxMarkdownChars
      }),
      responseSchema: ACTIVITY_EXTRACTION_RESPONSE_SCHEMA,
      contextLabel: scrapedUrl || 'unknown'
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

function isOnlineOnlyJsonLd(ev) {
  const mode = String(ev?.eventAttendanceMode || '');
  if (/OnlineEventAttendanceMode/i.test(mode) && !/MixedEventAttendanceMode/i.test(mode)) {
    return true;
  }
  const locations = Array.isArray(ev?.location) ? ev.location : (ev?.location ? [ev.location] : []);
  if (locations.length > 0 && locations.every(loc => String(loc?.['@type'] || '').toLowerCase() === 'virtuallocation')) {
    return true;
  }
  return false;
}

function pickPhysicalLocation(rawLocation) {
  const locations = Array.isArray(rawLocation) ? rawLocation : (rawLocation ? [rawLocation] : []);
  for (const loc of locations) {
    if (!loc || typeof loc !== 'object') continue;
    if (String(loc['@type'] || '').toLowerCase() === 'virtuallocation') continue;
    return loc;
  }
  return null;
}

function parseAwstTimestampMs(rawTimestamp) {
  if (!rawTimestamp) return NaN;
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(rawTimestamp);
  return Date.parse(isDateOnly ? `${rawTimestamp}T23:59:59+08:00` : rawTimestamp);
}

function getSchemaTypeList(type) {
  if (Array.isArray(type)) {
    return type.filter(t => typeof t === 'string').map(t => t.trim());
  }
  if (typeof type === 'string' && type.trim()) {
    return [type.trim()];
  }
  return [];
}

function flattenJsonLdItems(jsonLdActivities = []) {
  const flattened = [];
  for (const item of jsonLdActivities) {
    if (!item || typeof item !== 'object') continue;
    const subEvents = Array.isArray(item.subEvent)
      ? item.subEvent
      : (item.subEvent && typeof item.subEvent === 'object' ? [item.subEvent] : []);

    if (subEvents.length > 0) {
      for (const sub of subEvents) {
        if (!sub || typeof sub !== 'object') continue;
        flattened.push({
          ...sub,
          '@type': sub['@type'] || item['@type'],
          name: sub.name || item.name,
          description: sub.description ?? item.description,
          category: sub.category ?? item.category,
          url: sub.url || item.url,
          offers: sub.offers || item.offers,
          eventAttendanceMode: sub.eventAttendanceMode || item.eventAttendanceMode,
          location: sub.location || item.location
        });
      }
    } else {
      flattened.push(item);
    }
  }
  return flattened;
}

/**
 * Extracts valid, grounded Schema.org Event JSON-LD Activity candidates from scraped HTML,
 * flattening `subEvent` arrays and enforcing ADR 0013/0015 hard-drop guardrails
 * (missing title/date, cancelled/postponed, online-only, past, >6 months).
 *
 * @param {string} [html='']
 * @param {object} [params={}]
 * @returns {Array<object>}
 */
export function extractJsonLdWebsiteActivities(html = '', {
  scrapedUrl,
  mode = 'organizer',
  organizer = null,
  venueSeed = null,
  source = undefined,
  resolveCategory = null,
  pickOutboundUrl = null,
  now = new Date()
} = {}) {
  if (!html || typeof html !== 'string' || !scrapedUrl || isExcludedFixtureUrl(scrapedUrl)) {
    return [];
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const nowIso = new Date(nowMs).toISOString();
  const maxFutureMs = nowMs + MAX_HORIZON_MS;
  const jsonLdActivities = flattenJsonLdItems(extractJsonLdActivities(html));
  const results = [];
  const effectiveSource = source ?? (mode === 'venue' ? 'venue_website' : DEFAULT_WEBSITE_SOURCE);

  for (const item of jsonLdActivities) {
    if (!item || typeof item !== 'object') continue;

    const title = typeof item.name === 'string' ? item.name.trim() : '';
    if (!title || isBusinessHoursTitle(title)) continue;
    if (/Event(?:Cancelled|Postponed)/i.test(String(item.eventStatus || ''))) continue;
    if (isOnlineOnlyJsonLd(item)) continue;

    const startDate = anchorAwstTimestamp(item.startDate);
    if (!startDate) continue;

    const startMs = parseAwstTimestampMs(startDate);
    if (!Number.isFinite(startMs) || startMs > maxFutureMs) continue;

    const endDate = anchorAwstTimestamp(item.endDate);
    const effectiveEndMs = endDate ? parseAwstTimestampMs(endDate) : startMs;
    if ((Number.isFinite(effectiveEndMs) ? effectiveEndMs : startMs) < nowMs) continue;

    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const pricing = parseActivityCost({ jsonLd: item });
    const sourceId = buildDeterministicSourceId(scrapedUrl, title, startDate);
    const hasStartTime = /T\d{2}:\d{2}/.test(startDate);

    if (mode === 'venue') {
      const startDateOnly = startDate.slice(0, 10);
      const endDateOnly = endDate ? endDate.slice(0, 10) : startDateOnly;
      const startTimeMatch = startDate.match(/T(\d{2}:\d{2})/);
      const endTimeMatch = endDate ? endDate.match(/T(\d{2}:\d{2})/) : null;
      const schedule = parseSchedule({
        recurrence: 'none',
        start_date: startDateOnly,
        end_date: endDateOnly,
        ...(startTimeMatch ? { start_time: startTimeMatch[1] } : {}),
        ...(endTimeMatch ? { end_time: endTimeMatch[1] } : {})
      }, nowIso);
      const category = typeof resolveCategory === 'function'
        ? resolveCategory({
            rawCategory: item.category,
            schemaTypes: getSchemaTypeList(item['@type']),
            title,
            description,
            defaultCategory: venueSeed?.defaultCategory || 'community'
          })
        : undefined;
      const outboundUrl = typeof pickOutboundUrl === 'function'
        ? pickOutboundUrl(item, scrapedUrl)
        : scrapedUrl;
      const resolvedItemUrl = typeof item.url === 'string'
        ? resolvePreferredActivityUrl(item.url, scrapedUrl)
        : null;
      const detailUrl = resolvedItemUrl && resolvedItemUrl !== scrapedUrl
        ? resolvedItemUrl
        : undefined;
      const sourceRef = buildWebsiteSourceRef(sourceId, outboundUrl, effectiveSource);

      results.push({
        ...sourceRef,
        sources: [sourceRef],
        source_keys: [sourceRef.source_key],
        title,
        description,
        ...(category ? { category } : {}),
        subcategory: normalizeSport(`${title} ${description}`),
        start_date: startDate,
        ...(endDate ? { end_date: endDate } : {}),
        schedule,
        venue_name: venueSeed?.name || undefined,
        venue_address: venueSeed?.address || undefined,
        is_free: pricing.isFree,
        cost_description: pricing.displayPrice,
        ...(detailUrl ? { _detailUrl: detailUrl } : {}),
        _missingStartTime: !hasStartTime
      });
      continue;
    }

    const schedule = parseSchedule({ start_date: startDate, end_date: endDate }, nowIso);
    const location = pickPhysicalLocation(item.location);
    const venueName = typeof location?.name === 'string' ? location.name.trim() : '';
    const venueAddress = formatSchemaAddress(location?.address);
    const coordinates = resolvePerthCoordinates(location, null);
    const sourceRef = buildWebsiteSourceRef(sourceId, scrapedUrl, effectiveSource);

    results.push({
      ...sourceRef,
      title,
      description,
      subcategory: normalizeSport(`${title} ${description}`),
      start_date: startDate,
      ...(endDate ? { end_date: endDate } : {}),
      schedule,
      venue_name: venueName || undefined,
      venue_address: venueAddress || undefined,
      ...(coordinates ? { coordinates } : {}),
      is_free: pricing.isFree,
      cost_description: pricing.displayPrice,
      ...(organizer ? { organizer: { id: organizer.id, name: organizer.name } } : {}),
      _missingStartTime: !hasStartTime
    });
  }

  return results;
}

/**
 * Creates a per-run hybrid page extractor that runs Schema.org JSON-LD extraction first,
 * falls back to content-hashed Gemini Flash Markdown extraction when eligible, and
 * shares a single per-run Gemini Flash circuit breaker across all pages in the run.
 *
 * @param {object} [options={}]
 * @returns {{ extractFromPage: Function, getStats: Function }}
 */
export function createWebActivityExtractor({
  geminiClient = null,
  cacheStore = null,
  now = new Date(),
  refresh = false,
  force = false,
  writeCache = true,
  maxMarkdownChars = DEFAULT_MAX_MARKDOWN_CHARS,
  logger = console,
  logPrefix = '[Web Activity Extractor]'
} = {}) {
  let llmFallbackCalls = 0;
  let llmSkippedUnchanged = 0;
  let llmFailures = 0;

  function readBreakerState() {
    const state = geminiClient?.getCircuitBreakerState?.();
    return {
      tripped: Boolean(state?.tripped),
      reason: state?.reason ?? null
    };
  }

  async function extractFromPage({
    html = '',
    markdown = '',
    scrapedUrl,
    mode = 'organizer',
    organizer = null,
    venueSeed = null,
    venueName = '',
    source = undefined,
    resolveCategory = null,
    pickOutboundUrl = null,
    cacheStore: perCallCacheStore = undefined,
    writeCache: perCallWriteCache = undefined,
    shouldFallbackToLlm = (items) => items.length === 0,
    transformLlmActivities = null,
    selectActivities = null,
    extractJsonLd = null
  } = {}) {
    const jsonLdActivities = typeof extractJsonLd === 'function'
      ? extractJsonLd(html, { scrapedUrl, venueSeed, now })
      : extractJsonLdWebsiteActivities(html, {
          scrapedUrl,
          mode,
          organizer,
          venueSeed,
          source,
          resolveCategory,
          pickOutboundUrl,
          now
        });

    const needsFallback = typeof shouldFallbackToLlm === 'function'
      ? shouldFallbackToLlm(jsonLdActivities)
      : jsonLdActivities.length === 0;

    if (!needsFallback || !geminiClient || typeof markdown !== 'string' || !markdown.trim()) {
      return {
        activities: jsonLdActivities,
        jsonLdActivities,
        usedLlm: false,
        cacheHit: false,
        calledGemini: false,
        llmFailed: false,
        llmSkippedDueToCircuitBreaker: false
      };
    }

    if (readBreakerState().tripped) {
      return {
        activities: jsonLdActivities,
        jsonLdActivities,
        usedLlm: false,
        cacheHit: false,
        calledGemini: false,
        llmFailed: false,
        llmSkippedDueToCircuitBreaker: true
      };
    }

    const effectiveSource = source ?? (mode === 'venue' ? 'venue_website' : DEFAULT_WEBSITE_SOURCE);
    const effectiveVenueName = venueName || venueSeed?.name || '';
    const effectiveCacheStore = perCallCacheStore !== undefined ? perCallCacheStore : cacheStore;
    const effectiveWriteCache = perCallWriteCache !== undefined ? perCallWriteCache : writeCache;

    try {
      const extraction = await extractMarkdownActivitiesWithMeta({
        markdown,
        scrapedUrl,
        organizer,
        venueName: effectiveVenueName,
        source: effectiveSource,
        geminiClient,
        cacheStore: effectiveCacheStore,
        refresh,
        force,
        writeCache: effectiveWriteCache,
        maxMarkdownChars,
        now,
        logger,
        throwOnError: true
      });

      if (extraction.cacheHit) {
        llmSkippedUnchanged += 1;
      } else if (extraction.calledGemini) {
        llmFallbackCalls += 1;
      }

      const llmActivities = typeof transformLlmActivities === 'function'
        ? transformLlmActivities(extraction.activities)
        : extraction.activities;
      const selectedActivities = typeof selectActivities === 'function'
        ? selectActivities(jsonLdActivities, llmActivities)
        : llmActivities;

      return {
        activities: selectedActivities,
        jsonLdActivities,
        usedLlm: true,
        cacheHit: extraction.cacheHit,
        calledGemini: extraction.calledGemini,
        llmFailed: false,
        llmSkippedDueToCircuitBreaker: false
      };
    } catch (err) {
      if (err?.code === GEMINI_CIRCUIT_OPEN_CODE) {
        return {
          activities: jsonLdActivities,
          jsonLdActivities,
          usedLlm: false,
          cacheHit: false,
          calledGemini: false,
          llmFailed: false,
          llmSkippedDueToCircuitBreaker: true
        };
      }

      llmFallbackCalls += 1;
      llmFailures += 1;
      const breakerTripped = Boolean(err?.circuitBreakerTripped || readBreakerState().tripped);
      if (breakerTripped) {
        logger?.warn?.(
          `${logPrefix} Gemini Flash circuit breaker active (${readBreakerState().reason || err?.circuitBreakerReason || 'unknown'}); skipping further LLM calls for this run.`
        );
      }

      return {
        activities: jsonLdActivities,
        jsonLdActivities,
        usedLlm: false,
        cacheHit: false,
        calledGemini: true,
        llmFailed: true,
        llmSkippedDueToCircuitBreaker: false,
        llmCircuitBreakerTripped: breakerTripped,
        llmError: err?.message || String(err)
      };
    }
  }

  return {
    extractFromPage,
    getStats() {
      const breaker = readBreakerState();
      return {
        llmFallbackCalls,
        llmSkippedUnchanged,
        llmFailures,
        llmCircuitBreakerTripped: breaker.tripped,
        llmCircuitBreakerReason: breaker.reason
      };
    }
  };
}
