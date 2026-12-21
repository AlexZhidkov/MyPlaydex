/**
 * Config-Driven Kentico / Kendo UI Council Crawler Adapter
 * Zero-dependency adapter for Greater Perth councils publishing Activities via
 * Kentico Kendo UI JSON search endpoints.
 */

import {
  DAY_NAME_TO_INT,
  determineIsFree,
  extractDatesFromText,
  extractTimesFromText,
  formatAwstDateTime,
  slugify
} from '../sanitizer.js';
import {
  DEFAULT_HORIZON_DAYS,
  DEFAULT_MAX_ACTIVITIES,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  DEFAULT_PAGE_DELAY_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_JITTER_MS,
  deriveDeterministicCouncilSourceId,
  fetchWithRetry,
  filterCouncilItem,
  paginateCouncilPages,
  resolveCouncilCategoryAndSubcategory,
  sleepMs
} from './council-utils.js';
import { normalizeTimeRangeText } from './html-utils.js';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; MyPlaydexCrawler/1.0; +https://myplaydex.com/bot)';

function resolveUrl(baseUrl, pageUrl) {
  if (!pageUrl) return baseUrl;
  if (/^https?:\/\//i.test(pageUrl)) return pageUrl;
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = pageUrl.startsWith('/') ? pageUrl : `/${pageUrl}`;
  return `${normalizedBase}${normalizedPath}`;
}

function resolveOrganizer(item, defaultOrganizer) {
  const explicitName = [
    item.OrganizerName,
    item.Organizer,
    item.Organiser,
    item.Host
  ].find(val => typeof val === 'string' && val.trim().length > 0);

  if (explicitName) {
    return {
      name: explicitName.trim(),
      ...(typeof item.OrganizerWebsite === 'string' && item.OrganizerWebsite.trim()
        ? { website: item.OrganizerWebsite.trim() }
        : {})
    };
  }

  if (defaultOrganizer && typeof defaultOrganizer === 'object') {
    return { ...defaultOrganizer };
  }

  return undefined;
}

function normalizeKenticoTimestamp(rawDate) {
  if (typeof rawDate !== 'string') return rawDate || null;
  const trimmed = rawDate.trim();
  if (!trimmed) return null;
  // Naive ISO datetimes from Kentico (e.g. "2026-11-22T00:00:00") are in AWST (+08:00).
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    return `${trimmed}+08:00`;
  }
  return trimmed;
}

function parseReleaseDateMetadata(rawReleaseDate) {
  const normalized = normalizeKenticoTimestamp(rawReleaseDate);
  if (typeof normalized !== 'string' || !normalized) {
    return { releaseDate: null, releaseYear: null, releaseMonth: null, releaseNonMidnightTime: null };
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    return { releaseDate: null, releaseYear: null, releaseMonth: null, releaseNonMidnightTime: null };
  }

  const { date: releaseDate, time: awstTime } = formatAwstDateTime(parsed);
  const [yearStr, monthStr] = releaseDate.split('-');

  return {
    releaseDate,
    releaseYear: Number(yearStr),
    releaseMonth: Number(monthStr),
    releaseNonMidnightTime: awstTime !== '00:00' ? awstTime : null
  };
}

function extractFirstNonEmptyTimes(timeStr, dateStr) {
  for (const candidate of [timeStr, dateStr]) {
    if (!candidate) continue;
    const times = extractTimesFromText(normalizeTimeRangeText(candidate));
    if (times.length > 0) {
      return times;
    }
  }
  return [];
}

function extractKenticoSchedule(item) {
  const legacyRawStart = item.EventStartDate || item.StartDate || item.EventDate || item.EventDisplayDate || null;
  if (legacyRawStart) {
    const legacyEnd = item.EventEndDate || item.EndDate || null;
    return {
      start_time: normalizeKenticoTimestamp(legacyRawStart),
      ...(legacyEnd ? { end_time: legacyEnd } : {})
    };
  }

  const rawReleaseDate = item.ArticleReleaseDate || null;
  const dateStr = firstNonEmptyString(item.ArticleReleaseDateString);
  const timeStr = firstNonEmptyString(item.ArticleReleaseTimeString);
  if (!rawReleaseDate && !dateStr && !timeStr) {
    return { start_time: null };
  }

  const {
    releaseDate,
    releaseYear,
    releaseMonth,
    releaseNonMidnightTime
  } = parseReleaseDateMetadata(rawReleaseDate);

  const extractedTimes = extractFirstNonEmptyTimes(timeStr, dateStr);
  const startTime = extractedTimes[0] || releaseNonMidnightTime || null;
  const endTime = extractedTimes[1] || null;

  const isNonWeekly = /\b(?:fortnight(?:ly)?|bi-?weekly|monthly|of\s+(?:every|each)\s+month|every\s+month|each\s+month)\b/i.test(dateStr);
  const isWeekly = !isNonWeekly && /\b(?:weekly|every\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)|sundays|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays)\b/i.test(dateStr);

  const dayMatch = dateStr.match(/\b(sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?)\b/i);
  let dayOfWeek = dayMatch ? DAY_NAME_TO_INT[dayMatch[1].toLowerCase()] : null;
  if (isWeekly && dayOfWeek === null && releaseDate) {
    const d = new Date(`${releaseDate}T12:00:00Z`);
    if (!Number.isNaN(d.getTime())) {
      dayOfWeek = d.getUTCDay();
    }
  }

  const extractedDates = extractDatesFromText(dateStr, {
    fallbackYear: releaseYear,
    fallbackMonth: releaseMonth
  });

  let startDate = null;
  let endDate = null;
  const recurrence = isWeekly ? 'weekly' : 'none';

  if (isWeekly) {
    if (extractedDates.length >= 2) {
      startDate = extractedDates[0];
      endDate = extractedDates[extractedDates.length - 1];
    } else if (extractedDates.length === 1 && /\b(?:until|til|till|ending|ends|through|to)\b/i.test(dateStr)) {
      startDate = null;
      endDate = extractedDates[0];
    } else {
      startDate = extractedDates[0] || null;
      endDate = null;
    }
  } else if (isNonWeekly) {
    startDate = releaseDate || extractedDates[0] || null;
    endDate = null;
  } else {
    startDate = extractedDates.length >= 2 ? extractedDates[0] : (releaseDate || extractedDates[0] || null);
    endDate = extractedDates.length >= 2 ? extractedDates[extractedDates.length - 1] : null;
  }

  return {
    ...(startDate ? { start_date: startDate } : {}),
    ...(endDate ? { end_date: endDate } : (isWeekly ? { end_date: null } : {})),
    start_time: startTime,
    ...(endTime ? { end_time: endTime } : {}),
    recurrence,
    ...(isWeekly && dayOfWeek !== null ? { day_of_week: dayOfWeek } : {})
  };
}

function firstNonEmptyString(value) {
  if (Array.isArray(value)) {
    const found = value.find(v => typeof v === 'string' && v.trim().length > 0);
    return found ? found.trim() : '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

function extractCostText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return firstNonEmptyString(value);
}

function extractKenticoVenueName(item) {
  return (
    firstNonEmptyString(item.ArticleAddressTitle) ||
    firstNonEmptyString(item.EventLocationTitle) ||
    firstNonEmptyString(item.VenueName) ||
    firstNonEmptyString(item.Location) ||
    firstNonEmptyString(item.Venues)
  );
}

function extractKenticoSuburb(item) {
  return firstNonEmptyString(item.Suburbs) || firstNonEmptyString(item.Suburb);
}

function extractKenticoCost(item) {
  let costStr = extractCostText(item.Cost) || extractCostText(item.EventCost);
  const explicitIsFree = typeof item.EventFree === 'boolean' ? item.EventFree : undefined;

  if (/^\d+(?:\.\d{1,2})?$/.test(costStr)) {
    costStr = Number(costStr) === 0 ? 'Free' : `$${costStr}`;
  } else if (!costStr && explicitIsFree === true) {
    costStr = 'Free';
  }

  return {
    costStr,
    isFree: determineIsFree(costStr, explicitIsFree)
  };
}

function extractKenticoDescription(item) {
  const teaser = typeof item.ArticleTeaser === 'string' && !/^\/getContentAsset\//i.test(item.ArticleTeaser.trim())
    ? item.ArticleTeaser
    : '';
  return (item.ArticleSummary || teaser || item.ArticleDescription || '').trim();
}

function deriveSlugFromPageUrl(pageUrl) {
  if (!pageUrl || typeof pageUrl !== 'string') return '';
  try {
    const pathname = /^https?:\/\//i.test(pageUrl) ? new URL(pageUrl).pathname : pageUrl.split(/[?#]/)[0];
    const lastSegment = pathname.split('/').filter(Boolean).pop() || '';
    return slugify(lastSegment);
  } catch {
    return '';
  }
}

function extractFilterableFields(record) {
  const venueName = extractKenticoVenueName(record);
  const explicitAddress = firstNonEmptyString(record.ArticleAddress) || firstNonEmptyString(record.Address);
  const schedule = extractKenticoSchedule(record);
  const rawTags = record.ArticleCategories || record.Categories || record.Category || '';
  const rawCategory = Array.isArray(rawTags) ? rawTags.join(', ') : String(rawTags || '');

  return {
    venueName,
    explicitAddress,
    schedule,
    rawTags,
    filterInput: {
      ...record,
      venueName,
      address: explicitAddress,
      category: rawCategory,
      ...schedule
    }
  };
}

function mapKenticoRecord(item, config, extracted) {
  const { venueName, explicitAddress, schedule, rawTags } = extracted;
  const title = (item.ArticleTitle || item.Title || '').trim() || 'Community Activity';
  const { category, subcategory } = resolveCouncilCategoryAndSubcategory(rawTags, title);

  const hasCoords =
    typeof item.Latitude === 'number' &&
    !Number.isNaN(item.Latitude) &&
    typeof item.Longitude === 'number' &&
    !Number.isNaN(item.Longitude);

  const coordinates = hasCoords
    ? { lat: item.Latitude, lng: item.Longitude }
    : undefined;

  const suburb = extractKenticoSuburb(item);
  const address = explicitAddress || (
    venueName && suburb && !venueName.toLowerCase().includes(suburb.toLowerCase())
      ? `${venueName}, ${suburb}`
      : (venueName || suburb)
  );
  const url = resolveUrl(config.baseUrl, item.PageUrl);
  const { costStr, isFree } = extractKenticoCost(item);
  const organizer = resolveOrganizer(item, config.defaultOrganizer);
  const sourceId = deriveDeterministicCouncilSourceId({
    nativeId: item.NodeGUID || item.ArticleID || item.id || deriveSlugFromPageUrl(item.PageUrl),
    url: item.PageUrl ? url : '',
    title,
    startTime: schedule.start_date || schedule.start_time || null
  });

  return {
    source: config.source,
    source_id: sourceId,
    source_url: url,
    external_url: url,
    region_id: config.regionId || 'perth',
    title,
    description: extractKenticoDescription(item),
    category,
    subcategory,
    ...(organizer ? { organizer } : {}),
    venue: {
      ...(venueName ? { name: venueName } : {}),
      ...(address ? { address } : {}),
      ...(coordinates ? { coordinates } : {})
    },
    ...(venueName ? { venue_name: venueName } : {}),
    ...(address ? { address } : {}),
    ...(suburb ? { suburb } : {}),
    ...(coordinates ? { coordinates } : {}),
    ...schedule,
    cost_description: costStr,
    display_price: costStr,
    is_free: isFree,
    demographics: {
      gender: 'all',
      age: 'all'
    }
  };
}

/**
 * Creates a config-driven Kentico/Kendo crawler instance.
 *
 * @param {object} config
 * @param {object} [options]
 * @returns {object} Crawler instance
 */
export function createKenticoKendoCrawler(config, options = {}) {
  if (!config?.source || !config?.endpoint || !config?.baseUrl) {
    throw new Error('Kentico/Kendo adapter requires source, endpoint, and baseUrl in config');
  }

  const fetchFn = options.fetchFn || globalThis.fetch;
  const pageSize = options.pageSize || config.pageSize || 50;
  const timeoutMs = options.timeoutMs || config.timeoutMs || 15000;
  const maxPages = options.maxPages ?? config.maxPages ?? DEFAULT_MAX_PAGES;
  const maxItems = options.maxItems ?? config.maxItems ?? DEFAULT_MAX_ACTIVITIES;
  const pageDelayMs = options.pageDelayMs ?? config.pageDelayMs ?? DEFAULT_PAGE_DELAY_MS;
  const delayFn = options.delayFn || sleepMs;
  const randomFn = options.randomFn || Math.random;
  const maxRetries = options.maxRetries ?? config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? config.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const retryJitterMs = options.retryJitterMs ?? config.retryJitterMs ?? DEFAULT_RETRY_JITTER_MS;
  const horizonDays = options.horizonDays ?? config.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const minExpectedListings = typeof options.minExpectedListings === 'number'
    ? options.minExpectedListings
    : config.minExpectedListings;

  const searchParamHeader = typeof config.searchParam === 'string'
    ? config.searchParam
    : JSON.stringify(config.searchParam || []);
  const searchFilterHeader = typeof config.searchFilter === 'string'
    ? config.searchFilter
    : JSON.stringify(config.searchFilter || []);

  return {
    name: config.source,
    group: config.group || 'councils',
    ...(typeof minExpectedListings === 'number' ? { minExpectedListings } : {}),
    ...(config.fallbackCentroid ? { fallbackCentroid: config.fallbackCentroid } : {}),

    async fetchListings() {
      const headers = {
        'Content-Type': 'application/json',
        'SearchParam': searchParamHeader,
        'SearchFilter': searchFilterHeader,
        'User-Agent': config.userAgent || DEFAULT_USER_AGENT
      };

      const filterOptions = {
        now: options.now,
        horizonDays
      };

      const collected = await paginateCouncilPages({
        maxPages,
        maxActivities: maxItems,
        pageDelayMs,
        delayFn: options.delayFn,
        fetchPage: async (page) => {
          const skip = (page - 1) * pageSize;
          const body = JSON.stringify({
            page,
            pageSize,
            skip,
            take: pageSize
          });

          const { response, body: json } = await fetchWithRetry({
            requestFn: () => {
              const signal = options.signal || (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined);
              return fetchFn(config.endpoint, {
                method: 'POST',
                headers,
                body,
                ...(signal ? { signal } : {})
              });
            },
            readBody: (res) => res.json(),
            maxRetries,
            retryBaseDelayMs,
            maxRetryDelayMs,
            retryJitterMs,
            delayFn,
            randomFn,
            now: options.now,
            signal: options.signal
          });

          if (!response.ok) {
            throw new Error(`${config.label || config.source} API responded with HTTP ${response.status}: ${response.statusText}`);
          }

          const records = json.Data || json.data || [];
          const total = typeof json.Total === 'number' ? json.Total : (typeof json.total === 'number' ? json.total : null);
          const hasMore = records.length > 0 && (total !== null ? (page * pageSize < total) : (records.length >= pageSize));

          const mappedAndFiltered = [];
          for (const record of records) {
            const extracted = extractFilterableFields(record);
            if (filterCouncilItem(extracted.filterInput, filterOptions)) {
              mappedAndFiltered.push(mapKenticoRecord(record, config, extracted));
            }
          }

          return {
            items: mappedAndFiltered,
            hasMore
          };
        }
      });

      return collected;
    }
  };
}
